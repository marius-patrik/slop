// MEGACOOK2 formats track: 40 registered-but-unimplemented taxonomy ids.
//
//   dita docbook jupyter mathml mdx quarto rmarkdown rtf smil tex xhtml
//   midi bson cbor hjson kdl messagepack ron asn1 relaxng xml-schema
//   ansible cedar gitignore nickel puppet rego sentinel ssh-config
//   gradle meson ninja batch expect ksh oil posix-shell tcsh postcss
//
// Shared cores, never N^2 converters:
//   doc    DocBlock tree (src/doc-ir.ts): XML-family markup (DITA/DocBook/
//          MathML/SMIL/XHTML), markdown-family (MDX/Quarto/R Markdown),
//          RTF, plain TeX, Jupyter cells, PostCSS rules.
//   data   DocData value: HJSON/KDL/RON/gitignore/SSH config/Ansible/
//          Nickel/Cedar/Rego/Sentinel/Puppet/Gradle/Meson/Ninja and the
//          binary codecs below, so all interconvert with JSON/YAML/TOML.
//   schema IR struct/enum/alias decls: ASN.1, RELAX NG, XML Schema.
//   shell  fn/call decls like formats.ts shells: Batch/Expect/KornShell/
//          Oil/POSIX shell/tcsh. Pipelines/redirection/goto are native T2.
//
// Binary formats (BSON/CBOR/MessagePack/MIDI) get REAL pure-TS codecs:
// lift decodes actual bytes, emit encodes actual bytes. The preset
// surface is text, so bytes travel base64 — declared T1 on every use,
// never disguised as a text syntax. Unsupported binary constructs
// (BSON decimal128/regex, MessagePack ext, CBOR non-string map keys,
// MIDI sysex payloads) refuse T2 with the exact reason.
//
// Contract as everywhere: named subset, T1 bridged+reported, T2 refused,
// never silent. Extensions already owned elsewhere are NOT claimed:
// .tex stays LaTeX (plain TeX preset is name "Plain TeX", no extension —
// claiming name "TeX" would steal the .tex registry key), .xml stays XML
// (DocBook keeps .dbk), .sh stays Bash (POSIX shell: no extension),
// .pp stays Pascal (Puppet: no extension).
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

type Obj = Record<string, DocData>;
const isObj = (v: unknown): v is Obj =>
  !!v && typeof v === "object" && !Array.isArray(v);
const lines = (s: string) => s.replace(/\r\n?/g, "\n").split("\n");
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Report a construct once per lift/emit, however often it occurs. */
function once(losses: Losses) {
  const seen = new Set<string>();
  return (tier: "T1" | "T2", construct: string, message: string) => {
    if (seen.has(construct)) return;
    seen.add(construct);
    losses.add(tier, construct, message);
  };
}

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

/** Data/config preset: value <-> DocData data block. */
function dataPreset(id: string, name: string, extensions: string[],
  parse: (src: string, losses: Losses) => DocData,
  serialize: (value: DocData, losses: Losses) => string,
  semantics: Semantics = DOC_SEM) {
  const lang = id.replace("lang/", "");
  return docPreset(id, name, extensions,
    (s, l) => dataToBlocks(parse(s, l)),
    (b, l) => serialize(blocksToData(b, lang, l), l),
    semantics);
}

/** Decl preset: schema/shell. Emit guards doc/native/other decls T2. */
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

const shapeT2 = (losses: Losses, lang: string, want: string, got: DocData) =>
  losses.t2(`${lang}/shape`,
    `${lang} needs ${want}; got ${Array.isArray(got) ? "array" : got === null ? "null" : typeof got}` +
    (isObj(got) ? ` with keys [${Object.keys(got).slice(0, 8).join(", ")}]` : ""));

// ================================================================ XML core
// One small XML tree parser/emitter for DITA/DocBook/MathML/SMIL/XHTML/
// RELAX NG/XML Schema. Namespaces kept as literal prefixes in tag names.
type XmlNode = {
  tag: string; attrs: Record<string, string>;
  children: (XmlNode | string)[];
};
const localTag = (tag: string) => tag.split(":").pop()!.toLowerCase();

export function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e.startsWith("#x")) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
      nbsp: "\u00a0", copy: "©", reg: "®", trade: "™", hellip: "…",
      mdash: "—", ndash: "–", laquo: "«", raquo: "»" }[e] ?? m;
  });
}
const escXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escXmlAttr = (s: string) => escXml(s).replace(/"/g, "&quot;");

function parseXml(src: string, lang: string, losses: Losses): XmlNode[] {
  const roots: XmlNode[] = [];
  const stack: XmlNode[] = [];
  const push = (n: XmlNode | string) => {
    const top = stack[stack.length - 1];
    if (top) top.children.push(n);
    else if (typeof n !== "string" || n.trim()) roots.push(n as XmlNode);
  };
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { push(decodeXmlEntities(src.slice(i))); break; }
    if (lt > i) push(decodeXmlEntities(src.slice(i, lt)));
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt);
      const body = src.slice(lt + 4, end < 0 ? src.length : end).trim();
      push({ tag: "#comment", attrs: {}, children: [body] });
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt);
      push(src.slice(lt + 9, end < 0 ? src.length : end));
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<?", lt) || src.startsWith("<!", lt)) {
      // PI / DOCTYPE: skipped, but never silently if it carries entities
      const end = src.indexOf(">", lt);
      const decl = src.slice(lt, end < 0 ? src.length : end + 1);
      if (/<!ENTITY/.test(src.slice(lt, lt + 2000)) || decl.includes("["))
        losses.t1(`${lang}/doctype`,
          "DOCTYPE/internal subset skipped; entity definitions not modelled");
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    const gt = src.indexOf(">", lt);
    if (gt < 0) { losses.t2(`${lang}/parse`, "unterminated tag"); break; }
    let inner = src.slice(lt + 1, gt);
    i = gt + 1;
    if (inner.startsWith("/")) {
      const tag = inner.slice(1).trim();
      // pop to matching open tag; mismatches reported, not guessed
      let found = -1;
      for (let k = stack.length - 1; k >= 0; k--)
        if (stack[k]!.tag === tag) { found = k; break; }
      if (found < 0) losses.t2(`${lang}/parse`, `closing </${tag}> with no open tag`);
      else {
        if (found !== stack.length - 1)
          losses.t2(`${lang}/parse`,
            `</${tag}> closes unclosed <${stack[stack.length - 1]!.tag}>`);
        stack.length = found;
      }
      continue;
    }
    const selfClose = inner.endsWith("/");
    if (selfClose) inner = inner.slice(0, -1);
    const m = /^([^\s/>]+)([\s\S]*)$/.exec(inner.trim());
    if (!m) continue;
    const node: XmlNode = { tag: m[1]!, attrs: {}, children: [] };
    const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(m[2]!)))
      node.attrs[am[1]!] = decodeXmlEntities(am[2] ?? am[3] ?? am[4] ?? "");
    push(node);
    if (!selfClose) stack.push(node);
  }
  if (stack.length)
    losses.t2(`${lang}/parse`,
      `unclosed element(s): ${stack.map((n) => n.tag).join(", ")}`);
  return roots.filter((r) => typeof r !== "string");
}

function emitXmlNode(n: XmlNode, depth: number): string {
  const pad = "  ".repeat(depth);
  if (n.tag === "#comment") return `${pad}<!-- ${n.children.join("")} -->`;
  const attrs = Object.entries(n.attrs)
    .map(([k, v]) => ` ${k}="${escXmlAttr(v)}"`).join("");
  const kids = n.children.filter((c) => typeof c !== "string" || c.trim());
  if (!kids.length) return `${pad}<${n.tag}${attrs}/>`;
  if (kids.every((c) => typeof c === "string"))
    return `${pad}<${n.tag}${attrs}>${escXml(kids.join("").trim())}</${n.tag}>`;
  if (kids.some((c) => typeof c === "string")) {
    // mixed content: keep inline order/spacing on one line
    const inner = kids.map((c) => typeof c === "string"
      ? escXml(c) : emitXmlNode(c, 0).trim()).join("");
    return `${pad}<${n.tag}${attrs}>${inner.trim()}</${n.tag}>`;
  }
  const inner = kids.map((c) => emitXmlNode(c as XmlNode, depth + 1)).join("\n");
  return `${pad}<${n.tag}${attrs}>\n${inner}\n${pad}</${n.tag}>`;
}

/** Text content of a node, recursively. */
function xmlText(n: XmlNode): string {
  return n.children.map((c) => typeof c === "string" ? c : xmlText(c)).join("");
}
const xmlKids = (n: XmlNode): XmlNode[] =>
  n.children.filter((c): c is XmlNode => typeof c !== "string");

// ------------------------------------------------ XML -> DocBlocks (shared)
// Known document tags map to blocks; anything else becomes an `element`
// block (tag+attrs+children preserved) with a T1 naming the tag — the
// structure survives, the vocabulary semantics are reported, not faked.
type XmlDocCfg = {
  lang: string;
  heading: Record<string, number>;       // tag -> level
  para: string[]; strong: string[]; em: string[]; codeInline: string[];
  codeBlock: string[]; quote: string[]; listU: string[]; listO: string[];
  item: string[]; link: string[]; image: string[]; section: string[];
  titleTag?: string;                     // section title -> heading
  drop: string[];                        // head/metadata containers (T1)
};
function xmlInlines(nodes: (XmlNode | string)[], cfg: XmlDocCfg,
  losses: Losses): DocInline[] {
  const out: DocInline[] = [];
  const note = once(losses);
  for (const n of nodes) {
    if (typeof n === "string") { out.push({ kind: "text", text: n }); continue; }
    const tag = localTag(n.tag);
    const kids = () => xmlInlines(n.children, cfg, losses);
    if (cfg.strong.includes(tag)) out.push({ kind: "strong", children: kids() });
    else if (cfg.em.includes(tag)) out.push({ kind: "emphasis", children: kids() });
    else if (cfg.codeInline.includes(tag))
      out.push({ kind: "code", text: xmlText(n) });
    else if (tag === "s" || tag === "del" || tag === "strike")
      out.push({ kind: "strike", children: kids() });
    else if (tag === "br") out.push({ kind: "break" });
    else if (cfg.link.includes(tag)) {
      const href = n.attrs.href ?? n.attrs["xlink:href"] ?? n.attrs.url ?? "";
      out.push({ kind: "link", href, children: kids().length ? kids()
        : [{ kind: "text", text: href }] });
    } else if (cfg.image.includes(tag)) {
      out.push({ kind: "image",
        src: n.attrs.src ?? n.attrs.href ?? n.attrs["xlink:href"] ?? "",
        alt: n.attrs.alt ?? n.attrs.alttext ?? "" });
    } else if (tag === "math") {
      out.push({ kind: "math", tex: mathmlToTex(n, losses) });
    } else {
      note("T1", `${cfg.lang}/${tag}`,
        `<${n.tag}> has no inline DocIR form; its text is kept, tag/attrs dropped`);
      out.push(...kids());
    }
  }
  return normalizeInlines(out);
}

function xmlBlocks(nodes: (XmlNode | string)[], cfg: XmlDocCfg,
  losses: Losses, depth = 1): DocBlock[] {
  const out: DocBlock[] = [];
  const note = once(losses);
  let inlineBuf: (XmlNode | string)[] = [];
  const flush = () => {
    const inlines = xmlInlines(inlineBuf, cfg, losses);
    inlineBuf = [];
    if (inlines.length) out.push({ kind: "para", children: inlines });
  };
  for (const n of nodes) {
    if (typeof n === "string") {
      if (n.trim()) inlineBuf.push(n);
      continue;
    }
    const tag = localTag(n.tag);
    if (tag === "#comment") {
      flush();
      out.push({ kind: "comment", text: xmlText(n) });
    } else if (cfg.drop.includes(tag)) {
      flush();
      const text = xmlText(n).replace(/\s+/g, " ").trim();
      note("T1", `${cfg.lang}/${tag}`,
        `<${n.tag}> metadata not modelled${text ? `: ${text.slice(0, 80)}` : ""}`);
      if (text) out.push({ kind: "meta", entries: { [tag]: text } });
    } else if (cfg.heading[tag] !== undefined) {
      flush();
      out.push({ kind: "heading", level: cfg.heading[tag]!,
        children: xmlInlines(n.children, cfg, losses) });
    } else if (cfg.titleTag && tag === cfg.titleTag) {
      flush();
      out.push({ kind: "heading", level: Math.min(depth, 6),
        children: xmlInlines(n.children, cfg, losses) });
    } else if (cfg.section.includes(tag)) {
      flush();
      // body containers don't deepen heading levels; sections do
      const bodyLike = ["body", "taskbody", "conbody", "refbody", "html",
        "main", "map"].includes(tag);
      out.push(...xmlBlocks(n.children, cfg, losses,
        bodyLike ? depth : depth + 1));
    } else if (cfg.para.includes(tag)) {
      flush();
      const inlines = xmlInlines(n.children, cfg, losses);
      if (inlines.length) out.push({ kind: "para", children: inlines });
      // block children inside a para (lists etc.) still lift
      const blockKids = xmlKids(n).filter((k) =>
        cfg.listU.includes(localTag(k.tag)) || cfg.listO.includes(localTag(k.tag)));
      if (blockKids.length) out.push(...xmlBlocks(blockKids, cfg, losses, depth));
    } else if (cfg.listU.includes(tag) || cfg.listO.includes(tag)) {
      flush();
      const items: DocListItem[] = xmlKids(n)
        .filter((k) => cfg.item.includes(localTag(k.tag)) || true)
        .map((k) => ({ blocks: xmlBlocks(k.children, cfg, losses, depth) }));
      out.push({ kind: "list", ordered: cfg.listO.includes(tag), items });
    } else if (cfg.codeBlock.includes(tag)) {
      flush();
      out.push({ kind: "code",
        ...(n.attrs.language || n.attrs.lang
          ? { lang: n.attrs.language ?? n.attrs.lang } : {}),
        text: xmlText(n).replace(/^\n|\n$/g, "") });
    } else if (cfg.quote.includes(tag)) {
      flush();
      out.push({ kind: "quote", blocks: xmlBlocks(n.children, cfg, losses, depth) });
    } else if (tag === "table" || tag === "simpletable" || tag === "informaltable") {
      flush();
      out.push(xmlTable(n, cfg, losses));
    } else if (tag === "hr") { flush(); out.push({ kind: "hr" }); }
    else if (tag === "math") {
      flush();
      out.push({ kind: "math", tex: mathmlToTex(n, losses) });
    } else if (cfg.image.includes(tag)) {
      flush();
      out.push({ kind: "para", children: xmlInlines([n], cfg, losses) });
    } else if (["b", "strong", "i", "em", "code", "a", "span", "sub", "sup",
      "u", "s", "del", "phrase", "term", "xref", "keyword", "varname",
      "filename", "literal", "emphasis", "citetitle", "ulink", "link",
      "menuchoice", "guilabel", "replaceable", "userinput", "systemitem",
      "option", "command", "function", "parameter", "type", "constant",
      "errorcode", "envar", "application", "firstterm", "wordasword",
      "foreignphrase", "trademark", "abbrev", "acronym", "date", "personname"]
      .includes(tag)) {
      inlineBuf.push(n);
    } else {
      flush();
      note("T1", `${cfg.lang}/${tag}`,
        `<${n.tag}> kept as a generic element block; ${cfg.lang} semantics not modelled`);
      out.push({ kind: "element", tag: n.tag, attrs: { ...n.attrs },
        blocks: xmlBlocks(n.children, cfg, losses, depth) });
    }
  }
  flush();
  return out;
}

function xmlTable(n: XmlNode, cfg: XmlDocCfg, losses: Losses): DocBlock {
  const rows: DocInline[][][] = [];
  let header: DocInline[][] | undefined;
  const walk = (node: XmlNode, inHead: boolean) => {
    for (const k of xmlKids(node)) {
      const t = localTag(k.tag);
      if (t === "thead") walk(k, true);
      else if (t === "tbody" || t === "tgroup") walk(k, inHead);
      else if (t === "row" || t === "tr" || t === "strow") {
        const cells = xmlKids(k).map((c) =>
          xmlInlines(c.children, cfg, losses));
        if (inHead || t === "strow" && !header && rows.length === 0 &&
            xmlKids(k).some((c) => localTag(c.tag) === "th"))
          header = cells;
        else rows.push(cells);
      } else if (t === "title" || t === "caption") {
        losses.t1(`${cfg.lang}/table-caption`,
          `table caption kept as a leading row: ${xmlText(k).trim().slice(0, 60)}`);
        rows.unshift([[{ kind: "text", text: xmlText(k).trim() }]]);
      }
    }
  };
  walk(n, false);
  return { kind: "table", ...(header ? { header } : {}), rows };
}

// ------------------------------------------------ MathML <-> TeX (subset)
// Presentation MathML: mi/mn/mo/mtext, mrow, msup/msub/msubsup, mfrac,
// msqrt/mroot, mfenced, mtable rows. Anything else: T1, children kept.
function mathmlToTex(n: XmlNode, losses: Losses): string {
  const note = once(losses);
  const conv = (node: XmlNode): string => {
    const tag = localTag(node.tag);
    const kids = xmlKids(node);
    const all = () => kids.map(conv).join(" ");
    switch (tag) {
      case "math": case "mrow": case "mstyle": case "mpadded":
      case "semantics": return all();
      case "mi": case "mn": case "mo": case "mtext": case "ms":
        return xmlText(node).trim();
      case "msup": return `${conv(kids[0]!)}^{${conv(kids[1]!)}}`;
      case "msub": return `${conv(kids[0]!)}_{${conv(kids[1]!)}}`;
      case "msubsup":
        return `${conv(kids[0]!)}_{${conv(kids[1]!)}}^{${conv(kids[2]!)}}`;
      case "mfrac": return `\\frac{${conv(kids[0]!)}}{${conv(kids[1]!)}}`;
      case "msqrt": return `\\sqrt{${all()}}`;
      case "mroot": return `\\sqrt[${conv(kids[1]!)}]{${conv(kids[0]!)}}`;
      case "mfenced": {
        const open = node.attrs.open ?? "(", close = node.attrs.close ?? ")";
        return `${open}${kids.map(conv).join(", ")}${close}`;
      }
      case "mtable":
        return `\\begin{matrix}${kids.map(conv).join(" \\\\ ")}\\end{matrix}`;
      case "mtr": return kids.map(conv).join(" & ");
      case "mtd": return all();
      case "mspace": return "\\;";
      case "annotation":
        note("T1", "mathml/annotation",
          `annotation (${node.attrs.encoding ?? "?"}) dropped; presentation kept`);
        return "";
      default:
        note("T1", `mathml/${tag}`,
          `<${node.tag}> has no TeX subset form; children kept in order`);
        return all() || xmlText(node).trim();
    }
  };
  return conv(n).replace(/\s+/g, " ").trim();
}

/** TeX subset -> MathML: identifiers, numbers, operators, ^ _ \frac \sqrt. */
function texToMathml(tex: string, losses: Losses): XmlNode {
  let i = 0;
  const note = once(losses);
  const parseGroup = (): XmlNode[] => {
    const out: XmlNode[] = [];
    while (i < tex.length && tex[i] !== "}") {
      const c = tex[i]!;
      if (/\s/.test(c)) { i++; continue; }
      if (c === "^" || c === "_") {
        i++;
        const base = out.pop() ?? { tag: "mi", attrs: {}, children: [""] };
        const arg = parseAtom();
        const prev = base.tag;
        if ((c === "^" && prev === "msub") || (c === "_" && prev === "msup")) {
          const sub = c === "_" ? arg : base.children[1] as XmlNode;
          const sup = c === "^" ? arg : base.children[1] as XmlNode;
          out.push({ tag: "msubsup", attrs: {},
            children: [base.children[0] as XmlNode, sub, sup] });
        } else {
          out.push({ tag: c === "^" ? "msup" : "msub", attrs: {},
            children: [base, arg] });
        }
        continue;
      }
      out.push(parseAtom());
    }
    return out;
  };
  const parseAtom = (): XmlNode => {
    while (i < tex.length && /\s/.test(tex[i]!)) i++;
    const c = tex[i] ?? "";
    if (c === "{") {
      i++;
      const kids = parseGroup();
      if (tex[i] === "}") i++;
      return kids.length === 1 ? kids[0]!
        : { tag: "mrow", attrs: {}, children: kids };
    }
    if (c === "\\") {
      const m = /^\\([a-zA-Z]+)/.exec(tex.slice(i));
      const cmd = m?.[1] ?? "";
      i += 1 + cmd.length;
      if (cmd === "frac") {
        const a = parseAtom(), b = parseAtom();
        return { tag: "mfrac", attrs: {}, children: [a, b] };
      }
      if (cmd === "sqrt") {
        if (tex[i] === "[") {
          const end = tex.indexOf("]", i);
          const idx = tex.slice(i + 1, end < 0 ? tex.length : end);
          i = end < 0 ? tex.length : end + 1;
          return { tag: "mroot", attrs: {}, children: [parseAtom(),
            texToMathml(idx, losses).children[0] as XmlNode ??
              { tag: "mn", attrs: {}, children: [idx] }] };
        }
        return { tag: "msqrt", attrs: {}, children: [parseAtom()] };
      }
      const GREEK: Record<string, string> = {
        alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε",
        theta: "θ", lambda: "λ", mu: "μ", pi: "π", sigma: "σ", phi: "φ",
        omega: "ω", infty: "∞", sum: "∑", prod: "∏", int: "∫",
        cdot: "·", times: "×", leq: "≤", geq: "≥", neq: "≠", pm: "±",
        rightarrow: "→", leftarrow: "←", in: "∈", subset: "⊂",
      };
      if (GREEK[cmd])
        return { tag: /sum|prod|int|cdot|times|leq|geq|neq|pm|rightarrow|leftarrow|in|subset/.test(cmd)
          ? "mo" : "mi", attrs: {}, children: [GREEK[cmd]!] };
      note("T1", `mathml/tex-${cmd || "escape"}`,
        `TeX \\${cmd} has no MathML subset form; kept as identifier text`);
      return { tag: "mi", attrs: {}, children: [cmd] };
    }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9]+(\.[0-9]+)?/.exec(tex.slice(i))!;
      i += m[0].length;
      return { tag: "mn", attrs: {}, children: [m[0]] };
    }
    if (/[a-zA-Z]/.test(c)) { i++; return { tag: "mi", attrs: {}, children: [c] }; }
    i++;
    return { tag: "mo", attrs: {}, children: [c] };
  };
  const kids = parseGroup();
  return { tag: "math", attrs: { xmlns: "http://www.w3.org/1998/Math/MathML" },
    children: kids };
}

// ------------------------------------------------ DocBlocks -> XML (shared)
type XmlEmitCfg = {
  lang: string;
  root: (body: XmlNode[], meta: Record<string, DocData>, losses: Losses) => XmlNode;
  heading: (level: number) => string;
  /** level>1 heading wrapper (section) for title-only vocabularies */
  sectionTag?: string;
  strongAttrs?: Record<string, string>;
  hrOk?: boolean; // false: no <hr> in vocabulary (DITA/DocBook)
  codeAttrs?: (lang: string) => Record<string, string>;
  para: string; strong: string; em: string; codeInline: string;
  codeBlock: string; quote: string; listU: string; listO: string;
  item: string; link: (href: string, kids: XmlNode[]) => XmlNode;
  image: (src: string, alt: string) => XmlNode;
  table: (b: Extract<DocBlock, { kind: "table" }>,
    cell: (c: DocInline[]) => (XmlNode | string)[]) => XmlNode;
};
function xmlEmitInlines(nodes: DocInline[], cfg: XmlEmitCfg,
  losses: Losses): (XmlNode | string)[] {
  const note = once(losses);
  const out: (XmlNode | string)[] = [];
  for (const n of nodes) {
    switch (n.kind) {
      case "text": out.push(n.text); break;
      case "strong": out.push({ tag: cfg.strong,
        attrs: { ...(cfg.strongAttrs ?? {}) },
        children: xmlEmitInlines(n.children, cfg, losses) }); break;
      case "emphasis": out.push({ tag: cfg.em, attrs: {},
        children: xmlEmitInlines(n.children, cfg, losses) }); break;
      case "strike":
        note("T1", `${cfg.lang}/strike`, "strikethrough bridged as emphasis");
        out.push({ tag: cfg.em, attrs: {},
          children: xmlEmitInlines(n.children, cfg, losses) }); break;
      case "code": out.push({ tag: cfg.codeInline, attrs: {}, children: [n.text] }); break;
      case "link": {
        // keep inline order: text and elements interleaved as authored
        const kids = xmlEmitInlines(n.children, cfg, losses);
        out.push(cfg.link(n.href, kids as XmlNode[]));
        break;
      }
      case "image": out.push(cfg.image(n.src, n.alt)); break;
      case "math": out.push(texToMathml(n.tex, losses)); break;
      case "footnoteRef":
        note("T1", `${cfg.lang}/footnote`, `footnote [${n.id}] kept as text`);
        out.push(`[${n.id}]`); break;
      case "break": out.push({ tag: "br", attrs: {}, children: [] }); break;
      case "raw":
        out.push(rawText(n.lang, n.source, cfg.lang, losses, (s) => s)); break;
    }
  }
  // unwrap #text sentinels from link handling
  const fix = (ns: (XmlNode | string)[]): (XmlNode | string)[] =>
    ns.flatMap((x) => typeof x !== "string" && x.tag === "#text"
      ? x.children : typeof x !== "string"
        ? [{ ...x, children: fix(x.children) }] : [x]);
  return fix(out);
}
function xmlEmitBlocks(blocks: DocBlock[], cfg: XmlEmitCfg,
  losses: Losses): XmlNode[] {
  const note = once(losses);
  const out: XmlNode[] = [];
  for (const b of blocks) {
    switch (b.kind) {
      case "heading": {
        const title: XmlNode = { tag: cfg.heading(b.level), attrs: {},
          children: xmlEmitInlines(b.children, cfg, losses) };
        out.push(b.level > 1 && cfg.sectionTag
          ? { tag: cfg.sectionTag, attrs: {}, children: [title] } : title);
        break;
      }
      case "para":
        out.push({ tag: cfg.para, attrs: {},
          children: xmlEmitInlines(b.children, cfg, losses) }); break;
      case "list":
        out.push({ tag: b.ordered ? cfg.listO : cfg.listU, attrs: {},
          children: b.items.map((it) => {
            if (it.checked !== undefined)
              note("T1", `${cfg.lang}/task-list`,
                "task-list checkbox dropped (no native form in subset)");
            const inner = xmlEmitBlocks(it.blocks, cfg, losses);
            // single para item unwraps to inline content
            const only = it.blocks.length === 1 && it.blocks[0]!.kind === "para"
              ? xmlEmitInlines((it.blocks[0] as Extract<DocBlock, { kind: "para" }>).children, cfg, losses)
              : inner;
            return { tag: cfg.item, attrs: {}, children: only };
          }) }); break;
      case "code":
        out.push({ tag: cfg.codeBlock,
          attrs: b.lang ? (cfg.codeAttrs?.(b.lang) ?? { language: b.lang }) : {},
          children: [b.text] }); break;
      case "quote":
        out.push({ tag: cfg.quote, attrs: {},
          children: xmlEmitBlocks(b.blocks, cfg, losses) }); break;
      case "table":
        out.push(cfg.table(b, (c) => xmlEmitInlines(c, cfg, losses))); break;
      case "hr":
        if (cfg.hrOk === false) {
          note("T1", `${cfg.lang}/hr`,
            `thematic break has no ${cfg.lang} element; dropped, not faked as <hr>`);
          out.push({ tag: "#comment", attrs: {}, children: ["---"] });
        } else out.push({ tag: "hr", attrs: {}, children: [] });
        break;
      case "math": out.push(texToMathml(b.tex, losses)); break;
      case "footnoteDef":
        note("T1", `${cfg.lang}/footnote`, `footnote def [${b.id}] emitted as quote`);
        out.push({ tag: cfg.quote, attrs: {},
          children: xmlEmitBlocks(b.blocks, cfg, losses) }); break;
      case "meta": break; // handled by root()
      case "data":
        note("T1", `${cfg.lang}/data`, "data value emitted as a code listing");
        out.push({ tag: cfg.codeBlock, attrs: { language: "json" },
          children: [JSON.stringify(b.value, null, 2)] }); break;
      case "rule": case "var":
        note("T1", `${cfg.lang}/stylesheet`, "stylesheet rule emitted as a code listing");
        out.push({ tag: cfg.codeBlock, attrs: { language: "css" },
          children: [blockPlain(b)] }); break;
      case "element":
        out.push({ tag: b.tag, attrs: { ...b.attrs },
          children: xmlEmitBlocks(b.blocks, cfg, losses) }); break;
      case "comment":
        out.push({ tag: "#comment", attrs: {}, children: [b.text] }); break;
      case "raw":
        out.push({ tag: "#comment", attrs: {},
          children: [rawText(b.lang, b.source, cfg.lang, losses, (s) => s)] }); break;
    }
  }
  return out;
}
function xmlDocPreset(id: string, name: string, extensions: string[],
  liftCfg: XmlDocCfg, emitCfg: XmlEmitCfg,
  liftWrap?: (roots: XmlNode[], losses: Losses) => DocBlock[]) {
  return docPreset(id, name, extensions,
    (src, losses) => {
      const roots = parseXml(src, liftCfg.lang, losses);
      if (liftWrap) return liftWrap(roots, losses);
      return roots.flatMap((r) => xmlBlocks(r.children, liftCfg, losses));
    },
    (blocks, losses) => {
      const meta = Object.assign({}, ...blocks
        .filter((b) => b.kind === "meta")
        .map((b) => (b as Extract<DocBlock, { kind: "meta" }>).entries));
      const body = xmlEmitBlocks(blocks, emitCfg, losses);
      return `<?xml version="1.0" encoding="UTF-8"?>\n` +
        emitXmlNode(emitCfg.root(body, meta, losses), 0) + "\n";
    });
}
const stdTable = (tableTag: string, headTag: string, rowTag: string,
  headCell: string, cell: string) =>
  (b: Extract<DocBlock, { kind: "table" }>,
   cellFn: (c: DocInline[]) => (XmlNode | string)[]): XmlNode => ({
    tag: tableTag, attrs: {}, children: [
      ...(b.header ? [{ tag: headTag, attrs: {}, children: [
        { tag: rowTag, attrs: {}, children: b.header.map((c) =>
          ({ tag: headCell, attrs: {}, children: cellFn(c) })) }] }] : []),
      { tag: "tbody", attrs: {}, children: b.rows.map((r) =>
        ({ tag: rowTag, attrs: {}, children: r.map((c) =>
          ({ tag: cell, attrs: {}, children: cellFn(c) })) })) },
    ] });

// ---- DITA ------------------------------------------------------------------
// topic/task/concept/reference/map subset: title->heading, body sections,
// p/ul/ol/li, codeblock, note->quote, xref/image, simpletable. conref/
// keyref specialization attributes: T1 (kept as element attrs only when
// the element itself is unmodelled; on modelled elements reported).
export const dita = xmlDocPreset("lang/dita", "DITA", ["dita", "ditamap"],
  { lang: "dita", heading: {}, titleTag: "title",
    para: ["p", "shortdesc", "abstract", "li"], strong: ["b"], em: ["i", "term"],
    codeInline: ["codeph", "filepath", "varname", "userinput", "systemoutput"],
    codeBlock: ["codeblock", "pre"], quote: ["note", "lq", "draft-comment"],
    listU: ["ul", "sl"], listO: ["ol"], item: ["li", "sli"],
    link: ["xref", "link"], image: ["image"],
    section: ["topic", "task", "concept", "reference", "body", "taskbody",
      "conbody", "refbody", "section", "example", "fig", "map", "topicref",
      "steps", "step", "choices", "choice", "context", "result", "prereq",
      "postreq", "cmd", "info", "stepresult", "substeps", "substep"],
    drop: ["prolog", "metadata", "othermeta", "keywords", "author",
      "publisher", "copyright", "critdates", "permissions", "audience",
      "category", "prodinfo", "resourceid"] },
  { lang: "dita",
    root: (body, meta) => {
      const title = typeof meta.title === "string" ? meta.title : "Topic";
      const [first, ...rest] = body;
      const isTitle = first && first.tag === "title";
      return { tag: "topic", attrs: { id: "topic" }, children: [
        isTitle ? first : { tag: "title", attrs: {}, children: [title] },
        { tag: "body", attrs: {}, children: isTitle ? rest : body }] };
    },
    heading: () => "title", sectionTag: "section", hrOk: false,
    para: "p", strong: "b", em: "i",
    codeInline: "codeph", codeBlock: "codeblock", quote: "note",
    listU: "ul", listO: "ol", item: "li",
    link: (href, kids) => ({ tag: "xref", attrs: { href }, children: kids }),
    image: (src, alt) => ({ tag: "image", attrs: { href: src },
      children: alt ? [{ tag: "alt", attrs: {}, children: [alt] }] : [] }),
    table: stdTable("simpletable", "sthead", "strow", "stentry", "stentry") },
  (roots, losses) => {
    const cfg: XmlDocCfg = { lang: "dita", heading: {}, titleTag: "title",
      para: ["p", "shortdesc", "abstract"], strong: ["b"], em: ["i", "term"],
      codeInline: ["codeph", "filepath", "varname", "userinput"],
      codeBlock: ["codeblock", "pre"], quote: ["note", "lq"],
      listU: ["ul", "sl"], listO: ["ol"], item: ["li", "sli"],
      link: ["xref", "link"], image: ["image"],
      section: ["topic", "task", "concept", "reference", "body", "taskbody",
        "conbody", "refbody", "section", "example", "fig", "map", "topicref",
        "steps", "step", "choices", "choice", "context", "result", "prereq",
        "postreq", "cmd", "info", "stepresult", "substeps", "substep"],
      drop: ["prolog", "metadata", "othermeta", "keywords", "author"] };
    const scan = (n: XmlNode) => {
      for (const a of ["conref", "keyref", "conkeyref"])
        if (n.attrs[a])
          losses.t1(`dita/${a}`,
            `${a}="${n.attrs[a]}" reference not resolved; local content only`);
      xmlKids(n).forEach(scan);
    };
    roots.forEach(scan);
    return roots.flatMap((r) => xmlBlocks([r], cfg, losses, 0));
  });

// ---- DocBook ---------------------------------------------------------------
// book/article/chapter/section + title, para/simpara, itemizedlist/
// orderedlist, programlisting/screen, blockquote, emphasis, literal,
// ulink/link, imagedata, informaltable. info metadata -> meta/T1.
export const docbook = xmlDocPreset("lang/docbook", "DocBook", ["dbk"],
  { lang: "docbook", heading: {}, titleTag: "title",
    para: ["para", "simpara", "formalpara"], strong: ["emphasis"],
    em: ["citetitle", "firstterm", "wordasword", "foreignphrase"],
    codeInline: ["literal", "code", "varname", "filename", "userinput",
      "command", "option", "parameter", "function", "type", "constant",
      "envar", "systemitem", "application", "replaceable", "errorcode"],
    codeBlock: ["programlisting", "screen", "literallayout", "synopsis"],
    quote: ["blockquote", "epigraph", "note", "warning", "caution", "tip",
      "important"],
    listU: ["itemizedlist", "simplelist", "variablelist"],
    listO: ["orderedlist"], item: ["listitem", "member", "varlistentry"],
    link: ["ulink", "link", "xref"], image: ["imagedata", "inlinegraphic"],
    section: ["book", "article", "chapter", "section", "sect1", "sect2",
      "sect3", "appendix", "preface", "part", "figure", "example",
      "procedure", "step", "substeps", "mediaobject", "imageobject",
      "inlinemediaobject", "term", "listitem"],
    drop: ["info", "bookinfo", "articleinfo", "author", "editor", "pubdate",
      "copyright", "legalnotice", "abstract", "keywordset", "subjectset"] },
  { lang: "docbook",
    root: (body, meta) => {
      const [first, ...rest] = body;
      const isTitle = first && first.tag === "title";
      return { tag: "article",
        attrs: { xmlns: "http://docbook.org/ns/docbook", version: "5.0" },
        children: [isTitle ? first
          : { tag: "title", attrs: {},
              children: [typeof meta.title === "string" ? meta.title : "Article"] },
          ...(isTitle ? rest : body)] };
    },
    heading: () => "title", sectionTag: "section", hrOk: false,
    para: "para", strong: "emphasis", strongAttrs: { role: "bold" },
    em: "emphasis",
    codeInline: "literal", codeBlock: "programlisting", quote: "blockquote",
    listU: "itemizedlist", listO: "orderedlist", item: "listitem",
    link: (href, kids) => ({ tag: "link", attrs: { "xlink:href": href }, children: kids }),
    image: (src, alt) => ({ tag: "inlinemediaobject", attrs: {}, children: [
      { tag: "imageobject", attrs: {}, children: [
        { tag: "imagedata", attrs: { fileref: src }, children: [] }] },
      ...(alt ? [{ tag: "textobject", attrs: {}, children: [
        { tag: "phrase", attrs: {}, children: [alt] }] }] : [])] }),
    table: stdTable("informaltable", "thead", "row", "entry", "entry") },
  (roots, losses) => {
    // emphasis role="bold" is strong, plain emphasis is em: normalise tags
    const norm = (n: XmlNode) => {
      if (localTag(n.tag) === "emphasis" && n.attrs.role === "bold")
        n.tag = "strong";
      xmlKids(n).forEach(norm);
    };
    roots.forEach(norm);
    const cfg: XmlDocCfg = { lang: "docbook", heading: {}, titleTag: "title",
      para: ["para", "simpara"], strong: ["strong"],
      em: ["emphasis", "citetitle", "firstterm"],
      codeInline: ["literal", "code", "varname", "filename", "userinput",
        "command", "option", "parameter", "function", "type"],
      codeBlock: ["programlisting", "screen", "literallayout"],
      quote: ["blockquote", "note", "warning", "caution", "tip"],
      listU: ["itemizedlist", "simplelist"], listO: ["orderedlist"],
      item: ["listitem", "member"], link: ["ulink", "link"],
      image: ["imagedata", "inlinegraphic"],
      section: ["book", "article", "chapter", "section", "sect1", "sect2",
        "appendix", "preface", "part", "figure", "example", "procedure",
        "step", "mediaobject", "imageobject", "inlinemediaobject"],
      drop: ["info", "bookinfo", "articleinfo", "author", "pubdate"] };
    return roots.flatMap((r) => xmlBlocks([r], cfg, losses, 0));
  });

// ---- XHTML -----------------------------------------------------------------
// Well-formed HTML subset: h1-h6/p/ul/ol/li/pre/blockquote/table/a/img/
// strong/em/code. head -> meta title; script/style T2 (behaviour, not doc).
export const xhtml = docPreset("lang/xhtml", "XHTML", ["xhtml"],
  (src, losses) => {
    const roots = parseXml(src, "xhtml", losses);
    const cfg: XmlDocCfg = { lang: "xhtml",
      heading: { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 },
      para: ["p", "div", "figcaption", "caption", "dt", "dd", "summary"],
      strong: ["strong", "b"], em: ["em", "i", "cite", "dfn", "var"],
      codeInline: ["code", "kbd", "samp", "tt"],
      codeBlock: ["pre"], quote: ["blockquote"],
      listU: ["ul", "dl", "menu"], listO: ["ol"], item: ["li"],
      link: ["a"], image: ["img"],
      section: ["html", "body", "main", "article", "section", "header",
        "footer", "nav", "aside", "figure", "details", "address"],
      drop: ["head"] };
    const scan = (n: XmlNode) => {
      const t = localTag(n.tag);
      if (t === "script" || t === "style")
        losses.t2(`xhtml/${t}`,
          `<${t}> is behaviour/presentation, not document content; refused`);
      if (Object.keys(n.attrs).some((a) => a.startsWith("on")))
        losses.t2("xhtml/event-handler",
          `inline event handler on <${n.tag}> refused`);
      xmlKids(n).forEach(scan);
    };
    roots.forEach(scan);
    const title = roots.flatMap((r) => xmlKids(r))
      .flatMap((r) => xmlKids(r)).find((n) => localTag(n.tag) === "title");
    const blocks = roots.flatMap((r) => xmlBlocks([r], cfg, losses));
    return title
      ? [{ kind: "meta", entries: { title: xmlText(title).trim() } } as DocBlock,
         ...blocks.filter((b) => b.kind !== "meta")]
      : blocks;
  },
  (blocks, losses) => {
    const meta = Object.assign({}, ...blocks
      .filter((b) => b.kind === "meta")
      .map((b) => (b as Extract<DocBlock, { kind: "meta" }>).entries));
    const cfg: XmlEmitCfg = { lang: "xhtml",
      root: (body) => ({ tag: "html",
        attrs: { xmlns: "http://www.w3.org/1999/xhtml", "xml:lang": "en" },
        children: [
          { tag: "head", attrs: {}, children: [
            { tag: "title", attrs: {},
              children: [typeof meta.title === "string" ? meta.title : "Document"] }] },
          { tag: "body", attrs: {}, children: body }] }),
      heading: (l) => `h${Math.min(l, 6)}`,
      codeAttrs: (lang) => ({ class: `language-${lang}` }),
      para: "p", strong: "strong",
      em: "em", codeInline: "code", codeBlock: "pre", quote: "blockquote",
      listU: "ul", listO: "ol", item: "li",
      link: (href, kids) => ({ tag: "a", attrs: { href }, children: kids }),
      image: (src, alt) => ({ tag: "img", attrs: { src, alt }, children: [] }),
      table: stdTable("table", "thead", "tr", "th", "td") };
    return `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" ` +
      `"http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">\n` +
      emitXmlNode(cfg.root(xmlEmitBlocks(blocks, cfg, losses), meta, losses), 0) + "\n";
  });

// ---- SMIL ------------------------------------------------------------------
// Timing/media document: par/seq/excl containers, audio/video/img/text/
// animation media refs with begin/dur. Model: element blocks preserving
// the timing tree; media refs also surface as image/link paras so text
// targets see the content. Timing semantics reported T1, never faked
// as document order equivalence.
export const smil = docPreset("lang/smil", "SMIL", ["smi", "smil"],
  (src, losses) => {
    const roots = parseXml(src, "smil", losses);
    const note = once(losses);
    const MEDIA = ["audio", "video", "img", "text", "animation", "ref",
      "textstream", "brush"];
    const conv = (n: XmlNode): DocBlock[] => {
      const tag = localTag(n.tag);
      if (tag === "head" || tag === "layout" || tag === "root-layout" ||
          tag === "region" || tag === "meta" || tag === "metadata") {
        note("T1", `smil/${tag}`, `<${n.tag}> layout/metadata not modelled`);
        return tag === "meta" && n.attrs.name
          ? [{ kind: "meta", entries: { [n.attrs.name]: n.attrs.content ?? "" } }]
          : [];
      }
      if (MEDIA.includes(tag)) {
        const srcAttr = n.attrs.src ?? "";
        note("T1", "smil/timing",
          "SMIL timing (begin/dur/end) preserved as element attrs only; " +
          "document order is not playback order");
        const label = `${tag}: ${srcAttr}` +
          (n.attrs.begin ? ` begin=${n.attrs.begin}` : "") +
          (n.attrs.dur ? ` dur=${n.attrs.dur}` : "");
        return [{ kind: "element", tag: n.tag, attrs: { ...n.attrs },
          blocks: [{ kind: "para", children: tag === "img"
            ? [{ kind: "image", src: srcAttr, alt: n.attrs.alt ?? label }]
            : [{ kind: "link", href: srcAttr,
                 children: [{ kind: "text", text: label }] }] }] }];
      }
      if (["smil", "body", "par", "seq", "excl", "switch", "a", "area"]
          .includes(tag)) {
        if (["par", "seq", "excl"].includes(tag))
          note("T1", "smil/timing",
            `<${tag}> timing container preserved as element block`);
        const kids = xmlKids(n).flatMap(conv);
        return ["par", "seq", "excl", "switch"].includes(tag)
          ? [{ kind: "element", tag: n.tag, attrs: { ...n.attrs }, blocks: kids }]
          : kids;
      }
      note("T1", `smil/${tag}`, `<${n.tag}> kept as generic element block`);
      return [{ kind: "element", tag: n.tag, attrs: { ...n.attrs },
        blocks: xmlKids(n).flatMap(conv) }];
    };
    return roots.flatMap(conv);
  },
  (blocks, losses) => {
    const note = once(losses);
    const mediaOf = (b: DocBlock): XmlNode[] => {
      switch (b.kind) {
        case "element":
          if (["par", "seq", "excl", "switch", "audio", "video", "img",
               "text", "animation", "ref"].includes(localTag(b.tag)))
            return [{ tag: b.tag, attrs: { ...b.attrs },
              children: ["par", "seq", "excl", "switch"].includes(localTag(b.tag))
                ? b.blocks.flatMap(mediaOf) : [] }];
          note("T1", `smil/${localTag(b.tag)}`,
            `element <${b.tag}> has no SMIL timing form; children kept`);
          return b.blocks.flatMap(mediaOf);
        case "para": {
          const img = b.children.find((c) => c.kind === "image");
          const link = b.children.find((c) => c.kind === "link");
          if (img && img.kind === "image")
            return [{ tag: "img", attrs: { src: img.src, alt: img.alt }, children: [] }];
          if (link && link.kind === "link")
            return [{ tag: "ref", attrs: { src: link.href }, children: [] }];
          note("T1", "smil/text", "prose paragraph has no SMIL media form; dropped from timing tree");
          return [];
        }
        case "heading": case "list": case "table": case "code":
        case "quote": case "math": case "data": case "rule": case "var":
          note("T1", `smil/${b.kind}`,
            `${b.kind} block has no SMIL media/timing form; not emitted`);
          return [];
        case "meta": case "comment": case "hr": case "footnoteDef":
          return [];
        case "raw":
          losses.t2(`raw/${b.lang}`, `raw ${b.lang} cannot emit as smil`);
          return [];
      }
    };
    const meta = Object.assign({}, ...blocks
      .filter((b) => b.kind === "meta")
      .map((b) => (b as Extract<DocBlock, { kind: "meta" }>).entries));
    const root: XmlNode = { tag: "smil",
      attrs: { xmlns: "http://www.w3.org/ns/SMIL" },
      children: [
        { tag: "head", attrs: {}, children: Object.entries(meta).map(([k, v]) =>
          ({ tag: "meta", attrs: { name: k, content: String(v) }, children: [] })) },
        { tag: "body", attrs: {}, children: (() => {
          const media = blocks.flatMap(mediaOf);
          return media.length === 1 &&
              ["par", "seq", "excl", "switch"].includes(localTag(media[0]!.tag))
            ? media
            : [{ tag: "seq", attrs: {}, children: media }];
        })() }] };
    return `<?xml version="1.0" encoding="UTF-8"?>\n` + emitXmlNode(root, 0) + "\n";
  });

// ---- MathML ----------------------------------------------------------------
// A MathML document is one display-math block (TeX canonical in DocIR).
// Content MathML (apply/ci/cn) lifts through the same converter with T1s.
export const mathml = docPreset("lang/mathml", "MathML", ["mml"],
  (src, losses) => {
    const roots = parseXml(src, "mathml", losses);
    const math = roots.find((r) => localTag(r.tag) === "math") ?? roots[0];
    if (!math) { losses.t2("mathml/parse", "no <math> root element"); return []; }
    if (roots.length > 1)
      losses.t1("mathml/multi-root",
        `${roots.length} top-level elements; only the first <math> lifted`);
    return [{ kind: "math", tex: mathmlToTex(math, losses) }];
  },
  (blocks, losses) => {
    const maths = blocks.filter((b) => b.kind === "math");
    const other = blocks.filter((b) => b.kind !== "math" && b.kind !== "meta" &&
      b.kind !== "comment");
    if (other.length)
      losses.t1("mathml/document",
        `${other.length} non-math block(s) (${other.map((b) => b.kind).join(", ")}) ` +
        `have no MathML form; only math emitted`);
    if (!maths.length) {
      losses.t2("mathml/shape", "MathML needs a math block; none present");
      return emitXmlNode(texToMathml("", losses), 0) + "\n";
    }
    if (maths.length > 1)
      losses.t1("mathml/multi-math",
        `${maths.length} math blocks joined with + into one <math>`);
    const tex = maths.map((b) =>
      (b as Extract<DocBlock, { kind: "math" }>).tex).join(" + ");
    return `<?xml version="1.0" encoding="UTF-8"?>\n` +
      emitXmlNode(texToMathml(tex, losses), 0) + "\n";
  });

// ================================================================ markdown core
// Small markdown subset for MDX/Quarto/R Markdown (the full Markdown
// preset lives in markup.ts; these dialects need their own hooks for
// JSX, executable cells, callouts and chunk options).
function mdInlines(src: string, lang: string, losses: Losses): DocInline[] {
  const out: DocInline[] = [];
  let buf = "";
  const flush = () => { if (buf) out.push({ kind: "text", text: buf }); buf = ""; };
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    let m: RegExpExecArray | null;
    if ((m = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/.exec(rest))) {
      flush();
      out.push({ kind: "image", src: m[2]!, alt: m[1]!,
        ...(m[3] ? { title: m[3] } : {}) });
      i += m[0].length;
    } else if ((m = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/.exec(rest))) {
      flush();
      out.push({ kind: "link", href: m[2]!,
        ...(m[3] ? { title: m[3] } : {}),
        children: mdInlines(m[1]!, lang, losses) });
      i += m[0].length;
    } else if ((m = /^`([^`]+)`/.exec(rest))) {
      flush();
      // R Markdown inline code `r expr` executes: keep raw, never as text
      if (lang === "rmarkdown" && /^r\s/.test(m[1]!)) {
        losses.t1("rmarkdown/inline-r",
          "inline R expression kept raw; it executes at render time");
        out.push({ kind: "raw", lang: "rmarkdown", source: m[0] });
      } else out.push({ kind: "code", text: m[1]! });
      i += m[0].length;
    } else if ((m = /^\*\*([^*]+)\*\*/.exec(rest)) ||
               (m = /^__([^_]+)__/.exec(rest))) {
      flush();
      out.push({ kind: "strong", children: mdInlines(m[1]!, lang, losses) });
      i += m[0].length;
    } else if ((m = /^\*([^*]+)\*/.exec(rest)) ||
               (m = /^_([^_]+)_/.exec(rest))) {
      flush();
      out.push({ kind: "emphasis", children: mdInlines(m[1]!, lang, losses) });
      i += m[0].length;
    } else if ((m = /^~~([^~]+)~~/.exec(rest))) {
      flush();
      out.push({ kind: "strike", children: mdInlines(m[1]!, lang, losses) });
      i += m[0].length;
    } else if ((m = /^\$([^$]+)\$/.exec(rest))) {
      flush();
      out.push({ kind: "math", tex: m[1]! });
      i += m[0].length;
    } else if ((m = /^\[\^([^\]]+)\]/.exec(rest))) {
      flush();
      out.push({ kind: "footnoteRef", id: m[1]! });
      i += m[0].length;
    } else if (lang === "mdx" && rest.startsWith("{")) {
      const end = rest.indexOf("}");
      if (end > 0) {
        flush();
        losses.t1("mdx/expression",
          "MDX {expression} kept raw; it evaluates at render time");
        out.push({ kind: "raw", lang: "mdx", source: rest.slice(0, end + 1) });
        i += end + 1;
      } else { buf += rest[0]; i++; }
    } else if (lang === "mdx" && /^<\/?[A-Z]/.test(rest)) {
      const end = rest.indexOf(">");
      if (end > 0) {
        flush();
        losses.t1("mdx/component",
          "inline JSX component kept raw; props/children not modelled");
        out.push({ kind: "raw", lang: "mdx", source: rest.slice(0, end + 1) });
        i += end + 1;
      } else { buf += rest[0]; i++; }
    } else { buf += rest[0]; i++; }
  }
  flush();
  return normalizeInlines(out);
}

type MdDialect = "mdx" | "quarto" | "rmarkdown";
function liftMarkdownFamily(src: string, lang: MdDialect,
  losses: Losses): DocBlock[] {
  const ls = lines(src);
  const blocks: DocBlock[] = [];
  let i = 0;
  // YAML frontmatter
  if (ls[0]?.trim() === "---") {
    const end = ls.findIndex((l, k) => k > 0 && (l.trim() === "---" || l.trim() === "..."));
    if (end > 0) {
      const entries = parseYaml(ls.slice(1, end).join("\n"), losses);
      if (isObj(entries)) blocks.push({ kind: "meta", entries });
      else losses.t1(`${lang}/frontmatter`, "frontmatter is not a mapping; dropped");
      i = end + 1;
    }
  }
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) {
      const inlines = mdInlines(para.join(" "), lang, losses);
      if (inlines.length) blocks.push({ kind: "para", children: inlines });
      para = [];
    }
  };
  while (i < ls.length) {
    const line = ls[i]!;
    const t = line.trim();
    let m: RegExpExecArray | null;
    if (!t) { flushPara(); i++; continue; }
    // fenced code / executable cell: ```{python} ```{r opts} ```js
    if ((m = /^```+\s*(.*)$/.exec(t))) {
      flushPara();
      const info = m[1]!.trim();
      const body: string[] = [];
      i++;
      while (i < ls.length && !/^```+\s*$/.test(ls[i]!.trim())) body.push(ls[i++]!);
      i++; // closing fence
      const cell = /^\{\s*([A-Za-z0-9_-]+)([^}]*)\}$/.exec(info);
      if (cell) {
        const opts = cell[2]!.trim();
        // Quarto cell options live in leading #| lines
        const hashOpts = body.filter((l) => l.trim().startsWith("#|"));
        if (opts || hashOpts.length)
          losses.t1(`${lang}/cell-options`,
            `executable cell options not modelled: ${[opts, ...hashOpts].join(" ").slice(0, 80)}`);
        blocks.push({ kind: "code", lang: cell[1]!,
          text: body.filter((l) => !l.trim().startsWith("#|")).join("\n") });
      } else {
        blocks.push({ kind: "code",
          ...(info ? { lang: info.split(/\s/)[0]! } : {}),
          text: body.join("\n") });
      }
      continue;
    }
    // MDX import/export and block JSX components: raw, T2 cross-format
    if (lang === "mdx" && /^(import|export)\s/.test(t)) {
      flushPara();
      losses.t1("mdx/module",
        `${t.split(/\s/)[0]} statement kept raw; module scope not modelled`);
      blocks.push({ kind: "raw", lang: "mdx", source: t });
      i++;
      continue;
    }
    if (lang === "mdx" && /^<[A-Z]/.test(t)) {
      flushPara();
      const body = [line];
      const tag = /^<([A-Za-z][\w.]*)/.exec(t)![1]!;
      i++;
      if (!t.endsWith("/>") && !t.includes(`</${tag}>`))
        while (i < ls.length) {
          body.push(ls[i]!);
          if (ls[i]!.includes(`</${tag}>`)) { i++; break; }
          i++;
        }
      losses.t1("mdx/component",
        `<${tag}> component kept raw; props/children not modelled`);
      blocks.push({ kind: "raw", lang: "mdx", source: body.join("\n") });
      continue;
    }
    // Quarto/Pandoc fenced div ::: {.callout-note} ... :::
    if (lang !== "mdx" && (m = /^:::\s*(.*)$/.exec(t))) {
      flushPara();
      const spec = m[1]!.trim();
      const body: string[] = [];
      i++;
      let depth = 1;
      while (i < ls.length) {
        if (/^:::\s*\S/.test(ls[i]!.trim())) depth++;
        else if (/^:::\s*$/.test(ls[i]!.trim()) && --depth === 0) { i++; break; }
        body.push(ls[i++]!);
      }
      const inner = liftMarkdownFamily(body.join("\n"), lang, losses);
      const callout = /callout-(\w+)/.exec(spec);
      if (callout) {
        losses.t1("quarto/callout",
          `callout-${callout[1]} bridged as quote with element wrapper`);
        blocks.push({ kind: "element", tag: "callout",
          attrs: { type: callout[1]! }, blocks: inner });
      } else {
        losses.t1(`${lang}/fenced-div`,
          `fenced div (${spec || "plain"}) kept as element block`);
        blocks.push({ kind: "element", tag: "div",
          attrs: spec ? { class: spec.replace(/[{}]/g, "").trim() } : {},
          blocks: inner });
      }
      continue;
    }
    if ((m = /^(#{1,6})\s+(.+)$/.exec(t))) {
      flushPara();
      blocks.push({ kind: "heading", level: m[1]!.length,
        children: mdInlines(m[2]!.replace(/\s*\{#[^}]*\}\s*$/, ""), lang, losses) });
      if (/\{#/.test(m[2]!))
        losses.t1(`${lang}/heading-id`, "explicit heading id dropped");
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
      flushPara(); blocks.push({ kind: "hr" }); i++; continue;
    }
    if ((m = /^\[\^([^\]]+)\]:\s*(.*)$/.exec(t))) {
      flushPara();
      blocks.push({ kind: "footnoteDef", id: m[1]!,
        blocks: [{ kind: "para", children: mdInlines(m[2]!, lang, losses) }] });
      i++;
      continue;
    }
    if (t.startsWith(">")) {
      flushPara();
      const body: string[] = [];
      while (i < ls.length && ls[i]!.trim().startsWith(">"))
        body.push(ls[i++]!.trim().replace(/^>\s?/, ""));
      blocks.push({ kind: "quote",
        blocks: liftMarkdownFamily(body.join("\n"), lang, losses) });
      continue;
    }
    if (t.startsWith("$$")) {
      flushPara();
      const body = [t.replace(/^\$\$/, "")];
      i++;
      if (!t.endsWith("$$") || t.length <= 4)
        while (i < ls.length) {
          const l = ls[i++]!;
          if (l.trim().endsWith("$$")) { body.push(l.replace(/\$\$\s*$/, "")); break; }
          body.push(l);
        }
      else body[0] = body[0]!.replace(/\$\$$/, "");
      blocks.push({ kind: "math", tex: body.join("\n").trim() });
      continue;
    }
    // pipe table
    if (t.includes("|") && i + 1 < ls.length &&
        /^\|?[\s:|-]+\|?$/.test(ls[i + 1]!.trim()) &&
        ls[i + 1]!.includes("-")) {
      flushPara();
      const cells = (s: string) => s.trim().replace(/^\||\|$/g, "")
        .split("|").map((c) => mdInlines(c.trim(), lang, losses));
      const header = cells(t);
      i += 2;
      const rows: DocInline[][][] = [];
      while (i < ls.length && ls[i]!.includes("|") && ls[i]!.trim())
        rows.push(cells(ls[i++]!));
      blocks.push({ kind: "table", header, rows });
      continue;
    }
    // lists (flat + one nesting level by indent)
    if (/^(\s*)([-*+]|\d+[.)])\s+/.test(line)) {
      flushPara();
      const items: { level: number; ordered: boolean; checked?: boolean;
        children: DocInline[] }[] = [];
      while (i < ls.length) {
        const lm = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(ls[i]!);
        if (!lm) break;
        let text = lm[3]!;
        let checked: boolean | undefined;
        const task = /^\[([ xX])\]\s+(.*)$/.exec(text);
        if (task) { checked = task[1]!.toLowerCase() === "x"; text = task[2]!; }
        items.push({ level: Math.floor(lm[1]!.length / 2),
          ordered: /\d/.test(lm[2]!), ...(checked !== undefined ? { checked } : {}),
          children: mdInlines(text, lang, losses) });
        i++;
      }
      const root: DocListItem[] = [];
      const stack: { level: number; items: DocListItem[] }[] =
        [{ level: items[0]!.level, items: root }];
      for (const it of items) {
        while (stack.length > 1 && it.level < stack[stack.length - 1]!.level)
          stack.pop();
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
          ...(it.checked !== undefined ? { checked: it.checked } : {}) });
      }
      blocks.push({ kind: "list", ordered: items[0]!.ordered, items: root });
      continue;
    }
    para.push(t);
    i++;
  }
  flushPara();
  return blocks;
}

function mdEmitInlines(nodes: DocInline[], lang: string,
  losses: Losses): string {
  return nodes.map((n): string => {
    switch (n.kind) {
      case "text": return n.text;
      case "strong": return `**${mdEmitInlines(n.children, lang, losses)}**`;
      case "emphasis": return `*${mdEmitInlines(n.children, lang, losses)}*`;
      case "strike": return `~~${mdEmitInlines(n.children, lang, losses)}~~`;
      case "code": return `\`${n.text}\``;
      case "link":
        return `[${mdEmitInlines(n.children, lang, losses)}](${n.href}` +
          `${n.title ? ` "${n.title}"` : ""})`;
      case "image": return `![${n.alt}](${n.src}${n.title ? ` "${n.title}"` : ""})`;
      case "math": return `$${n.tex}$`;
      case "footnoteRef": return `[^${n.id}]`;
      case "break": return "  \n";
      case "raw": return rawText(n.lang, n.source, lang, losses, (s) => s);
    }
  }).join("");
}
function emitMarkdownFamily(blocks: DocBlock[], lang: MdDialect,
  losses: Losses): string {
  const out: string[] = [];
  const list = (b: Extract<DocBlock, { kind: "list" }>, depth: number): string[] =>
    b.items.flatMap((it, idx) => {
      const pad = "  ".repeat(depth);
      const marker = b.ordered ? `${idx + 1}.` : "-";
      const check = it.checked !== undefined ? `[${it.checked ? "x" : " "}] ` : "";
      const first = it.blocks.find((x) => x.kind === "para" || x.kind === "heading");
      const head = `${pad}${marker} ${check}` +
        (first && "children" in first ? mdEmitInlines(first.children, lang, losses) : "");
      const rest = it.blocks.filter((x) => x !== first).flatMap((x) =>
        x.kind === "list" ? list(x, depth + 1)
          : emitMarkdownFamily([x], lang, losses).split("\n")
              .map((l) => "  ".repeat(depth + 1) + l));
      return [head, ...rest];
    });
  for (const b of blocks) {
    switch (b.kind) {
      case "meta":
        out.unshift(`---\n${emitYaml(b.entries).trimEnd()}\n---`);
        break;
      case "heading":
        out.push(`${"#".repeat(b.level)} ${mdEmitInlines(b.children, lang, losses)}`);
        break;
      case "para": out.push(mdEmitInlines(b.children, lang, losses)); break;
      case "list": out.push(list(b, 0).join("\n")); break;
      case "code": {
        // executable-cell dialects: quarto/rmarkdown code cells are {lang}
        const info = b.lang
          ? (lang === "mdx" ? b.lang : `{${b.lang}}`) : "";
        out.push("```" + info + "\n" + b.text + "\n```");
        break;
      }
      case "quote":
        out.push(emitMarkdownFamily(b.blocks, lang, losses)
          .split("\n").map((l) => `> ${l}`).join("\n"));
        break;
      case "table": {
        const row = (r: DocInline[][]) =>
          `| ${r.map((c) => mdEmitInlines(c, lang, losses)).join(" | ")} |`;
        const head = b.header ?? b.rows[0] ?? [];
        out.push([row(head),
          `| ${head.map(() => "---").join(" | ")} |`,
          ...(b.header ? b.rows : b.rows.slice(1)).map(row)].join("\n"));
        break;
      }
      case "hr": out.push("---"); break;
      case "math": out.push(`$$\n${b.tex}\n$$`); break;
      case "footnoteDef":
        out.push(`[^${b.id}]: ${b.blocks.map(blockPlain).join(" ")}`); break;
      case "element":
        if (b.tag === "callout" && lang === "quarto")
          out.push(`::: {.callout-${b.attrs.type ?? "note"}}\n` +
            emitMarkdownFamily(b.blocks, lang, losses) + "\n:::");
        else if (b.tag === "div" && lang !== "mdx")
          out.push(`::: {${b.attrs.class ?? ""}}\n` +
            emitMarkdownFamily(b.blocks, lang, losses) + "\n:::");
        else {
          losses.t1(`${lang}/element`,
            `element <${b.tag}> bridged as its contents`);
          out.push(emitMarkdownFamily(b.blocks, lang, losses));
        }
        break;
      case "data":
        losses.t1(`${lang}/data`, "data value emitted as a JSON code fence");
        out.push("```json\n" + JSON.stringify(b.value, null, 2) + "\n```");
        break;
      case "rule": case "var":
        losses.t1(`${lang}/stylesheet`, "stylesheet emitted as a CSS code fence");
        out.push("```css\n" + blockPlain(b) + "\n```");
        break;
      case "comment": out.push(`<!-- ${b.text} -->`); break;
      case "raw": out.push(rawText(b.lang, b.source, lang, losses, (s) => s)); break;
    }
  }
  return out.filter((s) => s !== "").join("\n\n") + "\n";
}

export const mdx = docPreset("lang/mdx", "MDX", ["mdx"],
  (s, l) => liftMarkdownFamily(s, "mdx", l),
  (b, l) => emitMarkdownFamily(b, "mdx", l));
export const quarto = docPreset("lang/quarto", "Quarto", ["qmd"],
  (s, l) => liftMarkdownFamily(s, "quarto", l),
  (b, l) => emitMarkdownFamily(b, "quarto", l));
export const rmarkdown = docPreset("lang/rmarkdown", "R Markdown", ["rmd"],
  (s, l) => liftMarkdownFamily(s, "rmarkdown", l),
  (b, l) => emitMarkdownFamily(b, "rmarkdown", l));

// ---- Jupyter Notebook ------------------------------------------------------
// nbformat 4 JSON: markdown cells lift through the markdown core, code
// cells keep their language, raw cells stay raw. Outputs/execution_count
// are runtime state: T1 on lift, never fabricated on emit.
export const jupyter = docPreset("lang/jupyter", "Jupyter Notebook", ["ipynb"],
  (src, losses) => {
    let nb: DocData;
    try { nb = JSON.parse(src) as DocData; }
    catch (e) { throw new Error(`invalid notebook JSON: ${(e as Error).message}`); }
    if (!isObj(nb) || !Array.isArray(nb.cells))
      throw new Error("not a Jupyter notebook: no cells array");
    const meta = isObj(nb.metadata) ? nb.metadata : {};
    const kernel = isObj(meta.kernelspec) ? meta.kernelspec : {};
    const langInfo = isObj(meta.language_info) ? meta.language_info : {};
    const codeLang = typeof langInfo.name === "string" ? langInfo.name
      : typeof kernel.language === "string" ? kernel.language : "python";
    const blocks: DocBlock[] = [];
    const entries: Record<string, DocData> = {};
    if (typeof meta.title === "string") entries.title = meta.title;
    entries.kernel = typeof kernel.name === "string" ? kernel.name : codeLang;
    blocks.push({ kind: "meta", entries });
    let outputs = 0;
    for (const cell of nb.cells as DocData[]) {
      if (!isObj(cell)) continue;
      const source = Array.isArray(cell.source)
        ? cell.source.map(String).join("")
        : typeof cell.source === "string" ? cell.source : "";
      if (cell.cell_type === "markdown")
        blocks.push(...liftMarkdownFamily(source, "quarto", losses));
      else if (cell.cell_type === "code") {
        if (Array.isArray(cell.outputs) && cell.outputs.length)
          outputs += cell.outputs.length;
        blocks.push({ kind: "code", lang: codeLang,
          text: source.replace(/\n$/, "") });
      } else if (cell.cell_type === "raw") {
        losses.t1("jupyter/raw-cell", "raw cell kept verbatim");
        blocks.push({ kind: "raw", lang: "jupyter", source });
      } else
        losses.t1("jupyter/cell-type",
          `unknown cell_type ${String(cell.cell_type)} kept as raw`);
    }
    if (outputs)
      losses.t1("jupyter/outputs",
        `${outputs} cell output(s) are runtime state and are not lifted`);
    return blocks;
  },
  (blocks, losses) => {
    const meta = Object.assign({}, ...blocks
      .filter((b) => b.kind === "meta")
      .map((b) => (b as Extract<DocBlock, { kind: "meta" }>).entries));
    const cells: DocData[] = [];
    let mdBuf: DocBlock[] = [];
    const flushMd = () => {
      if (!mdBuf.length) return;
      const text = emitMarkdownFamily(mdBuf, "quarto", losses);
      cells.push({ cell_type: "markdown", metadata: {},
        source: text.split("\n").map((l, k, a) => k < a.length - 1 ? l + "\n" : l)
          .filter((l) => l !== "") });
      mdBuf = [];
    };
    for (const b of blocks) {
      if (b.kind === "meta") continue;
      if (b.kind === "code") {
        flushMd();
        cells.push({ cell_type: "code", execution_count: null, metadata: {},
          outputs: [],
          source: (b.text + "\n").split("\n")
            .map((l, k, a) => k < a.length - 1 ? l + "\n" : l)
            .filter((l) => l !== "") });
      } else if (b.kind === "raw") {
        flushMd();
        if (b.lang !== "jupyter")
          losses.t2(`raw/${b.lang}`, `raw ${b.lang} cannot emit as a notebook cell`);
        cells.push({ cell_type: "raw", metadata: {}, source: [b.source] });
      } else mdBuf.push(b);
    }
    flushMd();
    const kernel = typeof meta.kernel === "string" ? meta.kernel : "python3";
    const codeLangs = [...new Set(blocks
      .filter((b) => b.kind === "code")
      .map((b) => (b as Extract<DocBlock, { kind: "code" }>).lang)
      .filter(Boolean))];
    if (codeLangs.length > 1)
      losses.t1("jupyter/multi-language",
        `code cells in [${codeLangs.join(", ")}]; notebook kernel is one language`);
    const language = codeLangs[0] ?? "python";
    return JSON.stringify({
      cells,
      metadata: {
        kernelspec: { display_name: kernel, language, name: kernel },
        language_info: { name: language },
        ...(typeof meta.title === "string" ? { title: meta.title } : {}),
      },
      nbformat: 4, nbformat_minor: 5,
    }, null, 1) + "\n";
  });

// ---- RTF -------------------------------------------------------------------
// Subset: {\rtf1 groups, \par paragraphs, \b/\i/\ul runs, \fs sizes
// (heading heuristic: \fs>=32 bold line -> heading), \bullet lists,
// \tab, \'hh (cp1252-ish), \uN unicode, \line. Font/color/stylesheet
// tables and unknown destinations are skipped with one T1 each;
// embedded objects/pictures refuse T2 (binary payloads).
export const rtf = docPreset("lang/rtf", "Rich Text Format", ["rtf"],
  (src, losses) => {
    if (!src.trimStart().startsWith("{\\rtf"))
      throw new Error("not RTF: missing {\\rtf header");
    const note = once(losses);
    type Run = { text: string; bold: boolean; italic: boolean; size: number };
    const paras: Run[][] = [[]];
    const SKIP_DEST = new Set(["fonttbl", "colortbl", "stylesheet", "info",
      "themedata", "colorschememapping", "latentstyles", "datastore",
      "generator", "filetbl", "revtbl", "rsidtbl", "listtable",
      "listoverridetable", "pgptbl", "protusertbl"]);
    let bold = false, italic = false, size = 24;
    const stack: { bold: boolean; italic: boolean; size: number;
      skip: boolean }[] = [];
    let skipDepth = 0;
    let i = 0;
    const pushText = (text: string) => {
      if (!text || skipDepth > 0) return;
      paras[paras.length - 1]!.push({ text, bold, italic, size });
    };
    while (i < src.length) {
      const c = src[i]!;
      if (c === "{") {
        stack.push({ bold, italic, size, skip: skipDepth > 0 });
        i++;
        continue;
      }
      if (c === "}") {
        const prev = stack.pop();
        if (prev) { bold = prev.bold; italic = prev.italic; size = prev.size;
          if (!prev.skip) skipDepth = 0; }
        i++;
        continue;
      }
      if (c === "\\") {
        const rest = src.slice(i + 1);
        let m: RegExpExecArray | null;
        if ((m = /^'([0-9a-fA-F]{2})/.exec(rest))) {
          pushText(String.fromCharCode(parseInt(m[1]!, 16)));
          i += 1 + m[0].length;
          continue;
        }
        if ((m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(rest))) {
          const word = m[1]!, arg = m[2] ? parseInt(m[2], 10) : undefined;
          i += 1 + m[0].length;
          if (SKIP_DEST.has(word)) {
            if (skipDepth === 0) {
              note("T1", `rtf/${word}`, `\\${word} table not modelled`);
              skipDepth = stack.length;
            }
            continue;
          }
          if (skipDepth > 0) continue;
          switch (word) {
            case "par": case "sect": paras.push([]); break;
            case "line": pushText("\n"); break;
            case "tab": pushText("\t"); break;
            case "bullet": pushText("• "); break;
            case "b": bold = arg !== 0; break;
            case "i": italic = arg !== 0; break;
            case "ul": case "ulnone":
              note("T1", "rtf/underline", "underline has no DocIR form; text kept");
              break;
            case "fs": if (arg) size = arg; break;
            case "u":
              if (arg !== undefined)
                pushText(String.fromCodePoint(arg < 0 ? arg + 65536 : arg));
              // skip the fallback char
              if (src[i] === "?") i++;
              break;
            case "pict": case "object": case "objdata":
              losses.t2(`rtf/${word}`,
                `\\${word} embeds a binary payload; refused, not approximated`);
              skipDepth = stack.length;
              break;
            case "rtf": case "ansi": case "ansicpg": case "deff":
            case "pard": case "plain": case "f": case "cf": case "cb":
            case "ql": case "qr": case "qc": case "qj": case "li": case "ri":
            case "fi": case "sb": case "sa": case "sl": case "viewkind":
            case "uc": case "paperw": case "paperh": case "margl":
            case "margr": case "margt": case "margb": case "s": case "cs":
            case "ts": case "ls": case "ilvl": case "pntext": case "pnlvlblt":
              if (word === "plain") { bold = false; italic = false; size = 24; }
              break;
            default:
              note("T1", `rtf/${word}`, `control word \\${word} not modelled`);
          }
          continue;
        }
        // escaped literal \{ \} \\ or \* destination marker
        const sym = rest[0] ?? "";
        if (sym === "*") {
          // ignorable destination: skip this group unless known
          const dest = /^\\\*\\([a-zA-Z]+)/.exec(src.slice(i));
          if (dest && skipDepth === 0) {
            note("T1", `rtf/${dest[1]}`,
              `\\*\\${dest[1]} destination not modelled`);
            skipDepth = stack.length;
          }
          i += 2;
          continue;
        }
        pushText(sym);
        i += 2;
        continue;
      }
      if (c === "\r" || c === "\n") { i++; continue; }
      // plain text run
      let j = i;
      while (j < src.length && !"\\{}".includes(src[j]!) &&
             src[j] !== "\r" && src[j] !== "\n") j++;
      pushText(src.slice(i, j));
      i = j;
    }
    const blocks: DocBlock[] = [];
    let listItems: DocListItem[] = [];
    const flushList = () => {
      if (listItems.length) {
        blocks.push({ kind: "list", ordered: false, items: listItems });
        listItems = [];
      }
    };
    for (const runs of paras) {
      const text = runs.map((r) => r.text).join("");
      if (!text.trim()) continue;
      const inlines: DocInline[] = [];
      for (const r of runs) {
        let node: DocInline = { kind: "text", text: r.text };
        if (r.italic) node = { kind: "emphasis", children: [node] };
        if (r.bold) node = { kind: "strong", children: [node] };
        inlines.push(node);
      }
      const norm = normalizeInlines(inlines);
      const maxSize = Math.max(...runs.map((r) => r.size));
      if (text.trimStart().startsWith("•")) {
        const stripped = norm.map((n) => n.kind === "text"
          ? { ...n, text: n.text.replace(/^•\s*/, "") } : n);
        listItems.push({ blocks: [{ kind: "para",
          children: normalizeInlines(stripped) }] });
        continue;
      }
      flushList();
      if (maxSize >= 36)
        blocks.push({ kind: "heading", level: 1, children: norm });
      else if (maxSize >= 30)
        blocks.push({ kind: "heading", level: 2, children: norm });
      else blocks.push({ kind: "para", children: norm });
    }
    flushList();
    return blocks;
  },
  (blocks, losses) => {
    const esc = (s: string) => [...s].map((ch) => {
      const code = ch.codePointAt(0)!;
      if (ch === "\\" || ch === "{" || ch === "}") return "\\" + ch;
      if (code < 128) return ch;
      return `\\u${code > 32767 ? code - 65536 : code}?`;
    }).join("");
    const inlines = (nodes: DocInline[]): string => nodes.map((n): string => {
      switch (n.kind) {
        case "text": return esc(n.text);
        case "strong": return `{\\b ${inlines(n.children)}}`;
        case "emphasis": return `{\\i ${inlines(n.children)}}`;
        case "strike":
          losses.t1("rtf/strike", "strikethrough emitted as italic");
          return `{\\i ${inlines(n.children)}}`;
        case "code": return `{\\f1 ${esc(n.text)}}`;
        case "link":
          losses.t1("rtf/link", `link to ${n.href} emitted as text + URL`);
          return `${inlines(n.children)} (${esc(n.href)})`;
        case "image":
          losses.t1("rtf/image", `image ${n.src} emitted as alt text`);
          return esc(n.alt || n.src);
        case "math":
          losses.t1("rtf/math", "math emitted as TeX text");
          return esc(n.tex);
        case "footnoteRef": return esc(`[${n.id}]`);
        case "break": return "\\line ";
        case "raw": return esc(rawText(n.lang, n.source, "rtf", losses, (s) => s));
      }
    }).join("");
    const out: string[] = [];
    const emitBlocks = (bs: DocBlock[]) => {
      for (const b of bs) {
        switch (b.kind) {
          case "heading":
            out.push(`\\pard\\fs${b.level === 1 ? 36 : b.level === 2 ? 30 : 26}` +
              `\\b ${inlines(b.children)}\\b0\\fs24\\par`);
            break;
          case "para": out.push(`\\pard ${inlines(b.children)}\\par`); break;
          case "list":
            if (b.ordered)
              losses.t1("rtf/ordered-list", "ordered list emitted with bullets");
            for (const it of b.items) {
              if (it.blocks.some((x) => x.kind === "list"))
                losses.t1("rtf/nested-list",
                  "nested list flattened into the parent item paragraph");
              out.push(`\\pard\\bullet\\tab ${it.blocks.map(blockPlain).map(esc).join(" ")}\\par`);
            }
            break;
          case "code":
            out.push(`\\pard\\f1 ${esc(b.text).replace(/\n/g, "\\line ")}\\f0\\par`);
            break;
          case "quote":
            losses.t1("rtf/quote", "quote emitted as indented paragraphs");
            emitBlocks(b.blocks);
            break;
          case "table":
            losses.t1("rtf/table", "table emitted as tab-joined paragraphs");
            for (const r of [...(b.header ? [b.header] : []), ...b.rows])
              out.push(`\\pard ${r.map((c) => inlines(c)).join("\\tab ")}\\par`);
            break;
          case "hr": out.push("\\pard ---\\par"); break;
          case "math":
            losses.t1("rtf/math", "display math emitted as TeX text");
            out.push(`\\pard ${esc(b.tex)}\\par`);
            break;
          case "meta": break;
          case "data": case "rule": case "var":
            losses.t1("rtf/data", `${b.kind} emitted as plain text`);
            out.push(`\\pard\\f1 ${esc(blockPlain(b))}\\f0\\par`);
            break;
          case "element": emitBlocks(b.blocks); break;
          case "comment": break;
          case "footnoteDef":
            out.push(`\\pard [${b.id}] ${b.blocks.map(blockPlain).map(esc).join(" ")}\\par`);
            break;
          case "raw":
            out.push(`\\pard ${esc(rawText(b.lang, b.source, "rtf", losses, (s) => s))}\\par`);
            break;
        }
      }
    };
    emitBlocks(blocks);
    const meta = Object.assign({}, ...blocks
      .filter((b) => b.kind === "meta")
      .map((b) => (b as Extract<DocBlock, { kind: "meta" }>).entries));
    const info = typeof meta.title === "string"
      ? `{\\info{\\title ${esc(meta.title)}}}` : "";
    return `{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0 Times New Roman;}` +
      `{\\f1 Courier New;}}${info}\\fs24\n${out.join("\n")}\n}\n`;
  });

// ---- plain TeX -------------------------------------------------------------
// NOT LaTeX (lang/latex owns .tex). Subset: paragraphs, {\bf } {\it }
// {\tt } groups, $..$ / $$..$$ math, \item lists, \% \& escapes, \bye.
// Macro definitions (\def/\let/\newcount...) and layout primitives are
// raw T2 — TeX is a programming language, not faked as markup.
export const tex = docPreset("lang/tex", "Plain TeX", [],
  (src, losses) => {
    const note = once(losses);
    const blocks: DocBlock[] = [];
    // split display math and macro-def lines first
    const chunks = src.split(/(\$\$[\s\S]*?\$\$)/g);
    const inlinesOf = (s: string): DocInline[] => {
      const out: DocInline[] = [];
      let i = 0, buf = "";
      const flush = () => {
        if (buf) out.push({ kind: "text", text: buf.replace(/\s+/g, " ") });
        buf = "";
      };
      while (i < s.length) {
        const rest = s.slice(i);
        let m: RegExpExecArray | null;
        if ((m = /^\$([^$]+)\$/.exec(rest))) {
          flush();
          out.push({ kind: "math", tex: m[1]! });
          i += m[0].length;
        } else if ((m = /^\{\\(bf|it|sl|tt|rm)\s+/.exec(rest))) {
          flush();
          let depth = 1, j = m[0].length;
          while (j < rest.length && depth > 0) {
            if (rest[j] === "{") depth++;
            else if (rest[j] === "}") depth--;
            if (depth > 0) j++;
          }
          const inner = inlinesOf(rest.slice(m[0].length, j));
          if (m[1] === "bf") out.push({ kind: "strong", children: inner });
          else if (m[1] === "it" || m[1] === "sl")
            out.push({ kind: "emphasis", children: inner });
          else if (m[1] === "tt")
            out.push({ kind: "code", text: plainText(inner) });
          else out.push(...inner);
          i += j + 1;
        } else if ((m = /^\\(bf|it|tt)\s+/.exec(rest))) {
          note("T1", "tex/font-switch",
            `\\${m[1]} switch without group; applied to rest of paragraph`);
          flush();
          const inner = inlinesOf(rest.slice(m[0].length));
          out.push(m[1] === "bf" ? { kind: "strong", children: inner }
            : m[1] === "it" ? { kind: "emphasis", children: inner }
            : { kind: "code", text: plainText(inner) });
          i = s.length;
        } else if ((m = /^\\(textbf|textit|texttt|emph)\{/.exec(rest))) {
          flush();
          note("T1", `tex/${m[1]}`,
            `\\${m[1]}{...} is LaTeX syntax in a plain-TeX file; bridged`);
          let depth = 1, j = m[0].length;
          while (j < rest.length && depth > 0) {
            if (rest[j] === "{") depth++;
            else if (rest[j] === "}") depth--;
            if (depth > 0) j++;
          }
          const inner = inlinesOf(rest.slice(m[0].length, j));
          out.push(m[1] === "textbf" ? { kind: "strong", children: inner }
            : m[1] === "texttt" ? { kind: "code", text: plainText(inner) }
            : { kind: "emphasis", children: inner });
          i += j + 1;
        } else if ((m = /^\\([%&#$_^{}~\\])/.exec(rest))) {
          buf += m[1] === "\\" ? "\n" : m[1];
          i += m[0].length;
        } else if ((m = /^\\([a-zA-Z]+)\s?/.exec(rest))) {
          const cmd = m[1]!;
          if (["bye", "end", "par", "noindent", "indent", "smallskip",
               "medskip", "bigskip", "vskip", "hskip", "break", "hfil",
               "hfill", "centerline"].includes(cmd)) {
            if (cmd === "centerline")
              note("T1", "tex/centerline", "\\centerline layout dropped");
            i += m[0].length;
          } else {
            note("T1", `tex/${cmd}`,
              `\\${cmd} not modelled; command dropped, argument text kept`);
            i += m[0].length;
          }
        } else if (rest.startsWith("%")) {
          const nl = rest.indexOf("\n");
          i += nl < 0 ? rest.length : nl;
        } else { buf += rest[0]; i++; }
      }
      flush();
      return normalizeInlines(out);
    };
    for (const chunk of chunks) {
      if (chunk.startsWith("$$")) {
        blocks.push({ kind: "math", tex: chunk.slice(2, -2).trim() });
        continue;
      }
      for (const para of chunk.split(/\n\s*\n/)) {
        const t = para.trim();
        if (!t) continue;
        if (/^\\(def|let|newcount|newdimen|newskip|newbox|newtoks|input|font)\b/m.test(t)) {
          losses.t2("tex/macro",
            "TeX macro/register definitions are programs, not document text; refused");
          blocks.push({ kind: "raw", lang: "tex", source: t });
          continue;
        }
        const itemLines = t.split("\n").filter((l) => /^\\item\b/.test(l.trim()));
        if (itemLines.length && itemLines.length >= t.split("\n").filter((l) => l.trim()).length - 1) {
          const items: DocListItem[] = [];
          for (const part of t.split(/^\\item\s*/m).slice(1)) {
            const label = /^\{([^}]*)\}\s*/.exec(part.trim());
            if (label)
              note("T1", "tex/item-label",
                `\\item label {${label[1]}} dropped`);
            items.push({ blocks: [{ kind: "para",
              children: inlinesOf(part.trim().replace(/^\{[^}]*\}\s*/, "")) }] });
          }
          blocks.push({ kind: "list", ordered: false, items });
          continue;
        }
        const inlines = inlinesOf(t.replace(/\\bye\s*$/, ""));
        if (inlines.length) blocks.push({ kind: "para", children: inlines });
      }
    }
    return blocks;
  },
  (blocks, losses) => {
    const esc = (s: string) => s.replace(/([%&#$_^{}~\\])/g, "\\$1");
    const inlines = (nodes: DocInline[]): string => nodes.map((n): string => {
      switch (n.kind) {
        case "text": return esc(n.text);
        case "strong": return `{\\bf ${inlines(n.children)}}`;
        case "emphasis": return `{\\it ${inlines(n.children)}}`;
        case "strike":
          losses.t1("tex/strike", "strikethrough emitted as italic");
          return `{\\it ${inlines(n.children)}}`;
        case "code": return `{\\tt ${esc(n.text)}}`;
        case "link":
          losses.t1("tex/link", `link to ${n.href} emitted as text + URL`);
          return `${inlines(n.children)} (${esc(n.href)})`;
        case "image":
          losses.t1("tex/image", `image ${n.src} has no plain-TeX form; alt kept`);
          return esc(n.alt || n.src);
        case "math": return `$${n.tex}$`;
        case "footnoteRef":
          losses.t1("tex/footnote", `footnote [${n.id}] kept as text`);
          return esc(`[${n.id}]`);
        case "break": return "\\break\n";
        case "raw": return rawText(n.lang, n.source, "tex", losses,
          (s) => `% ${s}`);
      }
    }).join("");
    const out: string[] = [];
    for (const b of blocks) {
      switch (b.kind) {
        case "heading":
          losses.t1("tex/heading",
            "plain TeX has no headings; emitted as bold paragraph");
          out.push(`{\\bf ${inlines(b.children)}}`);
          break;
        case "para": out.push(inlines(b.children)); break;
        case "list":
          if (b.ordered)
            losses.t1("tex/ordered-list", "ordered list emitted as \\item bullets");
          if (b.items.some((it) => it.blocks.some((x) => x.kind === "list")))
            losses.t1("tex/nested-list",
              "nested list flattened into the parent \\item");
          out.push(b.items.map((it) =>
            `\\item{--} ${it.blocks.map(blockPlain).map(esc).join(" ")}`).join("\n"));
          break;
        case "code":
          losses.t1("tex/code", "code block emitted as {\\tt} paragraph");
          out.push(`{\\tt ${esc(b.text).replace(/\n/g, "\\break\n")}}`);
          break;
        case "quote":
          out.push(b.blocks.map((x) => blockPlain(x)).map(esc).join("\n\n"));
          break;
        case "table":
          losses.t1("tex/table", "table emitted as &-joined rows (no \\halign)");
          out.push([...(b.header ? [b.header] : []), ...b.rows]
            .map((r) => r.map((c) => inlines(c)).join(" & ")).join("\\cr\n"));
          break;
        case "hr": out.push("\\hrule"); break;
        case "math": out.push(`$$\n${b.tex}\n$$`); break;
        case "meta": break;
        case "data": case "rule": case "var":
          losses.t1("tex/data", `${b.kind} emitted as {\\tt} text`);
          out.push(`{\\tt ${esc(blockPlain(b))}}`);
          break;
        case "element":
          losses.t1("tex/element", `element <${b.tag}> bridged as contents`);
          out.push(b.blocks.map(blockPlain).map(esc).join("\n\n"));
          break;
        case "comment": out.push(`% ${b.text}`); break;
        case "footnoteDef":
          out.push(`\\footnote{${b.id}}{${b.blocks.map(blockPlain).map(esc).join(" ")}}`);
          break;
        case "raw": out.push(rawText(b.lang, b.source, "tex", losses, (s) => `% ${s}`)); break;
      }
    }
    return out.filter(Boolean).join("\n\n") + "\n\n\\bye\n";
  });

// ================================================================ binary codecs
// Real bytes, base64 surface (T1 every use). Decoders are strict:
// trailing bytes, bad lengths and unsupported type tags refuse T2.
function b64decode(src: string, lang: string, losses: Losses): Uint8Array {
  const clean = src.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1)
    throw new Error(`${lang}: input is not base64 (the preset surface is ` +
      `text; feed base64 of the raw ${lang} bytes)`);
  losses.t1(`${lang}/base64-surface`,
    `binary ${lang} bytes travel base64 over the text preset surface; ` +
    `the codec itself is byte-exact`);
  return new Uint8Array(Buffer.from(clean, "base64"));
}
function b64encode(bytes: Uint8Array, lang: string, losses: Losses): string {
  losses.t1(`${lang}/base64-surface`,
    `binary ${lang} bytes travel base64 over the text preset surface; ` +
    `the codec itself is byte-exact`);
  return Buffer.from(bytes).toString("base64") + "\n";
}
class ByteReader {
  pos = 0;
  constructor(public buf: Uint8Array, public lang: string) {}
  need(n: number) {
    if (this.pos + n > this.buf.length)
      throw new Error(`${this.lang}: truncated input at byte ${this.pos}`);
  }
  u8() { this.need(1); return this.buf[this.pos++]!; }
  bytes(n: number) { this.need(n); const b = this.buf.slice(this.pos, this.pos + n); this.pos += n; return b; }
  view(n: number) { return new DataView(this.bytes(n).buffer); }
  done() {
    if (this.pos !== this.buf.length)
      throw new Error(`${this.lang}: ${this.buf.length - this.pos} trailing byte(s)`);
  }
}
/** Strict UTF-8: invalid sequences refuse, never U+FFFD-mangled. */
function utf8Strict(bytes: Uint8Array, lang: string): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error(`${lang}: invalid UTF-8 in text string; refused`); }
}
/** Non-finite floats have no JSON form: report, never silent null. */
function finiteOrReport(v: number, lang: string, losses: Losses): number {
  if (!Number.isFinite(v))
    losses.t1(`${lang}/non-finite`,
      `${v} has no JSON representation; kept in IR, JSON targets emit null`);
  return v;
}
class ByteWriter {
  out: number[] = [];
  u8(n: number) { this.out.push(n & 0xff); }
  bytes(b: Uint8Array | number[]) { for (const x of b) this.out.push(x & 0xff); }
  done() { return new Uint8Array(this.out); }
}

// ---- BSON ------------------------------------------------------------------
// double/string/document/array/binary(0x00)/ObjectId/bool/datetime/null/
// int32/int64. decimal128, regex, JS code, DBPointer, symbol, min/max
// key: T2 with the exact type name.
function bsonDecode(bytes: Uint8Array, losses: Losses): DocData {
  const r = new ByteReader(bytes, "bson");
  const readDoc = (isArray: boolean, depth = 0): DocData => {
    if (depth > 512) throw new Error("bson: nesting deeper than 512; refused");
    const len = r.view(4).getInt32(0, true);
    if (len < 5) throw new Error(`bson: document length ${len} < 5; corrupt`);
    const start = r.pos - 4;
    const obj: Obj = {};
    const arr: DocData[] = [];
    for (;;) {
      const type = r.u8();
      if (type === 0) break;
      const keyBytes: number[] = [];
      for (;;) { const c = r.u8(); if (c === 0) break; keyBytes.push(c); }
      const key = utf8Strict(new Uint8Array(keyBytes), "bson");
      const value = readValue(type, key, depth);
      if (isArray) {
        if (key !== String(arr.length))
          throw new Error(
            `bson: array key "${key}" out of sequence (expected ${arr.length}); corrupt`);
        arr.push(value);
      } else {
        if (key in obj)
          losses.t1("bson/duplicate-key",
            `duplicate key "${key}"; last value wins`);
        obj[key] = value;
      }
    }
    if (r.pos - start !== len)
      throw new Error(`bson: document length ${len} != consumed ${r.pos - start}`);
    return isArray ? arr : obj;
  };
  const readValue = (type: number, key: string, depth = 0): DocData => {
    switch (type) {
      case 0x01: return finiteOrReport(r.view(8).getFloat64(0, true), "bson", losses);
      case 0x02: case 0x0e: {
        if (type === 0x0e)
          losses.t1("bson/symbol", `symbol at ${key} bridged as string`);
        const len = r.view(4).getInt32(0, true);
        if (len < 1) throw new Error(`bson: string length ${len} at ${key}; corrupt`);
        const s = utf8Strict(r.bytes(len - 1), "bson");
        if (r.u8() !== 0) throw new Error("bson: string missing NUL terminator");
        return s;
      }
      case 0x03: return readDoc(false, depth + 1);
      case 0x04: return readDoc(true, depth + 1);
      case 0x05: {
        const len = r.view(4).getInt32(0, true);
        const subtype = r.u8();
        const data = r.bytes(len);
        losses.t1("bson/binary",
          `binary subtype 0x${subtype.toString(16)} at ${key} bridged as base64 string`);
        return Buffer.from(data).toString("base64");
      }
      case 0x07: {
        const hex = [...r.bytes(12)].map((b) => b.toString(16).padStart(2, "0")).join("");
        losses.t1("bson/objectid", `ObjectId at ${key} bridged as hex string`);
        return hex;
      }
      case 0x08: {
        const b = r.u8();
        if (b > 1) throw new Error(`bson: bool byte ${b} at ${key}; corrupt`);
        return b !== 0;
      }
      case 0x09: {
        const ms = Number(r.view(8).getBigInt64(0, true));
        if (!Number.isSafeInteger(ms) || Math.abs(ms) > 8.64e15) {
          losses.t2("bson/datetime-range",
            `datetime ${ms}ms at ${key} outside Date range; refused`);
          return null;
        }
        losses.t1("bson/datetime", `datetime at ${key} bridged as ISO string`);
        return new Date(ms).toISOString();
      }
      case 0x0a: return null;
      case 0x10: return r.view(4).getInt32(0, true);
      case 0x11: {
        const v = r.view(8).getBigUint64(0, true);
        if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
          losses.t2("bson/timestamp-range",
            `timestamp at ${key} exceeds JS safe range; refused`);
          return 0;
        }
        losses.t1("bson/timestamp", `timestamp at ${key} bridged as number`);
        return Number(v);
      }
      case 0x12: {
        const v = r.view(8).getBigInt64(0, true);
        if (v > BigInt(Number.MAX_SAFE_INTEGER) ||
            v < BigInt(Number.MIN_SAFE_INTEGER)) {
          losses.t2("bson/int64-range",
            `int64 at ${key} exceeds JS safe integer range; refused`);
          return 0;
        }
        return Number(v);
      }
      default: {
        const names: Record<number, string> = {
          0x06: "undefined", 0x0b: "regex", 0x0c: "dbpointer",
          0x0d: "javascript code", 0x0f: "code with scope",
          0x13: "decimal128", 0xff: "minkey", 0x7f: "maxkey",
        };
        throw new Error(`bson: type 0x${type.toString(16)} ` +
          `(${names[type] ?? "unknown"}) at ${key} is not modelled; refused`);
      }
    }
  };
  const value = readDoc(false);
  r.done();
  return value;
}
function bsonEncode(value: DocData, losses: Losses): Uint8Array {
  let root: Obj;
  if (isObj(value)) root = value;
  else {
    losses.t1("bson/root", "BSON root must be a document; value wrapped as {value}");
    root = { value };
  }
  const enc = new TextEncoder();
  const writeDoc = (obj: Obj | DocData[]): Uint8Array => {
    const body = new ByteWriter();
    const entries: [string, DocData][] = Array.isArray(obj)
      ? obj.map((v, k) => [String(k), v]) : Object.entries(obj);
    for (const [key, v] of entries) {
      if (key.includes("\0")) {
        losses.t2("bson/key", `key ${JSON.stringify(key)} contains NUL`);
        continue;
      }
      const keyBytes = [...enc.encode(key), 0];
      if (v === null) { body.u8(0x0a); body.bytes(keyBytes); }
      else if (typeof v === "boolean") {
        body.u8(0x08); body.bytes(keyBytes); body.u8(v ? 1 : 0);
      } else if (typeof v === "number") {
        if (Number.isInteger(v) && v >= -2147483648 && v <= 2147483647) {
          body.u8(0x10); body.bytes(keyBytes);
          const b = new Uint8Array(4);
          new DataView(b.buffer).setInt32(0, v, true);
          body.bytes(b);
        } else if (Number.isInteger(v) && Number.isSafeInteger(v)) {
          body.u8(0x12); body.bytes(keyBytes);
          const b = new Uint8Array(8);
          new DataView(b.buffer).setBigInt64(0, BigInt(v), true);
          body.bytes(b);
        } else {
          body.u8(0x01); body.bytes(keyBytes);
          const b = new Uint8Array(8);
          new DataView(b.buffer).setFloat64(0, v, true);
          body.bytes(b);
        }
      } else if (typeof v === "string") {
        body.u8(0x02); body.bytes(keyBytes);
        const sb = enc.encode(v);
        const len = new Uint8Array(4);
        new DataView(len.buffer).setInt32(0, sb.length + 1, true);
        body.bytes(len); body.bytes(sb); body.u8(0);
      } else if (Array.isArray(v)) {
        body.u8(0x04); body.bytes(keyBytes); body.bytes(writeDoc(v));
      } else {
        body.u8(0x03); body.bytes(keyBytes); body.bytes(writeDoc(v));
      }
    }
    const total = body.out.length + 5;
    const out = new ByteWriter();
    const len = new Uint8Array(4);
    new DataView(len.buffer).setInt32(0, total, true);
    out.bytes(len); out.bytes(body.out); out.u8(0);
    return out.done();
  };
  return writeDoc(root);
}
export const bson = dataPreset("lang/bson", "BSON", ["bson"],
  (s, l) => bsonDecode(b64decode(s, "bson", l), l),
  (v, l) => b64encode(bsonEncode(v, l), "bson", l));

// ---- CBOR (RFC 8949 subset) -------------------------------------------------
function cborDecode(bytes: Uint8Array, losses: Losses): DocData {
  const r = new ByteReader(bytes, "cbor");
  const readArg = (info: number): bigint => {
    if (info < 24) return BigInt(info);
    if (info === 24) return BigInt(r.u8());
    if (info === 25) return BigInt(r.view(2).getUint16(0, false));
    if (info === 26) return BigInt(r.view(4).getUint32(0, false));
    if (info === 27) return r.view(8).getBigUint64(0, false);
    throw new Error(`cbor: reserved additional info ${info}`);
  };
  const toNum = (v: bigint): number => {
    if (v > BigInt(Number.MAX_SAFE_INTEGER) ||
        v < BigInt(Number.MIN_SAFE_INTEGER)) {
      losses.t2("cbor/int-range", `integer ${v} exceeds JS safe range; refused`);
      return 0;
    }
    return Number(v);
  };
  const read = (depth = 0): DocData => {
    if (depth > 512) throw new Error("cbor: nesting deeper than 512; refused");
    const ib = r.u8();
    const major = ib >> 5, info = ib & 0x1f;
    switch (major) {
      case 0: return toNum(readArg(info));
      case 1: return toNum(-1n - readArg(info));
      case 2: case 3: {
        const chunks: Uint8Array[] = [];
        if (info === 31) {
          for (;;) {
            const next = r.buf[r.pos]!;
            if (next === 0xff) { r.pos++; break; }
            if ((next >> 5) !== major || (next & 0x1f) === 31)
              throw new Error(
                "cbor: indefinite string chunk must be a definite string of the same major type; corrupt");
            const v = read(depth + 1);
            chunks.push(major === 3
              ? new TextEncoder().encode(v as string)
              : new Uint8Array(Buffer.from(v as string, "base64")));
          }
        } else chunks.push(r.bytes(Number(readArg(info))));
        const all = Buffer.concat(chunks.map((c) => Buffer.from(c)));
        if (major === 3) return utf8Strict(new Uint8Array(all), "cbor");
        losses.t1("cbor/bytes", "byte string bridged as base64 string");
        return all.toString("base64");
      }
      case 4: {
        const arr: DocData[] = [];
        if (info === 31) {
          while (r.buf[r.pos] !== 0xff) arr.push(read(depth + 1));
          r.pos++;
        } else {
          const n = Number(readArg(info));
          for (let k = 0; k < n; k++) arr.push(read(depth + 1));
        }
        return arr;
      }
      case 5: {
        const obj: Obj = {};
        const entry = () => {
          const k = read(depth + 1);
          if (typeof k !== "string") {
            losses.t2("cbor/map-key",
              `non-string map key ${JSON.stringify(k)} has no DocData form; refused`);
            read(depth + 1);
            return;
          }
          if (k in obj)
            losses.t1("cbor/duplicate-key", `duplicate key "${k}"; last wins`);
          obj[k] = read(depth + 1);
        };
        if (info === 31) {
          while (r.buf[r.pos] !== 0xff) entry();
          r.pos++;
        } else {
          const n = Number(readArg(info));
          for (let k = 0; k < n; k++) entry();
        }
        return obj;
      }
      case 6: {
        const tag = readArg(info);
        losses.t1("cbor/tag", `tag ${tag} unwrapped; tagged value kept`);
        return read(depth + 1);
      }
      case 7: {
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) {
          losses.t1("cbor/undefined", "undefined bridged as null");
          return null;
        }
        if (info === 25) {
          // float16
          const bits = r.view(2).getUint16(0, false);
          const sign = (bits >> 15) & 1, exp = (bits >> 10) & 0x1f,
            frac = bits & 0x3ff;
          if (exp === 0) return (sign ? -1 : 1) * (frac / 1024) * 2 ** -14;
          if (exp === 31)
            return finiteOrReport(frac ? NaN : (sign ? -Infinity : Infinity),
              "cbor", losses);
          return (sign ? -1 : 1) * (1 + frac / 1024) * 2 ** (exp - 15);
        }
        if (info === 26)
          return finiteOrReport(r.view(4).getFloat32(0, false), "cbor", losses);
        if (info === 27)
          return finiteOrReport(r.view(8).getFloat64(0, false), "cbor", losses);
        if (info === 24) {
          const simple = r.u8();
          losses.t2("cbor/simple", `simple value ${simple} not modelled; refused`);
          return null;
        }
        throw new Error(`cbor: unsupported simple/float info ${info}`);
      }
      default: throw new Error(`cbor: bad major type ${major}`);
    }
  };
  const value = read();
  r.done();
  return value;
}
function cborEncode(value: DocData, losses: Losses): Uint8Array {
  const w = new ByteWriter();
  const head = (major: number, arg: number) => {
    if (arg < 24) w.u8((major << 5) | arg);
    else if (arg < 256) { w.u8((major << 5) | 24); w.u8(arg); }
    else if (arg < 65536) {
      w.u8((major << 5) | 25);
      const b = new Uint8Array(2);
      new DataView(b.buffer).setUint16(0, arg, false); w.bytes(b);
    } else if (arg < 4294967296) {
      w.u8((major << 5) | 26);
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, arg, false); w.bytes(b);
    } else {
      w.u8((major << 5) | 27);
      const b = new Uint8Array(8);
      new DataView(b.buffer).setBigUint64(0, BigInt(arg), false); w.bytes(b);
    }
  };
  const write = (v: DocData) => {
    if (v === null) w.u8(0xf6);
    else if (v === false) w.u8(0xf4);
    else if (v === true) w.u8(0xf5);
    else if (typeof v === "number") {
      if (Number.isSafeInteger(v) && v >= 0) head(0, v);
      else if (Number.isSafeInteger(v)) head(1, -1 - v);
      else {
        w.u8(0xfb);
        const b = new Uint8Array(8);
        new DataView(b.buffer).setFloat64(0, v, false); w.bytes(b);
      }
    } else if (typeof v === "string") {
      const sb = new TextEncoder().encode(v);
      head(3, sb.length); w.bytes(sb);
    } else if (Array.isArray(v)) {
      head(4, v.length);
      v.forEach(write);
    } else {
      const entries = Object.entries(v);
      head(5, entries.length);
      for (const [k, val] of entries) { write(k); write(val); }
    }
  };
  void losses;
  write(value);
  return w.done();
}
export const cbor = dataPreset("lang/cbor", "CBOR", ["cbor"],
  (s, l) => cborDecode(b64decode(s, "cbor", l), l),
  (v, l) => b64encode(cborEncode(v, l), "cbor", l));

// ---- MessagePack -------------------------------------------------------------
function msgpackDecode(bytes: Uint8Array, losses: Losses): DocData {
  const r = new ByteReader(bytes, "messagepack");
  const read = (depth = 0): DocData => {
    if (depth > 512) throw new Error("messagepack: nesting deeper than 512; refused");
    const b = r.u8();
    if (b <= 0x7f) return b;
    if (b >= 0xe0) return b - 256;
    if ((b & 0xf0) === 0x80) return readMap(b & 0x0f, depth);
    if ((b & 0xf0) === 0x90) return readArray(b & 0x0f, depth);
    if ((b & 0xe0) === 0xa0) return readStr(b & 0x1f);
    switch (b) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: case 0xc5: case 0xc6: {
        const len = b === 0xc4 ? r.u8()
          : b === 0xc5 ? r.view(2).getUint16(0, false)
          : r.view(4).getUint32(0, false);
        losses.t1("messagepack/bin", "bin payload bridged as base64 string");
        return Buffer.from(r.bytes(len)).toString("base64");
      }
      case 0xca:
        return finiteOrReport(r.view(4).getFloat32(0, false), "messagepack", losses);
      case 0xcb:
        return finiteOrReport(r.view(8).getFloat64(0, false), "messagepack", losses);
      case 0xcc: return r.u8();
      case 0xcd: return r.view(2).getUint16(0, false);
      case 0xce: return r.view(4).getUint32(0, false);
      case 0xcf: {
        const v = r.view(8).getBigUint64(0, false);
        if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
          losses.t2("messagepack/int-range", `uint64 ${v} exceeds JS safe range`);
          return 0;
        }
        return Number(v);
      }
      case 0xd0: return r.view(1).getInt8(0);
      case 0xd1: return r.view(2).getInt16(0, false);
      case 0xd2: return r.view(4).getInt32(0, false);
      case 0xd3: {
        const v = r.view(8).getBigInt64(0, false);
        if (v > BigInt(Number.MAX_SAFE_INTEGER) ||
            v < BigInt(Number.MIN_SAFE_INTEGER)) {
          losses.t2("messagepack/int-range", `int64 ${v} exceeds JS safe range`);
          return 0;
        }
        return Number(v);
      }
      case 0xd9: return readStr(r.u8());
      case 0xda: return readStr(r.view(2).getUint16(0, false));
      case 0xdb: return readStr(r.view(4).getUint32(0, false));
      case 0xdc: return readArray(r.view(2).getUint16(0, false), depth);
      case 0xdd: return readArray(r.view(4).getUint32(0, false), depth);
      case 0xde: return readMap(r.view(2).getUint16(0, false), depth);
      case 0xdf: return readMap(r.view(4).getUint32(0, false), depth);
      case 0xc1:
        throw new Error("messagepack: 0xc1 is never used; corrupt input");
      default:
        // fixext 0xd4-0xd8, ext 0xc7-0xc9
        throw new Error(`messagepack: ext type 0x${b.toString(16)} ` +
          `is application-defined and not modelled; refused`);
    }
  };
  const readStr = (len: number) => utf8Strict(r.bytes(len), "messagepack");
  const readArray = (n: number, depth: number) =>
    Array.from({ length: n }, () => read(depth + 1));
  const readMap = (n: number, depth: number) => {
    const obj: Obj = {};
    for (let k = 0; k < n; k++) {
      const key = read(depth + 1);
      if (typeof key !== "string") {
        losses.t2("messagepack/map-key",
          `non-string map key ${JSON.stringify(key)} has no DocData form; refused`);
        read(depth + 1);
        continue;
      }
      if (key in obj)
        losses.t1("messagepack/duplicate-key",
          `duplicate key "${key}"; last wins`);
      obj[key] = read(depth + 1);
    }
    return obj;
  };
  const value = read();
  r.done();
  return value;
}
function msgpackEncode(value: DocData): Uint8Array {
  const w = new ByteWriter();
  const u16 = (n: number) => {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, n, false); w.bytes(b);
  };
  const u32 = (n: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, false); w.bytes(b);
  };
  const write = (v: DocData) => {
    if (v === null) w.u8(0xc0);
    else if (v === false) w.u8(0xc2);
    else if (v === true) w.u8(0xc3);
    else if (typeof v === "number") {
      if (Number.isInteger(v) && v >= 0 && v <= 127) w.u8(v);
      else if (Number.isInteger(v) && v >= -32 && v < 0) w.u8(v + 256);
      else if (Number.isInteger(v) && v >= 0 && v <= 0xff) { w.u8(0xcc); w.u8(v); }
      else if (Number.isInteger(v) && v >= 0 && v <= 0xffff) { w.u8(0xcd); u16(v); }
      else if (Number.isInteger(v) && v >= 0 && v <= 0xffffffff) { w.u8(0xce); u32(v); }
      else if (Number.isInteger(v) && v >= -128 && v < 0) {
        w.u8(0xd0); w.u8(v + 256);
      } else if (Number.isInteger(v) && v >= -32768 && v < 0) {
        w.u8(0xd1);
        const b = new Uint8Array(2);
        new DataView(b.buffer).setInt16(0, v, false); w.bytes(b);
      } else if (Number.isSafeInteger(v)) {
        w.u8(0xd3);
        const b = new Uint8Array(8);
        new DataView(b.buffer).setBigInt64(0, BigInt(v), false); w.bytes(b);
      } else {
        w.u8(0xcb);
        const b = new Uint8Array(8);
        new DataView(b.buffer).setFloat64(0, v, false); w.bytes(b);
      }
    } else if (typeof v === "string") {
      const sb = new TextEncoder().encode(v);
      if (sb.length < 32) w.u8(0xa0 | sb.length);
      else if (sb.length <= 0xff) { w.u8(0xd9); w.u8(sb.length); }
      else if (sb.length <= 0xffff) { w.u8(0xda); u16(sb.length); }
      else { w.u8(0xdb); u32(sb.length); }
      w.bytes(sb);
    } else if (Array.isArray(v)) {
      if (v.length < 16) w.u8(0x90 | v.length);
      else if (v.length <= 0xffff) { w.u8(0xdc); u16(v.length); }
      else { w.u8(0xdd); u32(v.length); }
      v.forEach(write);
    } else {
      const entries = Object.entries(v);
      if (entries.length < 16) w.u8(0x80 | entries.length);
      else if (entries.length <= 0xffff) { w.u8(0xde); u16(entries.length); }
      else { w.u8(0xdf); u32(entries.length); }
      for (const [k, val] of entries) { write(k); write(val); }
    }
  };
  write(value);
  return w.done();
}
export const messagepack = dataPreset("lang/messagepack", "MessagePack",
  ["msgpack"],
  (s, l) => msgpackDecode(b64decode(s, "messagepack", l), l),
  (v, l) => b64encode(msgpackEncode(v), "messagepack", l));

// ---- MIDI (Standard MIDI File) ----------------------------------------------
// Model: {format, ticksPerQuarter, tracks:[{name?, notes:[{pitch, start,
// duration, velocity, channel}]}]} — ticks are delta-accumulated.
// Tempo/time-signature meta kept on track 0 as {tempoUsPerQuarter}.
// Control change / pitch bend / program / aftertouch / sysex: T1 counts
// on lift (they change the sound; reported, not silently dropped).
type MidiNote = { pitch: number; start: number; duration: number;
  velocity: number; channel: number };
function midiDecode(bytes: Uint8Array, losses: Losses): DocData {
  const r = new ByteReader(bytes, "midi");
  const tag = (want: string) => {
    const got = new TextDecoder().decode(r.bytes(4));
    if (got !== want)
      throw new Error(`midi: expected ${want} chunk, got ${JSON.stringify(got)}`);
  };
  tag("MThd");
  const headerLen = r.view(4).getUint32(0, false);
  if (headerLen < 6)
    throw new Error(`midi: header length ${headerLen} < 6; corrupt`);
  const format = r.view(2).getUint16(0, false);
  const nTracks = r.view(2).getUint16(0, false);
  const division = r.view(2).getUint16(0, false);
  if (headerLen > 6) r.bytes(headerLen - 6);
  if (division === 0)
    throw new Error("midi: division 0 (ticks per quarter); corrupt");
  if (division & 0x8000)
    losses.t2("midi/smpte-division",
      "SMPTE time division not modelled; ticks are frame-based");
  const tracks: DocData[] = [];
  const dropped = new Map<string, number>();
  const drop = (kind: string) => dropped.set(kind, (dropped.get(kind) ?? 0) + 1);
  for (let t = 0; t < nTracks; t++) {
    tag("MTrk");
    const len = r.view(4).getUint32(0, false);
    const end = r.pos + len;
    let tick = 0, running = 0;
    const notes: MidiNote[] = [];
    const open = new Map<string, { start: number; velocity: number }[]>();
    let name: string | undefined;
    let tempo: number | undefined;
    const vlq = () => {
      let v = 0;
      for (let n = 0; ; n++) {
        if (n === 4) throw new Error("midi: variable-length quantity over 4 bytes; corrupt");
        const b = r.u8();
        v = (v << 7) | (b & 0x7f);
        if (!(b & 0x80)) return v;
      }
    };
    while (r.pos < end) {
      tick += vlq();
      let status = r.buf[r.pos]!;
      if (status & 0x80) { r.pos++; running = status; }
      else {
        if (!running)
          throw new Error("midi: data byte with no running status; corrupt");
        status = running;
      }
      if (status === 0xff) {
        const type = r.u8();
        const mlen = vlq();
        const data = r.bytes(mlen);
        if (type === 0x03) name = new TextDecoder().decode(data);
        else if (type === 0x51 && mlen === 3)
          tempo = (data[0]! << 16) | (data[1]! << 8) | data[2]!;
        else if (type === 0x2f) { /* end of track */ }
        else drop(`meta-0x${type.toString(16)}`);
        running = 0;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) {
        const slen = vlq();
        r.bytes(slen);
        drop("sysex");
        running = 0;
        continue;
      }
      const kind = status & 0xf0, channel = status & 0x0f;
      const d1 = r.u8();
      const d2 = kind === 0xc0 || kind === 0xd0 ? 0 : r.u8();
      if (d1 & 0x80 || d2 & 0x80)
        throw new Error(
          `midi: data byte >= 0x80 in status 0x${status.toString(16)} event; corrupt`);
      if (kind === 0x90 && d2 > 0) {
        const key = `${channel}:${d1}`;
        if (!open.has(key)) open.set(key, []);
        open.get(key)!.push({ start: tick, velocity: d2 });
      } else if (kind === 0x80 || (kind === 0x90 && d2 === 0)) {
        const key = `${channel}:${d1}`;
        const stack = open.get(key);
        const started = stack?.shift();
        if (started)
          notes.push({ pitch: d1, start: started.start,
            duration: tick - started.start, velocity: started.velocity,
            channel });
        else drop("unmatched-note-off");
      } else {
        drop({ 0xa0: "poly-aftertouch", 0xb0: "control-change",
          0xc0: "program-change", 0xd0: "channel-aftertouch",
          0xe0: "pitch-bend" }[kind] ?? `status-0x${kind.toString(16)}`);
      }
    }
    for (const [key, stack] of open)
      for (const s of stack) {
        losses.t1("midi/unclosed-note",
          `note ${key} never released; duration closed at track end`);
        notes.push({ pitch: parseInt(key.split(":")[1]!, 10), start: s.start,
          duration: tick - s.start, velocity: s.velocity,
          channel: parseInt(key.split(":")[0]!, 10) });
      }
    notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    tracks.push({
      ...(name ? { name } : {}),
      ...(tempo ? { tempoUsPerQuarter: tempo } : {}),
      notes: notes as unknown as DocData,
    });
  }
  // unknown trailing chunks: skip with a report, never silent
  while (r.pos < bytes.length) {
    if (bytes.length - r.pos < 8)
      throw new Error(`midi: ${bytes.length - r.pos} trailing byte(s); corrupt`);
    const chunkTag = new TextDecoder().decode(r.bytes(4));
    const chunkLen = r.view(4).getUint32(0, false);
    losses.t1("midi/chunk", `unknown chunk "${chunkTag}" (${chunkLen} bytes) skipped`);
    r.bytes(chunkLen);
  }
  for (const [kind, count] of dropped)
    losses.t1(`midi/${kind}`,
      `${count} ${kind} event(s) not modelled; notes/timing only`);
  return { format, ticksPerQuarter: division & 0x7fff, tracks };
}
function midiEncode(value: DocData, losses: Losses): Uint8Array {
  if (!isObj(value) || !Array.isArray(value.tracks)) {
    losses.t2("midi/note-model",
      "MIDI emit needs {tracks:[{notes:[{pitch,start,duration,velocity," +
      "channel}]}]}; code IR has no note model — refusing, not fake notes");
    value = { tracks: [] };
  }
  let tpq = typeof value.ticksPerQuarter === "number"
    ? value.ticksPerQuarter : 480;
  if (!Number.isInteger(tpq) || tpq < 1 || tpq > 0x7fff) {
    losses.t2("midi/ticks-per-quarter",
      `ticksPerQuarter ${tpq} outside 1..32767; refused`);
    tpq = 480;
  }
  const trackList = value.tracks as DocData[];
  if (typeof value.format === "number" &&
      value.format !== (trackList.length > 1 ? 1 : 0))
    losses.t1("midi/format",
      `format ${value.format} recomputed from track count (${trackList.length})`);
  const w = new ByteWriter();
  const u16 = (n: number) => { w.u8(n >> 8); w.u8(n); };
  const u32 = (n: number) => { w.u8(n >> 24); w.u8(n >> 16); w.u8(n >> 8); w.u8(n); };
  w.bytes(new TextEncoder().encode("MThd"));
  u32(6);
  u16(trackList.length > 1 ? 1 : 0);
  u16(trackList.length);
  u16(tpq);
  const vlq = (tw: ByteWriter, v: number) => {
    const stack = [v & 0x7f];
    v >>= 7;
    while (v > 0) { stack.push((v & 0x7f) | 0x80); v >>= 7; }
    tw.bytes(stack.reverse());
  };
  for (const track of trackList) {
    const tw = new ByteWriter();
    const tr = isObj(track) ? track : {};
    if (typeof tr.name === "string") {
      const nb = new TextEncoder().encode(tr.name);
      vlq(tw, 0); tw.bytes([0xff, 0x03]); vlq(tw, nb.length); tw.bytes(nb);
    }
    if (typeof tr.tempoUsPerQuarter === "number") {
      const tempo = tr.tempoUsPerQuarter;
      if (!Number.isInteger(tempo) || tempo < 1 || tempo > 0xffffff)
        losses.t2("midi/tempo", `tempoUsPerQuarter ${tempo} outside 1..16777215`);
      vlq(tw, 0);
      tw.bytes([0xff, 0x51, 0x03, tempo >> 16, tempo >> 8, tempo]);
    }
    type Ev = { tick: number; bytes: number[]; off: boolean; seq: number };
    let evSeq = 0;
    const events: Ev[] = [];
    const notes = Array.isArray(tr.notes) ? tr.notes : [];
    for (const n of notes as DocData[]) {
      if (!isObj(n) || typeof n.pitch !== "number") {
        losses.t2("midi/note-shape", `note ${JSON.stringify(n)} has no pitch`);
        continue;
      }
      const start = typeof n.start === "number" ? n.start : 0;
      const duration = typeof n.duration === "number" ? n.duration : tpq;
      const velocity = typeof n.velocity === "number" ? n.velocity : 64;
      const channel = typeof n.channel === "number" ? n.channel : 0;
      const bad = !Number.isInteger(n.pitch) || n.pitch < 0 || n.pitch > 127
        ? `pitch ${n.pitch} outside 0..127`
        : !Number.isInteger(velocity) || velocity < 1 || velocity > 127
          ? `velocity ${velocity} outside 1..127 (0 is note-off)`
          : !Number.isInteger(channel) || channel < 0 || channel > 15
            ? `channel ${channel} outside 0..15`
            : !Number.isInteger(start) || start < 0
              ? `start ${start} is not a non-negative tick`
              : !Number.isInteger(duration) || duration < 0
                ? `duration ${duration} is not a non-negative tick count`
                : null;
      if (bad) { losses.t2("midi/note-range", bad + "; refused, not masked"); continue; }
      events.push({ tick: start, off: false, seq: evSeq++,
        bytes: [0x90 | channel, n.pitch, velocity] });
      events.push({ tick: start + duration, off: true, seq: evSeq++,
        bytes: [0x80 | channel, n.pitch, 0] });
    }
    // offs before ons at a tick (retrigger), except a zero-duration
    // note whose off follows its own on (seq order within the pair)
    events.sort((a, b) => a.tick - b.tick ||
      (a.off !== b.off && Math.abs(a.seq - b.seq) > 1
        ? Number(b.off) - Number(a.off) : a.seq - b.seq));
    let last = 0;
    for (const ev of events) {
      vlq(tw, Math.max(0, ev.tick - last));
      last = ev.tick;
      tw.bytes(ev.bytes);
    }
    vlq(tw, 0);
    tw.bytes([0xff, 0x2f, 0x00]);
    w.bytes(new TextEncoder().encode("MTrk"));
    u32(tw.out.length);
    w.bytes(tw.out);
  }
  return w.done();
}
export const midi = dataPreset("lang/midi", "MIDI", ["mid", "midi"],
  (s, l) => midiDecode(b64decode(s, "midi", l), l),
  (v, l) => b64encode(midiEncode(v, l), "midi", l));

// ================================================================ data text
// ---- HJSON -----------------------------------------------------------------
// Quoteless strings, optional commas/root braces, # // /* */ comments,
// multiline ''' strings. Emit: quoteless where safe, quoted otherwise.
function parseHjson(src: string, losses: Losses): DocData {
  let i = 0;
  const skipWsComments = () => {
    for (;;) {
      while (i < src.length && /[ \t\r\n,]/.test(src[i]!)) i++;
      if (src.startsWith("//", i) || src[i] === "#") {
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      if (src.startsWith("/*", i)) {
        const end = src.indexOf("*/", i);
        i = end < 0 ? src.length : end + 2;
        continue;
      }
      break;
    }
  };
  const parseValue = (rootLevel: boolean, inArray = false): DocData => {
    skipWsComments();
    const c = src[i];
    if (c === "{") return parseObject();
    if (c === "[") return parseArray();
    if (src.startsWith("'''", i)) {
      const end = src.indexOf("'''", i + 3);
      const body = src.slice(i + 3, end < 0 ? src.length : end);
      i = end < 0 ? src.length : end + 3;
      // dedent by the closing line's indent (HJSON rule, simplified)
      const ls = body.replace(/^\r?\n/, "").split("\n");
      const indents = ls.filter((l) => l.trim())
        .map((l) => l.length - l.trimStart().length);
      const base = indents.length ? Math.min(...indents) : 0;
      return ls.map((l) => l.slice(base)).join("\n").replace(/\n\s*$/, "");
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; j++; }
      const raw = src.slice(i, j + 1);
      i = j + 1;
      try { return JSON.parse(raw) as string; }
      catch { losses.t2("hjson/parse", `bad quoted string ${raw}`); return raw; }
    }
    // quoteless: to end of line; in an array also stops at , or ]
    let j = i;
    while (j < src.length && src[j] !== "\n" &&
           !(inArray && (src[j] === "," || src[j] === "]"))) j++;
    let text = src.slice(i, j).trim();
    // trailing comment in quoteless string is part of it per spec;
    // but a trailing , } ] separator is not
    if (!rootLevel) text = text.replace(/[,}\]]\s*$/, "").trim();
    i = j;
    if (text === "true") return true;
    if (text === "false") return false;
    if (text === "null") return null;
    if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(text))
      return Number(text);
    return text;
  };
  const parseObject = (): Obj => {
    i++; // {
    const obj: Obj = {};
    for (;;) {
      skipWsComments();
      if (i >= src.length) { losses.t2("hjson/parse", "unterminated object"); break; }
      if (src[i] === "}") { i++; break; }
      let key: string;
      if (src[i] === '"') {
        let j = i + 1;
        while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; j++; }
        key = JSON.parse(src.slice(i, j + 1)) as string;
        i = j + 1;
      } else {
        const m = /^[^:\s{}[\],]+/.exec(src.slice(i));
        if (!m) { losses.t2("hjson/parse", `expected key at ${i}`); break; }
        key = m[0];
        i += m[0].length;
      }
      skipWsComments();
      if (src[i] === ":") i++;
      else losses.t2("hjson/parse", `expected : after key ${key}`);
      obj[key] = parseValue(false);
    }
    return obj;
  };
  const parseArray = (): DocData[] => {
    i++; // [
    const arr: DocData[] = [];
    for (;;) {
      skipWsComments();
      if (i >= src.length) { losses.t2("hjson/parse", "unterminated array"); break; }
      if (src[i] === "]") { i++; break; }
      arr.push(parseValue(false, true));
    }
    return arr;
  };
  skipWsComments();
  // root braces optional: key: value lines without { }
  if (src[i] !== "{" && src[i] !== "[" &&
      /^"?[^:\n{}[\],]+"?\s*:/.test(src.slice(i))) {
    const obj: Obj = {};
    while (i < src.length) {
      skipWsComments();
      if (i >= src.length) break;
      const m = /^"?([^:\n"]+?)"?\s*:/.exec(src.slice(i));
      if (!m) { losses.t2("hjson/parse", `expected key at ${i}`); break; }
      i += m[0].length;
      obj[m[1]!.trim()] = parseValue(false);
    }
    return obj;
  }
  const value = parseValue(true);
  skipWsComments();
  if (i < src.length)
    losses.t2("hjson/parse", `trailing content: ${src.slice(i, i + 40)}`);
  return value;
}
function emitHjson(value: DocData, losses: Losses): string {
  const quoteless = (s: string) =>
    s !== "" && !/^\s|\s$/.test(s) && !/[{}[\],]/.test(s) &&
    !/^(true|false|null|-?\d)/.test(s) && !s.includes("\n") &&
    !s.startsWith("#") && !s.startsWith("//");
  const scalar = (v: DocData): string => {
    if (v === null) return "null";
    if (typeof v === "boolean" || typeof v === "number") return String(v);
    if (typeof v === "string")
      return quoteless(v) ? v : JSON.stringify(v);
    return JSON.stringify(v);
  };
  const write = (v: DocData, indent: number): string[] => {
    const pad = "  ".repeat(indent);
    if (isObj(v)) {
      const out: string[] = [];
      for (const [k, val] of Object.entries(v)) {
        const key = /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
        if (isObj(val) && Object.keys(val).length)
          out.push(`${pad}${key}: {`, ...write(val, indent + 1), `${pad}}`);
        else if (Array.isArray(val) && val.length &&
                 val.some((x) => isObj(x) || Array.isArray(x)))
          out.push(`${pad}${key}: [`, ...write(val, indent + 1), `${pad}]`);
        else if (Array.isArray(val))
          out.push(`${pad}${key}: [${val.map(scalar).join(", ")}]`);
        else if (isObj(val)) out.push(`${pad}${key}: {}`);
        else out.push(`${pad}${key}: ${scalar(val)}`);
      }
      return out;
    }
    if (Array.isArray(v))
      return v.flatMap((item) =>
        isObj(item) || Array.isArray(item)
          ? [`${pad}${Array.isArray(item) ? "[" : "{"}`,
             ...write(item, indent + 1),
             `${pad}${Array.isArray(item) ? "]" : "}"}`]
          : [`${pad}${scalar(item)}`]);
    return [`${pad}${scalar(v)}`];
  };
  void losses;
  if (isObj(value)) return write(value, 0).join("\n") + "\n";
  if (Array.isArray(value))
    return "[\n" + write(value, 1).join("\n") + "\n]\n";
  return scalar(value) + "\n";
}
export const hjson = dataPreset("lang/hjson", "HJSON", ["hjson"],
  parseHjson, emitHjson);

// ---- KDL -------------------------------------------------------------------
// Document = node list: name args... prop=value { children }. Model:
// [{name, args:[...], props:{...}, children:[...]}]. Type annotations
// (type)name reported T1. Slashdash /- comments honoured (node dropped
// with T1 — it is commented out, but never silently).
type KdlNode = { name: string; args: DocData[]; props: Obj;
  children: KdlNode[] };
function parseKdl(src: string, losses: Losses): KdlNode[] {
  let i = 0;
  const skipSpace = (newlines: boolean) => {
    for (;;) {
      while (i < src.length &&
             (newlines ? /[ \t\r\n;]/.test(src[i]!) : /[ \t]/.test(src[i]!))) i++;
      if (src.startsWith("//", i)) {
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      if (src.startsWith("/*", i)) {
        let depth = 1;
        i += 2;
        while (i < src.length && depth > 0) {
          if (src.startsWith("/*", i)) { depth++; i += 2; }
          else if (src.startsWith("*/", i)) { depth--; i += 2; }
          else i++;
        }
        continue;
      }
      if (src[i] === "\\" && /\s/.test(src[i + 1] ?? "")) {
        // line continuation
        i++;
        continue;
      }
      break;
    }
  };
  const parseString = (): string => {
    if (src.startsWith('#"', i) || src[i] === "#") {
      const m = /^(#+)"/.exec(src.slice(i));
      if (m) {
        const hashes = m[1]!;
        const end = src.indexOf(`"${hashes}`, i + m[0].length);
        const body = src.slice(i + m[0].length, end < 0 ? src.length : end);
        i = end < 0 ? src.length : end + 1 + hashes.length;
        return body;
      }
    }
    let j = i + 1;
    while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; j++; }
    const raw = src.slice(i, j + 1);
    i = j + 1;
    try { return JSON.parse(raw) as string; }
    catch { return raw.slice(1, -1); }
  };
  const parseValue = (): DocData => {
    skipSpace(false);
    if (src[i] === "(") {
      const end = src.indexOf(")", i);
      losses.t1("kdl/type-annotation",
        `type annotation ${src.slice(i, end + 1)} dropped`);
      i = end + 1;
      return parseValue();
    }
    if (src[i] === '"' || src.startsWith('#"', i)) return parseString();
    const m = /^[^\s;{}()=/]+/.exec(src.slice(i));
    if (!m) throw new Error(`kdl: expected value at ${i}`);
    const tok = m[0];
    i += tok.length;
    if (tok === "#true" || tok === "true") return true;
    if (tok === "#false" || tok === "false") return false;
    if (tok === "#null" || tok === "null") return null;
    if (tok === "#inf") { losses.t1("kdl/inf", "#inf bridged as string"); return tok; }
    if (tok === "#-inf") { losses.t1("kdl/inf", "#-inf bridged as string"); return tok; }
    if (tok === "#nan") { losses.t1("kdl/nan", "#nan bridged as string"); return tok; }
    const num = tok.replace(/_/g, "");
    if (/^[+-]?0x[0-9a-fA-F]+$/.test(num)) return parseInt(num, 16);
    if (/^[+-]?0o[0-7]+$/.test(num))
      return parseInt(num.replace(/0o/, ""), 8) * (num.startsWith("-") ? -1 : 1);
    if (/^[+-]?0b[01]+$/.test(num))
      return parseInt(num.replace(/0b/, ""), 2) * (num.startsWith("-") ? -1 : 1);
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(num))
      return Number(num);
    return tok; // bare identifier as string (KDL v1 style)
  };
  const parseNodes = (inBlock: boolean): KdlNode[] => {
    const nodes: KdlNode[] = [];
    for (;;) {
      skipSpace(true);
      if (i >= src.length) {
        if (inBlock) losses.t2("kdl/parse", "unterminated children block");
        break;
      }
      if (src[i] === "}") {
        if (inBlock) { i++; break; }
        losses.t2("kdl/parse", "unexpected }");
        i++;
        continue;
      }
      let slashdash = false;
      if (src.startsWith("/-", i)) { slashdash = true; i += 2; skipSpace(false); }
      if (src[i] === "(") {
        const end = src.indexOf(")", i);
        losses.t1("kdl/type-annotation",
          `type annotation ${src.slice(i, end + 1)} dropped`);
        i = end + 1;
      }
      let name: string;
      if (src[i] === '"' || src.startsWith('#"', i)) name = parseString();
      else {
        const m = /^[^\s;{}()=/]+/.exec(src.slice(i));
        if (!m) { losses.t2("kdl/parse", `expected node name at ${i}`); break; }
        name = m[0];
        i += m[0].length;
      }
      const node: KdlNode = { name, args: [], props: {}, children: [] };
      for (;;) {
        skipSpace(false);
        if (i >= src.length || src[i] === "\n" || src[i] === ";" ||
            src[i] === "}") break;
        if (src.startsWith("/-", i)) {
          losses.t1("kdl/slashdash", "slashdashed entry dropped (commented out)");
          i += 2;
          skipSpace(false);
          if (src[i] === "{") { parseNodes(true); }
          else {
            // skip one arg/prop
            const save = i;
            const m = /^[^\s;{}()=/]+/.exec(src.slice(i));
            if (m && src[i + m[0].length] === "=") {
              i += m[0].length + 1;
              parseValue();
            } else { i = save; parseValue(); }
          }
          continue;
        }
        if (src[i] === "{") { i++; node.children = parseNodes(true); continue; }
        // prop or arg?
        const save = i;
        let key: string | null = null;
        if (src[i] === '"' || src.startsWith('#"', i)) {
          const s = parseString();
          if (src[i] === "=") key = s;
          else { node.args.push(s); continue; }
        } else {
          const m = /^[^\s;{}()=/]+/.exec(src.slice(i));
          if (m && src[i + m[0].length] === "=") {
            key = m[0];
            i += m[0].length;
          }
        }
        if (key !== null) {
          i++; // =
          node.props[key] = parseValue();
        } else {
          i = save;
          node.args.push(parseValue());
        }
      }
      if (slashdash)
        losses.t1("kdl/slashdash",
          `slashdashed node "${name}" dropped (commented out)`);
      else nodes.push(node);
    }
    return nodes;
  };
  return parseNodes(false);
}
function emitKdl(value: DocData, losses: Losses): string {
  if (isObj(value)) {
    // plain object bridges to nodes: key scalar -> arg, key object ->
    // children, key array -> repeated nodes / multiple args (T1: the
    // node model is not the object model, round-trip is not identity)
    losses.t1("kdl/object-bridge",
      "object bridged to KDL nodes (keys become node names); " +
      "kdl -> json returns the node model, not the object");
    const toNodes = (obj: Obj): DocData[] =>
      Object.entries(obj).flatMap(([k, v]): DocData[] => {
        if (isObj(v))
          return [{ name: k, args: [], props: {}, children: toNodes(v) }];
        if (Array.isArray(v) && v.some((x) => isObj(x) || Array.isArray(x)))
          return v.map((x) => isObj(x)
            ? { name: k, args: [], props: {}, children: toNodes(x) }
            : { name: k, args: [x], props: {}, children: [] });
        if (Array.isArray(v))
          return [{ name: k, args: v, props: {}, children: [] }];
        return [{ name: k, args: [v], props: {}, children: [] }];
      });
    value = toNodes(value);
  }
  if (!Array.isArray(value)) {
    shapeT2(losses, "kdl", "an array of nodes [{name,args,props,children}]", value);
    return "";
  }
  const scalar = (v: DocData): string => {
    if (v === null) return "#null";
    if (typeof v === "boolean") return v ? "#true" : "#false";
    if (typeof v === "number") return String(v);
    if (typeof v === "string") return JSON.stringify(v);
    losses.t2("kdl/shape", `nested ${Array.isArray(v) ? "array" : "object"} ` +
      `cannot be a KDL argument; use children nodes`);
    return "#null";
  };
  const ident = (s: string) =>
    /^[A-Za-z_][A-Za-z0-9_-]*$/.test(s) ? s : JSON.stringify(s);
  const write = (nodes: DocData[], indent: number): string[] => {
    const out: string[] = [];
    for (const n of nodes) {
      if (!isObj(n) || typeof n.name !== "string") {
        losses.t2("kdl/shape", `node ${JSON.stringify(n).slice(0, 60)} has no name`);
        continue;
      }
      const pad = "    ".repeat(indent);
      const extra = Object.keys(n).filter((k) =>
        !["name", "args", "props", "children"].includes(k));
      if (extra.length)
        losses.t2("kdl/shape",
          `node "${n.name}" has unmodelled keys [${extra.join(", ")}]; refused`);
      const args = Array.isArray(n.args) ? n.args : [];
      const props = isObj(n.props) ? n.props : {};
      const children = Array.isArray(n.children) ? n.children : [];
      let line = pad + ident(n.name);
      for (const a of args) line += " " + scalar(a);
      for (const [k, v] of Object.entries(props))
        line += ` ${ident(k)}=${scalar(v)}`;
      if (children.length) {
        out.push(line + " {", ...write(children, indent + 1), pad + "}");
      } else out.push(line);
    }
    return out;
  };
  return write(value, 0).join("\n") + "\n";
}
export const kdl = dataPreset("lang/kdl", "KDL", ["kdl"],
  (s, l) => parseKdl(s, l) as unknown as DocData, emitKdl);

// ---- RON -------------------------------------------------------------------
// Rusty Object Notation subset: structs Name(...)/Name{...}, tuples,
// lists, maps {k: v}, strings/chars, numbers, bool, None/Some(x),
// unit (). Named struct -> {$type:"Name", ...} (T1); tuple struct ->
// {$type:"Name", $tuple:[...]}; Some(x) -> x (T1); char -> string (T1).
function parseRon(src: string, losses: Losses): DocData {
  let i = 0;
  const skip = () => {
    for (;;) {
      while (i < src.length && /\s/.test(src[i]!)) i++;
      if (src.startsWith("//", i)) {
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      if (src.startsWith("/*", i)) {
        const end = src.indexOf("*/", i);
        i = end < 0 ? src.length : end + 2;
        continue;
      }
      break;
    }
  };
  const parseValue = (): DocData => {
    skip();
    const c = src[i];
    if (c === '"') {
      if (src.startsWith('r#"', i) || src.startsWith('r"', i)) {
        const hashes = /^r(#+)"/.exec(src.slice(i))?.[1] ?? "";
        const start = i + 2 + hashes.length;
        const end = src.indexOf(`"${hashes}`, start);
        const body = src.slice(start, end < 0 ? src.length : end);
        i = end < 0 ? src.length : end + 1 + hashes.length;
        return body;
      }
      let j = i + 1;
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; j++; }
      const raw = src.slice(i, j + 1);
      i = j + 1;
      try { return JSON.parse(raw) as string; } catch { return raw.slice(1, -1); }
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      const body = src.slice(i + 1, end < 0 ? src.length : end);
      i = end < 0 ? src.length : end + 1;
      losses.t1("ron/char", `char '${body}' bridged as string`);
      return body;
    }
    if (c === "[") {
      i++;
      const arr: DocData[] = [];
      for (;;) {
        skip();
        if (src[i] === "]") { i++; break; }
        arr.push(parseValue());
        skip();
        if (src[i] === ",") i++;
      }
      return arr;
    }
    if (c === "(") {
      i++;
      skip();
      if (src[i] === ")") { i++; losses.t1("ron/unit", "unit () bridged as null"); return null; }
      // struct fields name: value, or tuple values
      const save = i;
      const fieldRe = /^([A-Za-z_]\w*)\s*:/;
      if (fieldRe.test(src.slice(i))) {
        const obj: Obj = {};
        for (;;) {
          skip();
          if (src[i] === ")") { i++; break; }
          const m = fieldRe.exec(src.slice(i));
          if (!m) { losses.t2("ron/parse", `expected field at ${i}`); break; }
          i += m[0].length;
          obj[m[1]!] = parseValue();
          skip();
          if (src[i] === ",") i++;
        }
        return obj;
      }
      i = save;
      const items: DocData[] = [];
      for (;;) {
        skip();
        if (src[i] === ")") { i++; break; }
        items.push(parseValue());
        skip();
        if (src[i] === ",") i++;
      }
      return items.length === 1 ? items[0]! : items;
    }
    if (c === "{") {
      i++;
      const obj: Obj = {};
      for (;;) {
        skip();
        if (src[i] === "}") { i++; break; }
        const key = parseValue();
        skip();
        if (src[i] === ":") i++;
        const value = parseValue();
        if (typeof key === "string" || typeof key === "number")
          obj[String(key)] = value;
        else {
          losses.t2("ron/map-key",
            `non-scalar map key ${JSON.stringify(key)} refused`);
        }
        skip();
        if (src[i] === ",") i++;
      }
      return obj;
    }
    const m = /^[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*/.exec(src.slice(i));
    if (m) {
      const name = m[0];
      i += name.length;
      skip();
      if (name === "true") return true;
      if (name === "false") return false;
      if (name === "None") return null;
      if (name === "Some" && src[i] === "(") {
        losses.t1("ron/option", "Some(x) bridged as x; None as null");
        return parseValue();
      }
      if (src[i] === "(" || src[i] === "{") {
        const inner = parseValue();
        losses.t1("ron/named-struct",
          `named struct ${name} bridged with $type tag`);
        if (isObj(inner)) return { $type: name, ...inner };
        if (Array.isArray(inner)) return { $type: name, $tuple: inner };
        return { $type: name, $tuple: [inner] };
      }
      // bare enum variant
      losses.t1("ron/variant", `enum variant ${name} bridged as string`);
      return name;
    }
    const num = /^[+-]?(\d[\d_]*\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      i += num[0].length;
      // integer suffixes i32/u64/f64...
      const suffix = /^[iuf]\d+/.exec(src.slice(i));
      if (suffix) i += suffix[0].length;
      return Number(num[0].replace(/_/g, ""));
    }
    throw new Error(`ron: unexpected ${JSON.stringify(src.slice(i, i + 20))}`);
  };
  const value = parseValue();
  skip();
  if (i < src.length)
    losses.t2("ron/parse", `trailing content: ${src.slice(i, i + 40)}`);
  return value;
}
function emitRon(value: DocData, losses: Losses, indent = 0): string {
  const pad = "    ".repeat(indent);
  const padIn = "    ".repeat(indent + 1);
  if (value === null) return "None";
  if (typeof value === "boolean" || typeof value === "number")
    return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (!value.length) return "[]";
    return "[\n" + value.map((v) =>
      padIn + emitRon(v, losses, indent + 1) + ",").join("\n") +
      "\n" + pad + "]";
  }
  const type = typeof value.$type === "string" ? value.$type : null;
  if (type && Array.isArray(value.$tuple))
    return `${type}(${value.$tuple.map((v) => emitRon(v, losses, indent)).join(", ")})`;
  const entries = Object.entries(value).filter(([k]) => k !== "$type");
  if (!entries.length) return type ? `${type}()` : "{}"; // RON map, not unit
  const body = entries.map(([k, v]) =>
    padIn + (/^[A-Za-z_]\w*$/.test(k) ? k : JSON.stringify(k)) +
    ": " + emitRon(v, losses, indent + 1) + ",").join("\n");
  // plain object without $type is a map in RON; with $type a struct
  return type ? `${type}(\n${body}\n${pad})` : `{\n${body}\n${pad}}`;
}
export const ron = dataPreset("lang/ron", "RON", ["ron"],
  parseRon, (v, l) => emitRon(v, l) + "\n");

// ---- gitignore -------------------------------------------------------------
// Model: array of pattern strings (negation ! and dir / kept verbatim).
// Comments/blank lines are not patterns: T1 when dropped.
export const gitignore = dataPreset("lang/gitignore", "gitignore",
  ["gitignore"],
  (src, losses) => {
    const patterns: string[] = [];
    let comments = 0;
    for (const raw of lines(src)) {
      const t = raw.trim();
      if (!t) continue;
      if (t.startsWith("#")) { comments++; continue; }
      patterns.push(t);
    }
    if (comments)
      losses.t1("gitignore/comments",
        `${comments} comment line(s) not modelled`);
    return patterns;
  },
  (value, losses) => {
    if (!Array.isArray(value)) {
      shapeT2(losses, "gitignore", "an array of pattern strings", value);
      return "";
    }
    const out: string[] = [];
    for (const p of value) {
      if (typeof p === "string") out.push(p);
      else losses.t2("gitignore/shape",
        `pattern ${JSON.stringify(p)} is not a string`);
    }
    return out.join("\n") + "\n";
  });

// ---- SSH config ------------------------------------------------------------
// Model: {global:{...}, hosts:[{host, options:{...}}]}. Repeated keys
// (IdentityFile, LocalForward...) collect into arrays. Match blocks and
// Include are T2/T1 — they change resolution semantics.
export const sshConfig = dataPreset("lang/ssh-config", "SSH Config", [],
  (src, losses) => {
    const globalOpts: Obj = {};
    const hosts: DocData[] = [];
    let current: Obj = globalOpts;
    const put = (obj: Obj, key: string, value: string) => {
      const prev = obj[key];
      if (prev === undefined) obj[key] = value;
      else if (Array.isArray(prev)) prev.push(value);
      else obj[key] = [prev, value];
    };
    for (const raw of lines(src)) {
      const t = raw.trim();
      if (!t || t.startsWith("#")) continue;
      const m = /^([A-Za-z0-9]+)[\s=]+(.+)$/.exec(t) ??
        /^([A-Za-z0-9]+)$/.exec(t);
      if (!m) { losses.t2("ssh-config/parse", `unparsed line: ${t}`); continue; }
      const key = m[1]!, value = (m[2] ?? "").trim();
      if (/^host$/i.test(key)) {
        const entry: Obj = { host: value, options: {} };
        hosts.push(entry);
        current = entry.options as Obj;
      } else if (/^match$/i.test(key)) {
        losses.t2("ssh-config/match",
          `Match block (${value}) changes resolution; refused`);
        current = {};
      } else if (/^include$/i.test(key)) {
        losses.t1("ssh-config/include",
          `Include ${value} not followed; kept as option`);
        put(current, key, value);
      } else put(current, key, value);
    }
    return { global: globalOpts, hosts };
  },
  (value, losses) => {
    if (!isObj(value) || !Array.isArray(value.hosts)) {
      shapeT2(losses, "ssh-config",
        "{global:{...}, hosts:[{host, options:{...}}]}", value);
      return "";
    }
    const out: string[] = [];
    const writeOpts = (opts: Obj, indent: string) => {
      for (const [k, v] of Object.entries(opts))
        for (const item of Array.isArray(v) ? v : [v])
          out.push(`${indent}${k} ${String(item)}`);
    };
    if (isObj(value.global)) writeOpts(value.global, "");
    for (const h of value.hosts as DocData[]) {
      if (!isObj(h) || typeof h.host !== "string") {
        losses.t2("ssh-config/shape", `host entry ${JSON.stringify(h)} has no host`);
        continue;
      }
      out.push("", `Host ${h.host}`);
      if (isObj(h.options)) writeOpts(h.options, "    ");
    }
    return out.join("\n").replace(/^\n/, "") + "\n";
  });

// ---- Ansible YAML ----------------------------------------------------------
// Playbook = YAML list of plays. Lift validates play/task shape and
// reports Jinja templating (it executes at apply time, kept verbatim).
export const ansible = dataPreset("lang/ansible", "Ansible YAML", [],
  (src, losses) => {
    const value = parseYaml(src, losses);
    if (/\{\{|\{%/.test(src))
      losses.t1("ansible/jinja",
        "Jinja2 templates kept verbatim; they evaluate at apply time");
    if (Array.isArray(value)) {
      value.forEach((play, idx) => {
        if (!isObj(play)) {
          losses.t1("ansible/shape", `play ${idx} is not a mapping`);
          return;
        }
        if (!("hosts" in play) && !("tasks" in play) &&
            !("import_playbook" in play))
          losses.t1("ansible/shape",
            `play ${idx} has no hosts/tasks; not a standard play`);
      });
    } else if (isObj(value)) {
      losses.t1("ansible/shape",
        "top-level mapping lifted as vars/tasks file, not a playbook");
    }
    return value;
  },
  (value, losses) => {
    void losses;
    return emitYaml(value);
  });

// ---- Nickel ----------------------------------------------------------------
// Config expression subset: records {field = value,}, arrays, strings
// (interpolation %{..} T2), numbers, bool, null. let/fun/if/import/
// contracts (| Type) and record merge (&) are programs: T2.
function parseNickel(src: string, losses: Losses): DocData {
  let i = 0;
  const skip = () => {
    for (;;) {
      while (i < src.length && /\s/.test(src[i]!)) i++;
      if (src[i] === "#") {
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      break;
    }
  };
  const parseValue = (): DocData => {
    skip();
    const c = src[i];
    if (c === "{") {
      i++;
      const obj: Obj = {};
      for (;;) {
        skip();
        if (src[i] === "}") { i++; break; }
        if (i >= src.length) { losses.t2("nickel/parse", "unterminated record"); break; }
        let key: string;
        if (src[i] === '"') {
          const v = parseValue();
          key = String(v);
        } else {
          const m = /^[A-Za-z_][\w-]*/.exec(src.slice(i));
          if (!m) { losses.t2("nickel/parse", `expected field at ${i}`); break; }
          key = m[0];
          i += m[0].length;
        }
        skip();
        // field metadata: | doc "..." | default | Type, and : Type
        while (src[i] === "|" || src[i] === ":") {
          const kind = src[i];
          i++;
          skip();
          const m = /^[A-Za-z_][\w.]*/.exec(src.slice(i));
          const word = m?.[0] ?? "";
          i += word.length;
          skip();
          if (src[i] === '"') parseValue(); // doc string
          losses.t1("nickel/metadata",
            `field ${key} ${kind === "|" ? "metadata" : "type annotation"} ` +
            `(${word}) dropped; value kept`);
          skip();
        }
        if (src[i] === "=") i++;
        else losses.t2("nickel/parse", `expected = after field ${key}`);
        obj[key] = parseValue();
        skip();
        if (src[i] === ",") i++;
      }
      return obj;
    }
    if (c === "[") {
      i++;
      const arr: DocData[] = [];
      for (;;) {
        skip();
        if (src[i] === "]") { i++; break; }
        arr.push(parseValue());
        skip();
        if (src[i] === ",") i++;
      }
      return arr;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; j++; }
      const raw = src.slice(i, j + 1);
      i = j + 1;
      if (raw.includes("%{"))
        losses.t2("nickel/interpolation",
          "string interpolation %{...} evaluates; refused");
      try { return JSON.parse(raw) as string; } catch { return raw.slice(1, -1); }
    }
    const m = /^(true|false|null)\b/.exec(src.slice(i));
    if (m) {
      i += m[0].length;
      return m[1] === "true" ? true : m[1] === "false" ? false : null;
    }
    const num = /^[+-]?(\d[\d_]*\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) { i += num[0].length; return Number(num[0].replace(/_/g, "")); }
    const word = /^[A-Za-z_][\w.]*/.exec(src.slice(i))?.[0] ?? src.slice(i, i + 10);
    throw new Error(`nickel: ${word} is outside the config subset ` +
      `(let/fun/if/import/merge are programs); refused`);
  };
  const value = parseValue();
  skip();
  if (src[i] === "&")
    losses.t2("nickel/merge", "record merge & is evaluation, not data; refused");
  else if (i < src.length)
    losses.t2("nickel/parse", `trailing content: ${src.slice(i, i + 40)}`);
  return value;
}
function emitNickel(value: DocData, losses: Losses, indent = 0): string {
  const pad = "  ".repeat(indent);
  const padIn = "  ".repeat(indent + 1);
  if (value === null) {
    // Nickel has no null; emitting the identifier would be a program
    losses.t2("nickel/null", "Nickel has no null value; refused, not faked");
    return "null";
  }
  if (typeof value === "boolean" || typeof value === "number")
    return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (!value.length) return "[]";
    return "[\n" + value.map((v) =>
      padIn + emitNickel(v, losses, indent + 1) + ",").join("\n") + "\n" + pad + "]";
  }
  const entries = Object.entries(value);
  if (!entries.length) return "{}";
  return "{\n" + entries.map(([k, v]) =>
    padIn + (/^[A-Za-z_][\w-]*$/.test(k) ? k : JSON.stringify(k)) +
    " = " + emitNickel(v, losses, indent + 1) + ",").join("\n") + "\n" + pad + "}";
}
export const nickel = dataPreset("lang/nickel", "Nickel", ["ncl"],
  parseNickel, (v, l) => emitNickel(v, l) + "\n");

// ---- Cedar -----------------------------------------------------------------
// Policy subset: @annotations, permit/forbid (principal, action, resource)
// when/unless { expr };. Scope clauses and condition expressions are
// kept as verbatim strings (T1) — Cedar expressions are not evaluated.
export const cedar = dataPreset("lang/cedar", "Cedar", ["cedar"],
  (src, losses) => {
    const policies: DocData[] = [];
    let rest = src.replace(/\/\/[^\n]*/g, "");
    for (;;) {
      rest = rest.trimStart();
      if (!rest) break;
      const annotations: Obj = {};
      let m: RegExpExecArray | null;
      while ((m = /^@(\w+)\("([^"]*)"\)\s*/.exec(rest))) {
        annotations[m[1]!] = m[2]!;
        rest = rest.slice(m[0].length);
      }
      m = /^(permit|forbid)\s*\(/.exec(rest);
      if (!m) {
        losses.t2("cedar/parse",
          `expected permit/forbid policy: ${rest.slice(0, 60)}`);
        break;
      }
      const effect = m[1]!;
      rest = rest.slice(m[0].length);
      // scope: three comma-separated clauses at depth 0
      const scope: string[] = [];
      let depth = 0, buf = "";
      while (rest.length) {
        const c = rest[0]!;
        if (c === "(" || c === "[" || c === "{") depth++;
        if (c === ")" && depth === 0) { rest = rest.slice(1); break; }
        if (c === ")" || c === "]" || c === "}") depth--;
        if (c === "," && depth === 0) { scope.push(buf.trim()); buf = ""; }
        else buf += c;
        rest = rest.slice(1);
      }
      if (buf.trim()) scope.push(buf.trim());
      const conditions: DocData[] = [];
      for (;;) {
        rest = rest.trimStart();
        const cm = /^(when|unless)\s*\{/.exec(rest);
        if (!cm) break;
        rest = rest.slice(cm[0].length);
        let d = 1, expr = "";
        while (rest.length && d > 0) {
          const c = rest[0]!;
          if (c === "{") d++;
          if (c === "}") { d--; if (d === 0) { rest = rest.slice(1); break; } }
          expr += c;
          rest = rest.slice(1);
        }
        conditions.push({ kind: cm[1]!, expr: expr.trim() });
      }
      rest = rest.trimStart();
      if (rest.startsWith(";")) rest = rest.slice(1);
      else losses.t2("cedar/parse", "policy missing terminating ;");
      if (scope.length !== 3)
        losses.t2("cedar/scope",
          `policy scope has ${scope.length} clauses, expected principal/action/resource`);
      losses.t1("cedar/expression",
        "scope/condition expressions kept verbatim; not evaluated");
      policies.push({
        ...(Object.keys(annotations).length ? { annotations } : {}),
        effect,
        principal: scope[0] ?? "principal",
        action: scope[1] ?? "action",
        resource: scope[2] ?? "resource",
        conditions,
      });
    }
    return { policies };
  },
  (value, losses) => {
    if (!isObj(value) || !Array.isArray(value.policies)) {
      shapeT2(losses, "cedar", "{policies:[{effect,principal,action,resource,conditions}]}", value);
      return "";
    }
    const out: string[] = [];
    for (const p of value.policies as DocData[]) {
      if (!isObj(p)) { losses.t2("cedar/shape", "policy is not an object"); continue; }
      if (isObj(p.annotations))
        for (const [k, v] of Object.entries(p.annotations))
          out.push(`@${k}(${JSON.stringify(String(v))})`);
      out.push(`${String(p.effect ?? "permit")} (` +
        `${String(p.principal ?? "principal")}, ` +
        `${String(p.action ?? "action")}, ` +
        `${String(p.resource ?? "resource")})`);
      if (Array.isArray(p.conditions))
        for (const c of p.conditions as DocData[])
          if (isObj(c)) out.push(`${String(c.kind)} { ${String(c.expr)} }`);
      out[out.length - 1] += ";";
      out.push("");
    }
    return out.join("\n");
  },
  { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf8", async: "none", memory: "gc" });

// ---- Rego ------------------------------------------------------------------
// Subset: package, import, default rules, complete rules name := value,
// partial rules name { body } / name contains x if { body }. Rule bodies
// are verbatim strings (T1); constant values parse as data.
function parseRegoValue(s: string): DocData | undefined {
  const t = s.trim();
  try { return JSON.parse(t) as DocData; } catch { /* not JSON */ }
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null") return null;
  return undefined;
}
export const rego = dataPreset("lang/rego", "Rego", ["rego"],
  (src, losses) => {
    const ls = lines(src);
    let pkg = "";
    const imports: string[] = [];
    const rules: DocData[] = [];
    let i = 0;
    while (i < ls.length) {
      const t = ls[i]!.trim();
      i++;
      if (!t || t.startsWith("#")) continue;
      let m: RegExpExecArray | null;
      if ((m = /^package\s+([\w.]+)/.exec(t))) { pkg = m[1]!; continue; }
      if ((m = /^import\s+(.+)$/.exec(t))) { imports.push(m[1]!.trim()); continue; }
      const isDefault = /^default\s+/.test(t);
      const head = t.replace(/^default\s+/, "");
      if ((m = /^([\w.]+)\s*:=\s*(.+)$/.exec(head)) ||
          (m = /^([\w.]+)\s*=\s*(.+)$/.exec(head))) {
        const value = parseRegoValue(m[2]!);
        if (value === undefined)
          losses.t1("rego/expression",
            `rule ${m[1]} value kept verbatim; not evaluated`);
        rules.push({ name: m[1]!, ...(isDefault ? { default: true } : {}),
          ...(value !== undefined ? { value } : { expr: m[2]!.trim() }) });
        continue;
      }
      if ((m = /^([\w.]+)(?:\s+contains\s+(\S+))?(?:\s+if)?\s*\{\s*$/.exec(head)) ||
          (m = /^([\w.]+)(?:\s+contains\s+(\S+))?\s+if\s*\{\s*$/.exec(head))) {
        const body: string[] = [];
        let depth = 1;
        while (i < ls.length && depth > 0) {
          const l = ls[i++]!;
          depth += (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length;
          if (depth > 0) body.push(l.trim());
        }
        losses.t1("rego/body",
          `rule ${m[1]} body kept verbatim; not evaluated`);
        rules.push({ name: m[1]!,
          ...(m[2] ? { contains: m[2] } : {}),
          ...(isDefault ? { default: true } : {}),
          body: body.filter(Boolean).join("\n") });
        continue;
      }
      if (/^else\b/.test(t)) {
        losses.t2("rego/else", "else chains are outside the subset; refused");
        continue;
      }
      losses.t2("rego/parse", `unparsed Rego line: ${t}`);
    }
    return { package: pkg, imports, rules };
  },
  (value, losses) => {
    if (!isObj(value) || !Array.isArray(value.rules)) {
      shapeT2(losses, "rego", "{package, imports, rules:[{name,value|body}]}", value);
      return "";
    }
    const out: string[] = [];
    if (typeof value.package === "string" && value.package)
      out.push(`package ${value.package}`, "");
    if (Array.isArray(value.imports))
      for (const imp of value.imports) out.push(`import ${String(imp)}`);
    if (Array.isArray(value.imports) && value.imports.length) out.push("");
    for (const r of value.rules as DocData[]) {
      if (!isObj(r) || typeof r.name !== "string") {
        losses.t2("rego/shape", `rule ${JSON.stringify(r)} has no name`);
        continue;
      }
      const dflt = r.default ? "default " : "";
      if (typeof r.body === "string") {
        const contains = typeof r.contains === "string"
          ? ` contains ${r.contains}` : "";
        out.push(`${dflt}${r.name}${contains} if {`,
          ...r.body.split("\n").map((l) => `\t${l}`), "}", "");
      } else if ("value" in r)
        out.push(`${dflt}${r.name} := ${JSON.stringify(r.value)}`, "");
      else if (typeof r.expr === "string")
        out.push(`${dflt}${r.name} := ${r.expr}`, "");
      else losses.t2("rego/shape", `rule ${r.name} has no value/body`);
    }
    return out.join("\n");
  });

// ---- Sentinel --------------------------------------------------------------
// HashiCorp policy subset: import "x" [as y], assignments name = expr,
// rules name = rule { expr }, main rule. Expressions verbatim (T1);
// constant assignments parse as data.
export const sentinel = dataPreset("lang/sentinel", "Sentinel", ["sentinel"],
  (src, losses) => {
    const imports: DocData[] = [];
    const assignments: DocData[] = [];
    const rules: DocData[] = [];
    let rest = src.replace(/\/\/[^\n]*/g, "").replace(/#[^\n]*/g, "");
    const takeBraced = (s: string): [string, string] => {
      let depth = 0;
      for (let k = 0; k < s.length; k++) {
        if (s[k] === "{") depth++;
        else if (s[k] === "}") {
          depth--;
          if (depth === 0) return [s.slice(1, k), s.slice(k + 1)];
        }
      }
      return [s.slice(1), ""];
    };
    for (;;) {
      rest = rest.trimStart();
      if (!rest) break;
      let m: RegExpExecArray | null;
      if ((m = /^import\s+"([^"]+)"(?:\s+as\s+(\w+))?/.exec(rest))) {
        imports.push({ path: m[1]!, ...(m[2] ? { as: m[2] } : {}) });
        rest = rest.slice(m[0].length);
        continue;
      }
      if ((m = /^(\w+)\s*=\s*rule\s*(?:when\s*\{[^}]*\}\s*)?\{/.exec(rest))) {
        const [body, after] = takeBraced(rest.slice(m[0].length - 1));
        losses.t1("sentinel/rule",
          `rule ${m[1]} body kept verbatim; not evaluated`);
        rules.push({ name: m[1]!, body: body.trim() });
        rest = after;
        continue;
      }
      if ((m = /^(\w+)\s*=\s*/.exec(rest))) {
        rest = rest.slice(m[0].length);
        // value to end of line, respecting brackets
        let depth = 0, k = 0;
        while (k < rest.length) {
          const c = rest[k]!;
          if ("([{".includes(c)) depth++;
          else if (")]}".includes(c)) depth--;
          else if (c === "\n" && depth === 0) break;
          k++;
        }
        const expr = rest.slice(0, k).trim();
        rest = rest.slice(k);
        const value = parseRegoValue(expr);
        if (value === undefined)
          losses.t1("sentinel/expression",
            `assignment ${m[1]} kept verbatim; not evaluated`);
        assignments.push({ name: m[1]!,
          ...(value !== undefined ? { value } : { expr }) });
        continue;
      }
      if ((m = /^func\s+(\w+)\s*\(/.exec(rest))) {
        losses.t2("sentinel/func",
          `func ${m[1]} is a program, not policy data; refused`);
        break;
      }
      losses.t2("sentinel/parse", `unparsed Sentinel: ${rest.slice(0, 60)}`);
      break;
    }
    return { imports, assignments, rules };
  },
  (value, losses) => {
    if (!isObj(value) || !Array.isArray(value.rules)) {
      shapeT2(losses, "sentinel", "{imports, assignments, rules:[{name,body}]}", value);
      return "";
    }
    const out: string[] = [];
    if (Array.isArray(value.imports))
      for (const imp of value.imports as DocData[])
        if (isObj(imp))
          out.push(`import ${JSON.stringify(String(imp.path))}` +
            (imp.as ? ` as ${String(imp.as)}` : ""));
    if (Array.isArray(value.assignments))
      for (const a of value.assignments as DocData[])
        if (isObj(a))
          out.push(`${String(a.name)} = ` +
            ("value" in a ? JSON.stringify(a.value) : String(a.expr)));
    if (out.length) out.push("");
    for (const r of value.rules as DocData[]) {
      if (!isObj(r)) { losses.t2("sentinel/shape", "rule is not an object"); continue; }
      out.push(`${String(r.name)} = rule {`,
        ...String(r.body ?? "").split("\n").map((l) => `  ${l.trim()}`),
        "}", "");
    }
    return out.join("\n");
  },
  { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf8", async: "none", memory: "gc" });

// ---- Puppet ----------------------------------------------------------------
// Manifest subset: resource declarations type { 'title': attr => value }
// (multiple titles, defaults Type { attr => v }), class/define wrappers
// with parameters, include. Variables, conditionals, functions and
// collectors are programs: T2. Attribute values: scalars/arrays/hashes;
// variable refs kept as "$name" strings with T1.
export const puppet = dataPreset("lang/puppet", "Puppet", [],
  (src, losses) => {
    let i = 0;
    const resources: DocData[] = [];
    const includes: string[] = [];
    const classes: DocData[] = [];
    const skip = () => {
      for (;;) {
        while (i < src.length && /\s/.test(src[i]!)) i++;
        if (src[i] === "#") {
          while (i < src.length && src[i] !== "\n") i++;
          continue;
        }
        break;
      }
    };
    const parseValue = (): DocData => {
      skip();
      const c = src[i];
      if (c === "'" || c === '"') {
        let j = i + 1;
        while (j < src.length && src[j] !== c) { if (src[j] === "\\") j++; j++; }
        const body = src.slice(i + 1, j);
        i = j + 1;
        if (c === '"' && body.includes("$"))
          losses.t1("puppet/interpolation",
            "double-quoted interpolation kept verbatim");
        return body;
      }
      if (c === "[") {
        i++;
        const arr: DocData[] = [];
        for (;;) {
          skip();
          if (src[i] === "]") { i++; break; }
          arr.push(parseValue());
          skip();
          if (src[i] === ",") i++;
        }
        return arr;
      }
      if (c === "{") {
        i++;
        const obj: Obj = {};
        for (;;) {
          skip();
          if (src[i] === "}") { i++; break; }
          const k = parseValue();
          skip();
          if (src.startsWith("=>", i)) i += 2;
          obj[String(k)] = parseValue();
          skip();
          if (src[i] === ",") i++;
        }
        return obj;
      }
      const m = /^[^\s,}\]]+/.exec(src.slice(i));
      if (!m) throw new Error(`puppet: expected value at ${i}`);
      const tok = m[0];
      i += tok.length;
      if (tok === "true") return true;
      if (tok === "false") return false;
      if (tok === "undef") return null;
      if (/^-?\d+(\.\d+)?$/.test(tok)) return Number(tok);
      if (tok.startsWith("$"))
        losses.t1("puppet/variable", `variable ${tok} kept as string`);
      return tok;
    };
    const parseAttrs = (): Obj => {
      const attrs: Obj = {};
      for (;;) {
        skip();
        if (src[i] === "}" || src[i] === ";") break;
        const m = /^(\w+)\s*=>/.exec(src.slice(i));
        if (!m) break;
        i += m[0].length;
        attrs[m[1]!] = parseValue();
        skip();
        if (src[i] === ",") i++;
      }
      return attrs;
    };
    const parseBody = (sink: DocData[]) => {
      for (;;) {
        skip();
        if (i >= src.length || src[i] === "}") { i++; return; }
        let m: RegExpExecArray | null;
        if ((m = /^include\s+([\w:]+)/.exec(src.slice(i)))) {
          includes.push(m[1]!);
          i += m[0].length;
          continue;
        }
        if ((m = /^(class|define)\s+([\w:]+)\s*(\([^)]*\))?\s*\{/.exec(src.slice(i)))) {
          i += m[0].length;
          const inner: DocData[] = [];
          parseBody(inner);
          classes.push({ kind: m[1]!, name: m[2]!,
            ...(m[3] ? { params: m[3].slice(1, -1).trim() } : {}),
            resources: inner });
          if (m[3])
            losses.t1("puppet/params",
              `${m[1]} ${m[2]} parameters kept as verbatim string`);
          continue;
        }
        if ((m = /^([\w:]+)\s*\{/.exec(src.slice(i)))) {
          const type = m[1]!;
          i += m[0].length;
          skip();
          // defaults: Type { attr => v } (no title)
          if (/^\w+\s*=>/.test(src.slice(i))) {
            const attrs = parseAttrs();
            skip();
            if (src[i] === "}") i++;
            sink.push({ type, title: null, attributes: attrs, defaults: true });
            continue;
          }
          for (;;) {
            skip();
            if (src[i] === "}") { i++; break; }
            const title = parseValue();
            skip();
            if (src[i] === ":") i++;
            const attrs = parseAttrs();
            sink.push({ type, title, attributes: attrs });
            skip();
            if (src[i] === ";") { i++; continue; }
            if (src[i] === "}") { i++; break; }
          }
          continue;
        }
        if (/^(if|unless|case|node|function)\b/.test(src.slice(i)) ||
            src[i] === "$") {
          const word = /^\S+/.exec(src.slice(i))![0];
          losses.t2("puppet/program",
            `${word} is manifest logic, not resource data; refused`);
          // skip to end of line to avoid cascading errors
          while (i < src.length && src[i] !== "\n") i++;
          continue;
        }
        losses.t2("puppet/parse", `unparsed Puppet at ${i}: ${src.slice(i, i + 40)}`);
        while (i < src.length && src[i] !== "\n") i++;
      }
    };
    parseBody(resources);
    return { includes, classes, resources };
  },
  (value, losses) => {
    if (!isObj(value) || !Array.isArray(value.resources)) {
      shapeT2(losses, "puppet", "{includes, classes, resources:[{type,title,attributes}]}", value);
      return "";
    }
    const scalar = (v: DocData): string => {
      if (v === null) return "undef";
      if (typeof v === "boolean" || typeof v === "number") return String(v);
      if (typeof v === "string")
        return v.startsWith("$") ? v : `'${v.replace(/'/g, "\\'")}'`;
      if (Array.isArray(v)) return `[${v.map(scalar).join(", ")}]`;
      return `{ ${Object.entries(v).map(([k, val]) =>
        `${scalar(k)} => ${scalar(val)}`).join(", ")} }`;
    };
    const out: string[] = [];
    const writeResources = (rs: DocData[], indent: string) => {
      for (const r of rs) {
        if (!isObj(r)) { losses.t2("puppet/shape", "resource is not an object"); continue; }
        const attrs = isObj(r.attributes) ? r.attributes : {};
        out.push(`${indent}${String(r.type)} {` +
          (r.title === null || r.title === undefined
            ? "" : ` ${scalar(r.title as DocData)}:`));
        for (const [k, v] of Object.entries(attrs))
          out.push(`${indent}  ${k} => ${scalar(v)},`);
        out.push(`${indent}}`);
      }
    };
    if (Array.isArray(value.includes))
      for (const inc of value.includes) out.push(`include ${String(inc)}`);
    if (Array.isArray(value.classes))
      for (const c of value.classes as DocData[]) {
        if (!isObj(c)) continue;
        out.push(`${String(c.kind ?? "class")} ${String(c.name)}` +
          (c.params ? ` (${String(c.params)})` : "") + " {");
        if (Array.isArray(c.resources)) writeResources(c.resources, "  ");
        out.push("}");
      }
    writeResources(value.resources as DocData[], "");
    return out.join("\n") + "\n";
  },
  { intOverflow: "wrap", division: "float", truthiness: "c-like",
    null: "null", string: "utf8", async: "none", memory: "gc" });

// ---- Gradle (Groovy DSL subset) ---------------------------------------------
// plugins { id 'x' version 'y' }, dependencies { impl 'g:a:v' },
// repositories { mavenCentral() }, assignments key = value, tasks.
// Arbitrary Groovy (def/if/closures with logic) is T2.
export const gradle = dataPreset("lang/gradle", "Gradle", ["gradle"],
  (src, losses) => {
    const result: Obj = { plugins: [], repositories: [], dependencies: [],
      assignments: {}, tasks: [] };
    const ls = lines(src);
    let i = 0;
    const strArg = (s: string) =>
      /'([^']*)'|"([^"]*)"/.exec(s)?.slice(1).find((x) => x !== undefined);
    const collectBlock = (): string[] => {
      const body: string[] = [];
      let depth = 1;
      while (i < ls.length && depth > 0) {
        const l = ls[i++]!;
        depth += (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length;
        if (depth > 0) body.push(l);
      }
      return body;
    };
    while (i < ls.length) {
      const t = ls[i]!.trim();
      i++;
      if (!t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"))
        continue;
      let m: RegExpExecArray | null;
      // single-line block: plugins { java } / dependencies { impl 'x' }
      if ((m = /^(plugins|repositories|dependencies)\s*\{\s*(.+)\}\s*$/.exec(t))) {
        ls.splice(i, 0, `${m[1]} {`,
          ...m[2]!.split(";").map((x) => x.trim()).filter(Boolean), "}");
        continue;
      }
      if (/^plugins\s*\{$/.test(t)) {
        for (const l of collectBlock()) {
          const lt = l.trim();
          if (!lt) continue;
          const pm = /^id\s*\(?\s*['"]([^'"]+)['"]\)?(?:\s+version\s+['"]([^'"]+)['"])?/.exec(lt) ??
            /^([A-Za-z][\w-]*)$/.exec(lt); // Kotlin DSL: plugins { java }
          if (pm) (result.plugins as DocData[]).push(
            { id: pm[1]!, ...(pm[2] ? { version: pm[2] } : {}) });
          else losses.t2("gradle/plugins", `unparsed plugin line: ${lt}`);
        }
        continue;
      }
      if (/^repositories\s*\{$/.test(t)) {
        for (const l of collectBlock()) {
          const lt = l.trim();
          if (!lt) continue;
          const rm = /^(\w+)\s*\(\s*\)/.exec(lt) ?? /^(\w+)\s*\{/.exec(lt);
          if (rm) (result.repositories as DocData[]).push(rm[1]!);
          else losses.t2("gradle/repositories", `unparsed repository: ${lt}`);
          if (lt.includes("{") && !lt.includes("}")) {
            // consume nested block lines already collected flat; report
            losses.t1("gradle/repository-config",
              `repository ${rm?.[1]} configuration block not modelled`);
          }
        }
        continue;
      }
      if (/^dependencies\s*\{$/.test(t)) {
        for (const l of collectBlock()) {
          const lt = l.trim();
          if (!lt) continue;
          const dm = /^(\w+)\s*\(?\s*['"]([^'"]+)['"]/.exec(lt);
          if (dm) (result.dependencies as DocData[]).push(
            { configuration: dm[1]!, notation: dm[2]! });
          else losses.t2("gradle/dependencies",
            `dependency outside subset (project/files/map notation): ${lt}`);
        }
        continue;
      }
      if ((m = /^tasks\.register\(\s*['"]([^'"]+)['"]/.exec(t)) ||
          (m = /^task\s+(\w+)/.exec(t))) {
        losses.t1("gradle/task",
          `task ${m[1]} body kept verbatim; not evaluated`);
        const body = t.includes("{") && !t.includes("}")
          ? collectBlock().map((l) => l.trim()).filter(Boolean).join("\n")
          : "";
        (result.tasks as DocData[]).push({ name: m[1]!, body });
        continue;
      }
      if ((m = /^([\w.]+)\s*=\s*(.+)$/.exec(t))) {
        const value = parseRegoValue(m[2]!.replace(/'([^']*)'/, '"$1"'));
        (result.assignments as Obj)[m[1]!] =
          value !== undefined ? value : m[2]!.trim();
        if (value === undefined)
          losses.t1("gradle/expression",
            `assignment ${m[1]} kept verbatim`);
        continue;
      }
      if (/^(group|version|description|sourceCompatibility|targetCompatibility)\s+/.test(t)) {
        const [key, ...rest] = t.split(/\s+/);
        (result.assignments as Obj)[key!] = strArg(rest.join(" ")) ?? rest.join(" ");
        continue;
      }
      if (/^\w+\s*\{$/.test(t)) {
        const name = /^(\w+)/.exec(t)![1]!;
        losses.t1("gradle/block",
          `${name} { } block kept verbatim; not modelled`);
        const body = collectBlock().map((l) => l.trim()).filter(Boolean).join("\n");
        (result.tasks as DocData[]).push({ name: `${name} block`, body });
        continue;
      }
      losses.t2("gradle/program",
        `Groovy outside the DSL subset: ${t.slice(0, 60)}`);
    }
    return result;
  },
  (value, losses) => {
    if (!isObj(value) || !Array.isArray(value.dependencies)) {
      shapeT2(losses, "gradle",
        "{plugins, repositories, dependencies, assignments, tasks}", value);
      return "";
    }
    const out: string[] = [];
    if (Array.isArray(value.plugins) && value.plugins.length) {
      out.push("plugins {");
      for (const p of value.plugins as DocData[])
        if (isObj(p))
          out.push(`    id '${String(p.id)}'` +
            (p.version ? ` version '${String(p.version)}'` : ""));
      out.push("}", "");
    }
    if (isObj(value.assignments))
      for (const [k, v] of Object.entries(value.assignments))
        out.push(`${k} = ${typeof v === "string" ? `'${v}'` : JSON.stringify(v)}`);
    if (Array.isArray(value.repositories) && value.repositories.length) {
      out.push("", "repositories {");
      for (const r of value.repositories) out.push(`    ${String(r)}()`);
      out.push("}");
    }
    if ((value.dependencies as DocData[]).length) {
      out.push("", "dependencies {");
      for (const d of value.dependencies as DocData[])
        if (isObj(d))
          out.push(`    ${String(d.configuration)} '${String(d.notation)}'`);
      out.push("}");
    }
    if (Array.isArray(value.tasks))
      for (const task of value.tasks as DocData[])
        if (isObj(task)) {
          out.push("", `tasks.register('${String(task.name)}') {`);
          if (typeof task.body === "string" && task.body)
            out.push(...task.body.split("\n").map((l) => `    ${l}`));
          out.push("}");
        }
    return out.join("\n") + "\n";
  },
  { intOverflow: "wrap", division: "float", truthiness: "c-like",
    null: "null", string: "utf16", async: "none", memory: "gc" });

// ---- Meson -----------------------------------------------------------------
// Function-call subset: project/executable/library/dependency/subdir/
// install_data/... with string/number/bool/array/dict args and keyword
// args; assignments name = call/value. if/foreach are programs: T2.
export const meson = dataPreset("lang/meson", "Meson", [],
  (src, losses) => {
    const calls: DocData[] = [];
    const assignments: Obj = {};
    let i = 0;
    const skip = () => {
      for (;;) {
        while (i < src.length && /\s/.test(src[i]!)) i++;
        if (src[i] === "#") {
          while (i < src.length && src[i] !== "\n") i++;
          continue;
        }
        break;
      }
    };
    const parseValue = (): DocData => {
      skip();
      const startAt = i;
      const value = parsePrimary();
      // binary/method/index continuation: keep verbatim as {$expr} (T1),
      // never a parse refusal for ordinary build expressions
      skip();
      if (/^(\+|-|\*|\/|%|==|!=|<=|>=|<|>|and\b|or\b|\.|\[)/.test(src.slice(i))) {
        let depth = 0;
        while (i < src.length) {
          const ch = src[i]!;
          if ("([{".includes(ch)) depth++;
          else if (")]}".includes(ch)) { if (depth === 0) break; depth--; }
          else if (depth === 0 && (ch === "," || ch === "\n")) break;
          i++;
        }
        losses.t1("meson/expression",
          `expression kept verbatim: ${src.slice(startAt, i).trim().slice(0, 60)}`);
        return { $expr: src.slice(startAt, i).trim() };
      }
      return value;
    };
    const parsePrimary = (): DocData => {
      skip();
      const c = src[i];
      if (c === "'") {
        if (src.startsWith("'''", i)) {
          const end = src.indexOf("'''", i + 3);
          const body = src.slice(i + 3, end < 0 ? src.length : end);
          i = end < 0 ? src.length : end + 3;
          return body;
        }
        let j = i + 1;
        while (j < src.length && src[j] !== "'") { if (src[j] === "\\") j++; j++; }
        const body = src.slice(i + 1, j);
        i = j + 1;
        return body.replace(/\\(.)/g, "$1");
      }
      if (c === "[") {
        i++;
        const arr: DocData[] = [];
        for (;;) {
          skip();
          if (src[i] === "]") { i++; break; }
          arr.push(parseValue());
          skip();
          if (src[i] === ",") i++;
        }
        return arr;
      }
      if (c === "{") {
        i++;
        const obj: Obj = {};
        for (;;) {
          skip();
          if (src[i] === "}") { i++; break; }
          const k = parseValue();
          skip();
          if (src[i] === ":") i++;
          obj[String(k)] = parseValue();
          skip();
          if (src[i] === ",") i++;
        }
        return obj;
      }
      const m = /^[A-Za-z_][\w.]*/.exec(src.slice(i));
      if (m) {
        const name = m[0];
        i += name.length;
        skip();
        if (name === "true") return true;
        if (name === "false") return false;
        if (src[i] === "(") {
          // nested call as value: keep as {$call, args, kwargs}
          const call = parseCall(name);
          losses.t1("meson/nested-call",
            `nested call ${name}() kept as $call object`);
          return call;
        }
        losses.t1("meson/variable", `variable ${name} kept as string`);
        return name;
      }
      const num = /^[+-]?\d[\d_]*/.exec(src.slice(i));
      if (num) { i += num[0].length; return Number(num[0].replace(/_/g, "")); }
      throw new Error(`meson: unexpected ${JSON.stringify(src.slice(i, i + 20))}`);
    };
    const parseCall = (name: string): Obj => {
      i++; // (
      const args: DocData[] = [];
      const kwargs: Obj = {};
      for (;;) {
        skip();
        if (src[i] === ")") { i++; break; }
        if (i >= src.length) { losses.t2("meson/parse", `unterminated ${name}(`); break; }
        const save = i;
        const km = /^([A-Za-z_]\w*)\s*:/.exec(src.slice(i));
        if (km && src[i + km[0].length] !== ":") {
          i += km[0].length;
          kwargs[km[1]!] = parseValue();
        } else {
          i = save;
          args.push(parseValue());
        }
        skip();
        if (src[i] === ",") i++;
      }
      return { $call: name, args, kwargs };
    };
    for (;;) {
      skip();
      if (i >= src.length) break;
      const m = /^([A-Za-z_]\w*)/.exec(src.slice(i));
      if (!m) {
        losses.t2("meson/parse", `unparsed Meson at ${i}: ${src.slice(i, i + 40)}`);
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      const name = m[1]!;
      if (["if", "foreach", "endif", "endforeach", "else", "elif"].includes(name)) {
        losses.t2("meson/control-flow",
          `${name} is build logic, not declarations; refused`);
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      i += name.length;
      skip();
      if (src[i] === "=" && src[i + 1] !== "=") {
        i++;
        const value = parseValue();
        assignments[name] = value;
        continue;
      }
      if (src[i] === "(") {
        const call = parseCall(name);
        calls.push({ name, args: call.args!, kwargs: call.kwargs! });
        continue;
      }
      if (src[i] === "." ) {
        losses.t2("meson/method",
          `method call on ${name} is outside the subset; refused`);
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      losses.t2("meson/parse", `unparsed Meson statement: ${name}`);
      while (i < src.length && src[i] !== "\n") i++;
    }
    return { calls, assignments };
  },
  (value, losses) => {
    if (!isObj(value) || !Array.isArray(value.calls)) {
      shapeT2(losses, "meson", "{calls:[{name,args,kwargs}], assignments}", value);
      return "";
    }
    const scalar = (v: DocData): string => {
      if (v === null) return "''";
      if (typeof v === "boolean" || typeof v === "number") return String(v);
      if (typeof v === "string") return `'${v.replace(/'/g, "\\'")}'`;
      if (Array.isArray(v)) return `[${v.map(scalar).join(", ")}]`;
      if (typeof v.$expr === "string") return v.$expr;
      if (typeof v.$call === "string")
        return callStr(v.$call, Array.isArray(v.args) ? v.args : [],
          isObj(v.kwargs) ? v.kwargs : {});
      return `{${Object.entries(v).map(([k, val]) =>
        `${scalar(k)}: ${scalar(val)}`).join(", ")}}`;
    };
    const callStr = (name: string, args: DocData[], kwargs: Obj) =>
      `${name}(${[...args.map(scalar),
        ...Object.entries(kwargs).map(([k, v]) => `${k}: ${scalar(v)}`)]
        .join(", ")})`;
    const out: string[] = [];
    if (isObj(value.assignments))
      for (const [k, v] of Object.entries(value.assignments))
        out.push(`${k} = ${scalar(v)}`);
    for (const c of value.calls as DocData[]) {
      if (!isObj(c) || typeof c.name !== "string") {
        losses.t2("meson/shape", `call ${JSON.stringify(c)} has no name`);
        continue;
      }
      out.push(callStr(c.name, Array.isArray(c.args) ? c.args : [],
        isObj(c.kwargs) ? c.kwargs : {}));
    }
    return out.join("\n") + "\n";
  },
  { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf8", async: "none", memory: "gc" });

// ---- Ninja -----------------------------------------------------------------
// rule/build/pool/default + variables. Model: {vars, pools, rules:
// [{name, bindings}], builds: [{outputs, rule, inputs, implicit,
// orderOnly, bindings}], defaults:[...]}. $var refs kept verbatim.
export const ninja = dataPreset("lang/ninja", "Ninja", ["ninja"],
  (src, losses) => {
    const vars: Obj = {};
    const pools: DocData[] = [];
    const rules: DocData[] = [];
    const builds: DocData[] = [];
    const defaults: string[] = [];
    const ls = lines(src);
    let i = 0;
    const readBindings = (): Obj => {
      const bindings: Obj = {};
      while (i < ls.length && /^\s+\S/.test(ls[i]!)) {
        const t = ls[i]!.trim();
        i++;
        const m = /^([\w.]+)\s*=\s*(.*)$/.exec(t);
        if (m) bindings[m[1]!] = m[2]!;
        else losses.t2("ninja/parse", `unparsed binding: ${t}`);
      }
      return bindings;
    };
    while (i < ls.length) {
      const raw = ls[i]!;
      const t = raw.trim();
      i++;
      if (!t || t.startsWith("#")) continue;
      let m: RegExpExecArray | null;
      if ((m = /^rule\s+(\S+)$/.exec(t))) {
        rules.push({ name: m[1]!, bindings: readBindings() });
      } else if ((m = /^pool\s+(\S+)$/.exec(t))) {
        pools.push({ name: m[1]!, bindings: readBindings() });
      } else if ((m = /^build\s+(.+)$/.exec(t))) {
        const [outputsPart, restPart] = m[1]!.split(/:\s+/, 2);
        const outputs = (outputsPart ?? "").split(/\s+/).filter(Boolean);
        const tokens = (restPart ?? "").split(/\s+/).filter(Boolean);
        const rule = tokens[0] ?? "";
        const inputs: string[] = [], implicit: string[] = [],
          orderOnly: string[] = [];
        let bucket = inputs;
        for (const tok of tokens.slice(1)) {
          if (tok === "|") bucket = implicit;
          else if (tok === "||") bucket = orderOnly;
          else bucket.push(tok);
        }
        builds.push({ outputs, rule, inputs, implicit, orderOnly,
          bindings: readBindings() });
      } else if ((m = /^default\s+(.+)$/.exec(t))) {
        defaults.push(...m[1]!.split(/\s+/).filter(Boolean));
      } else if ((m = /^([\w.]+)\s*=\s*(.*)$/.exec(t))) {
        vars[m[1]!] = m[2]!;
      } else if (/^(include|subninja)\s+/.test(t)) {
        losses.t1("ninja/include", `${t} not followed; recorded as var`);
        vars[`$${t.split(/\s/)[0]}`] = t.split(/\s+/)[1] ?? "";
      } else {
        losses.t2("ninja/parse", `unparsed Ninja line: ${t}`);
      }
    }
    return { vars, pools, rules, builds, defaults };
  },
  (value, losses) => {
    if (!isObj(value) || !Array.isArray(value.builds)) {
      shapeT2(losses, "ninja", "{vars, pools, rules, builds, defaults}", value);
      return "";
    }
    const out: string[] = [];
    if (isObj(value.vars))
      for (const [k, v] of Object.entries(value.vars))
        out.push(`${k} = ${String(v)}`);
    const writeBindings = (b: DocData) => {
      if (isObj(b))
        for (const [k, v] of Object.entries(b)) out.push(`    ${k} = ${String(v)}`);
    };
    if (Array.isArray(value.pools))
      for (const p of value.pools as DocData[])
        if (isObj(p)) { out.push("", `pool ${String(p.name)}`); writeBindings(p.bindings); }
    if (Array.isArray(value.rules))
      for (const r of value.rules as DocData[])
        if (isObj(r)) { out.push("", `rule ${String(r.name)}`); writeBindings(r.bindings); }
    for (const b of value.builds as DocData[]) {
      if (!isObj(b)) { losses.t2("ninja/shape", "build is not an object"); continue; }
      const list = (x: DocData) => Array.isArray(x) ? x.map(String) : [];
      let line = `build ${list(b.outputs).join(" ")}: ${String(b.rule)}` +
        (list(b.inputs).length ? ` ${list(b.inputs).join(" ")}` : "") +
        (list(b.implicit).length ? ` | ${list(b.implicit).join(" ")}` : "") +
        (list(b.orderOnly).length ? ` || ${list(b.orderOnly).join(" ")}` : "");
      out.push("", line);
      writeBindings(b.bindings);
    }
    if (Array.isArray(value.defaults) && value.defaults.length)
      out.push("", `default ${(value.defaults as DocData[]).map(String).join(" ")}`);
    return out.join("\n").replace(/^\n/, "") + "\n";
  });

// ---- PostCSS ---------------------------------------------------------------
// CSS with nesting (the PostCSS/CSS-nesting subset): rules, nested
// rules (& selector), @media/@supports nesting, @import/@charset
// statements, custom properties as declarations. Plugin-specific
// at-rules (@apply, @tailwind, @mixin...) are T1 statements.
export const postcss = docPreset("lang/postcss", "PostCSS", ["pcss"],
  (src, losses) => {
    const note = once(losses);
    let i = 0;
    const skipWs = () => {
      for (;;) {
        while (i < src.length && /\s/.test(src[i]!)) i++;
        if (src.startsWith("/*", i)) {
          const end = src.indexOf("*/", i);
          i = end < 0 ? src.length : end + 2;
          continue;
        }
        if (src.startsWith("//", i)) {
          while (i < src.length && src[i] !== "\n") i++;
          continue;
        }
        break;
      }
    };
    const parseBlocks = (inBlock: boolean): DocBlock[] => {
      const blocks: DocBlock[] = [];
      for (;;) {
        skipWs();
        if (i >= src.length) {
          if (inBlock) losses.t2("postcss/parse", "unterminated block");
          break;
        }
        if (src[i] === "}") {
          if (inBlock) { i++; break; }
          losses.t2("postcss/parse", "unexpected }");
          i++;
          continue;
        }
        const one = parseOneRuleOrStatement();
        if (one) blocks.push(one);
      }
      return blocks;
    };
    const parseOneRule = (): DocBlock => parseOneRuleOrStatement()!;
    const parseOneRuleOrStatement = (): DocBlock | null => {
      {
        // read prelude to { ; or }
        let prelude = "";
        let depth = 0;
        while (i < src.length) {
          const c = src[i]!;
          if (c === "(" || c === "[") depth++;
          if (c === ")" || c === "]") depth--;
          if (depth === 0 && (c === "{" || c === ";" || c === "}")) break;
          prelude += c;
          i++;
        }
        prelude = prelude.trim().replace(/\s+/g, " ");
        if (src[i] === ";") {
          i++;
          if (!prelude) return null;
          if (prelude.startsWith("@")) {
            const at = /^@([\w-]+)/.exec(prelude)?.[1] ?? "";
            if (!["import", "charset", "namespace"].includes(at))
              note("T1", `postcss/@${at}`,
                `@${at} is plugin syntax; kept as statement`);
            return { kind: "rule", selector: prelude,
              declarations: [], statement: true };
          }
          losses.t2("postcss/parse",
            `declaration outside a rule: ${prelude}`);
          return null;
        }
        if (src[i] === "}") return null; // parent loop handles it
        if (src[i] !== "{") return null;
        i++; // {
        if (prelude.startsWith("@")) {
          const at = /^@([\w-]+)/.exec(prelude)?.[1] ?? "";
          if (!["media", "supports", "layer", "container", "scope",
                "keyframes", "font-face", "page"].includes(at))
            note("T1", `postcss/@${at}`,
              `@${at} is plugin syntax; nested rules kept`);
        }
        // block body: declarations and nested rules mixed
        const declarations: { prop: string; value: string }[] = [];
        const children: DocBlock[] = [];
        for (;;) {
          skipWs();
          if (i >= src.length) { losses.t2("postcss/parse", "unterminated rule"); break; }
          if (src[i] === "}") { i++; break; }
          // lookahead: declaration (prop: value;) vs nested rule (sel {)
          let j = i, d = 0, kind: "decl" | "rule" | null = null;
          while (j < src.length) {
            const c = src[j]!;
            if (c === "(" || c === "[") d++;
            if (c === ")" || c === "]") d--;
            if (d === 0 && c === "{") { kind = "rule"; break; }
            if (d === 0 && (c === ";" || c === "}")) { kind = "decl"; break; }
            j++;
          }
          if (kind === "rule") {
            children.push(parseOneRule());
            continue;
          }
          // declaration
          let text = "";
          d = 0;
          while (i < src.length) {
            const c = src[i]!;
            if (c === "(" || c === "[") d++;
            if (c === ")" || c === "]") d--;
            if (d === 0 && (c === ";" || c === "}")) break;
            text += c;
            i++;
          }
          if (src[i] === ";") i++;
          const colon = text.indexOf(":");
          if (colon > 0)
            declarations.push({ prop: text.slice(0, colon).trim(),
              value: text.slice(colon + 1).trim().replace(/\s+/g, " ") });
          else if (text.trim())
            losses.t2("postcss/parse", `unparsed declaration: ${text.trim()}`);
        }
        return { kind: "rule", selector: prelude, declarations,
          ...(children.length ? { children } : {}) };
      }
    };
    return parseBlocks(false);
  },
  (blocks, losses) => {
    const out: string[] = [];
    const write = (bs: DocBlock[], indent: number) => {
      const pad = "  ".repeat(indent);
      for (const b of bs) {
        switch (b.kind) {
          case "rule":
            if (b.statement) { out.push(`${pad}${b.selector};`); break; }
            out.push(`${pad}${b.selector} {`);
            for (const d of b.declarations)
              out.push(`${pad}  ${d.prop}: ${d.value};`);
            if (b.children) write(b.children, indent + 1);
            out.push(`${pad}}`);
            break;
          case "var":
            losses.t1("postcss/var",
              `$${b.name} bridged as CSS custom property --${b.name}`);
            out.push(`${pad}:root { --${b.name}: ${b.value}; }`);
            break;
          case "comment": out.push(`${pad}/* ${b.text} */`); break;
          case "meta": break;
          case "raw":
            out.push(rawText(b.lang, b.source, "postcss", losses,
              (s) => `/* ${s} */`));
            break;
          default:
            losses.t2(`postcss/${b.kind}`,
              `${b.kind} block has no stylesheet form`);
            out.push(`${pad}/* slop T2 ${b.kind} */`);
        }
      }
    };
    write(blocks, 0);
    return out.join("\n") + "\n";
  });

// ================================================================ schema
function schemaGuard(d: Decl, lang: string, losses: Losses,
  comment: (s: string) => string): string | null {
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
      if (d.body.length)
        losses.t2(`${lang}/fn-body`,
          `function body of ${d.name} is not schema; only the signature emits`);
      return null;
    default:
      return null;
  }
}
const typeName = (t: Type | undefined, table: Record<string, string>,
  arrayOf: (s: string) => string, optionOf: (s: string) => string): string => {
  if (!t) return table.any ?? "any";
  switch (t.kind) {
    case "int": case "float": case "bool": case "string":
    case "void": case "any":
      return table[t.kind] ?? t.kind;
    case "array": return arrayOf(typeName(t.of, table, arrayOf, optionOf));
    case "option": return optionOf(typeName(t.of, table, arrayOf, optionOf));
    case "map":
      return table.map ?? `map<${typeName(t.key, table, arrayOf, optionOf)}, ` +
        `${typeName(t.value, table, arrayOf, optionOf)}>`;
    case "named":
      return t.args?.length
        ? `${t.name}<${t.args.map((a) => typeName(a, table, arrayOf, optionOf)).join(", ")}>`
        : t.name;
    case "fn": return table.any ?? "any";
  }
};

// ---- ASN.1 -----------------------------------------------------------------
// Module subset: Name DEFINITIONS ::= BEGIN ... END, type assignments
// Name ::= SEQUENCE { field Type OPTIONAL, ... } / CHOICE / ENUMERATED /
// INTEGER { a(0), b(1) } / SEQUENCE OF T / builtin / referenced type.
// Value assignments and constraints ((0..255), SIZE) reported T1.
const ASN1_BUILTINS: Record<string, Type> = {
  "INTEGER": T.int, "REAL": T.float, "BOOLEAN": T.bool,
  "UTF8String": T.string, "IA5String": T.string, "PrintableString": T.string,
  "VisibleString": T.string, "TeletexString": T.string, "BMPString": T.string,
  "UniversalString": T.string, "NumericString": T.string,
  "ObjectDescriptor": T.string, "GeneralizedTime": T.string,
  "UTCTime": T.string, "NULL": T.void,
  "OCTET STRING": T.named("OctetString"), "BIT STRING": T.named("BitString"),
  "OBJECT IDENTIFIER": T.named("ObjectIdentifier"),
  "ANY": T.any,
};
function asn1Type(src: string, losses: Losses): Type {
  let t = src.trim().replace(/\s+/g, " ");
  // strip constraints
  const constraint = /\((?:[^()]|\([^()]*\))*\)\s*$/.exec(t);
  if (constraint && !/^(SEQUENCE|SET|CHOICE|ENUMERATED)/.test(t)) {
    losses.t1("asn1/constraint",
      `constraint ${constraint[0]} dropped; base type kept`);
    t = t.slice(0, constraint.index).trim();
  }
  if (/^(SEQUENCE|SET) OF\s+/.test(t))
    return T.array(asn1Type(t.replace(/^(SEQUENCE|SET) OF\s+/, ""), losses));
  if (/^SEQUENCE\s*\{/.test(t) || /^SET\s*\{/.test(t) || /^CHOICE\s*\{/.test(t)) {
    losses.t1("asn1/inline-type",
      "inline SEQUENCE/CHOICE lowered to named type; fields need a named type");
    return T.named("InlineRecord");
  }
  if (ASN1_BUILTINS[t]) return ASN1_BUILTINS[t]!;
  const tag = /^\[[^\]]+\]\s*(?:EXPLICIT|IMPLICIT)?\s*/.exec(t);
  if (tag) {
    losses.t1("asn1/tag", `context tag ${tag[0].trim()} dropped`);
    return asn1Type(t.slice(tag[0].length), losses);
  }
  return T.named(t.split(/\s/)[0]!);
}
function splitTopCommas(s: string): string[] {
  const out: string[] = [];
  let depth = 0, buf = "";
  for (const c of s) {
    if ("{[(<".includes(c)) depth++;
    if ("}])>".includes(c)) depth--;
    if (c === "," && depth === 0) { out.push(buf); buf = ""; }
    else buf += c;
  }
  if (buf.trim()) out.push(buf);
  return out.map((x) => x.trim()).filter(Boolean);
}
export const asn1 = declPreset("lang/asn1", "ASN.1", ["asn"], SCHEMA_SEM,
  (src, losses) => {
    const decls: Decl[] = [];
    let body = src.replace(/--.*$/gm, "");
    const header = /^[\s\S]*?\bBEGIN\b/.exec(body);
    if (header) body = body.slice(header[0].length);
    body = body.replace(/\bEND\s*$/, "");
    // assignments: Name ::= ... (to next assignment at brace depth 0)
    const assignRe = /([A-Za-z][\w-]*)\s*::=/g;
    const starts: { name: string; from: number; rhsFrom: number }[] = [];
    let m: RegExpExecArray | null;
    while ((m = assignRe.exec(body)))
      starts.push({ name: m[1]!, from: m.index, rhsFrom: m.index + m[0].length });
    if (!starts.length && body.trim())
      losses.t2("asn1/parse", "no type assignments (Name ::= ...) found");
    starts.forEach((start, idx) => {
      const rhs = body.slice(start.rhsFrom,
        idx + 1 < starts.length ? starts[idx + 1]!.from : body.length)
        .trim().replace(/\s+/g, " ");
      const name = start.name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      let mm: RegExpExecArray | null;
      if ((mm = /^(SEQUENCE|SET|CHOICE)\s*\{(.*)\}$/s.exec(rhs))) {
        const fields = splitTopCommas(mm[2]!).map((f) => {
          const fm = /^([A-Za-z][\w-]*)\s+(.+)$/.exec(f);
          if (!fm) {
            losses.t2("asn1/field", `unparsed field: ${f}`);
            return { name: f, type: T.any };
          }
          let typeSrc = fm[2]!;
          let optional = false;
          if (/\bOPTIONAL\s*$/.test(typeSrc)) {
            optional = true;
            typeSrc = typeSrc.replace(/\bOPTIONAL\s*$/, "");
          }
          if (/\bDEFAULT\b/.test(typeSrc)) {
            optional = true;
            losses.t1("asn1/default",
              `DEFAULT value for ${fm[1]} dropped; field optional`);
            typeSrc = typeSrc.replace(/\bDEFAULT\b.*$/, "");
          }
          const base = asn1Type(typeSrc, losses);
          return { name: fm[1]!.replace(/-([a-z])/g,
              (_: string, c: string) => c.toUpperCase()),
            type: optional ? T.option(base) : base };
        });
        if (mm[1] === "CHOICE")
          losses.t1("asn1/choice",
            `CHOICE ${name} lowered to struct; exactly-one semantics lost`);
        decls.push({ kind: "struct", name, fields, exported: true });
      } else if ((mm = /^ENUMERATED\s*\{(.*)\}$/s.exec(rhs)) ||
                 (mm = /^INTEGER\s*\{(.*)\}$/s.exec(rhs))) {
        const variants = splitTopCommas(mm[1]!).map((v) =>
          v.replace(/\s*\(\d+\)\s*$/, "").trim()
            .replace(/-([a-z])/g, (_: string, c: string) => c.toUpperCase()));
        decls.push({ kind: "enum", name, variants, exported: true });
      } else if (/^[A-Z]/.test(start.name)) {
        decls.push({ kind: "alias", name, type: asn1Type(rhs, losses) });
      } else {
        losses.t1("asn1/value",
          `value assignment ${start.name} not modelled; dropped`);
      }
    });
    return decls;
  },
  (decls, losses) => {
    const table = { int: "INTEGER", float: "REAL", bool: "BOOLEAN",
      string: "UTF8String", void: "NULL", any: "ANY" };
    const tn = (t: Type | undefined) => typeName(t, table,
      (s) => `SEQUENCE OF ${s}`, (s) => s);
    const out = ["SlopModule DEFINITIONS AUTOMATIC TAGS ::= BEGIN", ""];
    for (const d of decls) {
      const guard = schemaGuard(d, "asn1", losses, (s) => `-- ${s}`);
      if (guard !== null) { out.push(guard); continue; }
      switch (d.kind) {
        case "struct":
          out.push(`${d.name} ::= SEQUENCE {`);
          d.fields.forEach((f, idx) => {
            const optional = f.type?.kind === "option";
            out.push(`    ${f.name} ${tn(optional && f.type?.kind === "option" ? f.type.of : f.type)}` +
              `${optional ? " OPTIONAL" : ""}${idx < d.fields.length - 1 ? "," : ""}`);
          });
          out.push("}", "");
          break;
        case "enum":
          out.push(`${d.name} ::= ENUMERATED { ` +
            d.variants.map((v, idx) => `${v}(${idx})`).join(", ") + " }", "");
          break;
        case "alias":
          out.push(`${d.name} ::= ${tn(d.type)}`, "");
          break;
        case "fn":
          losses.t2("asn1/fn", `fn ${d.name} has no ASN.1 form`);
          out.push(`-- slop T2 fn ${d.name}`);
          break;
        case "const":
          losses.t1("asn1/const", `const ${d.name} emitted as value assignment`);
          out.push(`${d.name} ${tn(d.type)} ::= ${canonical(d.value)}`, "");
          break;
        case "import":
          losses.t1("asn1/import", `import ${d.source} has no module form here`);
          out.push(`-- IMPORTS from ${d.source}`);
          break;
        case "class":
          losses.t1("asn1/class", `class ${d.name} lowered to SEQUENCE`);
          out.push(`${d.name} ::= SEQUENCE {`,
            ...d.fields.map((f) => `    ${f.name} ${tn(f.type)},`),
            "}", "");
          break;
        default: break;
      }
    }
    out.push("END");
    return out.join("\n") + "\n";
  });

// ---- RELAX NG --------------------------------------------------------------
// XML syntax subset: grammar/define/start, element/attribute with
// group/choice/optional/zeroOrMore/oneOrMore/interleave, data/text/
// empty/value, ref. define with element -> struct; attribute -> field;
// data type -> field type. Compact syntax (.rnc) refuses T2 exactly.
export const relaxng = declPreset("lang/relaxng", "RELAX NG", ["rng", "rnc"],
  SCHEMA_SEM,
  (src, losses) => {
    if (!src.trimStart().startsWith("<"))
      throw new Error("relaxng: compact syntax (.rnc) is not modelled; " +
        "convert to XML syntax (.rng) first — refused, not guessed");
    const roots = parseXml(src, "relaxng", losses);
    const decls: Decl[] = [];
    const dataType = (n: XmlNode): Type => {
      const type = n.attrs.type ?? "string";
      const map: Record<string, Type> = {
        string: T.string, token: T.string, normalizedString: T.string,
        integer: T.int, int: T.int, long: T.int, short: T.int,
        decimal: T.float, float: T.float, double: T.float,
        boolean: T.bool, date: T.named("Date"), dateTime: T.named("DateTime"),
        anyURI: T.string, QName: T.string, NCName: T.string,
      };
      if (!map[type])
        losses.t1("relaxng/data-type", `data type ${type} lowered to named type`);
      return map[type] ?? T.named(type);
    };
    // pattern -> fields of a struct being built
    const fieldsOf = (n: XmlNode, optional: boolean): { name: string; type: Type }[] => {
      const tag = localTag(n.tag);
      const kids = xmlKids(n);
      switch (tag) {
        case "element": {
          const name = n.attrs.name ?? kids.find((k) =>
            localTag(k.tag) === "name")?.children.join("") ?? "element";
          const inner = kids.filter((k) => localTag(k.tag) !== "name");
          const type = inner.length === 1 && localTag(inner[0]!.tag) === "data"
            ? dataType(inner[0]!)
            : inner.length === 1 && localTag(inner[0]!.tag) === "text"
              ? T.string
              : T.named(String(name).replace(/^[a-z]/, (c) => c.toUpperCase()));
          return [{ name: String(name),
            type: optional ? T.option(type) : type }];
        }
        case "attribute": {
          const name = n.attrs.name ?? "attr";
          const inner = kids.filter((k) => localTag(k.tag) !== "name");
          const type = inner.length && localTag(inner[0]!.tag) === "data"
            ? dataType(inner[0]!) : T.string;
          return [{ name: String(name),
            type: optional ? T.option(type) : type }];
        }
        case "group": case "interleave":
          return kids.flatMap((k) => fieldsOf(k, optional));
        case "optional":
          return kids.flatMap((k) => fieldsOf(k, true));
        case "zeroormore":
          return kids.flatMap((k) => fieldsOf(k, true))
            .map((f) => ({ name: f.name,
              type: T.array(f.type.kind === "option" ? f.type.of : f.type) }));
        case "oneormore":
          return kids.flatMap((k) => fieldsOf(k, optional))
            .map((f) => ({ name: f.name, type: T.array(f.type) }));
        case "choice": {
          losses.t1("relaxng/choice",
            "choice lowered to all-optional fields; exactly-one lost");
          return kids.flatMap((k) => fieldsOf(k, true));
        }
        case "ref":
          return [{ name: n.attrs.name ?? "ref",
            type: optional ? T.option(T.named(n.attrs.name ?? "Ref"))
              : T.named(n.attrs.name ?? "Ref") }];
        case "text": case "empty": case "value": case "data":
          return [];
        case "mixed":
          losses.t1("relaxng/mixed", "mixed content lowered to fields only");
          return kids.flatMap((k) => fieldsOf(k, optional));
        default:
          losses.t1(`relaxng/${tag}`, `<${n.tag}> pattern not modelled`);
          return kids.flatMap((k) => fieldsOf(k, optional));
      }
    };
    const walk = (n: XmlNode) => {
      const tag = localTag(n.tag);
      if (tag === "define") {
        const name = n.attrs.name ?? "Define";
        const kids = xmlKids(n);
        const element = kids.find((k) => localTag(k.tag) === "element");
        if (element) {
          const inner = xmlKids(element).filter((k) =>
            localTag(k.tag) !== "name");
          const fields = inner.flatMap((k) => fieldsOf(k, false));
          decls.push({ kind: "struct",
            name: name.replace(/^[a-z]/, (c) => c.toUpperCase()),
            fields, exported: true });
          // nested element definitions become their own structs
          for (const k of inner)
            if (localTag(k.tag) === "element" && k.attrs.name &&
                xmlKids(k).some((x) =>
                  ["element", "attribute", "group", "choice", "optional",
                   "zeroormore", "oneormore"].includes(localTag(x.tag))))
              decls.push({ kind: "struct",
                name: k.attrs.name.replace(/^[a-z]/, (c) => c.toUpperCase()),
                fields: xmlKids(k).flatMap((x) => fieldsOf(x, false)),
                exported: true });
        } else if (kids.length === 1 && localTag(kids[0]!.tag) === "choice" &&
                   xmlKids(kids[0]!).every((k) => localTag(k.tag) === "value")) {
          decls.push({ kind: "enum",
            name: name.replace(/^[a-z]/, (c) => c.toUpperCase()),
            variants: xmlKids(kids[0]!).map((k) => xmlText(k).trim()),
            exported: true });
        } else if (kids.length === 1 && localTag(kids[0]!.tag) === "data") {
          decls.push({ kind: "alias",
            name: name.replace(/^[a-z]/, (c) => c.toUpperCase()),
            type: dataType(kids[0]!) });
        } else {
          losses.t1("relaxng/define",
            `define ${name} pattern lowered to struct fields`);
          decls.push({ kind: "struct",
            name: name.replace(/^[a-z]/, (c) => c.toUpperCase()),
            fields: kids.flatMap((k) => fieldsOf(k, false)), exported: true });
        }
        return;
      }
      if (tag === "start") {
        const ref = xmlKids(n).find((k) => localTag(k.tag) === "ref");
        if (ref) {
          decls.push({ kind: "comment", text: `start: ${ref.attrs.name}` });
          return;
        }
        // start directly holds the root element pattern (no define):
        // lift it as a struct named after the element, never empty
        const element = xmlKids(n).find((k) => localTag(k.tag) === "element");
        if (element) {
          const name = element.attrs.name ?? "Root";
          const inner = xmlKids(element).filter((k) =>
            localTag(k.tag) !== "name");
          decls.push({ kind: "struct",
            name: String(name).replace(/^[a-z]/, (c) => c.toUpperCase()),
            fields: inner.flatMap((k) => fieldsOf(k, false)),
            exported: true });
          decls.push({ kind: "comment",
            text: `start: ${String(name).replace(/^[a-z]/, (c) => c.toUpperCase())}` });
        } else if (xmlKids(n).length) {
          losses.t1("relaxng/start",
            "start pattern without element/ref lowered to struct fields");
          decls.push({ kind: "struct", name: "Root",
            fields: xmlKids(n).flatMap((k) => fieldsOf(k, false)),
            exported: true });
        }
        return;
      }
      xmlKids(n).forEach(walk);
    };
    roots.forEach(walk);
    return decls;
  },
  (decls, losses) => {
    const table = { int: "integer", float: "double", bool: "boolean",
      string: "string", void: "string", any: "string" };
    const dataEl = (t: Type | undefined): XmlNode => {
      if (!t) return { tag: "text", attrs: {}, children: [] };
      switch (t.kind) {
        case "int": case "float": case "bool": case "string":
          return { tag: "data", attrs: { type: table[t.kind] }, children: [] };
        case "array":
          return { tag: "zeroOrMore", attrs: {}, children: [dataEl(t.of)] };
        case "option":
          return { tag: "optional", attrs: {}, children: [dataEl(t.of)] };
        case "named":
          return { tag: "ref", attrs: { name: t.name }, children: [] };
        default:
          return { tag: "text", attrs: {}, children: [] };
      }
    };
    const defines: XmlNode[] = [];
    let startName: string | undefined;
    for (const d of decls) {
      const guard = schemaGuard(d, "relaxng", losses, (s) => s);
      if (guard !== null) {
        if (d.kind === "comment" && d.text.startsWith("start: "))
          startName = d.text.slice(7);
        continue;
      }
      switch (d.kind) {
        case "struct": case "class": {
          startName ??= d.name;
          defines.push({ tag: "define", attrs: { name: d.name }, children: [
            { tag: "element",
              attrs: { name: d.name.replace(/^[A-Z]/, (c) => c.toLowerCase()) },
              children: d.fields.map((f) => {
                const optional = f.type?.kind === "option";
                const inner = optional && f.type?.kind === "option"
                  ? f.type.of : f.type;
                const el: XmlNode = { tag: "element",
                  attrs: { name: f.name }, children: [dataEl(inner)] };
                return optional
                  ? { tag: "optional", attrs: {}, children: [el] } : el;
              }) }] });
          break;
        }
        case "enum":
          defines.push({ tag: "define", attrs: { name: d.name }, children: [
            { tag: "choice", attrs: {}, children: d.variants.map((v) =>
              ({ tag: "value", attrs: {}, children: [v] })) }] });
          break;
        case "alias":
          defines.push({ tag: "define", attrs: { name: d.name },
            children: [dataEl(d.type)] });
          break;
        case "fn":
          losses.t2("relaxng/fn", `fn ${d.name} has no RELAX NG form`);
          break;
        case "const": case "import":
          losses.t2(`relaxng/${d.kind}`, `${d.kind} has no RELAX NG form`);
          break;
        default: break;
      }
    }
    const grammar: XmlNode = { tag: "grammar",
      attrs: { xmlns: "http://relaxng.org/ns/structure/1.0",
        datatypeLibrary: "http://www.w3.org/2001/XMLSchema-datatypes" },
      children: [
        ...(startName ? [{ tag: "start", attrs: {}, children: [
          { tag: "ref", attrs: { name: startName }, children: [] }] }] : []),
        ...defines] };
    return `<?xml version="1.0" encoding="UTF-8"?>\n` +
      emitXmlNode(grammar, 0) + "\n";
  });

// ---- XML Schema (XSD) -------------------------------------------------------
// xs:schema with complexType/sequence/choice, element/attribute,
// simpleType/restriction/enumeration. Facets (pattern, minLength...)
// and substitution groups reported T1.
export const xmlSchema = declPreset("lang/xml-schema", "XML Schema", ["xsd"],
  SCHEMA_SEM,
  (src, losses) => {
    const roots = parseXml(src, "xml-schema", losses);
    const decls: Decl[] = [];
    const xsdType = (name: string | undefined): Type => {
      if (!name) return T.string;
      const local = name.split(":").pop()!;
      const map: Record<string, Type> = {
        string: T.string, normalizedString: T.string, token: T.string,
        anyURI: T.string, QName: T.string, NCName: T.string, Name: T.string,
        int: T.int, integer: T.int, long: T.int, short: T.int, byte: T.int,
        nonNegativeInteger: T.int, positiveInteger: T.int,
        unsignedInt: T.int, unsignedLong: T.int,
        decimal: T.float, float: T.float, double: T.float,
        boolean: T.bool, date: T.named("Date"), dateTime: T.named("DateTime"),
        time: T.named("Time"), duration: T.named("Duration"),
        base64Binary: T.named("Base64Binary"), hexBinary: T.named("HexBinary"),
        anyType: T.any,
      };
      return map[local] ?? T.named(local);
    };
    const fieldsOf = (n: XmlNode): { name: string; type: Type }[] => {
      const fields: { name: string; type: Type }[] = [];
      for (const k of xmlKids(n)) {
        const tag = localTag(k.tag);
        if (tag === "element") {
          const name = k.attrs.name ?? k.attrs.ref?.split(":").pop() ?? "element";
          let type = xsdType(k.attrs.type ?? k.attrs.ref);
          const inline = xmlKids(k).find((x) =>
            ["complextype", "simpletype"].includes(localTag(x.tag)));
          if (inline) {
            losses.t1("xml-schema/inline-type",
              `inline type of element ${name} lowered to named type`);
            type = T.named(String(name).replace(/^[a-z]/, (c) => c.toUpperCase()));
          }
          const min = k.attrs.minOccurs, max = k.attrs.maxOccurs;
          if (max === "unbounded" || (max && parseInt(max, 10) > 1))
            type = T.array(type);
          else if (min === "0")
            type = T.option(type);
          fields.push({ name: String(name), type });
        } else if (tag === "attribute") {
          const name = k.attrs.name ?? "attr";
          let type = xsdType(k.attrs.type);
          if (k.attrs.use !== "required") type = T.option(type);
          if (k.attrs.default !== undefined)
            losses.t1("xml-schema/default",
              `attribute ${name} default "${k.attrs.default}" dropped`);
          fields.push({ name: String(name), type });
        } else if (tag === "sequence" || tag === "all" || tag === "group" ||
                   tag === "attributegroup") {
          fields.push(...fieldsOf(k));
        } else if (tag === "choice") {
          losses.t1("xml-schema/choice",
            "xs:choice lowered to all-optional fields; exactly-one lost");
          fields.push(...fieldsOf(k).map((f) => ({
            name: f.name,
            type: f.type.kind === "option" || f.type.kind === "array"
              ? f.type : T.option(f.type) })));
        } else if (tag === "any" || tag === "anyattribute") {
          losses.t1("xml-schema/any", `xs:${tag} wildcard not modelled`);
        } else if (tag === "annotation") {
          // documentation: kept as comment on the schema, not a field
        } else {
          losses.t1(`xml-schema/${tag}`, `xs:${k.tag} not modelled`);
        }
      }
      return fields;
    };
    const schema = roots.find((r) => localTag(r.tag) === "schema") ?? roots[0];
    if (!schema) { losses.t2("xml-schema/parse", "no xs:schema root"); return []; }
    for (const k of xmlKids(schema)) {
      const tag = localTag(k.tag);
      if (tag === "complextype" && k.attrs.name) {
        const content = xmlKids(k).find((x) =>
          ["sequence", "choice", "all", "complexcontent", "simplecontent"]
            .includes(localTag(x.tag)));
        let fields = content ? fieldsOf(content) : [];
        fields = [...fields, ...fieldsOf(k).filter((f) =>
          !fields.some((x) => x.name === f.name))];
        const ext = content ? xmlKids(content).find((x) =>
          localTag(x.tag) === "extension") : undefined;
        if (ext?.attrs.base)
          losses.t1("xml-schema/extension",
            `${k.attrs.name} extends ${ext.attrs.base}; base fields not inlined`);
        decls.push({ kind: "struct", name: k.attrs.name, fields,
          exported: true });
      } else if (tag === "simpletype" && k.attrs.name) {
        const restriction = xmlKids(k).find((x) =>
          localTag(x.tag) === "restriction");
        const enums = restriction ? xmlKids(restriction)
          .filter((x) => localTag(x.tag) === "enumeration") : [];
        if (enums.length) {
          decls.push({ kind: "enum", name: k.attrs.name,
            variants: enums.map((e) => e.attrs.value ?? ""), exported: true });
        } else {
          const facets = restriction ? xmlKids(restriction)
            .map((x) => localTag(x.tag)) : [];
          if (facets.length)
            losses.t1("xml-schema/facets",
              `facets [${facets.join(", ")}] on ${k.attrs.name} dropped`);
          decls.push({ kind: "alias", name: k.attrs.name,
            type: xsdType(restriction?.attrs.base) });
        }
      } else if (tag === "element" && k.attrs.name) {
        const inline = xmlKids(k).find((x) =>
          localTag(x.tag) === "complextype");
        if (inline) {
          const content = xmlKids(inline).find((x) =>
            ["sequence", "choice", "all"].includes(localTag(x.tag)));
          decls.push({ kind: "struct",
            name: k.attrs.name.replace(/^[a-z]/, (c) => c.toUpperCase()),
            fields: content ? fieldsOf(content) : fieldsOf(inline),
            exported: true });
        } else {
          decls.push({ kind: "alias",
            name: k.attrs.name.replace(/^[a-z]/, (c) => c.toUpperCase()),
            type: xsdType(k.attrs.type) });
        }
      } else if (tag === "import" || tag === "include") {
        decls.push({ kind: "import",
          source: k.attrs.schemaLocation ?? k.attrs.namespace ?? "" });
      } else if (tag === "annotation") {
        const doc = xmlKids(k).find((x) => localTag(x.tag) === "documentation");
        if (doc) decls.push({ kind: "comment", text: xmlText(doc).trim() });
      } else {
        losses.t1(`xml-schema/${tag}`, `xs:${k.tag} not modelled`);
      }
    }
    return decls;
  },
  (decls, losses) => {
    const table = { int: "xs:int", float: "xs:double", bool: "xs:boolean",
      string: "xs:string", void: "xs:string", any: "xs:anyType" };
    const tn = (t: Type | undefined) => typeName(t, table,
      (s) => s, (s) => s);
    const children: XmlNode[] = [];
    for (const d of decls) {
      const guard = schemaGuard(d, "xml-schema", losses, (s) => s);
      if (guard !== null) {
        if (d.kind === "comment")
          children.push({ tag: "xs:annotation", attrs: {}, children: [
            { tag: "xs:documentation", attrs: {}, children: [d.text] }] });
        continue;
      }
      switch (d.kind) {
        case "struct": case "class":
          children.push({ tag: "xs:complexType", attrs: { name: d.name },
            children: [{ tag: "xs:sequence", attrs: {},
              children: d.fields.map((f) => {
                const optional = f.type?.kind === "option";
                const array = f.type?.kind === "array";
                const inner = optional && f.type?.kind === "option"
                  ? f.type.of : array && f.type?.kind === "array"
                    ? f.type.of : f.type;
                return { tag: "xs:element",
                  attrs: { name: f.name, type: tn(inner),
                    ...(optional ? { minOccurs: "0" } : {}),
                    ...(array ? { maxOccurs: "unbounded" } : {}) },
                  children: [] };
              }) }] });
          break;
        case "enum":
          children.push({ tag: "xs:simpleType", attrs: { name: d.name },
            children: [{ tag: "xs:restriction", attrs: { base: "xs:string" },
              children: d.variants.map((v) =>
                ({ tag: "xs:enumeration", attrs: { value: v }, children: [] })) }] });
          break;
        case "alias":
          children.push({ tag: "xs:simpleType", attrs: { name: d.name },
            children: [{ tag: "xs:restriction",
              attrs: { base: tn(d.type) }, children: [] }] });
          break;
        case "import":
          children.push({ tag: "xs:include",
            attrs: { schemaLocation: d.source }, children: [] });
          break;
        case "fn": case "const":
          losses.t2(`xml-schema/${d.kind}`, `${d.kind} has no XSD form`);
          break;
        default: break;
      }
    }
    const schema: XmlNode = { tag: "xs:schema",
      attrs: { xmlns: "http://www.w3.org/2001/XMLSchema",
        "xmlns:xs": "http://www.w3.org/2001/XMLSchema",
        elementFormDefault: "qualified" },
      children };
    return `<?xml version="1.0" encoding="UTF-8"?>\n` +
      emitXmlNode(schema, 0) + "\n";
  });

// ================================================================ shells
// Commands lift as call exprs (echo -> print), assignments as lets,
// functions as fn decls. Pipelines, redirection, command substitution
// and job control are native T2: quoting/word-splitting ARE the
// semantics, so they are refused, not faked as function calls.
function shellWords(s: string): string[] {
  const out: string[] = [];
  let cur = "", quote: string | null = null, started = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < s.length)
        cur += s[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; started = true; continue; }
    if (c === "\\" && i + 1 < s.length) { cur += s[++i]; started = true; continue; }
    if (/\s/.test(c)) {
      if (started || cur) { out.push(cur); cur = ""; started = false; }
      continue;
    }
    cur += c;
    started = true;
  }
  if (started || cur) out.push(cur);
  return out;
}
function shellArgExpr(word: string, known: Set<string>,
    lang = "posix-shell", losses?: Losses): Expr {
  const wordVal = (w: string): Expr =>
    /^\$([A-Za-z_]\w*)$/.test(w) ? { kind: "name", name: w.slice(1) }
    : /^-?\d+$/.test(w) ? { kind: "int", value: parseInt(w, 10) }
    : { kind: "string", value: w.replace(/^['"]|['"]$/g, "") };
  // One ${...} expansion -> IR (or null if not an expansion form).
  const expansion = (inner: string): Expr | null => {
    let m: RegExpExecArray | null;
    if ((m = /^#([A-Za-z_]\w*)(\[@\])?$/.exec(inner))) {
      known.add(m[1]!);
      return { kind: "call", callee: { kind: "name", name: "len" },
        args: [{ kind: "name", name: m[1]! }] };
    }
    if ((m = /^([A-Za-z_]\w*)\[([@*]|[^\]]+)\]$/.exec(inner))) {
      known.add(m[1]!);
      if (m[2] === "@" || m[2] === "*")
        return { kind: "name", name: m[1]! };
      return { kind: "index", object: { kind: "name", name: m[1]! },
        index: /^[A-Za-z_]\w*$/.test(m[2]!) && lang === "posix-shell"
          ? { kind: "name", name: m[2]! } : wordVal(m[2]!) };
    }
    if ((m = /^([A-Za-z_]\w*)(:-|-|:\+|\+)(.*)$/.exec(inner))) {
      known.add(m[1]!);
      const self: Expr = { kind: "name", name: m[1]! };
      const w = wordVal(m[3]!);
      if (m[2] === ":-" || m[2] === "-") {
        losses?.t1(`${lang}/param-default`,
          `\${${m[1]}${m[2]}...} lowered to ${m[2] === ":-" ? "||" : "??"}`);
        return { kind: "binary", op: m[2] === ":-" ? "||" : "??",
          left: self, right: w };
      }
      losses?.t1(`${lang}/param-alt`,
        `\${${m[1]}${m[2]}...} lowered to a ternary`);
      return { kind: "ternary",
        cond: { kind: "binary", op: "!=", left: self,
          right: m[2] === ":+" ? { kind: "string", value: "" }
            : { kind: "null" } },
        then: w, else: { kind: "string", value: "" } };
    }
    if ((m = /^([A-Za-z_]\w*)(\/\/)([^/]*)\/(.*)$/.exec(inner)) ||
        (m = /^([A-Za-z_]\w*)(\/)([^/]*)\/(.*)$/.exec(inner))) {
      known.add(m[1]!);
      if (lang === "posix-shell") {
        losses?.t2(`${lang}/param-replace`,
          "POSIX sh has no ${x/a/b} replacement; native-only in this subset");
        return { kind: "name", name: m[1]! };
      }
      losses?.t1(`${lang}/param-replace`,
        `\${${m[1]}${m[2]}a/b} lowered to ${m[2] === "//" ? "replaceAll" : "replace"} (literal pattern)`);
      return { kind: "call",
        callee: { kind: "member", object: { kind: "name", name: m[1]! },
          name: m[2] === "//" ? "replaceAll" : "replace" },
        args: [{ kind: "string", value: m[3]! },
          { kind: "string", value: m[4]! }] };
    }
    if ((m = /^([A-Za-z_]\w*)(\^\^|,,)$/.exec(inner))) {
      known.add(m[1]!);
      if (lang === "posix-shell") {
        losses?.t2(`${lang}/param-case`,
          "POSIX sh has no ${x^^} case change; native-only in this subset");
        return { kind: "name", name: m[1]! };
      }
      losses?.t1(`${lang}/param-case`, "parameter case change lowered to a method call");
      return { kind: "call",
        callee: { kind: "member", object: { kind: "name", name: m[1]! },
          name: m[2] === "^^" ? "upper" : "lower" }, args: [] };
    }
    if ((m = /^([A-Za-z_]\w*):\s*(-?\d+)(?::(-?\d+))?$/.exec(inner))) {
      known.add(m[1]!);
      if (lang === "posix-shell") {
        losses?.t2(`${lang}/param-substring`,
          "POSIX sh has no ${x:off:len} substring; native-only in this subset");
        return { kind: "name", name: m[1]! };
      }
      const off = parseInt(m[2]!, 10);
      losses?.t1(`${lang}/param-substring`,
        "${x:off:len} lowered to slice()");
      return { kind: "call", callee: { kind: "name", name: "slice" },
        args: [{ kind: "name", name: m[1]! }, { kind: "int", value: off },
          m[3] !== undefined
            ? { kind: "int", value: off + parseInt(m[3], 10) }
            : { kind: "null" }] };
    }
    if (/^[A-Za-z_]\w*[#%@]/.test(inner) || /^!/.test(inner) ||
        /^[A-Za-z_]\w*:(\?|=)/.test(inner)) {
      losses?.t2(`${lang}/param-expansion`,
        `\${${inner}} expansion form is native-only in this subset`);
      const name = inner.replace(/^!/, "").match(/^[A-Za-z_]\w*/)?.[0] ?? "x";
      return { kind: "name", name };
    }
    return null;
  };
  const whole = /^\$\{([^}]*)\}$/.exec(word);
  if (whole) {
    const e = expansion(whole[1]!);
    if (e) return e;
  }
  const varMatch = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(word);
  if (varMatch) return { kind: "name", name: varMatch[1]! };
  // tcsh: $#name count, $name[i] 1-based, $?name defined, $name:r modifier
  // ksh: $name[i] 0-based. oil: $[expr] substitution.
  {
    let m: RegExpExecArray | null;
    if (lang === "oil" && (m = /^\$\[(.+)\]$/.exec(word))) {
      try { return oilExprExpr(m[1]!, losses); }
      catch {
        losses?.t2("oil/expr", `$[${m[1]}] outside YSH expr subset`);
        return { kind: "string", value: word };
      }
    }
    if (lang === "tcsh" && (m = /^\$#([A-Za-z_]\w*)$/.exec(word))) {
      known.add(m[1]!);
      losses?.t1("tcsh/list", "$#name lowered to len()");
      return { kind: "call", callee: { kind: "name", name: "len" },
        args: [{ kind: "name", name: m[1]! }] };
    }
    if (lang === "tcsh" && (m = /^\$\?([A-Za-z_]\w*)$/.exec(word))) {
      known.add(m[1]!);
      losses?.t1("tcsh/defined", "$?name lowered to a null check");
      return { kind: "binary", op: "!=",
        left: { kind: "name", name: m[1]! }, right: { kind: "null" } };
    }
    if ((lang === "tcsh" || lang === "ksh") &&
        (m = /^\$([A-Za-z_]\w*)\[([^\]]+)\]$/.exec(word))) {
      known.add(m[1]!);
      if (m[2] === "*" || m[2] === "@")
        return { kind: "name", name: m[1]! };
      if (/^\d+-\d+$/.test(m[2]!) || m[2]!.includes("-")) {
        losses?.t2(`${lang}/list-range`,
          `$${m[1]}[${m[2]}] range subscript is native-only in this subset`);
        return { kind: "name", name: m[1]! };
      }
      if (lang === "tcsh")
        losses?.t1("tcsh/index-base", "tcsh subscripts are 1-based; lowered to 0-based");
      const idx = /^\d+$/.test(m[2]!)
        ? { kind: "int",
            value: parseInt(m[2]!, 10) - (lang === "tcsh" ? 1 : 0) } as Expr
        : shellArgExpr(m[2]!.startsWith("$") ? m[2]! : "$" + m[2]!,
            known, lang, losses);
      return { kind: "index",
        object: { kind: "name", name: m[1]! }, index: idx };
    }
    if (lang === "tcsh" &&
        (m = /^\$([A-Za-z_]\w*):([a-z])(?![A-Za-z])/.exec(word))) {
      known.add(m[1]!);
      losses?.t2("tcsh/var-modifier",
        `$${m[1]}:${m[2]} history-style modifier is native-only in this subset`);
      return { kind: "name", name: m[1]! };
    }
  }
  const argMatch = /^\$\{?([1-9])\}?$/.exec(word) ??
    /^"\$\{?([1-9])\}?"$/.exec(word);
  if (argMatch) return { kind: "name", name: `arg${argMatch[1]}` };
  if (/^-?\d+$/.test(word)) return { kind: "int", value: parseInt(word, 10) };
  if (word.includes("$")) {
    if (lang === "tcsh" && /\$[A-Za-z_]\w*:[rehtqx](?![A-Za-z])/.test(word))
      losses?.t2("tcsh/var-modifier",
        "history-style $name:r/:e/:h/:t modifier is native-only in this subset");
    const parts: (string | Expr)[] = [];
    const re = /\$\[([^\]]*)\]|\$\{([^}]*)\}|\$([A-Za-z_]\w*)|\$([1-9])/g;
    let last = 0, m: RegExpExecArray | null;
    while ((m = re.exec(word))) {
      if (m.index > last) parts.push(word.slice(last, m.index));
      if (m[1] !== undefined) {
        if (lang !== "oil") {
          parts.push({ kind: "string", value: m[0] });
        } else {
          try { parts.push(oilExprExpr(m[1], losses)); }
          catch {
            losses?.t2("oil/expr", `$[${m[1]}] outside YSH expr subset`);
            parts.push({ kind: "string", value: m[0] });
          }
        }
      } else if (m[2] !== undefined) {
        const e = expansion(m[2]) ??
          (/^[A-Za-z_]\w*$/.test(m[2])
            ? { kind: "name", name: m[2] } as Expr
            : { kind: "string", value: m[0] } as Expr);
        parts.push(e);
        if (e.kind === "name") known.add(e.name);
      } else if (m[3]) {
        parts.push({ kind: "name", name: m[3] });
        known.add(m[3]);
      } else parts.push({ kind: "name", name: `arg${m[4]}` });
      last = m.index + m[0].length;
    }
    if (last < word.length) parts.push(word.slice(last));
    if (parts.length === 1 && typeof parts[0] !== "string") return parts[0]!;
    return { kind: "interp", parts };
  }
  return { kind: "string", value: word };
}

/** Arithmetic/comparison expression text -> IR (oil expr mode, $((..)),
 * ((..)), batch set /a, Tcl expr). Bare names are variables here, unlike
 * shell command words. Throws on anything outside the subset. */
function shellArithExpr(text: string): Expr {
  const toks = text.match(/'[^']*'|"[^"]*"|\$\{?[A-Za-z_]\w*\}?|[A-Za-z_]\w*|\d+(?:\.\d+)?|\*\*|<<|>>|==|!=|<=|>=|&&|\|\||[-+*\/%<>!()&|^~?:]/g) ?? [];
  if (toks.join(" ").replace(/\s/g, "") !== text.replace(/\s/g, ""))
    throw new Error(`outside arithmetic subset: ${text}`);
  let i = 0;
  const peek = () => toks[i];
  const primary = (): Expr => {
    const t = toks[i++];
    if (t === undefined) throw new Error("unexpected end");
    if (t === "(") { const e = or(); if (toks[i++] !== ")") throw new Error(")"); return e; }
    if (t === "-" || t === "!" || t === "~")
      return { kind: "unary", op: t, expr: primary() };
    if (/^\d/.test(t)) return t.includes(".")
      ? { kind: "float", value: parseFloat(t) } : { kind: "int", value: parseInt(t, 10) };
    if (t.startsWith("'") || t.startsWith('"'))
      return { kind: "string", value: t.slice(1, -1) };
    const name = t.replace(/^\$\{?|\}$/g, "");
    if (/^[A-Za-z_]\w*$/.test(name)) return { kind: "name", name };
    throw new Error(`bad token ${t}`);
  };
  const level = (next: () => Expr, ops: string[]): Expr => {
    let l = next();
    while (peek() !== undefined && ops.includes(peek()!)) {
      const op = toks[i++]!;
      l = { kind: "binary", op, left: l, right: next() };
    }
    return l;
  };
  const pow = () => level(primary, ["**"]);
  const mul = () => level(pow, ["*", "/", "%"]);
  const add = () => level(mul, ["+", "-"]);
  const shift = () => level(add, ["<<", ">>"]);
  const cmp = () => level(shift, ["==", "!=", "<", "<=", ">", ">="]);
  const bitAnd = () => level(cmp, ["&"]);
  const bitXor = () => level(bitAnd, ["^"]);
  const bitOr = () => level(bitXor, ["|"]);
  const and = () => level(bitOr, ["&&"]);
  const or = () => level(and, ["||"]);
  const ternary = (): Expr => {
    const cond = or();
    if (peek() === "?") {
      i++;
      const then = ternary();
      if (toks[i++] !== ":") throw new Error("expected : in ternary");
      return { kind: "ternary", cond, then, else: ternary() };
    }
    return cond;
  };
  const e = ternary();
  if (i !== toks.length) throw new Error(`trailing tokens in ${text}`);
  return e;
}

/** YSH (oil) expression mode: var x = ['a'] / {a: 1} / len(xs) / d.a /
 * xs[0] / "hi " ++ name / x > 0 ? 1 : 0. Bare names are variables,
 * quoted strings are strings. Throws outside the subset. */
function oilExprExpr(text: string, losses?: Losses): Expr {
  type Tok = { t: string; v?: string };
  const toks: Tok[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/\s/.test(c)) { i++; continue; }
    const rest = text.slice(i);
    let m: RegExpExecArray | null;
    if ((m = /^'([^']*)'/.exec(rest))) {
      toks.push({ t: "str", v: m[1]! }); i += m[0].length;
    } else if ((m = /^"((?:\\.|[^"\\])*)"/.exec(rest))) {
      toks.push({ t: "dq", v: m[1]! }); i += m[0].length;
    } else if ((m = /^\d+(?:\.\d+)?/.exec(rest))) {
      toks.push({ t: "num", v: m[0] }); i += m[0].length;
    } else if ((m = /^\$\[([^\]]*)\]/.exec(rest))) {
      toks.push({ t: "sub", v: m[1]! }); i += m[0].length;
    } else if ((m = /^\$([A-Za-z_]\w*)/.exec(rest))) {
      toks.push({ t: "name", v: m[1]! }); i += m[0].length;
    } else if ((m = /^[A-Za-z_]\w*/.exec(rest))) {
      toks.push({ t: ["and", "or", "not", "true", "false", "null"]
        .includes(m[0]) ? m[0] : "name", v: m[0] });
      i += m[0].length;
    } else if ((m = /^(\+\+|==|!=|<=|>=|&&|\|\||[-+*\/%<>!?:,()[\]{}:.])/
        .exec(rest))) {
      toks.push({ t: m[1]! }); i += m[0].length;
    } else throw new Error(`oil expr token at ${rest.slice(0, 20)}`);
  }
  let p = 0;
  const peek = () => toks[p]?.t;
  const expectTok = (t: string) => {
    if (toks[p++]?.t !== t) throw new Error(`oil expr expected ${t}`);
  };
  const interpOf = (raw: string): Expr => {
    const parts: (string | Expr)[] = [];
    const re = /\$\[([^\]]*)\]|\$\{?([A-Za-z_]\w*)\}?/g;
    let last = 0, vm: RegExpExecArray | null;
    const unesc = (x: string) => x.replace(/\\(.)/g, "$1");
    while ((vm = re.exec(raw))) {
      if (vm.index > last) parts.push(unesc(raw.slice(last, vm.index)));
      parts.push(vm[1] !== undefined
        ? oilExprExpr(vm[1], losses)
        : { kind: "name", name: vm[2]! });
      last = vm.index + vm[0].length;
    }
    if (last < raw.length) parts.push(unesc(raw.slice(last)));
    if (parts.length === 1 && typeof parts[0] !== "string") return parts[0]!;
    return parts.every((x) => typeof x === "string")
      ? { kind: "string", value: parts.join("") }
      : { kind: "interp", parts };
  };
  const primary = (): Expr => {
    const tok = toks[p++];
    if (!tok) throw new Error("oil expr: unexpected end");
    if (tok.t === "num")
      return tok.v!.includes(".")
        ? { kind: "float", value: parseFloat(tok.v!) }
        : { kind: "int", value: parseInt(tok.v!, 10) };
    if (tok.t === "str") return { kind: "string", value: tok.v! };
    if (tok.t === "dq") return interpOf(tok.v!);
    if (tok.t === "sub") return oilExprExpr(tok.v!, losses);
    if (tok.t === "true" || tok.t === "false")
      return { kind: "bool", value: tok.t === "true" };
    if (tok.t === "null") return { kind: "null" };
    if (tok.t === "name") return { kind: "name", name: tok.v! };
    if (tok.t === "(") {
      const e = ternary();
      expectTok(")");
      return e;
    }
    if (tok.t === "[") {
      const items: Expr[] = [];
      if (peek() !== "]") {
        items.push(ternary());
        while (peek() === ",") { p++; if (peek() !== "]") items.push(ternary()); }
      }
      expectTok("]");
      return { kind: "array", items };
    }
    if (tok.t === "{") {
      const entries: { key: Expr; value: Expr }[] = [];
      if (peek() !== "}") {
        for (;;) {
          const kt = toks[p++];
          if (!kt || !["name", "str"].includes(kt.t))
            throw new Error("oil dict key");
          expectTok(":");
          entries.push({ key: { kind: "string", value: kt.v! },
            value: ternary() });
          if (peek() === ",") { p++; if (peek() === "}") break; continue; }
          break;
        }
      }
      expectTok("}");
      return { kind: "map", entries };
    }
    if (tok.t === "-" || tok.t === "!" || tok.t === "not")
      return { kind: "unary", op: tok.t === "not" ? "!" : tok.t,
        expr: primary() };
    throw new Error(`oil expr: ${tok.t}`);
  };
  const postfix = (): Expr => {
    let e = primary();
    for (;;) {
      if (peek() === ".") {
        p++;
        const name = toks[p++];
        if (!name || name.t !== "name") throw new Error("oil member");
        e = { kind: "member", object: e, name: name.v! };
      } else if (peek() === "[") {
        p++;
        const idx = ternary();
        expectTok("]");
        e = { kind: "index", object: e, index: idx };
      } else if (peek() === "(") {
        p++;
        const args: Expr[] = [];
        if (peek() !== ")") {
          args.push(ternary());
          while (peek() === ",") { p++; args.push(ternary()); }
        }
        expectTok(")");
        e = { kind: "call", callee: e, args };
      } else return e;
    }
  };
  const level = (next: () => Expr, ops: Record<string, string>): Expr => {
    let l = next();
    while (peek() !== undefined && peek()! in ops) {
      const op = ops[toks[p++]!.t]!;
      const r = next();
      if (op === "++") {
        losses?.t1("oil/concat", "++ string concat lowered to +");
        l = { kind: "binary", op: "+", left: l, right: r };
      } else l = { kind: "binary", op, left: l, right: r };
    }
    return l;
  };
  const mul = () => level(postfix, { "*": "*", "/": "/", "%": "%" });
  const add = () => level(mul, { "+": "+", "-": "-" });
  const concat = () => level(add, { "++": "++" });
  const cmp = () => level(concat,
    { "<": "<", ">": ">", "<=": "<=", ">=": ">=" });
  const eq = () => level(cmp, { "==": "==", "!=": "!=" });
  const and = () => level(eq, { "&&": "&&", and: "&&" });
  const or = () => level(and, { "||": "||", or: "||" });
  const ternary = (): Expr => {
    const cond = or();
    if (peek() === "?") {
      p++;
      const then = ternary();
      expectTok(":");
      return { kind: "ternary", cond, then, else: ternary() };
    }
    return cond;
  };
  const e = ternary();
  if (p !== toks.length) throw new Error("oil expr trailing tokens");
  return e;
}
/** Assignment RHS: $((..)) arithmetic, oil expression mode, else one
 * shell word (bare word = string, $name = variable). */
function shellValueExpr(raw: string, lang: string, known: Set<string>,
    losses?: Losses): Expr {
  const t = raw.trim();
  const arith = /^\$\(\((.*)\)\)$/.exec(t);
  if (arith) {
    if (lang === "posix-shell" && arith[1]!.includes("**"))
      losses?.t2(`${lang}/pow`, "** has no POSIX sh arithmetic form");
    return shellArithExpr(arith[1]!);
  }
  if (lang === "oil") {
    // YSH var/setvar/const take expressions: bare name = variable,
    // 'str'/"str" strings, lists/dicts/calls/member/index are real.
    try { return oilExprExpr(t, losses); }
    catch { /* fall through to word form */ }
  }
  return shellArgExpr(shellWords(t)[0] ?? t, known, lang, losses);
}
/** Split a line on top-level `;` (outside quotes/parens) so one-line
 * `for f in a b; do echo $f; done` parses like the multi-line form. */
function shellSegments(line: string): string[] {
  const out: string[] = [];
  let cur = "", quote: string | null = null, depth = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) { cur += c; if (c === quote && line[i - 1] !== "\\") quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === "(") depth++;
    if (c === ")") depth = Math.max(0, depth - 1);
    if (c === ";" && depth === 0) { if (cur.trim()) out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.length ? out : [line];
}
function shellCommandStmt(t: string, lang: string, known: Set<string>,
  losses: Losses): Stmt | null {
  if (!t) return null;
  if (/[|<>]/.test(t.replace(/"[^"]*"|'[^']*'/g, "")) ||
      t.includes("$(") || t.includes("`") || /(^|\s)&(\s|$)/.test(t) ||
      t.includes("&&") || t.includes("||") || t.includes(";")) {
    losses.t2(`${lang}/${t.includes("&&") || t.includes("||") ? "and-or" : "pipeline"}`,
      `pipeline/redirection/substitution/and-or chain is native-only in this subset: ${t.slice(0, 60)}`);
    return { kind: "native", source: t, lang };
  }
  const words = shellWords(t);
  if (!words.length) return null;
  const [cmd, ...args] = words;
  if (cmd === "printf")
    losses.t1(`${lang}/printf`,
      "printf format string kept as first print argument; conversions not interpreted");
  const name = cmd === "echo" || cmd === "printf" ? "print"
    : cmd!.replace(/-/g, "_");
  return { kind: "expr", expr: { kind: "call",
    callee: { kind: "name", name },
    args: args.map((a) => shellArgExpr(a, known, lang, losses)) } };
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
function exprToShell(e: Expr, lang: string, losses: Losses, value = false,
    argPos = false): string {
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string":
      // Oil var/setvar take expressions: bare words are not strings
      if (lang === "oil") return JSON.stringify(e.value);
      return /^[A-Za-z0-9_./:=@%+-]+$/.test(e.value) ? e.value
        : JSON.stringify(e.value);
    case "name": return lang === "oil" && value ? e.name : `$${e.name}`;
    case "null": return '""';
    case "interp":
      return `"${e.parts.map((p) => typeof p === "string" ? p
        : p.kind === "name" ? `\${${p.name}}`
        : lang === "oil" ? `$[${exprToShell(p, lang, losses, true)}]`
        : p.kind === "call" ? `$(${exprToShell(p, lang, losses)})`
        : exprToShell(p, lang, losses, true)).join("")}"`;
    case "binary": {
      const word = (x: Expr): string | null =>
        x.kind === "string" && /^[A-Za-z0-9_./:=@%+-]*$/.test(x.value)
          ? x.value : x.kind === "name" ? `$${x.name}`
          : x.kind === "int" ? String(x.value) : null;
      if ((e.op === "||" || e.op === "??") && e.left.kind === "name") {
        const w = word(e.right);
        if (w !== null)
          return `\${${e.left.name}${e.op === "||" ? ":-" : "-"}${w}}`;
      }
      const stringy = (x: Expr): boolean => x.kind === "string" ||
        x.kind === "interp" ||
        (x.kind === "binary" && x.op === "+" && (stringy(x.left) || stringy(x.right)));
      if (e.op === "+" && (stringy(e.left) || stringy(e.right))) {
        const part = (x: Expr): string => x.kind === "string" ? x.value
          : x.kind === "name" ? `\${${x.name}}`
          : x.kind === "interp" ? x.parts.map((q) =>
              typeof q === "string" ? q : part(q)).join("")
          : x.kind === "binary" && x.op === "+"
            ? part(x.left) + part(x.right)
          : x.kind === "call" ? `$(${exprToShell(x, lang, losses)})`
          : `$(${exprToShell(x, lang, losses, true)})`;
        return `"${part(e.left)}${part(e.right)}"`;
      }
      if (lang === "oil") {
        const bare = (x: Expr) => x.kind === "binary"
          ? `(${exprToShell(x, lang, losses, true)})`
          : exprToShell(x, lang, losses, true);
        const op = e.op === "&&" ? "and" : e.op === "||" ? "or" : e.op;
        const text = `${bare(e.left)} ${op} ${bare(e.right)}`;
        return value ? text : `$[${text}]`;
      }
      if (["+", "-", "*", "/", "%", "**", "<<", ">>", "&", "|", "^"].includes(e.op)) {
        if (lang === "posix-shell" && e.op === "**") {
          losses.t2(`${lang}/pow`, "** has no POSIX sh arithmetic form");
          return '""';
        }
        return `$(( ${exprToShell(e.left, lang, losses, true).replace(/^\$([A-Za-z_])/, "$1")} ` +
          `${e.op} ${exprToShell(e.right, lang, losses, true).replace(/^\$([A-Za-z_])/, "$1")} ))`;
      }
      // test(1) operators: < > would be redirection inside [ ]
      const testOp = { "==": "=", "!=": "!=", "<": "-lt", "<=": "-le",
        ">": "-gt", ">=": "-ge" }[e.op];
      if (testOp)
        return `[ ${exprToShell(e.left, lang, losses)} ${testOp} ` +
          `${exprToShell(e.right, lang, losses)} ]`;
      losses.t2(`${lang}/expr`, `operator ${e.op} has no shell test form`);
      return "false";
    }
    case "ternary": {
      if (lang === "oil") {
        const text = `${exprToShell(e.cond, lang, losses, true)} ? ` +
          `${exprToShell(e.then, lang, losses, true)} : ` +
          `${exprToShell(e.else, lang, losses, true)}`;
        return value ? text : `$[${text}]`;
      }
      if (e.cond.kind === "binary" && e.cond.op === "!=" &&
          e.cond.left.kind === "name" && e.else.kind === "string" &&
          e.else.value === "" && e.then.kind === "string")
        return `\${${e.cond.left.name}` +
          `${e.cond.right.kind === "null" ? "+" : ":+"}${e.then.value}}`;
      if (lang !== "posix-shell" &&
          e.then.kind !== "string" && e.else.kind !== "string")
        return `$(( ${exprToShell(e.cond, lang, losses, true).replace(/^\$([A-Za-z_])/, "$1")} ? ` +
          `${exprToShell(e.then, lang, losses, true).replace(/^\$([A-Za-z_])/, "$1")} : ` +
          `${exprToShell(e.else, lang, losses, true).replace(/^\$([A-Za-z_])/, "$1")} ))`;
      losses.t2(`${lang}/expr`, "ternary has no shell value form in this subset");
      return '""';
    }
    case "unary":
      if (lang === "oil") {
        const text = `${e.op === "!" ? "not " : e.op}` +
          `${exprToShell(e.expr, lang, losses, true)}`;
        return value ? text : `$[${text}]`;
      }
      if (e.op === "!" && e.expr.kind === "binary")
        return `! ${exprToShell(e.expr, lang, losses)}`;
      return `${e.op}${exprToShell(e.expr, lang, losses)}`;
    case "call": {
      if (lang === "oil" && e.callee.kind === "name" &&
          e.callee.name === "len" && e.args[0]) {
        const text = `len(${exprToShell(e.args[0], lang, losses, true)})`;
        return value ? text : `$[${text}]`;
      }
      if (lang === "oil" && e.callee.kind === "member") {
        const text = `${exprToShell(e.callee.object, lang, losses, true)}` +
          `.${e.callee.name}(${e.args.map((a) =>
            exprToShell(a, lang, losses, true)).join(", ")})`;
        return value ? text : `$[${text}]`;
      }
      if (e.callee.kind === "member") {
        const obj = e.callee.object, method = e.callee.name;
        if (obj.kind === "name" &&
            ["upper", "lower", "replace", "replaceAll"].includes(method)) {
          if (lang === "posix-shell") {
            losses.t2(`${lang}/param-expansion`,
              `${method} has no POSIX sh parameter-expansion form`);
            return `"$${obj.name}"`;
          }
          if (method === "upper") return `\${${obj.name}^^}`;
          if (method === "lower") return `\${${obj.name},,}`;
          const a = e.args[0], b = e.args[1];
          if (a?.kind === "string" && b?.kind === "string")
            return `\${${obj.name}${method === "replaceAll" ? "//" : "/"}${a.value}/${b.value}}`;
        }
        if (["startsWith", "endsWith", "contains"].includes(method) &&
            e.args[0]?.kind === "string") {
          const pat = e.args[0].value;
          const glob = method === "startsWith" ? `${pat}*`
            : method === "endsWith" ? `*${pat}` : `*${pat}*`;
          losses.t1(`${lang}/glob-test`,
            `${method}() emitted as a glob test`);
          return `[ ${exprToShell(obj, lang, losses)} = ${glob} ]`;
        }
        losses.t2(`${lang}/expr`,
          `method ${method} has no shell form in this subset`);
        return '""';
      }
      if (e.callee.kind === "name" && e.callee.name === "len" &&
          e.args[0]?.kind === "name") {
        if (lang === "tcsh") return `$#${e.args[0].name}`;
        if (lang === "posix-shell") return `\${#${e.args[0].name}}`;
        losses.t1(`${lang}/len-form`,
          "len emitted as ${#name[@]} (array length form)");
        return `\${#${e.args[0].name}[@]}`;
      }
      if (e.callee.kind === "name" && e.callee.name === "slice" &&
          e.args[0]?.kind === "name" && e.args[1]?.kind === "int") {
        if (lang === "posix-shell") {
          losses.t2(`${lang}/param-substring`,
            "slice has no POSIX sh substring form");
          return `"$${e.args[0].name}"`;
        }
        const to = e.args[2];
        return to?.kind === "int"
          ? `\${${e.args[0].name}:${e.args[1].value}:${to.value - e.args[1].value}}`
          : `\${${e.args[0].name}:${e.args[1].value}}`;
      }
      const callee = e.callee.kind === "name" ? e.callee.name : "cmd";
      if (lang === "oil" && value && callee !== "print")
        return `${callee}(${e.args.map((a) =>
          exprToShell(a, lang, losses, true)).join(", ")})`;
      if (lang === "oil" && argPos && callee !== "print")
        return `$[${callee}(${e.args.map((a) =>
          exprToShell(a, lang, losses, true)).join(", ")})]`;
      const cmd = `${callee === "print" ? "echo" : callee}` +
        (e.args.length ? " " + e.args.map((a) =>
          exprToShell(a, lang, losses, lang !== "oil", true)).join(" ") : "");
      // value position: capture stdout (fn return = echo, see return stmt)
      return value && callee !== "print" ? `$(${cmd})` : cmd;
    }
    case "array":
      if (lang === "oil")
        return `[${e.items.map((x) =>
          exprToShell(x, lang, losses, true)).join(", ")}]`;
      return e.items.map((x) => exprToShell(x, lang, losses)).join(" ");
    case "index": {
      if (lang === "oil") {
        const text = `${exprToShell(e.object, lang, losses, true)}` +
          `[${exprToShell(e.index, lang, losses, true)}]`;
        return value ? text : `$[${text}]`;
      }
      if (e.object.kind === "name") {
        if (lang === "tcsh") {
          losses.t1("tcsh/index-base",
            "0-based index emitted as tcsh 1-based subscript");
          return e.index.kind === "int"
            ? `$${e.object.name}[${e.index.value + 1}]`
            : `$${e.object.name}[${exprToShell(e.index, lang, losses)}]`;
        }
        const idx = e.index.kind === "string" ? e.index.value
          : e.index.kind === "int" ? String(e.index.value)
          : e.index.kind === "name" ? e.index.name : null;
        if (idx !== null) return `\${${e.object.name}[${idx}]}`;
      }
      losses.t2(`${lang}/expr`, "index access has no shell form here");
      return '""';
    }
    case "member":
      if (lang === "oil") {
        const text = ["length", "count", "size"].includes(e.name)
          ? `len(${exprToShell(e.object, lang, losses, true)})`
          : `${exprToShell(e.object, lang, losses, true)}.${e.name}`;
        return value ? text : `$[${text}]`;
      }
      if (["length", "count"].includes(e.name) && e.object.kind === "name")
        return lang === "tcsh" ? `$#${e.object.name}`
          : lang === "posix-shell"
          ? `\${#${e.object.name}}` : `\${#${e.object.name}[@]}`;
      losses.t2(`${lang}/expr`,
        "member access has no shell form; refused, not dropped to the object");
      return '""';
    case "map":
      if (lang === "oil")
        return `{${e.entries.map((en) =>
          `${en.key.kind === "string" ? en.key.value : exprToShell(en.key, lang, losses, true)}: ${exprToShell(en.value, lang, losses, true)}`).join(", ")}}`;
      losses.t2(`${lang}/expr`, "map expression has no shell form here");
      return '""';
    case "lambda": case "await": case "new":
      losses.t2(`${lang}/expr`, `${e.kind} expression has no shell form`);
      return '""';
    case "native":
      if (e.lang === lang) return e.source;
      losses.t2(`native/${e.lang}`, `native ${e.lang} expr cannot emit as ${lang}`);
      return '""';
  }
}

// POSIX-family lift (posix-shell/ksh/oil share the core; oil adds
// proc/var/const/setvar, ksh adds typeset/integer locals).
function liftPosixFamily(src: string, lang: string, losses: Losses): Decl[] {
  // cat heredoc/herestring lower to echo (T1); other targets T2.
  {
    const inLines = lines(src);
    const outLines: string[] = [];
    for (let li = 0; li < inLines.length; li++) {
      const line = inLines[li]!;
      const hm = /^(\s*)cat\s+<<(-)?(['"]?)([A-Za-z_]\w*)\3\s*$/.exec(line);
      const hs = /^(\s*)cat\s+<<<\s+(.+)$/.exec(line);
      if (hm) {
        const body: string[] = [];
        li++;
        while (li < inLines.length && inLines[li]!.trim() !== hm[4]) {
          body.push(inLines[li]!);
          li++;
        }
        losses.t1(`${lang}/heredoc`, "cat heredoc lowered to echo of its body");
        const text = body.join("\n") + (body.length ? "\n" : "");
        // base64 marker line: body newlines/$vars survive line parsing
        outLines.push(hm[1] + `__heredoc_echo ${hm[3] ? "literal" : "expand"} ` +
          Buffer.from(text, "utf8").toString("base64"));
        continue;
      }
      if (hs) {
        losses.t1(`${lang}/heredoc`, "cat herestring lowered to echo");
        outLines.push(`${hs[1]}echo ${hs[2]}`);
        continue;
      }
      if (/(^|\s)<<-?['"]?[A-Za-z_]/.test(line) && !line.includes("<<<"))
        losses.t2(`${lang}/heredoc`,
          "heredoc feeding a non-cat command is native-only in this subset");
      outLines.push(line);
    }
    src = outLines.join("\n");
  }
  // case fallthrough terminators would be eaten by ; splitting
  src = src.replace(/;;&|;&/g, "; __case_fallthrough__");
  const ls = lines(src).flatMap(shellSegments);
  const decls: Decl[] = [];
  const top: Stmt[] = [];
  const known = new Set<string>();
  let i = 0;
  const parseBlock = (stop: RegExp[], knownIn: Set<string>, limit = Infinity): Stmt[] => {
    const out: Stmt[] = [];
    const knownLocal = new Set(knownIn);
    while (i < ls.length) {
      if (out.length >= limit) return out;
      let t = ls[i]!.trim();
      if (stop.some((re) => re.test(t))) return out;
      i++;
      // one-line bodies: `do echo $f` / `then echo yes` segment tails
      t = t.replace(/^(?:do|then)\s+/, "");
      if (!t || t.startsWith("#")) {
        if (t.startsWith("#!")) continue;
        if (t.startsWith("#"))
          out.push({ kind: "comment", text: t.replace(/^#\s?/, "") });
        continue;
      }
      let m: RegExpExecArray | null;
      // oil: func name(args) { return expr } / try { ... }
      if (lang === "oil" &&
          (m = /^func\s+([\w-]+)\s*\(([^)]*)\)\s*\{\s*$/.exec(t))) {
        const params: Param[] = m[2]!.split(",").map((x) => x.trim())
          .filter(Boolean).map((x) => ({ name: x.split(/[\s:=]/)[0]! }));
        const body = parseBlock([/^\}$/], new Set(params.map((x) => x.name)));
        i++; // }
        decls.push({ kind: "fn", name: m[1]!.replace(/-/g, "_"), params,
          body, exported: true });
        continue;
      }
      if (lang === "oil" && /^try\s*\{\s*$/.test(t)) {
        const body = parseBlock([/^\}$/], knownLocal);
        i++; // }
        losses.t1("oil/try",
          "YSH try lowered to try/catch; _error status not modelled");
        out.push({ kind: "try", body, catchBody: [] });
        continue;
      }
      // oil: proc name (args) { ... } / proc name { ... }
      if (lang === "oil" &&
          (m = /^proc\s+([\w-]+)\s*(?:\(([^)]*)\))?\s*\{\s*$/.exec(t))) {
        const params: Param[] = (m[2] ?? "").split(",").map((p) => p.trim())
          .filter(Boolean).map((p) => ({ name: p.split(/[\s:=]/)[0]! }));
        const body = parseBlock([/^\}$/], new Set(params.map((p) => p.name)));
        i++; // }
        decls.push({ kind: "fn", name: m[1]!.replace(/-/g, "_"), params,
          body, exported: true });
        continue;
      }
      // function definitions: name() { / function name { / one-line tail
      if ((m = /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{\s*(.*)$/.exec(t)) ||
          (m = /^function\s+([A-Za-z_][\w-]*)\s*\{\s*(.*)$/.exec(t))) {
        const tail = (m[2] ?? "").trim();
        if (tail && tail !== "}") ls.splice(i, 0, tail.replace(/\}$/, "").trim());
        const body = tail.endsWith("}") && tail !== "}"
          ? parseBlock([/^\}$/], new Set(), 1)
          : parseBlock([/^\}$/], new Set());
        if (!(tail.endsWith("}") && tail !== "}")) i++;
        const maxArg = Math.max(0,
          ...[...JSON.stringify(body).matchAll(/"arg(\d+)"/g)]
            .map((x) => Number(x[1])));
        if (maxArg)
          losses.t1(`${lang}/params`,
            `parameters of ${m[1]} are positional ($1..) in ${lang}`);
        decls.push({ kind: "fn", name: m[1]!.replace(/-/g, "_"),
          params: Array.from({ length: maxArg },
            (_, k) => ({ name: `arg${k + 1}` })),
          body, exported: true });
        continue;
      }
      if (t === "do" || t === "then") continue; // segment-split header tail
      // oil/YSH brace blocks: if (cond) { } else { }, for f in a b { },
      // while (cond) { }
      if (lang === "oil" &&
          (m = /^if\s+\((.+)\)\s*\{\s*$/.exec(t))) {
        let cond: Expr;
        try { cond = oilExprExpr(m[1]!, losses); }
        catch { cond = shellArithExpr(m[1]!); }
        const thenBody = parseBlock([/^\}/], knownLocal);
        let elseBody: Stmt[] | undefined;
        const stopLine = ls[i]?.trim() ?? "";
        if (/^\}\s*else\s*\{\s*$/.test(stopLine)) {
          i++;
          elseBody = parseBlock([/^\}$/], knownLocal);
          i++; // }
        } else if (/^\}\s*elif\s+\((.+)\)\s*\{\s*$/.test(stopLine)) {
          losses.t1("oil/elif", "elif chain lowered to nested if in else");
          ls[i] = stopLine.replace(/^\}\s*elif/, "if");
          elseBody = parseBlock([/^\}$/], knownLocal, 1);
          // nested if consumed its closing brace; do not consume another
          out.push({ kind: "if", cond, then: thenBody,
            ...(elseBody.length ? { else: elseBody } : {}) });
          continue;
        } else i++; // }
        out.push({ kind: "if", cond, then: thenBody,
          ...(elseBody?.length ? { else: elseBody } : {}) });
        continue;
      }
      if (lang === "oil" &&
          (m = /^for\s+(\w+)\s+in\s+(.+?)\s*\{\s*$/.exec(t))) {
        const body = parseBlock([/^\}$/], new Set([...knownLocal, m[1]!]));
        i++;
        const iterText = m[2]!.trim();
        let iter: Expr;
        if (/^(\$|\[|\()/.test(iterText)) {
          try {
            iter = oilExprExpr(iterText.replace(/^\((.*)\)$/, "$1"), losses);
          } catch {
            iter = { kind: "array", items: shellWords(iterText)
              .map((w) => shellArgExpr(w, knownLocal, lang, losses)) };
          }
        } else
          iter = { kind: "array", items: shellWords(iterText)
            .map((w) => shellArgExpr(w, knownLocal, lang, losses)) };
        out.push({ kind: "forEach", name: m[1]!, iter, body });
        continue;
      }
      if (lang === "oil" &&
          (m = /^while\s+\((.+)\)\s*\{\s*$/.exec(t))) {
        const body = parseBlock([/^\}$/], knownLocal);
        i++;
        let cond: Expr;
        try { cond = oilExprExpr(m[1]!, losses); }
        catch { cond = shellArithExpr(m[1]!); }
        out.push({ kind: "while", cond, body });
        continue;
      }
      // (( name op= expr )) / (( name++ )) arithmetic command (ksh/oil;
      // POSIX sh has no (( )), so it stays a T2 pipeline there)
      if (lang !== "posix-shell" &&
          (m = /^\(\(\s*([A-Za-z_]\w*)\s*(\+\+|--|\+=|-=|\*=|\/=|=)\s*(.*?)\s*\)\)$/.exec(t))) {
        const name = m[1]!;
        knownLocal.add(name);
        if (m[2] === "++" || m[2] === "--")
          out.push({ kind: "assign", target: { kind: "name", name },
            op: m[2] === "++" ? "+=" : "-=", value: { kind: "int", value: 1 } });
        else
          out.push({ kind: "assign", target: { kind: "name", name },
            op: m[2]!, value: shellArithExpr(m[3]!) });
        continue;
      }
      if ((m = /^for\s+\(\(([^;]*);([^;]*);([^\)]*)\)\)\s*(?:;\s*do)?\s*$/.exec(t))) {
        if (lang === "posix-shell") {
          losses.t2("posix-shell/for-c", "for (( )) has no POSIX sh form");
          out.push({ kind: "native", source: t, lang });
          parseBlock([/^done\b/], knownLocal);
          i++;
          continue;
        }
        if (ls[i]?.trim() === "do") i++;
        const body = parseBlock([/^done\b/], knownLocal);
        i++;
        const arithStmt = (text: string): Stmt | undefined => {
          const am = /^\s*([A-Za-z_]\w*)\s*(\+\+|--|\+=|-=|=)\s*(.*)$/
            .exec(text);
          if (!am) return undefined;
          const wasKnown = knownLocal.has(am[1]!);
          knownLocal.add(am[1]!);
          if (am[2] === "++" || am[2] === "--")
            return { kind: "assign",
              target: { kind: "name", name: am[1]! },
              op: am[2] === "++" ? "+=" : "-=",
              value: { kind: "int", value: 1 } };
          const value = shellArithExpr(am[3]!);
          return am[2] === "=" && !wasKnown
            ? { kind: "let", name: am[1]!, mutable: true, init: value }
            : { kind: "assign", target: { kind: "name", name: am[1]! },
                op: am[2]!, value };
        };
        out.push({ kind: "forC", init: arithStmt(m[1]!),
          cond: m[2]!.trim() ? shellArithExpr(m[2]!) : undefined,
          step: arithStmt(m[3]!), body });
        continue;
      }
      if (/^\(\(.*\)\)$/.test(t) && !/^(if|while|until)\b/.test(t)) {
        // standalone (( expr )) arithmetic command (assign forms above)
        if (lang === "posix-shell") {
          losses.t2("posix-shell/arith-command",
            "(( )) arithmetic command has no POSIX sh form");
          out.push({ kind: "native", source: t, lang });
        } else {
          try {
            out.push({ kind: "expr",
              expr: shellArithExpr(t.replace(/^\(\(|\)\)$/g, "")) });
          } catch {
            losses.t2(`${lang}/arith-command`,
              `(( )) outside arithmetic subset: ${t.slice(0, 60)}`);
            out.push({ kind: "native", source: t, lang });
          }
        }
        continue;
      }
      if ((m = /^if\s+(.+?)(?:;\s*then|\s+then)?\s*$/.exec(t)) &&
          !t.includes("{")) {
        // condition: [ expr ] / test expr / command
        const condSrc = m[1]!.replace(/;\s*then$/, "").trim();
        const thenBody: Stmt[] = [];
        // consume optional bare `then` line
        if (ls[i]?.trim() === "then") i++;
        thenBody.push(...parseBlock([/^else\b/, /^elif\b/, /^fi\b/], knownLocal));
        let elseBody: Stmt[] | undefined;
        if (/^else\b/.test(ls[i]?.trim() ?? "")) {
          i++;
          elseBody = parseBlock([/^fi\b/], knownLocal);
        } else if (/^elif\b/.test(ls[i]?.trim() ?? "")) {
          losses.t1(`${lang}/elif`, "elif chain lowered to nested if in else");
          ls[i] = ls[i]!.trim().replace(/^elif/, "if");
          elseBody = parseBlock([/^fi\b/], knownLocal, 1);
          // nested if consumed the shared fi; do not consume another
          const cond2 = shellCond(condSrc, lang, knownLocal, losses);
          out.push({ kind: "if", cond: cond2, then: thenBody,
            ...(elseBody.length ? { else: elseBody } : {}) });
          continue;
        }
        i++; // fi
        const cond = shellCond(condSrc, lang, knownLocal, losses);
        out.push({ kind: "if", cond, then: thenBody,
          ...(elseBody?.length ? { else: elseBody } : {}) });
        continue;
      }
      if ((m = /^for\s+(\w+)\s+in\s+(.+?)(?:;\s*do)?\s*$/.exec(t))) {
        if (ls[i]?.trim() === "do") i++;
        const body = parseBlock([/^done\b/], new Set([...knownLocal, m[1]!]));
        i++;
        const words = shellWords(m[2]!.replace(/;\s*do$/, ""));
        out.push({ kind: "forEach", name: m[1]!,
          iter: { kind: "array",
            items: words.map((w) => shellArgExpr(w, knownLocal, lang, losses)) },
          body });
        continue;
      }
      if ((m = /^(while|until)\s+(.+?)(?:;\s*do)?\s*$/.exec(t))) {
        if (ls[i]?.trim() === "do") i++;
        const body = parseBlock([/^done\b/], knownLocal);
        i++;
        let cond = shellCond(m[2]!.replace(/;\s*do$/, "").trim(), lang,
          knownLocal, losses);
        if (m[1] === "until") {
          losses.t1(`${lang}/until`, "until lowered to while with negated condition");
          cond = { kind: "unary", op: "!", expr: cond };
        }
        out.push({ kind: "while", cond, body });
        continue;
      }
      if ((m = /^case\s+(.+?)\s+in\s*$/.exec(t))) {
        const subject = shellArgExpr(
          shellWords(m[1]!)[0] ?? m[1]!, knownLocal, lang, losses);
        const cases: { conds: Expr[] | null; body: Stmt[] }[] = [];
        const patRe = /^\(?((?:"[^"]*"|'[^']*'|[\w*?|.\-\[\]])+)\s*\)\s*(.*)$/;
        while (i < ls.length) {
          const head = ls[i]!.trim();
          if (!head || head === ";;") { i++; continue; }
          if (/^esac\b/.test(head)) { i++; break; }
          if (head === "__case_fallthrough__") {
            losses.t2(`${lang}/case-fallthrough`,
              "case ;& fallthrough is native-only in this subset");
            i++;
            continue;
          }
          const pm = patRe.exec(head);
          if (!pm) { i++; continue; }
          i++;
          if (pm[2] && pm[2] !== ";;") ls.splice(i, 0, pm[2]);
          const body = parseBlock(
            [/^esac\b/, /^__case_fallthrough__$/,
             /^\(?((?:"[^"]*"|'[^']*'|[\w*?|.\-\[\]])+)\s*\)(\s|$)/], knownLocal);
          const pats = pm[1]!.split("|").map((x) =>
            x.replace(/^['"]|['"]$/g, ""));
          const isDefault = pats.includes("*");
          const conds: Expr[] = [];
          for (const pat of pats) {
            if (pat === "*") continue;
            if (/[*?\[]/.test(pat)) {
              const core = pat.replace(/^\*/, "").replace(/\*$/, "");
              const method = pat.startsWith("*") && pat.endsWith("*") &&
                    pat.length > 1 ? "contains"
                : pat.endsWith("*") ? "startsWith"
                : pat.startsWith("*") ? "endsWith" : null;
              if (method && !/[*?[\]]/.test(core)) {
                losses.t1(`${lang}/case-glob`,
                  `case glob pattern ${pat} lowered to ${method}()`);
                conds.push({ kind: "call",
                  callee: { kind: "member", object: subject, name: method },
                  args: [{ kind: "string", value: core }] });
              } else {
                losses.t2(`${lang}/case-glob`,
                  `case glob pattern ${pat} is native-only in this subset`);
                conds.push({ kind: "bool", value: false });
              }
            } else
              conds.push({ kind: "binary", op: "==", left: subject,
                right: /^-?\d+$/.test(pat)
                  ? { kind: "int", value: parseInt(pat, 10) }
                  : { kind: "string", value: pat } });
          }
          cases.push({ conds: isDefault ? null : conds, body });
        }
        losses.t1(`${lang}/case`, "case/esac lowered to an if/else chain");
        let chain: Stmt[] | undefined =
          cases.find((c) => c.conds === null)?.body;
        for (let ci = cases.length - 1; ci >= 0; ci--) {
          const c = cases[ci]!;
          if (c.conds === null) continue;
          const cond: Expr = c.conds.length ? c.conds
            .reduce((a, b): Expr => ({ kind: "binary", op: "||",
              left: a, right: b }))
            : { kind: "bool", value: false };
          chain = [{ kind: "if", cond, then: c.body, else: chain }];
        }
        out.push(...(chain ?? []));
        continue;
      }
      if ((m = /^__heredoc_echo (literal|expand) (\S+)$/.exec(t))) {
        const text = Buffer.from(m[2]!, "base64").toString("utf8");
        let arg: Expr;
        if (m[1] === "literal") arg = { kind: "string", value: text };
        else {
          const parts: (string | Expr)[] = [];
          const re = /\$\{?([A-Za-z_]\w*)\}?/g;
          let last = 0, vm: RegExpExecArray | null;
          while ((vm = re.exec(text))) {
            if (vm.index > last) parts.push(text.slice(last, vm.index));
            parts.push({ kind: "name", name: vm[1]! });
            last = vm.index + vm[0].length;
          }
          if (last < text.length) parts.push(text.slice(last));
          arg = parts.some((x) => typeof x !== "string")
            ? { kind: "interp", parts } : { kind: "string", value: text };
        }
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" }, args: [arg] } });
        continue;
      }
      if (/^(select|trap|getopts|shift|read|coproc)\b/.test(t)) {
        const kw = t.split(/\s/)[0]!;
        losses.t2(`${lang}/${kw}`,
          `${kw} is native-only in this subset`);
        out.push({ kind: "native", source: t, lang });
        if (kw === "select") {
          parseBlock([/^done\b/], knownLocal);
          i++;
        }
        continue;
      }
      if (/^nameref\b/.test(t) || /^(typeset|declare)\s+-n\b/.test(t)) {
        losses.t2(`${lang}/nameref`,
          "nameref aliasing is native-only in this subset");
        out.push({ kind: "native", source: t, lang });
        continue;
      }
      if (lang === "ksh" && /^print(\s|$)/.test(t)) {
        const words = shellWords(t).slice(1);
        let k = 0;
        while (k < words.length &&
            ["-n", "-r", "-R", "--"].includes(words[k]!)) k++;
        if (k) losses.t1("ksh/print",
          "print flags (-n/-r/--) dropped; lowered to print");
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" },
          args: words.slice(k).map((w) =>
            shellArgExpr(w, knownLocal, lang, losses)) } });
        continue;
      }
      // decl without value: export PATH / local x / typeset -A m / readonly x
      if ((m = /^(export|local|readonly|typeset|declare|integer)((?:\s+-\w+)*)\s+([A-Za-z_]\w*(?:\s+[A-Za-z_]\w*)*)$/.exec(t))) {
        const kw = m[1]!;
        const flags = m[2]!;
        for (const name of m[3]!.split(/\s+/)) {
          if (kw === "export" || kw === "readonly") {
            losses.t1(`${lang}/${kw}`,
              `${kw} ${name} dropped; environment/readonly state not modelled`);
            knownLocal.add(name);
          } else {
            losses.t1(`${lang}/declare`,
              `${kw}${flags} ${name} lowered to a plain variable`);
            const init: Expr = flags.includes("A")
              ? { kind: "map", entries: [] }
              : flags.includes("a") ? { kind: "array", items: [] }
              : kw === "integer" || flags.includes("i")
                ? { kind: "int", value: 0 }
                : { kind: "string", value: "" };
            const isNew = !knownLocal.has(name);
            knownLocal.add(name);
            out.push(isNew
              ? { kind: "let", name, mutable: true, init }
              : { kind: "assign", target: { kind: "name", name },
                  op: "=", value: init });
          }
        }
        continue;
      }
      // index assignment m[a]=1 / xs[0]=x ; array append xs+=(a b)
      if ((m = /^([A-Za-z_]\w*)\[([^\]]+)\](\+?=)(.*)$/.exec(t))) {
        if (lang === "posix-shell") {
          losses.t2("posix-shell/array",
            "index assignment has no POSIX sh form");
          out.push({ kind: "native", source: t, lang });
          continue;
        }
        knownLocal.add(m[1]!);
        const key = m[2]!;
        const index: Expr = /^-?\d+$/.test(key)
          ? { kind: "int", value: parseInt(key, 10) }
          : key.startsWith("$")
            ? shellArgExpr(key, knownLocal, lang, losses)
            : { kind: "string", value: key.replace(/^['"]|['"]$/g, "") };
        out.push({ kind: "assign",
          target: { kind: "index",
            object: { kind: "name", name: m[1]! }, index },
          op: m[3]!,
          value: shellValueExpr(m[4]!.trim(), lang, knownLocal, losses) });
        continue;
      }
      if ((m = /^([A-Za-z_]\w*)\+=\((.*)\)$/.exec(t))) {
        if (lang === "posix-shell") {
          losses.t2("posix-shell/array",
            "array append has no POSIX sh form");
          out.push({ kind: "native", source: t, lang });
          continue;
        }
        knownLocal.add(m[1]!);
        for (const w of shellWords(m[2]!))
          out.push({ kind: "expr", expr: { kind: "call",
            callee: { kind: "member",
              object: { kind: "name", name: m[1]! }, name: "push" },
            args: [shellArgExpr(w, knownLocal, lang, losses)] } });
        continue;
      }
      // set -e / set -o pipefail: fail-fast flags, dropped but named T1
      if (/^set\s+[-+][a-zA-Z]/.test(t) || /^set\s+-o\b/.test(t)) {
        losses.t1(`${lang}/set`,
          `shell option setting dropped, not modelled: ${t.slice(0, 60)}`);
        continue;
      }
      // and-or chains: make && echo ok / cmd || exit 1
      {
        const bare = t.replace(/"[^"]*"|'[^']*'/g, "");
        const ao = /\s(&&|\|\|)\s/.exec(bare);
        if (ao && !/^(if|while|until)\b/.test(t) &&
            !bare.includes("|", ao.index + ao[0].length)) {
          const left = t.slice(0, ao.index).trim();
          const right = t.slice(ao.index + ao[0].length).trim();
          const cond = shellCond(left, lang, knownLocal, losses);
          ls.splice(i, 0, right);
          const thenBody = parseBlock([], knownLocal, 1);
          losses.t1(`${lang}/and-or`,
            `${ao[1]} chain lowered to a conditional; exit status is the truth value`);
          out.push({ kind: "if",
            cond: ao[1] === "&&" ? cond
              : { kind: "unary", op: "!", expr: cond },
            then: thenBody });
          continue;
        }
      }
      if ((m = /^exit(?:\s+(.*))?$/.exec(t))) {
        out.push({ kind: "return",
          ...(m[1] ? { value: shellArgExpr(shellWords(m[1])[0] ?? m[1],
            knownLocal, lang, losses) } : {}) });
        continue;
      }
      // assignments: NAME=value / export NAME=value / local NAME=value /
      // typeset|integer|declare NAME=value / oil var|const|setvar
      if ((m = /^((?:export|local|readonly|typeset|declare|integer)(?:\s+-\w+)*\s+)?([A-Za-z_]\w*)(\+?=)(.*)$/.exec(t)) ||
          (lang === "oil" &&
           (m = /^(var|const|setvar)\s+([A-Za-z_]\w*)\s*(\+?=)\s*(.*)$/.exec(t)))) {
        const prefix = (m[1] ?? "").trim();
        const name = m[2]!;
        const rawValue = m[4]!.trim();
        if (prefix === "export")
          losses.t1(`${lang}/export`,
            `export ${name} lowered to a plain variable; environment export is not modelled`);
        if (prefix.startsWith("typeset") || prefix.startsWith("declare") ||
            prefix === "integer")
          losses.t1(`${lang}/declare`,
            `${prefix} ${name} lowered to a plain variable; attributes are not modelled`);
        // local x=1 y=2 / export A=1 B=2: queue the rest as its own line
        const multi = /^(.+?)\s+([A-Za-z_]\w*\+?=.*)$/.exec(rawValue);
        if (prefix && multi && !rawValue.startsWith("(") &&
            !rawValue.includes("$(") && !rawValue.includes('"')) {
          ls.splice(i, 0, `${prefix} ${multi[2]}`);
          // fall through with only the first assignment
          t = `${prefix} ${name}${m[3]}${multi[1]}`;
          m = /^((?:export|local|readonly|typeset|declare|integer)(?:\s+-\w+)*\s+)?([A-Za-z_]\w*)(\+?=)(.*)$/.exec(t)!;
        }
        const rawNow = m[4]!.trim();
        if (rawNow.startsWith("(")) {
          if (lang === "posix-shell") {
            losses.t2(`${lang}/array`,
              `array assignment ${name}=(...) is native-only in POSIX sh`);
            out.push({ kind: "native", source: t, lang });
            continue;
          }
          const inner = rawNow.replace(/^\(|\)$/g, "").trim();
          if (/-[A-Za-z]*A/.test(prefix)) {
            // typeset -A m=([a]=1 [b]=2) or ksh pairs m=(a 1 b 2)
            const words = inner ? shellWords(inner) : [];
            const entries: { key: Expr; value: Expr }[] = [];
            if (words.some((w) => /^\[[^\]]+\]=/.test(w))) {
              for (const w of words) {
                const em = /^\[([^\]]+)\]=(.*)$/.exec(w);
                if (em) entries.push({
                  key: { kind: "string",
                    value: em[1]!.replace(/^['"]|['"]$/g, "") },
                  value: shellArgExpr(em[2]!, knownLocal, lang, losses) });
              }
            } else
              for (let e = 0; e + 1 < words.length; e += 2)
                entries.push({
                  key: { kind: "string", value: words[e]! },
                  value: shellArgExpr(words[e + 1]!, knownLocal, lang, losses) });
            const wasKnownMap = knownLocal.has(name);
            knownLocal.add(name);
            out.push(!wasKnownMap
              ? { kind: "let", name, mutable: true,
                  init: { kind: "map", entries } }
              : { kind: "assign", target: { kind: "name", name }, op: "=",
                  value: { kind: "map", entries } });
            continue;
          }
          const items = inner ? shellWords(inner)
            .map((w) => shellArgExpr(w, knownLocal, lang, losses)) : [];
          const wasKnown = knownLocal.has(name);
          knownLocal.add(name);
          out.push(!wasKnown
            ? { kind: "let", name, mutable: true,
                init: { kind: "array", items } }
            : { kind: "assign", target: { kind: "name", name }, op: "=",
                value: { kind: "array", items } });
          continue;
        }
        const value = shellValueExpr(rawNow, lang, knownLocal, losses);
        const isNew = !knownLocal.has(name);
        knownLocal.add(name);
        if (m[3] === "+=") {
          if (value.kind !== "int" && value.kind !== "float")
            losses.t1(`${lang}/compound-assign`,
              `${name}+= lowered as IR +=; shell appends strings, IR adds`);
          out.push({ kind: "assign", target: { kind: "name", name },
            op: "+=", value });
        } else
          out.push(isNew || prefix === "var" || prefix === "const"
            ? { kind: "let", name,
                mutable: prefix !== "const" && prefix !== "readonly",
                init: value }
            : { kind: "assign", target: { kind: "name", name }, op: "=",
                value });
        continue;
      }
      if ((m = /^(?:source|\.)\s+(\S+)/.exec(t))) {
        decls.push({ kind: "import", source: m[1]!.replace(/["']/g, "") });
        continue;
      }
      if ((m = /^return(?:\s+(.*))?$/.exec(t))) {
        let value: Expr | undefined;
        if (m[1]) {
          if (lang === "oil") {
            try { value = oilExprExpr(m[1].trim(), losses); }
            catch {
              value = shellArgExpr(shellWords(m[1])[0] ?? m[1],
                knownLocal, lang, losses);
            }
          } else
            value = shellArgExpr(shellWords(m[1])[0] ?? m[1],
              knownLocal, lang, losses);
        }
        out.push({ kind: "return", ...(value ? { value } : {}) });
        continue;
      }
      if (t === "break" || t === "continue") {
        out.push({ kind: t });
        continue;
      }
      const stmt = shellCommandStmt(t, lang, knownLocal, losses);
      if (stmt) out.push(stmt);
    }
    return out;
  };
  top.push(...parseBlock([], known));
  const main: Decl[] = top.length
    ? [{ kind: "fn", name: "main", params: [], body: top }] : [];
  return [...decls, ...main];
}
function shellCond(src: string, lang: string, known: Set<string>,
  losses: Losses): Expr {
  const trimmed = src.trim();
  // (( arith )) condition (ksh/oil; POSIX sh has no (( )))
  {
    const am = /^\(\((.*)\)\)$/.exec(trimmed);
    if (am) {
      if (lang === "posix-shell") {
        losses.t2("posix-shell/arith-command",
          "(( )) arithmetic command has no POSIX sh form");
        return { kind: "bool", value: true };
      }
      try { return shellArithExpr(am[1]!); }
      catch {
        losses.t2(`${lang}/condition`,
          `(( ${am[1]} )) outside arithmetic subset`);
        return { kind: "bool", value: true };
      }
    }
  }
  // top-level && / || between tests/commands
  for (const op of ["&&", "||"]) {
    const idx = trimmed.indexOf(` ${op} `);
    if (idx > 0)
      return { kind: "binary", op,
        left: shellCond(trimmed.slice(0, idx), lang, known, losses),
        right: shellCond(trimmed.slice(idx + 4), lang, known, losses) };
  }
  if (trimmed.startsWith("! "))
    return { kind: "unary", op: "!",
      expr: shellCond(trimmed.slice(2), lang, known, losses) };
  const inner = trimmed.replace(/^\[\[?\s*/, "").replace(/\s*\]\]?$/, "")
    .replace(/^test\s+/, "");
  let m: RegExpExecArray | null;
  if ((m = /^(-z|-n)\s+(.+)$/.exec(inner)))
    return { kind: "binary", op: m[1] === "-z" ? "==" : "!=",
      left: shellArgExpr(shellWords(m[2]!)[0] ?? m[2]!, known, lang, losses),
      right: { kind: "string", value: "" } };
  if ((m = /^-([a-zA-Z])\s+(.+)$/.exec(inner))) {
    losses.t2(`${lang}/file-test`,
      `test -${m[1]} (file/variable state) is native-only in this subset`);
    return shellArgExpr(shellWords(m[2]!)[0] ?? m[2]!, known, lang, losses);
  }
  if ((m = /^(.+?)\s+(=~|!~)\s+(.+)$/.exec(inner))) {
    const left = shellArgExpr(shellWords(m[1]!)[0] ?? m[1]!, known, lang, losses);
    const pat = (shellWords(m[3]!)[0] ?? m[3]!).replace(/^['"]|['"]$/g, "");
    const core = pat.replace(/^\*/, "").replace(/\*$/, "");
    const method = pat.startsWith("*") && pat.endsWith("*") && pat.length > 1
        ? "contains"
      : pat.endsWith("*") ? "startsWith"
      : pat.startsWith("*") ? "endsWith" : null;
    if (method && !/[*?[\]\\^$+()|]/.test(core)) {
      losses.t1(`${lang}/glob-match`, `=~ glob ${pat} lowered to ${method}()`);
      const pred: Expr = { kind: "call",
        callee: { kind: "member", object: left, name: method },
        args: [{ kind: "string", value: core }] };
      return m[2] === "!~" ? { kind: "unary", op: "!", expr: pred } : pred;
    }
    losses.t2(`${lang}/glob-match`,
      `=~ pattern ${pat} is native-only in this subset`);
    return left;
  }
  if ((m = /^(.+?)\s+(-eq|-ne|-lt|-le|-gt|-ge|=|==|!=|<=|>=|<|>)\s+(.+)$/.exec(inner))) {
    const ops: Record<string, string> = { "-eq": "==", "-ne": "!=",
      "-lt": "<", "-le": "<=", "-gt": ">", "-ge": ">=", "=": "==",
      "==": "==", "!=": "!=", "<": "<", "<=": "<=", ">": ">", ">=": ">=" };
    const left = shellArgExpr(shellWords(m[1]!)[0] ?? m[1]!, known, lang, losses);
    const rhsWord = shellWords(m[3]!)[0] ?? m[3]!;
    // glob RHS in [[ == pat ]] / [ = pat ]
    if (/[*?]/.test(rhsWord) && ["=", "==", "!="].includes(m[2]!)) {
      const core = rhsWord.replace(/^\*/, "").replace(/\*$/, "");
      const method = rhsWord.startsWith("*") && rhsWord.endsWith("*") &&
          rhsWord.length > 1 ? "contains"
        : rhsWord.endsWith("*") ? "startsWith"
        : rhsWord.startsWith("*") ? "endsWith" : null;
      if (method && !/[*?[\]]/.test(core)) {
        losses.t1(`${lang}/glob-test`,
          `glob test ${rhsWord} lowered to ${method}()`);
        const pred: Expr = { kind: "call",
          callee: { kind: "member", object: left, name: method },
          args: [{ kind: "string", value: core }] };
        return m[2] === "!=" ? { kind: "unary", op: "!", expr: pred } : pred;
      }
      losses.t2(`${lang}/glob-test`,
        `glob pattern ${rhsWord} in test is native-only in this subset`);
      return left;
    }
    return { kind: "binary", op: ops[m[2]!]!, left,
      right: shellArgExpr(rhsWord, known, lang, losses) };
  }
  losses.t1(`${lang}/condition`,
    `command condition "${src}" kept as a call; exit status is the truth value`);
  const words = shellWords(trimmed);
  return { kind: "call",
    callee: { kind: "name", name: (words[0] ?? "true").replace(/-/g, "_") },
    args: words.slice(1).map((w) => shellArgExpr(w, known, lang, losses)) };
}

function emitPosixFamily(decls: Decl[], lang: string,
  losses: Losses): string {
  const out: string[] = [];
  // Variable kinds, so string += concatenates instead of doing
  // arithmetic on the string's text (s += "ab" used to print 0).
  const kinds = new Map<string, string>();
  const kindOf = (e: Expr): string => {
    switch (e.kind) {
      case "string": case "interp": return "string";
      case "int": case "float": case "bool": return "number";
      case "array": return "array";
      case "name": return kinds.get(e.name) ?? "unknown";
      case "binary":
        if (e.op === "+" &&
            (kindOf(e.left) === "string" || kindOf(e.right) === "string"))
          return "string";
        return "number";
      case "unary": return "number";
      case "call":
        if (e.callee.kind === "member" &&
            ["upper", "lower", "trim", "replace", "replaceAll"]
              .includes(e.callee.name)) return "string";
        if (e.callee.kind === "name" && e.callee.name === "len")
          return "number";
        if (e.callee.kind === "name" && e.callee.name === "str")
          return "string";
        return "unknown";
      case "ternary": {
        const t = kindOf(e.then);
        return t === kindOf(e.else) ? t : "unknown";
      }
      default: return "unknown";
    }
  };
  const typeKind = (t?: { kind: string }): string =>
    t?.kind === "string" ? "string"
    : t && ["int", "float", "bool"].includes(t.kind) ? "number"
    : t?.kind === "array" ? "array" : "unknown";
  // Render a value as a segment inside double quotes (for s="${s}...").
  const segment = (e: Expr): string => {
    switch (e.kind) {
      case "string":
        return e.value.replace(/([\\"$`])/g, "\\$1");
      case "name": return `\${${e.name}}`;
      case "int": case "float": return String(e.value);
      case "interp":
        return e.parts.map((p) => typeof p === "string"
          ? p.replace(/([\\"$`])/g, "\\$1") : segment(p)).join("");
      case "binary":
        if (e.op === "+" && kindOf(e) === "string")
          return segment(e.left) + segment(e.right);
        return exprToShell(e, lang, losses, true);
      default: return exprToShell(e, lang, losses, true);
    }
  };
  const condStr = (e: Expr): string => {
    if (e.kind === "binary" && (e.op === "&&" || e.op === "||"))
      return `${condStr(e.left)} ${e.op} ${condStr(e.right)}`;
    if (e.kind === "unary" && e.op === "!")
      return `! ${condStr(e.expr)}`;
    if (e.kind === "binary" && e.right.kind === "string" &&
        e.right.value === "" && ["==", "!="].includes(e.op))
      return `[ ${e.op === "==" ? "-z" : "-n"} ${exprToShell(e.left, lang, losses)} ]`;
    if (e.kind === "binary" &&
        ["==", "!=", "<", "<=", ">", ">="].includes(e.op))
      return `[ ${exprToShell(e.left, lang, losses)} ` +
        `${{ "==": "=", "!=": "!=", "<": "-lt", "<=": "-le",
           ">": "-gt", ">=": "-ge" }[e.op]} ` +
        `${exprToShell(e.right, lang, losses)} ]`;
    return exprToShell(e, lang, losses);
  };
  const stmt = (s: Stmt, depth: number): string[] => {
    const pad = "  ".repeat(depth);
    switch (s.kind) {
      case "comment": return [`${pad}# ${s.text}`];
      case "let":
        kinds.set(s.name, s.type ? typeKind(s.type)
          : s.init ? kindOf(s.init) : "unknown");
        if (s.init?.kind === "map" && lang === "ksh")
          return [`${pad}typeset -A ${s.name}=(` +
            s.init.entries.map((en) =>
              `[${en.key.kind === "string" ? en.key.value : exprToShell(en.key, lang, losses)}]=${exprToShell(en.value, lang, losses, true)}`).join(" ") + ")"];
        if (s.init?.kind === "array" && lang !== "oil") {
          if (lang === "posix-shell") {
            losses.t2(`${lang}/array`,
              "array literal has no POSIX sh form");
            return [`${pad}# slop T2 array`];
          }
          return [`${pad}${s.name}=(${s.init.items
            .map((x) => exprToShell(x, lang, losses)).join(" ")})`];
        }
        return [lang === "oil"
          ? `${pad}${s.mutable ? "var" : "const"} ${s.name} = ${s.init ? exprToShell(s.init, lang, losses, true) : '""'}`
          : `${pad}${s.mutable ? "" : "readonly "}${s.name}=${s.init ? exprToShell(s.init, lang, losses, true) : '""'}`];
      case "assign": {
        if (s.target.kind === "index") {
          const t = s.target;
          if (lang === "posix-shell") {
            losses.t2("posix-shell/array",
              "index assignment has no POSIX sh form");
            return [`${pad}# slop T2 array`];
          }
          if (t.object.kind === "name") {
            const key = t.index.kind === "string" ? t.index.value
              : t.index.kind === "int" ? String(t.index.value)
              : exprToShell(t.index, lang, losses);
            return [lang === "oil"
              ? `${pad}setvar ${t.object.name}[${exprToShell(t.index, lang, losses, true)}] = ${exprToShell(s.value, lang, losses, true)}`
              : `${pad}${t.object.name}[${key}]${s.op}${exprToShell(s.value, lang, losses, true)}`];
          }
          losses.t2(`${lang}/assign`,
            "nested index assignment has no shell form in this subset");
          return [`${pad}# slop T2 assign`];
        }
        const target = s.target.kind === "name" ? s.target.name : "x";
        if (s.op === "+=" && lang !== "oil" &&
            (kinds.get(target) === "string" ||
             ((kinds.get(target) ?? "unknown") === "unknown" &&
              kindOf(s.value) === "string"))) {
          losses.t1(`${lang}/compound-assign`,
            "+= on a string bridged as concatenation");
          kinds.set(target, "string");
          return [`${pad}${target}="\${${target}}${segment(s.value)}"`];
        }
        if (s.op !== "=") {
          losses.t1(`${lang}/compound-assign`,
            `${s.op} bridged as arithmetic assignment`);
          if (lang === "oil")
            return [`${pad}setvar ${target} = ${target} ${s.op[0]} ` +
              `${exprToShell(s.value, lang, losses, true).replace(/^\$([A-Za-z_])/, "$1")}`];
          return [`${pad}${target}=$(( ${target} ${s.op[0]} ` +
            `${exprToShell(s.value, lang, losses).replace(/^\$([A-Za-z_])/, "$1")} ))`];
        }
        kinds.set(target, kindOf(s.value));
        return [lang === "oil"
          ? `${pad}setvar ${target} = ${exprToShell(s.value, lang, losses, true)}`
          : `${pad}${target}=${exprToShell(s.value, lang, losses, true)}`];
      }
      case "return":
        if (lang === "oil")
          return [`${pad}return${s.value ? " " + exprToShell(s.value, lang, losses, true) : ""}`];
        // shell return is an exit status; value returns via stdout capture
        return s.value
          ? [`${pad}echo ${exprToShell(s.value, lang, losses, true)}`,
             `${pad}return 0`]
          : [`${pad}return 0`];
      case "break": case "continue": return [`${pad}${s.kind}`];
      case "expr":
        if (s.expr.kind === "call" && s.expr.callee.kind === "member" &&
            ["push", "append"].includes(s.expr.callee.name) &&
            s.expr.callee.object.kind === "name") {
          if (lang === "posix-shell") {
            losses.t2(`${lang}/array-append`,
              "array append has no POSIX sh form");
            return [`${pad}# slop T2 array-append`];
          }
          return [`${pad}${s.expr.callee.object.name}+=(${s.expr.args
            .map((a) => exprToShell(a, lang, losses)).join(" ")})`];
        }
        if (s.expr.kind === "call" && s.expr.callee.kind === "name" &&
            (s.expr.callee.name === "main" || s.expr.callee.name === "_main"))
          return []; // main body is inlined at top level
        return [`${pad}${exprToShell(s.expr, lang, losses)}`];
      case "if": {
        if (lang === "oil") {
          const oc = (e: Expr): string =>
            exprToShell(e, lang, losses, true);
          return [`${pad}if (${oc(s.cond)}) {`,
            ...s.then.flatMap((x) => stmt(x, depth + 1)),
            ...(s.else?.length
              ? [`${pad}} else {`,
                 ...s.else.flatMap((x) => stmt(x, depth + 1))]
              : []),
            `${pad}}`];
        }
        const cond = condStr(s.cond);
        return [`${pad}if ${cond}; then`,
          ...s.then.flatMap((x) => stmt(x, depth + 1)),
          ...(s.else?.length
            ? [`${pad}else`, ...s.else.flatMap((x) => stmt(x, depth + 1))]
            : []),
          `${pad}fi`];
      }
      case "while":
        if (lang === "oil")
          return [`${pad}while (${exprToShell(s.cond, lang, losses, true)}) {`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}}`];
        return [`${pad}while ${condStr(s.cond)}; do`,
          ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}done`];
      // (binary conds render as [ a -lt b ] via exprToShell)
      case "forEach": {
        kinds.set(s.name, s.iter.kind === "array" && s.iter.items[0]
          ? kindOf(s.iter.items[0]) : "unknown");
        if (s.keyName)
          losses.t1(`${lang}/foreach-key`,
            "forEach key/index binding dropped; shell iterates values");
        const iter = s.iter.kind === "array"
          ? s.iter.items.map((x) => exprToShell(x, lang, losses)).join(" ")
          : exprToShell(s.iter, lang, losses);
        if (lang === "oil")
          return [`${pad}for ${s.name} in ${s.iter.kind === "array" ? iter : `(${exprToShell(s.iter, lang, losses, true)})`} {`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}}`];
        return [`${pad}for ${s.name} in ${iter}; do`,
          ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}done`];
      }
      case "forRange":
        kinds.set(s.name, "number");
        losses.t1(`${lang}/for-range`, "range loop bridged as while loop");
        return [
          ...stmt({ kind: "let", name: s.name, mutable: true, init: s.from },
            depth),
          ...stmt({ kind: "while",
            cond: { kind: "binary", op: s.inclusive ? "<=" : "<",
              left: { kind: "name", name: s.name }, right: s.to },
            body: [...continueWithStep(s.body, { kind: "assign",
              target: { kind: "name", name: s.name }, op: "+=",
              value: { kind: "int", value: 1 } }),
              { kind: "assign", target: { kind: "name", name: s.name },
                op: "+=", value: { kind: "int", value: 1 } }] }, depth)];
      case "forC": {
        if (lang === "posix-shell") {
          losses.t2(`${lang}/for-c`, "C-style for loop has no POSIX shell form");
          return [`${pad}# slop T2 forC`];
        }
        const arith = (x?: Stmt): string => {
          if (!x) return "";
          if (x.kind === "let")
            return `${x.name} = ${x.init ? exprToShell(x.init, lang, losses, true).replace(/^\$/, "") : "0"}`;
          if (x.kind === "assign" && x.target.kind === "name")
            return x.op === "="
              ? `${x.target.name} = ${exprToShell(x.value, lang, losses, true).replace(/^\$/, "")}`
              : `${x.target.name} ${x.op} ${exprToShell(x.value, lang, losses, true).replace(/^\$/, "")}`;
          losses.t2(`${lang}/for-c`, "for init/step outside arithmetic subset");
          return "";
        };
        const condArith = (e: Expr): string => e.kind === "binary"
          ? `${condArith(e.left)} ${e.op} ${condArith(e.right)}`
          : e.kind === "unary" ? `${e.op}${condArith(e.expr)}`
          : exprToShell(e, lang, losses, true).replace(/\$/g, "");
        const cond = s.cond ? condArith(s.cond) : "1";
        if (lang === "oil") {
          losses.t1("oil/for-c", "C-style for bridged as YSH for (init; cond; step)");
          return [`${pad}for (${arith(s.init)}; ${cond}; ${arith(s.step)}) {`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}}`];
        }
        return [`${pad}for (( ${arith(s.init)}; ${cond}; ${arith(s.step)} )); do`,
          ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}done`];
      }
      case "try":
        if (lang === "oil") {
          if (s.catchBody?.length || s.finallyBody?.length)
            losses.t2("oil/try",
              "YSH try has no catch/finally block in this subset; error is in _error");
          return [`${pad}try {`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}}`];
        }
        losses.t2(`${lang}/try`, "try has no shell form");
        return [`${pad}# slop T2 try`];
      case "throw":
        losses.t2(`${lang}/throw`, "throw has no shell form");
        return [`${pad}# slop T2 throw`];
      case "native":
        if (s.lang === lang) return s.source.split("\n").map((l) => pad + l);
        losses.t2(`native/${s.lang}`,
          `native ${s.lang} statement cannot emit as ${lang}`);
        return [`${pad}# slop T2 native ${s.lang}`];
    }
  };
  for (const d of decls) {
    switch (d.kind) {
      case "comment": out.push(`# ${d.text}`); break;
      case "import": out.push(`. ${d.source}`); break;
      case "const":
        out.push(...stmt({ kind: "let", name: d.name, mutable: false,
          init: d.value }, 0));
        break;
      case "fn":
        if ((d.name === "main" || d.name === "_main") && d.params.length === 0) {
          out.push(...d.body.flatMap((s) => stmt(s, 0)));
          break;
        }
        // oil proc params are named; only POSIX/ksh bind positionally
        if (d.params.length && lang !== "oil")
          losses.t1(`${lang}/params`,
            `parameters of ${d.name} are positional ($1..) in ${lang}`);
        { const saved = new Map(kinds);
          for (const p of d.params) kinds.set(p.name, typeKind(p.type));
        if (lang === "oil") {
          if (d.typeParams?.length)
            losses.t1("oil/generics", "generic type parameters erased");
          if (d.async)
            losses.t2("oil/async", "async func has no YSH form in this subset");
          const returnsValue = (ss: Stmt[]): boolean => ss.some((x) =>
            (x.kind === "return" && x.value !== undefined &&
              x.value.kind !== "int") ||
            (x.kind === "if" && (returnsValue(x.then) ||
              returnsValue(x.else ?? []))) ||
            ((x.kind === "while" || x.kind === "forEach" ||
              x.kind === "forRange" || x.kind === "forC") &&
              returnsValue(x.body)));
          const isFunc = returnsValue(d.body);
          out.push(isFunc
            ? `func ${d.name}(${d.params.map((x) => x.name).join(", ")}) {`
            : `proc ${d.name}` +
              (d.params.length
                ? ` (${d.params.map((x) => x.name).join(", ")})` : "") + " {",
            ...d.body.flatMap((s) => stmt(s, 1)), "}", "");
        }
        else
          out.push(`${d.name}() {`,
            ...d.params.map((p, idx) => `  local ${p.name}="$${idx + 1}"`),
            ...d.body.flatMap((s) => stmt(s, 1)), "}", "");
          kinds.clear(); for (const [k, v] of saved) kinds.set(k, v); }
        break;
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
        out.push(`# slop T2 document`);
        break;
      default:
        losses.t2(`${lang}/${d.kind}`, `${d.kind} decl has no shell form`);
        out.push(`# slop T2 ${d.kind}`);
    }
  }
  return out.join("\n").trimEnd() + "\n";
}
export const posixShell = declPreset("lang/posix-shell", "POSIX Shell", [],
  SHELL_SEM,
  (s, l) => liftPosixFamily(s, "posix-shell", l),
  (d, l) => emitPosixFamily(d, "posix-shell", l));
export const ksh = declPreset("lang/ksh", "KornShell", ["ksh"], SHELL_SEM,
  (s, l) => liftPosixFamily(s, "ksh", l),
  (d, l) => emitPosixFamily(d, "ksh", l));
export const oil = declPreset("lang/oil", "Oil / OSH", ["osh", "oil"],
  SHELL_SEM,
  (s, l) => liftPosixFamily(s, "oil", l),
  (d, l) => emitPosixFamily(d, "oil", l));

// ---- tcsh ------------------------------------------------------------------
// set name = value / set name = (list) T2, echo, foreach/end,
// if (expr) then/endif, alias T2, @ arithmetic T1.
export const tcsh = declPreset("lang/tcsh", "tcsh", ["tcsh", "csh"],
  SHELL_SEM,
  (src, losses) => {
    const ls = lines(src);
    const decls: Decl[] = [];
    const known = new Set<string>();
    let i = 0;
    const parseBlock = (stop: RegExp[], limit = Infinity): Stmt[] => {
      const out: Stmt[] = [];
      while (i < ls.length) {
        if (out.length >= limit) return out;
        const t = ls[i]!.trim();
        if (stop.some((re) => re.test(t))) return out;
        i++;
        if (!t || t.startsWith("#")) {
          if (t.startsWith("#") && !t.startsWith("#!"))
            out.push({ kind: "comment", text: t.replace(/^#\s?/, "") });
          continue;
        }
        let m: RegExpExecArray | null;
        const tcshCond = (text: string): Expr => {
          const trimmed = text.trim();
          const defined = /^(!\s*)?\$\?([A-Za-z_]\w*)$/.exec(trimmed);
          if (defined) {
            losses.t1("tcsh/defined", "$?name lowered to a null check");
            const pred: Expr = { kind: "binary", op: "!=",
              left: { kind: "name", name: defined[2]! },
              right: { kind: "null" } };
            return defined[1] ? { kind: "unary", op: "!", expr: pred } : pred;
          }
          return shellCond(trimmed, "tcsh", known, losses);
        };
        if ((m = /^set\s+(\w+)\s*=\s*(.*)$/.exec(t)) ||
            (m = /^setenv\s+(\w+)\s+(.*)$/.exec(t)) ||
            (m = /^set\s+(\w+)\s*$/.exec(t))) {
          const rawVal = (m[2] ?? "").trim();
          let value: Expr;
          if (rawVal.startsWith("(") && rawVal.endsWith(")")) {
            losses.t1("tcsh/list",
              "word list lowered to an array (1-based subscripts adjusted)");
            value = { kind: "array",
              items: shellWords(rawVal.slice(1, -1))
                .map((w) => shellArgExpr(w, known, "tcsh", losses)) };
          } else if (!rawVal) value = { kind: "string", value: "" };
          else
            value = shellArgExpr(shellWords(rawVal)[0] ?? rawVal,
              known, "tcsh", losses);
          const isNew = !known.has(m[1]!);
          known.add(m[1]!);
          out.push(isNew
            ? { kind: "let", name: m[1]!, mutable: true, init: value }
            : { kind: "assign", target: { kind: "name", name: m[1]! },
                op: "=", value });
          continue;
        }
        if ((m = /^(?:unset|unsetenv)\s+(\w+)\s*$/.exec(t))) {
          losses.t1("tcsh/unset",
            "unset lowered to assigning null (definedness not modelled)");
          out.push({ kind: "assign",
            target: { kind: "name", name: m[1]! }, op: "=",
            value: { kind: "null" } });
          continue;
        }
        if ((m = /^foreach\s+(\w+)\s*\(([^)]*)\)/.exec(t))) {
          const body = parseBlock([/^end\b/]);
          i++;
          const words = shellWords(m[2]!);
          const iter: Expr = words.length === 1 && words[0]!.startsWith("$")
            ? shellArgExpr(words[0]!, known, "tcsh", losses)
            : { kind: "array", items: words
                .map((w) => shellArgExpr(w, known, "tcsh", losses)) };
          known.add(m[1]!);
          out.push({ kind: "forEach", name: m[1]!, iter, body });
          continue;
        }
        if ((m = /^if\s*\((.+)\)\s*then\s*$/.exec(t))) {
          const cond = tcshCond(m[1]!);
          const thenBody = parseBlock([/^else\b/, /^endif\b/]);
          let elseBody: Stmt[] | undefined;
          const elseLine = ls[i]?.trim() ?? "";
          const elseIf = /^else\s+if\s*\((.+)\)\s*then\s*$/.exec(elseLine);
          if (elseIf) {
            ls[i] = `if (${elseIf[1]}) then`;
            losses.t1("tcsh/else-if", "else if chain lowered to nested if");
            elseBody = parseBlock([], 1);
            // nested if consumed the shared endif
            out.push({ kind: "if", cond, then: thenBody,
              ...(elseBody.length ? { else: elseBody } : {}) });
            continue;
          }
          if (/^else\b/.test(elseLine)) {
            i++;
            elseBody = parseBlock([/^endif\b/]);
          }
          i++;
          out.push({ kind: "if", cond, then: thenBody,
            ...(elseBody?.length ? { else: elseBody } : {}) });
          continue;
        }
        if ((m = /^if\s*\((.+)\)\s+(.+)$/.exec(t))) {
          // single-line: if ($x == 1) echo one
          const saved = ls.splice(0, ls.length);
          const savedI = i;
          ls.splice(0, ls.length, m[2]!);
          i = 0;
          const body = parseBlock([]);
          ls.splice(0, ls.length, ...saved);
          i = savedI;
          out.push({ kind: "if", cond: tcshCond(m[1]!), then: body });
          continue;
        }
        if ((m = /^while\s*\((.+)\)\s*$/.exec(t))) {
          const body = parseBlock([/^end\b/]);
          i++;
          out.push({ kind: "while", cond: tcshCond(m[1]!), body });
          continue;
        }
        if ((m = /^switch\s*\(\s*(\$\w+|\w+)\s*\)\s*$/.exec(t))) {
          const subject = shellArgExpr(
            m[1]!.startsWith("$") ? m[1]! : "$" + m[1]!,
            known, "tcsh", losses);
          const cases: { cond: Expr | null; body: Stmt[] }[] = [];
          while (i < ls.length) {
            const head = ls[i]!.trim();
            if (/^endsw\b/.test(head)) { i++; break; }
            const cm = /^(?:case\s+(.+):|default\s*:)\s*$/.exec(head);
            if (!cm) { i++; continue; }
            i++;
            const body = parseBlock(
              [/^case\b/, /^default\b/, /^endsw\b/, /^breaksw\b/]);
            if (/^breaksw\b/.test(ls[i]?.trim() ?? "")) i++;
            const pat = cm[1]?.replace(/^['"]|['"]$/g, "");
            let cond: Expr | null = null;
            if (pat !== undefined) {
              if (/[*?\[]/.test(pat)) {
                const core = pat.replace(/^\*/, "").replace(/\*$/, "");
                const method = pat.startsWith("*") && pat.endsWith("*") &&
                      pat.length > 1 ? "contains"
                  : pat.endsWith("*") ? "startsWith"
                  : pat.startsWith("*") ? "endsWith" : null;
                if (method && !/[*?[\]]/.test(core)) {
                  losses.t1("tcsh/switch-glob",
                    `switch glob pattern ${pat} lowered to ${method}()`);
                  cond = { kind: "call",
                    callee: { kind: "member", object: subject, name: method },
                    args: [{ kind: "string", value: core }] };
                } else {
                  losses.t2("tcsh/switch-glob",
                    `switch glob pattern ${pat} is native-only`);
                  cond = { kind: "bool", value: false };
                }
              } else
                cond = { kind: "binary", op: "==", left: subject,
                  right: { kind: "string", value: pat } };
            }
            cases.push({ cond, body });
          }
          losses.t1("tcsh/switch", "switch/endsw lowered to an if/else chain");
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
        if ((m = /^repeat\s+(\d+)\s+(.+)$/.exec(t))) {
          const saved = ls.splice(0, ls.length);
          const savedI = i;
          ls.splice(0, ls.length, m[2]!);
          i = 0;
          const body = parseBlock([]);
          ls.splice(0, ls.length, ...saved);
          i = savedI;
          losses.t1("tcsh/repeat", "repeat lowered to a range loop");
          out.push({ kind: "forRange", name: "i",
            from: { kind: "int", value: 0 },
            to: { kind: "int", value: parseInt(m[1]!, 10) },
            body });
          continue;
        }
        if (/^(alias|goto|onintr)\b/.test(t) || /^[A-Za-z_]\w*:\s*$/.test(t)) {
          const kw = /^[A-Za-z_]\w*:\s*$/.test(t)
            ? "goto" : t.split(/\s/)[0]!;
          losses.t2(`tcsh/${kw}`,
            `${kw} is native-only in this subset`);
          out.push({ kind: "native", source: t, lang: "tcsh" });
          continue;
        }
        if (t === "break" || t === "breaksw") {
          out.push({ kind: "break" });
          continue;
        }
        if (t === "continue") {
          out.push({ kind: "continue" });
          continue;
        }
        if ((m = /^exit(?:\s+(\d+))?\s*$/.exec(t))) {
          out.push({ kind: "return",
            ...(m[1] ? { value: { kind: "int",
              value: parseInt(m[1], 10) } as Expr } : {}) });
          continue;
        }
        if (t.startsWith("@")) {
          const am = /^@\s*(\w+)\s*(\+\+|--|\+=|-=|=)\s*(.*)$/.exec(t);
          if (am) {
            known.add(am[1]!);
            if (am[2] === "++" || am[2] === "--")
              out.push({ kind: "assign",
                target: { kind: "name", name: am[1]! },
                op: am[2] === "++" ? "+=" : "-=",
                value: { kind: "int", value: 1 } });
            else {
              let value: Expr;
              try {
                value = shellArithExpr(am[3]!.replace(/\$/g, ""));
              } catch {
                losses.t2("tcsh/arithmetic",
                  `@ expression outside subset: ${am[3]}`);
                out.push({ kind: "native", source: t, lang: "tcsh" });
                continue;
              }
              out.push({ kind: "assign",
                target: { kind: "name", name: am[1]! },
                op: am[2]!, value });
            }
            continue;
          }
          losses.t2("tcsh/arithmetic",
            `@ form outside subset: ${t.slice(0, 60)}`);
          out.push({ kind: "native", source: t, lang: "tcsh" });
          continue;
        }
        const stmt = shellCommandStmt(t, "tcsh", known, losses);
        if (stmt) out.push(stmt);
      }
      return out;
    };
    const top = parseBlock([]);
    if (top.length)
      decls.push({ kind: "fn", name: "main", params: [], body: top });
    return decls;
  },
  (decls, losses) => {
    const out: string[] = [];
    const stmt = (s: Stmt, depth: number): string[] => {
      const pad = "  ".repeat(depth);
      switch (s.kind) {
        case "comment": return [`${pad}# ${s.text}`];
        case "let": case "assign": {
          if (s.kind === "assign" && s.target.kind === "index") {
            losses.t2("tcsh/assign",
              "index assignment has no tcsh form in this subset");
            return [`${pad}# slop T2 assign`];
          }
          const name = s.kind === "let" ? s.name
            : s.target.kind === "name" ? s.target.name : "x";
          const value = s.kind === "let" ? s.init : s.value;
          if (value?.kind === "array")
            return [`${pad}set ${name} = (${value.items
              .map((x) => exprToShell(x, "tcsh", losses)).join(" ")})`];
          if (value?.kind === "binary" &&
              ["+", "-", "*", "/", "%"].includes(value.op)) {
            const arith = (e: Expr): string => e.kind === "binary"
              ? `${arith(e.left)} ${e.op} ${arith(e.right)}`
              : exprToShell(e, "tcsh", losses);
            return [`${pad}@ ${name} = ${arith(value)}`];
          }
          if (s.kind === "assign" && s.op !== "=") {
            if (value && (value.kind === "int" || value.kind === "float" ||
                value.kind === "binary" || value.kind === "name") &&
                s.op !== "+=")
              return [`${pad}@ ${name} = $${name} ${s.op[0]} ${exprToShell(value, "tcsh", losses)}`];
            if (s.op === "+=" && value?.kind === "int")
              return [`${pad}@ ${name} = $${name} + ${value.value}`];
            if (s.op === "+=")
              return [`${pad}set ${name} = "$${name}${value?.kind === "string" ? value.value : value?.kind === "name" ? "$" + value.name : ""}"`];
            return [`${pad}@ ${name} = $${name} ${s.op[0]} ${value ? exprToShell(value, "tcsh", losses) : "0"}`];
          }
          return [`${pad}set ${name} = ${value ? exprToShell(value, "tcsh", losses) : '""'}`];
        }
        case "return":
          return [`${pad}exit ${s.value ? exprToShell(s.value, "tcsh", losses) : "0"}`];
        case "break": case "continue": return [`${pad}${s.kind}`];
        case "expr": return [`${pad}${exprToShell(s.expr, "tcsh", losses)}`];
        case "if": {
          const cond = (e: Expr): string => e.kind === "binary" &&
              ["==", "!=", "<", "<=", ">", ">="].includes(e.op)
            ? `${exprToShell(e.left, "tcsh", losses)} ${e.op} ${exprToShell(e.right, "tcsh", losses)}`
            : e.kind === "binary" && (e.op === "&&" || e.op === "||")
              ? `${cond(e.left)} ${e.op} ${cond(e.right)}`
            : e.kind === "unary" && e.op === "!"
              ? `! (${cond(e.expr)})`
            : exprToShell(e, "tcsh", losses);
          const lines = [`${pad}if (${cond(s.cond)}) then`,
            ...s.then.flatMap((x) => stmt(x, depth + 1))];
          let elseBody = s.else;
          while (elseBody?.length === 1 && elseBody[0]!.kind === "if") {
            const inner = elseBody[0] as Extract<Stmt, { kind: "if" }>;
            lines.push(`${pad}else if (${cond(inner.cond)}) then`,
              ...inner.then.flatMap((x) => stmt(x, depth + 1)));
            elseBody = inner.else;
          }
          if (elseBody?.length)
            lines.push(`${pad}else`,
              ...elseBody.flatMap((x) => stmt(x, depth + 1)));
          lines.push(`${pad}endif`);
          return lines;
        }
        case "while": {
          const cond = s.cond.kind === "binary"
            ? `${exprToShell(s.cond.left, "tcsh", losses)} ${s.cond.op} ${exprToShell(s.cond.right, "tcsh", losses)}`
            : exprToShell(s.cond, "tcsh", losses);
          return [`${pad}while (${cond})`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}end`];
        }
        case "forEach": {
          if (s.keyName)
            losses.t1("tcsh/foreach-key",
              "forEach key/index binding dropped; tcsh iterates values");
          const iter = s.iter.kind === "array"
            ? s.iter.items.map((x) => exprToShell(x, "tcsh", losses)).join(" ")
            : exprToShell(s.iter, "tcsh", losses);
          return [`${pad}foreach ${s.name} (${iter})`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}end`];
        }
        case "forRange":
          losses.t1("tcsh/for-range", "range loop bridged as while loop");
          return [
            ...stmt({ kind: "let", name: s.name, mutable: true,
              init: s.from }, depth),
            ...stmt({ kind: "while",
              cond: { kind: "binary", op: s.inclusive ? "<=" : "<",
                left: { kind: "name", name: s.name }, right: s.to },
              body: s.body }, depth).slice(0, -1),
            `${pad}  @ ${s.name} = $${s.name} + 1`,
            `${pad}end`];
        case "forC": case "try": case "throw":
          losses.t2(`tcsh/${s.kind}`, `${s.kind} has no tcsh form`);
          return [`${pad}# slop T2 ${s.kind}`];
        case "native":
          if (s.lang === "tcsh") return [pad + s.source];
          losses.t2(`native/${s.lang}`, `native ${s.lang} cannot emit as tcsh`);
          return [`${pad}# slop T2 native ${s.lang}`];
      }
    };
    for (const d of decls) {
      if (d.kind === "fn" && (d.name === "main" || d.name === "_main")) {
        out.push(...d.body.flatMap((s) => stmt(s, 0)));
      } else if (d.kind === "fn") {
        losses.t2("tcsh/fn",
          `tcsh has no functions; ${d.name} body emitted inline`);
        out.push(`# ${d.name}`, ...d.body.flatMap((s) => stmt(s, 0)));
      } else if (d.kind === "comment") out.push(`# ${d.text}`);
      else if (d.kind === "const")
        out.push(...stmt({ kind: "let", name: d.name, mutable: false,
          init: d.value }, 0));
      else if (d.kind === "native" && d.lang === "tcsh") out.push(d.source);
      else {
        losses.t2(`tcsh/${d.kind}`, `${d.kind} decl has no tcsh form`);
        out.push(`# slop T2 ${d.kind}`);
      }
    }
    return out.join("\n") + "\n";
  });

// ---- Batch / cmd.exe ---------------------------------------------------------
// @echo off, REM comments, set VAR=value, echo, call prog args,
// if exist/defined/errorlevel T2, goto/labels T2, %VAR% interpolation.
export const batch = declPreset("lang/batch", "Batch / cmd.exe",
  ["bat", "cmd"], SHELL_SEM,
  (src, losses) => {
    const decls: Decl[] = [];
    const top: Stmt[] = [];
    const known = new Set<string>();
    const noteB = once(losses);
    const allLines = lines(src);
    let bi = 0;
    // %VAR% / %VAR:~off,len% / %VAR:a=b% / %1 value forms
    const batchValue = (text: string): Expr => {
      let m: RegExpExecArray | null;
      if ((m = /^%([A-Za-z_]\w*):~(-?\d+)(?:,(-?\d+))?%$/.exec(text))) {
        losses.t1("batch/substring", "%VAR:~off,len% lowered to slice()");
        const off = parseInt(m[2]!, 10);
        return { kind: "call", callee: { kind: "name", name: "slice" },
          args: [{ kind: "name", name: m[1]! }, { kind: "int", value: off },
            m[3] !== undefined
              ? { kind: "int", value: off + parseInt(m[3], 10) }
              : { kind: "null" }] };
      }
      if ((m = /^%([A-Za-z_]\w*):([^=]+)=([^%]*)%$/.exec(text))) {
        losses.t1("batch/replace", "%VAR:a=b% lowered to replaceAll()");
        return { kind: "call",
          callee: { kind: "member", object: { kind: "name", name: m[1]! },
            name: "replaceAll" },
          args: [{ kind: "string", value: m[2]! },
            { kind: "string", value: m[3]! }] };
      }
      if ((m = /^%([A-Za-z_]\w*)%$/.exec(text)))
        return { kind: "name", name: m[1]! };
      if ((m = /^%([1-9])$/.exec(text)))
        return { kind: "name", name: `arg${m[1]}` };
      if (text.includes("%") || /![A-Za-z_]\w*!/.test(text)) {
        const parts: (string | Expr)[] = [];
        const re = /%%([A-Za-z])|%~([a-zA-Z]*)([0-9])|%\*|%([A-Za-z_]\w*)%|%([1-9])|!([A-Za-z_]\w*)!/g;
        let last = 0, vm: RegExpExecArray | null;
        while ((vm = re.exec(text))) {
          if (vm.index > last) parts.push(text.slice(last, vm.index));
          if (vm[1]) parts.push({ kind: "name", name: vm[1] });
          else if (vm[3] !== undefined) {
            if (vm[2]) {
              losses.t2("batch/arg-modifier",
                `%~${vm[2]}${vm[3]} path modifier is native-only in this subset`);
              parts.push({ kind: "string", value: vm[0] });
            } else {
              noteB("T1", "batch/arg-modifier",
                "%~1 lowered to arg1 (quote stripping not modelled)");
              parts.push({ kind: "name", name: `arg${vm[3]}` });
            }
          } else if (vm[0] === "%*") {
            noteB("T1", "batch/args-all", "%* lowered to args");
            parts.push({ kind: "name", name: "args" });
          } else if (vm[4]) {
            if (["CD", "DATE", "TIME", "RANDOM", "ERRORLEVEL"]
                .includes(vm[4])) {
              noteB("T1", "batch/dynamic-var",
                `%${vm[4]}% dynamic variable lowered to a plain name`);
              parts.push({ kind: "name", name: vm[4].toLowerCase() });
            } else parts.push({ kind: "name", name: vm[4] });
          } else if (vm[5]) parts.push({ kind: "name", name: `arg${vm[5]}` });
          else if (vm[6]) {
            noteB("T1", "batch/delayed-expansion",
              "!VAR! delayed expansion lowered to a plain variable");
            parts.push({ kind: "name", name: vm[6] });
          }
          last = vm.index + vm[0].length;
        }
        if (last < text.length) parts.push(text.slice(last));
        if (parts.length === 1 && typeof parts[0] !== "string")
          return parts[0]!;
        if (parts.every((x) => typeof x === "string"))
          return { kind: "string", value: parts.join("") };
        return { kind: "interp", parts };
      }
      return { kind: "string", value: text };
    };
    const parseBatch = (inBlock: boolean): Stmt[] => {
      const out: Stmt[] = [];
      while (bi < allLines.length) {
        const t = allLines[bi]!.trim().replace(/^@/, "");
        if (inBlock && (t === ")" || /^\)\s*else\s*\($/i.test(t)))
          return out;
        bi++;
        if (!t) continue;
      let m: RegExpExecArray | null;
      if (/^rem\b/i.test(t)) {
        out.push({ kind: "comment", text: t.replace(/^rem\s*/i, "") });
        continue;
      }
      if (/^echo\s+off$/i.test(t) || /^echo\s+on$/i.test(t)) {
        losses.t1("batch/echo-mode", `${t} is console state; dropped`);
        continue;
      }
      if (/^set\s+\/p\b/i.test(t)) {
        losses.t2("batch/set-prompt",
          "set /p interactive prompt input is native-only in this subset");
        out.push({ kind: "native", source: t, lang: "batch" });
        continue;
      }
      if (/^(setlocal|endlocal)\b/i.test(t)) {
        losses.t1("batch/setlocal",
          `${t.split(/\s/)[0]} environment scoping dropped, not modelled`);
        continue;
      }
      if (/^shift\b/i.test(t)) {
        losses.t2("batch/shift",
          "shift renumbers %1.. arguments; native-only in this subset");
        out.push({ kind: "native", source: t, lang: "batch" });
        continue;
      }
      if ((m = /^set\s+(\/a\s+)?([A-Za-z_]\w*)(\+?=|-=|\*=)(.*)$/i.exec(t))) {
        const isNew = !known.has(m[2]!);
        known.add(m[2]!);
        // set /a is arithmetic (bare names are variables); plain set is text
        let value: Expr;
        if (m[1]) {
          try { value = shellArithExpr(m[4]!.trim()); }
          catch {
            losses.t2("batch/set-a", `set /a expression outside subset: ${m[4]}`);
            out.push({ kind: "native", source: t, lang: "batch" });
            continue;
          }
        } else value = batchValue(m[4]!);
        if (m[3] !== "=") {
          out.push({ kind: "assign", target: { kind: "name", name: m[2]! },
            op: m[3]!, value });
          continue;
        }
        m = [m[0], m[2]!, m[4]!] as unknown as RegExpExecArray;
        out.push(isNew
          ? { kind: "let", name: m[1]!, mutable: true, init: value }
          : { kind: "assign", target: { kind: "name", name: m[1]! },
              op: "=", value });
        continue;
      }
      if (/^(goto|call\s+:|:)/i.test(t)) {
        losses.t2("batch/goto",
          "goto/labels are unstructured control flow; refused");
        out.push({ kind: "native", source: t, lang: "batch" });
        continue;
      }
      if ((m = /^for\s+(\/L\s+)?%%([A-Za-z])\s+in\s+\(([^)]*)\)\s+do\s+(.+)$/i.exec(t))) {
        const varName = m[2]!;
        const bodySrc = m[4]!.replace(new RegExp(`%%${varName}`, "g"),
          `%${varName}%`);
        let body: Stmt[] = [];
        if (bodySrc.trim() === "(") {
          body = parseBatch(true);
          bi++; // closing )
          // loop variable references were %%f; rewrite %f% names already
          // handled because echo interp reads %f% as name f
        }
        const isBlock = bodySrc.trim() === "(";
        const echoM = isBlock ? null : /^echo(?:\s+(.*))?$/i.exec(bodySrc);
        if (isBlock) {
          // body already parsed above
        } else if (echoM) {
          const text = echoM[1] ?? "";
          const parts: (string | Expr)[] = [];
          const re = /%([A-Za-z_]\w*)%/g;
          let last = 0, vm: RegExpExecArray | null;
          while ((vm = re.exec(text))) {
            if (vm.index > last) parts.push(text.slice(last, vm.index));
            parts.push({ kind: "name", name: vm[1]! });
            last = vm.index + vm[0].length;
          }
          if (last < text.length) parts.push(text.slice(last));
          body.push({ kind: "expr", expr: { kind: "call",
            callee: { kind: "name", name: "print" },
            args: parts.length === 1 && typeof parts[0] === "string"
              ? [{ kind: "string", value: parts[0] }]
              : parts.length ? [{ kind: "interp", parts }] : [] } });
        } else {
          const st = shellCommandStmt(
            bodySrc.replace(new RegExp(`%${varName}%`, "g"), `$${varName}`),
            "batch", known, losses);
          if (st) body.push(st);
        }
        if (m[1]) { // for /L %%i in (start,step,end)
          const nums = m[3]!.split(",").map((x) => parseInt(x.trim(), 10));
          if (nums.length === 3 && nums.every((n) => Number.isFinite(n)) &&
              nums[1] === 1)
            out.push({ kind: "forRange", name: varName,
              from: { kind: "int", value: nums[0]! },
              to: { kind: "int", value: nums[2]! }, inclusive: true, body });
          else {
            losses.t2("batch/for",
              `for /L range (${m[3]}) with step != 1 not in subset`);
            out.push({ kind: "native", source: t, lang: "batch" });
          }
        } else if (/[*?]/.test(m[3]!)) {
          losses.t2("batch/for-glob",
            `for set (${m[3]}) glob expansion is native-only in this subset`);
          out.push({ kind: "native", source: t, lang: "batch" });
        } else {
          out.push({ kind: "forEach", name: varName,
            iter: { kind: "array", items: m[3]!.trim().split(/\s+/)
              .filter(Boolean).map((w) => batchValue(w)) },
            body });
        }
        continue;
      }
      if ((m = /^if\s+(not\s+)?(defined|exist|errorlevel)\s+(\S+)(?:\s+(.+))?$/i.exec(t))) {
        const neg = !!m[1];
        const kind = m[2]!.toLowerCase();
        if (kind !== "defined") {
          losses.t2(`batch/${kind}`,
            `if ${kind} (filesystem/exit-code state) is native-only in this subset`);
          out.push({ kind: "native", source: t, lang: "batch" });
          continue;
        }
        losses.t1("batch/defined", "if defined lowered to a null check");
        let cond: Expr = { kind: "binary", op: "!=",
          left: { kind: "name", name: m[3]! }, right: { kind: "null" } };
        if (neg) cond = { kind: "unary", op: "!", expr: cond };
        const inner = (m[4] ?? "").trim();
        let body: Stmt[];
        let elseBody: Stmt[] | undefined;
        if (inner === "(") {
          body = parseBatch(true);
          const stop = allLines[bi]?.trim() ?? "";
          bi++;
          if (/^\)\s*else\s*\($/i.test(stop)) {
            elseBody = parseBatch(true);
            bi++;
          }
        } else {
          const echoM = /^echo(?:\s+(.*))?$/i.exec(inner);
          body = echoM
            ? [{ kind: "expr", expr: { kind: "call",
                callee: { kind: "name", name: "print" },
                args: echoM[1] ? [batchValue(echoM[1])] : [] } }]
            : [shellCommandStmt(inner, "batch", known, losses)]
                .filter((x): x is Stmt => x !== null);
        }
        out.push({ kind: "if", cond, then: body,
          ...(elseBody?.length ? { else: elseBody } : {}) });
        continue;
      }
      if ((m = /^if\s+(\/i\s+)?(?:not\s+)?"?%?([A-Za-z_]\w*)%?"?\s*(EQU|NEQ|LSS|LEQ|GTR|GEQ|==)\s*"?([^"\s]+)"?\s+(.+)$/i.exec(t))) {
        if (m[1])
          losses.t1("batch/if-i",
            "if /i case-insensitive comparison lowered to ==");
        m = [m[0], m[2]!, m[3]!, m[4]!, m[5]!] as unknown as RegExpExecArray;
        const ops: Record<string, string> = { EQU: "==", NEQ: "!=", LSS: "<",
          LEQ: "<=", GTR: ">", GEQ: ">=", "==": "==" };
        const neg = /^if\s+not\b/i.test(t);
        let cond: Expr = { kind: "binary", op: ops[m[2]!.toUpperCase()]!,
          left: { kind: "name", name: m[1]! },
          right: /^-?\d+$/.test(m[3]!) ? { kind: "int", value: parseInt(m[3]!, 10) }
            : /^%[A-Za-z_]\w*%$/.test(m[3]!)
              ? { kind: "name", name: m[3]!.slice(1, -1) }
            : { kind: "string", value: m[3]! } };
        if (neg) cond = { kind: "unary", op: "!", expr: cond };
        const inner = m[4]!.trim();
        let body: Stmt[];
        let elseBody: Stmt[] | undefined;
        if (inner === "(") {
          body = parseBatch(true);
          const stop = allLines[bi]?.trim() ?? "";
          bi++;
          if (/^\)\s*else\s*\($/i.test(stop)) {
            elseBody = parseBatch(true);
            bi++;
          }
        } else {
          const echoM = /^echo(?:\s+(.*))?$/i.exec(inner);
          body = echoM
            ? [{ kind: "expr", expr: { kind: "call",
                callee: { kind: "name", name: "print" },
                args: echoM[1] ? [batchValue(echoM[1])] : [] } }]
            : [shellCommandStmt(inner, "batch", known, losses)]
                .filter((x): x is Stmt => x !== null);
        }
        out.push({ kind: "if", cond, then: body,
          ...(elseBody?.length ? { else: elseBody } : {}) });
        continue;
      }
      if (/^for\s+\/([a-z])\b/i.test(t)) {
        const flag = /^for\s+\/([a-z])\b/i.exec(t)![1]!.toLowerCase();
        losses.t2(`batch/for-${flag}`,
          `for /${flag} is native-only in this subset`);
        out.push({ kind: "native", source: t, lang: "batch" });
        continue;
      }
      if (/^if\b/i.test(t) || /^for\b/i.test(t)) {
        losses.t2(`batch/${t.split(/\s/)[0]!.toLowerCase()}`,
          `${t.split(/\s/)[0]} blocks are native-only in this subset`);
        out.push({ kind: "native", source: t, lang: "batch" });
        continue;
      }
      if (/^echo[.:;]\s*$/.test(t)) {
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" },
          args: [{ kind: "string", value: "" }] } });
        continue;
      }
      if ((m = /^echo(?:\s+(.*))?$/i.exec(t))) {
        const text = m[1] ?? "";
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" },
          args: text ? [batchValue(text)] : [] } });
        continue;
      }
      if ((m = /^exit(?:\s+\/b)?(?:\s+(\d+))?$/i.exec(t))) {
        out.push({ kind: "return",
          ...(m[1] ? { value: { kind: "int", value: parseInt(m[1], 10) } as Expr } : {}) });
        continue;
      }
      const stmt = shellCommandStmt(t.replace(/^call\s+/i, ""),
        "batch", known, losses);
      if (stmt) out.push(stmt);
      }
      return out;
    };
    top.push(...parseBatch(false));
    if (top.length)
      decls.push({ kind: "fn", name: "main", params: [], body: top });
    return decls;
  },
  (decls, losses) => {
    const out = ["@echo off"];
    const arg = (e: Expr): string => {
      switch (e.kind) {
        case "string": return e.value;
        case "name": return `%${e.name}%`;
        case "int": case "float": return String(e.value);
        case "interp":
          return e.parts.map((p) => typeof p === "string" ? p
            : p.kind === "name" ? `%${p.name}%` : arg(p)).join("");
        case "bool": return e.value ? "true" : "false";
        case "binary": {
          // constant-fold literal arithmetic (range ends etc.)
          const fold = (x: Expr): number | null =>
            x.kind === "int" || x.kind === "float" ? x.value
            : x.kind === "binary" ? (() => {
                const l = fold(x.left), r = fold(x.right);
                if (l === null || r === null) return null;
                return x.op === "+" ? l + r : x.op === "-" ? l - r
                  : x.op === "*" ? l * r : x.op === "/" && r !== 0 ? l / r
                  : null; })()
            : null;
          const v = fold(e);
          if (v !== null) return String(v);
          losses.t2("batch/expr",
            "binary expression has no batch value form (set /a needed)");
          return "";
        }
        case "call": {
          if (e.callee.kind === "name" && e.callee.name === "slice" &&
              e.args[0]?.kind === "name" && e.args[1]?.kind === "int") {
            const to = e.args[2];
            return to?.kind === "int"
              ? `%${e.args[0].name}:~${e.args[1].value},${to.value - e.args[1].value}%`
              : `%${e.args[0].name}:~${e.args[1].value}%`;
          }
          if (e.callee.kind === "member" &&
              ["replaceAll", "replace"].includes(e.callee.name) &&
              e.callee.object.kind === "name" &&
              e.args[0]?.kind === "string" && e.args[1]?.kind === "string")
            return `%${e.callee.object.name}:${e.args[0].value}=${e.args[1].value}%`;
          losses.t2("batch/expr",
            "call expression has no batch value form (set /a / call capture needed)");
          return "";
        }
        case "unary": case "ternary":
          losses.t2("batch/expr",
            `${e.kind} expression has no batch value form (set /a / call capture needed)`);
          return "";
        default:
          losses.t2("batch/expr", `${e.kind} expression has no batch form`);
          return "";
      }
    };
    const stmt = (s: Stmt): string[] => {
      switch (s.kind) {
        case "comment": return [`REM ${s.text}`];
        case "let":
          if (s.init?.kind === "binary" || s.init?.kind === "unary") {
            const arith = (e: Expr): string => e.kind === "name" ? e.name
              : e.kind === "binary" ? `${arith(e.left)} ${e.op === "==" ? "==" : e.op} ${arith(e.right)}`
              : e.kind === "unary" ? `${e.op}${arith(e.expr)}` : arg(e);
            return [`set /a ${s.name}=${arith(s.init)}`];
          }
          return [`set ${s.name}=${s.init ? arg(s.init) : ""}`];
        case "assign": {
          const name = s.target.kind === "name" ? s.target.name : "x";
          if (s.op !== "=")
            return [`set /a ${name}${s.op}${arg(s.value)}`];
          return [`set ${name}=${arg(s.value)}`];
        }
        case "forRange": {
          const to = s.inclusive ? arg(s.to)
            : s.to.kind === "int" ? String(s.to.value - 1) : arg(s.to);
          if (!s.inclusive && s.to.kind !== "int")
            losses.t1("batch/for-range",
              "exclusive range end bridged as inclusive (non-literal end)");
          return [`for /L %%${s.name[0]} in (${arg(s.from)},1,${to}) do (`,
            ...s.body.flatMap(stmt).map((l) => "  " +
              l.replaceAll(`%${s.name}%`, `%%${s.name[0]}`)), ")"];
        }
        case "forEach": {
          if (s.iter.kind !== "array")
            losses.t1("batch/for-items",
              "for over a non-literal set bridged as a single item");
          const items = s.iter.kind === "array"
            ? s.iter.items.map(arg).join(" ") : arg(s.iter);
          return [`for %%${s.name[0]} in (${items}) do (`,
            ...s.body.flatMap(stmt).map((l) => "  " +
              l.replaceAll(`%${s.name}%`, `%%${s.name[0]}`)), ")"];
        }
        case "if": {
          const c = s.cond;
          const definedName = c.kind === "binary" && c.op === "!=" &&
              c.left.kind === "name" && c.right.kind === "null"
            ? c.left.name
            : c.kind === "unary" && c.expr.kind === "binary" &&
              c.expr.op === "!=" && c.expr.left.kind === "name" &&
              c.expr.right.kind === "null" ? null : undefined;
          if (definedName !== undefined) {
            const cond = definedName
              ? `if defined ${definedName} (`
              : `if not defined ${(c as { expr: { left: { name: string } } }).expr.left.name} (`;
            return [cond, ...s.then.flatMap(stmt).map((l) => "  " + l),
              ...(s.else?.length
                ? [") else (", ...s.else.flatMap(stmt).map((l) => "  " + l)]
                : []), ")"];
          }
          if (c.kind === "binary" && (c.op === "==" || c.op === "!=")) {
            const cond = `if ${c.op === "!=" ? "not " : ""}` +
              `"${arg(c.left)}"=="${arg(c.right)}" (`;
            return [cond, ...s.then.flatMap(stmt).map((l) => "  " + l),
              ...(s.else?.length
                ? [") else (", ...s.else.flatMap(stmt).map((l) => "  " + l)]
                : []), ")"];
          }
          if (c.kind === "binary" &&
              ["<", "<=", ">", ">="].includes(c.op)) {
            const word = { "<": "LSS", "<=": "LEQ", ">": "GTR", ">=": "GEQ" }[c.op]!;
            const cond = `if ${arg(c.left)} ${word} ${arg(c.right)} (`;
            return [cond, ...s.then.flatMap(stmt).map((l) => "  " + l),
              ...(s.else?.length
                ? [") else (", ...s.else.flatMap(stmt).map((l) => "  " + l)]
                : []), ")"];
          }
          losses.t2("batch/if",
            "batch if needs a comparison condition in this subset");
          return ["REM slop T2 if"];
        }
        case "break": case "continue":
          losses.t2(`batch/${s.kind}`,
            `batch has no ${s.kind} outside goto labels; refused`);
          return [`REM slop T2 ${s.kind}`];
        case "return":
          return [`exit /b ${s.value ? arg(s.value) : "0"}`];
        case "expr": {
          const e = s.expr;
          if (e.kind === "call" && e.callee.kind === "name") {
            if (e.callee.name === "print")
              return [`echo ${e.args.map(arg).join(" ")}`.trimEnd()];
            return [`${e.callee.name.replace(/_/g, "-")}` +
              (e.args.length ? " " + e.args.map(arg).join(" ") : "")];
          }
          losses.t2("batch/expr", "expression statement has no batch form");
          return ["REM slop T2 expr"];
        }
        case "native":
          if (s.lang === "batch") return [s.source];
          losses.t2(`native/${s.lang}`, `native ${s.lang} cannot emit as batch`);
          return [`REM slop T2 native ${s.lang}`];
        default:
          losses.t2(`batch/${s.kind}`, `${s.kind} has no batch subset form`);
          return [`REM slop T2 ${s.kind}`];
      }
    };
    for (const d of decls) {
      if (d.kind === "fn" && (d.name === "main" || d.name === "_main"))
        out.push(...d.body.flatMap(stmt));
      else if (d.kind === "fn") {
        losses.t2("batch/fn",
          `batch subroutines are labels; fn ${d.name} body emitted inline`);
        out.push(`REM ${d.name}`, ...d.body.flatMap(stmt));
      } else if (d.kind === "comment") out.push(`REM ${d.text}`);
      else if (d.kind === "const")
        out.push(...stmt({ kind: "let", name: d.name, mutable: false,
          init: d.value }));
      else if (d.kind === "native" && d.lang === "batch") out.push(d.source);
      else {
        losses.t2(`batch/${d.kind}`, `${d.kind} decl has no batch form`);
        out.push(`REM slop T2 ${d.kind}`);
      }
    }
    return out.join("\r\n") + "\r\n";
  });

// ---- Expect (Tcl) ------------------------------------------------------------
// Real Tcl word grammar: braced words are literal (no substitution),
// quoted/bare words substitute $var, $arr(key), [command] and backslash
// escapes; commands end at newline/; outside braces/brackets/quotes.
// Subset: proc (defaults/args), set/append/lappend/incr/lset/lassign,
// if/elseif/else, while, for, foreach, switch (-exact/-glob, fallthrough),
// catch, try/finally/on-error, spawn/send/puts flags, single-pattern and
// pattern-action block expect/interact (lowered to pattern + lambda args,
// timeout/eof/default as bare names, -re/-glob/-exact/-nocase as wrapper
// calls), [expr] with Tcl operators/functions, list/string/dict basics.
// Script-taking or aliasing commands (eval/uplevel/namespace/apply/lmap/
// vwait/after-script/scan/regsub-vars...) refuse T2 by name; unknown
// commands stay generic calls with substituted args, never dropped.
export const expect = declPreset("lang/expect", "Expect", ["exp"],
  { intOverflow: "bigint", division: "trunc", truthiness: "c-like",
    null: "none", string: "utf8", async: "none", memory: "gc" },
  (src, losses) => {
    const note = once(losses);
    const decls: Decl[] = [];
    type W = { k: "braced" | "quoted" | "bare"; text: string };
    type Cmd = { words: W[] } | { comment: string };
    const wordRaw = (w: W): string =>
      w.k === "braced" ? `{${w.text}}` : w.k === "quoted" ? `"${w.text}"` : w.text;
    // Tcl: backslash-newline + leading whitespace -> one space, everywhere
    // (but \\ at EOL is an escaped backslash, then a real newline).
    const joined = src.replace(/\r\n?/g, "\n")
      .replace(/(^|[^\\])((?:\\\\)*)\\\n[ \t]*/g, "$1$2 ");
    // ---- word scanner -------------------------------------------------
    const scanWord = (s: string, start: number, listMode = false): [W, number] => {
      const isSep = (c: string) => listMode ? /\s/.test(c) : /[\s;]/.test(c);
      let i = start;
      const segs: W[] = [];
      while (i < s.length) {
        const c = s[i]!;
        if (segs.length && isSep(c)) break;
        if (c === "{" && !segs.length) {
          let depth = 1, j = i + 1;
          while (j < s.length && depth > 0) {
            if (s[j] === "\\") { j += 2; continue; }
            if (s[j] === "{") depth++;
            else if (s[j] === "}") { depth--; if (!depth) break; }
            j++;
          }
          if (depth) throw new Error("unterminated braced word");
          segs.push({ k: "braced", text: s.slice(i + 1, j) });
          i = j + 1;
        } else if (c === '"' && !segs.length) {
          let j = i + 1;
          while (j < s.length && s[j] !== '"') {
            if (s[j] === "\\") j++;
            j++;
          }
          if (j >= s.length) throw new Error("unterminated quoted word");
          segs.push({ k: "quoted", text: s.slice(i + 1, j) });
          i = j + 1;
        } else {
          // bare segment: brackets nest a script (braces/quotes inside
          // shield ]); backslash escapes the next char.
          let j = i, depth = 0;
          while (j < s.length) {
            const ch = s[j]!;
            if (ch === "\\") { j += 2; continue; }
            if (depth === 0 && isSep(ch)) break;
            if (ch === "[") depth++;
            else if (ch === "]" && depth > 0) depth--;
            else if (ch === "{" && depth > 0) {
              let d = 1; j++;
              while (j < s.length && d > 0) {
                if (s[j] === "\\") { j += 2; continue; }
                if (s[j] === "{") d++;
                else if (s[j] === "}") d--;
                j++;
              }
              continue;
            } else if (ch === '"' && depth > 0) {
              j++;
              while (j < s.length && s[j] !== '"') {
                if (s[j] === "\\") j++;
                j++;
              }
            }
            j++;
          }
          if (j === i) break;
          segs.push({ k: "bare", text: s.slice(i, j) });
          i = j;
        }
        // adjacent segment (a{b}c, "a"b) continues the same word
        if (i >= s.length || isSep(s[i]!)) break;
      }
      if (segs.length === 1) return [segs[0]!, i];
      return [{ k: "bare", text: segs.map(wordRaw).join("") }, i];
    };
    const parseCommands = (s: string): Cmd[] => {
      const out: Cmd[] = [];
      let i = 0;
      while (i < s.length) {
        while (i < s.length && /[ \t\n;]/.test(s[i]!)) i++;
        if (i >= s.length) break;
        if (s[i] === "#") {
          let j = s.indexOf("\n", i);
          if (j < 0) j = s.length;
          const text = s.slice(i + 1, j).trim();
          if (!text.startsWith("!")) out.push({ comment: text });
          i = j;
          continue;
        }
        const words: W[] = [];
        while (i < s.length) {
          while (i < s.length && /[ \t]/.test(s[i]!)) i++;
          if (i >= s.length || s[i] === "\n" || s[i] === ";") break;
          const [w, next] = scanWord(s, i);
          if (next === i) break;
          words.push(w);
          i = next;
        }
        if (words.length) out.push({ words });
      }
      return out;
    };
    /** Tcl list elements (whitespace-separated words, no ; separators). */
    const listWords = (s: string): W[] => {
      const out: W[] = [];
      let i = 0;
      while (i < s.length) {
        while (i < s.length && /\s/.test(s[i]!)) i++;
        if (i >= s.length) break;
        const [w, next] = scanWord(s, i, true);
        if (next === i) break;
        out.push(w);
        i = next;
      }
      return out;
    };
    const decodeEscapes = (text: string): string =>
      text.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|.)/gs,
        (_, e: string) => {
          const map: Record<string, string> = { n: "\n", r: "\r", t: "\t",
            a: "\x07", b: "\b", f: "\f", v: "\v", "0": "\0" };
          if (e[0] === "x" || e[0] === "u")
            return String.fromCharCode(parseInt(e.slice(1), 16));
          if (/^[0-7]+$/.test(e))
            return String.fromCharCode(parseInt(e, 8));
          return map[e] ?? e;
        });
    /** Literal text of a word, or null when it substitutes. */
    const wordText = (w: W): string | null => {
      if (w.k === "braced") return w.text;
      if (/(^|[^\\])[$[]/.test(w.text)) return null;
      return decodeEscapes(w.text);
    };
    const sanitize = (name: string): string => {
      const clean = name.replace(/::/g, "_").replace(/[^A-Za-z0-9_]/g, "_");
      if (clean !== name)
        note("T1", "expect/command-name",
          `Tcl name ${name} lowered to ${clean} (namespaces/dashes have no IR form)`);
      return clean;
    };
    // ---- substitution -> Expr -----------------------------------------
    const substExpr = (text: string): Expr => {
      const parts: (string | Expr)[] = [];
      let buf = "";
      const flush = () => { if (buf) { parts.push(buf); buf = ""; } };
      let i = 0;
      while (i < text.length) {
        const c = text[i]!;
        if (c === "\\" && i + 1 < text.length) {
          const m = /^\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|.)/s
            .exec(text.slice(i))!;
          buf += decodeEscapes(m[0]);
          i += m[0].length;
          continue;
        }
        if (c === "$") {
          const rest = text.slice(i + 1);
          const braced = /^\{([^}]*)\}/.exec(rest);
          const plain = /^((?:::)?[A-Za-z_][\w]*(?:::[A-Za-z_][\w]*)*)/
            .exec(rest);
          if (braced) {
            flush();
            parts.push({ kind: "name", name: sanitize(braced[1]!) });
            i += 1 + braced[0].length;
            continue;
          }
          if (plain) {
            flush();
            const name = sanitize(plain[1]!);
            i += 1 + plain[0].length;
            if (text[i] === "(") {
              let depth = 1, j = i + 1;
              while (j < text.length && depth > 0) {
                if (text[j] === "(") depth++;
                else if (text[j] === ")") { depth--; if (!depth) break; }
                j++;
              }
              const idxText = text.slice(i + 1, j);
              const idx: Expr = /^\$/.test(idxText)
                ? substExpr(idxText)
                : { kind: "string", value: decodeEscapes(idxText) };
              parts.push({ kind: "index",
                object: { kind: "name", name }, index: idx });
              i = j + 1;
            } else parts.push({ kind: "name", name });
            continue;
          }
          buf += "$"; i++;
          continue;
        }
        if (c === "[") {
          let depth = 1, j = i + 1;
          while (j < text.length && depth > 0) {
            const ch = text[j]!;
            if (ch === "\\") { j += 2; continue; }
            if (ch === "[") depth++;
            else if (ch === "]") { depth--; if (!depth) break; }
            else if (ch === "{") {
              let d = 1; j++;
              while (j < text.length && d > 0) {
                if (text[j] === "\\") { j += 2; continue; }
                if (text[j] === "{") d++;
                else if (text[j] === "}") d--;
                j++;
              }
              continue;
            } else if (ch === '"') {
              j++;
              while (j < text.length && text[j] !== '"') {
                if (text[j] === "\\") j++;
                j++;
              }
            }
            j++;
          }
          flush();
          const inner = parseCommands(text.slice(i + 1, j));
          if (inner.length === 1 && "words" in inner[0]!)
            parts.push(commandExpr(inner[0].words));
          else {
            losses.t2("expect/command-subst",
              "multi-command [..; ..] substitution is native-only in this subset");
            parts.push({ kind: "string", value: "" });
          }
          i = j + 1;
          continue;
        }
        buf += c;
        i++;
      }
      flush();
      if (!parts.length) return { kind: "string", value: "" };
      if (parts.length === 1)
        return typeof parts[0] === "string"
          ? { kind: "string", value: parts[0] } : parts[0]!;
      if (parts.every((p) => typeof p === "string"))
        return { kind: "string", value: parts.join("") };
      return { kind: "interp", parts };
    };
    const wordExpr = (w: W): Expr => {
      if (w.k === "braced") return { kind: "string", value: w.text };
      if (w.k === "bare" && /^-?\d+$/.test(w.text))
        return { kind: "int", value: parseInt(w.text, 10) };
      if (w.k === "bare" && /^-?\d+\.\d+$/.test(w.text))
        return { kind: "float", value: parseFloat(w.text) };
      return substExpr(w.text);
    };
    // ---- [expr] --------------------------------------------------------
    const tclExpr = (text: string): Expr => {
      type Tok = { t: string; e?: Expr };
      const toks: Tok[] = [];
      let i = 0;
      while (i < text.length) {
        const c = text[i]!;
        if (/\s/.test(c)) { i++; continue; }
        const rest = text.slice(i);
        let m: RegExpExecArray | null;
        if ((m = /^\d+(?:\.\d+)?/.exec(rest))) {
          toks.push({ t: "num", e: m[0].includes(".")
            ? { kind: "float", value: parseFloat(m[0]) }
            : { kind: "int", value: parseInt(m[0], 10) } });
          i += m[0].length;
        } else if (c === '"' || c === "{" || c === "$" || c === "[") {
          const [w, next] = scanWord(text, i);
          // a $word/[cmd] scan may swallow following operator chars in
          // bare mode; re-scan narrowly for $ and [
          if (c === "$" || c === "[") {
            const e = substExpr(text.slice(i, next));
            toks.push({ t: "num", e });
            i = next;
          } else {
            toks.push({ t: "num", e: wordExpr(w) });
            i = next;
          }
        } else if ((m = /^(eq|ne|in|ni)\b/.exec(rest))) {
          toks.push({ t: m[1]! });
          i += m[0].length;
        } else if ((m = /^[A-Za-z_][\w]*(?=\s*\()/.exec(rest))) {
          toks.push({ t: "fn", e: { kind: "name", name: m[0] } });
          i += m[0].length;
        } else if ((m = /^(true|false|yes|no|on|off)\b/.exec(rest))) {
          toks.push({ t: "num", e: { kind: "bool",
            value: ["true", "yes", "on"].includes(m[1]!) } });
          i += m[0].length;
        } else if ((m = /^[A-Za-z_][\w]*/.exec(rest))) {
          toks.push({ t: "num", e: { kind: "string", value: m[0] } });
          i += m[0].length;
        } else if ((m = /^(\*\*|<<|>>|<=|>=|==|!=|&&|\|\||[-+*\/%<>&|^!~?:(),])/
            .exec(rest))) {
          toks.push({ t: m[1]! });
          i += m[0].length;
        } else throw new Error(`tcl expr token at ${rest.slice(0, 20)}`);
      }
      let p = 0;
      const peek = () => toks[p]?.t;
      const primary = (): Expr => {
        const tok = toks[p++];
        if (!tok) throw new Error("tcl expr: unexpected end");
        if (tok.t === "num") return tok.e!;
        if (tok.t === "fn") {
          if (toks[p++]?.t !== "(") throw new Error("tcl expr fn (");
          const args: Expr[] = [];
          if (peek() !== ")") {
            args.push(ternary());
            while (peek() === ",") { p++; args.push(ternary()); }
          }
          if (toks[p++]?.t !== ")") throw new Error("tcl expr fn )");
          return { kind: "call", callee: tok.e!, args };
        }
        if (tok.t === "(") {
          const e = ternary();
          if (toks[p++]?.t !== ")") throw new Error("tcl expr )");
          return e;
        }
        if (["-", "+", "!", "~"].includes(tok.t))
          return tok.t === "+"
            ? primary()
            : { kind: "unary", op: tok.t, expr: primary() };
        throw new Error(`tcl expr: ${tok.t}`);
      };
      const level = (next: () => Expr, ops: string[]): Expr => {
        let l = next();
        while (peek() !== undefined && ops.includes(peek()!)) {
          const op = toks[p++]!.t;
          const r = next();
          if (op === "in" || op === "ni") {
            note("T1", "expect/in",
              `expr ${op} lowered to ${op === "ni" ? "!" : ""}contains()`);
            const pred: Expr = { kind: "call",
              callee: { kind: "member", object: r, name: "contains" },
              args: [l] };
            l = op === "ni" ? { kind: "unary", op: "!", expr: pred } : pred;
          } else
            l = { kind: "binary",
              op: op === "eq" ? "==" : op === "ne" ? "!=" : op,
              left: l, right: r };
        }
        return l;
      };
      const pow = () => level(primary, ["**"]);
      const mul = () => level(pow, ["*", "/", "%"]);
      const add = () => level(mul, ["+", "-"]);
      const shift = () => level(add, ["<<", ">>"]);
      const bitAnd = () => level(shift, ["&"]);
      const bitXor = () => level(bitAnd, ["^"]);
      const bitOr = () => level(bitXor, ["|"]);
      const cmp = () => level(bitOr, ["<", ">", "<=", ">="]);
      const eq = () => level(cmp, ["==", "!=", "eq", "ne", "in", "ni"]);
      const and = () => level(eq, ["&&"]);
      const or = () => level(and, ["||"]);
      const ternary = (): Expr => {
        const cond = or();
        if (peek() === "?") {
          p++;
          const then = ternary();
          if (toks[p++]?.t !== ":") throw new Error("tcl expr ?:");
          return { kind: "ternary", cond, then, else: ternary() };
        }
        return cond;
      };
      const e = ternary();
      if (p !== toks.length) throw new Error("tcl expr trailing tokens");
      return e;
    };
    const condExpr = (w: W): Expr => {
      if (w.k === "braced") {
        try { return tclExpr(w.text); }
        catch {
          losses.t2("expect/condition",
            `Tcl condition outside subset: ${w.text.slice(0, 60)}`);
          return { kind: "bool", value: true };
        }
      }
      return wordExpr(w);
    };
    // ---- [command] in value position -----------------------------------
    const globPred = (pat: string, subject: Expr,
        construct: string): Expr | null => {
      const core = pat.replace(/^\*/, "").replace(/\*$/, "");
      if (/[*?[\]\\]/.test(core)) return null;
      const method = pat.startsWith("*") && pat.endsWith("*") &&
          pat.length > 1 ? "contains"
        : pat.endsWith("*") ? "startsWith"
        : pat.startsWith("*") ? "endsWith" : null;
      if (!method) return null;
      note("T1", construct, `glob pattern ${pat} lowered to ${method}()`);
      return { kind: "call",
        callee: { kind: "member", object: subject, name: method },
        args: [{ kind: "string", value: core }] };
    };
    function commandExpr(words: W[]): Expr {
      const head = words.length ? wordText(words[0]!) : null;
      const args = words.slice(1);
      const argE = (idx: number): Expr =>
        args[idx] ? wordExpr(args[idx]!) : { kind: "string", value: "" };
      if (head === null) {
        losses.t2("expect/dynamic-command",
          "command name is substituted; native-only in this subset");
        return { kind: "string", value: "" };
      }
      switch (head) {
        case "expr": {
          const text = args.map((w) => w.k === "braced" ? w.text
            : wordRaw(w)).join(" ");
          try { return tclExpr(text); }
          catch {
            losses.t2("expect/expr",
              `expr outside subset: ${text.slice(0, 60)}`);
            return { kind: "int", value: 0 };
          }
        }
        case "set":
          if (args.length === 1) {
            const name = wordText(args[0]!);
            if (name) return substExpr("$" + name);
          }
          losses.t2("expect/set-expr",
            "[set var value] assignment in value position is native-only");
          return { kind: "string", value: "" };
        case "llength":
          note("T1", "expect/list", "llength lowered to len()");
          return { kind: "call", callee: { kind: "name", name: "len" },
            args: [argE(0)] };
        case "lindex": {
          note("T1", "expect/list", "lindex lowered to index access");
          let obj = argE(0);
          for (let k = 1; k < args.length; k++) {
            const idxText = wordText(args[k]!);
            if (idxText === "end" || /^end-\d+$/.test(idxText ?? "")) {
              const back = idxText === "end" ? 1
                : parseInt(idxText!.slice(4), 10) + 1;
              obj = { kind: "index", object: obj, index: { kind: "binary",
                op: "-", left: { kind: "call",
                  callee: { kind: "name", name: "len" }, args: [obj] },
                right: { kind: "int", value: back } } };
            } else
              obj = { kind: "index", object: obj, index: argE(k) };
          }
          return obj;
        }
        case "lrange": {
          note("T1", "expect/list", "lrange (inclusive end) lowered to slice()");
          const endText = args[2] ? wordText(args[2]) : null;
          return { kind: "call", callee: { kind: "name", name: "slice" },
            args: [argE(0), argE(1),
              endText === "end" ? { kind: "null" }
              : args[2] && /^\d+$/.test(wordText(args[2]) ?? "")
                ? { kind: "int",
                    value: parseInt(wordText(args[2])!, 10) + 1 }
              : argE(2)] };
        }
        case "lsort": {
          const plain = args.filter((w) =>
            !(wordText(w) ?? "").startsWith("-"));
          if (plain.length !== args.length)
            note("T1", "expect/list",
              "lsort options dropped; plain sorted() lowering");
          return { kind: "call", callee: { kind: "name", name: "sorted" },
            args: [plain.length ? wordExpr(plain[0]!) : argE(0)] };
        }
        case "list":
          note("T1", "expect/list", "[list ...] lowered to an array");
          return { kind: "array", items: args.map(wordExpr) };
        case "join":
          note("T1", "expect/list", "join lowered to a method call");
          return { kind: "call",
            callee: { kind: "member", object: argE(0), name: "join" },
            args: [args[1] ? argE(1) : { kind: "string", value: " " }] };
        case "split":
          note("T1", "expect/string", "split lowered to a method call");
          if (!args[1] || wordText(args[1]) === "") {
            losses.t2("expect/string",
              "split into characters (no separator) is native-only");
            return argE(0);
          }
          return { kind: "call",
            callee: { kind: "member", object: argE(0), name: "split" },
            args: [argE(1)] };
        case "string": {
          const sub = args[0] ? wordText(args[0]) : null;
          const member = (obj: number, name: string, rest: Expr[] = []) => {
            note("T1", "expect/string",
              `string ${sub} lowered to a method call`);
            return { kind: "call",
              callee: { kind: "member", object: argE(obj), name },
              args: rest } as Expr;
          };
          if (sub === "length")
            return { kind: "call", callee: { kind: "name", name: "len" },
              args: [argE(1)] };
          if (sub === "toupper") return member(1, "upper");
          if (sub === "tolower") return member(1, "lower");
          if (sub === "trim") return member(1, "trim");
          if (sub === "trimleft") return member(1, "trimStart");
          if (sub === "trimright") return member(1, "trimEnd");
          if (sub === "index") {
            note("T1", "expect/string", "string index lowered to index access");
            return { kind: "index", object: argE(1), index: argE(2) };
          }
          if (sub === "first") return member(2, "indexOf", [argE(1)]);
          if (sub === "last") return member(2, "lastIndexOf", [argE(1)]);
          if (sub === "repeat") return member(1, "repeat", [argE(2)]);
          if (sub === "range") {
            note("T1", "expect/string",
              "string range (inclusive end) lowered to slice()");
            const endText = args[3] ? wordText(args[3]) : null;
            return { kind: "call", callee: { kind: "name", name: "slice" },
              args: [argE(1), argE(2),
                endText === "end" ? { kind: "null" }
                : /^\d+$/.test(endText ?? "")
                  ? { kind: "int", value: parseInt(endText!, 10) + 1 }
                : argE(3)] };
          }
          if (sub === "equal") {
            const plain = args.slice(1).filter((w) =>
              !(wordText(w) ?? "").startsWith("-"));
            if (plain.length !== args.length - 1)
              note("T1", "expect/string",
                "string equal options (e.g. -nocase) dropped");
            return { kind: "binary", op: "==",
              left: wordExpr(plain[0] ?? args[1]!),
              right: wordExpr(plain[1] ?? args[2]!) };
          }
          if (sub === "match") {
            const pat = args[1] ? wordText(args[1]) : null;
            const pred = pat !== null && args[2]
              ? globPred(pat, argE(2), "expect/string-match") : null;
            if (pred) return pred;
            if (pat !== null && !/[*?[\]]/.test(pat))
              return { kind: "binary", op: "==",
                left: argE(2), right: { kind: "string", value: pat } };
            losses.t2("expect/string-match",
              `string match pattern ${pat ?? "?"} is native-only in this subset`);
            return { kind: "bool", value: false };
          }
          losses.t2("expect/string",
            `string ${sub ?? "?"} is native-only in this subset`);
          return { kind: "string", value: "" };
        }
        case "dict": {
          const sub = args[0] ? wordText(args[0]) : null;
          if (sub === "create") {
            if ((args.length - 1) % 2 !== 0) {
              losses.t2("expect/dict",
                "dict create with an odd number of arguments is an error in Tcl");
              return { kind: "map", entries: [] };
            }
            note("T1", "expect/dict", "dict create lowered to a map");
            const entries: { key: Expr; value: Expr }[] = [];
            for (let k = 1; k + 1 < args.length; k += 2)
              entries.push({ key: wordExpr(args[k]!),
                value: wordExpr(args[k + 1]!) });
            return { kind: "map", entries };
          }
          if (sub === "get") {
            note("T1", "expect/dict", "dict get lowered to member/index access");
            let obj = argE(1);
            for (let k = 2; k < args.length; k++) {
              const key = wordText(args[k]!);
              obj = k === 2 && key && /^[A-Za-z_]\w*$/.test(key)
                ? { kind: "member", object: obj, name: key }
                : { kind: "index", object: obj, index: argE(k) };
            }
            return obj;
          }
          if (sub === "exists")
            // canonical __has: exact key-presence (a null check is
            // wrong when the stored value itself is empty/null)
            return { kind: "call",
              callee: { kind: "name", name: "__has" },
              args: [argE(1), argE(2)] };
          if (sub === "size")
            // len(dict) is .length (undefined) in TS; len(keys) is exact
            return { kind: "call", callee: { kind: "name", name: "len" },
              args: [{ kind: "call",
                callee: { kind: "member", object: argE(1), name: "keys" },
                args: [] }] };
          if (sub === "keys" || sub === "values") {
            // dict keys ?pattern? : pattern filtering is native-only
            if (args.length > 2) {
              losses.t2("expect/dict",
                `dict ${sub} with a pattern is native-only in this subset`);
              return { kind: "array", items: [] };
            }
            return { kind: "call",
              callee: { kind: "member", object: argE(1), name: sub },
              args: [] };
          }
          if (sub === "getdef")
            return { kind: "call",
              callee: { kind: "member", object: argE(1),
                name: "getOrDefault" },
              args: [argE(2), argE(3)] };
          if (sub === "merge") {
            // later dicts win: map spread in order
            const entries = args.slice(1).map((w) => ({
              key: { kind: "string", value: "__spread" } as Expr,
              value: wordExpr(w) }));
            note("T1", "expect/dict", "dict merge lowered to map spread");
            return { kind: "map", entries };
          }
          losses.t2("expect/dict",
            `dict ${sub ?? "?"} is native-only in this subset`);
          return { kind: "string", value: "" };
        }
        case "format": {
          const fmt = args[0] ? wordText(args[0]) : null;
          if (fmt !== null && /^([^%]|%%|%[-+ 0-9.]*[sdfxXoeEgGc])*$/
              .test(fmt)) {
            note("T1", "expect/format",
              "format lowered to interpolation; field widths dropped");
            const parts: (string | Expr)[] = [];
            let ai = 1;
            for (const piece of fmt.split(/(%[-+ 0-9.]*[sdfxXoeEgGc]|%%)/)) {
              if (!piece) continue;
              if (piece === "%%") parts.push("%");
              else if (piece.startsWith("%")) parts.push(argE(ai++));
              else parts.push(piece);
            }
            return parts.length === 1 && typeof parts[0] !== "string"
              ? parts[0] as Expr : { kind: "interp", parts };
          }
          losses.t2("expect/format",
            `format string ${fmt ?? "?"} is native-only in this subset`);
          return { kind: "string", value: "" };
        }
        case "info": {
          if (args[0] && wordText(args[0]) === "exists" && args[1]) {
            note("T1", "expect/info-exists",
              "info exists lowered to a null check");
            const name = wordText(args[1]) ?? "";
            return { kind: "binary", op: "!=",
              left: substExpr("$" + name),
              right: { kind: "null" } };
          }
          break;
        }
        case "file": {
          const sub = args[0] ? wordText(args[0]) : null;
          if (sub && ["exists", "isfile", "isdirectory", "readable",
              "writable", "executable", "owned"].includes(sub)) {
            losses.t2("expect/file",
              `file ${sub} (filesystem state) is native-only in this subset`);
            return { kind: "bool", value: false };
          }
          break;
        }
        case "regexp": case "regsub": {
          const plain = args.filter((w) =>
            !(wordText(w) ?? "").startsWith("-"));
          if (plain.length > 2 || args.some((w) =>
              ["-inline", "-all"].includes(wordText(w) ?? ""))) {
            losses.t2(`expect/${head}`,
              `${head} with match variables/-inline is native-only`);
            return { kind: "string", value: "" };
          }
          break;
        }
        case "puts":
          return { kind: "call", callee: { kind: "name", name: "print" },
            args: args.filter((w) => wordText(w) !== "-nonewline")
              .map(wordExpr) };
        case "eval": case "uplevel": case "subst": case "apply":
        case "catch": case "if": case "while": case "for": case "foreach":
        case "incr": case "append": case "lappend": case "proc":
        case "namespace": case "scan": case "lmap": case "time":
          losses.t2(`expect/${head}`,
            `[${head} ...] in value position is native-only in this subset`);
          return { kind: "string", value: "" };
      }
      return { kind: "call",
        callee: { kind: "name", name: sanitize(head) },
        args: args.map(wordExpr) };
    }
    // ---- statements ------------------------------------------------------
    const scriptStmts = (w: W, known: Set<string>): Stmt[] => {
      if (w.k === "bare") {
        losses.t2("expect/script",
          "script body is a substituted word; native-only in this subset");
        return [{ kind: "native", source: wordRaw(w), lang: "expect" }];
      }
      return parseStmts(parseCommands(w.text), known, false);
    };
    const declareVar = (known: Set<string>, name: string,
        value: Expr): Stmt => {
      const isNew = !known.has(name);
      known.add(name);
      return isNew
        ? { kind: "let", name, mutable: true, init: value }
        : { kind: "assign", target: { kind: "name", name }, op: "=",
            value };
    };
    /** expect/interact: flags, then pattern(s) or pattern-action block. */
    const expectStmt = (head: string, args: W[],
        known: Set<string>): Stmt => {
      let mode: string | null = null;
      let nocase = false;
      let spawnId: Expr | null = null;
      let k = 0;
      while (k < args.length) {
        const f = wordText(args[k]!);
        if (f === "-re" || f === "-glob" || f === "-exact") mode = f.slice(1);
        else if (f === "-nocase") nocase = true;
        else if (f === "-i" && args[k + 1]) {
          spawnId = wordExpr(args[k + 1]!);
          k++;
        } else if (f === "--") { k++; break; }
        else break;
        k++;
      }
      const rest = args.slice(k);
      const wrap = (pat: Expr, m: string | null, nc: boolean): Expr => {
        let e = pat;
        if (m) e = { kind: "call",
          callee: { kind: "name", name: m }, args: [e] };
        if (nc) e = { kind: "call",
          callee: { kind: "name", name: "nocase" }, args: [e] };
        return e;
      };
      const idArg: Expr[] = spawnId
        ? [{ kind: "call", callee: { kind: "name", name: "spawn_id" },
            args: [spawnId] }]
        : [];
      if (spawnId)
        note("T1", "expect/spawn-id",
          "-i spawn_id lowered to a spawn_id() argument");
      const blockArgs = (armWords: W[]): Expr[] | null => {
        const out: Expr[] = [...idArg];
        let a = 0;
        while (a < armWords.length) {
          let m = mode, nc = nocase;
          while (a < armWords.length) {
            const f = wordText(armWords[a]!);
            if (f === "-re" || f === "-glob" || f === "-exact") {
              m = f.slice(1); a++;
            } else if (f === "-nocase") { nc = true; a++; }
            else if (f === "-i") {
              losses.t2("expect/spawn-id",
                "per-pattern -i spawn_id is native-only in this subset");
              a += 2;
            } else break;
          }
          if (a >= armWords.length) break;
          const patWord = armWords[a++]!;
          const patText = wordText(patWord);
          const keyword = !m && patWord.k === "bare" && patText !== null &&
            ["timeout", "eof", "default", "full_buffer"].includes(patText);
          out.push(wrap(keyword
            ? { kind: "name", name: patText! } : wordExpr(patWord), m, nc));
          const body = a < armWords.length
            ? scriptStmts(armWords[a++]!, known) : [];
          out.push({ kind: "lambda", params: [], body });
        }
        return out.length > idArg.length ? out : null;
      };
      // single braced word = pattern-action block
      const armCandidate = rest.length === 1 && rest[0]!.k === "braced"
        ? listWords(rest[0]!.text) : null;
      const isBlockArms = (ws: W[]): boolean => {
        let a = 0, bodies = 0;
        while (a < ws.length) {
          while (a < ws.length &&
              ["-re", "-glob", "-exact", "-nocase"]
                .includes(wordText(ws[a]!) ?? "")) a++;
          if (a < ws.length && wordText(ws[a]!) === "-i") a += 2;
          if (a >= ws.length) return false;
          a++; // pattern
          if (a < ws.length) {
            if (ws[a]!.k !== "braced") return false;
            a++; bodies++;
          }
        }
        return bodies > 0;
      };
      if (armCandidate && isBlockArms(armCandidate)) {
        const arms = blockArgs(armCandidate);
        if (arms) {
          note("T1", "expect/block",
            `${head} pattern-action block lowered to pattern + lambda args; ` +
            "timeout/eof/default are bare names");
          return { kind: "expr", expr: { kind: "call",
            callee: { kind: "name", name: head }, args: arms } };
        }
      }
      // pattern {body} pattern {body} without outer braces
      if (rest.length >= 2 && rest.length % 2 === 0 &&
          rest.some((w, idx) => idx % 2 === 1 && w.k === "braced")) {
        const arms = blockArgs(rest);
        if (arms) {
          note("T1", "expect/block",
            `${head} pattern-action pairs lowered to pattern + lambda args`);
          return { kind: "expr", expr: { kind: "call",
            callee: { kind: "name", name: head }, args: arms } };
        }
      }
      if (!rest.length && head === "interact")
        return { kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: head }, args: idArg } };
      if (!rest.length) {
        losses.t2(`expect/${head}`, `${head} with no pattern`);
        return { kind: "native", source: head, lang: "expect" };
      }
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: head },
        args: [...idArg, ...rest.map((w) => wrap(wordExpr(w), mode, nocase))] } };
    };
    function parseStmts(cmds: Cmd[], known: Set<string>,
        topLevel: boolean): Stmt[] {
      const out: Stmt[] = [];
      for (const cmd of cmds) {
        if ("comment" in cmd) {
          out.push({ kind: "comment", text: cmd.comment });
          continue;
        }
        const words = cmd.words;
        const head = wordText(words[0]!);
        const args = words.slice(1);
        const raw = words.map(wordRaw).join(" ");
        if (head === null || !/^[A-Za-z_][\w:.-]*$/.test(head)) {
          losses.t2("expect/dynamic-command",
            `command is substituted or malformed: ${raw.slice(0, 60)}`);
          out.push({ kind: "native", source: raw, lang: "expect" });
          continue;
        }
        const argText = (idx: number) =>
          args[idx] ? wordText(args[idx]!) : null;
        switch (head) {
          case "proc": {
            const name = argText(0);
            if (!name || !args[1] || !args[2]) {
              losses.t2("expect/proc", `malformed proc: ${raw.slice(0, 60)}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            const paramWords = listWords(
              args[1]!.k === "bare" ? args[1]!.text : args[1]!.text);
            const params: Param[] = paramWords.map((pw, idx) => {
              if (pw.k === "braced" || pw.k === "quoted") {
                const sub = listWords(pw.text);
                const pname = sub[0] ? wordText(sub[0]) ?? "arg" : "arg";
                return { name: sanitize(pname),
                  ...(sub[1] ? { default: wordExpr(sub[1]) } : {}) };
              }
              const pname = wordText(pw) ?? `arg${idx + 1}`;
              return pname === "args" && idx === paramWords.length - 1
                ? { name: "args", variadic: true }
                : { name: sanitize(pname) };
            });
            if (!topLevel)
              note("T1", "expect/nested-proc",
                `proc ${name} defined inside a body; lifted as a top-level fn`);
            const bodyKnown = new Set(params.map((p) => p.name));
            decls.push({ kind: "fn", name: sanitize(name), params,
              body: scriptStmts(args[2]!, bodyKnown), exported: true });
            break;
          }
          case "set": {
            const name = argText(0);
            if (!name) {
              losses.t2("expect/set", `set with substituted name: ${raw}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            if (args.length === 1) {
              out.push({ kind: "expr", expr: substExpr("$" + name) });
              break;
            }
            if (args.length > 2) {
              losses.t2("expect/set", `set with ${args.length} args`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            const valueWord = args[1]!;
            let value: Expr;
            if (valueWord.k === "braced" &&
                listWords(valueWord.text).length > 1) {
              note("T1", "expect/list",
                "braced word list lowered to an array (Tcl lists are strings)");
              value = { kind: "array",
                items: listWords(valueWord.text).map(wordExpr) };
            } else value = wordExpr(valueWord);
            const elem = /^([A-Za-z_][\w:]*)\((.*)\)$/.exec(name);
            if (elem) {
              if (!known.has(sanitize(elem[1]!))) {
                known.add(sanitize(elem[1]!));
                out.push({ kind: "let", name: sanitize(elem[1]!),
                  mutable: true, init: { kind: "map", entries: [] } });
              }
              out.push({ kind: "assign",
                target: { kind: "index",
                  object: { kind: "name", name: sanitize(elem[1]!) },
                  index: substExpr(elem[2]!.includes("$")
                    ? elem[2]! : "") .kind === "string" && !elem[2]!.includes("$")
                    ? { kind: "string", value: elem[2]! }
                    : substExpr(elem[2]!) },
                op: "=", value });
            } else out.push(declareVar(known, sanitize(name), value));
            break;
          }
          case "append": case "lappend": {
            const name = argText(0);
            if (!name || args.length < 2) {
              losses.t2(`expect/${head}`, `malformed ${head}: ${raw}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            known.add(sanitize(name));
            if (head === "append") {
              note("T1", "expect/append", "append lowered to +=");
              const parts = args.slice(1).map(wordExpr);
              const value: Expr = parts.length === 1 &&
                  !["string", "interp"].includes(parts[0]!.kind)
                ? { kind: "interp", parts: [parts[0]!] }
                : parts.reduce((a, b): Expr => ({ kind: "binary", op: "+",
                    left: a, right: b }));
              out.push({ kind: "assign",
                target: { kind: "name", name: sanitize(name) },
                op: "+=", value });
            } else {
              note("T1", "expect/list", "lappend lowered to append()");
              for (const w of args.slice(1))
                out.push({ kind: "expr", expr: { kind: "call",
                  callee: { kind: "member",
                    object: { kind: "name", name: sanitize(name) },
                    name: "append" },
                  args: [wordExpr(w)] } });
            }
            break;
          }
          case "incr": {
            const name = argText(0);
            if (!name) {
              losses.t2("expect/incr", `malformed incr: ${raw}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            known.add(sanitize(name));
            out.push({ kind: "assign",
              target: { kind: "name", name: sanitize(name) }, op: "+=",
              value: args[1] ? wordExpr(args[1])
                : { kind: "int", value: 1 } });
            break;
          }
          case "lset": {
            const name = argText(0);
            if (!name || args.length < 3) {
              losses.t2("expect/lset", `malformed lset: ${raw}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            let target: Expr = { kind: "name", name: sanitize(name) };
            for (const w of args.slice(1, -1)) {
              if ((wordText(w) ?? "").startsWith("end")) {
                losses.t2("expect/lset",
                  "lset with end index is native-only in this subset");
                target = { kind: "name", name: sanitize(name) };
                break;
              }
              target = { kind: "index", object: target,
                index: wordExpr(w) };
            }
            out.push({ kind: "assign", target, op: "=",
              value: wordExpr(args[args.length - 1]!) });
            break;
          }
          case "lassign": {
            if (args.length < 2) {
              losses.t2("expect/lassign", `malformed lassign: ${raw}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            note("T1", "expect/lassign",
              "lassign lowered to indexed assignments");
            const list = wordExpr(args[0]!);
            args.slice(1).forEach((w, idx) => {
              const name = wordText(w) ?? `v${idx}`;
              out.push(declareVar(known, sanitize(name),
                { kind: "index", object: list,
                  index: { kind: "int", value: idx } }));
            });
            break;
          }
          case "unset": {
            const names = args.filter((w) =>
              !(wordText(w) ?? "").startsWith("-"));
            note("T1", "expect/unset",
              "unset lowered to assigning null (definedness not modelled)");
            for (const w of names) {
              const name = wordText(w);
              if (name)
                out.push({ kind: "assign",
                  target: { kind: "name", name: sanitize(name) },
                  op: "=", value: { kind: "null" } });
            }
            break;
          }
          case "if": {
            // if cond body ?elseif cond body? ?else body?
            let k = 0;
            const build = (): Stmt => {
              const cond = condExpr(args[k++]!);
              const then = args[k] ? scriptStmts(args[k++]!, known) : [];
              let elseBody: Stmt[] | undefined;
              const kw = args[k] ? wordText(args[k]!) : null;
              if (kw === "elseif") {
                k++;
                elseBody = [build()];
              } else if (kw === "else") {
                k++;
                elseBody = args[k] ? scriptStmts(args[k++]!, known) : [];
              }
              return { kind: "if", cond, then,
                ...(elseBody?.length ? { else: elseBody } : {}) };
            };
            if (args.length < 2) {
              losses.t2("expect/if", `malformed if: ${raw.slice(0, 60)}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
            } else out.push(build());
            break;
          }
          case "while": {
            if (args.length !== 2) {
              losses.t2("expect/while", `malformed while: ${raw}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            out.push({ kind: "while", cond: condExpr(args[0]!),
              body: scriptStmts(args[1]!, known) });
            break;
          }
          case "for": {
            if (args.length !== 4) {
              losses.t2("expect/for", `malformed for: ${raw.slice(0, 60)}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            const init = scriptStmts(args[0]!, known);
            const step = scriptStmts(args[2]!, known);
            if (init.length > 1 || step.length > 1) {
              losses.t2("expect/for",
                "for with multi-statement init/next scripts is native-only");
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            note("T1", "expect/for", "Tcl for lowered to a C-style for");
            out.push({ kind: "forC", init: init[0],
              cond: condExpr(args[1]!), step: step[0],
              body: scriptStmts(args[3]!, known) });
            break;
          }
          case "foreach": {
            if (args.length !== 3) {
              losses.t2("expect/foreach",
                "foreach with multiple var/list pairs is native-only");
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            const varWords = args[0]!.k === "braced"
              ? listWords(args[0]!.text) : [args[0]!];
            const listWord = args[1]!;
            const iter: Expr = listWord.k === "braced"
              ? { kind: "array",
                  items: listWords(listWord.text).map(wordExpr) }
              : wordExpr(listWord);
            if (varWords.length === 1) {
              const name = sanitize(wordText(varWords[0]!) ?? "item");
              known.add(name);
              out.push({ kind: "forEach", name, iter,
                body: scriptStmts(args[2]!, known) });
            } else if (varWords.length === 2) {
              const keyName = sanitize(wordText(varWords[0]!) ?? "k");
              const name = sanitize(wordText(varWords[1]!) ?? "v");
              known.add(keyName); known.add(name);
              let mapIter = iter;
              if (iter.kind === "array") {
                const entries: { key: Expr; value: Expr }[] = [];
                for (let e = 0; e + 1 < iter.items.length; e += 2)
                  entries.push({ key: iter.items[e]!,
                    value: iter.items[e + 1]! });
                mapIter = { kind: "map", entries };
              }
              note("T1", "expect/foreach",
                "foreach {k v} lowered to key/value iteration");
              out.push({ kind: "forEach", name, keyName, keyKind: "key",
                iter: mapIter, body: scriptStmts(args[2]!, known) });
            } else {
              losses.t2("expect/foreach",
                `foreach with ${varWords.length} variables is native-only`);
              out.push({ kind: "native", source: raw, lang: "expect" });
            }
            break;
          }
          case "switch": {
            let k = 0, mode = "exact", nocase = false;
            while (k < args.length) {
              const f = argText(k);
              if (f === "-exact" || f === "-glob" || f === "-regexp") {
                mode = f.slice(1); k++;
              } else if (f === "-nocase") { nocase = true; k++; }
              else if (f === "--") { k++; break; }
              else break;
            }
            const subject = args[k] ? wordExpr(args[k]!) : null;
            const armWords = args[k + 1] && args.length === k + 2 &&
                args[k + 1]!.k === "braced"
              ? listWords(args[k + 1]!.text) : args.slice(k + 1);
            if (!subject || armWords.length < 2) {
              losses.t2("expect/switch", `malformed switch: ${raw}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            if (mode === "regexp") {
              losses.t2("expect/switch-regexp",
                "switch -regexp patterns are native-only in this subset");
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            const cases: { cond: Expr | null; body: Stmt[] }[] = [];
            let pending: Expr[] = [];
            for (let a = 0; a + 1 < armWords.length; a += 2) {
              const pat = wordText(armWords[a]!);
              const bodyWord = armWords[a + 1]!;
              let cond: Expr | null;
              if (pat === "default") cond = null;
              else if (mode === "glob" && pat !== null &&
                  /[*?[]/.test(pat)) {
                cond = globPred(pat, subject, "expect/switch-glob");
                if (!cond) {
                  losses.t2("expect/switch-glob",
                    `switch glob pattern ${pat} is native-only`);
                  cond = { kind: "bool", value: false };
                }
              } else {
                const patExpr = wordExpr(armWords[a]!);
                cond = { kind: "binary", op: "==",
                  left: nocase
                    ? { kind: "call", callee: { kind: "member",
                        object: subject, name: "lower" }, args: [] }
                    : subject,
                  right: nocase && patExpr.kind === "string"
                    ? { kind: "string", value: patExpr.value.toLowerCase() }
                    : patExpr };
              }
              if (wordText(bodyWord) === "-") {
                if (cond) pending.push(cond);
                continue;
              }
              const body = scriptStmts(bodyWord, known);
              const conds = [...pending, ...(cond ? [cond] : [])];
              pending = [];
              cases.push({
                cond: cond === null && !conds.length ? null
                  : conds.reduce((x, y): Expr => ({ kind: "binary",
                      op: "||", left: x, right: y })),
                body });
            }
            note("T1", "expect/switch",
              `switch -${mode} lowered to an if/else chain`);
            let chain: Stmt[] | undefined =
              cases.find((c) => c.cond === null)?.body;
            for (let ci = cases.length - 1; ci >= 0; ci--) {
              const c = cases[ci]!;
              if (c.cond === null) continue;
              chain = [{ kind: "if", cond: c.cond, then: c.body,
                else: chain }];
            }
            out.push(...(chain ?? []));
            break;
          }
          case "catch": {
            if (!args[0]) {
              losses.t2("expect/catch", `malformed catch: ${raw}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            if (args[2])
              note("T1", "expect/catch",
                "catch options variable dropped, not modelled");
            const catchName = args[1] ? argText(1) ?? undefined : undefined;
            if (catchName) known.add(sanitize(catchName));
            note("T1", "expect/catch", "catch lowered to try/catch");
            out.push({ kind: "try", body: scriptStmts(args[0], known),
              ...(catchName ? { catchName: sanitize(catchName) } : {}),
              catchBody: [] });
            break;
          }
          case "try": {
            if (!args[0]) {
              losses.t2("expect/try", `malformed try: ${raw}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            const body = scriptStmts(args[0], known);
            let catchName: string | undefined;
            let catchBody: Stmt[] | undefined;
            let finallyBody: Stmt[] | undefined;
            let bad = false;
            for (let k = 1; k < args.length;) {
              const kw = argText(k);
              if (kw === "finally" && args[k + 1]) {
                finallyBody = scriptStmts(args[k + 1]!, known);
                k += 2;
              } else if (kw === "on" && argText(k + 1) === "error" &&
                  args[k + 2] && args[k + 3]) {
                const vars = listWords(args[k + 2]!.text);
                catchName = vars[0] ? wordText(vars[0]) ?? undefined
                  : undefined;
                if (vars.length > 1)
                  note("T1", "expect/try",
                    "try on error options variable dropped");
                catchBody = scriptStmts(args[k + 3]!, known);
                k += 4;
              } else { bad = true; break; }
            }
            if (bad) {
              losses.t2("expect/try",
                "try on/trap handlers other than on error/finally are native-only");
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            note("T1", "expect/try", "try lowered to try/catch/finally");
            out.push({ kind: "try", body,
              ...(catchName ? { catchName: sanitize(catchName) } : {}),
              ...(catchBody ? { catchBody } : {}),
              ...(finallyBody ? { finallyBody } : {}) });
            break;
          }
          case "expect": case "interact":
            out.push(expectStmt(head, args, known));
            break;
          case "spawn": {
            const exprs = args.map(wordExpr);
            const joinedArg: Expr = exprs.every((e) =>
                e.kind === "string" || e.kind === "int")
              ? { kind: "string", value: exprs.map((e) =>
                  e.kind === "string" ? e.value : String(
                    (e as { value: number }).value)).join(" ") }
              : { kind: "interp", parts: exprs.flatMap((e, idx) =>
                  idx ? [" ", e] : [e]) };
            out.push({ kind: "expr", expr: { kind: "call",
              callee: { kind: "name", name: "spawn" },
              args: exprs.length ? [joinedArg] : [] } });
            break;
          }
          case "send": case "exp_send": case "send_user": case "send_tty":
          case "send_log": case "puts": {
            let k = 0;
            const flags: Expr[] = [];
            while (k < args.length) {
              const f = argText(k);
              if (f && /^--?$/.test(f) || f && /^-[a-z0-9]$/.test(f) ||
                  f === "-nonewline") {
                flags.push({ kind: "string", value: f! });
                k++;
                if (f === "-i" && args[k]) flags.push(wordExpr(args[k++]!));
              } else break;
            }
            if (head === "puts" && k < args.length &&
                ["stdout", "stderr"].includes(argText(k) ?? "")) {
              flags.push({ kind: "string", value: argText(k)! });
              k++;
            }
            const rest = args.slice(k).map(wordExpr);
            if (head === "puts" && !flags.length)
              out.push({ kind: "expr", expr: { kind: "call",
                callee: { kind: "name", name: "print" }, args: rest } });
            else
              out.push({ kind: "expr", expr: { kind: "call",
                callee: { kind: "name", name: head },
                args: [...flags, ...rest] } });
            break;
          }
          case "return": {
            let k = 0, code: string | null = null;
            while (k < args.length) {
              const f = argText(k);
              if (f === "-code" && args[k + 1]) {
                code = argText(k + 1);
                k += 2;
              } else if (f === "-level" || f === "-options") {
                losses.t2("expect/return",
                  `return ${f} is native-only in this subset`);
                k += 2;
              } else break;
            }
            const value = args[k] ? wordExpr(args[k]!) : undefined;
            if (code === "error")
              out.push({ kind: "throw",
                value: value ?? { kind: "string", value: "error" } });
            else if (code === "break") out.push({ kind: "break" });
            else if (code === "continue") out.push({ kind: "continue" });
            else if (code && code !== "ok" && code !== "0") {
              losses.t2("expect/return",
                `return -code ${code} is native-only in this subset`);
              out.push({ kind: "native", source: raw, lang: "expect" });
            } else
              out.push({ kind: "return",
                ...(value ? { value } : {}) });
            break;
          }
          case "error": case "throw":
            out.push({ kind: "throw",
              value: args[head === "throw" ? 1 : 0]
                ? wordExpr(args[head === "throw" ? 1 : 0]!)
                : { kind: "string", value: "error" } });
            if (head === "throw")
              note("T1", "expect/throw",
                "throw type dropped; message kept");
            break;
          case "break": out.push({ kind: "break" }); break;
          case "continue": out.push({ kind: "continue" }); break;
          case "global": case "variable":
            note("T1", "expect/global",
              `${head} declaration dropped; variables are plain names in IR`);
            break;
          case "package": {
            const sub = argText(0);
            if (sub === "require") {
              const name = args.find((w, idx) => idx > 0 &&
                !(wordText(w) ?? "").startsWith("-") &&
                !/^\d/.test(wordText(w) ?? ""));
              note("T1", "expect/package",
                "package require lowered to an import");
              decls.push({ kind: "import",
                source: name ? wordText(name) ?? "Expect" : "Expect" });
            } else if (sub === "provide") {
              note("T1", "expect/package",
                "package provide dropped, not modelled");
            } else
              out.push({ kind: "expr", expr: commandExpr(words) });
            break;
          }
          case "source": {
            const file = argText(0);
            if (file) {
              note("T1", "expect/source", "source lowered to an import");
              decls.push({ kind: "import", source: file });
            } else {
              losses.t2("expect/source",
                "source with substituted path is native-only");
              out.push({ kind: "native", source: raw, lang: "expect" });
            }
            break;
          }
          case "dict": {
            const sub = argText(0);
            if (sub === "set" && args.length >= 4) {
              const name = argText(1);
              if (name) {
                const varName = sanitize(name);
                const keys = args.slice(2, -1).map(wordExpr);
                const value = wordExpr(args[args.length - 1]!);
                note("T1", "expect/dict", "dict set lowered to index assign");
                if (!known.has(varName)) {
                  // Tcl creates the dict; TS/Python need a declaration
                  // first (d["a"] = 1 on an undeclared d crashes).
                  known.add(varName);
                  let init: Expr = value;
                  for (const k of [...keys].reverse())
                    init = { kind: "map", entries: [{ key: k, value: init }] };
                  out.push({ kind: "let", name: varName, mutable: true, init });
                } else {
                  let target: Expr = { kind: "name", name: varName };
                  for (const k of keys)
                    target = { kind: "index", object: target, index: k };
                  out.push({ kind: "assign", target, op: "=", value });
                }
                break;
              }
            }
            if (sub === "for" && args.length === 4) {
              const varWords = args[1]!.k === "braced"
                ? listWords(args[1]!.text) : [args[1]!];
              if (varWords.length === 2) {
                const keyName = sanitize(wordText(varWords[0]!) ?? "k");
                const name = sanitize(wordText(varWords[1]!) ?? "v");
                known.add(keyName); known.add(name);
                note("T1", "expect/dict",
                  "dict for lowered to key/value iteration");
                out.push({ kind: "forEach", name, keyName, keyKind: "key",
                  iter: wordExpr(args[2]!),
                  body: scriptStmts(args[3]!, known) });
                break;
              }
            }
            if (sub && ["unset", "incr", "append", "lappend"].includes(sub) &&
                args.length >= 3) {
              const name = argText(1);
              if (name) {
                const vname = sanitize(name);
                known.add(vname);
                let target: Expr = { kind: "name", name: vname };
                const keyWords = sub === "unset" ? args.slice(2)
                  : args.slice(2, -1).length && sub !== "incr" && args.length > 4
                    ? args.slice(2, -1) : args.slice(2, 3);
                for (const w of keyWords)
                  target = { kind: "index", object: target,
                    index: wordExpr(w) };
                const cur: Expr = { kind: "call",
                  callee: { kind: "member",
                    object: target.kind === "index" ? target.object : target,
                    name: "getOrDefault" },
                  args: [target.kind === "index" ? target.index
                      : { kind: "string", value: "" },
                    sub === "incr" ? { kind: "int", value: 0 }
                    : sub === "lappend" ? { kind: "array", items: [] }
                    : { kind: "string", value: "" }] };
                note("T1", "expect/dict", `dict ${sub} lowered to index update`);
                if (sub === "unset")
                  out.push({ kind: "expr", expr: { kind: "call",
                    callee: { kind: "name", name: "__del" },
                    args: [target] } });
                else if (sub === "incr")
                  out.push({ kind: "assign", target, op: "=",
                    value: { kind: "binary", op: "+", left: cur,
                      right: args.length > 3 ? wordExpr(args[3]!)
                        : { kind: "int", value: 1 } } });
                else if (sub === "append")
                  out.push({ kind: "assign", target, op: "=",
                    value: { kind: "binary", op: "+", left: cur,
                      right: wordExpr(args[args.length - 1]!) } });
                else
                  out.push({ kind: "assign", target, op: "=",
                    value: { kind: "array", items: [
                      { kind: "call",
                        callee: { kind: "name", name: "__spread" },
                        args: [cur] },
                      wordExpr(args[args.length - 1]!)] } });
                break;
              }
            }
            if (sub && ["unset", "incr", "append", "lappend", "with",
                "update", "for", "map", "filter"].includes(sub)) {
              losses.t2("expect/dict",
                `dict ${sub} is native-only in this subset`);
              out.push({ kind: "native", source: raw, lang: "expect" });
              break;
            }
            out.push({ kind: "expr", expr: commandExpr(words) });
            break;
          }
          case "array": {
            const sub = argText(0);
            if (sub === "set" && args[1] && args[2]) {
              const name = argText(1);
              const pairs = listWords(args[2]!.text);
              const entries: { key: Expr; value: Expr }[] = [];
              for (let e = 0; e + 1 < pairs.length; e += 2)
                entries.push({ key: wordExpr(pairs[e]!),
                  value: wordExpr(pairs[e + 1]!) });
              note("T1", "expect/array", "array set lowered to a map");
              if (name)
                out.push(declareVar(known, sanitize(name),
                  { kind: "map", entries }));
              break;
            }
            out.push({ kind: "expr", expr: commandExpr(words) });
            break;
          }
          case "expr": {
            const text = args.map((w) => w.k === "braced" ? w.text
              : wordRaw(w)).join(" ");
            try {
              out.push({ kind: "expr", expr: tclExpr(text) });
            } catch {
              losses.t2("expect/expr",
                `expr outside subset: ${text.slice(0, 60)}`);
              out.push({ kind: "native", source: raw, lang: "expect" });
            }
            break;
          }
          case "regexp": case "regsub": case "scan": {
            const plain = args.filter((w) =>
              !(wordText(w) ?? "").startsWith("-"));
            const assignsVars = head === "scan" ? plain.length > 2
              : plain.length > 2;
            if (assignsVars) {
              losses.t2(`expect/${head}`,
                `${head} assigning match variables is native-only`);
              out.push({ kind: "native", source: raw, lang: "expect" });
            } else
              out.push({ kind: "expr", expr: commandExpr(words) });
            break;
          }
          case "eval": case "uplevel": case "upvar": case "apply":
          case "lmap": case "time": case "vwait": case "trace":
          case "rename": case "coroutine": case "namespace": {
            losses.t2(`expect/${head}`,
              `${head} (script/aliasing semantics) is native-only in this subset`);
            out.push({ kind: "native", source: raw, lang: "expect" });
            break;
          }
          case "after": {
            if (args.length > 1 || ["idle", "cancel"].includes(argText(0) ?? "")) {
              losses.t2("expect/after",
                "after with a script (async) is native-only in this subset");
              out.push({ kind: "native", source: raw, lang: "expect" });
            } else
              out.push({ kind: "expr", expr: commandExpr(words) });
            break;
          }
          default:
            out.push({ kind: "expr", expr: commandExpr(words) });
        }
      }
      return out;
    }
    let top: Stmt[];
    try {
      top = parseStmts(parseCommands(joined), new Set(), true);
    } catch (e) {
      losses.t2("expect/parse",
        `Tcl parse failed: ${e instanceof Error ? e.message : String(e)}`);
      return [{ kind: "native", source: src.trim(), lang: "expect" }];
    }
    if (top.length)
      // _main is the canonical entry decl: "main" emitted to TS/Python
      // as an uncalled function main() and silently printed nothing
      decls.push({ kind: "fn", name: "_main", params: [], body: top });
    return decls;
  },
  (decls, losses) => {
    const out: string[] = [];
    // Variable kinds, so numeric += is incr/expr and only string +=
    // is append (total += x used to append digits: "1456", not 16).
    const kinds = new Map<string, string>();
    const kindOf = (e: Expr): string => {
      switch (e.kind) {
        case "string": case "interp": return "string";
        case "int": case "float": case "bool": return "number";
        case "array": return "array";
        case "name": return kinds.get(e.name) ?? "unknown";
        case "binary":
          if (e.op === "+" &&
              (kindOf(e.left) === "string" || kindOf(e.right) === "string"))
            return "string";
          return "number";
        case "unary": return "number";
        case "call":
          if (e.callee.kind === "member" &&
              ["upper", "lower", "trim"].includes(e.callee.name))
            return "string";
          if (e.callee.kind === "name" && e.callee.name === "len")
            return "number";
          if (e.callee.kind === "name" && e.callee.name === "slice")
            return "string";
          return "unknown";
        case "ternary": {
          const t = kindOf(e.then);
          return t === kindOf(e.else) ? t : "unknown";
        }
        default: return "unknown";
      }
    };
    const typeKind = (t?: { kind: string }): string =>
      t?.kind === "string" ? "string"
      : t && ["int", "float", "bool"].includes(t.kind) ? "number"
      : t?.kind === "array" ? "array" : "unknown";
    const noteE = once(losses);
    // Vars holding a map/dict value: string-index on them is dict
    // get/set, not Tcl array syntax a(k) (mixing them crashes: the
    // dict value is not an array variable).
    const dictVars = new Set<string>();
    const scanDict = (x: unknown): void => {
      if (Array.isArray(x)) { x.forEach(scanDict); return; }
      if (!x || typeof x !== "object") return;
      const o = x as Record<string, unknown>;
      const val = (o.init ?? o.value) as { kind?: string } | undefined;
      if (val?.kind === "map") {
        if (o.kind === "let" && typeof o.name === "string")
          dictVars.add(o.name);
        const t = o.target as { kind?: string; name?: string } | undefined;
        if (o.kind === "assign" && t?.kind === "name" && t.name)
          dictVars.add(t.name);
      }
      Object.values(o).forEach(scanDict);
    };
    scanDict(decls);
    const escQuoted = (s: string): string =>
      s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
        .replace(/\$/g, "\\$").replace(/\[/g, "\\[")
        .replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
    const EXPR_FNS = ["abs", "int", "double", "round", "floor", "ceil",
      "sqrt", "pow", "min", "max", "log", "log10", "exp", "sin", "cos",
      "tan", "hypot", "fmod", "rand", "srand"];
    const operand = (e: Expr): string => {
      switch (e.kind) {
        case "name": return `$${e.name}`;
        case "int": case "float": return String(e.value);
        case "bool": return e.value ? "1" : "0";
        case "string": return `"${escQuoted(e.value)}"`;
        case "binary": return `(${condText(e)})`;
        case "unary": return `${e.op}(${operand(e.expr)})`;
        case "ternary":
          return `(${condText(e.cond)} ? ${operand(e.then)} : ${operand(e.else)})`;
        default: return arg(e);
      }
    };
    const condText = (e: Expr): string => {
      if (e.kind === "binary" && ["==", "!="].includes(e.op) &&
          e.left.kind === "name" && e.right.kind === "null") {
        noteE("T1", "expect/info-exists",
          "null check emitted as info exists");
        return `${e.op === "==" ? "!" : ""}[info exists ${e.left.name}]`;
      }
      if (e.kind === "binary") {
        const stringy = (x: Expr) => x.kind === "string" ||
          x.kind === "interp";
        // IR "mod" is floored (Tcl % is floored: exact); IR "%" is
        // truncating (render exact via int() truncation of the
        // quotient); ">>>" is unsigned 32-bit shift (exact form).
        if (e.op === "%") {
          const l = operand(e.left), r = operand(e.right);
          return `(${l} - int(double(${l}) / (${r})) * (${r}))`;
        }
        if (e.op === ">>>") {
          const l = operand(e.left), r = operand(e.right);
          return `((${l} % 4294967296) >> (${r} % 32))`;
        }
        const op = e.op === "=="
          ? (stringy(e.left) || stringy(e.right) ? "eq" : "==")
          : e.op === "!="
            ? (stringy(e.left) || stringy(e.right) ? "ne" : "!=")
            : e.op === "mod" ? "%"
            : e.op;
        return `${operand(e.left)} ${op} ${operand(e.right)}`;
      }
      if (e.kind === "unary" && e.op === "!")
        return `!(${condText(e.expr)})`;
      if (e.kind === "call" && e.callee.kind === "member" &&
          ["contains", "includes"].includes(e.callee.name) && e.args[0])
        return `${operand(e.args[0])} in ${operand(e.callee.object)}`;
      return operand(e);
    };
    const arg = (e: Expr): string => {
      switch (e.kind) {
        case "string": return `"${escQuoted(e.value)}"`;
        case "name": return `$${e.name}`;
        case "int": case "float": return String(e.value);
        case "bool": return e.value ? "1" : "0";
        case "null": return '""';
        case "interp":
          return `"${e.parts.map((p) => typeof p === "string"
            ? escQuoted(p)
            : p.kind === "name" ? `\${${p.name}}` : arg(p)).join("")}"`;
        case "binary": {
          const stringy = (x: Expr): boolean => kindOf(x) === "string";
          if (e.op === "+" && (stringy(e.left) || stringy(e.right))) {
            const part = (x: Expr): string => x.kind === "string"
              ? escQuoted(x.value)
              : x.kind === "name" ? `\${${x.name}}`
              : x.kind === "interp" ? x.parts.map((q) =>
                  typeof q === "string" ? escQuoted(q) : part(q)).join("")
              : x.kind === "binary" && x.op === "+"
                ? part(x.left) + part(x.right)
              : arg(x);
            return `"${part(e.left)}${part(e.right)}"`;
          }
          return `[expr {${condText(e)}}]`;
        }
        case "unary": return `[expr {${e.op}(${operand(e.expr)})}]`;
        case "ternary":
          return `[expr {${condText(e.cond)} ? ${operand(e.then)} : ${operand(e.else)}}]`;
        case "call": {
          if (e.callee.kind === "member") {
            const obj = arg(e.callee.object);
            const method = e.callee.name;
            const simple: Record<string, string> = {
              upper: "toupper", lower: "tolower", trim: "trim",
              trimStart: "trimleft", trimEnd: "trimright" };
            if (simple[method]) return `[string ${simple[method]} ${obj}]`;
            if (method === "indexOf" && e.args[0])
              return `[string first ${arg(e.args[0])} ${obj}]`;
            if (method === "lastIndexOf" && e.args[0])
              return `[string last ${arg(e.args[0])} ${obj}]`;
            if (method === "repeat" && e.args[0])
              return `[string repeat ${obj} ${arg(e.args[0])}]`;
            if (method === "join" && e.callee.object.kind === "string" &&
                e.args[0])
              return `[join ${arg(e.args[0])} ${obj}]`;
            if (method === "join")
              return `[join ${obj} ${e.args[0] ? arg(e.args[0]) : '" "'}]`;
            if (method === "split" && e.args[0])
              return `[split ${obj} ${arg(e.args[0])}]`;
            if (method === "keys" || method === "values")
              return `[dict ${method} ${obj}]`;
            if (method === "getOrDefault" && e.args[0])
              return e.args[1]
                ? `[dict getdef ${obj} ${arg(e.args[0])} ${arg(e.args[1])}]`
                : `[dict get ${obj} ${arg(e.args[0])}]`;
            if (["contains", "includes"].includes(method) && e.args[0])
              return `[expr {${operand(e.args[0])} in ${operand(e.callee.object)}}]`;
            if (method === "startsWith" && e.args[0]?.kind === "string")
              return `[string match "${escQuoted(e.args[0].value.replace(/[*?[\]\\]/g, "\\$&"))}*" ${obj}]`;
            if (method === "endsWith" && e.args[0]?.kind === "string")
              return `[string match "*${escQuoted(e.args[0].value.replace(/[*?[\]\\]/g, "\\$&"))}" ${obj}]`;
            if (["replace", "replaceAll"].includes(method) &&
                e.args[0]?.kind === "string" &&
                e.args[1]?.kind === "string" &&
                !/[\s{}]/.test(e.args[0].value + e.args[1].value)) {
              losses.t1("expect/string-map",
                `${method} emitted as string map (replaces all occurrences)`);
              return `[string map {${e.args[0].value} ${e.args[1].value}} ${obj}]`;
            }
            if (method === "test" && e.callee.object.kind === "new" &&
                e.callee.object.callee.kind === "name" &&
                e.callee.object.callee.name === "RegExp" &&
                e.callee.object.args[0] && e.args[0])
              return `[regexp ${arg(e.callee.object.args[0])} ${arg(e.args[0])}]`;
            losses.t2("expect/expr",
              `method ${method} has no Expect form in this subset`);
            return '""';
          }
          if (e.callee.kind === "name") {
            const name = e.callee.name;
            if (name === "__at" && e.args[0] && e.args[1]) {
              const o = arg(e.args[0]), i = operand(e.args[1]);
              return `[lindex ${o} [expr {(${i}) < 0 ? ` +
                `[llength ${o}] + (${i}) : (${i}) }]]`;
            }
            if (name === "__repeat" && e.args[0]?.kind === "string" &&
                e.args[1])
              return `[string repeat ${arg(e.args[0])} ${arg(e.args[1])}]`;
            if (name === "len" && e.args[0])
              return kindOf(e.args[0]) === "string"
                ? `[string length ${arg(e.args[0])}]`
                : `[llength ${arg(e.args[0])}]`;
            if (name === "__has" && e.args[0] && e.args[1])
              return `[dict exists ${arg(e.args[0])} ${arg(e.args[1])}]`;
            if (name === "sorted" && e.args[0])
              return `[lsort ${arg(e.args[0])}]`;
            if (name === "slice" && e.args[0] && e.args[1]) {
              noteE("T1", "expect/slice",
                "slice emitted as string range; list slice (lrange) is not distinguished in IR");
              const to = e.args[2];
              return `[string range ${arg(e.args[0])} ${arg(e.args[1])} ` +
                `${to?.kind === "int" ? to.value - 1
                  : !to || to.kind === "null" ? "end" : arg(to)}]`;
            }
            if (EXPR_FNS.includes(name))
              return `[expr {${name}(${e.args.map(operand).join(", ")})}]`;
            if (["re", "glob", "exact", "nocase", "spawn_id"].includes(name)) {
              losses.t2("expect/pattern-wrapper",
                `${name}() wrapper outside expect/interact has no form`);
              return e.args[0] ? arg(e.args[0]) : '""';
            }
            return `[${name === "print" ? "puts" : name}` +
              (e.args.length ? " " + e.args.map(arg).join(" ") : "") + "]";
          }
          losses.t2("expect/expr", "call has no Expect form in this subset");
          return '""';
        }
        case "index": {
          if (e.object.kind === "name" && e.index.kind === "string" &&
              dictVars.has(e.object.name))
            return `[dict get $${e.object.name} ${arg(e.index)}]`;
          if (e.object.kind === "name" && e.index.kind === "string")
            return `$${e.object.name}(${e.index.value})`;
          if (e.index.kind === "string")
            return `[dict get ${arg(e.object)} ${arg(e.index)}]`;
          return `[lindex ${arg(e.object)} ${arg(e.index)}]`;
        }
        case "array":
          return `[list${e.items.length ? " " + e.items.map(arg).join(" ") : ""}]`;
        case "map": {
          const spread = e.entries.filter((en) =>
            en.key.kind === "string" && en.key.value === "__spread");
          if (spread.length) {
            const plain = e.entries.filter((en) => !spread.includes(en));
            const parts = spread.map((en) => arg(en.value));
            if (plain.length)
              parts.push(`[dict create ${plain
                .map((en) => `${arg(en.key)} ${arg(en.value)}`).join(" ")}]`);
            return `[dict merge ${parts.join(" ")}]`;
          }
          return `[dict create${e.entries.length ? " " + e.entries
            .map((en) => `${arg(en.key)} ${arg(en.value)}`).join(" ") : ""}]`;
        }
        case "member":
          if (["length", "count", "size"].includes(e.name))
            return `[llength ${arg(e.object)}]`;
          return `[dict get ${arg(e.object)} "${e.name}"]`;
        default:
          losses.t2("expect/expr", `${e.kind} expression has no Expect form`);
          return '""';
      }
    };
    const literalList = (items: Expr[]): string | null =>
      items.every((x) => x.kind === "string" &&
        !/[\s{}$[\]\\"]/.test(x.value) && x.value !== "")
        ? `{${items.map((x) => (x as { value: string }).value).join(" ")}}`
        : null;
    const stmt = (s: Stmt, depth: number): string[] => {
      const pad = "  ".repeat(depth);
      switch (s.kind) {
        case "comment": return [`${pad}# ${s.text}`];
        case "let": case "assign": {
          const value = s.kind === "let" ? s.init : s.value;
          if (s.kind === "assign" && s.target.kind === "index") {
            const t = s.target;
            if (t.object.kind === "name" && t.index.kind === "string" &&
                dictVars.has(t.object.name))
              return [`${pad}dict set ${t.object.name} ${arg(t.index)} ` +
                `${value ? arg(value) : '""'}`];
            if (t.object.kind === "name" && t.index.kind === "string")
              return [`${pad}set ${t.object.name}(${t.index.value}) ` +
                `${value ? arg(value) : '""'}`];
            if (t.object.kind === "name")
              return [`${pad}lset ${t.object.name} ${arg(t.index)} ` +
                `${value ? arg(value) : '""'}`];
            losses.t2("expect/assign",
              "nested index assignment has no Expect form in this subset");
            return [`${pad}# slop T2 assign`];
          }
          const name = s.kind === "let" ? s.name
            : s.target.kind === "name" ? s.target.name : "x";
          if (s.kind === "assign" && s.op === "+=" && value) {
            const tk = kinds.get(name) ?? "unknown";
            const vk = kindOf(value);
            if (tk === "string" || (tk === "unknown" && vk === "string")) {
              kinds.set(name, "string");
              return [`${pad}append ${name} ${arg(value)}`];
            }
            if (tk === "number" || vk === "number") {
              kinds.set(name, "number");
              return value.kind === "int"
                ? [`${pad}incr ${name}${value.value === 1 ? "" : " " + value.value}`]
                : [`${pad}set ${name} [expr {$${name} + ${arg(value)}}]`];
            }
            // Untyped both sides: append (legacy), but name it —
            // a numeric accumulator here needs a typed/initialised var.
            losses.t1("expect/compound-assign",
              "+= on untyped variables emitted as append (string); " +
              "numeric accumulation needs an initialised/typed target");
            return [`${pad}append ${name} ${arg(value)}`];
          }
          kinds.set(name, s.kind === "let" && s.type
            ? typeKind(s.type) : value ? kindOf(value) : "unknown");
          if (value?.kind === "array") {
            const plain = value.items.every((x) =>
              x.kind === "int" || x.kind === "float" ||
              (x.kind === "string" && x.value !== "" && !/[\s{}$[\]";\\]/.test(x.value)));
            return plain
              ? [`${pad}set ${name} {${value.items
                  .map((x) => x.kind === "string" ? x.value : arg(x))
                  .join(" ")}}`]
              : [`${pad}set ${name} ${arg(value)}`];
          }
          if (s.kind === "assign" && s.op !== "=")
            return [`${pad}set ${name} [expr {$${name} ${s.op[0]} ${value ? operand(value) : "0"}}]`];
          return [`${pad}set ${name} ${value ? arg(value) : '""'}`];
        }
        case "return":
          return [`${pad}return${s.value ? " " + arg(s.value) : ""}`];
        case "throw":
          return [`${pad}error ${s.value ? arg(s.value) : '"error"'}`];
        case "expr": {
          const e = s.expr;
          if (e.kind === "call" && e.callee.kind === "name" &&
              (e.callee.name === "main" || e.callee.name === "_main"))
            return [];
          if (e.kind === "call" && e.callee.kind === "name" &&
              e.callee.name === "__del" && e.args[0]?.kind === "index" &&
              e.args[0].object.kind === "name")
            return [`${pad}dict unset ${e.args[0].object.name} ` +
              `${arg(e.args[0].index)}`];
          if (e.kind === "call" && e.callee.kind === "member" &&
              ["append", "push"].includes(e.callee.name) &&
              e.callee.object.kind === "name")
            return [`${pad}lappend ${e.callee.object.name} ` +
              `${e.args.map(arg).join(" ")}`];
          if (e.kind === "call" && e.callee.kind === "name") {
            const name = e.callee.name === "print" ? "puts" : e.callee.name;
            if ((name === "expect" || name === "interact") &&
                e.args.some((a) => a.kind === "lambda")) {
              const lines: string[] = [];
              let rest = e.args;
              let idPart = "";
              if (rest[0]?.kind === "call" &&
                  rest[0].callee.kind === "name" &&
                  rest[0].callee.name === "spawn_id" && rest[0].args[0]) {
                idPart = ` -i ${arg(rest[0].args[0])}`;
                rest = rest.slice(1);
              }
              lines.push(`${pad}${name}${idPart} {`);
              for (let a = 0; a + 1 < rest.length; a += 2) {
                let pat = rest[a]!;
                const flags: string[] = [];
                while (pat.kind === "call" && pat.callee.kind === "name" &&
                    ["re", "glob", "exact", "nocase"].includes(pat.callee.name) &&
                    pat.args[0]) {
                  flags.unshift("-" + pat.callee.name);
                  pat = pat.args[0];
                }
                const patText = pat.kind === "name" &&
                    ["timeout", "eof", "default", "full_buffer"]
                      .includes(pat.name)
                  ? pat.name : arg(pat);
                const body = rest[a + 1]!;
                const bodyStmts = body.kind === "lambda" &&
                    Array.isArray(body.body) ? body.body : [];
                if (!bodyStmts.length)
                  lines.push(`${pad}  ${[...flags, patText].join(" ")} {}`);
                else
                  lines.push(
                    `${pad}  ${[...flags, patText].join(" ")} {`,
                    ...bodyStmts.flatMap((x) => stmt(x, depth + 2)),
                    `${pad}  }`);
              }
              lines.push(`${pad}}`);
              return lines;
            }
            if (name === "expect" || name === "interact") {
              let rest = e.args;
              const parts: string[] = [];
              if (rest[0]?.kind === "call" &&
                  rest[0].callee.kind === "name" &&
                  rest[0].callee.name === "spawn_id" && rest[0].args[0]) {
                parts.push("-i", arg(rest[0].args[0]));
                rest = rest.slice(1);
              }
              for (const a of rest) {
                let pat = a;
                const flags: string[] = [];
                while (pat.kind === "call" && pat.callee.kind === "name" &&
                    ["re", "glob", "exact", "nocase"].includes(pat.callee.name) &&
                    pat.args[0]) {
                  flags.unshift("-" + pat.callee.name);
                  pat = pat.args[0];
                }
                parts.push(...flags, arg(pat));
              }
              return [`${pad}${name}${parts.length ? " " + parts.join(" ") : ""}`];
            }
            if (name === "puts" && e.args.length > 1 &&
                !(e.args[0]!.kind === "string" &&
                  (/^-/.test(e.args[0]!.value) ||
                   ["stdout", "stderr"].includes(e.args[0]!.value))) &&
                e.args.every((a) => ["string", "name", "interp", "int"]
                  .includes(a.kind)))
              return [`${pad}puts "${e.args.map((a) => a.kind === "string"
                ? escQuoted(a.value)
                : a.kind === "name" ? `$${a.name}`
                : a.kind === "int" ? String(a.value)
                : arg(a).slice(1, -1)).join(" ")}"`];
            const rendered = e.args.map((a, idx) =>
              a.kind === "string" &&
              (/^--?$/.test(a.value) || /^-[a-z0-9]$/.test(a.value) ||
               a.value === "-nonewline" ||
               (name === "puts" && idx === 0 &&
                ["stdout", "stderr"].includes(a.value)))
                ? a.value : arg(a));
            return [`${pad}${name}` +
              (rendered.length ? " " + rendered.join(" ") : "")];
          }
          losses.t2("expect/expr", "expression has no Expect form");
          return [`${pad}# slop T2 expr`];
        }
        case "if": {
          const lines = [`${pad}if {${condText(s.cond)}} {`,
            ...s.then.flatMap((x) => stmt(x, depth + 1))];
          let elseBody = s.else;
          while (elseBody?.length === 1 && elseBody[0]!.kind === "if") {
            const inner = elseBody[0] as Extract<Stmt, { kind: "if" }>;
            lines.push(`${pad}} elseif {${condText(inner.cond)}} {`,
              ...inner.then.flatMap((x) => stmt(x, depth + 1)));
            elseBody = inner.else;
          }
          if (elseBody?.length)
            lines.push(`${pad}} else {`,
              ...elseBody.flatMap((x) => stmt(x, depth + 1)));
          lines.push(`${pad}}`);
          return lines;
        }
        case "while":
          return [`${pad}while {${condText(s.cond)}} {`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}}`];
        case "forEach": {
          kinds.set(s.name, s.iter.kind === "array" && s.iter.items[0]
            ? kindOf(s.iter.items[0]) : "unknown");
          // Braces suppress substitution: foreach x {$xs} iterates the
          // literal string "$xs" once. Only a plain literal list may
          // be braced; a variable/call list stays unbraced.
          const plain = s.iter.kind === "array" &&
            s.iter.items.every((x) => x.kind === "int" ||
              x.kind === "float" ||
              (x.kind === "string" && x.value !== "" && !/[\s{}$[\]";\\]/.test(x.value)));
          const iter = plain && s.iter.kind === "array"
            ? `{${s.iter.items
                .map((x) => x.kind === "string" ? x.value : arg(x))
                .join(" ")}}`
            : arg(s.iter);
          const vars = s.keyName ? `{${s.keyName} ${s.name}}` : s.name;
          return [`${pad}foreach ${vars} ${iter} {`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}}`];
        }
        case "forC": {
          const inline = (x?: Stmt) => x
            ? stmt(x, 0).map((l) => l.trim()).join("; ") : "";
          return [`${pad}for {${inline(s.init)}} ` +
            `{${s.cond ? condText(s.cond) : "1"}} {${inline(s.step)}} {`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}}`];
        }
        case "forRange":
          losses.t1("expect/for-range", "range loop bridged as Tcl for");
          return [`${pad}for {set ${s.name} ${arg(s.from)}} ` +
            `{$${s.name} ${s.inclusive ? "<=" : "<"} ${operand(s.to)}} ` +
            `{incr ${s.name}} {`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${pad}}`];
        case "try": {
          const bodyLines = s.body.flatMap((x) => stmt(x, depth + 1));
          if (s.catchBody?.length || s.finallyBody?.length) {
            const lines = [`${pad}try {`, ...bodyLines];
            if (s.catchBody?.length)
              lines.push(`${pad}} on error {${s.catchName ?? "msg"}} {`,
                ...s.catchBody.flatMap((x) => stmt(x, depth + 1)));
            if (s.finallyBody?.length)
              lines.push(`${pad}} finally {`,
                ...s.finallyBody.flatMap((x) => stmt(x, depth + 1)));
            lines.push(`${pad}}`);
            return lines;
          }
          return [`${pad}catch {`, ...bodyLines,
            `${pad}}${s.catchName ? " " + s.catchName : ""}`];
        }
        case "break": case "continue": return [`${pad}${s.kind}`];
        case "native":
          if (s.lang === "expect")
            return s.source.split("\n").map((l) => pad + l);
          losses.t2(`native/${s.lang}`, `native ${s.lang} cannot emit as expect`);
          return [`${pad}# slop T2 native ${s.lang}`];
        default:
          losses.t2(`expect/${s.kind}`, `${s.kind} has no Expect subset form`);
          return [`${pad}# slop T2 ${s.kind}`];
      }
    };
    const ordered = [...decls].sort((a, b) => {
      const rank = (d: Decl) => d.kind === "import" ? 0
        : d.kind === "fn" && d.name !== "main" && d.name !== "_main" ? 1 : 2;
      return rank(a) - rank(b);
    });
    for (const d of ordered) {
      if (d.kind === "fn" && (d.name === "main" || d.name === "_main"))
        out.push(...d.body.flatMap((s) => stmt(s, 0)));
      else if (d.kind === "fn") {
        const saved = new Map(kinds);
        for (const p of d.params) kinds.set(p.name, typeKind(p.type));
        if (d.typeParams?.length)
          losses.t1("expect/generics", "generic type parameters erased");
        if (d.async)
          losses.t2("expect/async", "async proc has no Expect form");
        const params = d.params.map((p) => p.variadic ? "args"
          : p.default ? `{${p.name} ${arg(p.default)}}` : p.name).join(" ");
        out.push(`proc ${d.name} {${params}} {`,
          ...d.body.flatMap((s) => stmt(s, 1)), "}", "");
        kinds.clear(); for (const [k, v] of saved) kinds.set(k, v);
      } else if (d.kind === "comment") out.push(`# ${d.text}`);
      else if (d.kind === "import") {
        losses.t1("expect/import",
          `import ${d.source} emitted as package require/source`);
        out.push(/[/.]/.test(d.source)
          ? `source ${d.source}` : `package require ${d.source}`);
      } else if (d.kind === "const")
        out.push(...stmt({ kind: "let", name: d.name, mutable: false,
          init: d.value }, 0));
      else if (d.kind === "native" && d.lang === "expect") out.push(d.source);
      else {
        losses.t2(`expect/${d.kind}`, `${d.kind} decl has no Expect form`);
        out.push(`# slop T2 ${d.kind}`);
      }
    }
    return out.join("\n") + "\n";
  });

export const megacook2FormatsPresets = [
  dita, docbook, jupyter, mathml, mdx, quarto, rmarkdown, rtf, smil, tex,
  xhtml, midi, bson, cbor, hjson, kdl, messagepack, ron, asn1, relaxng,
  xmlSchema, ansible, cedar, gitignore, nickel, puppet, rego, sentinel,
  sshConfig, gradle, meson, ninja, batch, expect, ksh, oil, posixShell,
  tcsh, postcss,
];

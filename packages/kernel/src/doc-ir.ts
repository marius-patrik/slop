// Doc IR — shared document tree for markup / data / style languages.
// Every markup preset lifts to Decl{kind:"doc", blocks} and emits from it,
// so markup->markup is lift+emit through this tree, never N^2 converters.
// Type-only import of Decl from ir.ts; ir.ts imports DocBlock type-only from
// here — no runtime cycle either way.
import type {ViewDecl as Decl} from "./ir";
import { Losses } from "./loss";

export type DocData =
  | null | boolean | number | string
  | DocData[]
  | { [key: string]: DocData };

export type DocInline =
  | { kind: "text"; text: string }
  | { kind: "emphasis"; children: DocInline[] }
  | { kind: "strong"; children: DocInline[] }
  | { kind: "strike"; children: DocInline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; title?: string; children: DocInline[] }
  | { kind: "image"; src: string; alt: string; title?: string }
  | { kind: "math"; tex: string } // inline math, TeX source is canonical
  | { kind: "footnoteRef"; id: string }
  | { kind: "break" }
  | { kind: "raw"; lang: string; source: string }; // verbatim; T2 cross-format

export type DocListItem = { blocks: DocBlock[]; checked?: boolean };

export type DocBlock =
  | { kind: "heading"; level: number; children: DocInline[];
      attrs?: Record<string, string> } // 1..6; attrs: id/class/...
  | { kind: "para"; children: DocInline[] }
  | { kind: "list"; ordered: boolean; start?: number; items: DocListItem[] }
  | { kind: "code"; lang?: string; text: string }
  | { kind: "table"; header?: DocInline[][]; align?: ("left" | "center" | "right" | null)[];
      rows: DocInline[][][] }
  | { kind: "quote"; blocks: DocBlock[] }
  | { kind: "hr" }
  | { kind: "math"; tex: string } // display math, TeX source canonical
  | { kind: "footnoteDef"; id: string; blocks: DocBlock[] }
  | { kind: "meta"; entries: Record<string, DocData> } // frontmatter / title / author
  | { kind: "data"; value: DocData } // JSON/YAML/TOML document value
  | { kind: "rule"; selector: string;
      declarations: { prop: string; value: string }[];
      children?: DocBlock[]; statement?: boolean } // CSS/SCSS rule; @media nests, @import is a statement
  | { kind: "var"; name: string; value: string } // SCSS $var (name without $)
  | { kind: "element"; tag: string; attrs: Record<string, string>;
      blocks: DocBlock[] } // generic XML / unknown HTML container
  | { kind: "comment"; text: string }
  | { kind: "raw"; lang: string; source: string }; // verbatim; T2 cross-format

/** Marker native decl shipped next to every doc decl (see docDecls). */
export const DOC_MARKER_LANG = "doc";

/**
 * Decls for a lifted document: the doc decl plus a native marker.
 * Why the marker: code-language emitters switch on Decl.kind with no
 * default, so a bare doc decl would be silently dropped by e.g. Python.
 * The marker makes every code emitter report T2 (native/doc) instead —
 * document -> code is refused, never silent — while markup emitters
 * recognise and skip it. Remove once code emitters handle "doc" natively.
 * Source text is a deterministic function of the blocks so lift->emit->lift
 * IR hashes stay stable.
 */
export function docDecls(blocks: DocBlock[]): Decl[] {
  return [
    { kind: "doc", blocks },
    { kind: "native", lang: DOC_MARKER_LANG,
      source: `document (${blocks.length} block${blocks.length === 1 ? "" : "s"}); emit via a markup preset` },
  ];
}

export function isDocMarker(d: Decl): boolean {
  return d.kind === "native" && d.lang === DOC_MARKER_LANG;
}

/** Collapse whitespace in prose text nodes, merge neighbours, trim ends. */
export function normalizeInlines(nodes: DocInline[]): DocInline[] {
  const out: DocInline[] = [];
  for (const n of nodes) {
    let node = n;
    if (node.kind === "text") {
      node = { kind: "text", text: node.text.replace(/\s+/g, " ") };
      if (!node.text) continue;
    }
    if ("children" in node)
      node = { ...node, children: normalizeInlines(node.children) } as DocInline;
    const prev = out[out.length - 1];
    if (prev?.kind === "text" && node.kind === "text") prev.text += node.text;
    else out.push(node);
  }
  const first = out[0], last = out[out.length - 1];
  if (first?.kind === "text") first.text = first.text.replace(/^ /, "");
  if (last?.kind === "text") last.text = last.text.replace(/ $/, "");
  return out.filter((n) => n.kind !== "text" || n.text.length > 0);
}

export function plainText(nodes: DocInline[]): string {
  return nodes.map((n) => {
    switch (n.kind) {
      case "text": case "code": return n.text;
      case "image": return n.alt;
      case "math": return n.tex;
      case "break": return "\n";
      case "footnoteRef": return "";
      case "raw": return n.source;
      default: return plainText(n.children);
    }
  }).join("");
}

export const text = (s: string): DocInline[] => normalizeInlines([{ kind: "text", text: s }]);

// ---------------------------------------------------------------- data codec
// JSON/YAML/TOML share DocData. A prose document serialised to a data
// language is wrapped as {"$slop":"doc","blocks":[...]} (T1 at emit) so
// data->markup lift can reconstruct the exact blocks.

export function isDocWrapper(v: DocData): v is { $slop: "doc"; blocks: DocData } {
  return !!v && typeof v === "object" && !Array.isArray(v) &&
    (v as Record<string, DocData>)["$slop"] === "doc" &&
    Array.isArray((v as Record<string, DocData>)["blocks"]);
}

/** Blocks -> data value for JSON/YAML/TOML emit. Never silent. */
export function blocksToData(blocks: DocBlock[], lang: string, losses: Losses): DocData {
  const data = blocks.filter((b) => b.kind === "data");
  const meta = blocks.filter((b) => b.kind === "meta");
  const rest = blocks.filter((b) => b.kind !== "data" && b.kind !== "meta");
  if (data.length === 1 && rest.length === 0) {
    const v = (data[0] as Extract<DocBlock, { kind: "data" }>).value;
    if (meta.length === 0) return v;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      losses.t1(`${lang}/meta`, "document metadata merged into data object");
      return { ...Object.assign({}, ...meta.map((m) => (m as Extract<DocBlock, { kind: "meta" }>).entries)), ...v };
    }
    losses.t1(`${lang}/meta`, "document metadata wrapped with data value");
    return { $meta: Object.assign({}, ...meta.map((m) => (m as Extract<DocBlock, { kind: "meta" }>).entries)), value: v };
  }
  if (rest.length > 0 && rest.every((b) => b.kind === "rule" || b.kind === "var" || b.kind === "comment")) {
    // stylesheet -> selector object; data->css/scss rebuilds rules from it
    losses.t1(`${lang}/stylesheet`, "stylesheet bridged as selector -> declarations object");
    const obj: Record<string, DocData> = {};
    const put = (bs: DocBlock[], into: Record<string, DocData>) => {
      for (const b of bs) {
        if (b.kind === "comment")
          losses.t1(`${lang}/stylesheet-comment`, "stylesheet comment dropped in data form");
        else if (b.kind === "var") into[`$${b.name}`] = b.value;
        else if (b.kind === "rule" && b.statement) {
          const sp = b.selector.indexOf(" ");
          into[sp < 0 ? b.selector : b.selector.slice(0, sp)] =
            sp < 0 ? "" : b.selector.slice(sp + 1);
        } else if (b.kind === "rule") {
          const existing = into[b.selector];
          const decls: Record<string, DocData> =
            existing && typeof existing === "object" && !Array.isArray(existing)
              ? existing : {};
          for (const d of b.declarations) decls[d.prop] = d.value;
          if (b.children?.length) put(b.children, decls);
          into[b.selector] = decls;
        }
      }
    };
    put(rest, obj);
    return obj;
  }
  losses.t1(`${lang}/document`,
    `document blocks bridged as {"$slop":"doc","blocks":[...]} (${blocks.length} blocks)`);
  const copy = JSON.parse(JSON.stringify(blocks)) as DocBlock[];
  if (lang === "toml") {
    // TOML has no null: table align null (default) becomes "left"
    const fix = (bs: DocBlock[]) => {
      for (const b of bs) {
        if (b.kind === "table" && b.align)
          b.align = b.align.map((a) => a ?? "left");
        if (b.kind === "quote" || b.kind === "footnoteDef" || b.kind === "element")
          fix(b.blocks);
        if (b.kind === "list") b.items.forEach((it) => fix(it.blocks));
      }
    };
    fix(copy);
  }
  return { $slop: "doc", blocks: copy as unknown as DocData };
}

/** Data value -> blocks for JSON/YAML/TOML lift. */
export function dataToBlocks(value: DocData): DocBlock[] {
  if (isDocWrapper(value)) return value.blocks as unknown as DocBlock[];
  return [{ kind: "data", value }];
}

// ---------------------------------------------------------------- YAML subset
// Block mappings/sequences, flow collections, quoted/plain scalars, block
// scalars (| >), comments, anchors/aliases/merge keys (expanded, T1),
// explicit tags, explicit (?) scalar keys, multi-doc (array, T1).
// Non-scalar complex keys and custom tags: T2, not guessed.

export function parseYaml(src: string, losses: Losses): DocData {
  const normalized = src.replace(/\r\n?/g, "\n");
  const docChunks: string[] = [];
  let cur: string[] = [];
  let sawSep = false;
  for (const l of normalized.split("\n")) {
    if (/^---(\s|$)/.test(l)) {
      if (sawSep || cur.some((x) => x.trim())) docChunks.push(cur.join("\n"));
      sawSep = true;
      cur = [];
      const rest = l.replace(/^---\s*/, "");
      if (rest) cur.push(rest);
      continue;
    }
    if (/^\.\.\.(\s|$)/.test(l)) continue;
    cur.push(l);
  }
  if (sawSep || cur.some((x) => x.trim())) docChunks.push(cur.join("\n"));
  const docs = docChunks.filter((d) =>
    d.split("\n").some((l) => l.trim() && !/^%(YAML|TAG)\s/.test(l)));
  if (docs.length > 1) {
    losses.t1("yaml/multi-doc",
      "multiple YAML documents bridged as an array of documents");
    return docs.map((d) => parseYamlDoc(d, losses));
  }
  return parseYamlDoc(docs[0] ?? "", losses);
}

function parseYamlDoc(src: string, losses: Losses): DocData {
  const rawLines = src.replace(/\r\n?/g, "\n").split("\n");
  type Line = { indent: number; text: string; raw: string; no: number };
  const lines: Line[] = [];
  rawLines.forEach((raw, i) => {
    if (/^---(\s|$)/.test(raw)) return;
    if (/^\.\.\.(\s|$)/.test(raw)) return;
    if (/^%(YAML|TAG)\s/.test(raw)) {
      losses.t1("yaml/directive", `YAML directive dropped: ${raw.trim()}`);
      return;
    }
    const stripped = stripYamlComment(raw);
    if (!stripped.trim()) return;
    lines.push({ indent: stripped.length - stripped.trimStart().length,
      text: stripped.trim(), raw, no: i + 1 });
  });
  if (!lines.length) return null;
  const anchors = new Map<string, DocData>();
  let anchorNote = false;
  const noteAnchor = () => {
    if (!anchorNote) {
      anchorNote = true;
      losses.t1("yaml/anchor",
        "YAML anchors/aliases/merge keys expanded to plain values; sharing identity is not preserved");
    }
  };
  const clone = (v: DocData): DocData =>
    v === null || typeof v !== "object" ? v : JSON.parse(JSON.stringify(v)) as DocData;
  const registerAnchor = (name: string, v: DocData) => {
    noteAnchor();
    if (anchors.has(name))
      losses.t1("yaml/anchor-redefined",
        `anchor &${name} redefined; later aliases see the new value`);
    anchors.set(name, clone(v));
    return v;
  };
  const aliasValue = (name: string): DocData => {
    noteAnchor();
    if (!anchors.has(name)) {
      losses.t2("yaml/alias", `alias *${name} has no preceding anchor &${name}`);
      return null;
    }
    return clone(anchors.get(name)!);
  };

  let pos = 0;
  const peek = () => lines[pos];

  function scalar(sIn: string): DocData {
    let s = sIn.trim();
    // anchor / tag prefixes, either order: &a !!str x, !!str &a x
    let anchor: string | undefined;
    let tag: string | undefined;
    for (;;) {
      const am = /^&([A-Za-z0-9_-]+)(?:\s+([\s\S]+))?$/.exec(s);
      if (am && (am[2] !== undefined || s.startsWith("&"))) {
        anchor = am[1]!;
        s = (am[2] ?? "").trim();
        if (!s) break;
        continue;
      }
      const tm = /^(!{1,2}[A-Za-z0-9_/-]+)(?:\s+([\s\S]+))?$/.exec(s);
      if (tm && tm[2] !== undefined) { tag = tm[1]!; s = tm[2]!.trim(); continue; }
      break;
    }
    const finish = (v: DocData): DocData => {
      let out = v;
      if (tag) {
        switch (tag) {
          case "!!str": out = out === null ? "null" : String(out); break;
          case "!!int": {
            if (typeof out === "number") out = Math.trunc(out);
            else {
              const t = String(out).replace(/_/g, "");
              const n = /^-?0x[0-9a-fA-F]+$/.test(t) ? parseInt(t, 16)
                : /^-?0o[0-7]+$/.test(t) ? parseInt(t.replace("0o", ""), 8) *
                    (t.startsWith("-") ? -1 : 1)
                : /^-?0b[01]+$/.test(t) ? parseInt(t.replace("0b", ""), 2) *
                    (t.startsWith("-") ? -1 : 1)
                : parseInt(t, 10);
              if (Number.isNaN(n))
                losses.t2("yaml/tag", `!!int value ${JSON.stringify(out)} is not an integer`);
              out = n;
            }
            break;
          }
          case "!!float":
            out = typeof out === "number" ? out : parseFloat(String(out));
            if (typeof out === "number" && Number.isNaN(out) &&
                !/nan/i.test(String(v)))
              losses.t2("yaml/tag", `!!float value ${JSON.stringify(v)} is not a number`);
            break;
          case "!!bool":
            out = out === true ||
              /^(true|True|TRUE|yes|Yes|YES|on|On|ON|y|Y)$/.test(String(out));
            break;
          case "!!null": out = null; break;
          case "!!seq": case "!!map": break;
          case "!!timestamp":
            losses.t1("yaml/timestamp",
              `timestamp ${String(out)} bridged as ISO string`);
            out = String(out);
            break;
          case "!!binary":
            losses.t1("yaml/binary", "!!binary bridged as base64 string");
            out = String(out).replace(/\s+/g, "");
            break;
          case "!!set": case "!!omap": case "!!pairs":
            losses.t2("yaml/tag", `YAML tag ${tag} is not modelled`);
            break;
          default:
            losses.t2("yaml/tag", `custom YAML tag ${tag} is not modelled`);
        }
      }
      return anchor ? registerAnchor(anchor, out) : out;
    };
    if (!s) return finish(null);
    const aliasM = /^\*([A-Za-z0-9_-]+)$/.exec(s);
    if (aliasM) return finish(aliasValue(aliasM[1]!));
    if (s.startsWith("[") || s.startsWith("{")) {
      const [v, end] = parseFlow(s, 0);
      if (s.slice(end).trim()) losses.t1("yaml/flow", `trailing content after flow value: ${s.slice(end).trim()}`);
      return finish(v);
    }
    if (s.startsWith('"')) { try { return finish(JSON.parse(s) as string); } catch { return finish(s.slice(1, -1)); } }
    if (s.startsWith("'")) return finish(s.slice(1, -1).replace(/''/g, "'"));
    if (/^(null|~|Null|NULL)$/.test(s)) return finish(null);
    if (/^(true|True|TRUE)$/.test(s)) return finish(true);
    if (/^(false|False|FALSE)$/.test(s)) return finish(false);
    const num = s.replace(/_/g, "");
    if (/^-?0x[0-9a-fA-F]+$/.test(num)) return finish(parseInt(num, 16));
    if (/^-?0o[0-7]+$/.test(num))
      return finish((num.startsWith("-") ? -1 : 1) *
        parseInt(num.replace(/^-?0o/, ""), 8));
    if (/^-?0b[01]+$/.test(num))
      return finish((num.startsWith("-") ? -1 : 1) *
        parseInt(num.replace(/^-?0b/, ""), 2));
    if (/^[+-]?(0|[1-9][0-9]*)$/.test(num)) return finish(parseInt(num, 10));
    if (/^[+-]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][+-]?[0-9]+)?$/.test(num) &&
        /[.eE]/.test(num))
      return finish(parseFloat(num));
    if (/^[+-]?\.(inf|Inf|INF)$/.test(s)) { losses.t1("yaml/inf", ".inf bridged as string"); return finish(s); }
    if (/^\.(nan|NaN|NAN)$/.test(s)) { losses.t1("yaml/nan", ".nan bridged as string"); return finish(s); }
    return finish(s);
  }

  function mergeInto(obj: Record<string, DocData>, v: DocData) {
    noteAnchor();
    const sources = Array.isArray(v) ? v : [v];
    for (const src of sources) {
      if (!src || typeof src !== "object" || Array.isArray(src)) {
        losses.t2("yaml/merge",
          "merge key << value is not a mapping (or list of mappings)");
        continue;
      }
      for (const [k, val] of Object.entries(src))
        if (!(k in obj)) obj[k] = clone(val);
    }
  }

  function parseFlow(s: string, i: number): [DocData, number] {
    const skip = () => { while (i < s.length && /\s/.test(s[i]!)) i++; };
    skip();
    const prefix = /^(&[A-Za-z0-9_-]+|!![A-Za-z]+)\s+/.exec(s.slice(i));
    if (prefix && /[[{\"']/.test(s[i + prefix[0].length] ?? "")) {
      const [v, e] = parseFlow(s, i + prefix[0].length);
      if (prefix[1]!.startsWith("&"))
        return [registerAnchor(prefix[1]!.slice(1), v), e];
      if (prefix[1] === "!!str") return [String(v), e];
      return [v, e];
    }
    const c = s[i];
    if (c === "[") {
      i++; const arr: DocData[] = []; skip();
      if (s[i] === "]") return [arr, i + 1];
      for (;;) {
        const [v, e] = parseFlow(s, i); arr.push(v); i = e; skip();
        if (s[i] === ",") { i++; continue; }
        if (s[i] === "]") { i++; break; }
        break;
      }
      return [arr, i];
    }
    if (c === "{") {
      i++; const obj: Record<string, DocData> = {};
      const explicit = new Set<string>(); skip();
      if (s[i] === "}") return [obj, i + 1];
      for (;;) {
        skip();
        let key: string;
        if (s[i] === '"' || s[i] === "'") {
          const [k, e] = parseFlow(s, i); key = String(k); i = e;
        } else {
          const m = /^[^:,{}[\]]+/.exec(s.slice(i))!; key = m[0].trim(); i += m[0].length;
        }
        skip(); if (s[i] === ":") i++;
        const [v, e] = parseFlow(s, i); i = e; skip();
        if (key === "<<") mergeInto(obj, v);
        else {
          if (explicit.has(key))
            losses.t1("yaml/duplicate-key",
              `duplicate mapping key ${JSON.stringify(key)}; last value wins`);
          explicit.add(key);
          obj[key] = v;
        }
        if (s[i] === ",") { i++; continue; }
        if (s[i] === "}") { i++; break; }
        break;
      }
      return [obj, i];
    }
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') { if (s[j] === "\\") j++; j++; }
      return [scalar(s.slice(i, j + 1)), j + 1];
    }
    if (c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== "'") j++;
      return [scalar(s.slice(i, j + 1)), j + 1];
    }
    const m = /^[^,\]}]+/.exec(s.slice(i));
    const tok = m ? m[0] : "";
    return [scalar(tok.trim()), i + tok.length];
  }

  // "key: rest" / "key:" at this line, or null. Keys may be quoted.
  function splitKey(t: string): { key: string; rest: string } | null {
    if (t.startsWith('"') || t.startsWith("'")) {
      const q = t[0]!; let j = 1;
      while (j < t.length && t[j] !== q) { if (q === '"' && t[j] === "\\") j++; j++; }
      const after = t.slice(j + 1);
      if (!/^\s*:( |$)/.test(after)) return null;
      return { key: String(scalar(t.slice(0, j + 1))), rest: after.replace(/^\s*:\s?/, "") };
    }
    const m = /^([^:\[\]{},#][^:]*?):(?:\s+(.*))?$/.exec(t);
    if (!m) return null;
    return { key: m[1]!.trim(), rest: m[2] ?? "" };
  }

  function blockScalar(header: string, parentIndent: number,
      headerLineNo: number): string {
    const folded = header.startsWith(">");
    const keep = header.includes("+"), strip = header.includes("-");
    const digitM = /[|>][+-]?(\d)|[|>](\d)[+-]?/.exec(header);
    const indicator = digitM ? parseInt(digitM[1] ?? digitM[2]!, 10) : 0;
    const rawBody: string[] = [];
    let lastNo = headerLineNo;
    for (let j = headerLineNo; j < rawLines.length; j++) {
      const raw = rawLines[j]!;
      const indent = raw.length - raw.trimStart().length;
      if (raw.trim() && indent <= parentIndent) break;
      rawBody.push(raw);
      lastNo = j + 1;
    }
    while (pos < lines.length && lines[pos]!.no <= lastNo) pos++;
    const firstNonBlank = rawBody.find((l) => l.trim());
    const base = indicator ? parentIndent + indicator
      : firstNonBlank
        ? firstNonBlank.length - firstNonBlank.trimStart().length
        : parentIndent + 1;
    const body = rawBody.map((l) =>
      l.trim() ? l.slice(Math.min(base, l.length)) : "");
    while (body.length && !body[body.length - 1]!.trim() &&
           rawBody[body.length - 1] !== undefined &&
           body.length > 0 && lastNo >= rawLines.length)
      body.pop();
    // trailing blank lines are chomping input, not content lines beyond
    // the final newline: count them, then trim for clip/strip
    let trailing = 0;
    while (body.length && body[body.length - 1] === "") {
      body.pop();
      trailing++;
    }
    let out: string;
    if (folded) {
      out = "";
      body.forEach((l, idx) => {
        if (idx === 0) { out = l; return; }
        if (!l) { out += "\n"; return; }
        out += (body[idx - 1] ? " " : "") + l;
      });
    } else out = body.join("\n");
    if (strip) return out;
    if (keep) return out + "\n" + "\n".repeat(trailing);
    return body.length ? out + "\n" : out;
  }

  // "&anchor" / "!!tag" alone (value is the following block), or
  // "&anchor |" style prefix before a block scalar header.
  function blockPrefix(rest: string):
      { anchor?: string; tag?: string; rest: string } | null {
    let anchor: string | undefined, tag: string | undefined, r = rest.trim();
    for (;;) {
      const am = /^&([A-Za-z0-9_-]+)(?:\s+([\s\S]+))?$/.exec(r);
      if (am) { anchor = am[1]!; r = (am[2] ?? "").trim(); continue; }
      const tm = /^(!{1,2}[A-Za-z0-9_/-]+)(?:\s+([\s\S]+))?$/.exec(r);
      if (tm) { tag = tm[1]!; r = (tm[2] ?? "").trim(); continue; }
      break;
    }
    if (!anchor && !tag) return null;
    if (r && !/^[|>][+-]?\d?$/.test(r)) return null;
    return { anchor, tag, rest: r };
  }
  const applyBlockPrefix = (
      pre: { anchor?: string; tag?: string }, v: DocData): DocData => {
    let out = v;
    if (pre.tag === "!!str") out = String(out);
    else if (pre.tag && pre.tag !== "!!seq" && pre.tag !== "!!map")
      losses.t2("yaml/tag", `YAML tag ${pre.tag} on a block value is not modelled`);
    return pre.anchor ? registerAnchor(pre.anchor, out) : out;
  };

  function parseNode(minIndent: number): DocData {
    const line = peek();
    if (!line || line.indent < minIndent) return null;
    const indent = line.indent;
    const alone = blockPrefix(line.text);
    if (alone && !alone.rest) {
      pos++;
      const v = peek() && peek()!.indent >= indent
        ? parseNode(peek()!.indent) : null;
      return applyBlockPrefix(alone, v);
    }
    if (line.text === "-" || line.text.startsWith("- ")) {
      const arr: DocData[] = [];
      while (peek() && peek()!.indent === indent &&
             (peek()!.text === "-" || peek()!.text.startsWith("- "))) {
        const cur = peek()!;
        const rest = cur.text.slice(1).trim();
        const pre = blockPrefix(rest);
        if (/^[|>][+-]?\d?$/.test(rest) || (pre && pre.rest)) {
          pos++;
          arr.push(applyBlockPrefix(pre ?? {},
            blockScalar(pre?.rest ?? rest, indent, cur.no)));
          continue;
        }
        if (pre && !pre.rest) {
          pos++;
          arr.push(applyBlockPrefix(pre,
            peek() && peek()!.indent > indent ? parseNode(peek()!.indent) : null));
          continue;
        }
        if (!rest) { pos++; arr.push(parseNode(indent + 1)); continue; }
        // "- &a key: 1" anchored inline map
        const anchored = /^&([A-Za-z0-9_-]+)\s+([\s\S]+)$/.exec(rest);
        const virtualIndent = indent + (cur.text.length - cur.text.slice(1).trimStart().length);
        lines[pos] = { ...cur, indent: virtualIndent,
          text: anchored ? anchored[2]! : rest };
        const item = parseNode(virtualIndent);
        arr.push(anchored ? registerAnchor(anchored[1]!, item) : item);
      }
      return arr;
    }
    const isMapLine = (t: string) => !!splitKey(t) || t.startsWith("? ");
    if (isMapLine(line.text)) {
      const obj: Record<string, DocData> = {};
      const explicit = new Set<string>();
      const assign = (key: string, val: DocData) => {
        if (key === "<<") { mergeInto(obj, val); return; }
        if (explicit.has(key))
          losses.t1("yaml/duplicate-key",
            `duplicate mapping key ${JSON.stringify(key)}; last value wins`);
        explicit.add(key);
        obj[key] = val;
      };
      while (peek() && peek()!.indent === indent && isMapLine(peek()!.text)) {
        let entry = splitKey(peek()!.text);
        if (!entry) {
          // explicit key: "? key" then ": value" on the next line
          const keyText = peek()!.text.slice(2).trim();
          pos++;
          let key: string;
          if (/^[[{]/.test(keyText)) {
            losses.t2("yaml/complex-key",
              `non-scalar YAML mapping key ${keyText} is not modelled`);
            key = keyText;
          } else key = String(scalar(keyText));
          const valLine = peek();
          if (!valLine || valLine.indent !== indent ||
              !(valLine.text === ":" || valLine.text.startsWith(": "))) {
            losses.t2("yaml/complex-key",
              `explicit key ? ${keyText} has no following ": value" line`);
            assign(key, null);
            continue;
          }
          entry = { key, rest: valLine.text.slice(1).trim() };
        }
        pos++;
        const pre = entry.rest ? blockPrefix(entry.rest) : null;
        let val: DocData;
        if (/^[|>][+-]?\d?$/.test(entry.rest.trim()) || (pre && pre.rest)) {
          val = applyBlockPrefix(pre ?? {},
            blockScalar(pre?.rest ?? entry.rest.trim(), indent,
              lines[pos - 1]!.no));
        } else if (pre && !pre.rest) {
          val = applyBlockPrefix(pre,
            peek() && peek()!.indent > indent ? parseNode(peek()!.indent)
            : peek() && peek()!.indent === indent &&
                (peek()!.text === "-" || peek()!.text.startsWith("- "))
              ? parseNode(indent) : null);
        } else if (entry.rest) {
          val = scalar(entry.rest);
        } else if (peek() && peek()!.indent > indent) {
          val = parseNode(peek()!.indent);
        } else if (peek() && peek()!.indent === indent &&
                   (peek()!.text === "-" || peek()!.text.startsWith("- "))) {
          val = parseNode(indent); // sequences may sit at key indent
        } else val = null;
        assign(entry.key, val);
      }
      return obj;
    }
    pos++;
    return scalar(line.text);
  }

  const value = parseNode(lines[0]!.indent);
  if (pos < lines.length)
    losses.t2(lines[pos]!.text.startsWith("? ")
        ? "yaml/complex-key" : "yaml/parse",
      `unparsed YAML from line ${lines[pos]!.no}: ${lines[pos]!.text}`);
  return value;
}

function stripYamlComment(raw: string): string {
  let inS = false, inD = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (inD) { if (c === "\\") i++; else if (c === '"') inD = false; }
    else if (inS) { if (c === "'") inS = false; }
    else if (c === '"') inD = true;
    else if (c === "'") inS = true;
    else if (c === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) return raw.slice(0, i).trimEnd();
  }
  return raw.trimEnd();
}

const YAML_PLAIN_BAD = /^[-?:,[\]{}#&*!|>'"%@`]|:\s|\s#|^\s|\s$|^$|^(null|~|true|false|True|False|TRUE|FALSE|Null|NULL|yes|no|on|off|Yes|No|On|Off|YES|NO|ON|OFF|<<)$|^[+-]?[0-9][0-9_]*(\.[0-9]*)?([eE][+-]?[0-9]+)?$|^[+-]?\.[0-9]+$|^-?0[xob][0-9a-fA-F]+$|^[+-]?\.(inf|Inf|INF|nan|NaN|NAN)$|^\d{4}-\d{2}-\d{2}([Tt ]\d{2}:\d{2}(:\d{2})?)?$/;
export function yamlScalar(v: DocData): string {
  if (v === null) return "null";
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  if (typeof v === "string")
    return YAML_PLAIN_BAD.test(v) || v.includes("\n") ? JSON.stringify(v) : v;
  return JSON.stringify(v);
}

export function emitYaml(value: DocData): string {
  const lines: string[] = [];
  const isObj = (v: DocData): v is Record<string, DocData> =>
    !!v && typeof v === "object" && !Array.isArray(v);
  // prefix is "" (bare), "key:" or "- " / "- key:"
  const write = (v: DocData, indent: number, prefix: string) => {
    const pad = " ".repeat(indent);
    if (Array.isArray(v) && v.length) {
      if (prefix) lines.push(`${pad}${prefix.trimEnd()}`);
      const itemIndent = prefix ? indent + 2 : indent;
      for (const item of v) writeItem(item, itemIndent);
      return;
    }
    if (isObj(v) && Object.keys(v).length) {
      if (prefix) lines.push(`${pad}${prefix.trimEnd()}`);
      const entryIndent = prefix ? indent + 2 : indent;
      for (const [k, val] of Object.entries(v))
        write(val, entryIndent, `${yamlScalar(k)}:`);
      return;
    }
    const scalar = Array.isArray(v) ? "[]" : isObj(v) ? "{}" : yamlScalar(v);
    lines.push(`${pad}${prefix}${prefix && !prefix.endsWith(" ") ? " " : ""}${scalar}`);
  };
  const writeItem = (item: DocData, indent: number) => {
    const pad = " ".repeat(indent);
    if (isObj(item) && Object.keys(item).length) {
      Object.entries(item).forEach(([k, val], idx) => {
        if (idx === 0) write(val, indent, `- ${yamlScalar(k)}:`);
        else write(val, indent + 2, `${yamlScalar(k)}:`);
      });
      return;
    }
    if (Array.isArray(item) && item.length) {
      lines.push(`${pad}-`);
      for (const sub of item) writeItem(sub, indent + 2);
      return;
    }
    write(item, indent, "- ");
  };
  write(value, 0, "");
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- TOML subset
// key=value, [table], [[array-of-tables]], dotted keys, inline tables,
// arrays, basic/literal (multiline) strings, numbers, booleans. Datetimes
// lift as strings (T1). Null has no TOML form: T2 at emit, key omitted.

export function parseToml(src: string, losses: Losses): DocData {
  const root: Record<string, DocData> = {};
  let cur: Record<string, DocData> = root;
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;

  const explicitTables = new Set<string>();
  const ensureTable = (path: string[], explicit = false):
      Record<string, DocData> => {
    let node: Record<string, DocData> = root;
    const walked: string[] = [];
    for (const p of path) {
      walked.push(p);
      const next = node[p];
      if (Array.isArray(next)) {
        if (explicit && walked.length === path.length)
          losses.t2("toml/duplicate-table",
            `table [${path.join(".")}] redefines an array of tables`);
        const last = next[next.length - 1];
        node = (last && typeof last === "object" && !Array.isArray(last))
          ? last as Record<string, DocData> : (next.push({}), next[next.length - 1] as Record<string, DocData>);
      } else if (next && typeof next === "object") node = next as Record<string, DocData>;
      else if (next !== undefined) {
        losses.t2("toml/duplicate-key",
          `table [${path.join(".")}] conflicts with an earlier value`);
        const t: Record<string, DocData> = {}; node[p] = t; node = t;
      } else { const t: Record<string, DocData> = {}; node[p] = t; node = t; }
    }
    if (explicit) {
      const id = path.join("\u0000");
      if (explicitTables.has(id))
        losses.t2("toml/duplicate-table",
          `table [${path.join(".")}] is defined twice`);
      explicitTables.add(id);
    }
    return node;
  };

  function parseValue(s: string, pos: { i: number }): DocData {
    const skip = () => { while (pos.i < s.length && /[ \t\n]/.test(s[pos.i]!)) pos.i++; };
    skip();
    const rest = s.slice(pos.i);
    if (rest.startsWith('"""') || rest.startsWith("'''")) {
      const q = rest.slice(0, 3);
      const end = s.indexOf(q, pos.i + 3);
      const body = end < 0 ? s.slice(pos.i + 3) : s.slice(pos.i + 3, end);
      pos.i = end < 0 ? s.length : end + 3;
      const trimmed = body.replace(/^\n/, "");
      return q === '"""' ? unescapeTomlBasic(trimmed) : trimmed;
    }
    if (rest.startsWith('"')) {
      let j = pos.i + 1;
      while (j < s.length && s[j] !== '"') { if (s[j] === "\\") j++; j++; }
      const raw = s.slice(pos.i + 1, j); pos.i = j + 1;
      return unescapeTomlBasic(raw);
    }
    if (rest.startsWith("'")) {
      const end = s.indexOf("'", pos.i + 1);
      const v = end < 0 ? s.slice(pos.i + 1) : s.slice(pos.i + 1, end);
      pos.i = end < 0 ? s.length : end + 1;
      return v;
    }
    if (rest.startsWith("[")) {
      pos.i++; const arr: DocData[] = [];
      for (;;) {
        skip(); stripTomlComment(s, pos); skip();
        if (s[pos.i] === "]") { pos.i++; break; }
        if (pos.i >= s.length) break;
        arr.push(parseValue(s, pos)); skip(); stripTomlComment(s, pos); skip();
        if (s[pos.i] === ",") { pos.i++; continue; }
        if (s[pos.i] === "]") { pos.i++; break; }
        break;
      }
      return arr;
    }
    if (rest.startsWith("{")) {
      pos.i++; const obj: Record<string, DocData> = {};
      for (;;) {
        skip();
        if (s[pos.i] === "}") { pos.i++; break; }
        if (pos.i >= s.length) break;
        const keys = parseTomlKeys(s, pos);
        skip(); if (s[pos.i] === "=") pos.i++;
        const v = parseValue(s, pos);
        setDotted(obj, keys, v);
        skip();
        if (s[pos.i] === ",") { pos.i++; continue; }
        if (s[pos.i] === "}") { pos.i++; break; }
        break;
      }
      return obj;
    }
    const m = /^[^\s,\]}#]+(?:[ \t][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]+)?)?)?/.exec(rest);
    const tok = m ? m[0] : "";
    pos.i += tok.length;
    if (tok === "true") return true;
    if (tok === "false") return false;
    if (/^[+-]?(inf|nan)$/.test(tok)) { losses.t1("toml/inf-nan", `${tok} bridged as string`); return tok; }
    if (/^[+-]?0x[0-9a-fA-F_]+$/.test(tok)) return parseInt(tok.replace(/_/g, ""), 16);
    if (/^[+-]?0o[0-7_]+$/.test(tok)) return parseInt(tok.replace(/^[+-]?0o/, "").replace(/_/g, ""), 8);
    if (/^[+-]?0b[01_]+$/.test(tok)) return parseInt(tok.replace(/^[+-]?0b/, "").replace(/_/g, ""), 2);
    if (/^[+-]?0[0-9]/.test(tok) || /__/.test(tok) || /_$/.test(tok)) {
      losses.t2("toml/parse", `invalid TOML number: ${tok}`);
      return tok;
    }
    if (/^[+-]?[0-9][0-9_]*$/.test(tok)) return parseInt(tok.replace(/_/g, ""), 10);
    if (/^[+-]?[0-9][0-9_]*(\.[0-9_]+)?([eE][+-]?[0-9]+)?$/.test(tok) && /[.eE]/.test(tok))
      return parseFloat(tok.replace(/_/g, ""));
    if (/^\d{4}-\d{2}-\d{2}/.test(tok) || /^\d{2}:\d{2}/.test(tok)) {
      losses.t1("toml/datetime", `datetime ${tok} bridged as string`);
      return tok;
    }
    losses.t2("toml/parse", `unrecognised TOML value: ${tok}`);
    return tok;
  }

  function stripTomlComment(s: string, pos: { i: number }) {
    if (s[pos.i] === "#") while (pos.i < s.length && s[pos.i] !== "\n") pos.i++;
  }

  function parseTomlKeys(s: string, pos: { i: number }): string[] {
    const keys: string[] = [];
    for (;;) {
      while (pos.i < s.length && /[ \t]/.test(s[pos.i]!)) pos.i++;
      if (s[pos.i] === '"' || s[pos.i] === "'") {
        const q = s[pos.i]!; let j = pos.i + 1;
        while (j < s.length && s[j] !== q) { if (q === '"' && s[j] === "\\") j++; j++; }
        const raw = s.slice(pos.i + 1, j);
        keys.push(q === '"' ? unescapeTomlBasic(raw) : raw);
        pos.i = j + 1;
      } else {
        const m = /^[A-Za-z0-9_-]+/.exec(s.slice(pos.i));
        if (!m) break;
        keys.push(m[0]); pos.i += m[0].length;
      }
      while (pos.i < s.length && /[ \t]/.test(s[pos.i]!)) pos.i++;
      if (s[pos.i] === ".") { pos.i++; continue; }
      break;
    }
    return keys;
  }

  function setDotted(obj: Record<string, DocData>, keys: string[], v: DocData) {
    let node = obj;
    for (const k of keys.slice(0, -1)) {
      const next = node[k];
      if (next && typeof next === "object" && !Array.isArray(next)) node = next as Record<string, DocData>;
      else if (next !== undefined) {
        losses.t2("toml/duplicate-key",
          `dotted key ${keys.join(".")} conflicts with an earlier value at ${k}`);
        const t: Record<string, DocData> = {}; node[k] = t; node = t;
      } else { const t: Record<string, DocData> = {}; node[k] = t; node = t; }
    }
    if (keys.length) {
      const last = keys[keys.length - 1]!;
      if (last in node)
        losses.t2("toml/duplicate-key",
          `key ${keys.join(".")} is defined twice`);
      node[last] = v;
    }
  }

  while (i < lines.length) {
    let line = lines[i]!.trim(); i++;
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[[")) {
      const end = line.indexOf("]]");
      const inner = end < 0 ? line.slice(2) : line.slice(2, end);
      const pos = { i: 0 };
      const keys = parseTomlKeys(inner, pos);
      const parent = ensureTable(keys.slice(0, -1));
      const lastKey = keys[keys.length - 1]!;
      if (!Array.isArray(parent[lastKey])) parent[lastKey] = [];
      const entry: Record<string, DocData> = {};
      (parent[lastKey] as DocData[]).push(entry);
      cur = entry;
      continue;
    }
    if (line.startsWith("[")) {
      const end = line.indexOf("]");
      const inner = end < 0 ? line.slice(1) : line.slice(1, end);
      const pos = { i: 0 };
      cur = ensureTable(parseTomlKeys(inner, pos), true);
      continue;
    }
    // key = value; value may span lines (array / multiline string)
    while (i < lines.length && !tomlValueComplete(line)) line += "\n" + lines[i++]!;
    const pos = { i: 0 };
    const keys = parseTomlKeys(line, pos);
    while (pos.i < line.length && /[ \t]/.test(line[pos.i]!)) pos.i++;
    if (line[pos.i] !== "=") {
      losses.t2("toml/parse", `unparsed TOML line: ${line}`);
      continue;
    }
    pos.i++;
    setDotted(cur, keys, parseValue(line, pos));
  }
  return root;
}

function tomlValueComplete(line: string): boolean {
  const eq = line.indexOf("=");
  if (eq < 0) return true;
  const v = line.slice(eq + 1).trim();
  if (v.startsWith('"""') || v.startsWith("'''"))
    return v.indexOf(v.slice(0, 3), 3) >= 0;
  let depth = 0, inS = false, inD = false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i]!;
    if (inD) { if (c === "\\") i++; else if (c === '"') inD = false; }
    else if (inS) { if (c === "'") inS = false; }
    else if (c === '"') inD = true;
    else if (c === "'") inS = true;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    else if (c === "#") break;
  }
  return depth <= 0;
}

function unescapeTomlBasic(s: string): string {
  return s.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_m, e: string) => {
    switch (e) {
      case "n": return "\n"; case "t": return "\t"; case "r": return "\r";
      case '"': return '"'; case "\\": return "\\"; case "b": return "\b";
      case "f": return "\f"; case "e": return "\x1b";
      default:
        if (e.startsWith("u") || e.startsWith("U"))
          return String.fromCodePoint(parseInt(e.slice(1), 16));
        return e;
    }
  }).replace(/\\\n\s*/g, "");
}

const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/;
export const tomlKey = (k: string) => TOML_BARE_KEY.test(k) ? k : JSON.stringify(k);

export function emitToml(value: DocData, losses: Losses): string {
  let root: Record<string, DocData>;
  if (value && typeof value === "object" && !Array.isArray(value)) root = value;
  else {
    losses.t1("toml/root", "TOML root must be a table; value wrapped as { value = ... }");
    root = { value };
  }
  const out: string[] = [];
  const inline = (v: DocData, path: string): string | null => {
    if (v === null) {
      losses.t2("toml/null", `null at ${path} has no TOML form; omitted`);
      return null;
    }
    if (typeof v === "string") return JSON.stringify(v);
    if (typeof v === "boolean" || typeof v === "number") return String(v);
    if (Array.isArray(v)) {
      const items = v.map((x, idx) => inline(x, `${path}[${idx}]`)).filter((x) => x !== null);
      return `[${items.join(", ")}]`;
    }
    const parts: string[] = [];
    for (const [k, val] of Object.entries(v)) {
      const s = inline(val, `${path}.${k}`);
      if (s !== null) parts.push(`${tomlKey(k)} = ${s}`);
    }
    return `{ ${parts.join(", ")} }`;
  };
  const isTable = (v: DocData): v is Record<string, DocData> =>
    !!v && typeof v === "object" && !Array.isArray(v);
  const isTableArray = (v: DocData): v is Record<string, DocData>[] =>
    Array.isArray(v) && v.length > 0 && v.every(isTable);

  const emitTable = (table: Record<string, DocData>, path: string[]) => {
    const deferred: [string, DocData][] = [];
    for (const [k, v] of Object.entries(table)) {
      if (isTable(v) || isTableArray(v)) { deferred.push([k, v]); continue; }
      const s = inline(v, [...path, k].join("."));
      if (s !== null) out.push(`${tomlKey(k)} = ${s}`);
    }
    for (const [k, v] of deferred) {
      const p = [...path, k];
      if (isTableArray(v)) {
        for (const entry of v) {
          out.push("", `[[${p.map(tomlKey).join(".")}]]`);
          emitTable(entry, p);
        }
      } else if (isTable(v)) {
        // skip empty intermediate tables that only hold sub-tables
        const hasScalar = Object.values(v).some((x) => !isTable(x) && !isTableArray(x));
        if (hasScalar || Object.keys(v).length === 0)
          out.push("", `[${p.map(tomlKey).join(".")}]`);
        emitTable(v, p);
      }
    }
  };
  emitTable(root, []);
  return out.join("\n").replace(/^\n+/, "") + "\n";
}

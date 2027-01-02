// Markup/data/schema/diagram/regex/grammar presets (MEGACOOK track G).
//
// One file, five shared models — never N^2 converters:
//   data     DocData value (CSV/TSV/INI/dotenv/properties/plist/GeoJSON,
//            BibTeX/graph/grammar/regex/iCalendar/vCard/music shapes)
//   element  DocBlock element tree (SVG/KML/GPX; MusicXML lifts to music)
//   schema   IR struct/enum/alias/fn decls, same model as GraphQL/Protobuf/
//            Thrift in misc.ts (JSON Schema/OpenAPI/AsyncAPI/Avro/
//            Cap'n Proto/FlatBuffers/Parquet schema)
//   graph    {kind,nodes,edges} (Mermaid/PlantUML/DOT/D2)
//   grammar  {name?,rules:[{name,expr}]} (EBNF/PEG/ANTLR/tree-sitter)
//   regex    {pattern,flags} with per-flavor feature gates
//   music    {title?,notes:[{pitch,duration}]} (ABC/LilyPond/MusicXML)
//
// Contract as everywhere in slop: named subset, T1 bridged+reported,
// T2 refused, never silent. A shape a target cannot hold refuses T2
// naming the shape it needs instead of emitting plausible garbage.
// MIDI is deliberately NOT here: it is a binary format and this preset
// surface is text; it stays taxonomy-registered (see .agents/PRD.md appendix A).
import type {ViewDecl as Decl, ViewModule as Module, ViewParam as Param, ViewType as Type} from "../ir";
import {T} from "../ir";
import {
  blocksToData, dataToBlocks, docDecls, isDocMarker, parseYaml,
  type DocBlock, type DocData,
} from "../doc-ir";
import { Losses } from "../loss";
import { definePreset, type Semantics } from "../preset";

const DATA_SEM: Semantics = {
  intOverflow: "bigint", division: "float", truthiness: "strict-bool",
  null: "null", string: "utf8", async: "none", memory: "gc",
};
const SCHEMA_SEM: Semantics = {
  intOverflow: "wrap", division: "float", truthiness: "strict-bool",
  null: "null", string: "utf8", async: "none", memory: "gc",
};

type Obj = Record<string, DocData>;
const isObj = (v: unknown): v is Obj =>
  !!v && typeof v === "object" && !Array.isArray(v);
const asObj = (v: DocData): Obj | null => (isObj(v) ? v : null);

/** Doc blocks of a module; code/native decls refuse T2 (no fake data). */
function moduleDocBlocks(module: Module, lang: string, losses: Losses): DocBlock[] {
  const blocks: DocBlock[] = [];
  const hasDoc = module.decls.some((d) => d.kind === "doc");
  for (const d of module.decls) {
    if (d.kind === "doc") blocks.push(...d.blocks);
    else if (d.kind === "comment") blocks.push({ kind: "comment", text: d.text });
    else if (isDocMarker(d) && hasDoc) continue;
    else if (d.kind === "native")
      losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as ${lang}`);
    else
      losses.t2(`${lang}/shape`,
        `${d.kind} declaration "${"name" in d ? d.name : ""}" has no ${lang} form; ` +
        `${lang} holds data/documents, not program declarations`);
  }
  return blocks;
}

type DataPreset = {
  id: string; name: string; extensions: string[];
  lift(source: string, losses: Losses): DocBlock[];
  emit(blocks: DocBlock[], losses: Losses): string;
};
function defineData(p: DataPreset) {
  return definePreset({
    schema: "slop.preset/1", id: p.id, name: p.name,
    extensions: p.extensions, semantics: DATA_SEM,
    lift(source) {
      const losses = new Losses();
      return { module: { decls: docDecls(p.lift(source, losses)) }, losses };
    },
    emit(module) {
      const losses = new Losses();
      const lang = p.id.replace("lang/", "");
      return { code: p.emit(moduleDocBlocks(module, lang, losses), losses), losses };
    },
  });
}
/** Preset whose whole model is one DocData value. */
function defineValue(
  id: string, name: string, extensions: string[],
  lift: (source: string, losses: Losses) => DocData,
  emit: (value: DocData, losses: Losses) => string,
) {
  const lang = id.replace("lang/", "");
  return defineData({
    id, name, extensions,
    lift: (s, l) => dataToBlocks(lift(s, l)),
    emit: (blocks, l) => emit(blocksToData(blocks, lang, l), l),
  });
}
function defineSchema(
  id: string, name: string, extensions: string[],
  lift: (source: string, losses: Losses) => Decl[],
  emit: (decls: Decl[], losses: Losses) => string,
) {
  const lang = id.replace("lang/", "");
  return definePreset({
    schema: "slop.preset/1", id, name, extensions, semantics: SCHEMA_SEM,
    lift(source) {
      const losses = new Losses();
      return { module: { decls: lift(source, losses) }, losses };
    },
    emit(module) {
      const losses = new Losses();
      const decls: Decl[] = [];
      for (const d of module.decls) {
        if (d.kind === "doc" || (isDocMarker(d))) {
          losses.t2(`${lang}/shape`,
            `document blocks have no ${name} form; ${name} declares types/operations`);
        } else if (d.kind === "native") {
          losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as ${lang}`);
        } else if (d.kind === "fn" && d.body.length) {
          losses.t2(`${lang}/fn-body`,
            `fn ${d.name} has a body; ${name} declares shapes only — implement it in host code`);
        } else decls.push(d);
      }
      return { code: emit(decls, losses), losses };
    },
  });
}

const shapeT2 = (losses: Losses, lang: string, want: string, got: DocData) =>
  losses.t2(`${lang}/shape`,
    `${lang} needs ${want}; got ${Array.isArray(got) ? "array" : got === null ? "null" : typeof got}` +
    (isObj(got) ? ` with keys [${Object.keys(got).slice(0, 8).join(", ")}]` : ""));

/** Scalar -> string for string-only formats; nested refuses T2. */
function scalarStr(v: DocData, lang: string, losses: Losses, where: string): string | null {
  if (typeof v === "string") return v;
  if (v === null) { losses.t1(`${lang}/null`, `null at ${where} bridged as empty string`); return ""; }
  if (typeof v === "number" || typeof v === "boolean") {
    losses.t1(`${lang}/scalar`, `${typeof v} at ${where} bridged as string "${v}"`);
    return String(v);
  }
  losses.t2(`${lang}/shape`, `nested value at ${where} has no ${lang} form`);
  return null;
}

// ================================================================ tabular
function parseDelimited(src: string, delimIn: string, lang: string, losses: Losses): DocData {
  let delim = delimIn;
  if (lang === "csv" && delim === ",") {
    // European CSV sniffing: no commas in the header but a consistent
    // ; / tab / | delimiter across rows -> that is the delimiter (T1).
    const lines = src.replace(/\r\n?/g, "\n").split("\n")
      .filter((l) => l.trim() !== "");
    const countOutside = (line: string, d: string) => {
      let n = 0, inQ = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') inQ = !inQ;
        else if (!inQ && line[i] === d) n++;
      }
      return n;
    };
    if (lines.length && countOutside(lines[0]!, ",") === 0) {
      for (const cand of [";", "\t", "|"]) {
        const counts = lines.map((l) => countOutside(l, cand));
        if (counts[0]! > 0 && counts.every((n) => n === counts[0])) {
          delim = cand;
          losses.t1("csv/delimiter",
            `delimiter sniffed as ${cand === "\t" ? "tab" : JSON.stringify(cand)} (no commas in header)`);
          break;
        }
      }
    }
  }
  const rows: string[][] = [];
  if (delim === "," || delim === ";" || delim === "|") {
    // RFC 4180: quoted fields, "" escapes, CRLF, embedded newlines.
    let row: string[] = [], field = "", inQ = false, started = false;
    const pushField = () => { row.push(field); field = ""; };
    const pushRow = () => { pushField(); rows.push(row); row = []; started = false; };
    for (let i = 0; i < src.length; i++) {
      const c = src[i]!;
      if (inQ) {
        if (c === '"') {
          if (src[i + 1] === '"') { field += '"'; i++; }
          else inQ = false;
        } else field += c;
        continue;
      }
      if (c === '"' && field === "") { inQ = true; started = true; continue; }
      if (c === delim) { pushField(); started = true; continue; }
      if (c === "\r") continue;
      if (c === "\n") { if (started || row.length || field) pushRow(); continue; }
      field += c; started = true;
    }
    if (inQ) losses.t2(`${lang}/parse`, "unterminated quoted field");
    if (started || row.length || field) pushRow();
  } else {
    for (const line of src.replace(/\r\n?/g, "\n").split("\n"))
      if (line !== "") rows.push(line.split(delim));
  }
  if (!rows.length) return [];
  const header = rows[0]!;
  if (new Set(header).size !== header.length)
    losses.t2(`${lang}/duplicate-header`,
      `duplicate column names [${header.join(", ")}] cannot lift to row objects`);
  if (header.some((h) => h === ""))
    losses.t2(`${lang}/header`, "empty column name in header row");
  const out: Obj[] = [];
  rows.slice(1).forEach((r, i) => {
    if (r.length !== header.length) {
      losses.t2(`${lang}/ragged`,
        `row ${i + 2} has ${r.length} fields, header has ${header.length}`);
      return;
    }
    const o: Obj = {};
    header.forEach((h, j) => { o[h] = r[j]!; });
    out.push(o);
  });
  return out;
}

function emitDelimited(value: DocData, delim: string, lang: string, losses: Losses): string {
  if (!Array.isArray(value)) { shapeT2(losses, lang, "an array of row objects", value); return ""; }
  if (!value.length) return "";
  let header: string[];
  let rows: (string | null)[][];
  if (value.every(isObj)) {
    header = [];
    for (const r of value as Obj[])
      for (const k of Object.keys(r)) if (!header.includes(k)) header.push(k);
    rows = (value as Obj[]).map((r, i) =>
      header.map((h) => (h in r ? scalarStr(r[h]!, lang, losses, `row ${i}.${h}`) : "")));
  } else if (value.every((r) => Array.isArray(r))) {
    // Array of arrays: first row is the header (same subset as lift).
    const strs = (value as DocData[][]).map((r, i) =>
      r.map((c, j) => scalarStr(c, lang, losses, `row ${i}[${j}]`)));
    header = (strs[0] ?? []).map((s) => s ?? "");
    rows = strs.slice(1);
  } else {
    shapeT2(losses, lang, "an array of row objects (or array of arrays)", value);
    return "";
  }
  const cell = (s: string | null): string => {
    if (s === null) return "";
    if (delim === "\t") {
      if (/[\t\n\r]/.test(s))
        losses.t2("tsv/cell", `cell containing tab/newline has no TSV form: ${JSON.stringify(s.slice(0, 40))}`);
      return s.replace(/[\t\r\n]/g, " ");
    }
    return s.includes(delim) || /[",\n\r]/.test(s)
      ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(cell).join(delim)).join("\n") + "\n";
}

// ================================================================ key-value
/** Flatten nested objects for flat formats; arrays repeat the key. */
function flatten(
  value: Obj, joiner: string, lang: string, losses: Losses,
): [string, DocData][] {
  const out: [string, DocData][] = [];
  const walk = (prefix: string, v: DocData) => {
    if (isObj(v)) {
      if (prefix)
        losses.t1(`${lang}/nested`, `nested object at ${prefix} flattened with "${joiner}"`);
      for (const [k, sub] of Object.entries(v))
        walk(prefix ? `${prefix}${joiner}${k}` : k, sub);
    } else if (Array.isArray(v)) {
      for (const item of v) walk(prefix, item);
    } else out.push([prefix, v]);
  };
  walk("", value);
  return out;
}

function parseIni(src: string, losses: Losses): DocData {
  const root: Obj = {};
  let cur: Obj = root;
  let comments = 0;
  const iniLines = src.replace(/\r\n?/g, "\n").split("\n");
  for (let li = 0; li < iniLines.length; li++) {
    let raw = iniLines[li]!;
    while (/\\\s*$/.test(raw) && li + 1 < iniLines.length)
      raw = raw.replace(/\\\s*$/, "") + iniLines[++li]!.trim();
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith(";") || line.startsWith("#")) { comments++; continue; }
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      const name = sec[1]!.trim();
      if (!isObj(root[name])) root[name] = {};
      cur = root[name] as Obj;
      continue;
    }
    const eq = line.indexOf("=");
    const colon = line.indexOf(":");
    const cut = eq >= 0 ? eq : colon;
    if (cut < 0) {
      if (/^[A-Za-z0-9_.-]+$/.test(line)) {
        losses.t1("ini/flag", `bare key "${line}" bridged as "true"`);
        if (!(line in cur)) cur[line] = "true";
        continue;
      }
      losses.t2("ini/parse", `line without key/value separator: ${line}`);
      continue;
    }
    const key = line.slice(0, cut).trim();
    let val = line.slice(cut + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))))
      val = val.slice(1, -1);
    else {
      // inline comment after whitespace, unquoted values only
      const m = /\s[;#]/.exec(val);
      if (m) { val = val.slice(0, m.index).trimEnd(); comments++; }
    }
    if (key in cur) {
      const prev = cur[key]!;
      cur[key] = Array.isArray(prev) ? [...prev, val] : [prev, val];
    } else cur[key] = val;
  }
  if (comments) losses.t1("ini/comment", `${comments} comment(s) dropped; INI model holds sections/keys only`);
  return root;
}

function emitIni(value: DocData, losses: Losses): string {
  const obj = asObj(value);
  if (!obj) { shapeT2(losses, "ini", "an object of sections/keys", value); return ""; }
  const lines: string[] = [];
  const scalarLine = (k: string, v: DocData) => {
    const s = scalarStr(v, "ini", losses, k);
    if (s !== null) lines.push(`${k} = ${/^\s|\s$|[;#]/.test(s) ? JSON.stringify(s) : s}`);
  };
  const sections: [string, Obj][] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (isObj(v)) sections.push([k, v]);
    else if (Array.isArray(v)) for (const item of v) scalarLine(k, item);
    else scalarLine(k, v);
  }
  for (const [name, section] of sections) {
    lines.push("", `[${name}]`);
    for (const [k, v] of flatten(section, ".", "ini", losses)) scalarLine(k, v);
  }
  return lines.join("\n").replace(/^\n+/, "") + "\n";
}

function parseDotenv(src: string, losses: Losses): DocData {
  const out: Obj = {};
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let comments = 0;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.trim();
    if (!line) continue;
    if (line.startsWith("#")) { comments++; continue; }
    if (line.startsWith("export ")) line = line.slice(7).trimStart();
    const m = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!m) { losses.t2("dotenv/parse", `unparsed line: ${line}`); continue; }
    const key = m[1]!;
    let val = m[2]!;
    if (val.startsWith('"')) {
      while (!/^"(?:[^"\\]|\\.)*"\s*(#.*)?$/.test(val) && i + 1 < lines.length)
        val += "\n" + lines[++i]!;
      const inner = /^"((?:[^"\\]|\\.)*)"/.exec(val)?.[1] ?? val.slice(1);
      val = inner.replace(/\\(n|r|t|"|\\|\$)/g, (_x, e: string) =>
        ({ n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\", $: "$" } as Record<string, string>)[e]!);
    } else if (val.startsWith("'")) {
      const end = val.indexOf("'", 1);
      val = end < 0 ? val.slice(1) : val.slice(1, end);
    } else {
      const hash = /\s#/.exec(val);
      if (hash) val = val.slice(0, hash.index);
      val = val.trim();
      if (/\$\{?[A-Za-z_]/.test(val))
        losses.t1("dotenv/expansion",
          `value of ${key} contains a variable reference; kept verbatim, not expanded`);
    }
    if (key in out) losses.t1("dotenv/duplicate", `duplicate key ${key}; last value wins`);
    out[key] = val;
  }
  if (comments) losses.t1("dotenv/comment", `${comments} comment(s) dropped`);
  return out;
}

function emitDotenv(value: DocData, losses: Losses): string {
  const obj = asObj(value);
  if (!obj) { shapeT2(losses, "dotenv", "a flat object", value); return ""; }
  const lines: string[] = [];
  for (const [k, v] of flatten(obj, "_", "dotenv", losses)) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(k)) {
      losses.t2("dotenv/key", `key "${k}" is not a valid environment variable name`);
      continue;
    }
    const s = scalarStr(v, "dotenv", losses, k);
    if (s === null) continue;
    lines.push(/^[A-Za-z0-9_./:@%+=,-]*$/.test(s) && s !== ""
      ? `${k}=${s}`
      : `${k}="${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
          .replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")
          .replace(/\$/g, "\\$")}"`);
  }
  return lines.join("\n") + "\n";
}

function parseProperties(src: string, losses: Losses): DocData {
  const out: Obj = {};
  const logical: string[] = [];
  for (const raw of src.replace(/\r\n?/g, "\n").split("\n")) {
    const prev = logical[logical.length - 1];
    if (prev !== undefined && /(?<!\\)\\$/.test(prev) && !/^[#!]/.test(prev.trimStart()))
      logical[logical.length - 1] = prev.slice(0, -1) + raw.trimStart();
    else logical.push(raw);
  }
  let comments = 0;
  const unescape = (s: string) => s.replace(
    /\\(u[0-9a-fA-F]{4}|.)/g, (_m, e: string) => {
      if (e.startsWith("u")) return String.fromCharCode(parseInt(e.slice(1), 16));
      return ({ n: "\n", t: "\t", r: "\r", f: "\f" } as Record<string, string>)[e] ?? e;
    });
  for (const raw of logical) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#") || line.startsWith("!")) { comments++; continue; }
    // key ends at first unescaped = : or whitespace
    let i = 0;
    while (i < line.length && !/[\s=:]/.test(line[i]!)) {
      if (line[i] === "\\") i++;
      i++;
    }
    const key = unescape(line.slice(0, i));
    let rest = line.slice(i).trimStart();
    if (rest.startsWith("=") || rest.startsWith(":")) rest = rest.slice(1).trimStart();
    if (key in out) losses.t1("properties/duplicate", `duplicate key ${key}; last value wins`);
    out[key] = unescape(rest);
  }
  if (comments) losses.t1("properties/comment", `${comments} comment(s) dropped`);
  return out;
}

function emitProperties(value: DocData, losses: Losses): string {
  const obj = asObj(value);
  if (!obj) { shapeT2(losses, "properties", "a flat object", value); return ""; }
  const esc = (s: string, key: boolean) => s
    .replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/[^\x20-\x7e]/g, (c) =>
      `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .replace(key ? /[\s=:]/g : /^ /, (c) => `\\${c}`);
  const lines: string[] = [];
  for (const [k, v] of flatten(obj, ".", "properties", losses)) {
    const s = scalarStr(v, "properties", losses, k);
    if (s !== null) lines.push(`${esc(k, true)}=${esc(s, false)}`);
  }
  return lines.join("\n") + "\n";
}

// ================================================================ BibTeX
function parseBibtex(src: string, losses: Losses): DocData {
  const strings: Record<string, string> = {};
  const entries: DocData[] = [];
  let i = 0;
  const skipWs = () => {
    while (i < src.length && /[\s%]/.test(src[i]!)) {
      if (src[i] === "%") while (i < src.length && src[i] !== "\n") i++;
      else i++;
    }
  };
  // braced value with nesting, or quoted, or bare token; # concatenates
  const value = (): string => {
    const parts: string[] = [];
    for (;;) {
      skipWs();
      const c = src[i];
      if (c === "{") {
        let depth = 0; const start = i;
        while (i < src.length) {
          if (src[i] === "{") depth++;
          else if (src[i] === "}") { depth--; if (!depth) { i++; break; } }
          i++;
        }
        parts.push(src.slice(start + 1, i - 1));
      } else if (c === '"') {
        let depth = 0; i++; const start = i;
        while (i < src.length && (src[i] !== '"' || depth > 0)) {
          if (src[i] === "{") depth++;
          else if (src[i] === "}") depth--;
          i++;
        }
        parts.push(src.slice(start, i)); i++;
      } else {
        const m = /^[^\s,#})]+/.exec(src.slice(i));
        if (!m) break;
        const tok = m[0]; i += tok.length;
        if (/^-?\d+$/.test(tok)) parts.push(tok);
        else if (tok.toLowerCase() in strings) {
          losses.t1("bibtex/string-macro", `@string macro "${tok}" expanded inline`);
          parts.push(strings[tok.toLowerCase()]!);
        } else {
          losses.t2("bibtex/string-macro", `undefined @string macro "${tok}"`);
          parts.push(tok);
        }
      }
      skipWs();
      if (src[i] === "#") {
        losses.t1("bibtex/concat", "value concatenation (#) joined into one string");
        i++; continue;
      }
      break;
    }
    return parts.join("").replace(/\s+/g, " ").trim();
  };
  while (i < src.length) {
    const at = src.indexOf("@", i);
    if (at < 0) break;
    i = at + 1;
    const tm = /^[A-Za-z]+/.exec(src.slice(i));
    if (!tm) continue;
    const type = tm[0].toLowerCase(); i += tm[0].length;
    skipWs();
    const open = src[i];
    if (open !== "{" && open !== "(") {
      if (type === "comment") continue;
      losses.t2("bibtex/parse", `@${type} without a braced body`);
      continue;
    }
    const close = open === "{" ? "}" : ")";
    i++;
    if (type === "comment") {
      let depth = 1;
      while (i < src.length && depth) {
        if (src[i] === open) depth++;
        else if (src[i] === close) depth--;
        i++;
      }
      losses.t1("bibtex/comment", "@comment dropped");
      continue;
    }
    if (type === "preamble") {
      losses.t2("bibtex/preamble", "@preamble (raw LaTeX) is native-only");
      continue;
    }
    if (type === "string") {
      skipWs();
      const nm = /^[^\s=]+/.exec(src.slice(i));
      const name = nm ? nm[0].toLowerCase() : ""; i += nm?.[0].length ?? 0;
      skipWs(); if (src[i] === "=") i++;
      strings[name] = value();
      skipWs(); if (src[i] === close) i++;
      continue;
    }
    skipWs();
    const km = new RegExp(`^[^\\s,${close === "}" ? "}" : "\\)"}]+`).exec(src.slice(i));
    const key = km ? km[0] : ""; i += km?.[0].length ?? 0;
    const fields: Obj = {};
    for (;;) {
      skipWs();
      if (src[i] === ",") { i++; continue; }
      if (i >= src.length || src[i] === close) { i++; break; }
      const fm = /^[A-Za-z][A-Za-z0-9_-]*/.exec(src.slice(i));
      if (!fm) { losses.t2("bibtex/parse", `unparsed field near "${src.slice(i, i + 30)}"`); break; }
      const fname = fm[0].toLowerCase(); i += fm[0].length;
      skipWs(); if (src[i] === "=") i++;
      fields[fname] = value();
    }
    entries.push({ type, key, fields });
  }
  return { entries };
}

function emitBibtex(value: DocData, losses: Losses): string {
  const obj = asObj(value);
  const entries = obj?.["entries"];
  if (!Array.isArray(entries)) {
    shapeT2(losses, "bibtex", "{entries:[{type,key,fields}]}", value);
    return "";
  }
  const out: string[] = [];
  for (const e of entries) {
    if (!isObj(e) || typeof e["type"] !== "string" || typeof e["key"] !== "string" ||
        !isObj(e["fields"])) {
      losses.t2("bibtex/shape", "entry must be {type:string,key:string,fields:object}");
      continue;
    }
    const fields = Object.entries(e["fields"] as Obj).map(([k, v]) => {
      const s = scalarStr(v, "bibtex", losses, `${e["key"]}.${k}`);
      if (s !== null && /[{}]/.test(s) &&
          (s.match(/\{/g)?.length ?? 0) !== (s.match(/\}/g)?.length ?? 0))
        losses.t2("bibtex/braces", `field ${k} of ${e["key"]} has unbalanced braces`);
      return `  ${k} = {${s ?? ""}}`;
    });
    out.push(`@${e["type"]}{${e["key"]}${fields.length ? ",\n" + fields.join(",\n") + "\n" : ""}}`);
  }
  return out.join("\n\n") + "\n";
}

// ================================================================ XML tree
export type XmlNode = {
  tag: string; attrs: Record<string, string>;
  children: (XmlNode | string)[];
};
const xmlUnescape = (s: string) => s
  .replace(/&#x([0-9a-fA-F]+);/g, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(parseInt(d, 10)))
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const xmlEscape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const xmlAttrEscape = (s: string) => xmlEscape(s).replace(/"/g, "&quot;");

function parseXml(src: string, lang: string, losses: Losses): XmlNode {
  let i = 0;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  const addText = (t: string) => {
    const text = xmlUnescape(t).replace(/\s+/g, " ").trim();
    if (text && stack.length) stack[stack.length - 1]!.children.push(text);
    else if (text) losses.t2(`${lang}/parse`, `text outside root element: "${text.slice(0, 40)}"`);
  };
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { addText(src.slice(i)); break; }
    if (lt > i) addText(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt);
      losses.t1(`${lang}/comment`, "XML comment dropped");
      i = end < 0 ? src.length : end + 3; continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt);
      const text = src.slice(lt + 9, end < 0 ? src.length : end);
      if (stack.length) stack[stack.length - 1]!.children.push(text);
      i = end < 0 ? src.length : end + 3; continue;
    }
    if (src.startsWith("<?", lt) || src.startsWith("<!", lt)) {
      // processing instruction / DOCTYPE (may contain [ ... ] internal subset)
      let j = lt + 2, depth = 0;
      while (j < src.length && (src[j] !== ">" || depth > 0)) {
        if (src[j] === "[") depth++;
        else if (src[j] === "]") depth--;
        j++;
      }
      i = j + 1; continue;
    }
    const gt = src.indexOf(">", lt);
    if (gt < 0) { losses.t2(`${lang}/parse`, "unterminated tag"); break; }
    const inside = src.slice(lt + 1, gt);
    i = gt + 1;
    if (inside.startsWith("/")) {
      const tag = inside.slice(1).trim();
      const node = stack.pop();
      if (!node || node.tag !== tag)
        losses.t2(`${lang}/parse`, `mismatched closing tag </${tag}>`);
      continue;
    }
    const selfClose = inside.endsWith("/");
    const body = selfClose ? inside.slice(0, -1) : inside;
    const tm = /^([^\s/>]+)/.exec(body);
    if (!tm) { losses.t2(`${lang}/parse`, `bad tag <${inside}>`); continue; }
    const node: XmlNode = { tag: tm[1]!, attrs: {}, children: [] };
    const attrSrc = body.slice(tm[0].length);
    for (const m of attrSrc.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g))
      node.attrs[m[1]!] = xmlUnescape(m[2] ?? m[3] ?? "");
    if (stack.length) stack[stack.length - 1]!.children.push(node);
    else if (!root) root = node;
    else losses.t2(`${lang}/parse`, "multiple root elements");
    if (!selfClose) stack.push(node);
  }
  if (stack.length)
    losses.t2(`${lang}/parse`, `unclosed element <${stack[stack.length - 1]!.tag}>`);
  if (!root) throw new Error(`${lang}: no root element`);
  return root;
}

function emitXmlNode(node: XmlNode, indent: number): string {
  const pad = "  ".repeat(indent);
  const attrs = Object.entries(node.attrs)
    .map(([k, v]) => ` ${k}="${xmlAttrEscape(v)}"`).join("");
  if (!node.children.length) return `${pad}<${node.tag}${attrs}/>`;
  if (node.children.every((c) => typeof c === "string"))
    return `${pad}<${node.tag}${attrs}>${xmlEscape(node.children.join(" "))}</${node.tag}>`;
  const inner = node.children.map((c) =>
    typeof c === "string" ? `${pad}  ${xmlEscape(c)}` : emitXmlNode(c, indent + 1));
  return `${pad}<${node.tag}${attrs}>\n${inner.join("\n")}\n${pad}</${node.tag}>`;
}

const nodeToBlock = (n: XmlNode): DocBlock => ({
  kind: "element", tag: n.tag, attrs: n.attrs,
  blocks: n.children.map((c) => typeof c === "string"
    ? { kind: "para" as const, children: [{ kind: "text" as const, text: c }] }
    : nodeToBlock(c)),
});
function blockToNode(b: DocBlock, lang: string, losses: Losses): XmlNode | null {
  if (b.kind === "element") {
    const children: (XmlNode | string)[] = [];
    for (const sub of b.blocks) {
      if (sub.kind === "para") {
        const text = sub.children.map((c) =>
          c.kind === "text" || c.kind === "code" ? c.text : "").join("");
        if (text) children.push(text);
      } else {
        const n = blockToNode(sub, lang, losses);
        if (n) children.push(n);
      }
    }
    return { tag: b.tag, attrs: b.attrs, children };
  }
  if (b.kind === "comment") return null;
  losses.t2(`${lang}/shape`, `${b.kind} block has no ${lang} element form`);
  return null;
}
/** Element-tree preset (SVG/KML/GPX): root tag checked, tree preserved. */
function defineXmlTree(
  id: string, name: string, extensions: string[], rootTag: string,
  header: string,
  extraEmit?: (blocks: DocBlock[], losses: Losses) => string | null,
) {
  const lang = id.replace("lang/", "");
  return defineData({
    id, name, extensions,
    lift(source, losses) {
      const root = parseXml(source, lang, losses);
      const local = root.tag.split(":").pop()!;
      if (local !== rootTag)
        losses.t2(`${lang}/root`, `root element is <${root.tag}>, expected <${rootTag}>`);
      return [nodeToBlock(root)];
    },
    emit(blocks, losses) {
      if (extraEmit) {
        const via = extraEmit(blocks, losses);
        if (via !== null) return via;
      }
      const nodes = blocks.map((b) => blockToNode(b, lang, losses))
        .filter((n): n is XmlNode => n !== null);
      if (nodes.length !== 1) {
        if (!losses.entries.some((e) => e.tier === "T2"))
          losses.t2(`${lang}/shape`, `${name} needs exactly one <${rootTag}> element tree`);
        return "";
      }
      if (nodes[0]!.tag.split(":").pop() !== rootTag)
        losses.t2(`${lang}/root`, `root element is <${nodes[0]!.tag}>, expected <${rootTag}>`);
      return header + emitXmlNode(nodes[0]!, 0) + "\n";
    },
  });
}

// ================================================================ plist
function plistValue(node: XmlNode, losses: Losses): DocData {
  const text = node.children.filter((c) => typeof c === "string").join("");
  switch (node.tag) {
    case "dict": {
      const out: Obj = {};
      const kids = node.children.filter((c): c is XmlNode => typeof c !== "string");
      for (let j = 0; j < kids.length; j += 2) {
        const k = kids[j]!, v = kids[j + 1];
        if (k.tag !== "key" || !v) {
          losses.t2("plist/parse", "dict entries must alternate <key> and value");
          break;
        }
        out[k.children.join("")] = plistValue(v, losses);
      }
      return out;
    }
    case "array":
      return node.children.filter((c): c is XmlNode => typeof c !== "string")
        .map((c) => plistValue(c, losses));
    case "string": return text;
    case "integer": return parseInt(text, 10);
    case "real": return parseFloat(text);
    case "true": return true;
    case "false": return false;
    case "date":
      losses.t1("plist/date", `date ${text} bridged as ISO string`);
      return text;
    case "data":
      losses.t1("plist/data", "binary <data> bridged as base64 string");
      return text.replace(/\s+/g, "");
    default:
      losses.t2("plist/parse", `unknown plist element <${node.tag}>`);
      return null;
  }
}
function plistNode(v: DocData, losses: Losses, where: string): XmlNode {
  if (v === null) {
    losses.t2("plist/null", `null at ${where} has no plist form; emitted as empty string`);
    return { tag: "string", attrs: {}, children: [] };
  }
  if (typeof v === "boolean") return { tag: String(v), attrs: {}, children: [] };
  if (typeof v === "number")
    return { tag: Number.isInteger(v) ? "integer" : "real", attrs: {}, children: [String(v)] };
  if (typeof v === "string") return { tag: "string", attrs: {}, children: [v] };
  if (Array.isArray(v))
    return { tag: "array", attrs: {},
      children: v.map((x, j) => plistNode(x, losses, `${where}[${j}]`)) };
  const children: XmlNode[] = [];
  for (const [k, sub] of Object.entries(v)) {
    children.push({ tag: "key", attrs: {}, children: [k] });
    children.push(plistNode(sub, losses, `${where}.${k}`));
  }
  return { tag: "dict", attrs: {}, children };
}

// ================================================================ diagrams
// Graph model: {kind:"flowchart"|"sequence", directed, nodes, edges}.
// Node: {id,label,shape?}  Edge: {from,to,label?,style?}
type GraphNode = { id: string; label: string; shape?: string };
type GraphEdge = { from: string; to: string; label?: string; style?: string };
type Graph = { kind: string; directed: boolean; nodes: GraphNode[]; edges: GraphEdge[] };

class GraphBuilder {
  nodes = new Map<string, GraphNode>();
  edges: GraphEdge[] = [];
  node(id: string, label?: string, shape?: string): string {
    const prev = this.nodes.get(id);
    if (!prev) this.nodes.set(id, { id, label: label ?? id, ...(shape ? { shape } : {}) });
    else {
      if (label !== undefined && label !== id) prev.label = label;
      if (shape) prev.shape = shape;
    }
    return id;
  }
  edge(from: string, to: string, label?: string, style?: string) {
    this.node(from); this.node(to);
    this.edges.push({ from, to,
      ...(label ? { label } : {}), ...(style ? { style } : {}) });
  }
  build(kind: string, directed: boolean): DocData {
    return { kind, directed,
      nodes: [...this.nodes.values()] as unknown as DocData,
      edges: this.edges as unknown as DocData };
  }
}
function asGraph(value: DocData, lang: string, losses: Losses): Graph | null {
  const o = asObj(value);
  if (!o || !Array.isArray(o["nodes"]) || !Array.isArray(o["edges"])) {
    shapeT2(losses, lang, "{kind,nodes:[{id,label}],edges:[{from,to}]}", value);
    return null;
  }
  return {
    kind: typeof o["kind"] === "string" ? o["kind"] : "flowchart",
    directed: o["directed"] !== false,
    nodes: (o["nodes"] as DocData[]).filter(isObj).map((n) => ({
      id: String(n["id"]), label: String(n["label"] ?? n["id"]),
      ...(typeof n["shape"] === "string" ? { shape: n["shape"] } : {}),
    })),
    edges: (o["edges"] as DocData[]).filter(isObj).map((e) => ({
      from: String(e["from"]), to: String(e["to"]),
      ...(typeof e["label"] === "string" ? { label: e["label"] } : {}),
      ...(typeof e["style"] === "string" ? { style: e["style"] } : {}),
    })),
  };
}
const unquote = (s: string) => {
  s = s.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
    return s.slice(1, -1);
  return s;
};

// ---- Mermaid
function parseMermaid(src: string, losses: Losses): DocData {
  const g = new GraphBuilder();
  const lines = src.replace(/\r\n?/g, "\n").split("\n")
    .map((l) => l.trim()).filter((l) => l && !l.startsWith("%%"));
  const head = lines[0] ?? "";
  const seq = /^sequenceDiagram\b/.test(head);
  if (!seq && !/^(flowchart|graph)\b/.test(head))
    losses.t2("mermaid/diagram-type",
      `diagram type "${head.split(/\s/)[0]}" is not in the flowchart/sequence subset`);
  const nodeRef = (tok: string): string => {
    tok = tok.trim();
    const m = /^([A-Za-z0-9_-]+)(?:\[\[(.*)\]\]|\[\((.*)\)\]|\(\((.*)\)\)|\((.*)\)|\{(.*)\}|\[(.*)\]|>(.*)\])?$/
      .exec(tok);
    if (!m) { losses.t2("mermaid/parse", `unparsed node "${tok}"`); return tok; }
    const label = m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? m[7] ?? m[8];
    const shape = m[4] !== undefined ? "circle" : m[5] !== undefined ? "round"
      : m[6] !== undefined ? "diamond" : undefined;
    return g.node(m[1]!, label !== undefined ? unquote(label) : undefined, shape);
  };
  for (const line of lines.slice(1)) {
    if (/^(subgraph|end)\b/.test(line)) {
      losses.t1("mermaid/subgraph", "subgraph grouping flattened; nodes/edges kept");
      continue;
    }
    if (/^(classDef|class|style|click|linkStyle|direction)\b/.test(line)) {
      losses.t1("mermaid/style", `styling directive dropped: ${line.split(/\s/)[0]}`);
      continue;
    }
    if (seq) {
      const part = /^participant\s+(\S+)(?:\s+as\s+(.+))?$/.exec(line);
      if (part) { g.node(part[1]!, part[2]?.trim()); continue; }
      const msg = /^(\S+?)\s*(-->>|->>|-->|->|--x|-x)\s*(\S+?)\s*:\s*(.*)$/.exec(line);
      if (msg) {
        g.edge(msg[1]!, msg[3]!, msg[4] || undefined,
          msg[2]!.startsWith("--") ? "dashed" : undefined);
        continue;
      }
      if (/^(activate|deactivate|Note|loop|alt|opt|par|and|else|end)\b/.test(line)) {
        losses.t2("mermaid/sequence-control", `sequence control "${line.split(/\s/)[0]}" is native-only`);
        continue;
      }
      losses.t2("mermaid/parse", `unparsed sequence line: ${line}`);
      continue;
    }
    // edge: A --> B | A -->|label| B | A -- label --> B | A --- B | A -.-> B | A ==> B
    const em = /^(.+?)\s*(-->|---|-\.->|==>|--x|--o)\s*(?:\|([^|]*)\|\s*)?(.+)$/.exec(line) ??
      /^(.+?)\s*--\s+(.+?)\s+-->\s*(.+)$/.exec(line);
    if (em && em.length === 5) {
      const style = em[2] === "-.->" ? "dotted" : em[2] === "==>" ? "thick" : undefined;
      g.edge(nodeRef(em[1]!), nodeRef(em[4]!), em[3]?.trim() || undefined, style);
      continue;
    }
    if (em) { g.edge(nodeRef(em[1]!), nodeRef(em[3]!), em[2]!.trim()); continue; }
    if (/^[A-Za-z0-9_-]+(\[|\(|\{|>)/.test(line)) { nodeRef(line); continue; }
    losses.t2("mermaid/parse", `unparsed line: ${line}`);
  }
  return g.build(seq ? "sequence" : "flowchart", true);
}
function emitMermaid(value: DocData, losses: Losses): string {
  const g = asGraph(value, "mermaid", losses);
  if (!g) return "";
  const id = (n: GraphNode) => {
    if (/^[A-Za-z0-9_-]+$/.test(n.id)) return n.id;
    losses.t1("mermaid/id", `node id "${n.id}" sanitized for Mermaid; label kept`);
    return n.id.replace(/[^A-Za-z0-9_-]/g, "_");
  };
  const ids = new Map(g.nodes.map((n) => [n.id, id(n)]));
  if (g.kind === "sequence") {
    const lines = ["sequenceDiagram"];
    for (const n of g.nodes)
      lines.push(`  participant ${ids.get(n.id)}${n.label !== n.id ? ` as ${n.label}` : ""}`);
    for (const e of g.edges)
      lines.push(`  ${ids.get(e.from) ?? e.from}${e.style === "dashed" ? "-->>" : "->>"}${ids.get(e.to) ?? e.to}: ${e.label ?? ""}`);
    return lines.join("\n") + "\n";
  }
  const lines = ["flowchart TD"];
  for (const n of g.nodes) {
    const i = ids.get(n.id)!;
    if (n.label === n.id && !n.shape) continue;
    const label = n.label.replace(/"/g, "'");
    lines.push("  " + (n.shape === "diamond" ? `${i}{${label}}`
      : n.shape === "circle" ? `${i}((${label}))`
      : n.shape === "round" ? `${i}(${label})`
      : `${i}[${label}]`));
  }
  for (const e of g.edges) {
    const arrow = !g.directed ? "---" : e.style === "dotted" ? "-.->"
      : e.style === "thick" ? "==>" : "-->";
    lines.push(`  ${ids.get(e.from) ?? e.from} ${arrow}${e.label ? `|${e.label}|` : ""} ${ids.get(e.to) ?? e.to}`);
  }
  // nodes with no edges and default label still need a declaration
  const used = new Set(g.edges.flatMap((e) => [e.from, e.to]));
  for (const n of g.nodes)
    if (!used.has(n.id) && n.label === n.id && !n.shape) lines.push(`  ${ids.get(n.id)}`);
  return lines.join("\n") + "\n";
}

// ---- PlantUML
function parsePlantUml(src: string, losses: Losses): DocData {
  const g = new GraphBuilder();
  let sequence = false;
  const ref = (tok: string): string => {
    tok = tok.trim().replace(/^"|"$/g, "");
    const bracket = /^\[(.*)\]$/.exec(tok);
    if (bracket) return g.node(bracket[1]!.trim().replace(/\s+/g, "_"), bracket[1]!.trim());
    return g.node(tok.replace(/\s+/g, "_"), tok.includes("_") ? undefined : tok);
  };
  for (const raw of src.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("'") || /^@(start|end)/.test(line) ||
        /^(skinparam|title|header|footer|legend|hide|show)\b/.test(line)) {
      if (/^(skinparam|title)\b/.test(line))
        losses.t1("plantuml/directive", `directive dropped: ${line.split(/\s/)[0]}`);
      continue;
    }
    const decl = /^(participant|actor|boundary|control|entity|database|collections|queue|component|rectangle|node|folder|frame|cloud|class|interface|enum|abstract)\s+(?:"([^"]+)"|\[([^\]]+)\]|(\S+))(?:\s+as\s+(\S+))?\s*(\{)?$/
      .exec(line);
    if (decl) {
      const kind = decl[1]!;
      if (["participant", "actor", "boundary", "control", "entity", "database",
        "collections", "queue"].includes(kind)) sequence = true;
      const label = decl[2] ?? decl[3] ?? decl[4]!;
      const id = decl[5] ?? label.replace(/\s+/g, "_");
      g.node(id, label, kind === "database" ? "cylinder" : undefined);
      if (decl[6]) losses.t1("plantuml/class-body",
        `body of ${kind} ${label} flattened away; members are not in the graph model`);
      continue;
    }
    if (line === "}" || /^\s*[+\-#~]/.test(line) && !line.includes("->")) continue;
    const em = /^("[^"]+"|\[[^\]]+\]|\S+)\s*(<-->|<--|-->|->|--|-\.->|\.\.>)\s*("[^"]+"|\[[^\]]+\]|\S+)(?:\s*:\s*(.*))?$/
      .exec(line);
    if (em) {
      g.edge(ref(em[1]!), ref(em[3]!), em[4]?.trim() || undefined,
        em[2]!.includes(".") ? "dotted" : undefined);
      continue;
    }
    if (/^(note|group|loop|alt|opt|par|activate|deactivate|autonumber|==)/.test(line)) {
      losses.t2("plantuml/control", `"${line.split(/\s/)[0]}" is native-only in this subset`);
      continue;
    }
    losses.t2("plantuml/parse", `unparsed line: ${line}`);
  }
  return g.build(sequence ? "sequence" : "flowchart", true);
}
function emitPlantUml(value: DocData, losses: Losses): string {
  const g = asGraph(value, "plantuml", losses);
  if (!g) return "";
  const lines = ["@startuml"];
  const declKind = g.kind === "sequence" ? "participant" : "component";
  for (const n of g.nodes)
    lines.push(n.label === n.id
      ? `${declKind} ${n.id}`
      : `${declKind} "${n.label.replace(/"/g, "'")}" as ${n.id.replace(/[^A-Za-z0-9_]/g, "_")}`);
  const idOf = (id: string) => id.replace(/[^A-Za-z0-9_]/g, "_");
  for (const e of g.edges)
    lines.push(`${idOf(e.from)} ${e.style === "dotted" ? "..>" : g.directed ? "-->" : "--"} ${idOf(e.to)}${e.label ? ` : ${e.label}` : ""}`);
  lines.push("@enduml");
  return lines.join("\n") + "\n";
}

// ---- Graphviz DOT
function parseDot(src: string, losses: Losses): DocData {
  const g = new GraphBuilder();
  const stripped = src.replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ").replace(/#[^\n]*/g, " ");
  const head = /^\s*(strict\s+)?(di)?graph\b/i.exec(stripped);
  if (!head) losses.t2("dot/parse", "expected `graph { ... }` or `digraph { ... }`");
  const directed = !!head?.[2];
  const body = stripped.slice(stripped.indexOf("{") + 1, stripped.lastIndexOf("}"));
  // split statements on ; and newlines outside quotes/brackets
  const stmts: string[] = [];
  let cur = "", depth = 0, inQ = false;
  for (const c of body) {
    if (c === '"') inQ = !inQ;
    if (!inQ && c === "[") depth++;
    if (!inQ && c === "]") depth--;
    if (!inQ && depth === 0 && (c === ";" || c === "\n")) {
      if (cur.trim()) stmts.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) stmts.push(cur.trim());
  const attrs = (s: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const m of s.matchAll(/([A-Za-z_][\w]*)\s*=\s*("(?:[^"\\]|\\.)*"|[^\s,\]]+)/g))
      out[m[1]!.toLowerCase()] = unquote(m[2]!.replace(/\\"/g, '"'));
    return out;
  };
  const shapeMap: Record<string, string> = {
    box: "rect", rect: "rect", rectangle: "rect", diamond: "diamond",
    circle: "circle", ellipse: "round", oval: "round", cylinder: "cylinder",
  };
  for (let stmt of stmts) {
    if (/^(graph|node|edge)\s*\[/.test(stmt) || /^[A-Za-z_]+\s*=/.test(stmt)) {
      losses.t1("dot/attribute", `graph-level attribute dropped: ${stmt.slice(0, 40)}`);
      continue;
    }
    if (/^subgraph\b/.test(stmt) || stmt === "}") {
      losses.t1("dot/subgraph", "subgraph grouping flattened");
      stmt = stmt.replace(/^subgraph\s+\S+\s*\{/, "").replace(/\}$/, "").trim();
      if (!stmt) continue;
    }
    const attrM = /\[([^\]]*)\]\s*$/.exec(stmt);
    const a = attrM ? attrs(attrM[1]!) : {};
    const core = attrM ? stmt.slice(0, attrM.index).trim() : stmt;
    const parts = core.split(/\s*(->|--)\s*/);
    const ids = parts.filter((_, j) => j % 2 === 0)
      .map((p) => unquote(p.trim().replace(/^[{}]|[{}]$/g, "").trim()));
    if (ids.some((x) => !x || /\s/.test(x))) {
      losses.t2("dot/parse", `unparsed statement: ${stmt.slice(0, 60)}`);
      continue;
    }
    if (ids.length === 1) {
      const extra = Object.keys(a).filter((k) => !["label", "shape"].includes(k));
      if (extra.length)
        losses.t1("dot/attribute", `node attributes dropped: ${extra.join(", ")}`);
      g.node(ids[0]!, a["label"], a["shape"] ? shapeMap[a["shape"]] : undefined);
      if (a["shape"] && !shapeMap[a["shape"]])
        losses.t1("dot/shape", `shape "${a["shape"]}" has no graph-model equivalent; dropped`);
      continue;
    }
    const extra = Object.keys(a).filter((k) => k !== "label");
    if (extra.length)
      losses.t1("dot/attribute", `edge attributes dropped: ${extra.join(", ")}`);
    for (let j = 0; j + 1 < ids.length; j++)
      g.edge(ids[j]!, ids[j + 1]!, a["label"]);
  }
  return g.build("flowchart", directed);
}
function emitDot(value: DocData, losses: Losses): string {
  const g = asGraph(value, "dot", losses);
  if (!g) return "";
  if (g.kind === "sequence")
    losses.t1("dot/sequence", "sequence order flattened to a digraph; message order is edge order");
  const q = (s: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : JSON.stringify(s);
  const shapeMap: Record<string, string> = {
    rect: "box", diamond: "diamond", circle: "circle", round: "ellipse",
    cylinder: "cylinder",
  };
  const lines = [`${g.directed ? "digraph" : "graph"} G {`];
  for (const n of g.nodes) {
    const a: string[] = [];
    if (n.label !== n.id) a.push(`label=${JSON.stringify(n.label)}`);
    if (n.shape && shapeMap[n.shape]) a.push(`shape=${shapeMap[n.shape]}`);
    else if (n.shape) losses.t1("dot/shape", `shape "${n.shape}" dropped`);
    if (a.length || !g.edges.some((e) => e.from === n.id || e.to === n.id))
      lines.push(`  ${q(n.id)}${a.length ? ` [${a.join(", ")}]` : ""};`);
  }
  for (const e of g.edges)
    lines.push(`  ${q(e.from)} ${g.directed ? "->" : "--"} ${q(e.to)}${e.label ? ` [label=${JSON.stringify(e.label)}]` : ""};`);
  lines.push("}");
  return lines.join("\n") + "\n";
}

// ---- D2
function parseD2(src: string, losses: Losses): DocData {
  const g = new GraphBuilder();
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  const ref = (tok: string): string => {
    tok = tok.trim();
    if (tok.includes(".")) {
      losses.t1("d2/container", `container path "${tok}" flattened to its leaf`);
      tok = tok.split(".").pop()!;
    }
    return g.node(unquote(tok));
  };
  while (i < lines.length) {
    const line = lines[i++]!.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^(vars|classes|direction|style)\b/.test(line)) {
      losses.t2("d2/directive", `"${line.split(/[\s:]/)[0]}" blocks are native-only`);
      if (line.endsWith("{")) { let d = 1; while (i < lines.length && d) { const l = lines[i++]!; d += (l.match(/\{/g)?.length ?? 0) - (l.match(/\}/g)?.length ?? 0); } }
      continue;
    }
    const em = /^(.+?)\s*(->|<->|--|<-)\s*(.+?)(?:\s*:\s*(.*))?$/.exec(line);
    if (em && !line.includes("{")) {
      const from = ref(em[1]!), to = ref(em[3]!);
      const label = em[4]?.trim() || undefined;
      if (em[2] === "<->") { g.edge(from, to, label); g.edge(to, from, label); }
      else if (em[2] === "<-") g.edge(to, from, label);
      else g.edge(from, to, label);
      continue;
    }
    const decl = /^([A-Za-z0-9_."-]+)\s*(?::\s*(.*?))?\s*(\{)?$/.exec(line);
    if (decl) {
      const id = ref(decl[1]!);
      if (decl[2]) g.node(id, unquote(decl[2]));
      if (decl[3]) {
        // attribute block: shape / label; nested children flatten
        let d = 1;
        while (i < lines.length && d) {
          const inner = lines[i++]!.trim();
          d += (inner.match(/\{/g)?.length ?? 0) - (inner.match(/\}/g)?.length ?? 0);
          const shape = /^shape:\s*(\S+)$/.exec(inner);
          const label = /^label:\s*(.+)$/.exec(inner);
          if (shape) g.node(id, undefined, shape[1]);
          else if (label) g.node(id, unquote(label[1]!));
          else if (inner && inner !== "}" && d >= 1 && !inner.endsWith("{"))
            losses.t1("d2/attribute", `attribute dropped: ${inner.slice(0, 40)}`);
          else if (inner.endsWith("{"))
            losses.t1("d2/container", `nested container under ${id} flattened`);
        }
      }
      continue;
    }
    losses.t2("d2/parse", `unparsed line: ${line}`);
  }
  return g.build("flowchart", true);
}
function emitD2(value: DocData, losses: Losses): string {
  const g = asGraph(value, "d2", losses);
  if (!g) return "";
  if (g.kind === "sequence")
    losses.t1("d2/sequence", "sequence flattened to connections; order is edge order");
  const lines: string[] = [];
  const q = (s: string) => /[\s:]/.test(s) ? JSON.stringify(s) : s;
  for (const n of g.nodes) {
    if (n.shape) {
      lines.push(`${q(n.id)}: ${n.label} {`, `  shape: ${n.shape}`, "}");
    } else if (n.label !== n.id) lines.push(`${q(n.id)}: ${n.label}`);
    else if (!g.edges.some((e) => e.from === n.id || e.to === n.id)) lines.push(q(n.id));
  }
  for (const e of g.edges)
    lines.push(`${q(e.from)} ${g.directed ? "->" : "--"} ${q(e.to)}${e.label ? `: ${e.label}` : ""}`);
  return lines.join("\n") + "\n";
}

// ================================================================ regex
// Model {pattern, flags}; pattern canonicalised to (?<name>...) groups and
// \k<name> backreferences. Feature gates per flavor refuse T2, never
// silently emit a pattern the target engine would reject or misread.
type RegexFlavor = {
  id: string; name: string;
  lookaround: boolean; backref: boolean; atomic: boolean; possessive: boolean;
  unicodeProp: boolean; named: "angle" | "python";
  flags: string; // supported canonical flags
};
const REGEX_FLAVORS: RegexFlavor[] = [
  { id: "regex-pcre", name: "PCRE Regex", lookaround: true, backref: true,
    atomic: true, possessive: true, unicodeProp: true, named: "angle", flags: "imsxuU" },
  { id: "regex-js", name: "JavaScript RegExp", lookaround: true, backref: true,
    atomic: false, possessive: false, unicodeProp: true, named: "angle", flags: "imsxugy" },
  { id: "regex-python", name: "Python Regex", lookaround: true, backref: true,
    atomic: true, possessive: true, unicodeProp: false, named: "python", flags: "imsxa" },
  { id: "regex-rust", name: "Rust Regex", lookaround: false, backref: false,
    atomic: false, possessive: false, unicodeProp: true, named: "angle", flags: "imsxu" },
  { id: "regex-go", name: "Go Regexp", lookaround: false, backref: false,
    atomic: false, possessive: false, unicodeProp: true, named: "angle", flags: "imsxU" },
  { id: "regex-re2", name: "RE2 Regex", lookaround: false, backref: false,
    atomic: false, possessive: false, unicodeProp: true, named: "angle", flags: "imsxU" },
];
function regexFeatures(pattern: string) {
  return {
    lookaround: /\(\?<?[=!]/.test(pattern),
    backref: /\\[1-9]|\\k</.test(pattern),
    atomic: /\(\?>/.test(pattern),
    possessive: /[*+?}]\+/.test(pattern),
    unicodeProp: /\\[pP]\{/.test(pattern),
  };
}
function parseRegex(src: string, flavor: RegexFlavor, losses: Losses): DocData {
  let pattern = src.trim();
  let flags = "";
  const lit = flavor.id === "regex-js" || flavor.id === "regex-pcre"
    ? /^([/~#%|!])((?:\\.|(?!\1)[\s\S])*)\1([a-z]*)$/.exec(pattern) : null;
  if (lit) { pattern = lit[2]!; flags = lit[3]!; }
  else if (flavor.id === "regex-python") {
    const m = /^(?:r|rb|br)?(["'])((?:\\.|(?!\1)[\s\S])*)\1$/.exec(pattern);
    if (m) pattern = m[2]!;
    const inline = /^\(\?([aiLmsux]+)\)/.exec(pattern);
    if (inline) { flags = inline[1]!; pattern = pattern.slice(inline[0].length); }
  } else if (["regex-rust", "regex-go", "regex-re2"].includes(flavor.id)) {
    const m = /(?:Regex::new|MustCompile|Compile)\(\s*(?:r#*"((?:[^"])*)"#*|`([^`]*)`|"((?:\\.|[^"\\])*)")\s*\)/
      .exec(pattern)
      ?? /^r#*"([\s\S]*)"#*$/.exec(pattern)
      ?? /^`([\s\S]*)`$/.exec(pattern)
      ?? /^"((?:\\.|[^"\\])*)"$/.exec(pattern);
    if (m) pattern = m[1] ?? m[2] ?? (m[3] ?? "").replace(/\\(.)/g, "$1");
    const inline = /^\(\?([imsxU]+)\)/.exec(pattern);
    if (inline && flavor.id !== "regex-rust") {
      flags = inline[1]!; pattern = pattern.slice(inline[0].length);
    } else if (inline) {
      flags = inline[1]!; pattern = pattern.slice(inline[0].length);
    }
  }
  // canonicalise named groups / backreferences
  pattern = pattern
    .replace(/\(\?P<([A-Za-z_][\w]*)>/g, "(?<$1>")
    .replace(/\(\?P=([A-Za-z_][\w]*)\)/g, "\\k<$1>")
    .replace(/\(\?'([A-Za-z_][\w]*)'/g, "(?<$1>");
  const feat = regexFeatures(pattern);
  const gate = (on: boolean, ok: boolean, what: string) => {
    if (on && !ok)
      losses.t2(`${flavor.id}/${what}`,
        `pattern uses ${what}, which ${flavor.name} does not support — refusing to pretend it lifted`);
  };
  gate(feat.lookaround, flavor.lookaround, "lookaround");
  gate(feat.backref, flavor.backref, "backreference");
  gate(feat.atomic, flavor.atomic, "atomic-group");
  gate(feat.possessive, flavor.possessive, "possessive-quantifier");
  gate(feat.unicodeProp, flavor.unicodeProp, "unicode-property");
  flags = [...new Set(flags.split(""))].sort().join("");
  return { pattern, flags };
}
function emitRegex(value: DocData, flavor: RegexFlavor, losses: Losses): string {
  const o = asObj(value);
  if (!o || typeof o["pattern"] !== "string") {
    shapeT2(losses, flavor.id, "{pattern:string, flags:string}", value);
    return "";
  }
  let pattern = o["pattern"];
  const inFlags = typeof o["flags"] === "string" ? o["flags"] : "";
  const feat = regexFeatures(pattern);
  const gate = (on: boolean, ok: boolean, what: string) => {
    if (on && !ok)
      losses.t2(`${flavor.id}/${what}`,
        `${what} has no ${flavor.name} equivalent (linear-time engine); rewrite without it`);
  };
  gate(feat.lookaround, flavor.lookaround, "lookaround");
  gate(feat.backref, flavor.backref, "backreference");
  gate(feat.atomic, flavor.atomic, "atomic-group");
  gate(feat.possessive, flavor.possessive, "possessive-quantifier");
  gate(feat.unicodeProp, flavor.unicodeProp, "unicode-property");
  if (/\\[dwsbDWSB]/.test(pattern) && flavor.id !== "regex-js")
    losses.t1(`${flavor.id}/classes`,
      "\\d/\\w/\\s/\\b Unicode-vs-ASCII semantics differ by flavor/flags; pattern kept verbatim");
  if (flavor.named === "python") {
    pattern = pattern
      .replace(/\(\?<([A-Za-z_][\w]*)>/g, "(?P<$1>")
      .replace(/\\k<([A-Za-z_][\w]*)>/g, "(?P=$1)");
  }
  let flags = "";
  for (const f of inFlags) {
    if (flavor.flags.includes(f)) flags += f;
    else if (f === "g" || f === "y")
      losses.t1(`${flavor.id}/flag-${f}`,
        `flag ${f} is JS iteration state, not pattern semantics; dropped`);
    else if (f === "u" && flavor.id === "regex-python")
      losses.t1("regex-python/flag-u", "Python str patterns are Unicode by default; u dropped");
    else losses.t2(`${flavor.id}/flag-${f}`, `flag ${f} has no ${flavor.name} equivalent`);
  }
  if (feat.unicodeProp && flavor.id === "regex-js" && !flags.includes("u")) {
    flags += "u";
    losses.t1("regex-js/unicode-flag", "\\p{...} needs the u flag in JS; added");
  }
  flags = [...new Set(flags.split(""))].sort().join("");
  switch (flavor.id) {
    case "regex-js": return `/${pattern.replace(/(?<!\\)\//g, "\\/")}/${flags}\n`;
    case "regex-pcre": return `/${pattern.replace(/(?<!\\)\//g, "\\/")}/${flags}\n`;
    case "regex-python":
      return `${flags ? `(?${flags})` : ""}${pattern}\n`;
    case "regex-rust": {
      const inner = flags ? `(?${flags})${pattern}` : pattern;
      return inner.includes('"') ? `r#"${inner}"#\n` : `r"${inner}"\n`;
    }
    case "regex-go": case "regex-re2": {
      const inner = flags ? `(?${flags})${pattern}` : pattern;
      return inner.includes("`") ? `${JSON.stringify(inner)}\n` : `\`${inner}\`\n`;
    }
    default: return pattern + "\n";
  }
}

// ================================================================ grammars
// Expr AST (JSON): seq/alt/opt/rep/term/ref/class/any/not/and/regex/empty
type GExpr = Obj;
const gSeq = (items: GExpr[]): GExpr =>
  items.length === 1 ? items[0]! : { kind: "seq", items: items as unknown as DocData };
const gAlt = (items: GExpr[]): GExpr =>
  items.length === 1 ? items[0]! : { kind: "alt", items: items as unknown as DocData };

type GTok = { t: string; v: string };
function grammarTokens(src: string, lang: string): GTok[] {
  const toks: GTok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (src.startsWith("//", i) || src.startsWith("/*", i)) {
      const end = src.startsWith("//", i) ? src.indexOf("\n", i) : src.indexOf("*/", i);
      i = end < 0 ? src.length : end + (src.startsWith("//", i) ? 0 : 2);
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === "\\") j++; j++; }
      toks.push({ t: "str", v: src.slice(i + 1, j) });
      i = j + 1; continue;
    }
    if (c === "[" && lang !== "ebnf") {
      // character class (not in EBNF, where [ ] is option)
      let j = i + 1;
      if (src[j] === "^") j++;
      if (src[j] === "]") j++;
      while (j < src.length && src[j] !== "]") { if (src[j] === "\\") j++; j++; }
      toks.push({ t: "class", v: src.slice(i, j + 1) });
      i = j + 1; continue;
    }
    if (src.startsWith("<-", i)) { toks.push({ t: "<-", v: "<-" }); i += 2; continue; }
    if (src.startsWith("::=", i)) { toks.push({ t: "::=", v: "::=" }); i += 3; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(src.slice(i));
    if (id) { toks.push({ t: "id", v: id[0] }); i += id[0].length; continue; }
    toks.push({ t: c, v: c });
    i++;
  }
  return toks;
}
class GParser {
  pos = 0;
  constructor(public toks: GTok[], public lang: string, public losses: Losses) {}
  peek(): GTok | undefined { return this.toks[this.pos]; }
  next(): GTok | undefined { return this.toks[this.pos++]; }
  is(t: string): boolean { return this.peek()?.t === t; }
  eat(t: string): boolean { if (this.is(t)) { this.pos++; return true; } return false; }
  expect(t: string) {
    if (!this.eat(t))
      this.losses.t2(`${this.lang}/parse`,
        `expected "${t}", got "${this.peek()?.v ?? "EOF"}"`);
  }
}

/** Shared expression grammar; cfg selects the surface syntax. */
function parseGExpr(p: GParser, cfg: {
  altSep: string; concat: "comma" | "juxtapose";
  optBracket: boolean; repBrace: boolean; predicates: boolean;
}): GExpr {
  const parseAlt = (): GExpr => {
    const items = [parseSeq()];
    while (p.eat(cfg.altSep)) items.push(parseSeq());
    return gAlt(items);
  };
  const parseSeq = (): GExpr => {
    const items: GExpr[] = [];
    for (;;) {
      const t = p.peek();
      if (!t || t.t === cfg.altSep || t.t === ")" || t.t === "]" ||
          t.t === "}" || t.t === ";") break;
      // PEG: an identifier followed by <- starts the next rule
      if (t.t === "id" && p.toks[p.pos + 1]?.t === "<-") break;
      if (cfg.concat === "comma" && items.length) {
        if (!p.eat(",")) break;
        const nt = p.peek();
        if (!nt || nt.t === cfg.altSep || nt.t === ")" || nt.t === "]" ||
            nt.t === "}" || nt.t === ";") break;
      }
      const item = parsePostfix();
      if (!item) break;
      items.push(item);
    }
    return items.length ? gSeq(items) : { kind: "empty" };
  };
  const parsePostfix = (): GExpr | null => {
    let e = parseAtom();
    if (!e) return null;
    for (;;) {
      if (p.eat("?")) e = { kind: "opt", of: e };
      else if (p.eat("*")) e = { kind: "rep", min: 0, max: null, of: e };
      else if (p.eat("+")) e = { kind: "rep", min: 1, max: null, of: e };
      else break;
    }
    return e;
  };
  const parseAtom = (): GExpr | null => {
    const t = p.peek();
    if (!t) return null;
    if (cfg.predicates && (t.t === "!" || t.t === "&")) {
      p.next();
      const of = parseAtom();
      return { kind: t.t === "!" ? "not" : "and", of: of ?? { kind: "empty" } };
    }
    if (t.t === "(") {
      p.next();
      // ANTLR/PEG label or EBNF grouping; (?...) not expected here
      const e = parseAlt();
      p.expect(")");
      return e;
    }
    if (cfg.optBracket && t.t === "[") {
      p.next(); const e = parseAlt(); p.expect("]");
      return { kind: "opt", of: e };
    }
    if (cfg.repBrace && t.t === "{") {
      p.next(); const e = parseAlt(); p.expect("}");
      return { kind: "rep", min: 0, max: null, of: e };
    }
    if (t.t === "str") { p.next(); return { kind: "term", value: t.v }; }
    if (t.t === "class") { p.next(); return { kind: "class", value: t.v }; }
    if (t.t === ".") { p.next(); return { kind: "any" }; }
    if (t.t === "id") {
      p.next();
      // label:name (PEG/ANTLR) — label dropped T1
      if (p.is(":") && p.toks[p.pos + 1]?.t === "id") {
        p.next();
        const target = p.next()!;
        p.losses.t1(`${p.lang}/label`, `label "${t.v}" on ${target.v} dropped`);
        return { kind: "ref", name: target.v };
      }
      return { kind: "ref", name: t.v };
    }
    return null;
  };
  return parseAlt();
}

function parseEbnf(src: string, losses: Losses): DocData {
  const p = new GParser(grammarTokens(src, "ebnf"), "ebnf", losses);
  const rules: DocData[] = [];
  while (p.peek()) {
    const nameTok = p.next();
    if (nameTok?.t !== "id") {
      losses.t2("ebnf/parse", `expected rule name, got "${nameTok?.v}"`);
      break;
    }
    if (!p.eat("=") && !p.eat("::=")) {
      losses.t2("ebnf/parse", `expected "=" after rule ${nameTok.v}`);
      break;
    }
    const expr = parseGExpr(p, { altSep: "|", concat: "comma",
      optBracket: true, repBrace: true, predicates: false });
    p.expect(";");
    rules.push({ name: nameTok.v, expr });
  }
  return { rules };
}
function parsePeg(src: string, losses: Losses): DocData {
  const p = new GParser(grammarTokens(src, "peg"), "peg", losses);
  const rules: DocData[] = [];
  while (p.peek()) {
    const nameTok = p.next();
    if (nameTok?.t !== "id") {
      losses.t2("peg/parse", `expected rule name, got "${nameTok?.v}"`);
      break;
    }
    if (!p.eat("<-") && !p.eat("=")) {
      losses.t2("peg/parse", `expected "<-" after rule ${nameTok.v}`);
      break;
    }
    const expr = parseGExpr(p, { altSep: "/", concat: "juxtapose",
      optBracket: false, repBrace: false, predicates: true });
    rules.push({ name: nameTok.v, expr });
  }
  return { rules };
}
function parseAntlr(src: string, losses: Losses): DocData {
  const p = new GParser(grammarTokens(src, "antlr"), "antlr", losses);
  let name = "Grammar";
  const rules: DocData[] = [];
  while (p.peek()) {
    const t = p.peek()!;
    if (t.t === "id" && (t.v === "grammar" || t.v === "lexer" || t.v === "parser")) {
      p.next();
      if (t.v !== "grammar") { p.eat("grammar"); }
      const n = p.next();
      if (n?.t === "id") name = n.v;
      p.expect(";");
      continue;
    }
    if (t.t === "id" && ["options", "tokens", "channels"].includes(t.v)) {
      p.next();
      losses.t1("antlr/directive", `${t.v} { ... } block dropped`);
      if (p.eat("{")) { let d = 1; while (p.peek() && d) { const x = p.next()!; if (x.t === "{") d++; if (x.t === "}") d--; } }
      continue;
    }
    if (t.t === "@") {
      losses.t2("antlr/action", "@header/@members actions are native code, not grammar");
      while (p.peek() && !p.is("{")) p.next();
      if (p.eat("{")) { let d = 1; while (p.peek() && d) { const x = p.next()!; if (x.t === "{") d++; if (x.t === "}") d--; } }
      continue;
    }
    let fragment = false;
    if (t.t === "id" && t.v === "fragment") { p.next(); fragment = true; }
    const nameTok = p.next();
    if (nameTok?.t !== "id") {
      losses.t2("antlr/parse", `expected rule name, got "${nameTok?.v}"`);
      break;
    }
    if (fragment)
      losses.t1("antlr/fragment", `fragment ${nameTok.v} lifted as a plain rule`);
    // rule arguments / returns / locals / throws: skip to ':'
    if (p.is("[") || (p.peek()?.t === "id" && ["returns", "locals", "throws"].includes(p.peek()!.v))) {
      losses.t2("antlr/rule-args", `rule ${nameTok.v} has arguments/returns/locals (host code)`);
      while (p.peek() && !p.is(":")) p.next();
    }
    p.expect(":");
    const expr = parseGExpr(p, { altSep: "|", concat: "juxtapose",
      optBracket: false, repBrace: false, predicates: false });
    // trailing -> channel/mode commands or actions
    while (p.peek() && !p.is(";")) {
      const x = p.next()!;
      if (x.t === "{")
        losses.t2("antlr/action", `embedded action in rule ${nameTok.v} is native code`);
    }
    p.expect(";");
    rules.push({ name: nameTok.v, expr });
  }
  return { name, rules };
}
/** tree-sitter grammar.js subset: grammar({name, rules:{...}}) */
function parseTreeSitter(src: string, losses: Losses): DocData {
  let name = "grammar";
  const nameM = /name\s*:\s*['"]([^'"]+)['"]/.exec(src);
  if (nameM) name = nameM[1]!;
  for (const field of ["extras", "conflicts", "word", "externals", "inline", "supertypes"])
    if (new RegExp(`\\b${field}\\s*:`).test(src))
      losses.t1("tree-sitter/field", `${field}: has no grammar-model equivalent; dropped`);
  const rulesAt = src.indexOf("rules");
  if (rulesAt < 0) {
    losses.t2("tree-sitter/parse", "no rules: { ... } in grammar.js");
    return { name, rules: [] };
  }
  const open = src.indexOf("{", src.indexOf(":", rulesAt));
  // tokenize the rules object with a small JS-expression parser
  let i = open;
  const skip = () => { while (i < src.length && /\s/.test(src[i]!)) i++; };
  const parseExpr = (): GExpr => {
    skip();
    const rest = src.slice(i);
    let m: RegExpExecArray | null;
    if ((m = /^\$\.([A-Za-z_][\w]*)/.exec(rest))) {
      i += m[0].length; return { kind: "ref", name: m[1]! };
    }
    if ((m = /^(['"])((?:\\.|(?!\1)[\s\S])*)\1/.exec(rest))) {
      i += m[0].length; return { kind: "term", value: m[2]! };
    }
    if (rest.startsWith("/")) {
      let j = i + 1, inClass = false;
      while (j < src.length && (src[j] !== "/" || inClass)) {
        if (src[j] === "\\") j++;
        else if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        j++;
      }
      const pattern = src.slice(i + 1, j);
      i = j + 1;
      while (i < src.length && /[a-z]/.test(src[i]!)) i++; // flags
      return { kind: "regex", value: pattern };
    }
    if ((m = /^([A-Za-z_][\w]*)\s*\(/.exec(rest))) {
      const fn = m[1]!;
      i += m[0].length;
      const args: GExpr[] = [];
      let numArg: number | null = null;
      for (;;) {
        skip();
        if (src[i] === ")") { i++; break; }
        const num = /^-?\d+/.exec(src.slice(i));
        if (num && (fn.startsWith("prec") || fn === "repeat")) {
          numArg = parseInt(num[0], 10); i += num[0].length;
        } else args.push(parseExpr());
        skip();
        if (src[i] === ",") { i++; continue; }
        if (src[i] === ")") { i++; break; }
        break;
      }
      switch (fn) {
        case "seq": return gSeq(args);
        case "choice": return gAlt(args);
        case "optional": return { kind: "opt", of: args[0] ?? { kind: "empty" } };
        case "repeat": return { kind: "rep", min: 0, max: null, of: args[0] ?? { kind: "empty" } };
        case "repeat1": return { kind: "rep", min: 1, max: null, of: args[0] ?? { kind: "empty" } };
        case "token": case "token_immediate":
          losses.t1("tree-sitter/token", "token() wrapper dropped; lexical boundary not modelled");
          return args[0] ?? { kind: "empty" };
        case "prec": case "prec_left": case "prec_right": case "prec_dynamic":
          losses.t1("tree-sitter/prec",
            `${fn}(${numArg ?? ""}) precedence dropped; ambiguity resolution not modelled`);
          return args[args.length - 1] ?? { kind: "empty" };
        case "field":
          losses.t1("tree-sitter/field-name", "field() name dropped");
          return args[args.length - 1] ?? { kind: "empty" };
        case "alias":
          losses.t1("tree-sitter/alias", "alias() dropped");
          return args[0] ?? { kind: "empty" };
        default:
          losses.t2("tree-sitter/helper", `helper ${fn}() is native JS, not grammar`);
          return args[0] ?? { kind: "empty" };
      }
    }
    losses.t2("tree-sitter/parse", `unparsed rule expression near "${rest.slice(0, 40)}"`);
    i++;
    return { kind: "empty" };
  };
  const rules: DocData[] = [];
  i = open + 1;
  for (;;) {
    skip();
    if (src[i] === ",") { i++; continue; }
    if (i >= src.length || src[i] === "}") break;
    const nm = /^([A-Za-z_][\w]*)\s*:/.exec(src.slice(i));
    if (!nm) {
      losses.t2("tree-sitter/parse", `expected rule name near "${src.slice(i, i + 40)}"`);
      break;
    }
    const ruleName = nm[1]!;
    i += nm[0].length;
    skip();
    // $ =>  or ($) =>  or function ($) { return ... }
    const arrow = /^\(?\s*\$\s*\)?\s*=>/.exec(src.slice(i));
    if (arrow) i += arrow[0].length;
    else if (/^function\b/.test(src.slice(i))) {
      losses.t2("tree-sitter/function-rule", `rule ${ruleName} is a JS function body`);
      break;
    }
    const expr = parseExpr();
    rules.push({ name: ruleName, expr });
  }
  return { name, rules };
}

type GrammarModel = { name?: string; rules: { name: string; expr: GExpr }[] };
function asGrammar(value: DocData, lang: string, losses: Losses): GrammarModel | null {
  const o = asObj(value);
  if (!o || !Array.isArray(o["rules"])) {
    shapeT2(losses, lang, "{name?,rules:[{name,expr}]}", value);
    return null;
  }
  return {
    name: typeof o["name"] === "string" ? o["name"] : undefined,
    rules: (o["rules"] as DocData[]).filter(isObj).map((r) => ({
      name: String(r["name"]), expr: (r["expr"] ?? { kind: "empty" }) as GExpr,
    })),
  };
}
/** Emit expr; prec: 0 alt, 1 seq, 2 postfix, 3 atom. */
function emitGExpr(
  e: GExpr, lang: string, losses: Losses, prec = 0,
): string {
  const kind = String(e["kind"]);
  const items = (e["items"] as DocData[] | undefined) ?? [];
  const of = (e["of"] ?? { kind: "empty" }) as GExpr;
  const wrap = (s: string, myPrec: number) => myPrec < prec ? `(${s})` : s;
  switch (kind) {
    case "empty": return lang === "peg" ? "''" : "/* empty */";
    case "term": return JSON.stringify(String(e["value"]));
    case "ref": return String(e["name"]);
    case "class":
      if (lang === "ebnf") {
        losses.t1("ebnf/class", `character class ${e["value"]} bridged as a terminal string`);
        return JSON.stringify(String(e["value"]));
      }
      return String(e["value"]);
    case "any":
      if (lang === "ebnf") {
        losses.t2("ebnf/any", "EBNF has no any-character terminal in this subset");
        return '"?"';
      }
      return ".";
    case "regex":
      if (lang === "tree-sitter") return `/${e["value"]}/`;
      losses.t1(`${lang}/regex`, `regex terminal /${e["value"]}/ bridged as a string terminal`);
      return JSON.stringify(String(e["value"]));
    case "not": case "and":
      if (lang !== "peg")
        losses.t2(`${lang}/predicate`,
          `${kind === "not" ? "!" : "&"} predicate has no ${lang} equivalent`);
      return `${kind === "not" ? "!" : "&"}${emitGExpr(of, lang, losses, 3)}`;
    case "opt":
      if (lang === "ebnf") return `[ ${emitGExpr(of, lang, losses, 0)} ]`;
      return wrap(`${emitGExpr(of, lang, losses, 2)}?`, 2);
    case "rep": {
      const min = Number(e["min"] ?? 0);
      if (lang === "ebnf") {
        if (min === 0) return `{ ${emitGExpr(of, lang, losses, 0)} }`;
        return `${emitGExpr(of, lang, losses, 2)}, { ${emitGExpr(of, lang, losses, 0)} }`;
      }
      return wrap(`${emitGExpr(of, lang, losses, 2)}${min === 0 ? "*" : "+"}`, 2);
    }
    case "seq": {
      const joiner = lang === "ebnf" ? ", " : " ";
      return wrap(items.map((x) => emitGExpr(x as GExpr, lang, losses, 1)).join(joiner), 1);
    }
    case "alt": {
      const joiner = lang === "peg" ? " / " : " | ";
      return wrap(items.map((x) => emitGExpr(x as GExpr, lang, losses, 1)).join(joiner), 0);
    }
    default:
      losses.t2(`${lang}/expr`, `unknown grammar expr kind "${kind}"`);
      return '""';
  }
}
function emitGrammar(value: DocData, lang: string, losses: Losses): string {
  const g = asGrammar(value, lang, losses);
  if (!g) return "";
  if (lang === "tree-sitter") {
    const tsExpr = (e: GExpr): string => {
      const kind = String(e["kind"]);
      const items = (e["items"] as DocData[] | undefined) ?? [];
      const of = (e["of"] ?? { kind: "empty" }) as GExpr;
      switch (kind) {
        case "seq": return `seq(${items.map((x) => tsExpr(x as GExpr)).join(", ")})`;
        case "alt": return `choice(${items.map((x) => tsExpr(x as GExpr)).join(", ")})`;
        case "opt": return `optional(${tsExpr(of)})`;
        case "rep": return `${Number(e["min"] ?? 0) === 0 ? "repeat" : "repeat1"}(${tsExpr(of)})`;
        case "term": return JSON.stringify(String(e["value"]));
        case "ref": return `$.${e["name"]}`;
        case "class": return `/${e["value"]}/`;
        case "regex": return `/${e["value"]}/`;
        case "any": return "/./";
        case "empty": return `""`;
        default:
          losses.t2(`tree-sitter/${kind}`, `${kind} has no tree-sitter equivalent`);
          return `""`;
      }
    };
    const rules = g.rules.map((r) => `    ${r.name}: $ => ${tsExpr(r.expr)},`);
    return `module.exports = grammar({\n  name: ${JSON.stringify(g.name ?? "grammar")},\n\n  rules: {\n${rules.join("\n")}\n  },\n});\n`;
  }
  if (g.name && lang !== "antlr")
    losses.t1(`${lang}/grammar-name`, `grammar name "${g.name}" dropped; ${lang} has no grammar header`);
  if (lang === "antlr")
    return `grammar ${g.name ?? "Grammar"};\n\n` +
      g.rules.map((r) => `${r.name}: ${emitGExpr(r.expr, lang, losses)};`).join("\n") + "\n";
  if (lang === "peg")
    return g.rules.map((r) => `${r.name} <- ${emitGExpr(r.expr, lang, losses)}`).join("\n") + "\n";
  return g.rules.map((r) => `${r.name} = ${emitGExpr(r.expr, lang, losses)};`).join("\n") + "\n";
}

// ================================================================ schemas
// Shared decl model with GraphQL/Protobuf/Thrift: struct/enum/alias,
// operations as fn declarations (empty body). Width/logical types that
// the IR cannot hold are T1, named per format.
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const camel = (s: string) =>
  s.replace(/[^A-Za-z0-9]+(.)/g, (_m, c: string) => c.toUpperCase())
    .replace(/^[^A-Za-z]+/, "");

function parseJsonOrYaml(src: string, lang: string, losses: Losses): DocData {
  const t = src.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try { return JSON.parse(t) as DocData; }
    catch (e) { throw new Error(`${lang}: invalid JSON: ${(e as Error).message}`); }
  }
  return parseYaml(src, losses);
}

// ---- JSON Schema (+ the schema object inside OpenAPI/AsyncAPI/Avro-ish)
const JSON_SCHEMA_CONSTRAINTS = [
  "pattern", "minLength", "maxLength", "minimum", "maximum",
  "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minItems", "maxItems", "uniqueItems", "minProperties", "maxProperties",
  "propertyNames", "patternProperties", "contains", "if", "then", "else",
  "not", "const", "default", "examples", "readOnly", "writeOnly",
  "deprecated", "contentEncoding", "contentMediaType", "contentSchema",
  "dependentRequired", "dependentSchemas", "prefixItems",
  "unevaluatedProperties", "unevaluatedItems",
];
function jsonSchemaType(
  schema: DocData, lang: string, losses: Losses,
  decls: Decl[], hint: string,
): Type {
  const o = asObj(schema);
  if (!o) {
    if (schema === true) return T.any;
    losses.t2(`${lang}/schema`, `boolean/empty schema at ${hint} refuses`);
    return T.any;
  }
  const constraints = JSON_SCHEMA_CONSTRAINTS.filter((k) => k in o);
  if (o["additionalProperties"] === false && isObj(o["properties"]))
    constraints.push("additionalProperties:false");
  if (constraints.length)
    losses.t1(`${lang}/constraint`,
      `schema constraints not modelled for ${hint} (${constraints.join(", ")}); ` +
      `generated type is wider than the schema`);
  const ref = o["$ref"];
  if (typeof ref === "string") {
    const name = ref.split("/").pop()!;
    return T.named(name);
  }
  if (Array.isArray(o["enum"])) {
    const vals = o["enum"] as DocData[];
    if (vals.every((v) => typeof v === "string")) {
      const name = cap(camel(hint)) || "Enum";
      decls.push({ kind: "enum", name, variants: vals as string[], exported: true });
      return T.named(name);
    }
    losses.t2(`${lang}/enum`, `non-string enum at ${hint} has no IR enum form`);
    return T.any;
  }
  const type = o["type"];
  if (Array.isArray(type)) {
    const nonNull = (type as DocData[]).filter((t) => t !== "null");
    if (nonNull.length === 1 && nonNull.length !== type.length) {
      const inner: Obj = { ...o, type: nonNull[0] };
      for (const k of JSON_SCHEMA_CONSTRAINTS) delete inner[k];
      if (inner["additionalProperties"] === false) delete inner["additionalProperties"];
      return T.option(jsonSchemaType(inner, lang, losses, decls, hint));
    }
    losses.t2(`${lang}/union-type`, `type union [${type.join(", ")}] at ${hint} is native-only`);
    return T.any;
  }
  for (const comb of ["anyOf", "oneOf"] as const) {
    if (Array.isArray(o[comb])) {
      const parts = o[comb] as DocData[];
      const nonNull = parts.filter((p) => !(isObj(p) && p["type"] === "null"));
      if (nonNull.length === 1 && parts.length === 2)
        return T.option(jsonSchemaType(nonNull[0]!, lang, losses, decls, hint));
      losses.t2(`${lang}/${comb}`, `${comb} union at ${hint} has no IR type`);
      return T.any;
    }
  }
  if (Array.isArray(o["allOf"])) {
    losses.t1(`${lang}/allof`, `allOf at ${hint} merged into one struct`);
    const merged: Obj = { type: "object", properties: {}, required: [] };
    for (const part of o["allOf"] as DocData[]) {
      const po = asObj(part);
      if (po && isObj(po["properties"])) {
        Object.assign(merged["properties"] as Obj, po["properties"]);
        if (Array.isArray(po["required"]))
          (merged["required"] as DocData[]).push(...(po["required"] as DocData[]));
      } else if (po && typeof po["$ref"] === "string")
        losses.t1(`${lang}/allof-ref`, `allOf $ref ${po["$ref"]} not inlined; fields may be missing`);
    }
    return jsonSchemaType(merged, lang, losses, decls, hint);
  }
  switch (type) {
    case "string": {
      if (typeof o["format"] === "string")
        losses.t1(`${lang}/format`, `format "${o["format"]}" at ${hint} lowered to string`);
      return T.string;
    }
    case "integer": return T.int;
    case "number": return T.float;
    case "boolean": return T.bool;
    case "null": return T.option(T.any);
    case "array":
      return T.array(jsonSchemaType(o["items"] ?? {}, lang, losses, decls, `${hint}Item`));
    case "object": case undefined: {
      const props = asObj(o["properties"]);
      if (!props) {
        const addl = o["additionalProperties"];
        if (isObj(addl))
          return T.map(T.string, jsonSchemaType(addl, lang, losses, decls, `${hint}Value`));
        if (type === "object") return T.map(T.string, T.any);
        return T.any;
      }
      const name = typeof o["title"] === "string" && /^[A-Za-z_][\w]*$/.test(o["title"])
        ? o["title"] : cap(camel(hint)) || "Object";
      const required = new Set(Array.isArray(o["required"]) ? o["required"] as string[] : []);
      const optional = Object.keys(props).filter((n) => !required.has(n));
      if (optional.length)
        losses.t1(`${lang}/optional`,
          `optional properties (${optional.join(", ")}) modelled as nullable; ` +
          `absent vs present-null is not distinguished`);
      const fields = Object.entries(props).map(([fname, fschema]) => {
        const ft = jsonSchemaType(fschema, lang, losses, decls, `${name}${cap(camel(fname))}`);
        return { name: fname,
          type: required.has(fname) || ft.kind === "option" ? ft : T.option(ft) };
      });
      if (!decls.some((d) => d.kind === "struct" && d.name === name))
        decls.push({ kind: "struct", name, fields, exported: true });
      return T.named(name);
    }
    default:
      losses.t2(`${lang}/type`, `unknown JSON Schema type "${String(type)}" at ${hint}`);
      return T.any;
  }
}
function liftJsonSchemaDoc(
  doc: DocData, lang: string, losses: Losses, decls: Decl[],
) {
  const o = asObj(doc);
  if (!o) { losses.t2(`${lang}/shape`, "schema document must be an object"); return; }
  const defs = asObj(o["$defs"]) ?? asObj(o["definitions"]);
  if (defs)
    for (const [name, schema] of Object.entries(defs)) {
      const so = asObj(schema);
      const titled = so && typeof so["title"] !== "string"
        ? { ...so, title: name } : schema;
      const before = decls.length;
      const t = jsonSchemaType(titled, lang, losses, decls, name);
      if (decls.length === before)
        decls.push({ kind: "alias", name, type: t, });
    }
  if (isObj(o["properties"]) || o["type"] === "object") {
    const before = decls.length;
    jsonSchemaType(o, lang, losses, decls,
      typeof o["title"] === "string" ? o["title"] : "Root");
    void before;
  } else if (typeof o["$ref"] === "string" && defs) {
    // root points into $defs; the defs themselves are the decls
  } else if (!defs) {
    const t = jsonSchemaType(o, lang, losses, decls, "Root");
    if (!decls.length) decls.push({ kind: "alias", name: "Root", type: t });
  }
}
function typeToJsonSchema(t: Type | undefined, lang: string, losses: Losses): Obj {
  if (!t) return {};
  switch (t.kind) {
    case "int": return { type: "integer" };
    case "float": return { type: "number" };
    case "bool": return { type: "boolean" };
    case "string": return { type: "string" };
    case "void": return { type: "null" };
    case "any": return {};
    case "array": return { type: "array", items: typeToJsonSchema(t.of, lang, losses) };
    case "map":
      if (t.key.kind !== "string")
        losses.t2(`${lang}/map-key`, "JSON object keys are strings; non-string map key refuses");
      return { type: "object", additionalProperties: typeToJsonSchema(t.value, lang, losses) };
    case "option": {
      const inner = typeToJsonSchema(t.of, lang, losses);
      return { anyOf: [inner, { type: "null" }] };
    }
    case "named": return { $ref: `#/$defs/${t.name}` };
    case "fn":
      losses.t2(`${lang}/fn-type`, "function type has no JSON Schema form");
      return {};
  }
}
function declsToJsonSchemaDefs(decls: Decl[], lang: string, losses: Losses): Obj {
  const defs: Obj = {};
  for (const d of decls) {
    if (d.kind === "struct") {
      const props: Obj = {};
      const required: string[] = [];
      for (const f of d.fields) {
        const opt = f.type?.kind === "option";
        props[f.name] = typeToJsonSchema(opt ? (f.type as { of: Type }).of : f.type, lang, losses);
        if (!opt) required.push(f.name);
      }
      defs[d.name] = { type: "object", properties: props,
        ...(required.length ? { required } : {}) };
    } else if (d.kind === "enum") {
      defs[d.name] = { type: "string", enum: d.variants };
    } else if (d.kind === "alias") {
      defs[d.name] = typeToJsonSchema(d.type, lang, losses);
    } else if (d.kind === "fn") {
      losses.t2(`${lang}/operation`,
        `fn ${d.name} is an operation; JSON Schema declares data shapes only (use OpenAPI)`);
    } else if (d.kind === "const") {
      losses.t2(`${lang}/const`, `const ${d.name} has no JSON Schema form`);
    } else if (d.kind === "import") {
      losses.t1(`${lang}/import`, `import ${d.source} dropped; $defs are self-contained here`);
    }
  }
  return defs;
}
function emitJsonSchema(decls: Decl[], losses: Losses): string {
  const defs = declsToJsonSchemaDefs(decls, "json-schema", losses);
  const first = decls.find((d) => d.kind === "struct" || d.kind === "enum" || d.kind === "alias");
  const doc: Obj = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    ...(first && "name" in first ? { $ref: `#/$defs/${first.name}` } : {}),
    $defs: defs,
  };
  return JSON.stringify(doc, null, 2) + "\n";
}

// ---- OpenAPI / AsyncAPI (JSON or YAML documents)
function liftOpenApi(src: string, losses: Losses): Decl[] {
  const doc = asObj(parseJsonOrYaml(src, "openapi", losses));
  if (!doc) { losses.t2("openapi/shape", "OpenAPI document must be an object"); return []; }
  if (typeof doc["openapi"] !== "string" && typeof doc["swagger"] !== "string")
    losses.t1("openapi/version", "no openapi:/swagger: version field; assuming OpenAPI 3");
  const decls: Decl[] = [];
  const info = asObj(doc["info"]);
  if (info && (info["title"] || info["version"] || info["description"]))
    losses.t1("openapi/info",
      `API info not modelled (title=${JSON.stringify(info["title"] ?? null)}, ` +
      `version=${JSON.stringify(info["version"] ?? null)}` +
      `${info["description"] ? ", description present" : ""}); regenerated on emit`);
  for (const k of ["servers", "security", "tags", "externalDocs"])
    if (doc[k] !== undefined)
      losses.t1(`openapi/${k}`, `top-level ${k} not modelled and dropped`);
  const components = asObj(doc["components"]);
  const schemas = components ? asObj(components["schemas"]) : null;
  if (schemas)
    for (const [name, schema] of Object.entries(schemas)) {
      const so = asObj(schema);
      const before = decls.length;
      const t = jsonSchemaType(
        so && typeof so["title"] !== "string" ? { ...so, title: name } : schema,
        "openapi", losses, decls, name);
      if (decls.length === before) decls.push({ kind: "alias", name, type: t });
    }
  const paths = asObj(doc["paths"]) ?? {};
  for (const [path, item] of Object.entries(paths)) {
    const ops = asObj(item);
    if (!ops) continue;
    for (const method of ["get", "put", "post", "delete", "patch", "options", "head", "trace"]) {
      const op = asObj(ops[method]);
      if (!op) continue;
      const name = typeof op["operationId"] === "string"
        ? op["operationId"]
        : camel(`${method} ${path.replace(/[{}]/g, " ")}`);
      losses.t1("openapi/route",
        `route ${method.toUpperCase()} ${path} not modelled; ` +
        `operation ${name} kept as a function, route regenerated on emit`);
      for (const k of ["summary", "description", "tags", "security",
                       "deprecated", "callbacks"])
        if (op[k] !== undefined)
          losses.t1(`openapi/${k}`,
            `operation ${name}: ${k} not modelled and dropped`);
      const params: Param[] = [];
      const allParams = [
        ...(Array.isArray(ops["parameters"]) ? ops["parameters"] as DocData[] : []),
        ...(Array.isArray(op["parameters"]) ? op["parameters"] as DocData[] : []),
      ];
      for (const p of allParams) {
        const po = asObj(p);
        if (!po || typeof po["name"] !== "string") {
          losses.t1("openapi/param-ref",
            `operation ${name}: parameter reference/form not modelled and dropped`);
          continue;
        }
        if (typeof po["in"] === "string" && po["in"] !== "query")
          losses.t1("openapi/param-in",
            `parameter ${po["name"]} is in: ${po["in"]}; location not modelled, ` +
            `regenerated as query on emit`);
        const t = jsonSchemaType(po["schema"] ?? {}, "openapi", losses, decls,
          `${cap(name)}${cap(camel(String(po["name"])))}`);
        params.push({ name: String(po["name"]),
          type: po["required"] === true ? t : T.option(t) });
      }
      const body = asObj(op["requestBody"]);
      const bodyContent = body ? asObj(body["content"]) : null;
      if (bodyContent && !bodyContent["application/json"] &&
          Object.keys(bodyContent).length)
        losses.t1("openapi/content",
          `operation ${name}: request content types ` +
          `(${Object.keys(bodyContent).join(", ")}) not modelled; body dropped`);
      const bodySchema = body ? asObj(asObj(body["content"] ?? {})?.["application/json"] ?? {})?.["schema"] : undefined;
      if (bodySchema !== undefined) {
        const t = jsonSchemaType(bodySchema, "openapi", losses, decls, `${cap(name)}Body`);
        params.push({ name: "body", type: body?.["required"] === true ? t : T.option(t) });
      }
      let ret: Type = T.void;
      const responses = asObj(op["responses"]) ?? {};
      const okKey = Object.keys(responses).find((k) => /^2/.test(k)) ?? "default";
      const ok = asObj(responses[okKey]);
      const okContent = ok ? asObj(ok["content"]) : null;
      if (okContent && !okContent["application/json"] &&
          Object.keys(okContent).length)
        losses.t1("openapi/content",
          `operation ${name}: response content types ` +
          `(${Object.keys(okContent).join(", ")}) not modelled; return type is void`);
      if (ok && asObj(ok["headers"]) && Object.keys(asObj(ok["headers"])!).length)
        losses.t1("openapi/headers",
          `operation ${name}: response headers not modelled and dropped`);
      const okSchema = ok ? asObj(asObj(ok["content"] ?? {})?.["application/json"] ?? {})?.["schema"] : undefined;
      if (okSchema !== undefined)
        ret = jsonSchemaType(okSchema, "openapi", losses, decls, `${cap(name)}Result`);
      const other = Object.keys(responses).filter((k) => k !== okKey);
      if (other.length)
        losses.t1("openapi/responses",
          `${name}: responses ${other.join(", ")} dropped; only ${okKey} lifts to the return type`);
      decls.push({ kind: "fn", name, params, ret, body: [], exported: true });
    }
  }
  if (asObj(doc["webhooks"]))
    losses.t2("openapi/webhooks", "webhooks are native-only in this subset");
  return decls;
}
function emitOpenApi(decls: Decl[], losses: Losses): string {
  const schemaDecls = decls.filter((d) => d.kind !== "fn");
  const defs = declsToJsonSchemaDefs(schemaDecls, "openapi", losses);
  // rewrite $defs refs to components refs
  const fixRefs = (v: DocData): DocData => {
    if (Array.isArray(v)) return v.map(fixRefs);
    if (isObj(v)) {
      const out: Obj = {};
      for (const [k, sub] of Object.entries(v))
        out[k] = k === "$ref" && typeof sub === "string"
          ? sub.replace("#/$defs/", "#/components/schemas/") : fixRefs(sub);
      return out;
    }
    return v;
  };
  const paths: Obj = {};
  for (const d of decls) {
    if (d.kind !== "fn") continue;
    losses.t1("openapi/route",
      `fn ${d.name} emitted as POST /${d.name}; original path/method are not in the IR`);
    const parameters: DocData[] = [];
    let requestBody: DocData | undefined;
    for (const p of d.params) {
      const opt = p.type?.kind === "option";
      const schema = fixRefs(typeToJsonSchema(
        opt ? (p.type as { of: Type }).of : p.type, "openapi", losses));
      if (p.name === "body") {
        requestBody = { required: !opt,
          content: { "application/json": { schema } } };
      } else {
        parameters.push({ name: p.name, in: "query", required: !opt, schema });
      }
    }
    paths[`/${d.name}`] = { post: {
      operationId: d.name,
      ...(parameters.length ? { parameters } : {}),
      ...(requestBody ? { requestBody } : {}),
      responses: { "200": { description: "OK",
        ...(d.ret && d.ret.kind !== "void"
          ? { content: { "application/json": {
              schema: fixRefs(typeToJsonSchema(d.ret, "openapi", losses)) } } }
          : {}) } },
    } };
  }
  const doc: Obj = {
    openapi: "3.1.0",
    info: { title: "slop", version: "0.1.0" },
    paths,
    components: { schemas: fixRefs(defs) },
  };
  return JSON.stringify(doc, null, 2) + "\n";
}

function liftAsyncApi(src: string, losses: Losses): Decl[] {
  const doc = asObj(parseJsonOrYaml(src, "asyncapi", losses));
  if (!doc) { losses.t2("asyncapi/shape", "AsyncAPI document must be an object"); return []; }
  const decls: Decl[] = [];
  const components = asObj(doc["components"]);
  const schemas = components ? asObj(components["schemas"]) : null;
  if (schemas)
    for (const [name, schema] of Object.entries(schemas)) {
      const so = asObj(schema);
      const before = decls.length;
      const t = jsonSchemaType(
        so && typeof so["title"] !== "string" ? { ...so, title: name } : schema,
        "asyncapi", losses, decls, name);
      if (decls.length === before) decls.push({ kind: "alias", name, type: t });
    }
  const messages = components ? asObj(components["messages"]) : null;
  const payloadOf = (msg: DocData): DocData | undefined => {
    let mo = asObj(msg);
    if (mo && typeof mo["$ref"] === "string" && messages)
      mo = asObj(messages[mo["$ref"].split("/").pop()!]);
    return mo?.["payload"];
  };
  const channels = asObj(doc["channels"]) ?? {};
  for (const [addr, ch] of Object.entries(channels)) {
    const cho = asObj(ch);
    if (!cho) continue;
    // AsyncAPI 2: publish/subscribe on channel; 3: operations at top level
    for (const verb of ["publish", "subscribe"] as const) {
      const op = asObj(cho[verb]);
      if (!op) continue;
      const name = typeof op["operationId"] === "string"
        ? op["operationId"] : camel(`${verb} ${addr}`);
      const msgObj = asObj(op["message"]);
      const payload = payloadOf(op["message"] ?? {});
      const t = payload !== undefined
        ? jsonSchemaType(payload, "asyncapi", losses, decls, `${cap(name)}Message`)
        : T.any;
      const headerProps = asObj(asObj(msgObj?.["headers"] ?? {})?.["properties"] ?? {}) ?? {};
      const headerParams: Param[] = Object.entries(headerProps).map(([hn, hs]) => ({
        name: hn,
        type: jsonSchemaType(hs ?? {}, "asyncapi", losses, decls, `${cap(name)}${cap(camel(hn))}`),
      }));
      decls.push(verb === "publish"
        ? { kind: "fn", name, params: headerParams, ret: t, body: [], exported: true }
        : { kind: "fn", name,
            params: [{ name: "message", type: t }, ...headerParams],
            ret: T.void, body: [], exported: true });
    }
  }
  const operations = asObj(doc["operations"]);
  if (operations)
    for (const [name, op] of Object.entries(operations)) {
      const oo = asObj(op);
      if (!oo) continue;
      const action = oo["action"] === "receive" ? "subscribe" : "publish";
      const msgs = Array.isArray(oo["messages"]) ? oo["messages"] as DocData[] : [];
      const payload = msgs.length ? payloadOf(msgs[0]!) : undefined;
      const t = payload !== undefined
        ? jsonSchemaType(payload, "asyncapi", losses, decls, `${cap(name)}Message`)
        : T.any;
      decls.push(action === "publish"
        ? { kind: "fn", name, params: [], ret: t, body: [], exported: true }
        : { kind: "fn", name, params: [{ name: "message", type: t }],
            ret: T.void, body: [], exported: true });
    }
  return decls;
}
function emitAsyncApi(decls: Decl[], losses: Losses): string {
  const defs = declsToJsonSchemaDefs(
    decls.filter((d) => d.kind !== "fn"), "asyncapi", losses);
  const channels: Obj = {};
  for (const d of decls) {
    if (d.kind !== "fn") continue;
    losses.t1("asyncapi/channel",
      `fn ${d.name} emitted on channel ${d.name}; original address/broker bindings are not in the IR`);
    const isSub = d.params[0]?.name === "message";
    const payload = typeToJsonSchema(
      isSub ? d.params[0]!.type : d.ret, "asyncapi", losses);
    const headerParams = isSub ? d.params.slice(1) : d.params;
    const headerProps: Obj = {};
    for (const p of headerParams)
      headerProps[p.name] = typeToJsonSchema(p.type, "asyncapi", losses);
    if (headerParams.length)
      losses.t1("asyncapi/headers",
        `fn ${d.name} parameters bridged as message headers`);
    channels[d.name] = { [isSub ? "subscribe" : "publish"]: {
      operationId: d.name,
      message: { payload,
        ...(headerParams.length
          ? { headers: { type: "object", properties: headerProps } } : {}) },
    } };
  }
  const doc: Obj = {
    asyncapi: "2.6.0",
    info: { title: "slop", version: "0.1.0" },
    channels,
    components: { schemas: defs },
  };
  return JSON.stringify(doc, null, 2) + "\n";
}

// ---- Avro
function avroType(schema: DocData, losses: Losses, decls: Decl[], hint: string): Type {
  if (typeof schema === "string") {
    switch (schema) {
      case "null": return T.option(T.any);
      case "boolean": return T.bool;
      case "int": case "long":
        if (schema === "long")
          losses.t1("avro/long", "long (64-bit) lowered to IR int; width not preserved");
        return T.int;
      case "float": case "double": return T.float;
      case "string": return T.string;
      case "bytes":
        losses.t1("avro/bytes", "bytes lowered to named type bytes");
        return T.named("bytes");
      default: return T.named(schema.split(".").pop()!);
    }
  }
  if (Array.isArray(schema)) {
    const nonNull = schema.filter((s) => s !== "null");
    if (nonNull.length === 1 && schema.length === 2)
      return T.option(avroType(nonNull[0]!, losses, decls, hint));
    losses.t2("avro/union", `union of ${schema.length} types at ${hint} has no IR type`);
    return T.any;
  }
  const o = asObj(schema);
  if (!o) { losses.t2("avro/schema", `bad schema at ${hint}`); return T.any; }
  if (typeof o["logicalType"] === "string")
    losses.t1("avro/logical-type",
      `logicalType "${o["logicalType"]}" at ${hint} lowered to its base type`);
  switch (o["type"]) {
    case "record": {
      const name = String(o["name"] ?? cap(camel(hint)));
      const fields = (Array.isArray(o["fields"]) ? o["fields"] as DocData[] : [])
        .filter(isObj).map((f) => ({
          name: String(f["name"]),
          type: avroType(f["type"] ?? "string", losses, decls,
            `${name}${cap(camel(String(f["name"])))}`),
        }));
      if (!decls.some((d) => d.kind === "struct" && d.name === name))
        decls.push({ kind: "struct", name, fields, exported: true });
      return T.named(name);
    }
    case "enum": {
      const name = String(o["name"] ?? cap(camel(hint)));
      const symbols = Array.isArray(o["symbols"]) ? o["symbols"] as string[] : [];
      if (!decls.some((d) => d.kind === "enum" && d.name === name))
        decls.push({ kind: "enum", name, variants: symbols, exported: true });
      return T.named(name);
    }
    case "array":
      return T.array(avroType(o["items"] ?? "string", losses, decls, `${hint}Item`));
    case "map":
      return T.map(T.string, avroType(o["values"] ?? "string", losses, decls, `${hint}Value`));
    case "fixed":
      losses.t1("avro/fixed", `fixed(${String(o["size"])}) lowered to named type bytes`);
      return T.named("bytes");
    default:
      return avroType(o["type"] ?? "string", losses, decls, hint);
  }
}
function liftAvro(src: string, losses: Losses): Decl[] {
  const doc = parseJsonOrYaml(src, "avro", losses);
  const decls: Decl[] = [];
  const o = asObj(doc);
  if (o && Array.isArray(o["types"])) {
    // Avro protocol
    for (const t of o["types"] as DocData[]) avroType(t, losses, decls, "Type");
    const msgs = asObj(o["messages"]);
    if (msgs)
      for (const [name, m] of Object.entries(msgs)) {
        const mo = asObj(m);
        const params: Param[] = (Array.isArray(mo?.["request"])
          ? mo!["request"] as DocData[] : []).filter(isObj).map((f) => ({
            name: String(f["name"]),
            type: avroType(f["type"] ?? "string", losses, decls, cap(camel(name))),
          }));
        decls.push({ kind: "fn", name, params,
          ret: avroType(mo?.["response"] ?? "null", losses, decls, cap(camel(name))),
          body: [], exported: true });
      }
    return decls;
  }
  avroType(doc, losses, decls, "Root");
  return decls;
}
function typeToAvro(t: Type | undefined, losses: Losses): DocData {
  if (!t) return "string";
  switch (t.kind) {
    case "int": return "long";
    case "float": return "double";
    case "bool": return "boolean";
    case "string": return "string";
    case "void": return "null";
    case "any":
      losses.t2("avro/any", "Avro has no any type; emitted as string");
      return "string";
    case "array": return { type: "array", items: typeToAvro(t.of, losses) };
    case "map":
      if (t.key.kind !== "string")
        losses.t2("avro/map-key", "Avro map keys are strings");
      return { type: "map", values: typeToAvro(t.value, losses) };
    case "option": return ["null", typeToAvro(t.of, losses)];
    case "named": return t.name === "bytes" ? "bytes" : t.name;
    case "fn":
      losses.t2("avro/fn-type", "function type has no Avro form");
      return "string";
  }
}
function emitAvro(decls: Decl[], losses: Losses): string {
  const types: DocData[] = [];
  const messages: Obj = {};
  for (const d of decls) {
    if (d.kind === "struct")
      types.push({ type: "record", name: d.name,
        fields: d.fields.map((f) => ({ name: f.name, type: typeToAvro(f.type, losses) })) });
    else if (d.kind === "enum")
      types.push({ type: "enum", name: d.name, symbols: d.variants });
    else if (d.kind === "alias") {
      losses.t1("avro/alias", `alias ${d.name} has no Avro named form; emitted as a record wrapper is wrong, so dropped`);
    } else if (d.kind === "fn") {
      messages[d.name] = {
        request: d.params.map((p) => ({ name: p.name, type: typeToAvro(p.type, losses) })),
        response: typeToAvro(d.ret, losses),
      };
    } else if (d.kind === "const")
      losses.t2("avro/const", `const ${d.name} has no Avro form`);
  }
  if (Object.keys(messages).length || types.length !== 1)
    return JSON.stringify({ protocol: "Slop", types, messages }, null, 2) + "\n";
  return JSON.stringify(types[0], null, 2) + "\n";
}

// ---- Cap'n Proto / FlatBuffers / Parquet: brace-schema text formats
type BraceField = { name: string; type: string };
function braceBlocks(src: string): { head: string; body: string }[] {
  const out: { head: string; body: string }[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf("{", i);
    if (open < 0) break;
    const head = src.slice(i, open).trim();
    let depth = 0, j = open;
    while (j < src.length) {
      if (src[j] === "{") depth++;
      else if (src[j] === "}") { depth--; if (!depth) break; }
      j++;
    }
    out.push({ head, body: src.slice(open + 1, j) });
    i = j + 1;
  }
  return out;
}
const CAPNP_SCALARS: Record<string, Type> = {
  Void: T.void, Bool: T.bool, Int8: T.int, Int16: T.int, Int32: T.int,
  Int64: T.int, UInt8: T.int, UInt16: T.int, UInt32: T.int, UInt64: T.int,
  Float32: T.float, Float64: T.float, Text: T.string, Data: T.named("bytes"),
  AnyPointer: T.any,
};
function capnpType(s: string, losses: Losses): Type {
  s = s.trim();
  const list = /^List\((.+)\)$/.exec(s);
  if (list) return T.array(capnpType(list[1]!, losses));
  if (s in CAPNP_SCALARS) {
    if (/^(Int|UInt|Float)\d+$/.test(s))
      losses.t1("capnproto/width", `${s} lowered to IR ${s.startsWith("Float") ? "float" : "int"}; width not preserved`);
    return CAPNP_SCALARS[s]!;
  }
  return T.named(s.split(".").pop()!);
}
function liftCapnp(src: string, losses: Losses): Decl[] {
  const clean = src.replace(/#[^\n]*/g, "");
  const decls: Decl[] = [];
  for (const stmt of clean.split(";")) {
    const s = stmt.trim();
    if (/^(using|annotation)\b/.test(s) && s)
      losses.t1("capnproto/directive", `directive dropped: ${s.split(/\s/)[0]}`);
    if (/^const\b/.test(s) && s)
      losses.t2("capnproto/const", "const declarations are native-only in this subset");
  }
  for (const { head, body } of braceBlocks(clean)) {
    const m = /(struct|enum|interface|union)\s+([A-Za-z_][\w]*)\s*$/.exec(head.trim());
    if (!m) continue;
    const [, kind, name] = m as unknown as [string, string, string];
    if (kind === "enum") {
      const variants = [...body.matchAll(/([A-Za-z_][\w]*)\s*@\d+/g)].map((x) => x[1]!);
      decls.push({ kind: "enum", name, variants, exported: true });
    } else if (kind === "interface") {
      for (const mm of body.matchAll(
        /([A-Za-z_][\w]*)\s*@\d+\s*\(([^)]*)\)\s*(?:->\s*\(([^)]*)\))?\s*;/g)) {
        const params: Param[] = mm[2]!.trim() ? mm[2]!.split(",").map((p) => {
          const [pn, pt] = p.split(":").map((x) => x.trim());
          return { name: pn!, type: capnpType(pt ?? "Void", losses) };
        }) : [];
        let ret: Type = T.void;
        const retBody = (mm[3] ?? "").trim();
        if (retBody) {
          const parts = retBody.split(",");
          if (parts.length === 1) {
            const [, rt] = parts[0]!.split(":").map((x) => x.trim());
            ret = capnpType(rt ?? "Void", losses);
          } else {
            losses.t1("capnproto/multi-result",
              `method ${mm[1]} returns ${parts.length} values; lowered to a ${cap(mm[1]!)}Result struct`);
            const fields = parts.map((p) => {
              const [pn, pt] = p.split(":").map((x) => x.trim());
              return { name: pn!, type: capnpType(pt ?? "Void", losses) };
            });
            decls.push({ kind: "struct", name: `${cap(mm[1]!)}Result`, fields, exported: true });
            ret = T.named(`${cap(mm[1]!)}Result`);
          }
        }
        decls.push({ kind: "fn", name: mm[1]!, params, ret, body: [], exported: true });
      }
    } else {
      if (kind === "union")
        losses.t1("capnproto/union", `union ${name} lowered to struct; exclusivity dropped`);
      if (/\bunion\s*\{/.test(body))
        losses.t2("capnproto/union",
          `anonymous union in ${name}: exclusivity/discriminant have no IR form`);
      const fields: { name: string; type?: Type }[] = [];
      for (const fm of body.matchAll(/([A-Za-z_][\w]*)\s*@\d+\s*:\s*([^;=]+)(?:=[^;]*)?;/g))
        fields.push({ name: fm[1]!, type: capnpType(fm[2]!, losses) });
      decls.push({ kind: "struct", name, fields, exported: true });
    }
  }
  return decls;
}
function typeToCapnp(t: Type | undefined, losses: Losses): string {
  if (!t) return "AnyPointer";
  switch (t.kind) {
    case "int": return "Int64";
    case "float": return "Float64";
    case "bool": return "Bool";
    case "string": return "Text";
    case "void": return "Void";
    case "any": return "AnyPointer";
    case "array": return `List(${typeToCapnp(t.of, losses)})`;
    case "map":
      losses.t2("capnproto/map", "Cap'n Proto has no map type; use List of pairs");
      return "AnyPointer";
    case "option":
      losses.t1("capnproto/option",
        "Cap'n Proto fields are always present (default-valued); option lowered to plain field");
      return typeToCapnp(t.of, losses);
    case "named": return t.name === "bytes" ? "Data" : t.name;
    case "fn":
      losses.t2("capnproto/fn-type", "function type has no Cap'n Proto form");
      return "AnyPointer";
  }
}
function emitCapnp(decls: Decl[], losses: Losses): string {
  const out: string[] = [];
  const fns = decls.filter((d) => d.kind === "fn");
  for (const d of decls) {
    if (d.kind === "struct")
      out.push(`struct ${d.name} {\n${d.fields.map((f, j) =>
        `  ${f.name} @${j} :${typeToCapnp(f.type, losses)};`).join("\n")}\n}`);
    else if (d.kind === "enum")
      out.push(`enum ${d.name} {\n${d.variants.map((v, j) => `  ${v} @${j};`).join("\n")}\n}`);
    else if (d.kind === "alias")
      losses.t1("capnproto/alias", `alias ${d.name} dropped; Cap'n Proto using-aliases are file-scoped`);
    else if (d.kind === "const")
      losses.t2("capnproto/const", `const ${d.name} not emitted in this subset`);
  }
  if (fns.length)
    out.push(`interface Api {\n${fns.map((d, j) => {
      const fn = d as Extract<Decl, { kind: "fn" }>;
      const params = fn.params.map((p) => `${p.name} :${typeToCapnp(p.type, losses)}`).join(", ");
      const ret = fn.ret && fn.ret.kind !== "void"
        ? ` -> (result :${typeToCapnp(fn.ret, losses)})` : "";
      return `  ${fn.name} @${j} (${params})${ret};`;
    }).join("\n")}\n}`);
  return out.join("\n\n") + "\n";
}

const FB_SCALARS: Record<string, Type> = {
  bool: T.bool, byte: T.int, ubyte: T.int, short: T.int, ushort: T.int,
  int: T.int, uint: T.int, long: T.int, ulong: T.int, float: T.float,
  double: T.float, string: T.string,
};
function fbType(s: string, losses: Losses): Type {
  s = s.trim();
  const arr = /^\[(.+)\]$/.exec(s);
  if (arr) return T.array(fbType(arr[1]!, losses));
  if (s in FB_SCALARS) {
    if (/^(u?byte|u?short|u?int|u?long|float|double)$/.test(s))
      losses.t1("flatbuffers/width", `${s} lowered to IR ${s === "float" || s === "double" ? "float" : "int"}; width not preserved`);
    return FB_SCALARS[s]!;
  }
  return T.named(s.split(".").pop()!);
}
function liftFlatBuffers(src: string, losses: Losses): Decl[] {
  const clean = src.replace(/\/\/[^\n]*/g, "");
  const decls: Decl[] = [];
  for (const m of clean.matchAll(/^\s*(namespace|root_type|file_identifier|file_extension|attribute)\s+([^;]+);/gm))
    losses.t1("flatbuffers/directive", `${m[1]} ${m[2]!.trim()} dropped`);
  for (const { head, body } of braceBlocks(clean)) {
    const m = /(table|struct|enum|union|rpc_service)\s+([A-Za-z_][\w]*)(?:\s*:\s*[A-Za-z_][\w]*)?\s*$/
      .exec(head.trim());
    if (!m) continue;
    const [, kind, name] = m as unknown as [string, string, string];
    if (kind === "enum") {
      const variants = body.split(",").map((v) => v.trim().split(/[\s=(]/)[0]!)
        .filter((v) => /^[A-Za-z_][\w]*$/.test(v));
      decls.push({ kind: "enum", name, variants, exported: true });
    } else if (kind === "union") {
      losses.t1("flatbuffers/union", `union ${name} lowered to alias of any`);
      decls.push({ kind: "alias", name, type: T.any });
    } else if (kind === "rpc_service") {
      for (const mm of body.matchAll(
        /([A-Za-z_][\w]*)\s*\(\s*([A-Za-z_][\w]*)\s*\)\s*:\s*([A-Za-z_][\w]*)/g))
        decls.push({ kind: "fn", name: mm[1]!,
          params: [{ name: "request", type: T.named(mm[2]!) }],
          ret: T.named(mm[3]!), body: [], exported: true });
    } else {
      if (kind === "struct")
        losses.t1("flatbuffers/struct",
          `struct ${name} lowered to IR struct; table/struct wire distinction dropped`);
      const fields: { name: string; type?: Type }[] = [];
      for (const fm of body.matchAll(
        /([A-Za-z_][\w]*)\s*:\s*(\[[^\]]+\]|[A-Za-z_][\w.]*)\s*(=\s*null)?\s*(?:\([^)]*\))?\s*;/g)) {
        const base = fbType(fm[2]!, losses);
        fields.push({ name: fm[1]!, type: fm[3] ? T.option(base) : base });
      }
      decls.push({ kind: "struct", name, fields, exported: true });
    }
  }
  return decls;
}
function typeToFb(t: Type | undefined, losses: Losses): string {
  if (!t) return "string";
  switch (t.kind) {
    case "int": return "long";
    case "float": return "double";
    case "bool": return "bool";
    case "string": return "string";
    case "void":
      losses.t2("flatbuffers/void", "void field has no FlatBuffers form");
      return "bool";
    case "any":
      losses.t2("flatbuffers/any", "FlatBuffers has no any type; emitted as string");
      return "string";
    case "array": return `[${typeToFb(t.of, losses)}]`;
    case "map":
      losses.t2("flatbuffers/map", "FlatBuffers has no map type; use a vector of tables");
      return "[string]";
    case "option": return typeToFb(t.of, losses);
    case "named": return t.name === "bytes" ? "[ubyte]" : t.name;
    case "fn":
      losses.t2("flatbuffers/fn-type", "function type has no FlatBuffers form");
      return "string";
  }
}
function emitFlatBuffers(decls: Decl[], losses: Losses): string {
  const out: string[] = [];
  const fns = decls.filter((d) => d.kind === "fn");
  for (const d of decls) {
    if (d.kind === "struct")
      out.push(`table ${d.name} {\n${d.fields.map((f) =>
        `  ${f.name}: ${typeToFb(f.type, losses)}${f.type?.kind === "option" ? " = null" : ""};`)
        .join("\n")}\n}`);
    else if (d.kind === "enum")
      out.push(`enum ${d.name} : int {\n${d.variants.map((v) => `  ${v},`).join("\n")}\n}`);
    else if (d.kind === "alias")
      losses.t1("flatbuffers/alias", `alias ${d.name} dropped; FlatBuffers has no type alias`);
    else if (d.kind === "const")
      losses.t2("flatbuffers/const", `const ${d.name} has no FlatBuffers form`);
  }
  if (fns.length) {
    out.push(`rpc_service Api {\n${fns.map((d) => {
      const fn = d as Extract<Decl, { kind: "fn" }>;
      const req = fn.params[0]?.type;
      const reqName = req?.kind === "named" ? req.name : "Request";
      if (fn.params.length !== 1 || req?.kind !== "named")
        losses.t2("flatbuffers/rpc-params",
          `fn ${fn.name} must take exactly one table parameter for rpc_service`);
      const retName = fn.ret?.kind === "named" ? fn.ret.name : "Response";
      if (fn.ret?.kind !== "named")
        losses.t2("flatbuffers/rpc-return",
          `fn ${fn.name} must return a table type for rpc_service`);
      return `  ${fn.name}(${reqName}): ${retName};`;
    }).join("\n")}\n}`);
  }
  const firstStruct = decls.find((d) => d.kind === "struct");
  if (firstStruct && "name" in firstStruct)
    out.push(`root_type ${firstStruct.name};`);
  return out.join("\n\n") + "\n";
}

// ---- Parquet schema (message syntax)
function parquetType(
  physical: string, logical: string | undefined, losses: Losses,
): Type {
  const log = (logical ?? "").toUpperCase();
  if (log.startsWith("STRING") || log.startsWith("ENUM") || log.startsWith("JSON"))
    return T.string;
  if (log.startsWith("DECIMAL")) {
    losses.t1("parquet/decimal", "DECIMAL lowered to float; precision/scale dropped");
    return T.float;
  }
  if (/^(DATE|TIME|TIMESTAMP)/.test(log)) {
    losses.t1("parquet/temporal", `${log} lowered to int (epoch value)`);
    return T.int;
  }
  switch (physical.toUpperCase()) {
    case "BOOLEAN": return T.bool;
    case "INT32": case "INT64": case "INT96": return T.int;
    case "FLOAT": case "DOUBLE": return T.float;
    case "BYTE_ARRAY": case "FIXED_LEN_BYTE_ARRAY":
      losses.t1("parquet/bytes", `${physical} without STRING logical type lowered to named bytes`);
      return T.named("bytes");
    default:
      losses.t2("parquet/type", `unknown physical type ${physical}`);
      return T.any;
  }
}
function liftParquet(src: string, losses: Losses): Decl[] {
  const clean = src.replace(/\/\/[^\n]*/g, "");
  const decls: Decl[] = [];
  // recursive descent over: message/group Name { fields } and leaf fields
  let i = 0;
  const skip = () => { while (i < clean.length && /[\s;]/.test(clean[i]!)) i++; };
  const word = (): string => {
    skip();
    const m = /^[A-Za-z_][\w]*/.exec(clean.slice(i));
    if (!m) return "";
    i += m[0].length;
    return m[0];
  };
  const parseFields = (structName: string): { name: string; type?: Type }[] => {
    const fields: { name: string; type?: Type }[] = [];
    for (;;) {
      skip();
      if (i >= clean.length || clean[i] === "}") { i++; break; }
      const rep = word().toUpperCase();
      if (!["REQUIRED", "OPTIONAL", "REPEATED"].includes(rep)) {
        losses.t2("parquet/parse", `expected REQUIRED/OPTIONAL/REPEATED, got "${rep}"`);
        break;
      }
      const phys = word();
      const fname = word();
      skip();
      let logical: string | undefined;
      if (clean[i] === "(") {
        const close = clean.indexOf(")", i);
        logical = clean.slice(i + 1, close).trim();
        i = close + 1;
      }
      skip();
      let type: Type;
      if (phys.toLowerCase() === "group") {
        if (clean[i] === "{") {
          i++;
          const innerName = cap(camel(`${structName} ${fname}`));
          if ((logical ?? "").toUpperCase() === "LIST") {
            // OPTIONAL group x (LIST) { REPEATED group list { REQUIRED T element; } }
            // parseFields yields [{name:"list", type: array<wrapperStruct>}]
            // where wrapperStruct = { element: T }; unwrap both layers.
            const inner = parseFields(innerName);
            const elem = inner[0];
            let elemType: Type = elem?.type ?? T.any;
            if (elemType.kind === "array") elemType = elemType.of;
            if (elemType.kind === "named") {
              const wi = decls.findIndex((d) =>
                d.kind === "struct" && d.name === (elemType as { name: string }).name);
              const wrapper = wi >= 0 ? decls[wi] : undefined;
              if (wrapper && wrapper.kind === "struct" &&
                  wrapper.fields.length === 1 &&
                  wrapper.fields[0]!.name === "element") {
                elemType = wrapper.fields[0]!.type ?? T.any;
                decls.splice(wi, 1);
              }
            }
            type = T.array(elemType);
          } else if ((logical ?? "").toUpperCase() === "MAP") {
            const inner = parseFields(innerName);
            const kv = decls.find((d) => d.kind === "struct" && d.name === innerName);
            void inner;
            if (kv && kv.kind === "struct" && kv.fields.length >= 2) {
              type = T.map(kv.fields[0]!.type ?? T.string, kv.fields[1]!.type ?? T.any);
              decls.splice(decls.indexOf(kv), 1);
            } else type = T.map(T.string, T.any);
          } else {
            const inner = parseFields(innerName);
            decls.push({ kind: "struct", name: innerName, fields: inner, exported: true });
            type = T.named(innerName);
          }
        } else {
          losses.t2("parquet/parse", `group ${fname} without a body`);
          type = T.any;
        }
      } else {
        type = parquetType(phys, logical, losses);
      }
      if (rep === "REPEATED") type = T.array(type);
      else if (rep === "OPTIONAL" && type.kind !== "array") type = T.option(type);
      fields.push({ name: fname, type });
    }
    return fields;
  };
  for (;;) {
    skip();
    if (i >= clean.length) break;
    const kw = word();
    if (kw.toLowerCase() !== "message") {
      losses.t2("parquet/parse", `expected "message", got "${kw}"`);
      break;
    }
    const name = word();
    skip();
    if (clean[i] !== "{") {
      losses.t2("parquet/parse", `message ${name} without a body`);
      break;
    }
    i++;
    const fields = parseFields(name);
    decls.push({ kind: "struct", name, fields, exported: true });
  }
  return decls;
}
function parquetField(f: { name: string; type?: Type }, losses: Losses, indent: string): string {
  const t = f.type;
  const leaf = (rep: string, ty: Type): string => {
    switch (ty.kind) {
      case "bool": return `${indent}${rep} BOOLEAN ${f.name};`;
      case "int": return `${indent}${rep} INT64 ${f.name};`;
      case "float": return `${indent}${rep} DOUBLE ${f.name};`;
      case "string": return `${indent}${rep} BYTE_ARRAY ${f.name} (STRING);`;
      case "named":
        if (ty.name === "bytes") return `${indent}${rep} BYTE_ARRAY ${f.name};`;
        losses.t1("parquet/nested",
          `field ${f.name} of type ${ty.name} emitted as group placeholder; see its own message`);
        return `${indent}${rep} group ${f.name} {\n${indent}  OPTIONAL BYTE_ARRAY _ref (STRING);\n${indent}}`;
      case "array": {
        const elem = parquetField({ name: "element", type: ty.of }, losses, indent + "    ")
          .replace("element", "element");
        return `${indent}${rep} group ${f.name} (LIST) {\n${indent}  REPEATED group list {\n${elem}\n${indent}  }\n${indent}}`;
      }
      case "map": {
        const k = parquetField({ name: "key", type: ty.key }, losses, indent + "    ");
        const v = parquetField({ name: "value", type: ty.value }, losses, indent + "    ");
        return `${indent}${rep} group ${f.name} (MAP) {\n${indent}  REPEATED group key_value {\n${k}\n${v}\n${indent}  }\n${indent}}`;
      }
      case "option": return leaf("OPTIONAL", ty.of);
      default:
        losses.t2("parquet/type", `type ${ty.kind} at ${f.name} has no Parquet form`);
        return `${indent}${rep} BYTE_ARRAY ${f.name} (STRING);`;
    }
  };
  if (!t) return `${indent}OPTIONAL BYTE_ARRAY ${f.name} (STRING);`;
  return leaf(t.kind === "option" ? "OPTIONAL" : "REQUIRED",
    t.kind === "option" ? t.of : t);
}
function emitParquet(decls: Decl[], losses: Losses): string {
  const out: string[] = [];
  for (const d of decls) {
    if (d.kind === "struct")
      out.push(`message ${d.name} {\n${d.fields.map((f) =>
        parquetField(f, losses, "  ")).join("\n")}\n}`);
    else if (d.kind === "enum") {
      losses.t1("parquet/enum", `enum ${d.name} emitted as a STRING field message; variants dropped`);
      out.push(`message ${d.name} {\n  REQUIRED BYTE_ARRAY value (STRING);\n}`);
    } else if (d.kind === "fn")
      losses.t2("parquet/operation", `fn ${d.name}: Parquet schema declares columns, not operations`);
    else if (d.kind === "alias")
      losses.t1("parquet/alias", `alias ${d.name} dropped`);
    else if (d.kind === "const")
      losses.t2("parquet/const", `const ${d.name} has no Parquet form`);
  }
  return out.join("\n\n") + "\n";
}

// ================================================================ iCal/vCard
// Model {components:[{type, props:{NAME: value | {value,params} | [...]}}]}
function parseComponents(src: string, lang: string, losses: Losses): DocData {
  // unfold continuation lines (CRLF + single space/tab)
  const lines = src.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n")
    .filter((l) => l.trim() !== "");
  const unescape = (s: string) => s
    .replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
  const root: Obj[] = [];
  const stack: Obj[] = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon < 0) {
      losses.t2(`${lang}/parse`, `line without ":": ${line}`);
      continue;
    }
    const head = line.slice(0, colon);
    const rawValue = line.slice(colon + 1);
    const [rawName, ...paramParts] = head.split(";");
    const name = rawName!.trim().toUpperCase();
    if (name === "BEGIN") {
      const comp: Obj = { type: rawValue.trim().toUpperCase(), props: {} };
      if (stack.length) {
        const parent = stack[stack.length - 1]!;
        const kids = (parent["components"] as DocData[] | undefined) ?? [];
        kids.push(comp);
        parent["components"] = kids;
      } else root.push(comp);
      stack.push(comp);
      continue;
    }
    if (name === "END") {
      const comp = stack.pop();
      if (!comp || comp["type"] !== rawValue.trim().toUpperCase())
        losses.t2(`${lang}/parse`, `mismatched END:${rawValue}`);
      continue;
    }
    if (!stack.length) {
      losses.t2(`${lang}/parse`, `property ${name} outside any component`);
      continue;
    }
    const params: Obj = {};
    for (const pp of paramParts) {
      const eq = pp.indexOf("=");
      if (eq > 0) params[pp.slice(0, eq).toUpperCase()] = pp.slice(eq + 1);
    }
    const value: DocData = Object.keys(params).length
      ? { value: unescape(rawValue), params }
      : unescape(rawValue);
    const props = stack[stack.length - 1]!["props"] as Obj;
    if (name in props) {
      const prev = props[name]!;
      props[name] = Array.isArray(prev) ? [...prev, value] : [prev, value];
    } else props[name] = value;
  }
  if (stack.length)
    losses.t2(`${lang}/parse`, `unclosed component ${String(stack[stack.length - 1]!["type"])}`);
  return { components: root as unknown as DocData };
}
function emitComponents(
  value: DocData, lang: string, losses: Losses,
  wrap: (comps: Obj[]) => Obj[],
): string {
  const o = asObj(value);
  if (!o || !Array.isArray(o["components"])) {
    shapeT2(losses, lang, "{components:[{type,props}]}", value);
    return "";
  }
  const escape = (s: string) => s.replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
  const lines: string[] = [];
  const emitComp = (comp: Obj) => {
    lines.push(`BEGIN:${String(comp["type"])}`);
    const props = asObj(comp["props"]) ?? {};
    for (const [name, v] of Object.entries(props)) {
      const vals = Array.isArray(v) ? v : [v];
      for (const item of vals) {
        if (isObj(item) && typeof item["value"] === "string") {
          const params = asObj(item["params"]) ?? {};
          const ps = Object.entries(params)
            .map(([k, pv]) => `;${k}=${String(pv)}`).join("");
          lines.push(`${name}${ps}:${escape(item["value"])}`);
        } else {
          const s = scalarStr(item, lang, losses, name);
          if (s !== null) lines.push(`${name}:${escape(s)}`);
        }
      }
    }
    for (const kid of (comp["components"] as DocData[] | undefined) ?? [])
      if (isObj(kid)) emitComp(kid);
    lines.push(`END:${String(comp["type"])}`);
  };
  for (const comp of wrap((o["components"] as DocData[]).filter(isObj)))
    emitComp(comp);
  // fold at 75 octets (approx: chars), continuation = CRLF + space
  const folded = lines.flatMap((l) => {
    if (l.length <= 75) return [l];
    const parts = [l.slice(0, 75)];
    let rest = l.slice(75);
    while (rest.length > 74) { parts.push(" " + rest.slice(0, 74)); rest = rest.slice(74); }
    if (rest) parts.push(" " + rest);
    return parts;
  });
  return folded.join("\r\n") + "\r\n";
}
function liftICalendar(src: string, losses: Losses): DocData {
  const model = parseComponents(src, "icalendar", losses) as Obj;
  const comps = (model["components"] as DocData[]).filter(isObj);
  const cal = comps.find((c) => c["type"] === "VCALENDAR");
  if (!cal) {
    losses.t2("icalendar/root", "no BEGIN:VCALENDAR component");
    return model;
  }
  const props = asObj(cal["props"]) ?? {};
  const { VERSION: _v, PRODID: _p, ...rest } = props;
  if (_p !== undefined && _p !== "-//slop//markup-data//EN")
    losses.t1("icalendar/prodid",
      `PRODID ${JSON.stringify(_p)} not preserved; ` +
      `regenerated as -//slop//markup-data//EN`);
  if (_v !== undefined && _v !== "2.0")
    losses.t1("icalendar/version",
      `VERSION ${JSON.stringify(_v)} not preserved; regenerated as 2.0`);
  return {
    ...(Object.keys(rest).length ? { props: rest } : {}),
    components: (cal["components"] ?? []) as DocData,
  };
}
function emitICalendar(value: DocData, losses: Losses): string {
  const o = asObj(value);
  if (!o || !Array.isArray(o["components"])) {
    shapeT2(losses, "icalendar", "{components:[{type,props}]}", value);
    return "";
  }
  for (const c of (o["components"] as DocData[]).filter(isObj))
    if (c["type"] === "VCARD")
      losses.t2("icalendar/vcard", "a VCARD contact has no iCalendar component form");
  return emitComponents(value, "icalendar", losses, (comps) => [{
    type: "VCALENDAR",
    props: { VERSION: "2.0", PRODID: "-//slop//markup-data//EN",
      ...(asObj(o["props"]) ?? {}) },
    components: comps as unknown as DocData,
  }]);
}
function liftVCard(src: string, losses: Losses): DocData {
  const model = parseComponents(src, "vcard", losses) as Obj;
  for (const c of (model["components"] as DocData[]).filter(isObj))
    if (c["type"] !== "VCARD")
      losses.t2("vcard/root", `component ${String(c["type"])} is not a VCARD`);
  return model;
}
function emitVCard(value: DocData, losses: Losses): string {
  const o = asObj(value);
  if (o && Array.isArray(o["components"]))
    for (const c of (o["components"] as DocData[]).filter(isObj))
      if (c["type"] !== "VCARD")
        losses.t2("vcard/component",
          `${String(c["type"])} component has no vCard form (contacts only)`);
  return emitComponents(value, "vcard", losses, (comps) => comps);
}

// ================================================================ geo
// GeoJSON is the data model; KML/GPX are element trees that convert
// to/from it (Placemark/Point/LineString, wpt/trk/rte).
function liftGeoJson(src: string, losses: Losses): DocData {
  let value: DocData;
  try { value = JSON.parse(src) as DocData; }
  catch (e) { throw new Error(`geojson: invalid JSON: ${(e as Error).message}`); }
  const o = asObj(value);
  if (!o || typeof o["type"] !== "string")
    losses.t2("geojson/shape", "GeoJSON value needs a \"type\" member");
  return value;
}
const geoFeatures = (value: DocData): Obj[] => {
  const o = asObj(value);
  if (!o) return [];
  if (o["type"] === "FeatureCollection" && Array.isArray(o["features"]))
    return (o["features"] as DocData[]).filter(isObj);
  if (o["type"] === "Feature") return [o];
  if (typeof o["type"] === "string")
    return [{ type: "Feature", geometry: o, properties: {} }];
  return [];
};
const coordStr = (c: DocData): string =>
  Array.isArray(c) ? c.map((n) => String(n)).join(",") : "";
function geoJsonToKml(value: DocData, losses: Losses): string {
  const placemarks: XmlNode[] = [];
  for (const f of geoFeatures(value)) {
    const props = asObj(f["properties"]) ?? {};
    const geom = asObj(f["geometry"]);
    const kids: XmlNode[] = [];
    if (typeof props["name"] === "string")
      kids.push({ tag: "name", attrs: {}, children: [props["name"]] });
    const extra = Object.entries(props).filter(([k]) => k !== "name");
    if (extra.length)
      losses.t1("kml/properties",
        `feature properties [${extra.map(([k]) => k).join(", ")}] dropped; KML ExtendedData not in subset`);
    if (geom) {
      const coords = geom["coordinates"];
      if (geom["type"] === "Point")
        kids.push({ tag: "Point", attrs: {}, children: [
          { tag: "coordinates", attrs: {}, children: [coordStr(coords as DocData)] }] });
      else if (geom["type"] === "LineString" && Array.isArray(coords))
        kids.push({ tag: "LineString", attrs: {}, children: [
          { tag: "coordinates", attrs: {},
            children: [(coords as DocData[]).map(coordStr).join(" ")] }] });
      else if (geom["type"] === "Polygon" && Array.isArray(coords))
        kids.push({ tag: "Polygon", attrs: {}, children: [
          { tag: "outerBoundaryIs", attrs: {}, children: [
            { tag: "LinearRing", attrs: {}, children: [
              { tag: "coordinates", attrs: {},
                children: [((coords as DocData[])[0] as DocData[] ?? []).map(coordStr).join(" ")] }] }] }] });
      else
        losses.t2("kml/geometry", `geometry type ${String(geom["type"])} is native-only in this subset`);
    }
    placemarks.push({ tag: "Placemark", attrs: {}, children: kids });
  }
  const root: XmlNode = {
    tag: "kml", attrs: { xmlns: "http://www.opengis.net/kml/2.2" },
    children: [{ tag: "Document", attrs: {}, children: placemarks }],
  };
  return `<?xml version="1.0" encoding="UTF-8"?>\n${emitXmlNode(root, 0)}\n`;
}
function geoJsonToGpx(value: DocData, losses: Losses): string {
  const kids: XmlNode[] = [];
  const pt = (tag: string, c: DocData, name?: string): XmlNode => ({
    tag, attrs: { lat: String((c as DocData[])[1]), lon: String((c as DocData[])[0]) },
    children: name ? [{ tag: "name", attrs: {}, children: [name] }] : [],
  });
  for (const f of geoFeatures(value)) {
    const props = asObj(f["properties"]) ?? {};
    const geom = asObj(f["geometry"]);
    const name = typeof props["name"] === "string" ? props["name"] : undefined;
    if (!geom) continue;
    if (geom["type"] === "Point")
      kids.push(pt("wpt", geom["coordinates"] as DocData, name));
    else if (geom["type"] === "LineString" && Array.isArray(geom["coordinates"]))
      kids.push({ tag: "trk", attrs: {}, children: [
        ...(name ? [{ tag: "name", attrs: {}, children: [name] }] : []),
        { tag: "trkseg", attrs: {}, children:
          (geom["coordinates"] as DocData[]).map((c) => pt("trkpt", c)) },
      ] });
    else
      losses.t2("gpx/geometry",
        `geometry type ${String(geom["type"])} has no GPX form (points/tracks only)`);
  }
  const root: XmlNode = {
    tag: "gpx",
    attrs: { version: "1.1", creator: "slop",
      xmlns: "http://www.topografix.com/GPX/1/1" },
    children: kids,
  };
  return `<?xml version="1.0" encoding="UTF-8"?>\n${emitXmlNode(root, 0)}\n`;
}
function xmlTreeToGeoJson(blocks: DocBlock[], losses: Losses): string | null {
  const el = blocks.find((b) => b.kind === "element");
  if (!el || el.kind !== "element") return null;
  const root = blockToNode(el, "geojson", losses);
  if (!root) return null;
  const features: Obj[] = [];
  const textOf = (n: XmlNode, tag: string): string | undefined => {
    const kid = n.children.find((c): c is XmlNode =>
      typeof c !== "string" && c.tag.split(":").pop() === tag);
    return kid?.children.filter((c) => typeof c === "string").join("");
  };
  const parseCoords = (s: string): number[][] =>
    s.trim().split(/\s+/).filter(Boolean)
      .map((triple) => triple.split(",").map(Number));
  const walk = (n: XmlNode) => {
    const tag = n.tag.split(":").pop()!;
    if (tag === "Placemark") {
      const name = textOf(n, "name");
      let geometry: DocData = null;
      const find = (t: string): XmlNode | undefined => {
        const stack = [n];
        while (stack.length) {
          const cur = stack.pop()!;
          if (cur.tag.split(":").pop() === t) return cur;
          for (const c of cur.children) if (typeof c !== "string") stack.push(c);
        }
        return undefined;
      };
      const point = find("Point"), line = find("LineString"), poly = find("Polygon");
      if (point) {
        const c = parseCoords(textOf(point, "coordinates") ?? "")[0] ?? [];
        geometry = { type: "Point", coordinates: c };
      } else if (line) {
        geometry = { type: "LineString",
          coordinates: parseCoords(textOf(line, "coordinates") ?? "") };
      } else if (poly) {
        geometry = { type: "Polygon",
          coordinates: [parseCoords(textOf(poly, "coordinates") ?? "")] };
      } else {
        losses.t1("geojson/geometry", "Placemark without Point/LineString/Polygon geometry");
      }
      features.push({ type: "Feature", geometry,
        properties: name ? { name } : {} });
      return;
    }
    if (tag === "wpt" || tag === "rtept") {
      features.push({ type: "Feature",
        geometry: { type: "Point",
          coordinates: [Number(n.attrs["lon"]), Number(n.attrs["lat"])] },
        properties: textOf(n, "name") ? { name: textOf(n, "name")! } : {} });
      return;
    }
    if (tag === "trk" || tag === "rte") {
      const pts: number[][] = [];
      const collect = (x: XmlNode) => {
        if (["trkpt", "rtept"].includes(x.tag.split(":").pop()!))
          pts.push([Number(x.attrs["lon"]), Number(x.attrs["lat"])]);
        for (const c of x.children) if (typeof c !== "string") collect(c);
      };
      collect(n);
      features.push({ type: "Feature",
        geometry: { type: "LineString", coordinates: pts },
        properties: textOf(n, "name") ? { name: textOf(n, "name")! } : {} });
      return;
    }
    for (const c of n.children) if (typeof c !== "string") walk(c);
  };
  walk(root);
  if (!features.length) {
    losses.t2("geojson/shape", "no Placemark/wpt/trk features found to convert");
    return "";
  }
  return JSON.stringify({ type: "FeatureCollection", features }, null, 2) + "\n";
}

// ================================================================ music
// Model {title?, key?, timeSignature?, notes:[{pitch:"C#4"|"rest",duration}]}
// duration in quarter notes (1 = quarter, 0.5 = eighth).
type Note = { pitch: string; duration: number };
const PITCH_RE = /^([A-G])([#b]?)(-?\d+)$/;
function asMusic(value: DocData, lang: string, losses: Losses):
  { title?: string; key?: string; timeSignature?: string; notes: Note[] } | null {
  const o = asObj(value);
  if (!o || !Array.isArray(o["notes"])) {
    shapeT2(losses, lang, "{title?,key?,timeSignature?,notes:[{pitch,duration}]}", value);
    return null;
  }
  return {
    title: typeof o["title"] === "string" ? o["title"] : undefined,
    key: typeof o["key"] === "string" ? o["key"] : undefined,
    timeSignature: typeof o["timeSignature"] === "string" ? o["timeSignature"] : undefined,
    notes: (o["notes"] as DocData[]).filter(isObj).map((n) => ({
      pitch: String(n["pitch"]), duration: Number(n["duration"] ?? 1),
    })),
  };
}
const musicModel = (m: { title?: string; key?: string; timeSignature?: string; notes: Note[] }): DocData => ({
  ...(m.title ? { title: m.title } : {}),
  ...(m.key ? { key: m.key } : {}),
  ...(m.timeSignature ? { timeSignature: m.timeSignature } : {}),
  notes: m.notes as unknown as DocData,
});

function parseAbc(src: string, losses: Losses): DocData {
  let title: string | undefined, key: string | undefined, timeSignature: string | undefined;
  let unit = 0.5; // L: default 1/8 = half a quarter
  const bodyLines: string[] = [];
  let inBody = false;
  for (const raw of src.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("%")) continue;
    const header = /^([A-Za-z]):\s*(.*)$/.exec(line);
    if (header && !inBody) {
      const [, field, val] = header as unknown as [string, string, string];
      if (field === "T") title = val;
      else if (field === "K") { key = val; inBody = true; }
      else if (field === "M") timeSignature = val === "C" ? "4/4" : val;
      else if (field === "L") {
        const frac = /^(\d+)\/(\d+)$/.exec(val);
        if (frac) unit = (Number(frac[1]) / Number(frac[2])) * 4;
      } else if (!["X", "R", "Q", "C", "O", "S", "Z", "N", "H"].includes(field))
        losses.t1("abc/header", `header ${field}: dropped`);
      continue;
    }
    inBody = true;
    bodyLines.push(line);
  }
  const body = bodyLines.join(" ").replace(/"[^"]*"/g, " ");
  const notes: Note[] = [];
  let i = 0;
  while (i < body.length) {
    const c = body[i]!;
    if (/[\s|:\[\](){}]/.test(c)) {
      if (c === "(" && /\d/.test(body[i + 1] ?? ""))
        losses.t2("abc/tuplet", "tuplets are native-only in this subset");
      i++; continue;
    }
    if (c === "[") { losses.t2("abc/chord", "chords are native-only; single melodic line only"); i++; continue; }
    let accidental = "";
    if (body.startsWith("^^", i)) { accidental = "##"; i += 2; }
    else if (body.startsWith("__", i)) { accidental = "bb"; i += 2; }
    else if (c === "^") { accidental = "#"; i++; }
    else if (c === "_") { accidental = "b"; i++; }
    else if (c === "=") { i++; }
    const letter = body[i];
    if (!letter || !/[A-Ga-gzx]/.test(letter)) {
      if (letter && !/\s/.test(letter))
        losses.t2("abc/parse", `unparsed token "${body.slice(i, i + 12)}"`);
      i++; continue;
    }
    i++;
    let octave = letter === letter.toLowerCase() ? 5 : 4;
    while (body[i] === "'") { octave++; i++; }
    while (body[i] === ",") { octave--; i++; }
    // duration: n, /n, n/m, /  (multiples of unit length)
    let mult = 1;
    const dm = /^(\d+)?(?:\/(\d*))?/.exec(body.slice(i));
    if (dm && (dm[1] || dm[0].includes("/"))) {
      const num = dm[1] ? Number(dm[1]) : 1;
      const den = dm[0].includes("/") ? (dm[2] ? Number(dm[2]) : 2) : 1;
      mult = num / den;
      i += dm[0].length;
    }
    if (body[i] === "-" ) { losses.t1("abc/tie", "tie dropped; notes kept separate"); i++; }
    if (accidental.length > 1)
      losses.t1("abc/double-accidental", `double accidental ${accidental} kept in pitch name`);
    notes.push({
      pitch: letter === "z" || letter === "x"
        ? "rest" : `${letter.toUpperCase()}${accidental}${octave}`,
      duration: unit * mult,
    });
  }
  return musicModel({ title, key, timeSignature, notes });
}
const abcDuration = (quarters: number): string => {
  // unit L:1/8 = 0.5 quarters
  const mult = quarters / 0.5;
  if (Number.isInteger(mult)) return mult === 1 ? "" : String(mult);
  const den = [2, 4, 8].find((d) => Number.isInteger(mult * d));
  return den ? `${mult * den}/${den}` : `/${Math.round(1 / mult)}`;
};
function emitAbc(value: DocData, losses: Losses): string {
  const m = asMusic(value, "abc", losses);
  if (!m) return "";
  const lines = ["X:1"];
  if (m.title) lines.push(`T:${m.title}`);
  if (m.timeSignature) lines.push(`M:${m.timeSignature}`);
  lines.push("L:1/8");
  lines.push(`K:${m.key ?? "C"}`);
  const toks = m.notes.map((n) => {
    if (n.pitch === "rest") return `z${abcDuration(n.duration)}`;
    const pm = PITCH_RE.exec(n.pitch);
    if (!pm) { losses.t2("abc/pitch", `pitch "${n.pitch}" has no ABC form`); return "z"; }
    const [, letter, acc, octS] = pm as unknown as [string, string, string, string];
    const oct = Number(octS);
    const base = oct >= 5 ? letter.toLowerCase() : letter;
    const marks = oct > 5 ? "'".repeat(oct - 5) : oct < 4 ? ",".repeat(4 - oct) : "";
    const accStr = acc === "#" ? "^" : acc === "b" ? "_" : "";
    return `${accStr}${base}${marks}${abcDuration(n.duration)}`;
  });
  lines.push(toks.join(" ") + " |]");
  return lines.join("\n") + "\n";
}

const LILY_STEPS: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
function parseLilypond(src: string, losses: Losses): DocData {
  let title: string | undefined;
  const titleM = /title\s*=\s*"([^"]*)"/.exec(src);
  if (titleM) title = titleM[1];
  let key: string | undefined, timeSignature: string | undefined;
  const keyM = /\\key\s+([a-g])(is|es)?\s+\\(major|minor)/.exec(src);
  if (keyM)
    key = `${keyM[1]!.toUpperCase()}${keyM[2] === "is" ? "#" : keyM[2] === "es" ? "b" : ""}${keyM[3] === "minor" ? "m" : ""}`;
  const timeM = /\\time\s+(\d+)\/(\d+)/.exec(src);
  if (timeM) timeSignature = `${timeM[1]}/${timeM[2]}`;
  const relative = /\\relative\s+([a-g])([',]*)/.exec(src);
  // strip \header { ... } (balanced) so its brace is not the music block
  let srcNoHeader = src;
  const headerAt = src.indexOf("\\header");
  if (headerAt >= 0) {
    const hOpen = src.indexOf("{", headerAt);
    let depth = 0, j = hOpen;
    while (j < src.length) {
      if (src[j] === "{") depth++;
      else if (src[j] === "}") { depth--; if (!depth) break; }
      j++;
    }
    srcNoHeader = src.slice(0, headerAt) + src.slice(j + 1);
  }
  const relAt = srcNoHeader.indexOf("\\relative");
  const open = srcNoHeader.indexOf("{", relAt >= 0 ? relAt : 0);
  if (open < 0) {
    losses.t2("lilypond/parse", "no { ... } music block");
    return musicModel({ title, notes: [] });
  }
  const closeBrace = srcNoHeader.lastIndexOf("}");
  const body = srcNoHeader.slice(open + 1, closeBrace > open ? closeBrace : srcNoHeader.length)
    .replace(/\\time\s+\d+\/\d+/g, " ")
    .replace(/\\key\s+[a-g](?:is|es)?\s+\\(?:major|minor)/g, " ")
    .replace(/\\tempo\s+\d+\s*=\s*\d+/g, " ")
    .replace(/\\clef\s+"?[A-Za-z]+"?/g, " ")
    .replace(/\\partial\s+\d+/g, " ")
    .replace(/"[^"]*"/g, " ");
  const notes: Note[] = [];
  // LilyPond absolute: c' = middle C (C4), c = C3. Relative: nearest octave.
  let prevMidi: number | null = null;
  if (relative) {
    const oct = 3 + (relative[2]!.match(/'/g)?.length ?? 0)
      - (relative[2]!.match(/,/g)?.length ?? 0);
    prevMidi = (oct + 1) * 12 + LILY_STEPS[relative[1]!]!;
  }
  let lastDuration = 1;
  const tokenRe = /([a-grs])(is|es|isis|eses)?([',]*)(\d+)?(\.*)|<[^>]*>|\\[a-zA-Z]+|[|~()[\]]/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(body)) !== null) {
    const tok = m[0];
    if (tok.startsWith("<")) {
      losses.t2("lilypond/chord", "chords are native-only; single melodic line only");
      continue;
    }
    if (tok.startsWith("\\") || /^[|~()[\]]$/.test(tok)) {
      if (tok === "~") losses.t1("lilypond/tie", "tie dropped; notes kept separate");
      continue;
    }
    const [, letter, acc, marks, durS, dots] = m as unknown as
      [string, string, string | undefined, string, string | undefined, string];
    if (durS) {
      lastDuration = 4 / Number(durS);
      let add = lastDuration / 2;
      for (let d = 0; d < dots.length; d++) { lastDuration += add; add /= 2; }
    }
    if (letter === "r" || letter === "s") {
      notes.push({ pitch: "rest", duration: lastDuration });
      continue;
    }
    const accStr = acc === "is" ? "#" : acc === "es" ? "b"
      : acc === "isis" ? "##" : acc === "eses" ? "bb" : "";
    const accVal = accStr === "#" ? 1 : accStr === "b" ? -1
      : accStr === "##" ? 2 : accStr === "bb" ? -2 : 0;
    let octave: number;
    if (relative && prevMidi !== null && !marks) {
      // choose octave within a fourth of previous note
      const base = LILY_STEPS[letter]! + accVal;
      let best = 4, bestDist = Infinity;
      for (let oct = 1; oct <= 8; oct++) {
        const midi = (oct + 1) * 12 + base;
        const dist = Math.abs(midi - prevMidi);
        if (dist < bestDist) { bestDist = dist; best = oct; }
      }
      octave = best;
    } else {
      octave = 3 + (marks.match(/'/g)?.length ?? 0)
        - (marks.match(/,/g)?.length ?? 0);
    }
    prevMidi = (octave + 1) * 12 + LILY_STEPS[letter]! + accVal;
    notes.push({
      pitch: `${letter.toUpperCase()}${accStr}${octave}`,
      duration: lastDuration,
    });
  }
  return musicModel({ title, key, timeSignature, notes });
}
function emitLilypond(value: DocData, losses: Losses): string {
  const m = asMusic(value, "lilypond", losses);
  if (!m) return "";
  const dur = (quarters: number): string => {
    const base = 4 / quarters;
    if (Number.isInteger(base) && [1, 2, 4, 8, 16, 32].includes(base))
      return String(base);
    // dotted: quarters = 4/n * 1.5
    const dotted = 6 / quarters;
    if (Number.isInteger(dotted) && [2, 4, 8, 16].includes(dotted))
      return `${dotted}.`;
    losses.t2("lilypond/duration", `duration ${quarters} quarters has no simple LilyPond form`);
    return "4";
  };
  const toks = m.notes.map((n) => {
    if (n.pitch === "rest") return `r${dur(n.duration)}`;
    const pm = PITCH_RE.exec(n.pitch);
    if (!pm) { losses.t2("lilypond/pitch", `pitch "${n.pitch}" has no LilyPond form`); return `r${dur(n.duration)}`; }
    const [, letter, acc, octS] = pm as unknown as [string, string, string, string];
    const oct = Number(octS);
    const marks = oct > 3 ? "'".repeat(oct - 3) : oct < 3 ? ",".repeat(3 - oct) : "";
    const accStr = acc === "#" ? "is" : acc === "b" ? "es" : "";
    return `${letter.toLowerCase()}${accStr}${marks}${dur(n.duration)}`;
  });
  const lines: string[] = [];
  if (m.title) lines.push(`\\header { title = ${JSON.stringify(m.title)} }`);
  lines.push("{");
  if (m.timeSignature) lines.push(`  \\time ${m.timeSignature}`);
  if (m.key) {
    const km = /^([A-G])([#b]?)(m)?$/.exec(m.key);
    if (km)
      lines.push(`  \\key ${km[1]!.toLowerCase()}${km[2] === "#" ? "is" : km[2] === "b" ? "es" : ""} \\${km[3] ? "minor" : "major"}`);
  }
  lines.push(`  ${toks.join(" ")}`);
  lines.push("}");
  return lines.join("\n") + "\n";
}

function parseMusicXml(src: string, losses: Losses): DocData {
  const root = parseXml(src, "musicxml", losses);
  if (root.tag !== "score-partwise")
    losses.t2("musicxml/root",
      `root <${root.tag}> is not score-partwise (score-timewise/opus native-only)`);
  let title: string | undefined;
  const findAll = (n: XmlNode, tag: string, out: XmlNode[] = []): XmlNode[] => {
    if (n.tag === tag) out.push(n);
    for (const c of n.children) if (typeof c !== "string") findAll(c, tag, out);
    return out;
  };
  const textOf = (n: XmlNode | undefined): string =>
    n?.children.filter((c) => typeof c === "string").join("") ?? "";
  title = textOf(findAll(root, "work-title")[0]) ||
    textOf(findAll(root, "movement-title")[0]) || undefined;
  const parts = root.children.filter((c): c is XmlNode =>
    typeof c !== "string" && c.tag === "part");
  if (parts.length > 1)
    losses.t1("musicxml/parts", `${parts.length} parts; only the first lifts (single melodic line)`);
  const notes: Note[] = [];
  let divisions = 1;
  let key: string | undefined, timeSignature: string | undefined;
  const part = parts[0];
  if (part) {
    for (const measure of part.children) {
      if (typeof measure === "string" || measure.tag !== "measure") continue;
      for (const el of measure.children) {
        if (typeof el === "string") continue;
        if (el.tag === "attributes") {
          const div = textOf(el.children.find((c): c is XmlNode =>
            typeof c !== "string" && c.tag === "divisions"));
          if (div) divisions = Number(div);
          const fifths = textOf(findAll(el, "fifths")[0]);
          if (fifths) {
            const circle = ["C", "G", "D", "A", "E", "B", "F#", "C#"];
            const flats = ["C", "F", "Bb", "Eb", "Ab", "Db", "Gb", "Cb"];
            const f = Number(fifths);
            key = f >= 0 ? circle[f] : flats[-f];
          }
          const beats = textOf(findAll(el, "beats")[0]);
          const beatType = textOf(findAll(el, "beat-type")[0]);
          if (beats && beatType) timeSignature = `${beats}/${beatType}`;
          continue;
        }
        if (el.tag === "backup" || el.tag === "forward") {
          losses.t2("musicxml/voices", "multiple voices (backup/forward) are native-only");
          continue;
        }
        if (el.tag !== "note") continue;
        const has = (tag: string) => el.children.some((c) =>
          typeof c !== "string" && c.tag === tag);
        if (has("chord")) {
          losses.t1("musicxml/chord", "chord tone dropped; single melodic line only");
          continue;
        }
        if (has("grace")) {
          losses.t1("musicxml/grace", "grace note dropped");
          continue;
        }
        const dur = Number(textOf(el.children.find((c): c is XmlNode =>
          typeof c !== "string" && c.tag === "duration")) || divisions);
        const duration = dur / divisions;
        if (has("rest")) {
          notes.push({ pitch: "rest", duration });
          continue;
        }
        const pitchEl = el.children.find((c): c is XmlNode =>
          typeof c !== "string" && c.tag === "pitch");
        if (!pitchEl) continue;
        const step = textOf(pitchEl.children.find((c): c is XmlNode =>
          typeof c !== "string" && c.tag === "step"));
        const alter = Number(textOf(pitchEl.children.find((c): c is XmlNode =>
          typeof c !== "string" && c.tag === "alter")) || 0);
        const octave = textOf(pitchEl.children.find((c): c is XmlNode =>
          typeof c !== "string" && c.tag === "octave"));
        const acc = alter === 1 ? "#" : alter === -1 ? "b"
          : alter === 2 ? "##" : alter === -2 ? "bb" : "";
        notes.push({ pitch: `${step}${acc}${octave}`, duration });
      }
    }
  }
  return musicModel({ title, key, timeSignature, notes });
}
function emitMusicXml(value: DocData, losses: Losses): string {
  const m = asMusic(value, "musicxml", losses);
  if (!m) return "";
  // divisions: smallest of 1,2,4,8,12,16 making every duration integral
  const divisions = [1, 2, 3, 4, 6, 8, 12, 16, 24].find((d) =>
    m.notes.every((n) => Number.isInteger(n.duration * d))) ?? 16;
  const typeOf = (q: number): string =>
    q >= 4 ? "whole" : q >= 2 ? "half" : q >= 1 ? "quarter"
      : q >= 0.5 ? "eighth" : q >= 0.25 ? "16th" : "32nd";
  const noteNodes: XmlNode[] = m.notes.map((n) => {
    const kids: XmlNode[] = [];
    if (n.pitch === "rest") {
      kids.push({ tag: "rest", attrs: {}, children: [] });
    } else {
      const pm = PITCH_RE.exec(n.pitch);
      if (!pm) losses.t2("musicxml/pitch", `pitch "${n.pitch}" has no MusicXML form`);
      const [, step, acc, oct] = pm ?? ["", "C", "", "4"];
      const alter = acc === "#" ? 1 : acc === "b" ? -1 : 0;
      kids.push({ tag: "pitch", attrs: {}, children: [
        { tag: "step", attrs: {}, children: [step!] },
        ...(alter ? [{ tag: "alter", attrs: {}, children: [String(alter)] }] : []),
        { tag: "octave", attrs: {}, children: [oct!] },
      ] });
    }
    kids.push({ tag: "duration", attrs: {},
      children: [String(Math.round(n.duration * divisions))] });
    kids.push({ tag: "type", attrs: {}, children: [typeOf(n.duration)] });
    return { tag: "note", attrs: {}, children: kids };
  });
  const attrsKids: XmlNode[] = [
    { tag: "divisions", attrs: {}, children: [String(divisions)] },
  ];
  if (m.timeSignature) {
    const [beats, beatType] = m.timeSignature.split("/");
    attrsKids.push({ tag: "time", attrs: {}, children: [
      { tag: "beats", attrs: {}, children: [beats ?? "4"] },
      { tag: "beat-type", attrs: {}, children: [beatType ?? "4"] },
    ] });
  }
  attrsKids.push({ tag: "clef", attrs: {}, children: [
    { tag: "sign", attrs: {}, children: ["G"] },
    { tag: "line", attrs: {}, children: ["2"] },
  ] });
  const root: XmlNode = {
    tag: "score-partwise", attrs: { version: "4.0" },
    children: [
      ...(m.title ? [{ tag: "work", attrs: {}, children: [
        { tag: "work-title", attrs: {}, children: [m.title] }] }] : []),
      { tag: "part-list", attrs: {}, children: [
        { tag: "score-part", attrs: { id: "P1" }, children: [
          { tag: "part-name", attrs: {}, children: ["Music"] }] }] },
      { tag: "part", attrs: { id: "P1" }, children: [
        { tag: "measure", attrs: { number: "1" }, children: [
          { tag: "attributes", attrs: {}, children: attrsKids },
          ...noteNodes,
        ] }] },
    ],
  };
  return `<?xml version="1.0" encoding="UTF-8"?>\n${emitXmlNode(root, 0)}\n`;
}

// ================================================================ registry
defineValue("lang/bibtex", "BibTeX", ["bib"], parseBibtex, emitBibtex);
defineValue("lang/csv", "CSV", ["csv"],
  (s, l) => parseDelimited(s, ",", "csv", l),
  (v, l) => emitDelimited(v, ",", "csv", l));
defineValue("lang/tsv", "TSV", ["tsv"],
  (s, l) => parseDelimited(s, "\t", "tsv", l),
  (v, l) => emitDelimited(v, "\t", "tsv", l));
defineValue("lang/ini", "INI", ["ini", "cfg"], parseIni, emitIni);
defineValue("lang/dotenv", "dotenv", ["env"], parseDotenv, emitDotenv);
defineValue("lang/properties", "Java Properties", ["properties"],
  parseProperties, emitProperties);
defineValue("lang/plist", "Property List", ["plist"],
  (s, l) => {
    if (s.startsWith("bplist"))
      l.t2("plist/binary", "binary plist (bplist00) is native-only; XML plist is the text subset");
    const root = parseXml(s, "plist", l);
    if (root.tag !== "plist")
      l.t2("plist/root", `root <${root.tag}> is not <plist>`);
    const kid = root.children.find((c): c is XmlNode => typeof c !== "string");
    return kid ? plistValue(kid, l) : null;
  },
  (v, l) => `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
    emitXmlNode({ tag: "plist", attrs: { version: "1.0" },
      children: [plistNode(v, l, "$")] }, 0) + "\n");
defineXmlTree("lang/svg", "SVG", ["svg"], "svg",
  `<?xml version="1.0" encoding="UTF-8"?>\n`);
defineValue("lang/mermaid", "Mermaid", ["mmd", "mermaid"], parseMermaid, emitMermaid);
defineValue("lang/plantuml", "PlantUML", ["puml", "plantuml"], parsePlantUml, emitPlantUml);
defineValue("lang/graphviz-dot", "Graphviz DOT", ["gv", "dot"], parseDot, emitDot);
defineValue("lang/d2", "D2", ["d2"], parseD2, emitD2);
for (const flavor of REGEX_FLAVORS)
  defineValue(`lang/${flavor.id}`, flavor.name, [],
    (s, l) => parseRegex(s, flavor, l),
    (v, l) => emitRegex(v, flavor, l));
defineValue("lang/ebnf", "EBNF", ["ebnf"], parseEbnf,
  (v, l) => emitGrammar(v, "ebnf", l));
defineValue("lang/peg", "PEG", ["peg"], parsePeg,
  (v, l) => emitGrammar(v, "peg", l));
defineValue("lang/antlr", "ANTLR", ["g4"], parseAntlr,
  (v, l) => emitGrammar(v, "antlr", l));
defineValue("lang/tree-sitter", "tree-sitter", [], parseTreeSitter,
  (v, l) => emitGrammar(v, "tree-sitter", l));
defineSchema("lang/json-schema", "JSON Schema", [],
  (s, l) => { const d: Decl[] = [];
    liftJsonSchemaDoc(parseJsonOrYaml(s, "json-schema", l), "json-schema", l, d);
    return d; },
  emitJsonSchema);
defineSchema("lang/openapi", "OpenAPI", [], liftOpenApi, emitOpenApi);
defineSchema("lang/asyncapi", "AsyncAPI", [], liftAsyncApi, emitAsyncApi);
defineSchema("lang/avro", "Apache Avro", ["avsc"], liftAvro, emitAvro);
defineSchema("lang/capnproto", "Cap'n Proto", ["capnp"], liftCapnp, emitCapnp);
defineSchema("lang/flatbuffers", "FlatBuffers", ["fbs"], liftFlatBuffers, emitFlatBuffers);
defineSchema("lang/parquet-schema", "Parquet Schema", [], liftParquet, emitParquet);
defineValue("lang/icalendar", "iCalendar", ["ics"], liftICalendar, emitICalendar);
defineValue("lang/vcard", "vCard", ["vcf"], liftVCard, emitVCard);
defineData({
  id: "lang/geojson", name: "GeoJSON", extensions: ["geojson"],
  lift: (s, l) => dataToBlocks(liftGeoJson(s, l)),
  emit(blocks, l) {
    if (blocks.some((b) => b.kind === "element"))
      return xmlTreeToGeoJson(blocks, l) ?? "";
    const value = blocksToData(blocks, "geojson", l);
    const o = asObj(value);
    if (!o || typeof o["type"] !== "string") {
      shapeT2(l, "geojson", "a GeoJSON object with a \"type\" member", value);
      return "";
    }
    return JSON.stringify(value, null, 2) + "\n";
  },
});
const geoVia = (
  blocks: DocBlock[], l: Losses, rootTag: string,
  convert: (v: DocData, l: Losses) => string,
): string | null => {
  if (blocks.some((b) => b.kind === "data"))
    return convert(blocksToData(blocks, rootTag, l), l);
  const el = blocks.find((b) => b.kind === "element");
  if (el && el.kind === "element" && el.tag.split(":").pop() !== rootTag) {
    const json = xmlTreeToGeoJson(blocks, l);
    if (json) return convert(JSON.parse(json) as DocData, l);
  }
  return null;
};
defineXmlTree("lang/kml", "KML", ["kml"], "kml",
  `<?xml version="1.0" encoding="UTF-8"?>\n`,
  (blocks, l) => geoVia(blocks, l, "kml", geoJsonToKml));
defineXmlTree("lang/gpx", "GPX", ["gpx"], "gpx",
  `<?xml version="1.0" encoding="UTF-8"?>\n`,
  (blocks, l) => geoVia(blocks, l, "gpx", geoJsonToGpx));
defineValue("lang/abc-notation", "ABC Notation", ["abc"], parseAbc, emitAbc);
defineValue("lang/lilypond", "LilyPond", ["ly"], parseLilypond, emitLilypond);
defineValue("lang/musicxml", "MusicXML", ["musicxml", "mxl"],
  parseMusicXml, emitMusicXml);

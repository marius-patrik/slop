// Dependency-free TS/TSX tokenizer sufficient for router/Zod extraction.
// Not a general parser: it tokenizes faithfully (strings, templates,
// comments, regex literals) so bracket matching and top-level splitting
// are exact, which is all the extractor needs. The frontend track owns
// the real AST; this scanner must never hang and never guess structure.

export interface Tok {
  t: "id" | "str" | "num" | "punct" | "tpl" | "regex";
  v: string;
  line: number;
  start: number;
  end: number;
}

const PUNCT3 = ["...", "===", "!==", ">>>", "**=", "<<=", ">>=", "&&=", "||=", "??="];
const PUNCT2 = [
  "=>", "?.", "??", "&&", "||", "==", "!=", "<=", ">=", "++", "--",
  "+=", "-=", "*=", "/=", "%=", "**", "<<", ">>", "&=", "|=", "^=",
];

function regexAllowed(prev: Tok | undefined): boolean {
  if (!prev) return true;
  if (prev.t === "id") return ["return", "typeof", "case", "in", "of", "new", "delete", "void", "instanceof", "yield", "await", "else", "do"].includes(prev.v);
  if (prev.t === "num" || prev.t === "str" || prev.t === "tpl" || prev.t === "regex") return false;
  return ![")", "]", "}"].includes(prev.v);
}

export function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  const adv = (to: number) => {
    for (; i < to; i++) if (src[i] === "\n") line++;
  };
  while (i < n) {
    const c = src[i]!;
    if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f" || c === "\v") {
      adv(i + 1);
      continue;
    }
    const start = i;
    const startLine = line;
    // comments
    if (c === "/" && src[i + 1] === "/") {
      let j = src.indexOf("\n", i);
      if (j < 0) j = n;
      adv(j);
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      let j = src.indexOf("*/", i + 2);
      j = j < 0 ? n : j + 2;
      adv(j);
      continue;
    }
    // strings
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== c) {
        if (src[j] === "\\") j++;
        j++;
      }
      j = Math.min(j + 1, n);
      const raw = src.slice(i + 1, j - 1);
      adv(j);
      toks.push({ t: "str", v: unescapeStr(raw), line: startLine, start, end: j });
      continue;
    }
    // template literal (whole; ${} nesting tracked, content kept raw)
    if (c === "`") {
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        if (src[j] === "\\") { j += 2; continue; }
        if (depth === 0 && src[j] === "`") { j++; break; }
        if (src[j] === "$" && src[j + 1] === "{") { depth++; j += 2; continue; }
        if (depth > 0 && src[j] === "{") depth++;
        if (depth > 0 && src[j] === "}") depth--;
        j++;
      }
      const raw = src.slice(i + 1, Math.max(i + 1, j - 1));
      adv(j);
      toks.push({ t: "tpl", v: raw, line: startLine, start, end: j });
      continue;
    }
    // regex literal
    if (c === "/" && regexAllowed(toks[toks.length - 1])) {
      let j = i + 1;
      let inClass = false;
      let ok = false;
      while (j < n && src[j] !== "\n") {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "[") inClass = true;
        if (src[j] === "]") inClass = false;
        if (src[j] === "/" && !inClass) { ok = true; j++; break; }
        j++;
      }
      if (ok) {
        while (j < n && /[a-z]/i.test(src[j]!)) j++;
        const raw = src.slice(i, j);
        adv(j);
        toks.push({ t: "regex", v: raw, line: startLine, start, end: j });
        continue;
      }
      // fall through to punct
    }
    // numbers
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let j = i;
      while (j < n && /[0-9a-fA-FxXoObBeE._]/.test(src[j]!)) {
        if ((src[j] === "e" || src[j] === "E") && (src[j + 1] === "+" || src[j + 1] === "-")) j++;
        j++;
      }
      if (src[j] === "n") j++;
      const raw = src.slice(i, j);
      adv(j);
      toks.push({ t: "num", v: raw, line: startLine, start, end: j });
      continue;
    }
    // identifiers (incl. $ and unicode-ish)
    if (/[A-Za-z_$]/.test(c) || c.charCodeAt(0) > 127) {
      let j = i + 1;
      while (j < n && (/[A-Za-z0-9_$]/.test(src[j]!) || src[j]!.charCodeAt(0) > 127)) j++;
      const raw = src.slice(i, j);
      adv(j);
      toks.push({ t: "id", v: raw, line: startLine, start, end: j });
      continue;
    }
    // punctuation
    const three = src.slice(i, i + 3);
    const two = src.slice(i, i + 2);
    const p = PUNCT3.includes(three) ? three : PUNCT2.includes(two) ? two : c;
    adv(i + p.length);
    toks.push({ t: "punct", v: p, line: startLine, start, end: i });
  }
  return toks;
}

function unescapeStr(raw: string): string {
  return raw.replace(/\\(.)/g, (_, ch: string) =>
    ch === "n" ? "\n" : ch === "t" ? "\t" : ch === "r" ? "\r" : ch,
  );
}

/** Matching bracket index for every bracket token, both directions. */
export function bracketMap(toks: Tok[]): Map<number, number> {
  const open: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const close: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const map = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < toks.length; i++) {
    const v = toks[i]!.v;
    if (toks[i]!.t !== "punct") continue;
    if (open[v]) stack.push(i);
    else if (close[v]) {
      // pop to matching opener; tolerate imbalance by discarding
      for (let s = stack.length - 1; s >= 0; s--) {
        if (toks[stack[s]!]!.v === close[v]) {
          map.set(stack[s]!, i);
          map.set(i, stack[s]!);
          stack.length = s;
          break;
        }
      }
    }
  }
  return map;
}

/** Split token range [a,b) at top-level commas. Returns subranges. */
export function splitTop(toks: Tok[], a: number, b: number): [number, number][] {
  const parts: [number, number][] = [];
  let depth = 0;
  let angle = 0;
  let start = a;
  for (let i = a; i < b; i++) {
    const t = toks[i]!;
    if (t.t === "punct") {
      if (t.v === "(" || t.v === "[" || t.v === "{") depth++;
      else if (t.v === ")" || t.v === "]" || t.v === "}") depth--;
      // generic arguments: Map<string, X> — '<' adjacent to an identifier
      else if (t.v === "<" && i > a && toks[i - 1]!.end === t.start && toks[i - 1]!.t === "id") angle++;
      else if (t.v === ">" && angle > 0) angle--;
      else if (t.v === ">>" && angle >= 2) angle -= 2;
      else if (t.v === "," && depth === 0 && angle === 0) {
        if (start < i) parts.push([start, i]);
        start = i + 1;
      }
    }
  }
  if (start < b) parts.push([start, b]);
  return parts;
}

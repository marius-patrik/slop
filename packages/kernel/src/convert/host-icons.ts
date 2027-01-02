// Icon path-data extraction for host bindings (lucide-react,
// @hugeicons/core-free-icons, lucide-animated). Reads the source app's
// installed packages READ-ONLY at conversion time and returns real SVG
// node data per icon symbol: [["path", {d: "..."}], ["circle", {...}]].
// The emitted Rust carries this data in Icon node attrs / host modules,
// so Rune/TUI surfaces render the actual icon geometry, not a name.
//
// Package location is resolved the way the app itself resolves it, not
// assumed to be <app>/node_modules/<pkg>: an isolated-linker monorepo
// keeps deps under workspace members (packages/client/node_modules ->
// root .bun store), a conversion snapshot may carry no node_modules at
// all, and appPath may be a workspace member whose deps are hoisted to
// an ancestor. Resolution order: $SLOP_NODE_MODULES entries, appPath
// and its ancestors (Node semantics), workspace descendants, the
// .bun/.pnpm stores inside any of those node_modules, and finally the
// bun install cache (where bun itself keeps the exact packages the
// lockfile names), preferring the lockfile version, then the highest
// version satisfying the declared range.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

export type IconNode = [string, Record<string, string>][];
export type IconData = { name: string; viewBox: string; node: IconNode };

const cache = new Map<string, Map<string, IconData>>();

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/** Balanced-bracket slice starting at text[start] (an opening bracket). */
function balanced(text: string, start: number): string | null {
  const open = text[start]!;
  const close = open === "[" ? "]" : "}";
  let depth = 0, inStr: string | null = null;
  for (let j = start; j < text.length; j++) {
    const c = text[j]!;
    if (inStr) {
      if (c === "\\") j++;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") inStr = c;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return text.slice(start, j + 1);
  }
  return null;
}

/** Evaluate a plain data literal (strings/numbers/flat objects/arrays). */
function evalLiteral(literal: string): unknown {
  const json = literal
    .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
    .replace(/'([^'\\]*)'/g, '"$1"')
    .replace(/,(\s*[\]}])/g, "$1");
  return JSON.parse(json);
}

function parseNodeArray(text: string): IconNode | null {
  // Extract the first [ ["tag", {attrs}], ... ] array literal. Attribute
  // values are strings in both lucide and hugeicons data files.
  const i = text.indexOf("[");
  if (i < 0) return null;
  const literal = balanced(text, i);
  if (!literal) return null;
  try {
    const parsed = evalLiteral(literal) as [string, Record<string, unknown>][];
    if (!Array.isArray(parsed)) return null;
    return parsed.map(([tag, attrs]) => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(attrs ?? {}))
        if (k !== "key") out[k] = String(v);
      return [tag, out] as [string, Record<string, string>];
    });
  } catch {
    return null;
  }
}

// --- package resolution -------------------------------------------------

function ancestors(appPath: string): string[] {
  const out: string[] = [];
  for (let d = appPath; ; d = dirname(d)) {
    out.push(d);
    if (dirname(d) === d) return out;
  }
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".next", "out",
  "target", ".turbo", ".cache", "coverage"]);

/** Workspace-member directories under appPath (bounded BFS). */
function descendants(appPath: string, maxDepth = 3): string[] {
  const out: string[] = [];
  let frontier = [appPath];
  for (let depth = 0; depth < maxDepth; depth++) {
    const next: string[] = [];
    for (const dir of frontier) {
      let entries: string[];
      try { entries = readdirSync(dir); } catch { continue; }
      for (const name of entries) {
        if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
        const p = join(dir, name);
        if (isDir(p)) { out.push(p); next.push(p); }
      }
    }
    frontier = next;
  }
  return out;
}

function isPackageDir(dir: string, source: string): boolean {
  if (!isDir(dir)) return false;
  const pkg = join(dir, "package.json");
  if (!existsSync(pkg)) return true;
  try {
    return JSON.parse(readFileSync(pkg, "utf8")).name === source;
  } catch { return false; }
}

function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[.-]/), pb = b.split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "0", y = pb[i] ?? "0";
    const d = /^\d+$/.test(x) && /^\d+$/.test(y)
      ? Number(x) - Number(y) : x.localeCompare(y);
    if (d) return d;
  }
  return 0;
}

function satisfies(version: string, range: string): boolean {
  const m = range.trim().match(/^([\^~>=<]*)\s*v?(\d+\.\d+\.\d+.*)$/);
  if (!m) return true; // *, workspace:, file:, unparseable: don't filter
  const [, op, base] = m as unknown as [string, string, string];
  const [vMaj, vMin] = version.split(".").map(Number);
  const [bMaj, bMin] = base.split(".").map(Number);
  if (op === "^")
    return vMaj === bMaj && cmpVersion(version, base) >= 0;
  if (op === "~")
    return vMaj === bMaj && vMin === bMin
      && cmpVersion(version, base) >= 0;
  if (op === ">=") return cmpVersion(version, base) >= 0;
  if (op === ">" || op === "<" || op === "<=") return true;
  return version === base;
}

/** Exact version the app's lockfile resolved, else its declared range. */
function wantedVersion(appPath: string, source: string, members: string[]):
    { exact?: string; range?: string } {
  const esc = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const dir of ancestors(appPath)) {
    const lock = join(dir, "bun.lock");
    if (!existsSync(lock)) continue;
    try {
      const m = readFileSync(lock, "utf8")
        .match(new RegExp(`"${esc}@(\\d+\\.\\d+\\.\\d+[^"]*)"`));
      if (m) return { exact: m[1] };
    } catch { /* unreadable lockfile: fall through to ranges */ }
    break;
  }
  for (const dir of [appPath, ...members]) {
    const pkg = join(dir, "package.json");
    if (!existsSync(pkg)) continue;
    try {
      const json = JSON.parse(readFileSync(pkg, "utf8"));
      const range = json.dependencies?.[source]
        ?? json.devDependencies?.[source]
        ?? json.peerDependencies?.[source];
      if (typeof range === "string") return { range };
    } catch { /* not JSON: keep looking */ }
  }
  return {};
}

/** Best of several versioned candidates (store/cache entries). */
function pickVersioned(
  candidates: { dir: string; version: string }[],
  wanted: { exact?: string; range?: string },
): string | null {
  if (!candidates.length) return null;
  const sorted = [...candidates]
    .sort((a, b) => cmpVersion(b.version, a.version));
  if (wanted.exact) {
    const hit = sorted.find((c) => c.version === wanted.exact);
    if (hit) return hit.dir;
  }
  if (wanted.range) {
    const hit = sorted.find((c) => satisfies(c.version, wanted.range!));
    if (hit) return hit.dir;
  }
  // No candidate matches the declared version: real geometry from the
  // nearest installed version beats a name-only icon.
  return sorted[0]!.dir;
}

function resolvePackageDir(appPath: string, source: string): string | null {
  const members = descendants(appPath);
  const roots = [...ancestors(appPath), ...members];
  const envRoots = (process.env.SLOP_NODE_MODULES ?? "")
    .split(delimiter).filter(Boolean);
  for (const root of envRoots) {
    const dir = join(root, source);
    if (isPackageDir(dir, source)) return dir;
  }
  for (const root of roots) {
    const dir = join(root, "node_modules", source);
    if (isPackageDir(dir, source)) return dir;
  }
  const wanted = wantedVersion(appPath, source, members);
  // Package-manager stores inside any node_modules we walked past
  // (isolated linker: the top-level link may be absent or broken).
  const flat = source.replace("/", "+");
  const storeCandidates: { dir: string; version: string }[] = [];
  for (const root of roots) {
    for (const store of [".bun", ".pnpm"]) {
      const storeDir = join(root, "node_modules", store);
      if (!isDir(storeDir)) continue;
      for (const entry of readdirSync(storeDir)) {
        if (!entry.startsWith(`${flat}@`)) continue;
        const version = entry.slice(flat.length + 1).split("+")[0]!;
        const dir = join(storeDir, entry, "node_modules", source);
        if (isPackageDir(dir, source))
          storeCandidates.push({ dir, version });
      }
    }
  }
  const fromStore = pickVersioned(storeCandidates, wanted);
  if (fromStore) return fromStore;
  // Bun install cache: a source snapshot without node_modules still
  // converts against the exact packages bun installed for it.
  const cacheRoot = process.env.BUN_INSTALL
    ? join(process.env.BUN_INSTALL, "install", "cache")
    : join(homedir(), ".bun", "install", "cache");
  const [scope, name] = source.startsWith("@")
    ? source.split("/") as [string, string] : [null, source];
  const cacheDir = scope ? join(cacheRoot, scope) : cacheRoot;
  if (isDir(cacheDir)) {
    const candidates: { dir: string; version: string }[] = [];
    for (const entry of readdirSync(cacheDir)) {
      const m = entry.match(new RegExp(
        `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}@` +
        `(\\d+\\.\\d+\\.\\d+[^@]*)@@@\\d+$`));
      if (!m) continue;
      const dir = join(cacheDir, entry);
      if (isPackageDir(dir, source))
        candidates.push({ dir, version: m[1]! });
    }
    const fromCache = pickVersioned(candidates, wanted);
    if (fromCache) return fromCache;
    const plain = join(cacheDir, name);
    if (isPackageDir(plain, source)) return plain;
  }
  return null;
}

// --- per-package extraction ----------------------------------------------

function lucideIcons(pkgDir: string): Map<string, IconData> {
  const out = new Map<string, IconData>();
  const esm = join(pkgDir, "dist", "esm");
  const dir = join(esm, "icons");
  if (!isDir(dir)) return out;
  const byFile = new Map<string, IconData>();
  const stubs = new Map<string, string>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".mjs") && !file.endsWith(".js")) continue;
    const text = readFileSync(join(dir, file), "utf8");
    // Alias files are bare re-exports: export { default } from './x.mjs'
    const stub = text.match(
      /export\s*\{\s*default\s*\}\s*from\s*['"]\.\/([^'"]+)['"]/);
    if (stub) { stubs.set(file, stub[1]!); continue; }
    const exported = text.match(/export\s*\{[^}]*?(\w+)\s+as\s+default/);
    const nameMatch = text.match(/name:\s*"([^"]+)"/);
    const nodeAt = text.indexOf("node:");
    const node = nodeAt >= 0 ? parseNodeArray(text.slice(nodeAt)) : null;
    if (!node) continue;
    const data: IconData = {
      name: nameMatch?.[1] ?? file.replace(/\.(mjs|js)$/, ""),
      viewBox: "0 0 24 24",
      node,
    };
    byFile.set(file, data);
    if (exported) out.set(exported[1]!, data);
  }
  for (const [file, target] of stubs) {
    let t = target;
    const seen = new Set([file]);
    while (stubs.has(t) && !seen.has(t)) { seen.add(t); t = stubs.get(t)!; }
    const data = byFile.get(t);
    if (data) byFile.set(file, data);
  }
  // Aliases (Trash2, XIcon, LucideX, ...) live in the main export map:
  // export { default as A, default as B } from './icons/x.mjs'
  const main = join(esm, "lucide-react.mjs");
  if (existsSync(main)) {
    const text = readFileSync(main, "utf8");
    for (const m of text.matchAll(
        /export\s*\{([^}]+)\}\s*from\s*'\.\/icons\/([^']+)'/g)) {
      const data = byFile.get(m[2]!);
      if (!data) continue;
      for (const part of m[1]!.split(",")) {
        const alias = part.match(/as\s+(\w+)/);
        if (alias) out.set(alias[1]!, data);
      }
    }
  }
  return out;
}

function hugeIcons(pkgDir: string): Map<string, IconData> {
  const out = new Map<string, IconData>();
  const dir = [join(pkgDir, "dist", "esm"), join(pkgDir, "dist", "cjs")]
    .find(isDir);
  if (!dir) return out;
  const byFile = new Map<string, IconData>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".js") || file.startsWith("index")
      || file.endsWith(".min.js")) continue;
    const symbol = file.replace(/\.js$/, "");
    const node = parseNodeArray(readFileSync(join(dir, file), "utf8"));
    if (!node) continue;
    const data: IconData = { name: symbol, viewBox: "0 0 24 24", node };
    byFile.set(file, data);
    out.set(symbol, data);
  }
  // Aliases (NotionIcon = Notion01Icon, ArrowDownAz, *FreeIcons, ...)
  // exist only in the barrel/index export map, not as files.
  for (const indexName of ["index.barrel.js", "index.js"]) {
    const index = join(dir, indexName);
    if (!existsSync(index)) continue;
    const text = readFileSync(index, "utf8");
    let aliased = false;
    for (const m of text.matchAll(
        /export\s*\{([^}]+)\}\s*from\s*['"]\.\/([^'"]+)['"]/g)) {
      const data = byFile.get(m[2]!);
      if (!data) continue;
      for (const part of m[1]!.split(",")) {
        const alias = part.match(/as\s+(\w+)/);
        if (alias) { out.set(alias[1]!, data); aliased = true; }
      }
    }
    if (!aliased) {
      for (const m of text.matchAll(/export\s*\{([^}]+)\}/g))
        for (const part of m[1]!.split(",")) {
          const alias = part.match(/^\s*(\w+)\s+as\s+(\w+)\s*$/);
          const data = alias ? out.get(alias[1]!) : undefined;
          if (alias && data) out.set(alias[2]!, data);
        }
    }
    break;
  }
  return out;
}

const SVG_TAGS = "path|circle|rect|line|polyline|polygon|ellipse";
const SKIP_ATTRS = new Set(["animate", "variants", "transition",
  "initial", "custom", "key"]);

/** Top-level `key: value` / shorthand entries of an object literal. */
function attrEntries(objectLiteral: string): [string, string][] {
  const body = objectLiteral.slice(1, -1);
  const parts: string[] = [];
  let depth = 0, inStr: string | null = null, start = 0;
  for (let j = 0; j < body.length; j++) {
    const c = body[j]!;
    if (inStr) {
      if (c === "\\") j++;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") inStr = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      parts.push(body.slice(start, j));
      start = j + 1;
    }
  }
  parts.push(body.slice(start));
  const out: [string, string][] = [];
  for (const part of parts) {
    const m = part.match(/^\s*(\w+)\s*(?::\s*([\s\S]*?))?\s*$/);
    if (m) out.push([m[1]!, m[2] ?? m[1]!]);
  }
  return out;
}

function literalAttr(value: string): string | null {
  const m = value.match(/^(?:"([^"]*)"|'([^']*)'|(-?[\d.]+))$/);
  return m ? (m[1] ?? m[2] ?? m[3]!) : null;
}

function lucideAnimatedIcons(pkgDir: string): Map<string, IconData> {
  const out = new Map<string, IconData>();
  const bundle = [join(pkgDir, "dist", "index.js"),
    join(pkgDir, "dist", "index.cjs"), join(pkgDir, "index.js")]
    .find((p) => existsSync(p));
  if (!bundle) return out;
  const text = readFileSync(bundle, "utf8");
  // Data arrays the bundler hoisted/deduped across sections keep one
  // binding bundle-wide (a later icon maps over an earlier section's
  // PATHS); section-local definitions override by name below.
  const bundleArrays = new Map<string, unknown[]>();
  for (const m of text.matchAll(/(?:var|let|const)\s+(\w+)\s*=\s*\[/g)) {
    if (bundleArrays.has(m[1]!)) continue;
    const literal = balanced(text, m.index + m[0].length - 1);
    if (!literal) continue;
    try {
      const value = evalLiteral(literal);
      if (Array.isArray(value) && value.length
        && value.every((v) => typeof v === "string"
          || (v !== null && typeof v === "object")))
        bundleArrays.set(m[1]!, value);
    } catch { /* not a data literal */ }
  }
  // One section per icon: // src/icons/X.tsx ... var XIcon = ...
  // Geometry is motion.path/circle/... jsx calls with literal attrs,
  // or a data array (strings / flat objects) mapped over one such call;
  // the first *_VARIANTS object is the hover animation spec.
  for (const section of text.split(/\/\/ src\/icons\//).slice(1)) {
    const nameMatch = section.match(/^(\w+)\.tsx/);
    if (!nameMatch) continue;
    const symbol = `${nameMatch[1]}Icon`;
    const node: IconNode = [];
    const consumed: [number, number][] = [];
    // Data arrays declared in the section: var PATHS = ["M...", ...]
    const arrays = new Map(bundleArrays);
    for (const m of section.matchAll(/(?:var|let|const)\s+(\w+)\s*=\s*\[/g)) {
      const literal = balanced(section, m.index + m[0].length - 1);
      if (!literal) continue;
      try {
        const value = evalLiteral(literal);
        if (Array.isArray(value) && value.length
          && value.every((v) => typeof v === "string"
            || (v !== null && typeof v === "object")))
          arrays.set(m[1]!, value);
      } catch { /* not a data literal */ }
    }
    // Mapped geometry: ARRAY.map((item, i) => jsx(motion.TAG, {attrs}))
    // and the inline form: [ ... ].map((d, i) => ...). Expand one node
    // per element, resolving item / item.key attr references.
    const tagRe = new RegExp(
      `(?:motion\\w*\\.(${SVG_TAGS})|jsx\\w*\\(\\s*"(${SVG_TAGS})")\\s*,\\s*\\{`,
      "g");
    for (const m of section.matchAll(/\.map\(\s*\(\s*(\w+)/g)) {
      const before = section.slice(0, m.index).trimEnd();
      let elements: unknown[] | undefined;
      if (before.endsWith("]")) {
        // Inline array literal: scan back to its opening bracket.
        let depth = 0, start = -1;
        for (let j = before.length - 1; j >= 0; j--) {
          if (before[j] === "]") depth++;
          else if (before[j] === "[" && --depth === 0) { start = j; break; }
        }
        if (start >= 0) {
          try {
            const value = evalLiteral(before.slice(start));
            if (Array.isArray(value)) elements = value;
          } catch { /* not a data literal */ }
        }
      } else {
        const name = before.match(/(\w+)$/)?.[1];
        if (name) elements = arrays.get(name);
      }
      if (!elements?.length) continue;
      tagRe.lastIndex = m.index;
      const tag = tagRe.exec(section);
      if (!tag || tag.index > m.index + 400) continue;
      const attrsLiteral = balanced(section, tag.index + tag[0].length - 1);
      if (!attrsLiteral) continue;
      const entries = attrEntries(attrsLiteral)
        .filter(([k]) => !SKIP_ATTRS.has(k));
      const item = m[1]!;
      let expanded = 0;
      for (const element of elements) {
        const attrs: Record<string, string> = {};
        for (const [key, value] of entries) {
          const lit = literalAttr(value);
          if (lit !== null) { attrs[key] = lit; continue; }
          if (value === item && typeof element === "string")
            attrs[key] = element;
          else if (value.startsWith(`${item}.`)
            && element !== null && typeof element === "object") {
            const v = (element as Record<string, unknown>)
              [value.slice(item.length + 1)];
            if (typeof v === "string" || typeof v === "number")
              attrs[key] = String(v);
          }
        }
        if (Object.keys(attrs).length) {
          node.push([tag[1] ?? tag[2]!, attrs]);
          expanded++;
        }
      }
      if (expanded)
        consumed.push([tag.index, tag.index + tag[0].length
          + attrsLiteral.length]);
    }
    // Direct geometry calls with literal attrs.
    tagRe.lastIndex = 0;
    for (const m of section.matchAll(tagRe)) {
      if (consumed.some(([a, b]) => m.index >= a && m.index < b)) continue;
      const attrsLiteral = balanced(section, m.index + m[0].length - 1);
      if (!attrsLiteral) continue;
      const attrs: Record<string, string> = {};
      for (const [key, value] of attrEntries(attrsLiteral)) {
        if (SKIP_ATTRS.has(key)) continue;
        const lit = literalAttr(value);
        if (lit !== null) attrs[key] = lit;
      }
      if (Object.keys(attrs).length)
        node.push([m[1] ?? m[2]!, attrs]);
    }
    if (!node.length) continue;
    const variants = section.match(/var \w*VARIANTS\w* = (\{[\s\S]*?\n\});/);
    if (variants)
      node.push(["animate", { variants: variants[1]!.replace(/\s+/g, " ") }]);
    out.set(symbol, { name: nameMatch[1]!, viewBox: "0 0 24 24", node });
  }
  return out;
}

/**
 * Icon-source preset table: package -> extractor for that package's
 * on-disk icon format. Dispatch is data, not a branch chain; adding an
 * icon package means adding a row (plus its format parser, which stays
 * code — each package ships a different file format, and parsing a
 * format is semantics, not a table). A source with no row extracts no
 * icons, exactly as before.
 */
const ICON_EXTRACTORS: Record<string,
    (pkgDir: string) => Map<string, IconData>> = {
  "lucide-react": lucideIcons,
  "@hugeicons/core-free-icons": hugeIcons,
  "lucide-animated": lucideAnimatedIcons,
};

/** All icons for a package found for the app (may be empty). */
export function extractIcons(appPath: string, source: string):
    Map<string, IconData> {
  const key = `${source}:${appPath}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const pkgDir = resolvePackageDir(appPath, source);
  const extract = ICON_EXTRACTORS[source];
  const out = pkgDir && extract
    ? extract(pkgDir)
    : new Map<string, IconData>();
  cache.set(key, out);
  return out;
}

/** Rust source for an icon table module: name -> (viewBox, node JSON). */
export function iconTableRs(icons: Map<string, IconData>,
    symbols?: readonly string[]): string {
  const wanted = symbols && symbols.length
    ? [...icons].filter(([s]) => symbols.includes(s))
    : [...icons];
  const rows = wanted.sort(([a], [b]) => a.localeCompare(b)).map(
    ([symbol, data]) =>
      `    (${JSON.stringify(symbol)}, ${JSON.stringify(data.viewBox)}, ` +
      `${JSON.stringify(JSON.stringify(data.node))}),`);
  return `// @generated icon path data extracted from the source app's\n` +
    `// node_modules at conversion time (lucide/hugeicons SVG node data).\n` +
    `#![allow(dead_code)]\n` +
    `pub static ICONS: &[(&str, &str, &str)] = &[\n${rows.join("\n")}\n];\n` +
    `pub fn icon(symbol: &str) -> Option<(&'static str, &'static str)> {\n` +
    `    ICONS.iter().find(|(s, _, _)| *s == symbol)` +
    `.map(|(_, vb, node)| (*vb, *node))\n}\n`;
}

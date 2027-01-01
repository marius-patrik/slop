// Icon path-data extraction for host bindings (lucide-react,
// @hugeicons/core-free-icons). Reads the source app's node_modules
// READ-ONLY at conversion time and returns real SVG node data per icon
// symbol: [["path", {d: "..."}], ["circle", {cx, cy, r}], ...].
// The emitted Rust carries this data in Icon node attrs / host modules,
// so Rune/TUI surfaces render the actual icon geometry, not a name.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export type IconNode = [string, Record<string, string>][];
export type IconData = { name: string; viewBox: string; node: IconNode };

const cache = new Map<string, Map<string, IconData>>();

function parseNodeArray(text: string): IconNode | null {
  // Extract the first [ ["tag", {attrs}], ... ] array literal. Attribute
  // values are strings in both lucide and hugeicons data files.
  const i = text.indexOf("[");
  if (i < 0) return null;
  let depth = 0, inStr: string | null = null, end = -1;
  for (let j = i; j < text.length; j++) {
    const c = text[j]!;
    if (inStr) {
      if (c === "\\") j++;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") inStr = c;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) { end = j; break; }
  }
  if (end < 0) return null;
  const literal = text.slice(i, end + 1);
  try {
    // Data files are plain literals; evaluate via JSON after quoting keys.
    const json = literal
      .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
      .replace(/'/g, '"')
      .replace(/,(\s*[\]}])/g, "$1");
    const parsed = JSON.parse(json) as [string, Record<string, unknown>][];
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

function lucideIcons(appPath: string): Map<string, IconData> {
  const key = `lucide:${appPath}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const out = new Map<string, IconData>();
  const esm = join(appPath, "node_modules", "lucide-react", "dist", "esm");
  const dir = join(esm, "icons");
  if (existsSync(dir)) {
    const byFile = new Map<string, IconData>();
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".mjs")) continue;
      const text = readFileSync(join(dir, file), "utf8");
      const exported = text.match(/export\s*\{[^}]*?(\w+)\s+as\s+default/);
      const nameMatch = text.match(/name:\s*"([^"]+)"/);
      const node = parseNodeArray(text.slice(text.indexOf("node:")));
      if (!node) continue;
      const data: IconData = {
        name: nameMatch?.[1] ?? file.replace(/\.mjs$/, ""),
        viewBox: "0 0 24 24",
        node,
      };
      byFile.set(file, data);
      if (exported) out.set(exported[1]!, data);
    }
    // Aliases (Trash2 -> trash.mjs, XIcon, LucideX, ...) live in the main
    // export map: export { default as A, default as B } from './icons/x.mjs'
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
  }
  cache.set(key, out);
  return out;
}

function hugeIcons(appPath: string): Map<string, IconData> {
  const key = `huge:${appPath}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const out = new Map<string, IconData>();
  const dir = join(appPath, "node_modules", "@hugeicons",
    "core-free-icons", "dist", "esm");
  if (existsSync(dir)) {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".js")) continue;
      const symbol = file.replace(/\.js$/, "");
      const text = readFileSync(join(dir, file), "utf8");
      const node = parseNodeArray(text);
      if (!node) continue;
      out.set(symbol, { name: symbol, viewBox: "0 0 24 24", node });
    }
  }
  cache.set(key, out);
  return out;
}

function lucideAnimatedIcons(appPath: string): Map<string, IconData> {
  const key = `lucide-animated:${appPath}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const out = new Map<string, IconData>();
  const bundle = join(appPath, "node_modules", "lucide-animated",
    "dist", "index.js");
  if (existsSync(bundle)) {
    const text = readFileSync(bundle, "utf8");
    // One section per icon: // src/icons/X.tsx ... var XIcon = ...
    // Geometry is motion.path/circle/... jsx calls with literal attrs;
    // the first *_VARIANTS object is the hover animation spec.
    for (const section of text.split(/\/\/ src\/icons\//).slice(1)) {
      const nameMatch = section.match(/^(\w+)\.tsx/);
      if (!nameMatch) continue;
      const symbol = `${nameMatch[1]}Icon`;
      const node: IconNode = [];
      const tagRe = /(?:motion\w*\.(path|circle|rect|line|polyline|polygon|ellipse)|jsx\w*\(\s*"(path|circle|rect|line|polyline|polygon|ellipse)")\s*,\s*\{([^}]*)\}/g;
      for (const m of section.matchAll(tagRe)) {
        const tag = m[1] ?? m[2]!;
        const attrs: Record<string, string> = {};
        for (const a of m[3]!.matchAll(
            /(\w+):\s*(?:"([^"]*)"|'([^']*)'|(-?[\d.]+))/g)) {
          if (["animate", "variants", "transition", "initial"]
            .includes(a[1]!)) continue;
          attrs[a[1]!] = a[2] ?? a[3] ?? a[4]!;
        }
        if (Object.keys(attrs).length) node.push([tag, attrs]);
      }
      if (!node.length) continue;
      const variants = section.match(
        /var \w*VARIANTS\w* = (\{[\s\S]*?\n\});/);
      if (variants) {
        node.push(["animate", {
          variants: variants[1]!.replace(/\s+/g, " "),
        }]);
      }
      out.set(symbol, { name: nameMatch[1]!, viewBox: "0 0 24 24", node });
    }
  }
  cache.set(key, out);
  return out;
}

/** All icons for a package found in the app's node_modules (may be empty). */
export function extractIcons(appPath: string, source: string):
    Map<string, IconData> {
  if (source === "lucide-react") return lucideIcons(appPath);
  if (source === "@hugeicons/core-free-icons") return hugeIcons(appPath);
  if (source === "lucide-animated") return lucideAnimatedIcons(appPath);
  return new Map();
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

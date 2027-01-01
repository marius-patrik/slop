// Derive the app's root font-size (the px value of 1rem) from the app
// itself, never hardcoded. DockFlow sets it from appearance.fontSize
// (default in settings-defaults.generated.ts), applied to <html> at
// runtime; other apps may set html/:root font-size in CSS. Browser
// default 16px is only the named fallback when the app declares neither.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type RemBase = { px: number; source: string };

const SKIP = new Set(["node_modules", ".git", "dist", "build", "target"]);

function walk(dir: string, depth: number, out: string[]): void {
  if (depth < 0) return;
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return; }
  for (const e of entries) {
    if (SKIP.has(e)) continue;
    const p = join(dir, e);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, depth - 1, out);
    else if (e.endsWith(".css") || /settings-defaults.*\.ts$/.test(e))
      out.push(p);
  }
}

/** html { font-size: Npx } / :root { font-size: N% } in app CSS. */
function fromCss(css: string): number | null {
  const block = css.match(/(?:^|[}\s])(?:html|:root)\s*\{([^}]*)\}/m);
  if (!block) return null;
  const decl = block[1]!.match(/(?:^|[;{])\s*font-size\s*:\s*([\d.]+)(px|%|rem|em)/m);
  if (!decl) return null;
  const n = parseFloat(decl[1]!);
  if (!Number.isFinite(n) || n <= 0) return null;
  // %/rem/em on the root element resolve against the browser default.
  return decl[2] === "px" ? n : decl[2] === "%" ? (n / 100) * 16 : n * 16;
}

export function deriveRemBase(appPath: string): RemBase {
  const files: string[] = [];
  if (existsSync(appPath)) walk(appPath, 6, files);
  // 1. Explicit root font-size in CSS.
  for (const f of files.filter((f) => f.endsWith(".css"))) {
    let css: string;
    try { css = readFileSync(f, "utf8"); } catch { continue; }
    const px = fromCss(css);
    if (px !== null)
      return { px, source: `html/:root font-size in ${f.slice(appPath.length + 1)}` };
  }
  // 2. App setting that drives the root font-size at runtime
  //    (DockFlow: appearance.fontSize default in generated settings).
  for (const f of files.filter((f) => /settings-defaults.*\.ts$/.test(f))) {
    let src: string;
    try { src = readFileSync(f, "utf8"); } catch { continue; }
    const m = src.match(/'appearance\.fontSize':\s*([\d.]+)/);
    if (m) {
      const px = parseFloat(m[1]!);
      if (Number.isFinite(px) && px > 0)
        return { px, source: `appearance.fontSize default in ${f.slice(appPath.length + 1)}` };
    }
  }
  return { px: 16, source: "browser default (app declares no root font-size)" };
}

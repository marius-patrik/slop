// Same-screen React PIXEL reference (issue #111, motion-pixel track).
// Round 3 claimed no browser in the VM; chrome-headless-shell exists in
// the Playwright cache (~/.cache/ms-playwright). This bundles the REAL
// DockFlow PanelLoading with DockFlow's own esbuild + react, compiles
// DockFlow's real index.css with its own tailwindcss v4 postcss plugin
// (all read-only), and screenshots it at 800x500, root font 14px, dark,
// slow state forced via virtual time (10s effect timer), animations
// paused at t=0 so the frame matches the Rune t=0 snapshot.
// Outputs beside this file: react-panel-loading.png,
// react-geometry.json (element boxes + computed styles).
// Scratch (html/css/js) goes to ~/workspace/tmp-work/motion-pixel-scratch.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const DOCK = process.env.DOCKFLOW ?? `${process.env.HOME}/workspace/dockflow`;
const SCRATCH = process.env.SCRATCH ??
  `${process.env.HOME}/workspace/tmp-work/motion-pixel-scratch`;
const HERE = new URL(".", import.meta.url).pathname;
mkdirSync(SCRATCH, { recursive: true });
const require = createRequire(`${DOCK}/package.json`);
const esbuild = require("esbuild");

// 1. Real DockFlow CSS: index.css -> tailwind v4 via postcss.
const postcss = require("postcss");
const tailwind = require("@tailwindcss/postcss");
const { readFileSync } = await import("node:fs");
const cssIn = readFileSync(`${DOCK}/packages/client/src/index.css`, "utf8");
const cssOut = await postcss([tailwind()]).process(cssIn, {
  from: `${DOCK}/packages/client/src/index.css`,
  to: `${SCRATCH}/dockflow.css`,
});
writeFileSync(`${SCRATCH}/dockflow.css`, cssOut.css);
console.log(`css: ${cssOut.css.length} bytes`);

// 2. Real PanelLoading, client-rendered, i18n defaultValue stub
//    (same fallback as react-reference.mjs / converted proof).
const entry = `
import React from "react";
import { createRoot } from "react-dom/client";
import { PanelLoading } from "${DOCK}/packages/client/src/components/panel-loading.tsx";
createRoot(document.getElementById("root")).render(
  React.createElement(PanelLoading, {
    stage: "Converting pages 3 of 12", onCancel: () => {} }));
// Geometry probe: after slow state (10s timer) settles, record boxes.
setTimeout(() => {
  const els = [...document.querySelectorAll("#root *")];
  const boxes = els.map((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { tag: el.tagName.toLowerCase(),
      slot: el.getAttribute("data-slot"),
      text: el.children.length === 0 ? el.textContent.trim() : "",
      x: r.x, y: r.y, w: r.width, h: r.height,
      bg: cs.backgroundColor, color: cs.color,
      fontSize: cs.fontSize, fontWeight: cs.fontWeight,
      radius: cs.borderRadius, opacity: cs.opacity };
  });
  document.body.dataset.geometry = JSON.stringify(boxes);
}, 11000);
`;
const stubI18n = {
  name: "stub-i18n",
  setup(b) {
    b.onResolve({ filter: /^react-i18next$/ },
      () => ({ path: "i18n", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: `export const useTranslation = () => ({ t: (k, o) =>
        (o && o.defaultValue) || k, i18n: { language: "en" } });
        export const Trans = (p) => p.children ?? null;
        export const I18nextProvider = (p) => p.children;
        export const initReactI18next = { type: "3rdParty", init() {} };
        export default {};`,
      loader: "js",
    }));
  },
};
const bundle = await esbuild.build({
  stdin: { contents: entry, resolveDir: DOCK, loader: "tsx" },
  bundle: true, platform: "browser", format: "iife", write: false,
  jsx: "automatic",
  alias: {
    "@": `${DOCK}/packages/client/src`,
    "@dockflow/lib": `${DOCK}/packages/lib/src`,
  },
  plugins: [stubI18n],
  logLevel: "warning",
});
writeFileSync(`${SCRATCH}/app.js`, bundle.outputFiles[0].text);

// 3. Page: 800x500, 14px root (appearance.fontSize default), dark,
//    animations paused at t=0 (pulse opacity 1, matching Rune t=0).
writeFileSync(`${SCRATCH}/index.html`, `<!doctype html>
<html class="dark" style="font-size:14px">
<head><meta charset="utf-8">
<link rel="stylesheet" href="dockflow.css">
<style>
  html,body{margin:0;padding:0;background:#000;width:800px;height:500px;overflow:hidden}
  #root{width:800px;height:500px}
  *{animation-play-state:paused!important;transition:none!important}
</style></head>
<body><div id="root"></div><script src="app.js"></script></body></html>`);

// 4. Screenshot + geometry via chrome-headless-shell (Playwright cache).
function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = `${process.env.HOME}/.cache/ms-playwright`;
  if (existsSync(cache))
    for (const d of readdirSync(cache))
      if (d.startsWith("chromium_headless_shell")) {
        const p = join(cache, d, "chrome-headless-shell-linux64",
          "chrome-headless-shell");
        if (existsSync(p)) return p;
      }
  throw new Error("chrome-headless-shell not found (set CHROME=...)");
}
const chrome = findChrome();
console.log("chrome:", chrome);
const base = ["--no-sandbox", "--disable-gpu", "--hide-scrollbars",
  "--window-size=800,500", "--force-device-scale-factor=1",
  "--virtual-time-budget=14000"];
execFileSync(chrome, [...base,
  `--screenshot=${HERE}react-panel-loading.png`,
  `file://${SCRATCH}/index.html`], { stdio: "inherit" });
const dom = execFileSync(chrome, [...base, "--dump-dom",
  `file://${SCRATCH}/index.html`], { encoding: "utf8" });
const m = dom.match(/data-geometry="([^"]*)"/);
if (!m) throw new Error("geometry probe did not run");
const geometry = JSON.parse(m[1].replaceAll("&quot;", '"'));
writeFileSync(`${HERE}react-geometry.json`,
  JSON.stringify({ viewport: [800, 500], rootFontPx: 14,
    state: "slow forced via virtual time, animations paused t=0",
    boxes: geometry }, null, 2) + "\n");
console.log(`boxes: ${geometry.length}`);
for (const b of geometry)
  console.log(`  ${b.tag}${b.slot ? `[${b.slot}]` : ""} ` +
    `${b.x},${b.y} ${b.w}x${b.h} bg=${b.bg} "${b.text}"`);

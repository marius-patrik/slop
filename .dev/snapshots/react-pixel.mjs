// Same-screen React PIXEL reference (issue #111, motion-pixel track).
// Round 3 claimed no browser in the VM; chrome-headless-shell exists in
// the Playwright cache (~/.cache/ms-playwright). This bundles REAL
// DockFlow code with DockFlow's own esbuild + react, compiles
// DockFlow's real CSS with its own tailwindcss v4 postcss plugin
// (all read-only), and screenshots it headless.
//
// Modes (argv[2], default "panel"):
//   panel  PanelLoading at 800x500 @1x, root font 14px, dark, slow
//          state forced via virtual time (10s effect timer),
//          animations paused at t=0 so the frame matches the Rune
//          t=0 snapshot. -> react-panel-loading.png
//   shell  The REAL App (packages/client/src/App.tsx, empty props,
//          same checkout) at 800x500 @2x = 1600x1000, matching the
//          converted Rune shell snapshot (rune-shell.png /
//          shell.tree.json): defaults only (dark, en, sidebar right,
//          no workspace, signed out), effects settled via virtual
//          time. -> react-shell-dockflow.png
// Both modes write react-geometry.json (mode-tagged; last run wins,
// each mode regenerates its own) with element boxes + computed
// styles; shell mode also records visible text, host requests made,
// and page errors, for state-parity checks against shell.tree.json.
// Scratch (html/css/js): panel ~/workspace/tmp-work/motion-pixel-scratch,
// shell ~/workspace/tmp-work/shell4-react (SCRATCH env overrides).
//
// Shell-mode host stubs (only these; everything else is the real app):
//   fetch /api/auth/get-session -> 200 "null" (real signed-out reply;
//     better-auth also needs an http(s) origin, so scratch is served
//     over http://127.0.0.1 instead of file://).
//   fetch /api/* (tRPC etc) -> rejects: no DockFlow server. Queries
//     land in their real error state (retry: 1 in AppProviders).
//   Uninstalled declared deps, stubbed at bundle time (absent from
//     DockFlow's node_modules, so esbuild cannot resolve them):
//     @better-auth/passkey/client (passkey plugin factory only;
//     signed-out shell never calls it), seti-icons (file-icon theme,
//     dynamic import; getIcon -> null = no icon), and
//     @tauri-apps/plugin-updater (native-only dynamic import;
//     check -> null = no update). No electron/tauri host exists in
//     the page; native checks take their web path.
//   __DOCKFLOW_APP_VERSION__ define = client package.json version
//     (rsbuild derives a commit-count version at build time).
//   .wasm/.mp3/.mp4/.webm/.glb/.gltf/.hdr/.exr imports -> empty
//     (panel payloads; no panel is open in this state), .css imports
//     -> empty (real CSS is compiled separately, below), yaml/md/txt
//     -> text (same as rsbuild's yaml asset/source rule).
// Not stubbed: i18n (real en bundle via i18nReady, as index.tsx),
// settings defaults/localStorage (fresh profile = defaults),
// matchMedia/responsive shedding (real 800px behaviour — where the
// converted tree shows more, that is a converted-host difference to
// report, not something to fake here), WebSocket (file watch never
// connects with no workspace; verified in recorded requests).
// Client plugins (index.tsx plugin host) are not started, matching
// the converted snapshot, which renders App alone with empty props.
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdirSync, writeFileSync, readdirSync, existsSync, readFileSync,
} from "node:fs";
import { join, extname } from "node:path";

const MODE = process.argv[2] ?? "panel";
if (MODE !== "panel" && MODE !== "shell")
  throw new Error(`unknown mode "${MODE}" (panel|shell)`);
const DOCK = process.env.DOCKFLOW ?? `${process.env.HOME}/workspace/dockflow`;
const SCRATCH = process.env.SCRATCH ?? `${process.env.HOME}/workspace/tmp-work/` +
  (MODE === "shell" ? "shell4-react" : "motion-pixel-scratch");
const HERE = new URL(".", import.meta.url).pathname;
mkdirSync(SCRATCH, { recursive: true });
// Tailwind v4 automatic content detection scans from the process cwd;
// the real build runs at the DockFlow root. Anywhere else it scans
// the wrong tree (from $HOME: effectively forever).
process.chdir(DOCK);
const require = createRequire(`${DOCK}/package.json`);
const esbuild = require("esbuild");

// 1. Real DockFlow CSS -> tailwind v4 via postcss. Panel: index.css.
//    Shell: every stylesheet index.tsx imports, in import order.
const postcss = require("postcss");
const tailwind = require("@tailwindcss/postcss");
const cssFiles = MODE === "shell"
  ? ["index", "tabular-numbers", "colour-vision", "focus-ring",
     "forced-colors", "scrollbars", "text-flow", "ux-foundations"]
  : ["index"];
let cssAll = "";
for (const f of cssFiles) {
  const p = `${DOCK}/packages/client/src/${f}.css`;
  const out = await postcss([tailwind()]).process(
    readFileSync(p, "utf8"), { from: p, to: `${SCRATCH}/dockflow.css` });
  cssAll += out.css + "\n";
  console.log(`css ${f}: ${out.css.length} bytes`);
}
writeFileSync(`${SCRATCH}/dockflow.css`, cssAll);

// Geometry probe shared by both modes: record boxes after settle.
// Shell keeps visible text/slot/aria elements only (the full shell
// DOM is thousands of nodes); panel records everything.
const probe = (delayMs, shell) => `
setTimeout(() => {
  const els = [...document.querySelectorAll("#root *")];
  const boxes = [];
  for (const el of els) {
    const r = el.getBoundingClientRect();
    const slot = el.getAttribute("data-slot");
    const aria = el.getAttribute("aria-label");
    const text = el.children.length === 0 ? el.textContent.trim() : "";
    ${shell ? `if (!(r.width > 0 && r.height > 0)) continue;
    if (!text && !slot && !aria) continue;` : ""}
    const cs = getComputedStyle(el);
    // Tree identity: ancestor slot/tag chain, so geometry diff
    // matches by identity, not by text alone. Layout computed
    // styles name the cluster cause (flex/grid/var/responsive).
    const path = [];
    for (let a = el; a && a.id !== "root"; a = a.parentElement)
      path.unshift(a.getAttribute("data-slot")
        ?? a.tagName.toLowerCase());
    boxes.push({ tag: el.tagName.toLowerCase(), slot, aria, text,
      path: path.join(">"),
      x: r.x, y: r.y, w: r.width, h: r.height,
      bg: cs.backgroundColor, color: cs.color,
      fontSize: cs.fontSize, fontWeight: cs.fontWeight,
      radius: cs.borderRadius, opacity: cs.opacity,
      display: cs.display, position: cs.position,
      flexDirection: cs.flexDirection, flexGrow: cs.flexGrow,
      flexShrink: cs.flexShrink, flexBasis: cs.flexBasis,
      gridTemplateColumns: cs.gridTemplateColumns,
      overflow: cs.overflow, visibility: cs.visibility,
      lineHeight: cs.lineHeight });
    ${shell ? "if (boxes.length >= 600) break;" : ""}
  }
  document.body.dataset.geometry = JSON.stringify(boxes);
  document.body.dataset.text = document.body.innerText;
  document.body.dataset.htmlclass = document.documentElement.className;
  document.body.dataset.rootfont =
    getComputedStyle(document.documentElement).fontSize;
  document.body.dataset.requests =
    JSON.stringify(window.__requests ?? []);
  document.body.dataset.errors =
    JSON.stringify((window.__errors ?? []).slice(0, 20));
}, ${delayMs});
`;

// 2. Bundle the real component/app.
let entry, plugins, extraBuild = {};
if (MODE === "panel") {
  // Real PanelLoading, i18n defaultValue stub (same fallback as
  // react-reference.mjs / converted proof).
  entry = `
import React from "react";
import { createRoot } from "react-dom/client";
import { PanelLoading } from "${DOCK}/packages/client/src/components/panel-loading.tsx";
createRoot(document.getElementById("root")).render(
  React.createElement(PanelLoading, {
    stage: "Converting pages 3 of 12", onCancel: () => {} }));
${probe(11000, false)}`;
  plugins = [{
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
  }];
} else {
  // Real App, empty props, real i18n (en) awaited before first
  // render exactly as index.tsx does; pixel-snap vars installed as
  // index.tsx does. No StrictMode (converted snapshot: App alone).
  entry = `
import React from "react";
import { createRoot } from "react-dom/client";
import App from "${DOCK}/packages/client/src/App.tsx";
import { i18nReady } from "${DOCK}/packages/client/src/i18n/index.ts";
import { installPixelSnapVars } from
  "${DOCK}/packages/client/src/lib/pixel-snap/install-pixel-snap-vars.ts";
installPixelSnapVars();
i18nReady.catch(() => {}).then(() => {
  createRoot(document.getElementById("root")).render(
    React.createElement(App));
});
${probe(12000, true)}`;
  const uninstalled = {
    "@better-auth/passkey/client":
      "export const passkeyClient = () => ({ id: 'passkey' });",
    "seti-icons": "export const getIcon = () => null; export default {};",
    "@tauri-apps/plugin-updater": "export const check = async () => null;",
  };
  plugins = [{
    name: "stub-uninstalled-deps",
    setup(b) {
      for (const mod of Object.keys(uninstalled)) {
        const esc = mod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        b.onResolve({ filter: new RegExp(`^${esc}$`) },
          () => ({ path: mod, namespace: "stub-uninstalled" }));
      }
      b.onLoad({ filter: /.*/, namespace: "stub-uninstalled" },
        (args) => ({ contents: uninstalled[args.path], loader: "js" }));
    },
  }];
  const clientPkg = JSON.parse(readFileSync(
    `${DOCK}/packages/client/package.json`, "utf8"));
  extraBuild = {
    minify: true,
    tsconfig: `${DOCK}/tsconfig.json`,
    define: {
      "process.env.NODE_ENV": '"production"',
      "__DOCKFLOW_APP_VERSION__": JSON.stringify(clientPkg.version),
      "global": "globalThis",
    },
    loader: {
      ".css": "empty", ".yaml": "text", ".yml": "text",
      ".svg": "dataurl", ".png": "dataurl", ".jpg": "dataurl",
      ".jpeg": "dataurl", ".webp": "dataurl", ".gif": "dataurl",
      ".ico": "dataurl", ".avif": "dataurl", ".cur": "dataurl",
      ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl",
      ".wasm": "empty", ".mp3": "empty", ".mp4": "empty",
      ".webm": "empty", ".glb": "empty", ".gltf": "empty",
      ".hdr": "empty", ".exr": "empty",
      ".md": "text", ".txt": "text",
    },
  };
}
const bundle = await esbuild.build({
  stdin: { contents: entry, resolveDir: DOCK, loader: "tsx" },
  bundle: true, platform: "browser", format: "iife", write: false,
  jsx: "automatic",
  alias: {
    "@": `${DOCK}/packages/client/src`,
    "@dockflow/client": `${DOCK}/packages/client/src`,
    "@dockflow/lib": `${DOCK}/packages/lib/src`,
    "@dockflow/server": `${DOCK}/packages/server/src`,
  },
  plugins,
  logLevel: MODE === "shell" ? "error" : "warning",
  ...extraBuild,
});
writeFileSync(`${SCRATCH}/app.js`, bundle.outputFiles[0].text);
console.log(`bundle: ${bundle.outputFiles[0].text.length} bytes`);

// 3. Page. Panel: 800x500, 14px root (appearance.fontSize default),
//    dark, animations paused at t=0 (pulse opacity 1, Rune t=0).
//    Shell: no class/font-size preset — the app applies its own
//    defaults (dark, 14px) via applySettings, as in a real browser;
//    host fetch stub + request/error recording installed first.
const shellHead = `
<script>
window.__requests = []; window.__errors = [];
addEventListener("error", (e) =>
  window.__errors.push(String(e.message || e.error)));
addEventListener("unhandledrejection", (e) => window.__errors.push(
  "unhandled: " + String(e.reason?.message || e.reason)));
const realFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  const url = String(input?.url || input);
  window.__requests.push(url);
  if (url.includes("/api/auth/get-session"))
    return Promise.resolve(new Response("null", { status: 200,
      headers: { "content-type": "application/json" } }));
  if (url.includes("/api/"))
    return Promise.reject(
      new TypeError("host stub: no DockFlow server"));
  return realFetch(input, init);
};
</script>`;
writeFileSync(`${SCRATCH}/index.html`, MODE === "shell"
  ? `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Dockflow</title>
<link rel="stylesheet" href="dockflow.css">
<style>
  html,body{margin:0;padding:0;width:800px;height:500px;overflow:hidden}
  #root{width:800px;height:500px}
</style>${shellHead}</head>
<body><div id="root"></div><script src="app.js"></script></body></html>`
  : `<!doctype html>
<html class="dark" style="font-size:14px">
<head><meta charset="utf-8">
<link rel="stylesheet" href="dockflow.css">
<style>
  html,body{margin:0;padding:0;background:#000;width:800px;height:500px;overflow:hidden}
  #root{width:800px;height:500px}
  *{animation-play-state:paused!important;transition:none!important}
</style></head>
<body><div id="root"></div><script src="app.js"></script></body></html>`);

// 4. Screenshot + geometry via chrome-headless-shell (Playwright
//    cache). Shell is served over http://127.0.0.1 (better-auth
//    rejects a file:// origin); panel keeps file://.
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
const runChrome = (args) => new Promise((resolve, reject) => {
  execFile(chrome, args, { maxBuffer: 64 * 1024 * 1024 },
    (err, stdout) => err ? reject(err) : resolve(stdout));
});
let pageUrl = `file://${SCRATCH}/index.html`;
let server;
if (MODE === "shell") {
  const types = { ".html": "text/html", ".css": "text/css",
    ".js": "text/javascript" };
  server = createServer((req, res) => {
    const name = req.url === "/" ? "index.html"
      : req.url.replace(/^\//, "").split("?")[0];
    const path = join(SCRATCH, name);
    if (!path.startsWith(SCRATCH) || !existsSync(path)) {
      res.writeHead(404).end(); return;
    }
    res.writeHead(200,
      { "content-type": types[extname(path)] ?? "application/octet-stream" });
    res.end(readFileSync(path));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  pageUrl = `http://127.0.0.1:${server.address().port}/index.html`;
}
const shot = MODE === "shell"
  ? "react-shell-dockflow.png" : "react-panel-loading.png";
const base = ["--no-sandbox", "--disable-gpu", "--hide-scrollbars",
  "--lang=en-US", "--window-size=800,500",
  `--force-device-scale-factor=${MODE === "shell" ? 2 : 1}`,
  `--virtual-time-budget=${MODE === "shell" ? 15000 : 14000}`];
try {
  await runChrome([...base, `--screenshot=${HERE}${shot}`, pageUrl]);
  const dom = await runChrome([...base, "--dump-dom", pageUrl]);
  const field = (name) => {
    const m = dom.match(new RegExp(`data-${name}="([^"]*)"`));
    if (!m) throw new Error(`probe field ${name} missing`);
    return m[1].replaceAll("&quot;", '"').replaceAll("&amp;", "&")
      .replaceAll("&lt;", "<").replaceAll("&gt;", ">");
  };
  const geometry = JSON.parse(field("geometry"));
  const record = MODE === "shell"
    ? { mode: "shell", viewport: [800, 500], scale: 2,
        state: "App empty props, defaults (dark/en/sidebar right/" +
          "no workspace/signed out), effects settled via virtual " +
          "time, host stubs: auth get-session null, /api/* rejects",
        htmlClass: field("htmlclass"), rootFont: field("rootfont"),
        requests: JSON.parse(field("requests")),
        errors: JSON.parse(field("errors")),
        text: field("text"), boxes: geometry }
    : { mode: "panel", viewport: [800, 500], rootFontPx: 14,
        state: "slow forced via virtual time, animations paused t=0",
        boxes: geometry };
  writeFileSync(`${HERE}react-geometry.json`,
    JSON.stringify(record, null, 2) + "\n");
  console.log(`screenshot: ${shot}`);
  console.log(`boxes: ${geometry.length}`);
  if (MODE === "shell") {
    console.log(`html class: ${record.htmlClass} root font: ${record.rootFont}`);
    console.log(`requests: ${JSON.stringify(record.requests)}`);
    console.log(`errors: ${JSON.stringify(record.errors)}`);
    console.log(`--- visible text ---\n${record.text}\n---`);
  }
  for (const b of geometry)
    if (b.text || MODE === "panel")
      console.log(`  ${b.tag}${b.slot ? `[${b.slot}]` : ""} ` +
        `${Math.round(b.x)},${Math.round(b.y)} ` +
        `${Math.round(b.w)}x${Math.round(b.h)} bg=${b.bg} "${b.text}"`);
} finally {
  server?.close();
}

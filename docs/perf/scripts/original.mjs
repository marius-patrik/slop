// Original DockFlow benchmarks (read-only): bundle real components with
// DockFlow's own esbuild + React, render loops, sizes, build times.
// Usage: bun original.mjs <scratchDir>   (also runs under node)
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DOCK = process.env.DOCKFLOW ?? `${process.env.HOME}/workspace/dockflow`;
const SCRATCH = process.argv[2];
mkdirSync(SCRATCH, { recursive: true });
const require = createRequire(`${DOCK}/package.json`);
const esbuild = require("esbuild");

const stubI18n = {
  name: "stub-i18n",
  setup(b) {
    b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: "i18n", namespace: "stub" }));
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
const alias = {
  "@": `${DOCK}/packages/client/src`,
  "@dockflow/lib": `${DOCK}/packages/lib/src`,
};
const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return { n: xs.length, median: s[Math.floor(s.length / 2)],
    p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))],
    min: s[0], max: s[s.length - 1] };
};

// --- Build: browser bundle (ReactDOM client) + node bundle (SSR) ---
const browserEntry = `
import React from "react";
import { createRoot } from "react-dom/client";
import { PanelLoading } from "${DOCK}/packages/client/src/components/panel-loading.tsx";
import { ErrorDetails } from "${DOCK}/packages/client/src/components/PanelStates-error-details.tsx";
const root = createRoot(document.getElementById("root"));
root.render(React.createElement("div", null,
  React.createElement(PanelLoading, { stage: "Converting pages 3 of 12", onCancel: () => {} }),
  React.createElement(ErrorDetails, { title: "Boom", message: "something failed" })));
window.__ready = true;`;
async function build(entry, platform, format, minify) {
  const t0 = performance.now();
  const r = await esbuild.build({
    stdin: { contents: entry, resolveDir: DOCK, loader: "tsx" },
    bundle: true, platform, format, write: false, jsx: "automatic",
    alias, plugins: [stubI18n], minify, logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  return { ms: performance.now() - t0, bytes: r.outputFiles[0].contents.length,
    text: r.outputFiles[0].text };
}
const buildTimes = [], buildTimesMin = [];
let browser, browserMin;
for (let i = 0; i < 5; i++) {
  browser = await build(browserEntry, "browser", "iife", false);
  buildTimes.push(browser.ms);
  browserMin = await build(browserEntry, "browser", "iife", true);
  buildTimesMin.push(browserMin.ms);
}
writeFileSync(join(SCRATCH, "original-app.js"), browserMin.text);
writeFileSync(join(SCRATCH, "original.html"),
  `<!doctype html><html class="dark" style="font-size:14px"><head><meta charset="utf-8"></head>
<body><div id="root"></div><script src="original-app.js"></script></body></html>`);

const nodeEntry = `
import React from "react";
import { renderToString } from "react-dom/server";
import { PanelLoading } from "${DOCK}/packages/client/src/components/panel-loading.tsx";
import { ErrorDetails } from "${DOCK}/packages/client/src/components/PanelStates-error-details.tsx";
import { backoffSeconds } from "${DOCK}/.dev/scripts/backoff-seconds.ts";
export { React, renderToString, PanelLoading, ErrorDetails, backoffSeconds };`;
const nodeBundle = await build(nodeEntry, "node", "cjs", true);
writeFileSync(join(SCRATCH, "original-node.cjs"), nodeBundle.text);

// --- Render loops (SSR renderToString, production React) ---
const mod = require(join(SCRATCH, "original-node.cjs"));
const { React, renderToString, PanelLoading, ErrorDetails, backoffSeconds } = mod;
function loop(label, iters, batches, fn) {
  for (let i = 0; i < 50; i++) fn(i); // warmup
  const per = [];
  let sink = 0;
  for (let b = 0; b < batches; b++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) sink += fn(i);
    per.push((performance.now() - t0) / iters * 1000); // us/iter
  }
  return { label, iters, batches, usPerIter: stats(per), sink };
}
const panel = React.createElement(PanelLoading,
  { stage: "Converting pages 3 of 12", onCancel: () => {} });
const err = React.createElement(ErrorDetails, { title: "Boom", message: "something failed" });
const renders = [
  loop("panelLoadingRenderToString", 500, 10, () => renderToString(panel).length),
  loop("errorDetailsRenderToString", 500, 10, () => renderToString(err).length),
  loop("backoffSeconds", 200000, 10, (i) => backoffSeconds(i % 20)),
  loop("jsonRoundTrip1k", 2000, 10, () => {
    const o = { items: Array.from({ length: 50 }, (_, i) => ({ id: i, name: "f" + i, size: i * 7 })) };
    return JSON.parse(JSON.stringify(o)).items.length;
  }),
];
const rssKb = process.resourceUsage().maxrss;
console.log(JSON.stringify({
  runtime: typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`,
  browserBundleBytes: browser.bytes, browserBundleMinBytes: browserMin.bytes,
  nodeBundleMinBytes: nodeBundle.bytes,
  buildBrowserMs: stats(buildTimes), buildBrowserMinMs: stats(buildTimesMin),
  renders, peakRssKb: rssKb,
}, null, 2));

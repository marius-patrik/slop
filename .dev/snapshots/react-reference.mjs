// Same-screen React reference for the fidelity diff (issue #111).
// Bundles REAL DockFlow components with DockFlow's own esbuild + react
// (read-only; DOCKFLOW env overrides the path), stubs react-i18next t()
// to defaultValue semantics (same fallback the converted proof uses),
// renderToString, and writes react-reference.json beside this file:
// element tree (tag/attrs/class/text) per screen. No browser exists in
// the VM, so this is element-tree evidence, not a screenshot; identical
// layout/colours remain unproven until a browser/Rune pixel diff exists.
import { createRequire } from "node:module";
import { rmSync, writeFileSync } from "node:fs";
const DOCK = process.env.DOCKFLOW ?? `${process.env.HOME}/workspace/dockflow`;
const require = createRequire(`${DOCK}/package.json`);
const esbuild = require("esbuild");
const entry = `
import React from "react";
import { renderToString } from "react-dom/server";
import { PanelLoading } from "${DOCK}/packages/client/src/components/panel-loading.tsx";
import { ErrorDetails } from "${DOCK}/packages/client/src/components/PanelStates-error-details.tsx";
const screens = {
  panelLoading: React.createElement(PanelLoading, {
    stage: "Converting pages 3 of 12", onCancel: () => {} }),
  errorDetails: React.createElement(ErrorDetails, {
    title: "Boom", message: "something failed" }),
};
for (const [name, el] of Object.entries(screens))
  console.log(JSON.stringify({ name, html: renderToString(el) }));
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
const result = await esbuild.build({
  stdin: { contents: entry, resolveDir: DOCK, loader: "tsx" },
  bundle: true, platform: "node", format: "cjs", write: false,
  jsx: "automatic",
  alias: {
    "@": `${DOCK}/packages/client/src`,
    "@dockflow/lib": `${DOCK}/packages/lib/src`,
  },
  plugins: [stubI18n],
  logLevel: "warning",
});
writeFileSync(new URL("./react-reference-bundle.cjs", import.meta.url),
  result.outputFiles[0].text);
const { execFileSync } = await import("node:child_process");
const out = execFileSync(process.execPath,
  [new URL("./react-reference-bundle.cjs", import.meta.url).pathname],
  { encoding: "utf8" });
const screens = out.trim().split("\n").map((l) => JSON.parse(l));
// Minimal HTML -> tree (tags/attrs/text), enough for structure diff.
function parse(html) {
  const root = { tag: "#root", attrs: {}, children: [] };
  const stack = [root];
  const re = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[5] !== undefined) {
      const text = m[5].trim();
      if (text) stack.at(-1).children.push({ text });
      continue;
    }
    const [, close, tag, attrStr, selfClose] = m;
    if (close) { stack.pop(); continue; }
    const attrs = {};
    for (const a of attrStr.matchAll(/([\w-]+)(?:="([^"]*)")?/g))
      attrs[a[1]] = a[2] ?? true;
    const node = { tag, attrs, children: [] };
    stack.at(-1).children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root.children[0];
}
rmSync(new URL("./react-reference-bundle.cjs", import.meta.url));
const reference = {
  generated: "react-reference.mjs (DockFlow esbuild+react renderToString, i18n defaultValue stub)",
  screens: Object.fromEntries(screens.map((s) =>
    [s.name, { html: s.html, tree: parse(s.html) }])),
};
writeFileSync(new URL("./react-reference.json", import.meta.url),
  JSON.stringify(reference, null, 2) + "\n");
console.log("screens:", Object.keys(reference.screens).join(", "));

// Framework/lib translation: declarative mapping presets applied on IR.
// A framework preset = import rewrite + call/member renames + tier per rule.
// Unknown constructs stay as-is and are reported T1, never silently dropped.
import type { Module } from "./ir";
import { Losses, Refusal, type LossReport } from "./loss";
import { renameCalls } from "./emit";
import { translate, type TranslateResult } from "./translate";
import { getPreset } from "./preset";

export type FrameworkPreset = {
  id: string;              // "fw/express"
  name: string;
  lang: string;            // host language preset name
  imports: Record<string, string>;
  calls: Record<string, string>;   // dotted callee -> dotted callee
  notes?: Record<string, string>;  // construct -> why T1
};

const fw = new Map<string, FrameworkPreset>();
export function defineFramework(f: FrameworkPreset): FrameworkPreset {
  fw.set(f.id, f); fw.set(f.name.toLowerCase(), f); return f;
}
export function getFramework(name: string): FrameworkPreset {
  const f = fw.get(name.toLowerCase()) ?? fw.get(`fw/${name.toLowerCase()}`);
  if (!f) throw new Error(`unknown framework/lib "${name}" — known: ${[...new Set(fw.values())].map((x) => x.name).join(", ")}`);
  return f;
}
export function listFrameworks(): FrameworkPreset[] {
  return [...new Set(fw.values())].sort((a, b) => a.id.localeCompare(b.id));
}

function applyMap(module: Module, from: FrameworkPreset, to: FrameworkPreset, losses: Losses): Module {
  let m = renameCalls<Module>(module, from.calls); // source calls -> neutral-ish (target names below)
  // renameCalls with from.calls maps directly to target names in our tables (pair tables
  // are generated per ordered pair at define time via `pair` helper below).
  for (const d of m.decls) {
    if (d.kind === "import" && from.imports[d.source]) {
      losses.t1(`fw/import`, `${d.source} -> ${from.imports[d.source]}`);
      d.source = from.imports[d.source]!;
    }
  }
  return m;
}

/**
 * Translate framework/lib code: lift in source language, apply mapping
 * preset for the ordered pair, emit in target language.
 * Pair presets are registered as `fw/<from>-><to>`; see frameworks-data.ts.
 */
export function translateFramework(
  source: string, fromFw: string, toFw: string, opts: { allowLossy?: boolean } = {},
): TranslateResult {
  const from = getFramework(fromFw);
  const to = getFramework(toFw);
  const pair = fw.get(`fw/${from.name.toLowerCase()}->${to.name.toLowerCase()}`);
  const losses = new Losses();
  if (!pair) losses.t1("fw/no-pair-preset",
    `no ${from.name}->${to.name} mapping preset yet; language translated, API calls kept verbatim — add a pair preset via definePair()`);
  const base = translate(source, from.lang, to.lang, { allowLossy: true, quietSemantics: true });
  losses.entries.push(...base.report.entries);
  let module = base.ir;
  if (pair) module = applyMap(module, pair, to, losses);
  // re-emit in target language
  const emitted = getPreset(to.lang).emit(module);
  losses.merge(emitted.losses);
  const refused = losses.tier === "T2" && !opts.allowLossy;
  const report: LossReport = losses.report(from.id, to.id, refused);
  if (refused) throw new Refusal(report);
  return { code: emitted.code, ir: module, irHash: base.irHash, report };
}


/** Register an ordered pair mapping. */
export function definePair(from: string, to: string, calls: Record<string, string>, imports: Record<string, string> = {}) {
  const f = getFramework(from), t = getFramework(to);
  return defineFramework({
    id: `fw/${f.name.toLowerCase()}->${t.name.toLowerCase()}`,
    name: `${f.name}->${t.name}`, lang: t.lang, calls, imports,
  });
}

// ---- built-in framework/lib presets + pair mappings (add yours below) ----

for (const [name, lang] of [
  ["express", "typescript"], ["fastify", "typescript"], ["koa", "typescript"],
  ["react", "typescript"], ["vue", "typescript"], ["svelte", "typescript"], ["angular", "typescript"],
  ["lodash", "typescript"], ["underscore", "typescript"], ["axios", "typescript"],
  ["fastapi", "python"], ["flask", "python"], ["django", "python"],
  ["requests", "python"], ["httpx", "python"], ["numpy", "python"], ["pandas", "python"],
  ["gin", "go"], ["echo", "go"], ["fiber", "go"],
  ["axum", "rust"], ["actix", "rust"], ["rocket", "rust"],
  ["spring", "java"], ["laravel", "php"],
] as const) defineFramework({ id: `fw/${name}`, name, lang, imports: {}, calls: {} });

// HTTP servers
definePair("express", "fastify", {}, { express: "fastify" });
definePair("fastify", "express", {}, { fastify: "express" });
definePair("express", "koa", { "res.json": "ctx.body", "res.send": "ctx.body" }, { express: "koa" });
definePair("express", "fastapi", { "app.get": "app.get", "app.post": "app.post", "res.json": "return" }, { express: "fastapi" });
definePair("flask", "fastapi", { "app.route": "app.get" }, { flask: "fastapi" });
definePair("fastapi", "flask", {}, { fastapi: "flask" });
definePair("express", "gin", { "app.get": "r.GET", "app.post": "r.POST", "app.listen": "r.Run" }, { express: "github.com/gin-gonic/gin" });
definePair("gin", "echo", { "r.GET": "e.GET", "r.POST": "e.POST" }, { "github.com/gin-gonic/gin": "github.com/labstack/echo/v4" });
definePair("express", "axum", { "app.get": "Router.route", "app.post": "Router.route" }, { express: "axum" });

// UI
definePair("react", "vue", { useState: "ref", useEffect: "watchEffect", useMemo: "computed", useRef: "ref" }, { react: "vue" });
definePair("vue", "react", { ref: "useState", computed: "useMemo", watchEffect: "useEffect" }, { vue: "react" });
definePair("react", "svelte", { useState: "state", useEffect: "effect" }, { react: "svelte" });

// Libs
definePair("lodash", "underscore", {}, { lodash: "underscore" });
definePair("underscore", "lodash", {}, { underscore: "lodash" });
definePair("requests", "httpx", { "requests.get": "httpx.get", "requests.post": "httpx.post" }, { requests: "httpx" });
definePair("httpx", "requests", { "httpx.get": "requests.get", "httpx.post": "requests.post" }, { httpx: "requests" });
definePair("axios", "requests", { "axios.get": "requests.get", "axios.post": "requests.post" }, { axios: "requests" });
definePair("requests", "axios", { "requests.get": "axios.get", "requests.post": "axios.post" }, { requests: "axios" });

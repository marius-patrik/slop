// Framework/lib translation: declarative mapping presets applied on IR.
// A framework preset = import rewrite + alias rename map + call renames.
// Alias renames apply everywhere the name can appear: import specifiers,
// the default-import alias, bare references, member chains (called or
// not), and named types. `calls` renames apply in callee position only
// (e.g. res.json -> return is only valid as a call). Anything the map
// does not cover stays verbatim and is reported T1, never silently kept.
import type {ViewExpr as Expr, ViewModule as Module} from "./ir";
import { Losses, Refusal, type LossReport } from "./loss";
import { flattenName } from "./emit";
import { translate, type TranslateResult } from "./translate";
import { getPreset } from "./preset";
import "./spec"; // Swift/Kotlin host presets (swiftui/compose members below)

/** Dotted-or-plain source name -> dotted-or-plain target name. Identity
 *  entries (useId -> useId) declare "same name in target": no rename, and
 *  no unmapped report. */
export type AliasMap = Record<string, string>;

export type FrameworkPreset = {
  id: string;              // "fw/express"
  name: string;
  lang: string;            // host language preset name
  imports: Record<string, string>;
  calls: Record<string, string>;   // dotted callee -> dotted callee, callee position only
  aliases?: AliasMap;              // name/member -> name/member, every position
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
function getPair(from: string, to: string): FrameworkPreset | undefined {
  return fw.get(`fw/${getFramework(from).name.toLowerCase()}->${getFramework(to).name.toLowerCase()}`);
}
/** The alias rename map for an ordered pair, or undefined if no pair preset. */
export function getAliasMap(from: string, to: string): AliasMap | undefined {
  const pair = getPair(from, to);
  return pair ? { ...(pair.aliases ?? {}) } : undefined;
}

export type AliasRename = { from: string; to: string; count: number };
export type AliasResult = {
  module: Module;
  renames: AliasRename[];   // aggregated per from->to, identity entries excluded
  unmapped: string[];       // imported names with no alias, kept verbatim
  shadowed: string[];       // imported names also bound locally, references kept
  collisions: string[];     // rename targets colliding with a top-level binding
};

const BINDING_KINDS = new Set(["fn", "struct", "class", "enum", "const", "alias", "let", "forRange", "forEach"]);

function collectBound(node: unknown, bound: Set<string>): void {
  if (Array.isArray(node)) { for (const n of node) collectBound(n, bound); return; }
  if (!node || typeof node !== "object") return;
  const o = node as Record<string, unknown>;
  if (typeof o.kind === "string" && BINDING_KINDS.has(o.kind) && typeof o.name === "string")
    bound.add(o.name);
  if (Array.isArray(o.params))
    for (const p of o.params as { name?: unknown }[])
      if (typeof p?.name === "string") bound.add(p.name);
  for (const [k, v] of Object.entries(o)) if (k !== "params") collectBound(v, bound);
}

function chain(target: string, suffix: string[]): Expr {
  const parts = [...target.split("."), ...suffix];
  let e: Expr = { kind: "name", name: parts[0]! };
  for (const p of parts.slice(1)) e = { kind: "member", object: e, name: p };
  return e;
}

/**
 * Apply an alias rename map to a module. Pure: input is not mutated.
 * `calls` renames additionally apply in callee position. `imports`, when
 * given, restricts import-specifier renaming to imports whose source is a
 * key of it (the pair's import rewrites); other imports are untouched.
 * A default-import alias bound to a rewritten source (import e from
 * "express") is renamed through the source's own alias entry
 * (express -> fastify), so user-chosen aliases follow the module.
 * Renaming is conservative about shadowing: a name bound anywhere locally
 * (let/const/fn/param/...) is not renamed as a bare/root reference, since
 * the IR carries no scope info; explicit dotted entries (res.json,
 * React.useState) still apply. Map-literal keys, declaration names,
 * strings, comments and native blocks are never renamed.
 */
export function applyAliasMap(
  module: Module, aliases: AliasMap,
  opts: { calls?: Record<string, string>; imports?: Record<string, string> } = {},
): AliasResult {
  const calls = opts.calls ?? {};
  const isRewrittenImport = (source: string) => !opts.imports || source in opts.imports;

  // Dynamic entries for user-chosen default aliases of rewritten imports.
  const effective: AliasMap = { ...aliases };
  const imported = new Set<string>();
  for (const d of module.decls) {
    if (d.kind !== "import" || !isRewrittenImport(d.source)) continue;
    for (const n of d.names ?? []) imported.add(n);
    if (d.alias) {
      imported.add(d.alias);
      const viaSource = aliases[d.source];
      if (!(d.alias in effective) && viaSource && !viaSource.includes("."))
        effective[d.alias] = viaSource;
    }
  }
  const bound = new Set<string>();
  collectBound(module, bound);
  const topBound = new Set(module.decls
    .filter((d) => BINDING_KINDS.has(d.kind))
    .map((d) => (d as { name: string }).name));

  const renames = new Map<string, AliasRename>();
  // Identity names actually exercised (auth -> auth): alone they are
  // silent, but combined with another name renaming onto them
  // (getServerSession -> auth) two bindings collapse into one.
  const exercisedIdentity = new Set<string>();
  const unmapped = new Set<string>();
  const shadowed = new Set<string>();
  const collisions = new Set<string>();
  const record = (from: string, to: string) => {
    if (from === to) return;
    const targetRoot = to.split(".")[0]!;
    if (targetRoot !== from.split(".")[0] && topBound.has(targetRoot)) collisions.add(targetRoot);
    const key = `${from}\0${to}`;
    const r = renames.get(key) ?? { from, to, count: 0 };
    r.count++; renames.set(key, r);
  };

  // Longest dotted prefix wins: React.useState before React, res.json
  // before res. A plain (single-segment) match on a locally bound name is
  // a shadow, not the framework API, unless the name is also imported —
  // then it is ambiguous and reported instead of guessed.
  function renameChain(flat: string, map: AliasMap): Expr | null {
    const parts = flat.split(".");
    for (let k = parts.length; k >= 1; k--) {
      const key = parts.slice(0, k).join(".");
      const target = map[key];
      if (target === undefined) continue;
      if (target === key) { exercisedIdentity.add(key); return null; } // identity: declared same-name
      if (k === 1 && bound.has(parts[0]!)) {
        if (imported.has(parts[0]!)) shadowed.add(parts[0]!);
        return null;
      }
      record(key, target);
      return chain(target, parts.slice(k));
    }
    return null;
  }

  function renameImportName(name: string): string {
    const target = effective[name];
    if (target && !target.includes(".")) {
      if (target === name) exercisedIdentity.add(name);
      record(name, target);
      if (target !== name && topBound.has(target)) collisions.add(target);
      return target;
    }
    unmapped.add(name);
    return name;
  }

  function walk(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const o = node as Record<string, unknown>;
    switch (o.kind) {
      case "import": {
        if (!isRewrittenImport(o.source as string))
          return { ...o, names: Array.isArray(o.names) ? [...o.names] : o.names };
        const out = { ...o };
        // Dedupe after renaming: useState + useRef both -> ref is one import.
        if (Array.isArray(o.names))
          out.names = [...new Set((o.names as string[]).map(renameImportName))];
        if (typeof o.alias === "string") {
          const target = effective[o.alias];
          if (target && !target.includes(".")) {
            if (target === o.alias) exercisedIdentity.add(o.alias);
            record(o.alias, target);
            if (target !== o.alias && topBound.has(target)) collisions.add(target);
            out.alias = target;
          } else if (o.alias.toLowerCase() === (o.source as string).split("/").pop()!.toLowerCase()) {
            // Conventional default name (React, express) with no alias:
            // the target may not even have a default export. A user-chosen
            // alias (import e from ...) is a consistent local binding and
            // needs no report.
            unmapped.add(o.alias);
          }
        }
        return out;
      }
      case "name":
        return renameChain(o.name as string, effective) ?? { ...o };
      case "member": {
        const flat = flattenName(o as unknown as Expr);
        if (flat) {
          const renamed = renameChain(flat, effective);
          if (renamed) return renamed;
        }
        return { ...o, object: walk(o.object) };
      }
      case "call": case "new": {
        const flat = flattenName(o.callee as Expr);
        const renamed = flat ? renameChain(flat, { ...effective, ...calls }) : null;
        return { ...o, callee: renamed ?? walk(o.callee), args: (o.args as unknown[]).map(walk),
          typeArgs: o.typeArgs ? walk(o.typeArgs) : o.typeArgs };
      }
      case "map":
        // Keys are property names, not references: never renamed.
        return { ...o, entries: (o.entries as { key: unknown; value: unknown }[])
          .map((e) => ({ key: structuredClone(e.key), value: walk(e.value) })) };
      case "named": { // named type reference
        const target = effective[o.name as string];
        if (target && !target.includes(".") && !bound.has(o.name as string)) {
          if (target === o.name) exercisedIdentity.add(o.name as string);
          record(o.name as string, target);
          return { ...o, name: target, args: o.args ? walk(o.args) : o.args };
        }
        return { ...o, args: o.args ? walk(o.args) : o.args };
      }
      case "native": case "comment": case "string":
        return { ...o };
      default: {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(o)) {
          if (k === "name" && typeof o.kind === "string" && BINDING_KINDS.has(o.kind)) out[k] = v;
          else if (k === "params" && Array.isArray(v))
            out[k] = v.map((p) => {
              const param = p as Record<string, unknown>;
              return { ...param, type: walk(param.type), default: walk(param.default) };
            });
          else if (k === "fields" && Array.isArray(v))
            out[k] = v.map((f) => {
              const field = f as Record<string, unknown>;
              return { ...field, type: walk(field.type) };
            });
          else if (k === "variants") out[k] = v;
          else out[k] = walk(v);
        }
        return out;
      }
    }
  }

  const walked = walk(module) as Module;
  // Many-to-one collapse actually exercised in this module (useState +
  // useRef both -> ref): the import dedupe would otherwise drop one name
  // silently. Synonyms declared in a concept table are fine in the map;
  // using two of them in one module is a collision to review.
  const byTarget = new Map<string, Set<string>>();
  for (const r of renames.values()) {
    const froms = byTarget.get(r.to) ?? new Set<string>();
    froms.add(r.from); byTarget.set(r.to, froms);
  }
  for (const name of exercisedIdentity) {
    const froms = byTarget.get(name);
    if (froms && ![...froms].every((f) => f === name)) froms.add(name);
  }
  for (const [to, froms] of byTarget) if (froms.size > 1) collisions.add(to);
  // Orphaned default alias: import plt / import _ whose dotted uses
  // were renamed (plt.plot -> LineChart) but the binding itself has no
  // alias entry. The rewritten import would keep a dead/wrong name
  // silently; report it. A user alias with no dotted renames is a
  // consistent local binding and stays unreported.
  for (const d of module.decls) {
    if (d.kind !== "import" || !d.alias || !isRewrittenImport(d.source)) continue;
    if (effective[d.alias] && !effective[d.alias]!.includes(".")) continue;
    if ([...renames.keys()].some((k) => k.split("\0")[0]!.startsWith(`${d.alias}.`)))
      unmapped.add(d.alias);
  }

  return {
    module: walked,
    renames: [...renames.values()].sort((a, b) => a.from.localeCompare(b.from)),
    unmapped: [...unmapped].sort(),
    shadowed: [...shadowed].sort(),
    collisions: [...collisions].sort(),
  };
}

function applyMap(module: Module, pair: FrameworkPreset, to: FrameworkPreset, losses: Losses): Module {
  const result = applyAliasMap(module, pair.aliases ?? {}, {
    calls: pair.calls,
    // A pair with aliases but no import rewrites still renames specifiers,
    // so imports and use sites cannot drift apart.
    imports: Object.keys(pair.imports).length ? pair.imports : undefined,
  });
  for (const r of result.renames)
    losses.t1("fw/alias", `${r.from} -> ${r.to} (${r.count} use${r.count === 1 ? "" : "s"})`);
  for (const name of result.unmapped)
    losses.t1("fw/alias-unmapped", `${name} has no ${to.name} alias; kept verbatim — rename by hand`);
  for (const name of result.shadowed)
    losses.t1("fw/alias-shadowed", `${name} is bound locally as well as imported; references kept verbatim`);
  for (const name of result.collisions)
    losses.t1("fw/alias-collision", `renaming to ${name} collides with a local top-level binding of the same name, or two source names collapse onto it in this module`);
  // Per-concept notes (lifecycle/hooks/routing/middleware semantics):
  // emitted only for names this module actually renamed or left unmapped.
  const noted = new Set<string>();
  for (const name of [...result.renames.map((r) => r.from), ...result.unmapped]) {
    const note = pair.notes?.[name];
    if (note && !noted.has(note)) { noted.add(note); losses.t1("fw/note", note); }
  }
  const m = result.module;
  for (const d of m.decls) {
    if (d.kind === "import" && pair.imports[d.source]) {
      losses.t1(`fw/import`, `${d.source} -> ${pair.imports[d.source]}`);
      d.source = pair.imports[d.source]!;
    }
  }
  // Subpath collapse can land several import decls on one target source
  // (chi + chi/middleware -> gin): merge them (names unioned) instead of
  // emitting a duplicate import the target language rejects. Decls with
  // conflicting default aliases stay separate — merging would drop one.
  const importBySource = new Map<string, (typeof m.decls)[number]>();
  m.decls = m.decls.filter((d) => {
    if (d.kind !== "import") return true;
    const prev = importBySource.get(d.source);
    if (!prev || prev.kind !== "import") { importBySource.set(d.source, d); return true; }
    if (prev.alias && d.alias && prev.alias !== d.alias) return true;
    prev.alias = prev.alias ?? d.alias;
    prev.names = [...new Set([...(prev.names ?? []), ...(d.names ?? [])])];
    return false;
  });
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
  const pair = getPair(fromFw, toFw);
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


/** Register an ordered pair mapping. `calls` renames callee position only;
 *  `aliases` renames import specifiers, the default alias, bare/member
 *  references and named types. */
export function definePair(
  from: string, to: string, calls: Record<string, string>,
  imports: Record<string, string> = {}, aliases: AliasMap = {},
  notes: Record<string, string> = {},
) {
  const f = getFramework(from), t = getFramework(to);
  return defineFramework({
    id: `fw/${f.name.toLowerCase()}->${t.name.toLowerCase()}`,
    name: `${f.name}->${t.name}`, lang: t.lang, calls, imports, aliases, notes,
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
  ["hono", "typescript"], ["nestjs", "typescript"],
  ["zod", "typescript"], ["valibot", "typescript"],
  ["polars", "python"], ["chi", "go"], ["warp", "rust"],
  ["rails", "ruby"], ["phoenix", "elixir"],
] as const) defineFramework({ id: `fw/${name}`, name, lang, imports: {}, calls: {} });

/** Also match the names under a namespace root: React.useState, Vue.ref. */
const under = (root: string, map: AliasMap): AliasMap =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [`${root}.${k}`, v]));

// HTTP servers
definePair("express", "fastify", {}, { express: "fastify" }, { express: "fastify" });
definePair("fastify", "express", {}, { fastify: "express" }, { fastify: "express" });
definePair("express", "koa", {}, { express: "koa" },
  { express: "Koa", "res.json": "ctx.body", "res.send": "ctx.body" });
definePair("koa", "express", { "ctx.body": "res.json" }, { koa: "express" }, { Koa: "express" });
definePair("koa", "fastify", {}, { koa: "fastify" }, { Koa: "fastify" });
definePair("fastify", "koa", {}, { fastify: "koa" }, { fastify: "Koa" });
definePair("express", "fastapi", { "res.json": "return" }, { express: "fastapi" }, { express: "FastAPI" });
definePair("fastapi", "express", {}, { fastapi: "express" }, { FastAPI: "express" });
definePair("flask", "fastapi", { "app.route": "app.get" }, { flask: "fastapi" }, { Flask: "FastAPI" });
definePair("fastapi", "flask", {}, { fastapi: "flask" }, { FastAPI: "Flask" });
definePair("django", "flask", {}, { "django.http": "flask" },
  { JsonResponse: "jsonify", HttpResponse: "Response" });
definePair("flask", "django", {}, { flask: "django.http" }, { jsonify: "JsonResponse" });
definePair("express", "gin", { "app.get": "r.GET", "app.post": "r.POST", "app.listen": "r.Run" }, { express: "github.com/gin-gonic/gin" });
definePair("gin", "echo", { "r.GET": "e.GET", "r.POST": "e.POST" }, { "github.com/gin-gonic/gin": "github.com/labstack/echo/v4" });
definePair("echo", "gin", { "e.GET": "r.GET", "e.POST": "r.POST" }, { "github.com/labstack/echo/v4": "github.com/gin-gonic/gin" });
definePair("gin", "fiber", { "r.GET": "app.Get", "r.POST": "app.Post" }, { "github.com/gin-gonic/gin": "github.com/gofiber/fiber/v2" });
definePair("fiber", "gin", { "app.Get": "r.GET", "app.Post": "r.POST" }, { "github.com/gofiber/fiber/v2": "github.com/gin-gonic/gin" });
definePair("echo", "fiber", { "e.GET": "app.Get", "e.POST": "app.Post" }, { "github.com/labstack/echo/v4": "github.com/gofiber/fiber/v2" });
definePair("fiber", "echo", { "app.Get": "e.GET", "app.Post": "e.POST" }, { "github.com/gofiber/fiber/v2": "github.com/labstack/echo/v4" });
// Axum routes are Router::route(path, get(handler)): the backend table
// maps app.get -> get (routing fn) as a T1 signpost; the path argument
// has no rename-only home and must be moved by hand.
definePair("express", "axum", {}, { express: "axum" });
definePair("axum", "actix", {}, { axum: "actix_web" }, { Router: "App" });
definePair("actix", "axum", {}, { actix_web: "axum" }, { App: "Router" });

// UI. Alias-level only: hook/rune/signal semantics differ per framework,
// every rename is a T1 entry for review, not a proof of equivalence.
const reactVue: AliasMap = {
  useState: "ref", useRef: "ref", useEffect: "watchEffect", useMemo: "computed",
  useContext: "inject", createElement: "h", useId: "useId", Fragment: "Fragment",
};
definePair("react", "vue", {}, { react: "vue" }, { ...reactVue, ...under("React", reactVue) });
const vueReact: AliasMap = {
  ref: "useState", computed: "useMemo", watchEffect: "useEffect", watch: "useEffect",
  inject: "useContext", h: "createElement",
};
definePair("vue", "react", {}, { vue: "react" }, vueReact);
const reactSvelte: AliasMap = {
  useState: "state", useRef: "state", useEffect: "effect", useMemo: "derived",
  useContext: "getContext",
};
definePair("react", "svelte", {}, { react: "svelte" }, { ...reactSvelte, ...under("React", reactSvelte) });
const svelteReact: AliasMap = {
  state: "useState", effect: "useEffect", derived: "useMemo", getContext: "useContext",
};
definePair("svelte", "react", {}, { svelte: "react" }, svelteReact);
definePair("svelte", "vue", {}, { svelte: "vue" },
  { state: "ref", effect: "watchEffect", derived: "computed", getContext: "inject" });
definePair("vue", "svelte", {}, { vue: "svelte" },
  { ref: "state", computed: "derived", watchEffect: "effect", inject: "getContext" });
const reactAngular: AliasMap = {
  useState: "signal", useMemo: "computed", useEffect: "effect", useContext: "inject",
};
definePair("react", "angular", {}, { react: "@angular/core" },
  { ...reactAngular, ...under("React", reactAngular) });
definePair("angular", "react", {}, { "@angular/core": "react" },
  { signal: "useState", computed: "useMemo", effect: "useEffect", inject: "useContext" });
definePair("angular", "vue", {}, { "@angular/core": "vue" },
  { signal: "ref", computed: "computed", effect: "watchEffect", inject: "inject" });
definePair("vue", "angular", {}, { vue: "@angular/core" },
  { ref: "signal", computed: "computed", watchEffect: "effect", inject: "inject" });

// Libs
definePair("lodash", "underscore", {}, { lodash: "underscore" }, { _: "_", lodash: "underscore" });
definePair("underscore", "lodash", {}, { underscore: "lodash" }, { _: "_", underscore: "lodash" });
definePair("requests", "httpx", { "requests.get": "httpx.get", "requests.post": "httpx.post" },
  { requests: "httpx" }, { requests: "httpx" });
definePair("httpx", "requests", { "httpx.get": "requests.get", "httpx.post": "requests.post" },
  { httpx: "requests" }, { httpx: "requests" });
definePair("axios", "requests", { "axios.get": "requests.get", "axios.post": "requests.post" },
  { axios: "requests" }, { axios: "requests" });
definePair("requests", "axios", { "requests.get": "axios.get", "requests.post": "axios.post" },
  { requests: "axios" }, { requests: "axios" });
definePair("axios", "httpx", { "axios.get": "httpx.get", "axios.post": "httpx.post" },
  { axios: "httpx" }, { axios: "httpx" });
definePair("httpx", "axios", { "httpx.get": "axios.get", "httpx.post": "axios.post" },
  { httpx: "axios" }, { httpx: "axios" });

// Hono / NestJS (TS HTTP). Handler models differ and are NOT renamed into
// equivalence: hono context c.* vs express req/res vs fastify request/reply
// only map the conventional response call; nest DI/decorators/bootstrap
// have no express analogue, so Module/Controller/Get stay verbatim and are
// reported unmapped. Every rename below is a T1 entry for review.
definePair("hono", "express", {}, { hono: "express" },
  { Hono: "express", "c.json": "res.json" });
definePair("express", "hono", {}, { express: "hono" },
  { express: "Hono", "res.json": "c.json" });
definePair("hono", "fastify", {}, { hono: "fastify" },
  { Hono: "fastify", "c.json": "reply.send" });
definePair("fastify", "hono", {}, { fastify: "hono" },
  { fastify: "Hono", "reply.send": "c.json" });
definePair("nestjs", "express", {},
  { "@nestjs/core": "express", "@nestjs/common": "express" },
  { NestFactory: "express" });
definePair("express", "nestjs", {}, { express: "@nestjs/core" },
  { express: "NestFactory" });

// Zod <-> Valibot (TS validation). Builder names mostly coincide, but
// composition differs (zod chaining z.string().optional() vs valibot
// optional(string())) and is not rewritten. The z namespace has no valibot
// export, so it stays verbatim and is reported unmapped; in reverse the
// dotted z.* targets cannot rename import specifiers, also reported.
const zodValibot: AliasMap = {
  "z.string": "string", "z.number": "number", "z.boolean": "boolean",
  "z.object": "object", "z.array": "array", "z.enum": "picklist",
  "z.literal": "literal", "z.optional": "optional", "z.nullable": "nullable",
  "z.union": "union", "z.record": "record", "z.tuple": "tuple",
};
definePair("zod", "valibot", {}, { zod: "valibot" }, zodValibot);
definePair("valibot", "zod", {}, { valibot: "zod" }, {
  string: "z.string", number: "z.number", boolean: "z.boolean",
  object: "z.object", array: "z.array", picklist: "z.enum",
  literal: "z.literal", optional: "z.optional", nullable: "z.nullable",
  union: "z.union", record: "z.record", tuple: "z.tuple",
});

// Polars <-> Pandas (python data). DataFrame/Series/read_* are same-name
// in both: identity entries declare that, so they are neither renamed nor
// reported. Lazy/expression APIs (polars LazyFrame/col, pandas to_datetime)
// have no counterpart here and are reported unmapped when imported.
const polarsPandasIdentity: AliasMap = {
  DataFrame: "DataFrame", Series: "Series", read_csv: "read_csv",
  read_parquet: "read_parquet", read_json: "read_json",
  read_excel: "read_excel",
};
definePair("polars", "pandas", {}, { polars: "pandas" },
  { polars: "pandas", ...polarsPandasIdentity });
definePair("pandas", "polars", {}, { pandas: "polars" },
  { pandas: "polars", ...polarsPandasIdentity });

// Chi (go) <-> Gin/Echo. Chi method names are Title-case (r.Get), gin/echo
// are upper-case (r.GET/e.GET); the receiver rename r->e follows the
// existing gin<->echo convention. Plain chi/gin/echo entries rename an
// explicit import alias (import chi "...") so it follows the package.
// Middleware packages (chi/v5/middleware) are not in the import map and
// stay verbatim. gin.Default's bundled Logger/Recovery middleware has no
// chi equivalent; the rename is T1 for review.
const chiUpperCalls: Record<string, string> = {
  "r.Get": "r.GET", "r.Post": "r.POST", "r.Put": "r.PUT",
  "r.Delete": "r.DELETE", "r.Patch": "r.PATCH", "r.Head": "r.HEAD",
  "r.Options": "r.OPTIONS",
};
const chiEchoCalls: Record<string, string> = {
  "r.Get": "e.GET", "r.Post": "e.POST", "r.Put": "e.PUT",
  "r.Delete": "e.DELETE", "r.Patch": "e.PATCH", "r.Head": "e.HEAD",
  "r.Options": "e.OPTIONS",
};
const upperChiCalls: Record<string, string> = {
  "r.GET": "r.Get", "r.POST": "r.Post", "r.PUT": "r.Put",
  "r.DELETE": "r.Delete", "r.PATCH": "r.Patch", "r.HEAD": "r.Head",
  "r.OPTIONS": "r.Options",
};
const echoChiCalls: Record<string, string> = {
  "e.GET": "r.Get", "e.POST": "r.Post", "e.PUT": "r.Put",
  "e.DELETE": "r.Delete", "e.PATCH": "r.Patch", "e.HEAD": "r.Head",
  "e.OPTIONS": "r.Options",
};
definePair("chi", "gin", chiUpperCalls,
  { "github.com/go-chi/chi/v5": "github.com/gin-gonic/gin" },
  { chi: "gin", "chi.NewRouter": "gin.Default" });
definePair("gin", "chi", upperChiCalls,
  { "github.com/gin-gonic/gin": "github.com/go-chi/chi/v5" },
  { gin: "chi", "gin.Default": "chi.NewRouter", "gin.New": "chi.NewRouter" });
definePair("chi", "echo", chiEchoCalls,
  { "github.com/go-chi/chi/v5": "github.com/labstack/echo/v4" },
  { chi: "echo", "chi.NewRouter": "echo.New" });
definePair("echo", "chi", echoChiCalls,
  { "github.com/labstack/echo/v4": "github.com/go-chi/chi/v5" },
  { echo: "chi", "echo.New": "chi.NewRouter" });

// Warp (rust) <-> Axum/Actix. Warp routes are Filter combinators, axum a
// Router builder, actix an App factory: only the serve entrypoint maps.
// Filter/Router/App have no counterpart name and are reported unmapped
// when imported, never silently renamed into a builder they are not.
definePair("warp", "axum", {}, { warp: "axum" }, { "warp.serve": "axum.serve" });
definePair("axum", "warp", {}, { axum: "warp" }, { "axum.serve": "warp.serve" });
definePair("warp", "actix", {}, { warp: "actix_web" },
  { "warp.serve": "HttpServer.new" });
definePair("actix", "warp", {}, { actix_web: "warp" },
  { "HttpServer.new": "warp.serve" });

// Rails (ruby) <-> Phoenix (elixir), cross-language. Phoenix threads conn
// explicitly, rails controller state is implicit: only the conventional
// response names map (json<->render, redirect<->redirect_to), arguments
// are carried verbatim for review. Inheritance (ActionController::Base)
// and `use Phoenix.Controller` are lowered by the language presets with
// their own T1 entries; no lifecycle equivalence is claimed.
definePair("rails", "phoenix", {}, { action_controller: "Phoenix.Controller" },
  { render: "json", redirect_to: "redirect" });
definePair("phoenix", "rails", {}, { "Phoenix.Controller": "action_controller" },
  { json: "render", redirect: "redirect_to" });

// ---- more frameworks/libs (appended; same honesty rules as above) ----
// Every rename below is alias-level only and reported T1; anything not in
// a map stays verbatim and, when imported, is reported fw/alias-unmapped.

for (const [name, lang] of [
  ["jest", "typescript"], ["vitest", "typescript"],
  ["prisma", "typescript"], ["drizzle", "typescript"],
  ["preact", "typescript"], ["solid", "typescript"],
  ["sqlalchemy", "python"], ["peewee", "python"],
  ["click", "python"], ["typer", "python"],
  ["puppeteer", "typescript"], ["playwright", "typescript"],
  ["moment", "typescript"], ["dayjs", "typescript"],
] as const) defineFramework({ id: `fw/${name}`, name, lang, imports: {}, calls: {} });

// Jest <-> Vitest. The @jest/globals names mostly coincide with vitest's
// exports (identity entries), and the jest object is vi in vitest.
// NOT equivalent underneath: mock hoisting, fake-timer and snapshot
// behaviour, and config (jest config vs vite config) are not translated;
// jest-only globals (xit/fit/xdescribe) and vitest-only ones (bench,
// suite) have no counterpart export and are reported unmapped.
const jestVitestIdentity: AliasMap = {
  describe: "describe", test: "test", it: "it", expect: "expect",
  beforeEach: "beforeEach", afterEach: "afterEach",
  beforeAll: "beforeAll", afterAll: "afterAll",
};
definePair("jest", "vitest", {}, { "@jest/globals": "vitest" },
  { ...jestVitestIdentity, jest: "vi" });
definePair("vitest", "jest", {}, { vitest: "@jest/globals" },
  { ...jestVitestIdentity, vi: "jest" });

// Prisma <-> Drizzle. Only the client entrypoint maps: Prisma's generated
// PrismaClient vs drizzle(), which is driver-specific in drizzle-orm
// (drizzle-orm/node-postgres etc., not rewritten here). Schema definition
// (schema.prisma vs TS tables), model delegates (prisma.user.findMany),
// query builders and migrations have no name-level counterpart: the
// Prisma namespace and drizzle operators (eq/sql/desc) are reported
// unmapped when imported, never renamed into an API they are not.
definePair("prisma", "drizzle", {}, { "@prisma/client": "drizzle-orm" },
  { PrismaClient: "drizzle" });
definePair("drizzle", "prisma", {}, { "drizzle-orm": "@prisma/client" },
  { drizzle: "PrismaClient" });

// React <-> Preact. Core only: createElement is h in preact, Fragment and
// createContext/Component are same-name. Hooks are NOT same-module:
// preact hooks live in preact/hooks, so useState/useEffect imported from
// "react" stay verbatim and are reported unmapped rather than pointed at
// a preact core export that does not exist; likewise preact's render
// belongs to react-dom/client in React and is reported unmapped. The
// preact/compat layer and JSX pragma settings are not translated.
const reactPreact: AliasMap = {
  createElement: "h", Fragment: "Fragment",
  createContext: "createContext", Component: "Component",
};
definePair("react", "preact", {}, { react: "preact" },
  { ...reactPreact, ...under("React", reactPreact) });
definePair("preact", "react", {}, { preact: "react" },
  { h: "createElement", Fragment: "Fragment",
    createContext: "createContext", Component: "Component" });

// React <-> Solid (solid-js). Name-level only, semantics differ sharply:
// solid components run once, createSignal returns a getter/setter pair
// (not value/setter), createEffect tracks reads instead of taking a deps
// array. Solid control flow (Show/For) and createResource/onMount, and
// react's useRef/useReducer, have no counterpart here and are reported
// unmapped when imported.
const reactSolid: AliasMap = {
  useState: "createSignal", useEffect: "createEffect",
  useMemo: "createMemo", createContext: "createContext",
  useContext: "useContext",
};
definePair("react", "solid", {}, { react: "solid-js" },
  { ...reactSolid, ...under("React", reactSolid) });
definePair("solid", "react", {}, { "solid-js": "react" },
  { createSignal: "useState", createEffect: "useEffect",
    createMemo: "useMemo", createContext: "createContext",
    useContext: "useContext" });

// SQLAlchemy <-> Peewee (python ORM). Column types map to peewee field
// classes, but the models do not: SQLAlchemy declarative mapping +
// session/unit-of-work vs peewee Model active-record style, and
// declarative_base() is a factory while Model is the base class itself.
// The Column(...) wrapper, engines/sessions (create_engine, sessionmaker)
// and peewee database classes (SqliteDatabase) have no counterpart name
// and are reported unmapped; query APIs are not renamed.
const sqlalchemyPeewee: AliasMap = {
  String: "CharField", Text: "TextField", Integer: "IntegerField",
  Float: "FloatField", Boolean: "BooleanField", DateTime: "DateTimeField",
  Date: "DateField", ForeignKey: "ForeignKeyField",
  declarative_base: "Model",
};
definePair("sqlalchemy", "peewee", {}, { sqlalchemy: "peewee" }, sqlalchemyPeewee);
definePair("peewee", "sqlalchemy", {}, { peewee: "sqlalchemy" },
  Object.fromEntries(Object.entries(sqlalchemyPeewee).map(([k, v]) => [v, k])));

// Click <-> Typer (python CLI). option/argument are Option/Argument in
// typer and echo is same-name, but the programming models differ: click
// decorator stacking vs typer type-annotation inference, and the
// option()/Option() argument shapes (defaults, prompts) are carried
// verbatim for review. click's command/group decorators and typer's
// Typer app class have no counterpart name and are reported unmapped.
definePair("click", "typer", {}, { click: "typer" },
  { click: "typer", option: "Option", argument: "Argument", echo: "echo",
    "click.option": "typer.Option", "click.argument": "typer.Argument",
    "click.echo": "typer.echo" });
definePair("typer", "click", {}, { typer: "click" },
  { typer: "click", Option: "option", Argument: "argument", echo: "echo",
    "typer.Option": "click.option", "typer.Argument": "click.argument",
    "typer.echo": "click.echo" });

// Puppeteer <-> Playwright. Only the browser entrypoint maps: puppeteer's
// default export is playwright's chromium launcher, and KnownDevices is
// devices. The rest diverges (playwright browser contexts, auto-waiting
// and its test runner vs puppeteer's CDP-level page API; firefox/webkit
// launchers have no puppeteer counterpart) and is not renamed: firefox
// and puppeteer's top-level launch are reported unmapped when imported.
definePair("puppeteer", "playwright", {}, { puppeteer: "playwright" },
  { puppeteer: "chromium", KnownDevices: "devices" });
definePair("playwright", "puppeteer", {}, { playwright: "puppeteer" },
  { chromium: "puppeteer", devices: "KnownDevices" });

// Moment <-> Dayjs. Default export and the instance type map; the APIs
// look alike but moment objects are mutable and dayjs objects immutable,
// dayjs core is plugin-based (utc/duration/customParseFormat via
// dayjs.extend, no moment counterpart) and format tokens are mostly, not
// wholly, compatible. Duration (moment) and extend (dayjs) are reported
// unmapped when imported; plugin imports (dayjs/plugin/utc) are not in
// the import map and stay verbatim.
definePair("moment", "dayjs", {}, { moment: "dayjs" },
  { moment: "dayjs", Moment: "Dayjs" });
definePair("dayjs", "moment", {}, { dayjs: "moment" },
  { dayjs: "moment", Dayjs: "Moment" });

// ---- MEGACOOK: category concept tables -> every ordered pair ----
// Declare once per framework: host lang, import sources (primary first),
// and concept -> export name(s) (first = canonical target name, rest =
// source synonyms that also rename to a target's canonical name). Every
// ordered pair in a category is then derived: import sources rewrite to
// the target's primary import (subpath imports collapse to it, T1), and
// a concept present on both sides becomes an alias rename (import
// specifier + every use site). A concept present only on the source
// side has no alias: imported names stay verbatim and are reported
// fw/alias-unmapped T1, never silently kept or faked into equivalence.
// Hand-written pairs above merge over the derived ones (hand wins), so
// curated specifics (chi method casing, res.json -> return, ...) stay.
// Alias-level only throughout: semantics (hooks vs signals vs runes,
// DI, ORM unit-of-work, ...) differ and every rename is a T1 entry.

type Member = {
  name: string;
  lang: string;                    // "" = already registered above
  imports: string[];               // primary import first
  roots?: string[];                // namespace roots: React.useState
  concepts: Record<string, string | string[]>;
};
const M = (name: string, lang: string, imports: string[],
  concepts: Member["concepts"], roots?: string[]): Member =>
  ({ name, lang, imports, concepts, roots });

/** Category -> member names, in declaration order. */
export const FRAMEWORK_GROUPS: Record<string, string[]> = {};

const memberDefs = new Map<string, Member>();

/** concept -> note text, prefixed T1 (bridged, review) or T2 (no
 *  equivalent: name kept verbatim, manual rewrite required). Notes are
 *  stored per source alias name on each derived pair and surface as
 *  fw/note T1 entries only when that name is renamed/unmapped. */
type ConceptNotes = Record<string, string>;

function defineGroup(category: string, declared: Member[], notes: ConceptNotes = {}): void {
  // Redefining a category would silently overwrite FRAMEWORK_GROUPS and
  // re-derive only the new subset's pairs over the old ones; a member
  // listed twice in one category would derive a self-pair. Both are
  // table-authoring errors: fail at load, not in output.
  if (FRAMEWORK_GROUPS[category])
    throw new Error(`framework category "${category}" already defined; add members to its existing table`);
  const seen = new Set<string>();
  for (const m of declared) {
    if (seen.has(m.name))
      throw new Error(`framework category "${category}": member "${m.name}" listed twice`);
    seen.add(m.name);
  }
  // MEGACOOK7 table-authoring guards, same fail-at-load rule: a category
  // of <2 derives no pairs, a member with no imports/concepts derives
  // fake pairs, a duplicated synonym is a dead entry, and a note keyed
  // by a concept no member declares (typo) would never surface — the
  // semantic-gap disclosure would silently not happen.
  if (declared.length < 2)
    throw new Error(`framework category "${category}": needs at least 2 members to derive pairs`);
  const knownConcepts = new Set<string>();
  for (const m of declared) {
    if (m.imports.some((i) => !i))
      throw new Error(`framework category "${category}": member "${m.name}" has an empty import source`);
    if (new Set(m.imports).size !== m.imports.length)
      throw new Error(`framework category "${category}": member "${m.name}" lists an import source twice`);
    for (const [concept, v] of Object.entries(m.concepts)) {
      knownConcepts.add(concept);
      const names = Array.isArray(v) ? v : [v];
      if (!names.length || names.some((n) => !n))
        throw new Error(`framework category "${category}": ${m.name} concept "${concept}" has an empty name`);
      if (new Set(names).size !== names.length)
        throw new Error(`framework alias collision ${m.name}: concept "${concept}" lists a synonym twice`);
    }
  }
  FRAMEWORK_GROUPS[category] = declared.map((m) => m.name);
  // A member in two categories (cypress/playwright: testing + e2e)
  // keeps its earlier concept table; later declarations extend it.
  const members = declared.map((m) => {
    const prior = memberDefs.get(m.name);
    // MEGACOOK8: a member re-declared in a second category extends its
    // table; redefining the same concept to different names (or a
    // different host lang) would silently overwrite the first
    // category's derived pairs. Fail at load, not in output.
    if (prior) {
      if (m.lang && prior.lang && m.lang !== prior.lang)
        throw new Error(`framework member ${m.name}: lang "${m.lang}" conflicts with earlier "${prior.lang}"`);
      for (const [concept, v] of Object.entries(m.concepts)) {
        const before = prior.concepts[concept];
        if (before !== undefined &&
            JSON.stringify(before) !== JSON.stringify(v))
          throw new Error(`framework alias collision ${m.name}: concept "${concept}" redefined ${JSON.stringify(before)} vs ${JSON.stringify(v)}`);
      }
      if (new Set(m.imports).size !== m.imports.length)
        throw new Error(`framework member ${m.name}: duplicate import source`);
    }
    const merged: Member = prior
      ? { ...prior, ...m, lang: m.lang || prior.lang,
          imports: m.imports.length ? m.imports : prior.imports,
          roots: m.roots ?? prior.roots,
          concepts: { ...prior.concepts, ...m.concepts } }
      : m;
    memberDefs.set(m.name, merged);
    return merged;
  });
  // Merged view: a member re-declared in a second category may rely on
  // its earlier imports/concepts, so emptiness is judged after merging.
  for (const m of members) {
    if (!m.imports.length)
      throw new Error(`framework category "${category}": member "${m.name}" has no import sources`);
    if (!Object.keys(m.concepts).length)
      throw new Error(`framework category "${category}": member "${m.name}" declares no concepts`);
    for (const concept of Object.keys(m.concepts)) knownConcepts.add(concept);
  }
  for (const [concept, note] of Object.entries(notes)) {
    if (!knownConcepts.has(concept))
      throw new Error(`framework category "${category}": note for unknown concept "${concept}" would never surface`);
    if (!/^T[12] /.test(note))
      throw new Error(`framework category "${category}": note for "${concept}" lacks T1/T2 prefix`);
  }
  for (const m of members) {
    if (fw.has(`fw/${m.name}`)) continue;
    if (!m.lang) throw new Error(`framework member ${m.name}: new base preset needs a lang`);
    defineFramework({ id: `fw/${m.name}`, name: m.name, lang: m.lang, imports: {}, calls: {} });
  }
  const canon = (v: string | string[]) => (Array.isArray(v) ? v[0]! : v);
  const syns = (v: string | string[]) => (Array.isArray(v) ? v : [v]);
  // Alias-collision guard: one source name may belong to exactly one
  // concept per member. Two concepts claiming it (e.g. `state` as both
  // state and initialState) would rename ambiguously depending on which
  // concepts the target happens to have; fail at load, not in output.
  for (const m of members) {
    const claimed = new Map<string, string>();
    for (const [concept, v] of Object.entries(m.concepts))
      for (const s of syns(v)) {
        const prior = claimed.get(s);
        if (prior && prior !== concept)
          throw new Error(`framework alias collision ${m.name}: "${s}" claimed by concepts ${prior} and ${concept}`);
        claimed.set(s, concept);
      }
  }
  for (const a of members) for (const b of members) {
    if (a === b) continue;
    const aliases: AliasMap = {};
    const put = (from: string, to: string) => {
      if (aliases[from] !== undefined && aliases[from] !== to)
        throw new Error(`framework concept conflict ${a.name}->${b.name}: ${from} -> ${aliases[from]} vs ${to}`);
      aliases[from] = to;
    };
    for (const [concept, src] of Object.entries(a.concepts)) {
      const dst = b.concepts[concept];
      if (dst === undefined) continue;
      for (const s of syns(src)) {
        put(s, canon(dst));
        if (!s.includes(".")) for (const root of a.roots ?? []) put(`${root}.${s}`, canon(dst));
      }
    }
    const imports: Record<string, string> = {};
    for (const src of a.imports) imports[src] = b.imports[0]!;
    const pairNotes: Record<string, string> = {};
    for (const [concept, note] of Object.entries(notes)) {
      const src = a.concepts[concept];
      if (src === undefined) continue;
      for (const s of syns(src)) pairNotes[s] = note;
    }
    const id = `fw/${a.name}->${b.name}`;
    const hand = fw.get(id);
    defineFramework({
      id, name: `${a.name}->${b.name}`, lang: getFramework(b.name).lang,
      calls: hand?.calls ?? {},
      imports: { ...imports, ...(hand?.imports ?? {}) },
      aliases: { ...aliases, ...(hand?.aliases ?? {}) },
      notes: { ...pairNotes, ...(hand?.notes ?? {}) },
    });
  }
}

/** One many-to-one alias collapse available in a pair: distinct source
 *  names that all rename to the same target. Synonyms are deliberate in
 *  the concept tables; the collapse is only a problem when one module
 *  uses two of the sources together, which applyAliasMap reports as
 *  fw/alias-collision. This lists every place that can happen. */
export type FrameworkAliasCollision = {
  pair: string;      // "react->vue"
  target: string;    // "ref"
  sources: string[]; // ["useRef", "useState"]
};
export function frameworkAliasCollisions(): FrameworkAliasCollision[] {
  const out: FrameworkAliasCollision[] = [];
  for (const p of listFrameworks()) {
    if (!p.id.includes("->")) continue;
    const byTarget = new Map<string, string[]>();
    for (const [from, to] of Object.entries(p.aliases ?? {}))
      byTarget.set(to, [...(byTarget.get(to) ?? []), from]);
    for (const [target, sources] of byTarget)
      // A lone identity entry (useId -> useId) is not a collapse; an
      // identity name plus another name renaming onto it is.
      if (sources.length > 1)
        out.push({ pair: p.name, target, sources: sources.sort() });
  }
  return out.sort((a, b) => (a.pair < b.pair ? -1 : a.pair > b.pair ? 1
    : a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
}

/** Generated registry accounting, so published counts are derived from
 *  the tables, never hand-maintained: base presets, unique ordered
 *  pairs, per-category derived pairs, and the pairs derived by more
 *  than one category (counted once in `pairs`). `derivedPairs` is the
 *  sum over categories; `pairs` is what the registry actually holds,
 *  so derivedPairs - pairs must equal the overlap multiplicity. */
export type FrameworkPairCoverage = {
  base: number;
  pairs: number;
  derivedPairs: number;
  categories: Record<string, { members: number; derivedPairs: number }>;
  overlaps: { pair: string; categories: string[] }[];
};
export function frameworkPairCoverage(): FrameworkPairCoverage {
  const all = listFrameworks();
  const categories: FrameworkPairCoverage["categories"] = {};
  const derivedBy = new Map<string, string[]>();
  let derivedPairs = 0;
  for (const [category, members] of Object.entries(FRAMEWORK_GROUPS)) {
    const n = members.length * (members.length - 1);
    categories[category] = { members: members.length, derivedPairs: n };
    derivedPairs += n;
    for (const a of members) for (const b of members)
      if (a !== b)
        derivedBy.set(`${a}->${b}`, [...(derivedBy.get(`${a}->${b}`) ?? []), category]);
  }
  return {
    base: all.filter((f) => !f.id.includes("->")).length,
    pairs: all.filter((f) => f.id.includes("->")).length,
    derivedPairs,
    categories,
    overlaps: [...derivedBy.entries()]
      .filter(([, cats]) => cats.length > 1)
      .map(([pair, cats]) => ({ pair, categories: cats.sort() }))
      .sort((a, b) => a.pair.localeCompare(b.pair)),
  };
}

/** A rename name is dotted segments of identifier-ish text (ruby
 *  `authenticate_user!` / `Thor::Group` included): no empty segment,
 *  no whitespace, no leading/trailing dot. Anything else can never
 *  match a flattened IR name and would be a dead, fake mapping. */
const wellFormedName = (n: string) =>
  n.length > 0 && n.split(".").every((s) => /^[A-Za-z_$][A-Za-z0-9_$]*(::[A-Za-z_$][A-Za-z0-9_$]*)*[?!]?$/.test(s));

/** Registry invariants, as issue strings (empty = valid). Every pair
 *  must be import/alias/notes-bearing (a pair that renames nothing is a
 *  fake preset), endpoints must be registered base presets, the pair's
 *  host lang must be the target's, notes must carry their T1/T2
 *  severity prefix, and every category member must exist exactly once
 *  per category with all its ordered pairs derived. Megacook5 adds:
 *  no identity import rewrite (rewriting an import to itself fakes a
 *  pair), every alias/call/note name well-formed (a malformed name can
 *  never match, so the mapping would be dead), and no name renamed
 *  one way as an alias and another as a call (callee position would
 *  silently disagree with every other position). Megacook8 adds the
 *  accounting invariants frameworkPairCoverage() relies on: every
 *  base belongs to a category and every pair is derived by one (an
 *  orphan hand pair would break derivedPairs - pairs = overlaps),
 *  every import rewrite in a pair targets the one primary import
 *  (subpath collapse), and no member concept table claims one source
 *  name for two concepts (alias collision, incl. cross-category
 *  merges). A custom defineFramework/definePair outside a category
 *  is therefore reported here, not silently unaccounted. */
export function validateFrameworkRegistry(): string[] {
  const issues: string[] = [];
  const all = listFrameworks();
  const base = all.filter((f) => !f.id.includes("->"));
  const pairs = all.filter((f) => f.id.includes("->"));
  const baseNames = new Set<string>();
  for (const b of base) {
    if (baseNames.has(b.name.toLowerCase()))
      issues.push(`duplicate base framework "${b.name}"`);
    baseNames.add(b.name.toLowerCase());
    if (b.id !== `fw/${b.name.toLowerCase()}`)
      issues.push(`base ${b.id}: id does not match name "${b.name}"`);
    if (!b.lang) issues.push(`base ${b.id}: no host language`);
  }
  const pairIds = new Set(pairs.map((p) => p.id));
  for (const p of pairs) {
    const [from, to] = p.id.slice(3).split("->");
    if (!from || !to || from === to) issues.push(`${p.id}: malformed pair id`);
    for (const end of [from, to])
      if (end && !baseNames.has(end))
        issues.push(`${p.id}: endpoint "${end}" is not a base framework`);
    if (to && baseNames.has(to) && p.lang !== getFramework(to).lang)
      issues.push(`${p.id}: lang ${p.lang} != target lang ${getFramework(to).lang}`);
    if (!Object.keys(p.imports).length) issues.push(`${p.id}: no import rewrites`);
    if (!Object.keys(p.aliases ?? {}).length) issues.push(`${p.id}: no alias renames`);
    if (!Object.keys(p.notes ?? {}).length) issues.push(`${p.id}: no concept notes`);
    for (const [name, note] of Object.entries(p.notes ?? {})) {
      if (!/^T[12] /.test(note))
        issues.push(`${p.id}: note for "${name}" lacks T1/T2 prefix`);
      if (!wellFormedName(name))
        issues.push(`${p.id}: note name "${name}" is malformed and can never match`);
    }
    for (const [src, dst] of Object.entries(p.imports)) {
      if (!src || !dst) issues.push(`${p.id}: empty import rewrite`);
      else if (src === dst)
        issues.push(`${p.id}: import "${src}" rewrites to itself`);
    }
    for (const [fromName, toName] of Object.entries(p.aliases ?? {}))
      if (!wellFormedName(fromName) || !wellFormedName(toName))
        issues.push(`${p.id}: malformed alias "${fromName}" -> "${toName}"`);
    for (const [fromName, toName] of Object.entries(p.calls ?? {})) {
      if (!wellFormedName(fromName) || !wellFormedName(toName))
        issues.push(`${p.id}: malformed call rename "${fromName}" -> "${toName}"`);
      const alias = p.aliases?.[fromName];
      if (alias !== undefined && alias !== toName)
        issues.push(`${p.id}: "${fromName}" renames to "${alias}" as alias but "${toName}" as call`);
    }
  }
  const derivedPairIds = new Set<string>();
  const categorised = new Set<string>();
  for (const [category, members] of Object.entries(FRAMEWORK_GROUPS)) {
    if (new Set(members).size !== members.length)
      issues.push(`category "${category}": duplicate member`);
    for (const m of members) {
      categorised.add(m);
      if (!baseNames.has(m))
        issues.push(`category "${category}": member "${m}" is not a base framework`);
    }
    for (const a of members) for (const b of members)
      if (a !== b) {
        derivedPairIds.add(`fw/${a}->${b}`);
        if (!pairIds.has(`fw/${a}->${b}`))
          issues.push(`category "${category}": missing pair fw/${a}->${b}`);
      }
  }
  for (const b of base)
    if (!categorised.has(b.name))
      issues.push(`base ${b.id}: not in any category (unaccounted in coverage)`);
  for (const p of pairs) {
    if (!derivedPairIds.has(p.id))
      issues.push(`${p.id}: pair not derived by any category (unaccounted in coverage)`);
    if (new Set(Object.values(p.imports)).size > 1)
      issues.push(`${p.id}: import rewrites target multiple imports ${[...new Set(Object.values(p.imports))].join(", ")}`);
  }
  // Alias-collision check over the merged member tables: one source
  // name claimed by two concepts would rename ambiguously depending
  // on which concepts the target has. defineGroup throws on this at
  // load; re-checking here keeps the invariant visible in validation
  // output alongside the many-to-one inventory
  // (frameworkAliasCollisions), which is deliberate synonym collapse.
  for (const m of memberDefs.values()) {
    if (new Set(m.imports).size !== m.imports.length)
      issues.push(`member ${m.name}: duplicate import source`);
    const claimed = new Map<string, string>();
    for (const [concept, v] of Object.entries(m.concepts))
      for (const name of Array.isArray(v) ? v : [v]) {
        const prior = claimed.get(name);
        if (prior && prior !== concept)
          issues.push(`member ${m.name}: alias collision "${name}" claimed by concepts ${prior} and ${concept}`);
        claimed.set(name, concept);
      }
  }
  return issues.sort();
}

// Frontend core. preact hooks live in preact/hooks, so preact has no
// state/effect concept: react useState -> preact stays unmapped T1.
defineGroup("frontend", [
  M("react", "", ["react", "react-dom", "react-dom/client"], {
    state: "useState", effect: "useEffect", memo: "useMemo", ref: "useRef",
    reducer: "useReducer", callback: "useCallback", transition: "useTransition",
    contextCreate: "createContext", contextUse: "useContext",
    element: "createElement", fragment: "Fragment", id: "useId",
    component: "Component", suspense: "Suspense", lazy: "lazy",
    memoComponent: "memo", strict: "StrictMode", portal: "createPortal",
    externalStore: "useSyncExternalStore", deferred: "useDeferredValue",
    layoutEffect: "useLayoutEffect", imperative: "useImperativeHandle",
    clone: "cloneElement", refObj: "createRef", childrenList: "Children",
    validElement: "isValidElement", forwardRef: "forwardRef",
    debugValue: "useDebugValue", insertionEffect: "useInsertionEffect",
    actionState: "useActionState", optimistic: "useOptimistic",
    useHook: "use", cacheFn: "cache", startTransition: "startTransition",
    errorCapture: "getDerivedStateFromError", bootstrap: "createRoot",
    flush: "flushSync", hydrateRoot: "hydrateRoot",
  }, ["React"]),
  M("vue", "", ["vue"], {
    state: "ref", effect: ["watchEffect", "watch"], memo: "computed",
    reactive: "reactive", contextCreate: "provide", contextUse: "inject",
    element: "h", fragment: "Fragment", id: "useId",
    mount: "onMounted", unmount: "onUnmounted",
    props: "defineProps", emits: "defineEmits",
    beforeMount: "onBeforeMount", update: "onUpdated",
    beforeUpdate: "onBeforeUpdate", tick: "nextTick",
    suspense: "Suspense", lazy: "defineAsyncComponent",
    component: "defineComponent", bootstrap: "createApp",
    readonly: "readonly", shallow: "shallowRef", trigger: "triggerRef",
    twoWay: "defineModel", slots: "defineSlots", imperative: "defineExpose",
    ref: "useTemplateRef", portal: "Teleport", keepAlive: "KeepAlive",
    transitionComponent: "Transition", transitionGroup: "TransitionGroup",
    errorCapture: "onErrorCaptured", activated: "onActivated",
    deactivated: "onDeactivated", attrs: "useAttrs",
    optionsMacro: "defineOptions", defaultsMacro: "withDefaults",
    toRef: "toRef", toRefs: "toRefs", unref: "unref", isRef: "isRef",
    markRaw: "markRaw", toRaw: "toRaw", shallowReactive: "shallowReactive",
    customRef: "customRef", effectScope: "effectScope",
    cleanupScope: "onScopeDispose", currentInstance: "getCurrentInstance",
    resolveComponent: "resolveComponent", clone: "cloneVNode",
    renderList: "renderList", withModifiers: "withModifiers",
    withKeys: "withKeys", mergeProps: "mergeProps", isReactive: "isReactive",
    isReadonly: "isReadonly", isProxy: "isProxy", toValue: "toValue",
  }),
  M("svelte", "", ["svelte", "svelte/store", "svelte/transition", "svelte/animate", "svelte/motion"], {
    state: ["state", "$state"], effect: ["effect", "$effect"], memo: ["derived", "$derived"],
    contextCreate: "setContext", contextUse: "getContext",
    mount: "onMount", unmount: "onDestroy", props: ["props", "$props"],
    beforeUpdate: "beforeUpdate", update: "afterUpdate", tick: "tick",
    dispatch: "createEventDispatcher", store: "writable",
    readable: "readable", twoWay: ["bindable", "$bindable"], slots: "Snippet",
    untrack: "untrack", inspect: ["inspect", "$inspect"],
    allContexts: "getAllContexts", hasContext: "hasContext",
    rawSnippet: "createRawSnippet", bootstrap: "mount", hydrate: "hydrate",
    unmountApp: "unmount", derivedBy: "$derived.by", effectRoot: "$effect.root",
    snapshot: "$state.snapshot", host: "$host", transitionFn: "fade",
    animate: "flip", tween: "Tween", springMotion: "Spring",
    easing: "cubicOut", fromStore: "fromStore", toStore: "toStore",
  }),
  M("angular", "", ["@angular/core", "@angular/platform-browser"], {
    state: "signal", memo: "computed", effect: "effect",
    contextUse: "inject", props: "input", emits: "output",
    component: "Component", mount: "OnInit", unmount: "OnDestroy",
    update: "OnChanges", injectable: "Injectable", module: "NgModule",
    directive: "Directive", pipe: "Pipe", hostListener: "HostListener",
    viewChild: "viewChild", contentChild: "contentChild",
    linked: "linkedSignal", resource: "resource",
    twoWay: "model", contextCreate: "InjectionToken", untrack: "untracked",
    cleanupScope: "DestroyRef", errorCapture: "ErrorHandler",
    bootstrap: "bootstrapApplication", viewChildren: "viewChildren",
    contentChildren: "contentChildren", afterRender: "afterRenderEffect",
    afterNextRender: "afterNextRender", runInInjectionContext: "runInInjectionContext",
    changeDetection: "ChangeDetectionStrategy", requiredInput: "input.required",
    requiredModel: "model.required", hostBinding: "HostBinding",
    attribute: "Attribute", self: "Self", optional: "Optional",
    skipSelf: "SkipSelf", host: "Host", 
  }),
  M("solid", "", ["solid-js", "solid-js/web", "solid-js/store"], {
    state: "createSignal", effect: "createEffect", memo: "createMemo",
    contextCreate: "createContext", contextUse: "useContext",
    mount: "onMount", unmount: "onCleanup", resource: "createResource",
    show: "Show", each: "For", suspense: "Suspense", lazy: "lazy",
    batch: "batch", untrack: "untrack", errorCapture: "ErrorBoundary",
    store: "createStore", selector: "createSelector", deferred: "createDeferred",
    portal: "Portal", slots: "children", id: "createUniqueId",
    computedEffect: "createComputed", renderEffect: "createRenderEffect",
    onHelper: "on", mergeProps: "mergeProps", splitProps: "splitProps",
    indexList: "Index", switchComp: "Switch", matchComp: "Match",
    dynamic: "Dynamic", bootstrap: "render", mutableStore: "createMutable",
    reconcile: "reconcile", produce: "produce", reaction: "createReaction",
    owner: "getOwner", runWithOwner: "runWithOwner",
    startTransition: "startTransition", from: "from", observable: "observable",
    mapArray: "mapArray", indexArray: "indexArray",
  }),
  M("preact", "", ["preact"], {
    element: "h", fragment: "Fragment", contextCreate: "createContext",
    component: "Component", ref: "createRef", render: "render",
    clone: "cloneElement", toChildArray: "toChildArray",  options: "options",
  }),
  M("qwik", "typescript", ["@builder.io/qwik"], {
    state: "useSignal", memo: "useComputed$", effect: ["useTask$", "useVisibleTask$"],
    contextCreate: "createContextId", contextUse: "useContext",
    component: "component$", store: "useStore", resource: "useResource$",
    props: "useProps", styles: "useStyles$", route: "useLocation",
    fragment: "Fragment", errorCapture: "useErrorBoundary", slotComp: "Slot",
    noSerialize: "noSerialize", dollar: "$", onDocument: "useOnDocument",
    onWindow: "useOnWindow", stylesScoped: "useStylesScoped$",
    serverFn: "server$", syncFn: "sync$",
  }),
  // Lit: web components; state/property are lit/decorators (subpath
  // import collapses to "lit"). html/css are template tag functions.
  M("lit", "typescript", ["lit", "lit/decorators.js", "lit/directives/repeat.js", "lit/directives/class-map.js", "lit/directives/style-map.js"], {
    component: "LitElement", element: "html", style: "css",
    state: "state", props: "property", customElement: "customElement",
    query: "query", unsafeHtml: "unsafeHTML",
    queryAll: "queryAll", queryAsync: "queryAsync", eventOptions: "eventOptions",
    unsafeSvg: "unsafeSVG", nothing: "nothing", noChange: "noChange",
    bootstrap: "render", repeat: "repeat", classMap: "classMap",
    styleMap: "styleMap", when: "when", choose: "choose", guard: "guard",
    cacheDirective: "cache", keyed: "keyed", live: "live",
    asyncAppend: "asyncAppend", asyncReplace: "asyncReplace", until: "until",
    ifDefined: "ifDefined", join: "join", mapDirective: "map",
    range: "range", templateContent: "templateContent",
  }),
  // Ember: tracked properties + Glimmer components; services/routing
  // are DI/container concepts with no hooks equivalent (unmapped T2).
  M("ember", "typescript", ["@ember/component", "@glimmer/tracking", "@ember/routing/route"], {
    component: "Component", state: "tracked", action: "action",
    route: "Route", service: "service", inject: "inject",
    modifier: "modifier", helper: "helper", owner: "getOwner",
    setOwner: "setOwner", destroy: "destroy", memo: "cached",
    trackedArray: "trackedArray", trackedObject: "trackedObject",
    registerDestructor: "registerDestructor",
  }),
  // Mithril: hyperscript m() + mount/route; no component class.
  M("mithril", "typescript", ["mithril"], {
    element: "m", mount: "m.mount", route: "m.route",
    request: "m.request", redraw: "m.redraw", trust: "m.trust",
    link: "m.route.Link", parseQueryString: "m.parseQueryString",
    buildQueryString: "m.buildQueryString", parsePathname: "m.parsePathname",
    buildPathname: "m.buildPathname", censor: "m.censor", fragment: "m.fragment",
  }),
  // Inferno: React-like VNode API; hooks live in inferno-hooks, so no
  // state/effect concept here (react useState -> inferno unmapped T1).
  M("inferno", "typescript", ["inferno"], {
    element: "createVNode", component: "Component", fragment: "Fragment",
    mount: "render", clone: "cloneVNode", textNode: "createTextVNode",
    link: "linkEvent",
    createFragment: "createFragment", createComponentVNode: "createComponentVNode",
    normalizeProps: "normalizeProps", directClone: "directClone",
  }),
  // Stencil: web-component compiler; decorators are the API surface,
  // shadow DOM / lazy loading have no hooks counterpart (T2 notes).
  M("stencil", "typescript", ["@stencil/core"], {
    component: "Component", state: "State", props: "Prop",
    element: "h", emits: "Event", watch: "Watch", method: "Method",
    listen: "Listen", host: "Host",
    elementDecorator: "Element", forceUpdate: "forceUpdate",
    elementRef: "getElement", renderingRef: "getRenderingRef",
    setMode: "setMode", build: "Build", env: "Env",
    writeTask: "writeTask", readTask: "readTask",
  }),
], {
  state: "T1 lifecycle/state: hook vs signal vs rune vs tracked semantics differ (deps, tracking, run-once); rename only, review reactivity",
  effect: "T1 lifecycle: effect timing/cleanup differ per framework; deps arrays and tracking scopes are not translated",
  mount: "T1 lifecycle: mount hooks fire at different phases (SSR, hydration); ordering not preserved by rename",
  unmount: "T1 lifecycle: cleanup/unmount semantics differ; subscriptions must be re-checked by hand",
  contextUse: "T1 context: provider scoping and default values differ; missing-provider behaviour is not equivalent",
  suspense: "T1 suspense: fallback/boundary semantics differ; data-fetching integration is not translated",
  element: "T1 element creation: JSX/hyperscript/template semantics differ; children/props shapes not translated",
  component: "T1 component model: class/function/web-component lifecycles differ",
  resource: "T2 resource: async resource models differ fundamentally; manual rewrite of fetching/caching required",
  fragment: "T1 fragment: keying and DOM-node identity differ per framework",
  render: "T2 render root: mount/hydration ownership differs fundamentally; manual rewrite of bootstrap required",
  clone: "T1 clone element: prop merging and key/ref handling differ per framework",
  props: "T1 props: declaration, defaults and mutability (input vs @Prop) differ; attribute reflection is not translated",
  emits: "T1 emits: event naming, bubbling/composed flags and payload shape differ per framework",
  ref: "T1 ref: callback vs object vs template ref timing differs per framework",
  textNode: "T2 text node: VNode construction is Inferno-specific; manual rewrite required",
  link: "T2 linkEvent: event-handler data binding is Inferno-specific; manual rewrite required",
  watch: "T2 watch decorator: property-watch timing is Stencil-specific; manual rewrite required",
  method: "T2 method decorator: public element method exposure is Stencil-specific; manual rewrite required",
  listen: "T2 listen decorator: host event listening options are Stencil-specific; manual rewrite required",
  host: "T2 Host element: shadow-DOM host rendering is Stencil-specific; manual rewrite required",
  beforeUpdate: "T1 lifecycle: before-update hooks fire at different phases and cannot all veto rendering",
  bootstrap: "T2 bootstrap: root creation/mount/hydration ownership and argument shapes differ fundamentally; manual rewrite of startup required",
  cleanupScope: "T2 cleanup scope: effect-scope disposal vs injected DestroyRef registration differ fundamentally; manual rewrite required",
  contextCreate: "T1 context: creation vs provide/setContext/InjectionToken registration differ; provider placement must be re-checked",
  deferred: "T1 deferred value: scheduling priority and staleness windows differ per framework",
  errorCapture: "T2 error capture: error boundary vs capture hook vs global ErrorHandler differ fundamentally; manual rewrite of fallback/recovery required",
  id: "T1 id generation: SSR hydration stability and prefix rules differ per framework",
  imperative: "T1 imperative handle: exposed instance shape and timing differ (defineExpose vs useImperativeHandle)",
  lazy: "T1 lazy component: loading fallback, error handling and prefetch semantics differ",
  memo: "T1 memo/computed: dependency tracking (deps array vs reactive reads vs runes) is not translated",
  mergeProps: "T1 merge props: class/style/event-handler merging rules differ per framework",
  owner: "T2 owner: reactive ownership/disposal tree is framework-specific; manual rewrite required",
  portal: "T1 portal/teleport: target resolution, event bubbling through the tree and SSR behaviour differ",
  route: "T2 route: router registration models differ fundamentally; manual rewrite of routing required",
  slots: "T1 slots/snippets/children: scoped-slot props, fallback content and invocation timing differ",
  startTransition: "T1 transition: concurrent rendering vs solid transition scheduling differ; pending-state handling must be re-checked",
  store: "T2 store: store shape, subscription and mutation rules differ fundamentally; manual rewrite required",
  tick: "T1 tick/nextTick: flush timing relative to DOM updates differs per framework",
  twoWay: "T1 two-way binding: modelValue/update events vs $bindable vs signal model() write-back semantics differ",
  untrack: "T1 untrack: which reads are excluded from tracking differs per reactivity system",
  update: "T1 update lifecycle: OnChanges/afterUpdate/onUpdated payloads and timing differ",
  actionState: "T2 useActionState: React form-action state has no name-level equivalent; manual rewrite required",
  optimistic: "T2 useOptimistic: optimistic update/rollback model is React-specific; manual rewrite required",
  useHook: "T2 use(): promise/context unwrapping in render is React-specific; manual rewrite required",
  cacheFn: "T2 cache(): React server cache memoization has no client-framework equivalent; manual rewrite required",
  keepAlive: "T2 KeepAlive: component instance caching/activation is Vue-specific; manual rewrite required",
  transitionComponent: "T2 Transition: enter/leave class lifecycle is Vue-specific; manual rewrite of animations required",
  transitionGroup: "T2 TransitionGroup: list move animations are Vue-specific; manual rewrite required",
  activated: "T2 onActivated: KeepAlive activation lifecycle is Vue-specific; manual rewrite required",
  deactivated: "T2 onDeactivated: KeepAlive deactivation lifecycle is Vue-specific; manual rewrite required",
  attrs: "T2 useAttrs: fallthrough attribute handling is Vue-specific; manual rewrite required",
  optionsMacro: "T2 defineOptions: SFC compiler macro has no runtime equivalent; manual rewrite required",
  defaultsMacro: "T2 withDefaults: SFC props-defaults macro has no runtime equivalent; manual rewrite required",
  derivedBy: "T2 $derived.by: multi-statement derived rune; rewrite as computed/memo getter by hand",
  effectRoot: "T2 $effect.root: detached effect ownership is Svelte-specific; manual rewrite required",
  snapshot: "T2 $state.snapshot: deep proxy snapshot is Svelte-specific; manual rewrite required",
  changeDetection: "T2 ChangeDetectionStrategy: Angular change-detection modes have no hooks/signals equivalent; manual rewrite required",
  requiredInput: "T1 required input: missing-input error timing differs; rename only, check requiredness by hand",
  requiredModel: "T1 required model: two-way required binding errors differ per framework",
  serverFn: "T2 server$(): Qwik RPC boundary/serialization is framework-specific; manual rewrite required",
  dollar: "T2 $(): Qwik lazy-loading boundary is framework-specific; manual rewrite required",
  noSerialize: "T2 noSerialize: Qwik resumability opt-out is framework-specific; manual rewrite required",
  customElement: "T2 customElement: web-component registration/shadow DOM has no component-framework equivalent; manual rewrite required",
  dispatch: "T2 createEventDispatcher: Svelte legacy event dispatch; rewrite as callback props/emits by hand",
  reactive: "T1 reactive: deep proxy reactivity vs signal/store semantics differ; nested mutation tracking must be re-checked",
  readonly: "T1 readonly: deep vs shallow read-only enforcement differs per framework",
  shallow: "T1 shallowRef: trigger-on-replace-only semantics differ from other shallow primitives",
  trigger: "T1 triggerRef: manual effect triggering has no direct equivalent elsewhere",
  callback: "T1 useCallback: referential-stability guarantees differ; most frameworks need no callback memoization",
  reducer: "T2 useReducer: dispatch/action model has no direct equivalent in signal/rune frameworks; manual rewrite required",
  transition: "T2 useTransition: concurrent transition pending state is React-specific; manual rewrite required",
  externalStore: "T2 useSyncExternalStore: external-store subscription/tearing model is React-specific; manual rewrite required",
  layoutEffect: "T1 layout effect: pre-paint timing guarantees differ per framework",
  insertionEffect: "T2 useInsertionEffect: CSS-in-JS insertion timing is React-specific; manual rewrite required",
  forwardRef: "T1 forwardRef: ref-as-prop in React 19 vs exposed instance elsewhere; check ref shape by hand",
  strict: "T2 StrictMode: double-render/effect checks are React-specific; no equivalent to rename to",
  memoComponent: "T1 memo component: props-comparison bailout semantics differ per framework",
  debugValue: "T1 useDebugValue: devtools-only label; no runtime equivalent elsewhere",
  childrenList: "T1 Children utilities: opaque children traversal differs from slots/snippets",
  validElement: "T1 isValidElement: element-shape check is VNode-model specific",
  flush: "T2 flushSync: synchronous render flushing is React-DOM-specific; manual rewrite required",
  hydrateRoot: "T2 hydrateRoot: hydration mismatch recovery differs fundamentally; manual rewrite of bootstrap required",
  toRef: "T1 toRef: property-to-ref syncing semantics differ per reactivity system",
  toRefs: "T1 toRefs: destructured reactivity preservation is Vue-specific in shape",
  unref: "T1 unref: ref unwrapping vs signal getter call differ",
  isRef: "T1 isRef: ref brand check has no signal equivalent",
  markRaw: "T2 markRaw: opting out of proxy reactivity is Vue-specific; manual rewrite required",
  toRaw: "T2 toRaw: proxy-to-raw escape is Vue-specific; manual rewrite required",
  shallowReactive: "T1 shallowReactive: shallow proxy tracking differs from signal stores",
  customRef: "T2 customRef: manual track/trigger control is Vue-specific; manual rewrite required",
  effectScope: "T2 effectScope: grouped effect disposal is Vue-specific; manual rewrite required",
  currentInstance: "T2 getCurrentInstance: instance access is Vue-internal; manual rewrite required",
  resolveComponent: "T2 resolveComponent: runtime component resolution is Vue-specific; manual rewrite required",
  viewChild: "T1 viewChild: query timing/static-vs-dynamic resolution differs per framework",
  contentChild: "T1 contentChild: projected-content query timing differs per framework",
  viewChildren: "T1 viewChildren: query-list change notification differs per framework",
  contentChildren: "T1 contentChildren: projected query-list semantics differ per framework",
  injectable: "T2 Injectable: Angular DI provider registration has no hooks equivalent; manual rewrite required",
  module: "T2 NgModule: module/provider scoping is Angular-specific; manual rewrite required",
  directive: "T2 Directive: attribute/structural directive model is Angular-specific; manual rewrite required",
  pipe: "T2 Pipe: template pipe purity/change-detection semantics are Angular-specific; manual rewrite required",
  hostListener: "T2 HostListener: host event binding options are Angular-specific; manual rewrite required",
  hostBinding: "T2 HostBinding: host property/attribute binding is Angular-specific; manual rewrite required",
  linked: "T1 linkedSignal: writable derived state reset semantics differ per framework",
  show: "T2 Show: Solid conditional control-flow component; rewrite as conditional rendering by hand",
  each: "T2 For: Solid keyed list control flow; rewrite as list rendering with explicit keys by hand",
  selector: "T2 createSelector: Solid selection tracking is framework-specific; manual rewrite required",
  batch: "T1 batch: update batching/flush timing differs per framework",
  readable: "T2 readable store: Svelte store start/stop notifier contract has no direct equivalent; manual rewrite required",
  query: "T2 query decorator: Lit shadow-DOM element query is web-component-specific; manual rewrite required",
  queryAll: "T2 queryAll decorator: Lit shadow-DOM query is web-component-specific; manual rewrite required",
  style: "T2 css template: Lit scoped styles/shadow DOM have no component-framework equivalent; manual rewrite required",
  unsafeHtml: "T2 unsafeHTML: raw HTML injection directive; sanitization must be re-reviewed by hand",
  action: "T2 action: Ember action/modifier semantics are framework-specific; manual rewrite required",
  service: "T2 service: Ember DI service lookup has no hooks equivalent; manual rewrite required",
  inject: "T1 inject: DI lookup timing and missing-provider behaviour differ",
  redraw: "T2 m.redraw: Mithril manual redraw scheduling has no reactive equivalent; manual rewrite required",
  trust: "T2 m.trust: raw HTML trust is Mithril-specific; sanitization must be re-reviewed by hand",
  request: "T1 request: built-in XHR helper vs fetch/library call; error/abort semantics differ",
  options: "T2 options: Preact global options hooks are framework-specific; manual rewrite required",
  hydrate: "T2 hydrate: hydration ownership/mismatch handling differs fundamentally; manual rewrite required",
  unmountApp: "T2 unmount: root teardown semantics differ fundamentally; manual rewrite required",
  inspect: "T1 inspect: dev-only reactivity tracing; no production equivalent",
  allContexts: "T2 getAllContexts: context map access is Svelte-specific; manual rewrite required",
  hasContext: "T1 hasContext: context presence check vs provider-default semantics differ",
  rawSnippet: "T2 createRawSnippet: raw snippet construction is Svelte-specific; manual rewrite required",
  transitionFn: "T2 transition function: Svelte transition directives have no component-framework equivalent; manual rewrite required",
  animate: "T2 flip animate: Svelte FLIP list animation is framework-specific; manual rewrite required",
  tween: "T2 Tween: Svelte motion values differ from animation-library springs; manual rewrite required",
  springMotion: "T2 Spring: Svelte spring motion physics differ per library; manual rewrite required",
  afterRender: "T2 afterRenderEffect: Angular render-phase scheduling is framework-specific; manual rewrite required",
  afterNextRender: "T2 afterNextRender: Angular render-phase scheduling is framework-specific; manual rewrite required",
  runInInjectionContext: "T2 runInInjectionContext: Angular injection-context rules are framework-specific; manual rewrite required",
  attribute: "T2 Attribute decorator: static attribute injection is Angular-specific; manual rewrite required",
  self: "T2 Self decorator: DI resolution modifier is Angular-specific; manual rewrite required",
  optional: "T2 Optional decorator: DI resolution modifier is Angular-specific; manual rewrite required",
  skipSelf: "T2 SkipSelf decorator: DI resolution modifier is Angular-specific; manual rewrite required",
  computedEffect: "T2 createComputed: Solid pre-render computation timing is framework-specific; manual rewrite required",
  renderEffect: "T2 createRenderEffect: Solid render-phase effect timing is framework-specific; manual rewrite required",
  onHelper: "T1 on: explicit dependency deferral semantics differ per framework",
  splitProps: "T1 splitProps: reactive props splitting vs destructuring differs; reactivity loss must be checked",
  indexList: "T2 Index: Solid index-keyed list semantics differ from keyed lists; manual rewrite required",
  switchComp: "T2 Switch: Solid control-flow component; rewrite as conditional rendering by hand",
  matchComp: "T2 Match: Solid control-flow component; rewrite as conditional rendering by hand",
  dynamic: "T2 Dynamic: Solid dynamic component rendering; rewrite by hand with explicit component selection",
  mutableStore: "T2 createMutable: Solid mutable proxy store differs from immutable stores; manual rewrite required",
  reconcile: "T2 reconcile: Solid store diffing semantics are framework-specific; manual rewrite required",
  produce: "T1 produce: draft mutation recipes differ per store library",
  reaction: "T2 createReaction: Solid manual tracking control is framework-specific; manual rewrite required",
  runWithOwner: "T2 runWithOwner: Solid ownership restoration is framework-specific; manual rewrite required",
  from: "T2 from: Solid observable-to-signal bridge; manual rewrite of subscription lifecycle required",
  observable: "T2 observable: Solid signal-to-observable bridge; manual rewrite required",
  mapArray: "T2 mapArray: Solid list mapping/memoization is framework-specific; manual rewrite required",
  indexArray: "T2 indexArray: Solid index list mapping is framework-specific; manual rewrite required",
  slotComp: "T2 Slot: Qwik projection/resumability semantics are framework-specific; manual rewrite required",
  styles: "T2 useStyles$: Qwik scoped style loading is framework-specific; manual rewrite required",
  stylesScoped: "T2 useStylesScoped$: Qwik scoped style loading is framework-specific; manual rewrite required",
  onDocument: "T2 useOnDocument: Qwik resumable event registration is framework-specific; manual rewrite required",
  onWindow: "T2 useOnWindow: Qwik resumable event registration is framework-specific; manual rewrite required",
  syncFn: "T2 sync$: Qwik synchronous event handler boundary is framework-specific; manual rewrite required",
  modifier: "T2 modifier: Ember element modifier lifecycle is framework-specific; manual rewrite required",
  helper: "T2 helper: Ember template helper semantics are framework-specific; manual rewrite required",
  setOwner: "T2 setOwner: Ember owner assignment is framework-specific; manual rewrite required",
  destroy: "T2 destroy: Ember destroyable lifecycle is framework-specific; manual rewrite required",
  trackedArray: "T2 trackedArray: Ember reactive collection semantics are framework-specific; manual rewrite required",
  trackedObject: "T2 trackedObject: Ember reactive object semantics are framework-specific; manual rewrite required",
  registerDestructor: "T2 registerDestructor: Ember destroyable registration is framework-specific; manual rewrite required",
  elementDecorator: "T2 Element decorator: Stencil host element access is web-component-specific; manual rewrite required",
  forceUpdate: "T2 forceUpdate: Stencil re-render forcing has no reactive equivalent; manual rewrite required",
  elementRef: "T2 getElement: Stencil host element access is web-component-specific; manual rewrite required",
});

// Meta-frameworks. Subpath imports (next/link, $app/navigation, ...)
// collapse to the primary import on rewrite; that loss is the fw/import
// T1 entry. Loader/data shapes differ per framework, names only.
defineGroup("meta", [
  M("next", "typescript", ["next/link", "next/navigation", "next/head", "next/image", "next"], {
    link: "Link", router: "useRouter", params: "useParams",
    pathname: "usePathname", searchParams: "useSearchParams",
    head: "Head", image: "Image", redirect: "redirect",
    notFound: "notFound", loader: "getServerSideProps",
    middleware: "NextResponse", revalidate: "revalidatePath",
    cookies: "cookies", headers: "headers", draft: "draftMode",
  }),
  M("nuxt", "typescript", ["#app", "#components", "vue-router"], {
    link: "NuxtLink", router: "useRouter", route: "useRoute",
    head: "useHead", data: ["useFetch", "useAsyncData"],
    navigate: "navigateTo", image: "NuxtImg", props: "defineProps",
    state: "useState", middleware: "defineNuxtRouteMiddleware",
    plugin: "defineNuxtPlugin", error: "createError",
    runtimeConfig: "useRuntimeConfig", cookie: "useCookie",
  }),
  M("sveltekit", "typescript", ["@sveltejs/kit", "$app/navigation", "$app/state"], {
    navigate: "goto", loader: "load", redirect: "redirect",
    error: "error", props: "props", route: "page",
    middleware: "handle", action: "actions", invalidate: "invalidateAll",
    enhance: "enhance", applyAction: "applyAction",
  }),
  M("remix", "typescript", ["@remix-run/react", "@remix-run/node"], {
    link: "Link", navigate: "useNavigate", params: "useParams",
    loader: "loader", action: "action", redirect: "redirect",
    head: "Meta", form: "Form", data: "useLoaderData",
    error: "useRouteError", fetcher: "useFetcher", defer: "defer",
    cookie: "createCookie", session: "createSession",
  }),
  M("astro", "typescript", ["astro:content", "astro:transitions"], {
    props: "Astro.props", data: "getCollection", redirect: "Astro.redirect",
    params: "Astro.params", url: "Astro.url", glob: "Astro.glob",
    navigate: "navigate", loader: "getStaticPaths",
    middleware: "defineMiddleware", action: "defineAction",
    session: "Astro.session", cookies: "Astro.cookies",
  }),
  M("gatsby", "typescript", ["gatsby", "gatsby-plugin-image"], {
    link: "Link", navigate: "navigate", data: "useStaticQuery",
    image: "GatsbyImage", head: "Head", graphql: "graphql",
    loader: "createPages",
  }),
  M("solidstart", "typescript", ["@solidjs/start", "@solidjs/router"], {
    link: "A", navigate: "useNavigate", params: "useParams",
    route: "useLocation", data: "createAsync", loader: "query",
    action: "action", redirect: "redirect",
    middleware: "createMiddleware", head: "Title",
  }),
], {
  loader: "T1 routing/data: loader execution (server/client, caching, serialization) differs; return shapes not translated",
  middleware: "T1 middleware: edge/server middleware ordering and matcher config differ; review request pipeline by hand",
  redirect: "T1 routing: redirect status/throw-vs-return semantics differ per framework",
  data: "T2 data: data-fetching/cache invalidation models differ; manual rewrite required",
});

// Backend, any host language to any other. Receiver names are the
// conventional ones (app/r/e/c/ctx/res/reply); nest/spring route
// decorators are their own concept, so Get/GetMapping stay unmapped
// against express-style routers instead of faking a route call.
defineGroup("backend", [
  M("express", "", ["express"], {
    factory: "express", get: "app.get", post: "app.post", put: "app.put",
    delete: "app.delete", patch: "app.patch", listen: "app.listen",
    use: "app.use", json: "res.json", redirect: "res.redirect",
    router: "express.Router", static: "express.static",
    all: "app.all", routeChain: "app.route", bodyJson: "express.json",
    bodyUrlencoded: "express.urlencoded", send: "res.send",
    status: "res.status", setHeader: "res.set", cookieSet: "res.cookie",
    cookieClear: "res.clearCookie", params: "req.params", query: "req.query",
    body: "req.body", headers: "req.headers", next: "next",
    renderTemplate: "res.render", session: "req.session", locals: "res.locals",
    download: "res.download", sendFile: "res.sendFile", type: "res.type",
    vary: "res.vary", append: "res.append", cookieGet: "req.cookies",
    hostname: "req.hostname", ip: "req.ip", protocol: "req.protocol",
    secure: "req.secure", xhr: "req.xhr", path: "req.path",
    originalUrl: "req.originalUrl", baseUrl: "req.baseUrl",
    method: "req.method", getHeader: "req.get", accepts: "req.accepts",
    isType: "req.is", fresh: "req.fresh", stale: "req.stale",
    subdomains: "req.subdomains", signedCookies: "req.signedCookies",
  }),
  M("fastify", "", ["fastify"], {
    factory: "fastify", get: "app.get", post: "app.post", put: "app.put",
    delete: "app.delete", patch: "app.patch", listen: "app.listen",
    use: "app.use", json: "reply.send", redirect: "reply.redirect",
    plugin: "app.register", errorHandler: "app.setErrorHandler",
    hook: "app.addHook",
    params: "request.params", query: "request.query", body: "request.body",
    headers: "request.headers", status: "reply.code",
    cookieSet: "reply.setCookie", header: "reply.header",
    sendFile: "reply.sendFile", decorate: "app.decorate",
    addSchema: "app.addSchema", inject: "app.inject", ready: "app.ready",
    close: "app.close", log: "request.log", session: "request.session",
    hijack: "reply.hijack", callNotFound: "reply.callNotFound",
    getHeader: "reply.getHeader", hasHeader: "reply.hasHeader",
    removeHeader: "reply.removeHeader", trailer: "reply.trailer",
    raw: "request.raw", id: "request.id", ip: "request.ip",
    hostname: "request.hostname", protocol: "request.protocol",
    url: "request.url", method: "request.method", routeOptions: "request.routeOptions",
    context: "request.context", server: "request.server",
    setNotFoundHandler: "app.setNotFoundHandler",
    setValidatorCompiler: "app.setValidatorCompiler",
    setSerializerCompiler: "app.setSerializerCompiler",
    addContentTypeParser: "app.addContentTypeParser",  after: "app.after", printRoutes: "app.printRoutes",
  }),
  M("koa", "", ["koa"], {
    factory: "Koa", listen: "app.listen", use: "app.use",
    json: "ctx.body", redirect: "ctx.redirect", router: "Router",
    errorHandler: "app.on", static: "serve",
    params: "ctx.params", query: "ctx.query", body: "ctx.request.body",
    headers: "ctx.headers", status: "ctx.status", cookieSet: "ctx.cookies.set",
    cookieGet: "ctx.cookies.get", next: "next", session: "ctx.session",
    throwError: "ctx.throw", assert: "ctx.assert", state: "ctx.state",
    setHeader: "ctx.set", type: "ctx.type", attachment: "ctx.attachment",  isType: "ctx.is", accepts: "ctx.accepts",
    fresh: "ctx.fresh", stale: "ctx.stale", method: "ctx.method",
    url: "ctx.url", origin: "ctx.origin", href: "ctx.href",
    path: "ctx.path", querystring: "ctx.querystring", host: "ctx.host",
    hostname: "ctx.hostname", protocol: "ctx.protocol", secure: "ctx.secure",
    ip: "ctx.ip", ips: "ctx.ips", subdomains: "ctx.subdomains",
    request: "ctx.request", response: "ctx.response", app: "ctx.app",
    req: "ctx.req", res: "ctx.res", originalUrl: "ctx.originalUrl",
    length: "ctx.length", lastModified: "ctx.lastModified", etag: "ctx.etag",
  }),
  M("hono", "", ["hono", "hono/cookie", "hono/http-exception"], {
    factory: "Hono", get: "app.get", post: "app.post", put: "app.put",
    delete: "app.delete", patch: "app.patch", listen: "serve",
    use: "app.use", json: "c.json", redirect: "c.redirect",
    router: "app.route", cors: "cors", static: "serveStatic",
    errorHandler: "app.onError", validator: "validator",
    params: "c.req.param", query: "c.req.query", body: "c.req.json",
    headers: "c.req.header", status: "c.status", send: "c.text",
    cookieSet: "setCookie", cookieGet: "getCookie",
    cookieDelete: "deleteCookie", signedCookie: "setSignedCookie",
    next: "next", httpError: "HTTPException", header: "c.header",
    notFoundHandler: "app.notFound", mount: "app.mount",
    basePath: "app.basePath", env: "c.env", html: "c.html",
    bodyRaw: "c.body", req: "c.req", res: "c.res", set: "c.set", getContext: "c.get",
    executionCtx: "c.executionCtx", event: "c.event", finalized: "c.finalized",
    error: "c.error", notFound: "c.notFound", newResponse: "c.newResponse",
    queries: "c.req.queries", queryParse: "c.req.parseBody",
    rawRequest: "c.req.raw", path: "c.req.path", url: "c.req.url",
    method: "c.req.method", routePath: "c.req.routePath",
    matchedRoutes: "c.req.matchedRoutes",
    logger: "logger",
  }),
  M("nestjs", "", ["@nestjs/common", "@nestjs/core"], {
    factory: "NestFactory", listen: "app.listen", use: "app.use",
    routeGet: "Get", routePost: "Post", routePut: "Put",
    routeDelete: "Delete", routePatch: "Patch",
    json: "res.json", redirect: "res.redirect",
    router: "RouterModule", guard: "UseGuards",
    interceptor: "UseInterceptors", pipe: "UsePipes",
    errorHandler: "ExceptionFilter", module: "Module",
    injectable: "Injectable", controller: "Controller",
    bindPath: "Param", bindQuery: "Query", bindBody: "Body",
    bindHeader: "Headers", bindCookie: "Cookies", bindSession: "Session",
    bindReq: "Req", bindRes: "Res", bindNext: "Next", bindIp: "Ip",
    bindHostParam: "HostParam", httpCode: "HttpCode", status: "HttpStatus",
    httpError: "HttpException", notFound: "NotFoundException",
    renderTemplate: "Render", headerDecorator: "Header",
    redirectDecorator: "Redirect", sse: "Sse", wsGateway: "WebSocketGateway",
    setGlobalPrefix: "app.setGlobalPrefix", enableCors: "app.enableCors",
    useGlobalPipes: "app.useGlobalPipes", useGlobalGuards: "app.useGlobalGuards",
    useGlobalFilters: "app.useGlobalFilters",
    useGlobalInterceptors: "app.useGlobalInterceptors",
    createMicroservice: "NestFactory.createMicroservice",
    badRequest: "BadRequestException", unauthorized: "UnauthorizedException",
    forbidden: "ForbiddenException", conflict: "ConflictException",
    unprocessable: "UnprocessableEntityException",
    internalError: "InternalServerErrorException",
    validationPipe: "ValidationPipe", parseIntPipe: "ParseIntPipe",
    parseBoolPipe: "ParseBoolPipe", parseArrayPipe: "ParseArrayPipe",
    parseUuidPipe: "ParseUUIDPipe", defaultValuePipe: "DefaultValuePipe",
    applyDecorators: "applyDecorators", setMetadata: "SetMetadata",
    createParamDecorator: "createParamDecorator", global: "Global",
    optional: "Optional", catchDecorator: "Catch", bind: "Bind",
    dependencies: "Dependencies", versionDecorator: "Version", all: "All",
    head: "Head", options: "Options", search: "Search",
    logger: "Logger",
  }),
  M("fastapi", "", ["fastapi"], {
    factory: "FastAPI", get: "app.get", post: "app.post", put: "app.put",
    delete: "app.delete", patch: "app.patch", listen: "uvicorn.run",
    use: "app.add_middleware", redirect: "RedirectResponse",
    router: "APIRouter", errorHandler: "app.add_exception_handler",
    depends: "Depends", background: "BackgroundTasks",
    static: "StaticFiles", cors: "CORSMiddleware",
    bindPath: "Path", bindQuery: "Query", bindBody: "Body",
    bindHeader: "Header", bindCookie: "Cookie", bindForm: "Form",
    bindFile: "File", upload: "UploadFile", httpError: "HTTPException",
    status: "status", requestClass: "Request", responseClass: "Response",
    security: "Security", oauth2: "OAuth2PasswordBearer",
    includeRouter: "app.include_router", middlewareDecorator: "app.middleware",
    exceptionDecorator: "app.exception_handler",
    params: "request.path_params", query: "request.query_params",
    body: "request.json", headers: "request.headers", send: "PlainTextResponse",
    html: "HTMLResponse", fileResponse: "FileResponse",
    streaming: "StreamingResponse", urlFor: "request.url_for",
    cookieSet: "response.set_cookie", session: "request.session",
    websocketClass: "WebSocket", websocketRoute: "app.websocket",
    apiRoute: "app.api_route", onEvent: "app.on_event", 
    openapi: "app.openapi", setup: "app.setup", urlPathFor: "app.url_path_for",
    formData: "request.form", streamBody: "request.stream",
    cookies: "request.cookies", client: "request.client", url: "request.url",
    baseUrl: "request.base_url", method: "request.method",
    state: "request.state", scope: "request.scope",
    logger: "logging.getLogger",
  }),
  M("flask", "", ["flask"], {
    factory: "Flask", get: ["app.get", "app.route"], post: "app.post",
    put: "app.put", delete: "app.delete", patch: "app.patch",
    listen: "app.run", use: "app.before_request", json: "jsonify",
    redirect: "redirect", router: "Blueprint",
    errorHandler: "app.errorhandler", static: "send_from_directory",
    cors: "CORS", session: "session",
    params: "request.view_args", query: "request.args",
    body: "request.get_json", headers: "request.headers",
    httpError: "abort", urlFor: "url_for", renderTemplate: "render_template",
    send: "make_response", cookieSet: "response.set_cookie",
    requestProxy: "request", gProxy: "g", currentApp: "current_app",
    afterRequest: "app.after_request", teardown: "app.teardown_appcontext",
    registerBlueprint: "app.register_blueprint", cliCommand: "app.cli.command",
    flash: "flash", getFlashed: "get_flashed_messages", sendFile: "send_file",
    streamWithContext: "stream_with_context", copyContext: "copy_current_request_context",
    hasRequestContext: "has_request_context", hasAppContext: "has_app_context",
    getTemplate: "get_template_attribute", renderTemplateString: "render_template_string",
    afterThisRequest: "after_this_request", appcontextPushed: "appcontext_pushed",
    requestStarted: "request_started", requestFinished: "request_finished",
    gotRequestException: "got_request_exception", templateRendered: "template_rendered",
    messageFlashed: "message_flashed", beforeRenderTemplate: "before_render_template",
    logger: "app.logger",
  }),
  M("django", "", ["django.http", "django.shortcuts", "django.urls", "django.views.decorators.http", "django.views.decorators.csrf", "django.contrib.auth.decorators", "django.views.generic"], {
    json: "JsonResponse", response: "HttpResponse", route: "path",
    redirect: "redirect", router: "include",
    errorHandler: "handler500", static: "static",
    middleware: "MiddlewareMixin", guard: "login_required",
    query: "request.GET", body: "request.body", headers: "request.headers",
    session: "request.session", cookieSet: "response.set_cookie",
    httpError: "Http404", notFound: "get_object_or_404", urlFor: "reverse",
    renderTemplate: "render", csrfExempt: "csrf_exempt",
    requireGet: "require_GET", requirePost: "require_POST",
    requireHttpMethods: "require_http_methods", classView: "View",
    templateView: "TemplateView", listView: "ListView",
    detailView: "DetailView", createView: "CreateView",
    updateView: "UpdateView", deleteView: "DeleteView",
    formView: "FormView", settings: "settings", messages: "messages",
    atomic: "transaction.atomic", rePath: "re_path", reverseLazy: "reverse_lazy",
    resolve: "resolve", getResolver: "get_resolver", clearUrlCaches: "clear_url_caches",
    setUrlconf: "set_urlconf", getUrlconf: "get_urlconf",
    permissionRequired: "permission_required", userPassesTest: "user_passes_test",
    staffMemberRequired: "staff_member_required", csrfProtect: "csrf_protect",
    ensureCsrfCookie: "ensure_csrf_cookie", requiresCsrfToken: "requires_csrf_token",
    sensitivePostParameters: "sensitive_post_parameters",
    sensitiveVariables: "sensitive_variables", cacheControl: "cache_control",
    neverCache: "never_cache", cachePage: "cache_page", varyOnCookie: "vary_on_cookie",
    varyOnHeaders: "vary_on_headers", gzipPage: "gzip_page",
    condition: "condition", etag: "etag", lastModified: "last_modified",
    xframeOptionsExempt: "xframe_options_exempt",
    xframeOptionsSameorigin: "xframe_options_sameorigin",
    xframeOptionsDeny: "xframe_options_deny",
    logger: "logging.getLogger",
  }),
  M("gin", "", ["github.com/gin-gonic/gin", "github.com/gin-contrib/cors", "github.com/gin-contrib/sessions"], {
    factory: ["gin.Default", "gin.New"], get: "r.GET", post: "r.POST",
    put: "r.PUT", delete: "r.DELETE", patch: "r.PATCH", listen: "r.Run",
    use: "r.Use", json: "c.JSON", redirect: "c.Redirect",
    router: "r.Group", static: "r.Static", cors: "cors.Default",
    errorHandler: "gin.Recovery", binding: "c.ShouldBindJSON",
    params: "c.Param", query: "c.Query", headers: "c.GetHeader",
    status: "c.Status", send: "c.String", cookieSet: "c.SetCookie",
    cookieGet: "c.Cookie", next: "c.Next", httpError: "c.AbortWithStatusJSON",
    abort: "c.Abort", setContext: "c.Set", getContext: "c.Get",
    mustGet: "c.MustGet", fullPath: "c.FullPath", clientIP: "c.ClientIP",
    session: "sessions.Default", html: "c.HTML", xml: "c.XML",
    yaml: "c.YAML", protoBuf: "c.ProtoBuf", file: "c.File", data: "c.Data",
    header: "c.Header", postForm: "c.PostForm", formFile: "c.FormFile",
    multipartForm: "c.MultipartForm", bindQuery: "c.ShouldBindQuery",
    bindUri: "c.ShouldBindUri", bindHeader: "c.ShouldBindHeader",
    noRoute: "r.NoRoute", noMethod: "r.NoMethod", handle: "r.Handle",
    any: "r.Any", bind: "c.Bind", bindJSON: "c.BindJSON",
    shouldBind: "c.ShouldBind", shouldBindWith: "c.ShouldBindWith",
    mustBindWith: "c.MustBindWith", getQuery: "c.GetQuery",
    defaultQuery: "c.DefaultQuery", queryMap: "c.QueryMap",
    postFormMap: "c.PostFormMap", getPostForm: "c.GetPostForm",
    defaultPostForm: "c.DefaultPostForm", 
    contentType: "c.ContentType", isWebsocket: "c.IsWebsocket",
    request: "c.Request", writer: "c.Writer", keys: "c.Keys",
    errors: "c.Errors", accepted: "c.Accepted", negotiate: "c.Negotiate",
    setAccepted: "c.SetAccepted", render: "c.Render", indentedJSON: "c.IndentedJSON",
    secureJSON: "c.SecureJSON", jsonp: "c.JSONP", asciiJSON: "c.AsciiJSON",
    pureJSON: "c.PureJSON", toml: "c.TOML", fileAttachment: "c.FileAttachment",
    saveUploadedFile: "c.SaveUploadedFile", stream: "c.Stream",
    ssevent: "c.SSEvent", abortWithStatus: "c.AbortWithStatus",
    abortWithError: "c.AbortWithError", error: "c.Error",  handler: "c.Handler", handlerName: "c.HandlerName",
    handlerNames: "c.HandlerNames", copy: "c.Copy", reset: "c.Reset",
    logger: "gin.Logger",
  }),
  M("echo", "", ["github.com/labstack/echo/v4", "github.com/labstack/echo/v4/middleware"], {
    factory: "echo.New", get: "e.GET", post: "e.POST", put: "e.PUT",
    delete: "e.DELETE", patch: "e.PATCH", listen: "e.Start",
    use: "e.Use", json: "c.JSON", redirect: "c.Redirect",
    router: "e.Group", static: "e.Static", cors: "middleware.CORS",
    errorHandler: "e.HTTPErrorHandler", binding: "c.Bind",
    params: "c.Param", query: "c.QueryParam", headers: "c.Request.Header",
    send: "c.String", cookieSet: "c.SetCookie", cookieGet: "c.Cookie",
    next: "next", httpError: "NewHTTPError", validate: "c.Validate",
    render: "c.Render", html: "c.HTML", xml: "c.XML", file: "c.File",
    attachment: "c.Attachment", stream: "c.Stream", noContent: "c.NoContent",
    formValue: "c.FormValue", formFile: "c.FormFile",
    multipartForm: "c.MultipartForm", realIP: "c.RealIP", path: "c.Path",
    setContext: "c.Set", getContext: "c.Get", logger: "c.Logger",
    pre: "e.Pre", any: "e.Any", match: "e.Match", fileRoute: "e.File",
    startTLS: "e.StartTLS", shutdown: "e.Shutdown", queryParams: "c.QueryParams",
    queryString: "c.QueryString", paramNames: "c.ParamNames",
    paramValues: "c.ParamValues", request: "c.Request", response: "c.Response",
    echo: "c.Echo", handler: "c.Handler", 
    htmlBlob: "c.HTMLBlob", xmlBlob: "c.XMLBlob", jsonBlob: "c.JSONBlob",
    jsonPretty: "c.JSONPretty", jsonp: "c.JSONP", jsonpBlob: "c.JSONPBlob",
    blob: "c.Blob", inline: "c.Inline", isTLS: "c.IsTLS",
    isWebSocket: "c.IsWebSocket", scheme: "c.Scheme",
    cookies: "c.Cookies", formParams: "c.FormParams",
    setParamNames: "c.SetParamNames", setParamValues: "c.SetParamValues",
    setPath: "c.SetPath", setRequest: "c.SetRequest", setResponse: "c.SetResponse",
  }),
  M("fiber", "", ["github.com/gofiber/fiber/v2", "github.com/gofiber/fiber/v2/middleware/cors"], {
    factory: "fiber.New", get: "app.Get", post: "app.Post", put: "app.Put",
    delete: "app.Delete", patch: "app.Patch", listen: "app.Listen",
    use: "app.Use", json: "c.JSON", redirect: "c.Redirect",
    router: "app.Group", static: "app.Static", cors: "cors.New",
    errorHandler: "app.UseErrorHandler", binding: "c.BodyParser",
    params: "c.Params", query: "c.Query", headers: "c.Get",
    status: "c.SendStatus", send: "c.SendString", cookieSet: "c.Cookie",
    cookieGet: "c.Cookies", next: "c.Next", httpError: "NewError",
    locals: "c.Locals", context: "c.Context", hostname: "c.Hostname",
    ip: "c.IP", method: "c.Method", path: "c.Path", protocol: "c.Protocol",
    subdomains: "c.Subdomains", xhr: "c.XHR", accepts: "c.Accepts",
    format: "c.Format", jsonp: "c.JSONP", xml: "c.XML",
    download: "c.Download", sendFile: "c.SendFile", render: "c.Render",
    bindQuery: "c.QueryParser", bindParams: "c.ParamsParser",
    bindHeader: "c.ReqHeaderParser", shutdown: "app.Shutdown",
    test: "app.Test", route: "app.Route", all: "app.All",
    config: "fiber.Config", ctxType: "Ctx", app: "c.App",
    baseURL: "c.BaseURL", bodyRaw: "c.Body", clearCookie: "c.ClearCookie",
    contentType: "c.Type", formFile: "c.FormFile", formValue: "c.FormValue",
    fresh: "c.Fresh", getRespHeader: "c.GetRespHeader",
    ips: "c.IPs", isProxyTrusted: "c.IsProxyTrusted", links: "c.Links",
    multipartForm: "c.MultipartForm", originalURL: "c.OriginalURL",
    paramsInt: "c.ParamsInt", queries: "c.Queries", range: "c.Range",
    redirectBack: "c.RedirectBack", 
    request: "c.Request", response: "c.Response", routeInfo: "c.Route",
    saveFile: "c.SaveFile",  sendStream: "c.SendStream",
    set: "c.Set", stale: "c.Stale", statusCode: "c.Status",  vary: "c.Vary", write: "c.Write",
    logger: "logger.New",
  }),
  M("chi", "", ["github.com/go-chi/chi/v5", "github.com/go-chi/chi/v5/middleware"], {
    factory: "chi.NewRouter", get: "r.Get", post: "r.Post", put: "r.Put",
    delete: "r.Delete", patch: "r.Patch", listen: "http.ListenAndServe",
    use: "r.Use", redirect: "http.Redirect", router: "r.Mount",
    static: "http.FileServer",
    errorHandler: "middleware.Recoverer", logger: "middleware.Logger",
    params: "chi.URLParam", query: "r.URL.Query", headers: "r.Header.Get",
    send: "w.Write", cookieSet: "http.SetCookie", next: "next.ServeHTTP",
    httpError: "http.Error", routeContext: "chi.RouteContext",
    urlParamFromCtx: "chi.URLParamFromCtx", route: "r.Route",
    group: "r.Group", with: "r.With", method: "r.Method",
    handle: "r.Handle", notFound: "r.NotFound",
    methodNotAllowed: "r.MethodNotAllowed", realIP: "middleware.RealIP",
    requestID: "middleware.RequestID", timeout: "middleware.Timeout",
    throttle: "middleware.Throttle", compress: "middleware.Compress",
    cleanPath: "middleware.CleanPath", stripSlashes: "middleware.StripSlashes",
    heartbeat: "middleware.Heartbeat", profiler: "middleware.Profiler",
    noCache: "middleware.NoCache", setHeader: "middleware.SetHeader",
    basicAuth: "middleware.BasicAuth", allowContentType: "middleware.AllowContentType",
    allowContentEncoding: "middleware.AllowContentEncoding",
    contentCharset: "middleware.ContentCharset", getHead: "middleware.GetHead",
    maybe: "middleware.Maybe", pageRoute: "middleware.PageRoute",
    pathRewrite: "middleware.PathRewrite", 
    requestSize: "middleware.RequestSize", routeHeaders: "middleware.RouteHeaders",
    stripPrefix: "middleware.StripPrefix", suppressNotFound: "middleware.SuppressNotFound",
    urlFormat: "middleware.URLFormat", withValue: "middleware.WithValue",
    wrapResponseWriter: "middleware.WrapResponseWriter",
    newRouteContext: "chi.NewRouteContext", serverBaseContext: "chi.ServerBaseContext",
    registerMethod: "chi.RegisterMethod", walk: "chi.Walk",
  }),
  M("axum", "", ["axum"], {
    factory: "Router", json: "Json", listen: "axum.serve",
    redirect: "Redirect", router: "Router.nest", use: "Router.layer",
    static: "ServeDir", cors: "CorsLayer",
    bindPath: "Path", bindQuery: "Query", stateExtractor: "State",
    formExtractor: "Form", headerMap: "HeaderMap", get: "get", post: "post",
    put: "put", delete: "delete", patch: "patch", merge: "Router.merge",
    fallback: "Router.fallback", methodNotAllowed: "Router.method_not_allowed_fallback",
    routeLayer: "Router.route_layer", withState: "Router.with_state",
    extension: "Extension", middlewareFn: "from_fn", next: "Next",
    intoResponse: "IntoResponse", status: "StatusCode", sse: "Sse",
    websocket: "WebSocketUpgrade", multipart: "Multipart",
    typedHeader: "TypedHeader", connectInfo: "ConnectInfo",
    matchedPath: "MatchedPath", originalUri: "OriginalUri",
    nestedPath: "NestedPath", requestParts: "Parts",
    fromRequestParts: "FromRequestParts", fromRequest: "FromRequest",
    handler: "Handler", handlerWithoutState: "HandlerWithoutState",
    boxed: "Boxed", body: "Body", response: "Response",
    request: "Request", uri: "Uri", method: "Method",
    headerName: "HeaderName", headerValue: "HeaderValue",
    serveListener: "TcpListener", intoMakeService: "Router.into_make_service",
    intoMakeServiceWithConnectInfo: "Router.into_make_service_with_connect_info",
    logger: "TraceLayer",
  }),
  M("actix", "", ["actix_web"], {
    factory: "App", get: "web.get", post: "web.post", put: "web.put",
    delete: "web.delete", patch: "web.patch", json: "web.Json",
    listen: "HttpServer.new", router: "web.scope", use: "App.wrap",
    static: "Files", cors: "Cors", errorHandler: "ErrorHandlers",
    bindPath: "Path", bindQuery: "Query", stateExtractor: "Data",
    formExtractor: "Form", headerMap: "HeaderMap", send: "HttpResponse",
    cookieSet: "Cookie", httpError: "Error", resource: "web.resource",
    route: "web.route", guard: "guard", middlewareFn: "from_fn",
    logger: "Logger", compress: "Compress", normalizePath: "NormalizePath",
    defaultHeaders: "DefaultHeaders", condition: "Condition",
    session: "Session", multipart: "Multipart", payload: "Payload",
    httpRequest: "HttpRequest", responder: "Responder",
    serviceConfig: "ServiceConfig", appData: "App.app_data",
    service: "App.service", routeService: "App.route_service",
    configure: "App.configure", wrapFn: "App.wrap_fn",
    defaultService: "App.default_service", externalResource: "App.external_resource",
    thinData: "ThinData", reqData: "ReqData",
    headerModule: "header", cookieJar: "CookieJar", statusCode: "StatusCode",
    method: "Method", uri: "Uri", version: "Version",
    connectionInfo: "ConnectionInfo", peerAddr: "PeerAddr",  queryConfig: "QueryConfig", formConfig: "FormConfig",
    jsonConfig: "JsonConfig", payloadConfig: "PayloadConfig",
    pathConfig: "PathConfig", 
  }),
  M("rocket", "", ["rocket"], {
    factory: "rocket.build", route: "routes", json: "Json",
    listen: "rocket.launch", redirect: "Redirect",
    router: "rocket.mount", static: "FileServer", cors: "Cors",
    stateExtractor: "State", formExtractor: "Form", cookieJar: "CookieJar",
    status: "Status", flash: "Flash", template: "Template",
    fairing: "Fairing", catchers: "catchers", catcher: "catcher",
    get: "get", post: "post", put: "put", delete: "delete", patch: "patch",
    head: "head", options: "options", ignite: "rocket.ignite",
    custom: "rocket.custom", config: "Config", figment: "Figment",
    request: "Request", response: "Response", outcome: "Outcome",
    fromRequest: "FromRequest", fromParam: "FromParam",
    fromFormField: "FromFormField", fromData: "FromData",
    responder: "Responder", uri: "uri", routeUri: "RouteUri",
    origin: "Origin", absolute: "Absolute", reference: "Reference",
    method: "Method", contentType: "ContentType", header: "Header",
    headerMap: "HeaderMap", accept: "Accept", mediaType: "MediaType",
    localCache: "local_cache", localCacheOnce: "local_cache_once",
    shutdown: "Shutdown", orbit: "Orbit", sentinel: "Sentinel",
    shield: "Shield", adHoc: "AdHoc", fairingInfo: "Info", kind: "Kind",
  }),
  M("warp", "", ["warp"], {
    listen: "warp.serve", route: "warp.path", redirect: "warp.redirect",
    cors: "warp.cors", static: "warp.fs.dir",
    query: "warp.query", header: "warp.header", cookie: "warp.cookie",
    body: "warp.body.json", form: "warp.body.form",
    multipart: "warp.multipart.form", log: "warp.log", trace: "warp.trace",
    rejection: "warp.reject", recover: "recover", boxed: "boxed",
    with: "warp.with", any: "warp.any", method: "warp.method",
    host: "warp.host", addr: "warp.addr", json: "warp.reply.json",
    html: "warp.reply.html", withStatus: "warp.reply.with_status",
    withHeader: "warp.reply.with_header", fsFile: "warp.fs.file",
    get: "warp.get", post: "warp.post", put: "warp.put",
    delete: "warp.delete", patch: "warp.patch", head: "warp.head",
    options: "warp.options", pathEnd: "warp.path.end",
    pathParam: "warp.path.param", pathTail: "warp.path.tail",
    pathFull: "warp.path.full", headerExact: "warp.header.exact",
    headerOptional: "warp.header.optional", cookieOptional: "warp.cookie.optional",
    queryRaw: "warp.query.raw", bodyBytes: "warp.body.bytes",
    bodyStream: "warp.body.stream", bodyContentLengthLimit: "warp.body.content_length_limit",
    bodyAggregate: "warp.body.aggregate", ext: "warp.ext",
    extOptional: "warp.ext.optional", addrRemote: "warp.addr.remote",
    tls: "warp.tls", websocket: "warp.ws", sse: "warp.sse",
    reply: "warp.reply", redirectFound: "warp.redirect.found",
    redirectPermanent: "warp.redirect.permanent",
    redirectSeeOther: "warp.redirect.see_other",
    redirectTemporary: "warp.redirect.temporary",
  }),
  M("rails", "", ["action_controller", "active_record"], {
    json: "render", redirect: "redirect_to", get: "get", post: "post",
    put: "put", delete: "delete", patch: "patch",
    router: "resources", use: "before_action",
    errorHandler: "rescue_from", static: "send_file",
    params: "params", headers: "request.headers", session: "session",
    cookieSet: "cookies", status: "head", flash: "flash", urlFor: "url_for",
    skipBefore: "skip_before_action", aroundAction: "around_action",
    afterAction: "after_action", respondTo: "respond_to", format: "format",
    requestFormat: "request.format",
    authenticateHttp: "authenticate_or_request_with_http_basic",
    csrf: "protect_from_forgery", strongParams: "params.require",
    permit: "params.permit", root: "root", namespace: "namespace",
    memberRoute: "member", collectionRoute: "collection",
    constraints: "constraints", scopeRoute: "scope", draw: "routes.draw",
    sendData: "send_data", expiresIn: "expires_in", freshWhen: "fresh_when",
    stale: "stale", etag: "etag", httpCacheForever: "http_cache_forever",
    request: "request", response: "response", controllerName: "controller_name",
    actionName: "action_name", logger: "logger", helpers: "helpers",
    urlOptions: "default_url_options", forceSsl: "force_ssl",
    contentSecurityPolicy: "content_security_policy",
    permissionsPolicy: "permissions_policy", featurePolicy: "feature_policy",
    rateLimit: "rate_limit", allowBrowser: "allow_browser",
    skipAfter: "skip_after_action", skipAround: "skip_around_action",
    prependBefore: "prepend_before_action", appendBefore: "append_before_action",
    beforeRender: "before_render", renderToString: "render_to_string",
    renderToBody: "render_to_body", viewPaths: "view_paths",
    lookupContext: "lookup_context", variants: "variants",
    locale: "locale", timeZone: "time_zone", currentUser: "current_user",
  }),
  M("laravel", "", ["Illuminate\\Support\\Facades\\Route", "Illuminate\\Http\\Request", "Facades_Route", "Request"], {
    get: "Route.get", post: "Route.post", put: "Route.put",
    delete: "Route.delete", patch: "Route.patch", json: "JsonResponse",
    redirect: "redirect", use: "Route.middleware",
    router: "Route.group", errorHandler: "Handler",
    params: "request.route", query: "request.query", body: "request.all",
    headers: "request.header", session: "session", cookieSet: "Cookie.queue",
    httpError: "abort", notFound: "firstOrFail", urlFor: "route",
    renderTemplate: "view", send: "response", status: "response.status",
    responseJson: "response.json", redirectRoute: "redirect.route",
    back: "back", old: "old", csrf: "csrf_token", methodField: "method_field",
    authCheck: "auth.check", authUser: "auth.user", validate: "request.validate",
    nameRoute: "Route.name", prefix: "Route.prefix", domain: "Route.domain",
    where: "Route.where", fallback: "Route.fallback", resource: "Route.resource",
    apiResource: "Route.apiResource", viewRoute: "Route.view",
    routeRedirect: "Route.redirect", any: "Route.any", match: "Route.match",
    options: "Route.options", currentRoute: "Route.current",
    hasRoute: "Route.has", isRoute: "Route.is", dispatch: "dispatch",
    event: "event", queue: "Queue.push", cache: "Cache.get", config: "config",
    env: "env", appHelper: "app", resolve: "resolve", containerBind: "app.bind",
    singleton: "app.singleton", instance: "app.instance", make: "app.make",
    call: "app.call", tagged: "app.tagged", collect: "collect",
    dataGet: "data_get", dataSet: "data_set", dataFill: "data_fill",
    blank: "blank", filled: "filled", optionalHelper: "optional", rescue: "rescue",
    retry: "retry", tap: "tap", throwIf: "throw_if", throwUnless: "throw_unless",
    transform: "transform", value: "value", with: "with", bcrypt: "bcrypt",
    decrypt: "decrypt", encrypt: "encrypt", infoLog: "info", logger: "logger",
    now: "now", today: "today", trans: "trans", asset: "asset",
    secureAsset: "secure_asset", url: "url", action: "action",
  }),
  M("spring", "", ["org.springframework.boot.SpringApplication",
    "org.springframework.web.bind.annotation.PathVariable",
    "org.springframework.web.bind.annotation.RequestParam",
    "org.springframework.web.bind.annotation.RequestBody",
    "org.springframework.web.bind.annotation.RequestHeader",
    "org.springframework.web.bind.annotation.CookieValue",
    "org.springframework.web.bind.annotation.RestController",
    "org.springframework.http.HttpStatus",
    "org.springframework.web.server.ResponseStatusException",
    "org.springframework.security.access.prepost.PreAuthorize",
    "org.springframework.web.bind.annotation.GetMapping",
    "org.springframework.web.bind.annotation.PostMapping",
    "org.springframework.web.bind.annotation.PutMapping",
    "org.springframework.web.bind.annotation.DeleteMapping",
    "org.springframework.web.bind.annotation.PatchMapping"], {
    factory: "SpringApplication", routeGet: "GetMapping",
    routePost: "PostMapping", routePut: "PutMapping",
    routeDelete: "DeleteMapping", routePatch: "PatchMapping",
    json: "ResponseEntity", redirect: "RedirectView",
    router: "RequestMapping", use: "OncePerRequestFilter",
    errorHandler: "ExceptionHandler", cors: "CrossOrigin",
    controller: "RestController", service: "Service",
    bindPath: "PathVariable", bindQuery: "RequestParam",
    bindBody: "RequestBody", bindHeader: "RequestHeader",
    bindCookie: "CookieValue", bindModel: "ModelAttribute",
    bindSession: "SessionAttribute", bindRequestAttr: "RequestAttribute",
    httpCode: "ResponseStatus", status: "HttpStatus",
    httpError: "ResponseStatusException", guard: "PreAuthorize",
    postAuthorize: "PostAuthorize", secured: "Secured",
    rolesAllowed: "RolesAllowed", validated: "Validated", valid: "Valid",
    plainController: "Controller", repository: "Repository",
    component: "Component", configuration: "Configuration", bean: "Bean",
    autowired: "Autowired", qualifier: "Qualifier", valueAnnotation: "Value",
    profile: "Profile", conditional: "ConditionalOnProperty",
    enableAuto: "EnableAutoConfiguration", springBootApp: "SpringBootApplication",
    runApp: "SpringApplication.run", responseBody: "ResponseBody",
    controllerAdvice: "ControllerAdvice", restControllerAdvice: "RestControllerAdvice",
    initBinder: "InitBinder", sessionAttrs: "SessionAttributes",
    requestPart: "RequestPart", matrixVariable: "MatrixVariable",
    cookieSet: "ResponseCookie",  primary: "Primary", lazy: "Lazy",
    dependsOn: "DependsOn", scopeAnnotation: "Scope", order: "Order",
    eventListener: "EventListener", transactional: "Transactional",
    cacheable: "Cacheable", cacheEvict: "CacheEvict", cachePut: "CachePut",
    scheduled: "Scheduled", async: "Async", enableAsync: "EnableAsync",
    enableScheduling: "EnableScheduling", enableCaching: "EnableCaching",
    configurationProperties: "ConfigurationProperties",
    enableConfigurationProperties: "EnableConfigurationProperties",
    importAnnotation: "Import", componentScan: "ComponentScan",
    propertySource: "PropertySource", testPropertySource: "TestPropertySource",
    logger: "LoggerFactory",
  }),
  M("aspnet", "csharp", ["Microsoft.AspNetCore.Builder", "Microsoft.AspNetCore.Http"], {
    factory: "WebApplication", get: "app.MapGet", post: "app.MapPost",
    put: "app.MapPut", delete: "app.MapDelete", patch: "app.MapPatch",
    listen: "app.Run", use: "app.Use", json: "Results.Json",
    redirect: "Results.Redirect", router: "app.MapGroup",
    static: "app.UseStaticFiles", cors: "app.UseCors",
    errorHandler: "app.UseExceptionHandler",
    params: "request.RouteValues", query: "request.Query",
    body: "request.Body", headers: "request.Headers",
    session: "HttpContext.Session", cookieSet: "response.Cookies.Append",
    status: "Results.StatusCode", send: "Results.Text",
    httpError: "Results.Problem", notFound: "Results.NotFound",
    ok: "Results.Ok", created: "Results.Created", noContent: "Results.NoContent",
    badRequest: "Results.BadRequest", unauthorized: "Results.Unauthorized",
    forbid: "Results.Forbid", file: "Results.File", stream: "Results.Stream",
    content: "Results.Content", bytes: "Results.Bytes",
    mapMethods: "app.MapMethods", mapFallback: "app.MapFallback",
    mapControllers: "app.MapControllers", useRouting: "app.UseRouting",
    useAuth: "app.UseAuthentication", useAuthz: "app.UseAuthorization",
    useHttps: "app.UseHttpsRedirection", createBuilder: "WebApplication.CreateBuilder",
    services: "builder.Services", configuration: "builder.Configuration",
    environment: "builder.Environment", requireAuth: "RequireAuthorization",
    allowAnonymous: "AllowAnonymous", withName: "WithName",
    withTags: "WithTags", produces: "Produces", accepts: "Accepts",
    endpointFilter: "AddEndpointFilter", useAntiforgery: "app.UseAntiforgery",
    mapHub: "app.MapHub", mapRazorPages: "app.MapRazorPages",
    mapBlazorHub: "app.MapBlazorHub", useStaticWebAssets: "app.UseStaticWebAssets",
    useResponseCompression: "app.UseResponseCompression",
    useResponseCaching: "app.UseResponseCaching",
    useSession: "app.UseSession", useCookiePolicy: "app.UseCookiePolicy",
    useForwardedHeaders: "app.UseForwardedHeaders",
    useHttpLogging: "app.UseHttpLogging", useRateLimiter: "app.UseRateLimiter",
    useOutputCache: "app.UseOutputCache", useRequestLocalization: "app.UseRequestLocalization",
    useStatusCodePages: "app.UseStatusCodePages",
    useDeveloperExceptionPage: "app.UseDeveloperExceptionPage",
    useHsts: "app.UseHsts", 
    logger: "ILogger",
  }),
  M("phoenix", "", ["Phoenix.Controller", "Phoenix.Router", "Plug.Conn"], {
    json: "json", redirect: "redirect", get: "get", post: "post",
    put: "put", delete: "delete", patch: "patch", use: "plug",
    router: "scope", errorHandler: "action_fallback",
    static: "Plug.Static", live: "live",
    params: "params", query: "conn.query_params", body: "conn.body_params",
    headers: "get_req_header", session: "get_session",
    cookieSet: "put_resp_cookie", cookieGet: "conn.req_cookies",
    status: "put_status", send: "send_resp", flash: "put_flash",
    getFlash: "get_flash", assign: "assign", assigns: "conn.assigns",
    halt: "halt", mergeAssigns: "merge_assigns",
    putRespHeader: "put_resp_header", getRespHeader: "get_resp_header",
    deleteRespHeader: "delete_resp_header",
    putRespContentType: "put_resp_content_type", sendFile: "send_file",
    sendDownload: "send_download", layout: "put_layout",
    rootLayout: "put_root_layout", view: "put_view",
    liveSession: "live_session", channel: "channel", socket: "socket",
    pipeline: "pipeline", pipeThrough: "pipe_through", forward: "forward",
    resources: "resources", deleteSession: "delete_session",
    clearSession: "clear_session", configureSession: "configure_session",
    fetchSession: "fetch_session", fetchQueryParams: "fetch_query_params",
    fetchCookies: "fetch_cookies", deleteRespCookie: "delete_resp_cookie",
    recycleCookies: "recycle_cookies", putPrivate: "put_private",
    mergePrivate: "merge_private", registerBeforeSend: "register_before_send",
    sendChunked: "send_chunked", chunk: "chunk", inform: "inform",
    upgradeAdapter: "upgrade_adapter", requestUrl: "request_url",
    currentPath: "current_path", currentUrl: "current_url",
    pathParams: "path_params", getPeerData: "get_peer_data",
    getSockData: "get_sock_data", getClientData: "get_client_data",
    putSession: "put_session", 
    logger: "Logger",
  }),
  // Starlette: ASGI toolkit (FastAPI sits on it); routes are a list,
  // no decorator verbs, so get/post stay unmapped against routers.
  M("starlette", "python", ["starlette.applications", "starlette.responses", "starlette.routing"], {
    factory: "Starlette", route: "Route", json: "JSONResponse",
    redirect: "RedirectResponse", router: "Router",
    use: "Middleware", static: "StaticFiles",
    errorHandler: "exception_handlers", websocket: "WebSocketRoute",
    params: "request.path_params", query: "request.query_params",
    body: "request.json", headers: "request.headers",
    session: "request.session", cookieSet: "response.set_cookie",
    send: "PlainTextResponse", html: "HTMLResponse", file: "FileResponse",
    streaming: "StreamingResponse", httpError: "HTTPException",
    status: "status", urlFor: "request.url_for", mount: "Mount",
    host: "Host", background: "BackgroundTask", formData: "request.form",
    streamBody: "request.stream", cookies: "request.cookies",
    client: "request.client", url: "request.url", baseUrl: "request.base_url",
    method: "request.method", state: "request.state", appState: "app.state",
    scope: "request.scope", isDisconnected: "request.is_disconnected",
    receive: "request.receive", sendCallable: "request.send",
    buildAbsoluteUri: "request.build_absolute_uri",
    websocket: "WebSocket", websocketRoute: "WebSocketRoute",
    lifespan: "lifespan",
    onStartup: "on_startup", onShutdown: "on_shutdown",
    debug: "debug", routes: "routes", urlPathFor: "url_path_for",
    backgroundTasks: "BackgroundTasks", runInThreadpool: "run_in_threadpool",
    iterateInThreadpool: "iterate_in_threadpool",
    logger: "logging.getLogger",
  }),
  M("tornado", "python", ["tornado.web", "tornado.ioloop"], {
    factory: "Application", handler: "RequestHandler",
    get: "self.get", post: "self.post", put: "self.put",
    delete: "self.delete", patch: "self.patch",
    json: "self.write", redirect: "self.redirect",
    listen: "app.listen", static: "StaticFileHandler",
    errorHandler: "self.write_error",
    params: "self.path_kwargs", query: "self.get_argument",
    body: "self.request.body", headers: "self.request.headers",
    status: "self.set_status", cookieSet: "self.set_cookie",
    cookieGet: "self.get_cookie", secureCookie: "self.get_secure_cookie",
    setSecureCookie: "self.set_secure_cookie",
    clearCookie: "self.clear_cookie", httpError: "HTTPError",
    urlFor: "reverse_url", renderTemplate: "self.render",
    finish: "self.finish", flush: "self.flush", setHeader: "self.set_header",
    addHeader: "self.add_header", clearHeader: "self.clear_header",
    getCurrentUser: "self.get_current_user", prepare: "self.prepare",
    initialize: "self.initialize", onFinish: "self.on_finish",
    dataReceived: "self.data_received",
    setDefaultHeaders: "self.set_default_headers",
    computeEtag: "self.compute_etag", checkEtag: "self.check_etag",
    getLoginUrl: "self.get_login_url", xsrf: "self.xsrf_token",
    checkXsrf: "self.check_xsrf_cookie", staticUrl: "self.static_url",
    application: "self.application", settings: "self.settings",
    request: "self.request", pathArgs: "self.path_args", kwargs: "self.kwargs",  getArguments: "self.get_arguments",
    getQueryArgument: "self.get_query_argument",
    getQueryArguments: "self.get_query_arguments",
    getBodyArgument: "self.get_body_argument",
    getBodyArguments: "self.get_body_arguments",
    decodeArgument: "self.decode_argument",  clearAllCookies: "self.clear_all_cookies",
    renderString: "self.render_string", getTemplateNamespace: "self.get_template_namespace",
    createTemplateLoader: "self.create_template_loader",
    getBrowserLocale: "self.get_browser_locale",
    getUserLocale: "self.get_user_locale", locale: "self.locale",
    currentUser: "self.current_user", requireSetting: "self.require_setting",
    reverseUrl: "self.reverse_url", staticFile: "self.static_file",  logException: "self.log_exception",
    sendError: "self.send_error", 
    getStatus: "self.get_status",
    logger: "app_log",
  }),
  M("slim", "php", ["Slim\\Factory\\AppFactory", "AppFactory"], {
    factory: "AppFactory.create", get: "app.get", post: "app.post",
    put: "app.put", delete: "app.delete", patch: "app.patch",
    listen: "app.run", use: "app.addMiddleware",
    json: "response.withJson", router: "app.group",
    errorHandler: "app.addErrorMiddleware",
    query: "request.getQueryParams", body: "request.getParsedBody",
    headers: "request.getHeaders", status: "response.withStatus",
    httpError: "HttpNotFoundException", urlFor: "urlFor",
    header: "response.withHeader", write: "response.getBody.write",
    redirect: "response.withRedirect", routeCollector: "app.getRouteCollector",
    basePath: "app.setBasePath", addRoutingMiddleware: "app.addRoutingMiddleware",
    addBodyParsing: "app.addBodyParsingMiddleware",
    setContainer: "AppFactory.setContainer", map: "app.map", any: "app.any",
    options: "app.options", redirectRoute: "app.redirect",
    handle: "app.handle", getContainer: "app.getContainer",
    resolveRoute: "app.resolveRoute", getRouteParser: "app.getRouteCollector.getRouteParser",  getBasePath: "app.getBasePath",
    setRoutingMiddleware: "app.setRoutingMiddleware",
    getRoutingMiddleware: "app.getRoutingMiddleware",
    setBodyParsingMiddleware: "app.setBodyParsingMiddleware",
    getBodyParsingMiddleware: "app.getBodyParsingMiddleware",
    setErrorMiddleware: "app.setErrorMiddleware",
    getErrorMiddleware: "app.getErrorMiddleware",
    appSetContainer: "app.setContainer", getCallableResolver: "app.getCallableResolver",
    setCallableResolver: "app.setCallableResolver",
    getResponseFactory: "app.getResponseFactory",
    setResponseFactory: "app.setResponseFactory",
    getMiddlewareDispatcher: "app.getMiddlewareDispatcher",
    setMiddlewareDispatcher: "app.setMiddlewareDispatcher",
  }),
  // Ktor: routing DSL verbs are bare get/post inside routing {};
  // plugins install() instead of middleware use().
  M("ktor", "kotlin", ["io.ktor.server.engine", "io.ktor.server.routing", "io.ktor.server.application"], {
    factory: "embeddedServer", get: "get", post: "post", put: "put",
    delete: "delete", patch: "patch", listen: "server.start",
    use: "install", json: "call.respond",
    redirect: "call.respondRedirect", router: "routing",
    static: "staticResources", cors: "CORS",
    params: "call.parameters", query: "call.request.queryParameters",
    body: "call.receive", headers: "call.request.headers",
    status: "HttpStatusCode", send: "call.respondText",
    cookieSet: "call.response.cookies.append", session: "call.sessions",
    httpError: "StatusPages", route: "route", head: "head",
    options: "options", authenticate: "authenticate", authorize: "authorize",
    contentNegotiation: "ContentNegotiation", callLogging: "CallLogging",
    compression: "Compression", defaultHeaders: "DefaultHeaders",
    conditionalHeaders: "ConditionalHeaders", partialContent: "PartialContent",
    autoHead: "AutoHeadResponse", cachingHeaders: "CachingHeaders",
    forwardedHeaders: "ForwardedHeaders", doubleReceive: "DoubleReceive",
    requestValidation: "RequestValidation", rateLimit: "RateLimit",
    sessionsPlugin: "Sessions", websockets: "WebSockets", sse: "SSE",
    resources: "resources", staticPages: "staticPages",
    singlePageApplication: "singlePageApplication",
    respondBytes: "call.respondBytes", respondFile: "call.respondFile",
    respondHtml: "call.respondHtml", respondXml: "call.respondXml",
    receiveText: "call.receiveText", receiveChannel: "call.receiveChannel",
    receiveMultipart: "call.receiveMultipart", request: "call.request",
    response: "call.response", application: "call.application",
    attributes: "call.attributes", principal: "call.principal",
    authentication: "call.authentication", sessionGet: "call.sessions.get",
    respondOutputStream: "call.respondOutputStream",
    respondSource: "call.respondSource",  receiveNullable: "call.receiveNullable",
    receiveStream: "call.receiveStream", receiveParameters: "call.receiveParameters",
  }),
  M("vapor", "swift", ["Vapor"], {
    factory: "Application", get: "app.get", post: "app.post",
    put: "app.put", delete: "app.delete", patch: "app.patch",
    listen: "app.execute", use: "app.middleware.use",
    redirect: "req.redirect", router: "app.grouped",
    static: "FileMiddleware", errorHandler: "ErrorMiddleware",
    cors: "CORSMiddleware",
    params: "req.parameters", query: "req.query", body: "req.content",
    headers: "req.headers", status: "HTTPStatus", cookieSet: "res.cookies",
    session: "req.session", httpError: "Abort",
    renderTemplate: "req.view.render", decode: "req.content.decode",
    logger: "req.logger", application: "req.application",
    eventLoop: "req.eventLoop", peerAddress: "req.peerAddress",
    remoteAddress: "req.remoteAddress", url: "req.url", method: "req.method",
    version: "req.version", bodyData: "req.body", collect: "req.body.collect",
    drain: "req.body.drain", on: "app.on", websocket: "app.webSocket",
    database: "app.databases", cache: "app.caches", sessions: "app.sessions",
    passwords: "app.passwords", jwt: "app.jwt", queues: "app.queues",
    lifecycle: "app.lifecycle", storage: "app.storage",
    httpClient: "app.http.client", clients: "app.clients",
    environment: "app.environment", directory: "app.directory",
    running: "app.running", boot: "app.boot", asyncBoot: "app.asyncBoot",
    shutdown: "app.shutdown", routes: "app.routes", responder: "Responder",
    contentType: "Content", asyncMiddleware: "AsyncMiddleware",
    middlewareProtocol: "Middleware", routeCollection: "RouteCollection",
    views: "app.views", leaf: "app.leaf", fluent: "app.fluent",
    migrations: "app.migrations", seeds: "app.seeds",
    commands: "app.commands", console: "app.console",
    detector: "app.detector", asyncCommand: "AsyncCommand",
    command: "Command", commandContext: "CommandContext",
    commandInput: "CommandInput", commandOutput: "CommandOutput",
  }),
  M("litestar", "python", ["litestar", "litestar.response", "litestar.static_files"], {
    factory: "Litestar", get: "get", post: "post", put: "put",
    delete: "delete", patch: "patch", websocket: "websocket",
    json: "Response", redirect: "Redirect", router: "Router",
    static: "StaticFilesConfig", cors: "CORSConfig",
    errorHandler: "exception_handlers", depends: "Provide",
    use: "DefineMiddleware", listen: "uvicorn.run",
    params: "request.path_params", query: "request.query_params",
    body: "request.json", headers: "request.headers",
    session: "request.session", httpError: "NotFoundException",
    bindPath: "PathParameter", bindQuery: "QueryParameter",
    bindHeader: "HeaderParameter", bindCookie: "CookieParameter",
    controller: "Controller", openapi: "OpenAPIConfig",
    template: "TemplateConfig", csrf: "CSRFConfig",
    compression: "CompressionConfig", responseCache: "ResponseCacheConfig",
    rateLimit: "RateLimitConfig", allowedHosts: "AllowedHostsConfig",
    dependencies: "dependencies", guards: "guards", opt: "opt",
    listeners: "listeners", onStartup: "on_startup", onShutdown: "on_shutdown",
    onAppInit: "on_app_init", beforeSend: "before_send",
    afterException: "after_exception", requestClass: "Request",
    websocketClass: "WebSocket", state: "State", scopeType: "Scope",
    dto: "DTOConfig", stores: "stores", logging: "LoggingConfig",
    structlog: "StructLoggingConfig", channels: "ChannelsPlugin",
    plugins: "plugins", signatureTypes: "signature_types",
    signatureNamespace: "signature_namespace", typeEncoders: "type_encoders",
    typeDecoders: "type_decoders", exclude: "exclude", include: "include",
    syncToThread: "sync_to_thread", security: "security",
    mediaType: "media_type", statusCode: "status_code",
    responseClass: "response_class", responseHeaders: "response_headers",
    responseCookies: "response_cookies", cacheParam: "cache",
    cacheKeyBuilder: "cache_key_builder", etag: "etag",
    lastModified: "last_modified", tags: "tags", summary: "summary",
    description: "description", operationId: "operation_id",
    deprecated: "deprecated", raises: "raises", pydanticPlugin: "PydanticPlugin",
  }),
  M("sanic", "python", ["sanic", "sanic.response"], {
    factory: "Sanic", get: "app.get", post: "app.post", put: "app.put",
    delete: "app.delete", patch: "app.patch", listen: "app.run",
    use: "app.middleware", json: "json", redirect: "redirect",
    router: "Blueprint", static: "app.static",
    errorHandler: "app.exception", websocket: "app.websocket",
    cors: "CORS",
    query: "request.args", body: "request.json", headers: "request.headers",
    cookieSet: "response.add_cookie", cookieGet: "request.cookies",
    send: "text", html: "html", file: "file", stream: "stream", raw: "raw",
    empty: "empty", httpError: "NotFound", urlFor: "app.url_for",
    blueprintGroup: "Blueprint.group", registerBlueprint: "app.blueprint",
    listener: "app.listener", signal: "app.signal", route: "app.route",
    addRoute: "app.add_route", config: "app.config", ctx: "request.ctx",
    ip: "request.ip", port: "request.port", scheme: "request.scheme",
    host: "request.host", path: "request.path",
    queryString: "request.query_string", method: "request.method",
    version: "request.version", token: "request.token", form: "request.form",
    files: "request.files", loadJson: "request.load_json",
    getArgs: "request.get_args", getQueryArgs: "request.get_query_args",
    remoteAddr: "request.remote_addr", forwarded: "request.forwarded",
    head: "request.head", accept: "request.accept",
    contentType: "request.content_type", matchInfo: "request.match_info",
    name: "request.name", blueprint: "request.blueprint",
    handler: "request.handler", routeName: "request.route",
    bodyRaw: "request.body", parsedForm: "request.parsed_form",
    parsedFiles: "request.parsed_files", parsedJson: "request.parsed_json",
    serverPath: "request.server_path", uriTemplate: "request.uri_template",
    respond: "request.respond", streamResponse: "request.stream",
    getForm: "request.get_form", getFiles: "request.get_files",
    logger: "logger",
  }),
  M("sinatra", "ruby", ["sinatra", "sinatra/json"], {
    factory: "Sinatra.Base", get: "get", post: "post", put: "put",
    delete: "delete", patch: "patch", listen: "run",
    use: "use", json: "json", redirect: "redirect",
    router: "namespace", errorHandler: "error", session: "session",
    params: "params", cookieSet: "cookies", status: "status", send: "body",
    httpError: "halt", urlFor: "url", renderTemplate: "erb",
    settings: "settings", configure: "configure", helpers: "helpers",
    register: "register", enable: "enable", disable: "disable", set: "set",
    mimeType: "mime_type", contentType: "content_type", etag: "etag",
    lastModified: "last_modified", expires: "expires",
    cacheControl: "cache_control", attachment: "attachment",
    sendFile: "send_file", stream: "stream", pass: "pass",
    notFound: "not_found", before: "before", after: "after",
    condition: "condition", route: "route", template: "template",
    request: "request", response: "response", logger: "logger",
    headers: "headers", 
    haml: "haml", slimTemplate: "slim", markdown: "markdown",
    textile: "textile", rdoc: "rdoc", builder: "builder", nokogiri: "nokogiri",
    liquid: "liquid", mustache: "mustache", rabl: "rabl", jbuilder: "jbuilder",
    sass: "sass", scss: "scss", less: "less", coffee: "coffee",
    str: "str", yajl: "yajl", wlang: "wlang", creole: "creole",
    mediawiki: "mediawiki", radius: "radius", markaby: "markaby",
    erubis: "erubis", hamlit: "hamlit", pandoc: "pandoc",
  }),
  // Symfony: attribute routing + HttpFoundation responses; no verb
  // decorator surface, so get/post stay unmapped against routers.
  M("symfony", "php", ["Symfony\\Component\\HttpKernel\\Kernel",
    "Symfony\\Component\\Routing\\Attribute\\Route",
    "Symfony\\Component\\HttpFoundation\\JsonResponse"], {
    factory: "Kernel", route: "Route", json: "JsonResponse",
    redirect: "RedirectResponse", response: "Response",
    controller: "AbstractController", errorHandler: "kernel.exception",
    session: "Session",
    params: "request.attributes", query: "request.query",
    body: "request.getContent", headers: "request.headers",
    cookieSet: "Cookie", httpError: "NotFoundHttpException",
    renderTemplate: "render", redirectToRoute: "redirectToRoute",
    generateUrl: "generateUrl", forward: "forward", jsonHelper: "json",
    file: "file", stream: "StreamedResponse", binaryFile: "BinaryFileResponse",
    requestStack: "RequestStack", routerInterface: "RouterInterface",
    urlGenerator: "UrlGeneratorInterface", sessionInterface: "SessionInterface",
    flashBag: "flashBag", isGranted: "isGranted",
    denyAccess: "denyAccessUnlessGranted", getUser: "getUser",
    addFlash: "addFlash", createForm: "createForm",
    createNotFound: "createNotFoundException",
    createAccessDenied: "createAccessDeniedException",
    renderView: "renderView", renderBlock: "renderBlock",
    renderBlockView: "renderBlockView", streamView: "streamView",
    streamBlock: "streamBlock", streamBlockView: "streamBlockView",
    redirectTo: "redirectTo", redirect: "redirect",  xSendfile: "xSendfile", setContainer: "setContainer",
    getParameter: "getParameter", hasParameter: "hasParameter",
    getSubscribedServices: "getSubscribedServices",
    setSubscribedServices: "setSubscribedServices",
    getSubscribedService: "getSubscribedService",
    hasSubscribedService: "hasSubscribedService",
    createFormBuilder: "createFormBuilder", createFormFactory: "createFormFactory", 
    logger: "LoggerInterface",
  }),
], {
  use: "T1 middleware: ordering, error propagation and short-circuit semantics differ; pipeline must be re-reviewed",
  router: "T1 routing: prefix/group scoping and parameter syntax differ; route patterns are not translated",
  json: "T1 response: status/headers/content-type defaults differ per framework",
  errorHandler: "T1 errors: exception-to-response mapping differs; status codes must be re-checked",
  cors: "T1 cors: origin/credentials defaults differ; security review required, not a rename-only change",
  static: "T1 static files: path traversal, caching and index handling differ per server",
  factory: "T2 bootstrap: app construction/DI/lifecycle differ fundamentally; manual rewrite of startup required",
  get: "T1 route verb: handler signature, parameter binding and return-value handling differ per framework",
  post: "T1 route verb: body parsing, validation and status defaults differ per framework",
  put: "T1 route verb: handler signature and idempotency conventions differ per framework",
  delete: "T1 route verb: empty-body/status defaults differ per framework",
  patch: "T1 route verb: partial-update body semantics differ per framework",
  listen: "T2 listen: server process model (ASGI/WSGI/event loop/built-in) differs fundamentally; manual rewrite of startup required",
  redirect: "T1 redirect: status code default (301/302/307/308) and relative-URL handling differ per framework",
  websocket: "T2 websocket: connection lifecycle, auth and broadcast model differ fundamentally; manual rewrite required",
  depends: "T2 dependency injection: provider scoping and teardown differ fundamentally; manual rewrite required",
  session: "T2 session: cookie signing, storage backend and expiry differ fundamentally; manual rewrite required",
  controller: "T2 controller base: DI, helper surface and lifecycle differ fundamentally; manual rewrite required",
  route: "T1 route declaration: path parameter syntax and name generation differ; patterns are not translated",
  response: "T1 response class: header/status/streaming defaults differ per framework",
  accept: "T1 accept negotiation: media-type matching and q-value handling differ",
  accepts: "T1 accepts negotiation: media-type matching and q-value handling differ",
  all: "T1 all-methods route: method matching and OPTIONS/HEAD handling differ",
  any: "T1 any-method route: method matching and OPTIONS/HEAD handling differ",
  app: "T1 app access: application instance shape and lifecycle differ",
  application: "T1 application access: application instance shape and lifecycle differ",
  attachment: "T1 attachment: content-disposition filename encoding differs",
  background: "T2 background tasks: execution timing, error handling and process model differ fundamentally; manual rewrite required",
  badRequest: "T1 bad request error: status/body shape and exception-vs-return semantics differ",
  basePath: "T1 base path: prefix stripping and generated-URL behaviour differ",
  baseUrl: "T1 base URL: proxy/host trust and scheme detection differ; security review required",
  bind: "T1 binding: validation, error shape and unknown-field handling differ",
  bindBody: "T1 body binding: decorator/extractor vs parsed-body access; validation and error shape differ",
  bindCookie: "T1 cookie binding: parsing, signing and missing-cookie behaviour differ",
  bindHeader: "T1 header binding: case handling, multi-value and missing-header behaviour differ",
  bindPath: "T1 path binding: decorator/extractor vs params access; type coercion and 404/422 behaviour differ",
  bindQuery: "T1 query binding: decorator/extractor vs query access; repeated-key and coercion behaviour differ",
  bindSession: "T2 session binding: cookie signing, storage backend and expiry differ fundamentally; manual rewrite required",
  binding: "T2 container binding: DI registration and scoping differ fundamentally; manual rewrite required",
  body: "T1 body access: parsing is eager vs lazy/streamed and content-type handling differs",
  bodyRaw: "T1 raw body: buffering, size limits and re-read behaviour differ",
  boxed: "T2 boxed filter/handler: type erasure and composition model are framework-specific; manual rewrite required",
  cache: "T2 cache: backend, eviction, TTL units and invalidation differ fundamentally; manual rewrite required",
  cacheControl: "T1 cache-control: directive defaults and conditional-request handling differ",
  clearCookie: "T1 clear cookie: path/domain matching for deletion differs; check attributes by hand",
  client: "T1 client info: peer address trust and proxy handling differ; security review required",
  collect: "T1 collect body: buffering limits and error handling differ",
  compress: "T1 compression: algorithm, threshold and content-type filtering differ",
  compression: "T1 compression: algorithm, threshold and content-type filtering differ",
  condition: "T1 condition: route condition matching semantics differ",
  config: "T1 config access: config source, typing and reload behaviour differ",
  configuration: "T1 configuration: config source, typing and reload behaviour differ",
  configure: "T1 configure: registration order and lifecycle differ",
  contentType: "T1 content type: parsing, charset and negotiation defaults differ",
  context: "T1 context access: per-request context shape and lifetime differ",
  cookieGet: "T1 cookie read: parsing, signing and missing-cookie behaviour differ",
  cookieJar: "T1 cookie jar: signing/encryption and private-cookie handling differ; security review required",
  cookieSet: "T1 cookie set: SameSite/secure/path defaults differ; security review required",
  cookies: "T1 cookies: parsing, signing and defaults differ; security review required",
  csrf: "T2 CSRF: token generation, rotation and exemption model differ fundamentally; manual rewrite and security review required",
  currentUser: "T2 current user: auth/session integration differs fundamentally; manual rewrite required",
  defaultHeaders: "T1 default headers: header set and override order differ",
  dependencies: "T2 dependencies: DI scoping and teardown differ fundamentally; manual rewrite required",
  download: "T1 download: content-disposition, range and streaming behaviour differ",
  env: "T1 env access: environment binding shape differs per runtime",
  environment: "T1 environment: environment detection and config layering differ",
  error: "T1 error access: error propagation and response mapping differ",
  etag: "T1 ETag: generation algorithm and weak/strong semantics differ",
  event: "T2 event: event dispatch, listener ordering and queue model differ fundamentally; manual rewrite required",
  fallback: "T1 fallback route: unmatched-route and method handling differ",
  file: "T1 file response: range, caching and path-traversal handling differ",
  flash: "T2 flash: session-backed flash storage and sweeping differ fundamentally; manual rewrite required",
  form: "T1 form access: parsing, multipart limits and repeated-field handling differ",
  formData: "T1 form data: parsing, multipart limits and repeated-field handling differ",
  formExtractor: "T1 form extractor: validation and error shape differ",
  formFile: "T1 form file: upload storage, size limits and cleanup differ",
  formValue: "T1 form value: missing/repeated field behaviour differs",
  format: "T1 format negotiation: extension/Accept negotiation rules differ",
  forward: "T1 forward: internal dispatch vs redirect semantics differ",
  fresh: "T1 fresh check: conditional-request comparison semantics differ",
  fromRequest: "T2 from-request extractor: extractor composition/rejection model is framework-specific; manual rewrite required",
  getContext: "T1 context get: per-request value storage shape and lifetime differ",
  getHeader: "T1 header read: case handling and multi-value joining differ",
  getRespHeader: "T1 get response header: multi-value handling differs",
  guard: "T2 guard: auth guard execution order, denial response and DI differ fundamentally; manual rewrite and security review required",
  handle: "T1 handle registration: handler signature and route-pattern syntax differ",
  handler: "T1 handler access: handler identity/signature differs",
  head: "T1 HEAD route: automatic HEAD-from-GET behaviour differs",
  header: "T1 header set: multi-value append vs replace semantics differ",
  headerMap: "T1 header map: case normalization and multi-value handling differ",
  headers: "T1 headers access: case handling, multi-value joining and proxy trust differ",
  helpers: "T1 helpers: helper registration and template visibility differ",
  host: "T1 host access: host trust and proxy handling differ; security review required",
  hostname: "T1 hostname: host trust and proxy handling differ; security review required",
  html: "T1 HTML response: content-type/charset defaults and escaping differ",
  httpCode: "T1 status code decorator: default status and body handling differ",
  httpError: "T1 HTTP error: raise-vs-return, status and body shape differ; check error mapping by hand",
  ip: "T1 client IP: proxy trust and forwarded-for parsing differ; security review required",
  ips: "T1 client IPs: proxy trust and forwarded-for parsing differ; security review required",
  jsonp: "T1 JSONP: callback validation and content-type differ; security review required",
  lastModified: "T1 Last-Modified: conditional-request comparison semantics differ",
  locale: "T1 locale: locale detection and fallback chain differ",
  locals: "T1 locals: per-request/response local storage shape and template visibility differ",
  log: "T1 request log: logger shape, fields and level mapping differ",
  logger: "T1 logger access: logger shape, fields and level mapping differ",
  match: "T1 match route: method list and route-pattern syntax differ",
  mediaType: "T1 media type: parsing and negotiation defaults differ",
  method: "T1 method access: method override handling differs",
  methodNotAllowed: "T1 method-not-allowed: Allow header and automatic OPTIONS handling differ",
  middlewareFn: "T2 middleware function: middleware composition model differs fundamentally; manual rewrite required",
  mount: "T1 mount: prefix stripping, sub-app lifecycle and generated URLs differ",
  multipart: "T1 multipart: parsing limits, storage and cleanup differ",
  multipartForm: "T1 multipart form: parsing limits, storage and cleanup differ",
  next: "T1 next: middleware continuation, error argument and short-circuit semantics differ",
  noContent: "T1 no-content response: status and body/header stripping differ",
  notFound: "T1 not found: exception-vs-response and body shape differ",
  onShutdown: "T2 shutdown hook: graceful-shutdown ordering and timeouts differ fundamentally; manual rewrite required",
  onStartup: "T2 startup hook: startup ordering and failure handling differ fundamentally; manual rewrite required",
  openapi: "T1 OpenAPI: schema generation, security schemes and docs routes differ",
  optional: "T1 optional: missing-value semantics differ",
  options: "T1 OPTIONS route: automatic OPTIONS/CORS preflight handling differ",
  origin: "T1 origin access: origin trust and proxy handling differ; security review required",
  originalUrl: "T1 original URL: rewrite/mount prefix preservation differs",
  params: "T1 path params: parameter syntax, decoding, wildcard and type coercion differ; patterns are not translated",
  path: "T1 path access: decoding, trailing-slash and mount-prefix handling differ",
  protocol: "T1 protocol: proxy trust and scheme detection differ; security review required",
  queries: "T1 query access: repeated-key and nested-key parsing differ",
  query: "T1 query access: repeated-key, nested-key and decoding behaviour differ",
  queryString: "T1 query string: raw preservation and decoding differ",
  rateLimit: "T2 rate limit: store, window algorithm and proxy identity differ fundamentally; manual rewrite required",
  raw: "T1 raw request/response: underlying server object shape differs",
  realIP: "T1 real IP: proxy trust and forwarded-for parsing differ; security review required",
  redirectRoute: "T1 redirect route: status default and URL generation differ",
  registerBlueprint: "T1 blueprint registration: prefix, naming and lifecycle differ",
  render: "T1 render: template engine, escaping and context shape differ",
  renderTemplate: "T1 template render: template engine, escaping, context shape and streaming differ",
  req: "T1 request access: request object shape and lifetime differ",
  request: "T1 request access: request object shape and lifetime differ",
  requestClass: "T1 request class: request object shape and lifetime differ",
  res: "T1 response access: response object shape and lifetime differ",
  resolve: "T1 resolve: DI/container resolution and scoping differ",
  resource: "T1 resource route: REST route generation and naming differ",
  resources: "T1 resources route: REST route generation, naming and nesting differ",
  responder: "T2 responder: response conversion trait/protocol is framework-specific; manual rewrite required",
  responseClass: "T1 response class: header/status/streaming defaults differ",
  routeDelete: "T1 route decorator: handler signature, binding and return handling differ",
  routeGet: "T1 route decorator: handler signature, binding and return handling differ",
  routePatch: "T1 route decorator: handler signature, binding and return handling differ",
  routePost: "T1 route decorator: body parsing, validation and status defaults differ",
  routePut: "T1 route decorator: handler signature and idempotency conventions differ",
  routes: "T1 routes access: route registry shape and introspection differ",
  scheme: "T1 scheme: proxy trust and scheme detection differ; security review required",
  secure: "T1 secure flag: proxy trust and scheme detection differ; security review required",
  security: "T2 security dependency: auth scheme, token validation and denial response differ fundamentally; manual rewrite and security review required",
  send: "T1 send body: content-type detection, status and streaming defaults differ",
  sendFile: "T1 send file: range, caching and path-traversal handling differ",
  service: "T2 service: DI registration and scoping differ fundamentally; manual rewrite required",
  set: "T1 set value: per-request storage shape and lifetime differ",
  setContainer: "T2 container: DI container registration and scoping differ fundamentally; manual rewrite required",
  setContext: "T1 context set: per-request value storage shape and lifetime differ",
  setHeader: "T1 header set: multi-value append vs replace semantics differ",
  settings: "T1 settings access: config source, typing and reload behaviour differ",
  shutdown: "T2 shutdown: graceful-shutdown ordering and timeouts differ fundamentally; manual rewrite required",
  sse: "T2 SSE: event framing, heartbeat and disconnect handling differ fundamentally; manual rewrite required",
  stale: "T1 stale check: conditional-request comparison semantics differ",
  state: "T1 state access: app/request state shape, lifetime and typing differ",
  stateExtractor: "T2 state extractor: app-state injection and cloning model differ fundamentally; manual rewrite required",
  status: "T1 status set: status/body interaction and chaining differ",
  statusCode: "T1 status code: status/body interaction differs",
  stream: "T1 stream response: backpressure, disconnect and error handling differ",
  streamBody: "T1 stream body: backpressure, disconnect and re-read behaviour differ",
  streaming: "T1 streaming response: backpressure, disconnect and error handling differ",
  subdomains: "T1 subdomains: host trust and subdomain offset configuration differ; security review required",
  template: "T1 template: template engine, escaping and context shape differ",
  type: "T1 content type: parsing, charset and negotiation defaults differ",
  unauthorized: "T1 unauthorized error: status/body shape and auth-challenge headers differ",
  uri: "T1 URI access: decoding and proxy/host trust differ",
  url: "T1 URL access: decoding, host trust and proxy handling differ",
  urlFor: "T1 URL generation: route naming, parameter encoding and external-URL generation differ",
  urlPathFor: "T1 URL generation: route naming and parameter encoding differ",
  validate: "T1 validate: validation rules, error shape and unknown-field handling differ",
  value: "T1 value access: value semantics differ",
  version: "T1 version: API versioning strategy and negotiation differ",
  websocketClass: "T2 websocket class: connection lifecycle, auth and broadcast model differ fundamentally; manual rewrite required",
  websocketRoute: "T2 websocket route: connection lifecycle, auth and broadcast model differ fundamentally; manual rewrite required",
  with: "T1 with middleware: middleware scoping and ordering differ",
  write: "T1 write body: buffering, flush and content-type defaults differ",
  xhr: "T1 XHR flag: header trust and detection rules differ",
  xml: "T1 XML response: serialization, declaration and content-type defaults differ",
  bindForm: "T1 form binding: multipart parsing, validation and error shape differ",
  bindFile: "T1 file binding: upload storage, size limits and cleanup differ",
  upload: "T1 upload file: storage, streaming and cleanup differ",
  oauth2: "T2 OAuth2 bearer: token validation and denial response differ fundamentally; manual rewrite and security review required",
  validationPipe: "T2 validation pipe: DTO validation/transformation model is Nest-specific; manual rewrite required",
  setGlobalPrefix: "T1 global prefix: prefix exclusion and versioning interaction differ",
  enableCors: "T1 CORS enable: origin/credentials defaults differ; security review required",
  useGlobalPipes: "T2 global pipes: pipe ordering and transformation model are Nest-specific; manual rewrite required",
  useGlobalGuards: "T2 global guards: guard ordering and denial response are Nest-specific; manual rewrite and security review required",
  useGlobalFilters: "T2 global filters: exception-filter model is Nest-specific; manual rewrite required",
  useGlobalInterceptors: "T2 global interceptors: interceptor ordering/stream model is Nest-specific; manual rewrite required",
  includeRouter: "T1 include router: prefix, tags and dependency inheritance differ",
  middlewareDecorator: "T1 middleware decorator: ordering and short-circuit semantics differ",
  exceptionDecorator: "T1 exception handler decorator: exception-to-response mapping differs",
  gProxy: "T2 g proxy: Flask app-context storage has no direct equivalent; manual rewrite required",
  currentApp: "T1 current app: app-context lookup and lifetime differ",
  requestProxy: "T1 request proxy: context-local request access differs from explicit request passing",
  csrfExempt: "T2 CSRF exempt: exemption scope and token model differ fundamentally; manual rewrite and security review required",
  requireGet: "T1 require GET: method rejection status and Allow header differ",
  requirePost: "T1 require POST: method rejection status and Allow header differ",
  classView: "T2 class view: dispatch/setup lifecycle is Django-specific; manual rewrite required",
  templateView: "T2 TemplateView: generic view lifecycle is Django-specific; manual rewrite required",
  listView: "T2 ListView: generic view pagination/context model is Django-specific; manual rewrite required",
  detailView: "T2 DetailView: generic view lookup/context model is Django-specific; manual rewrite required",
  createView: "T2 CreateView: form/model generic view lifecycle is Django-specific; manual rewrite required",
  updateView: "T2 UpdateView: form/model generic view lifecycle is Django-specific; manual rewrite required",
  deleteView: "T2 DeleteView: generic view confirmation/redirect model is Django-specific; manual rewrite required",
  formView: "T2 FormView: form generic view lifecycle is Django-specific; manual rewrite required",
  atomic: "T2 transaction atomic: transaction nesting/savepoint model differs fundamentally; manual rewrite required",
  strongParams: "T1 strong params: permit/require filtering and error behaviour differ",
  permit: "T1 permit params: mass-assignment filtering rules differ; security review required",
  decorate: "T2 decorate: Fastify encapsulation/decorator model is framework-specific; manual rewrite required",
  addSchema: "T1 add schema: JSON-schema registry and $ref resolution differ",
  inject: "T1 inject: in-process request injection vs test client semantics differ",
  hijack: "T2 hijack: raw socket takeover is Fastify-specific; manual rewrite required",
  throwError: "T1 throw error: exception-to-response mapping and status defaults differ",
  assert: "T1 assert: assertion failure status and message exposure differ",
  notFoundHandler: "T1 not-found handler: unmatched route/method handling differs",
  bodyJson: "T1 JSON body parser: content-type matching, size limit and error shape differ",
  bodyUrlencoded: "T1 urlencoded body parser: nested-key parsing and size limit differ",
  routeChain: "T1 route chain: per-method handler chaining and middleware scoping differ",
  bindReq: "T1 request binding: raw request access bypasses framework response handling; check by hand",
  bindRes: "T1 response binding: raw response access bypasses framework response handling; check by hand",
  bindNext: "T1 next binding: middleware continuation semantics differ",
  headerDecorator: "T1 header decorator: multi-value and override semantics differ",
  redirectDecorator: "T1 redirect decorator: status default and URL handling differ",
  wsGateway: "T2 websocket gateway: connection lifecycle, auth and broadcast model differ fundamentally; manual rewrite required",
  createMicroservice: "T2 microservice: transport, serialization and ack model differ fundamentally; manual rewrite required",
  afterRequest: "T1 after request: response mutation timing and error-path behaviour differ",
  teardown: "T1 teardown: context teardown ordering and error handling differ",
  cliCommand: "T1 CLI command: CLI registration and app-context handling differ",
  getFlashed: "T2 flashed messages: session flash storage and sweeping differ fundamentally; manual rewrite required",
  permissionRequired: "T2 permission required: permission model and denial response differ fundamentally; manual rewrite and security review required",
  userPassesTest: "T2 user passes test: auth test and denial response differ fundamentally; manual rewrite and security review required",
  staffMemberRequired: "T2 staff member required: admin auth model differs fundamentally; manual rewrite and security review required",
  cachePage: "T2 cache page: page-cache backend, vary handling and invalidation differ fundamentally; manual rewrite required",
  neverCache: "T1 never cache: cache-header set differs per framework",
  varyOnCookie: "T1 vary on cookie: cache vary handling differs",
  varyOnHeaders: "T1 vary on headers: cache vary handling differs",
  bindUri: "T1 URI binding: validation, error shape and unknown-field handling differ",
  noRoute: "T1 no-route handler: unmatched route/method handling differs",
  noMethod: "T1 no-method handler: Allow header and automatic OPTIONS handling differ",
  abort: "T1 abort: short-circuit status/body and middleware unwinding differ",
  mustGet: "T1 must get: missing-context-value panic behaviour differs",
  fullPath: "T1 full path: route pattern vs matched path semantics differ",
  clientIP: "T1 client IP: proxy trust and forwarded-for parsing differ; security review required",
  pre: "T1 pre middleware: pre-routing middleware ordering differs",
  startTLS: "T2 start TLS: certificate loading and server lifecycle differ fundamentally; manual rewrite required",
  bindParams: "T1 params binding: validation, error shape and unknown-field handling differ",
  routeContext: "T2 route context: chi routing context shape is framework-specific; manual rewrite required",
  urlParamFromCtx: "T1 URL param from context: parameter decoding and missing-param behaviour differ",
  group: "T1 route group: prefix, middleware inheritance and naming differ",
  requestID: "T1 request ID: generation, trust and response-header behaviour differ",
  timeout: "T1 timeout middleware: cancellation and partial-response handling differ",
  throttle: "T2 throttle: store, window algorithm and proxy identity differ fundamentally; manual rewrite required",
  cleanPath: "T1 clean path: path normalization and redirect behaviour differ",
  stripSlashes: "T1 strip slashes: trailing-slash redirect behaviour differs",
  heartbeat: "T1 heartbeat: health-check path and response differ",
  profiler: "T2 profiler: debug endpoint exposure is framework-specific; manual rewrite and security review required",
  noCache: "T1 no cache: cache-header set differs per framework",
  basicAuth: "T2 basic auth: credential checking and challenge response differ fundamentally; manual rewrite and security review required",
  merge: "T1 merge router: route conflict and state compatibility rules differ",
  routeLayer: "T1 route layer: middleware application scope differs",
  withState: "T2 with state: app-state type and cloning model differ fundamentally; manual rewrite required",
  extension: "T2 extension: request extension storage model differs fundamentally; manual rewrite required",
  intoResponse: "T2 into response: response conversion trait is framework-specific; manual rewrite required",
  typedHeader: "T1 typed header: header parsing and rejection shape differ",
  connectInfo: "T1 connect info: peer address trust differs; security review required",
  matchedPath: "T1 matched path: route pattern vs matched path semantics differ",
  originalUri: "T1 original URI: rewrite/mount prefix preservation differs",
  nestedPath: "T1 nested path: mount prefix preservation differs",
  normalizePath: "T1 normalize path: trailing-slash redirect behaviour differs",
  payload: "T1 payload: streaming body limits and error handling differ",
  httpRequest: "T1 HTTP request: request object shape and lifetime differ",
  serviceConfig: "T1 service config: route registration shape differs",
  appData: "T2 app data: app-state registration and cloning model differ fundamentally; manual rewrite required",
  fairing: "T2 fairing: Rocket lifecycle hook model is framework-specific; manual rewrite required",
  catchers: "T1 catchers: error-catcher registration and status mapping differ",
  catcher: "T1 catcher: error-catcher signature and status mapping differ",
  ignite: "T2 ignite: server construction lifecycle differs fundamentally; manual rewrite required",
  fromParam: "T2 from param: parameter conversion/rejection model is framework-specific; manual rewrite required",
  fromFormField: "T2 from form field: form conversion/rejection model is framework-specific; manual rewrite required",
  fromData: "T2 from data: body conversion/rejection model is framework-specific; manual rewrite required",
  localCache: "T2 local cache: request-local cache lifetime is Rocket-specific; manual rewrite required",
  cookie: "T1 cookie access: parsing, signing and missing-cookie behaviour differ",
  trace: "T1 trace: tracing span creation and propagation differ",
  rejection: "T2 rejection: Warp rejection/recovery model is framework-specific; manual rewrite required",
  recover: "T2 recover: Warp rejection recovery model is framework-specific; manual rewrite required",
  withStatus: "T1 with status: status/body interaction differs",
  withHeader: "T1 with header: multi-value append vs replace semantics differ",
  skipBefore: "T1 skip before action: filter skipping conditions differ",
  aroundAction: "T1 around action: filter yielding and exception handling differ",
  afterAction: "T1 after action: filter ordering and response mutation timing differ",
  respondTo: "T1 respond to: format negotiation and missing-format behaviour differ",
  authenticateHttp: "T2 HTTP basic auth: credential checking and challenge response differ fundamentally; manual rewrite and security review required",
  namespace: "T1 namespace: route naming and prefix generation differ",
  memberRoute: "T1 member route: REST route generation and naming differ",
  collectionRoute: "T1 collection route: REST route generation and naming differ",
  constraints: "T1 constraints: route constraint matching and failure behaviour differ",
  scopeRoute: "T1 scope route: prefix, naming and defaults generation differ",
  draw: "T1 routes draw: route definition DSL differs fundamentally in shape; check patterns by hand",
  sendData: "T1 send data: content-type, disposition and streaming defaults differ",
  expiresIn: "T1 expires in: cache-header generation differs",
  freshWhen: "T1 fresh when: conditional-request comparison semantics differ",
  httpCacheForever: "T1 HTTP cache forever: cache-header set differs per framework",
  allowBrowser: "T2 allow browser: browser-version blocking is Rails-specific; manual rewrite required",
  contentSecurityPolicy: "T2 content security policy: CSP generation and nonce handling differ fundamentally; manual rewrite and security review required",
  permissionsPolicy: "T2 permissions policy: header generation differs fundamentally; manual rewrite and security review required",
  authCheck: "T2 auth check: auth/session integration differs fundamentally; manual rewrite required",
  authUser: "T2 auth user: auth/session integration differs fundamentally; manual rewrite required",
  nameRoute: "T1 named route: route naming and URL generation differ",
  prefix: "T1 route prefix: prefix joining and naming differ",
  domain: "T1 route domain: host matching and URL generation differ",
  where: "T1 route where: parameter constraint syntax differs; patterns are not translated",
  apiResource: "T1 API resource: REST route generation and naming differ",
  viewRoute: "T1 view route: template rendering and context shape differ",
  currentRoute: "T1 current route: route introspection shape differs",
  dispatch: "T2 dispatch: job/event dispatch, queue and retry model differ fundamentally; manual rewrite required",
  queue: "T2 queue: broker, delivery and retry model differ fundamentally; manual rewrite required",
  singleton: "T2 singleton binding: DI scoping differs fundamentally; manual rewrite required",
  instance: "T2 instance binding: DI scoping differs fundamentally; manual rewrite required",
  make: "T1 make: DI/container resolution and scoping differ",
  call: "T1 call: DI method injection semantics differ",
  postAuthorize: "T2 post authorize: authorization evaluation timing differs fundamentally; manual rewrite and security review required",
  secured: "T2 secured: authorization annotation model differs fundamentally; manual rewrite and security review required",
  rolesAllowed: "T2 roles allowed: authorization model differs fundamentally; manual rewrite and security review required",
  validated: "T1 validated: validation groups and error shape differ",
  valid: "T1 valid: validation cascading and error shape differ",
  plainController: "T1 controller: view resolution vs response-body semantics differ",
  repository: "T2 repository: data-access stereotype and exception translation differ fundamentally; manual rewrite required",
  component: "T2 component: DI registration and scoping differ fundamentally; manual rewrite required",
  bean: "T2 bean: DI bean definition and lifecycle differ fundamentally; manual rewrite required",
  autowired: "T2 autowired: DI injection resolution differs fundamentally; manual rewrite required",
  qualifier: "T2 qualifier: DI bean selection differs fundamentally; manual rewrite required",
  profile: "T1 profile: environment profile activation rules differ",
  conditional: "T1 conditional: auto-configuration condition evaluation differs",
  enableAuto: "T2 enable auto-configuration: Spring Boot auto-configuration has no equivalent; manual rewrite required",
  springBootApp: "T2 Spring Boot application: component scan/auto-configuration model is framework-specific; manual rewrite required",
  runApp: "T2 run app: application startup lifecycle differs fundamentally; manual rewrite required",
  responseBody: "T1 response body: serialization and content negotiation differ",
  controllerAdvice: "T1 controller advice: exception handling scope and ordering differ",
  initBinder: "T1 init binder: data-binding customization and error shape differ",
  sessionAttrs: "T2 session attributes: session storage and cleanup model differ fundamentally; manual rewrite required",
  requestPart: "T1 request part: multipart part parsing and validation differ",
  matrixVariable: "T1 matrix variable: matrix parameter parsing differs",
  transactional: "T2 transactional: transaction propagation, isolation and rollback rules differ fundamentally; manual rewrite required",
  cacheable: "T2 cacheable: cache backend, key generation and invalidation differ fundamentally; manual rewrite required",
  scheduled: "T2 scheduled: scheduler, cron syntax and overlap handling differ fundamentally; manual rewrite required",
  async: "T2 async: async execution, thread pool and exception handling differ fundamentally; manual rewrite required",
  mapMethods: "T1 map methods: method matching and route-pattern syntax differ",
  mapFallback: "T1 map fallback: unmatched-route handling differs",
  mapControllers: "T1 map controllers: controller discovery and route generation differ",
  useRouting: "T1 use routing: middleware pipeline ordering differs",
  useAuth: "T2 use authentication: auth scheme and challenge handling differ fundamentally; manual rewrite and security review required",
  useAuthz: "T2 use authorization: authorization policy evaluation differs fundamentally; manual rewrite and security review required",
  createBuilder: "T2 create builder: host builder, DI and configuration layering differ fundamentally; manual rewrite required",
  services: "T2 services: DI registration and scoping differ fundamentally; manual rewrite required",
  requireAuth: "T2 require authorization: authorization policy evaluation differs fundamentally; manual rewrite and security review required",
  allowAnonymous: "T2 allow anonymous: authorization bypass semantics differ fundamentally; manual rewrite and security review required",
  withName: "T1 with name: route naming and URL generation differ",
  withTags: "T1 with tags: OpenAPI grouping semantics differ",
  produces: "T1 produces: content negotiation and OpenAPI generation differ",
  endpointFilter: "T1 endpoint filter: filter ordering and short-circuit semantics differ",
  useAntiforgery: "T2 antiforgery: token generation, rotation and exemption model differ fundamentally; manual rewrite and security review required",
  assign: "T1 assign: template assign shape and lifetime differ",
  halt: "T1 halt: pipeline short-circuit and response sending semantics differ",
  mergeAssigns: "T1 merge assigns: template assign shape and lifetime differ",
  putRespHeader: "T1 put response header: multi-value append vs replace semantics differ",
  deleteRespHeader: "T1 delete response header: header removal semantics differ",
  putRespContentType: "T1 put response content type: charset handling differs",
  sendDownload: "T1 send download: content-disposition, range and streaming behaviour differ",
  layout: "T1 layout: template layout selection and rendering differ",
  rootLayout: "T1 root layout: template layout selection and rendering differ",
  view: "T1 view: template view selection and rendering differ",
  liveSession: "T2 live session: LiveView session/lifecycle model differs fundamentally; manual rewrite required",
  channel: "T2 channel: realtime channel join, auth and broadcast model differ fundamentally; manual rewrite required",
  socket: "T2 socket: realtime socket auth and transport model differ fundamentally; manual rewrite required",
  pipeline: "T1 pipeline: plug pipeline composition and ordering differ",
  pipeThrough: "T1 pipe through: plug pipeline composition and ordering differ",
  fetchSession: "T2 fetch session: session loading, signing and storage differ fundamentally; manual rewrite required",
  fetchQueryParams: "T1 fetch query params: query parsing and merging behaviour differ",
  fetchCookies: "T1 fetch cookies: cookie parsing and signing behaviour differ",
  registerBeforeSend: "T1 before send: response callback ordering and mutation timing differ",
  sendChunked: "T1 send chunked: streaming, backpressure and disconnect handling differ",
  chunk: "T1 chunk: streaming flush and error handling differ",
  inform: "T1 inform: informational response support differs per server",
  upgradeAdapter: "T2 upgrade adapter: protocol upgrade lifecycle differs fundamentally; manual rewrite required",
  isDisconnected: "T1 is disconnected: disconnect detection timing differs per server",
  runInThreadpool: "T2 run in threadpool: sync/async bridging and cancellation differ fundamentally; manual rewrite required",
  finish: "T1 finish: response finalization and flush semantics differ",
  flush: "T1 flush: response flush and streaming semantics differ",
  addHeader: "T1 add header: multi-value append vs replace semantics differ",
  clearHeader: "T1 clear header: header removal semantics differ",
  getCurrentUser: "T2 get current user: auth/session integration differs fundamentally; manual rewrite required",
  prepare: "T1 prepare: handler lifecycle ordering and async semantics differ",
  initialize: "T1 initialize: handler lifecycle ordering differs",
  onFinish: "T1 on finish: connection-close callback timing differs",
  dataReceived: "T2 data received: streaming upload callback model differs fundamentally; manual rewrite required",
  computeEtag: "T1 compute ETag: ETag generation algorithm differs",
  checkEtag: "T1 check ETag: conditional-request comparison semantics differ",
  getLoginUrl: "T2 get login URL: auth redirect model differs fundamentally; manual rewrite required",
  xsrf: "T2 XSRF token: token generation, rotation and exemption model differ fundamentally; manual rewrite and security review required",
  checkXsrf: "T2 check XSRF: token validation model differs fundamentally; manual rewrite and security review required",
  staticUrl: "T1 static URL: static asset versioning and CDN handling differ",
  routeCollector: "T1 route collector: route registry shape and introspection differ",
  addRoutingMiddleware: "T1 routing middleware: middleware ordering relative to routing differs",
  addBodyParsing: "T1 body parsing middleware: content-type matching, size limit and error shape differ",
  getContainer: "T2 container: DI container registration and scoping differ fundamentally; manual rewrite required",
  resolveRoute: "T1 resolve route: route resolution and parameter decoding differ",
  authenticate: "T2 authenticate: auth scheme, challenge and session handling differ fundamentally; manual rewrite and security review required",
  authorize: "T2 authorize: authorization policy evaluation differs fundamentally; manual rewrite and security review required",
  contentNegotiation: "T1 content negotiation: serializer selection and error shape differ",
  callLogging: "T1 call logging: log fields, levels and MDC handling differ",
  conditionalHeaders: "T1 conditional headers: ETag/Last-Modified comparison semantics differ",
  partialContent: "T1 partial content: range request handling differs",
  autoHead: "T1 auto HEAD: HEAD-from-GET handling differs",
  cachingHeaders: "T1 caching headers: cache-header generation differs",
  forwardedHeaders: "T1 forwarded headers: proxy trust and parsing differ; security review required",
  doubleReceive: "T2 double receive: body re-read model is Ktor-specific; manual rewrite required",
  requestValidation: "T1 request validation: validation rules and error shape differ",
  sessionsPlugin: "T2 sessions plugin: session storage, signing and expiry differ fundamentally; manual rewrite required",
  websockets: "T2 websockets: connection lifecycle, auth and broadcast model differ fundamentally; manual rewrite required",
  staticPages: "T1 static pages: SPA fallback and caching behaviour differ",
  singlePageApplication: "T1 SPA: fallback routing and caching behaviour differ",
  respondBytes: "T1 respond bytes: content-type and streaming defaults differ",
  respondFile: "T1 respond file: range, caching and path-traversal handling differ",
  respondHtml: "T1 respond HTML: content-type/charset defaults and escaping differ",
  respondXml: "T1 respond XML: serialization and content-type defaults differ",
  receiveText: "T1 receive text: body decoding, size limit and error shape differ",
  receiveChannel: "T1 receive channel: streaming body backpressure and cancellation differ",
  receiveMultipart: "T1 receive multipart: parsing limits, storage and cleanup differ",
  principal: "T2 principal: auth principal shape and session handling differ fundamentally; manual rewrite required",
  authentication: "T2 authentication: auth scheme and session handling differ fundamentally; manual rewrite and security review required",
  decode: "T1 decode content: content decoding, validation and error shape differ",
  eventLoop: "T2 event loop: async runtime and thread affinity differ fundamentally; manual rewrite required",
  peerAddress: "T1 peer address: proxy trust differs; security review required",
  remoteAddress: "T1 remote address: proxy trust differs; security review required",
  drain: "T1 drain body: streaming consumption and error handling differ",
  database: "T2 database: ORM, connection pooling and migration model differ fundamentally; manual rewrite required",
  sessions: "T2 sessions: session storage, signing and expiry differ fundamentally; manual rewrite required",
  passwords: "T2 passwords: hashing algorithm and cost parameters differ fundamentally; manual rewrite and security review required",
  jwt: "T2 JWT: signing, verification and claim validation differ fundamentally; manual rewrite and security review required",
  queues: "T2 queues: broker, delivery and retry model differ fundamentally; manual rewrite required",
  lifecycle: "T2 lifecycle: startup/shutdown hook ordering differs fundamentally; manual rewrite required",
  storage: "T2 storage: storage backend and URL generation differ fundamentally; manual rewrite required",
  httpClient: "T1 HTTP client: client configuration, pooling and error shape differ",
  directory: "T1 directory: working/resource directory resolution differs",
  boot: "T2 boot: application startup lifecycle differs fundamentally; manual rewrite required",
  asyncBoot: "T2 async boot: application startup lifecycle differs fundamentally; manual rewrite required",
  asyncMiddleware: "T2 async middleware: middleware composition model differs fundamentally; manual rewrite required",
  middlewareProtocol: "T2 middleware protocol: middleware composition model differs fundamentally; manual rewrite required",
  routeCollection: "T1 route collection: route registration shape differs",
  responseCache: "T2 response cache: cache backend, vary handling and invalidation differ fundamentally; manual rewrite required",
  allowedHosts: "T1 allowed hosts: host validation and proxy trust differ; security review required",
  guards: "T2 guards: auth guard execution order, denial response and DI differ fundamentally; manual rewrite and security review required",
  listeners: "T2 listeners: event listener registration and ordering differ fundamentally; manual rewrite required",
  onAppInit: "T2 app init hook: startup ordering and failure handling differ fundamentally; manual rewrite required",
  beforeSend: "T1 before send: response callback ordering and mutation timing differ",
  afterException: "T1 after exception: exception handling ordering and response mapping differ",
  dto: "T2 DTO: data-transfer-object generation/filtering model differs fundamentally; manual rewrite required",
  stores: "T2 stores: storage backend and namespacing differ fundamentally; manual rewrite required",
  logging: "T1 logging: logger shape, fields and level mapping differ",
  channels: "T2 channels: realtime channel join, auth and broadcast model differ fundamentally; manual rewrite required",
  plugins: "T1 plugins: plugin registration and lifecycle differ",
  signatureTypes: "T1 signature types: type resolution for handler signatures differs",
  responseHeaders: "T1 response headers: multi-value append vs replace semantics differ",
  responseCookies: "T1 response cookies: SameSite/secure/path defaults differ; security review required",
  cacheKeyBuilder: "T2 cache key builder: cache key generation and invalidation differ fundamentally; manual rewrite required",
  listener: "T2 listener: server lifecycle hook ordering differs fundamentally; manual rewrite required",
  signal: "T2 signal: event signal dispatch and ordering differ fundamentally; manual rewrite required",
  blueprintGroup: "T1 blueprint group: prefix, naming and lifecycle differ",
  ctx: "T1 context access: per-request context shape and lifetime differ",
  matchInfo: "T1 match info: route match introspection shape differs",
  register: "T1 register extension: extension registration and lifecycle differ",
  enable: "T1 enable setting: setting semantics differ per framework",
  disable: "T1 disable setting: setting semantics differ per framework",
  mimeType: "T1 MIME type: type registration and negotiation differ",
  pass: "T1 pass: route fallthrough semantics differ",
  before: "T1 before filter: filter ordering and short-circuit semantics differ",
  after: "T1 after filter: filter ordering and response mutation timing differ",
  requestStack: "T1 request stack: sub-request handling and lifetime differ",
  routerInterface: "T1 router interface: route generation and matching differ",
  urlGenerator: "T1 URL generator: route naming, parameter encoding and external-URL generation differ",
  sessionInterface: "T2 session interface: session storage, signing and expiry differ fundamentally; manual rewrite required",
  flashBag: "T2 flash bag: session flash storage and sweeping differ fundamentally; manual rewrite required",
  isGranted: "T2 is granted: authorization model differs fundamentally; manual rewrite and security review required",
  denyAccess: "T2 deny access: authorization denial response differs fundamentally; manual rewrite and security review required",
  getUser: "T2 get user: auth/session integration differs fundamentally; manual rewrite required",
  addFlash: "T2 add flash: session flash storage and sweeping differ fundamentally; manual rewrite required",
  createForm: "T2 create form: form builder, validation and CSRF model differ fundamentally; manual rewrite required",
  createNotFound: "T1 create not found: exception-to-response mapping differs",
  createAccessDenied: "T1 create access denied: exception-to-response mapping differs; security review required",
  generateUrl: "T1 generate URL: route naming, parameter encoding and external-URL generation differ",
  redirectToRoute: "T1 redirect to route: status default and URL generation differ",
  containerBind: "T2 container binding: DI registration and scoping differ fundamentally; manual rewrite required",
  optionalHelper: "T1 optional helper: null-safe access semantics differ",
  infoLog: "T1 info log: logger shape, fields and level mapping differ",
  valueAnnotation: "T1 value annotation: config property binding and placeholder resolution differ",
  scopeAnnotation: "T2 scope annotation: DI bean scoping differs fundamentally; manual rewrite required",
  scopeType: "T2 scope type: ASGI scope shape is framework-specific; manual rewrite required",
  cacheParam: "T2 cache param: response-cache backend, vary handling and invalidation differ fundamentally; manual rewrite required",
  fairingInfo: "T2 fairing info: Rocket lifecycle hook metadata is framework-specific; manual rewrite required",
  versionDecorator: "T1 version decorator: API versioning strategy and negotiation differ",
  appSetContainer: "T2 container: DI container registration and scoping differ fundamentally; manual rewrite required",
  headerModule: "T1 header module: header name/value types and parsing differ",
});

// ORM/DB. Schema/query models differ fundamentally (generated client,
// active record, unit of work, query builder); only entrypoint, base
// class, column-type and relation names map, the rest is unmapped T1.
defineGroup("orm", [
  M("prisma", "", ["@prisma/client"], {
    client: "PrismaClient", transaction: "prisma.$transaction",
    raw: "prisma.$queryRaw", hook: "prisma.$use",
    connect: "prisma.$connect", disconnect: "prisma.$disconnect",
  }),
  M("drizzle", "", ["drizzle-orm"], {
    client: "drizzle", table: ["pgTable", "mysqlTable", "sqliteTable"],
    string: "varchar", text: "text", int: "integer", float: "real",
    bool: "boolean", datetime: "timestamp", date: "date", json: "jsonb",
    pk: "serial", transaction: "db.transaction", raw: "sql",
    relations: "relations", index: "index", unique: "uniqueIndex",
  }),
  M("typeorm", "typescript", ["typeorm"], {
    client: "DataSource", base: "BaseEntity", entity: "Entity",
    column: "Column", pk: "PrimaryGeneratedColumn", fk: "JoinColumn",
    repository: "getRepository", transaction: "dataSource.transaction",
    raw: "dataSource.query", hook: "BeforeInsert",
    afterHook: "AfterInsert", hasMany: "OneToMany",
    belongsTo: "ManyToOne", hasOne: "OneToOne", manyToMany: "ManyToMany",
  }),
  M("sequelize", "typescript", ["sequelize"], {
    client: "Sequelize", base: "Model", model: "sequelize.define",
    string: "DataTypes.STRING", text: "DataTypes.TEXT",
    int: "DataTypes.INTEGER", float: "DataTypes.FLOAT",
    bool: "DataTypes.BOOLEAN", datetime: "DataTypes.DATE",
    json: "DataTypes.JSON", transaction: "sequelize.transaction",
    raw: "sequelize.query", hook: "beforeCreate", afterHook: "afterCreate",
    hasMany: "hasMany", belongsTo: "belongsTo",
    hasOne: "hasOne", manyToMany: "belongsToMany",
  }),
  M("mongoose", "typescript", ["mongoose"], {
    client: "mongoose", schema: "Schema", model: "mongoose.model",
    connect: "mongoose.connect", pk: "ObjectId",
    transaction: "mongoose.startSession", hook: "schema.pre",
    afterHook: "schema.post", virtual: "schema.virtual",
    index: "schema.index",
  }),
  M("knex", "typescript", ["knex"], {
    client: "knex", raw: "knex.raw", table: "knex.schema.createTable",
    transaction: "knex.transaction",
  }),
  M("kysely", "typescript", ["kysely"], {
    client: "Kysely", query: "db.selectFrom", insert: "db.insertInto",
    update: "db.updateTable", delete: "db.deleteFrom",
    transaction: "db.transaction", raw: "sql",
  }),
  M("sqlalchemy", "", ["sqlalchemy", "sqlalchemy.orm"], {
    base: "declarative_base", column: "Column", string: "String",
    text: "Text", int: "Integer", float: "Float", bool: "Boolean",
    datetime: "DateTime", date: "Date", fk: "ForeignKey", json: "JSON",
    transaction: "session.begin", raw: "text", hook: "event.listens_for",
    relationship: "relationship", mapped: "mapped_column",
    session: "Session", engine: "create_engine",
  }),
  M("peewee", "", ["peewee"], {
    base: "Model", string: "CharField", text: "TextField",
    int: "IntegerField", float: "FloatField", bool: "BooleanField",
    datetime: "DateTimeField", date: "DateField", fk: "ForeignKeyField",
    pk: "AutoField", transaction: "db.atomic",
  }),
  M("gorm", "go", ["gorm.io/gorm"], {
    client: "gorm.Open", base: "gorm.Model", query: "db.Where",
    create: "db.Create", find: "db.First", delete: "db.Delete",
    migrate: "db.AutoMigrate", transaction: "db.Transaction",
    raw: "db.Raw",
  }),
  M("diesel", "rust", ["diesel::prelude", "diesel"], {
    client: ["PgConnection.establish", "SqliteConnection.establish",
      "MysqlConnection.establish"],
    table: "table", insert: "insert_into", update: "update",
    delete: "delete", transaction: "connection.transaction",
    raw: "sql_query",
  }),
  M("seaorm", "rust", ["sea_orm"], {
    base: "Model", entity: "Entity", column: "Column",
    pk: "PrimaryKey", find: "Entity.find", transaction: "db.transaction",
  }),
  M("hibernate", "java", ["org.hibernate.SessionFactory",
    "jakarta.persistence.Entity", "jakarta.persistence.Column"], {
    client: "SessionFactory", entity: "Entity", column: "Column",
    pk: "Id", table: "Table", session: "Session",
    transaction: "session.beginTransaction", raw: "createNativeQuery",
  }),
  M("efcore", "csharp", ["Microsoft.EntityFrameworkCore"], {
    client: "DbContext", set: "DbSet", table: "Table", column: "Column",
    pk: "Key", fk: "ForeignKey",
    transaction: "Database.BeginTransaction", raw: "FromSqlRaw",
  }),
  M("activerecord", "ruby", ["active_record"], {
    base: "ApplicationRecord", query: "where", find: "find",
    create: "create", table: "create_table", string: "t.string",
    text: "t.text", int: "t.integer", bool: "t.boolean",
    datetime: "t.datetime", fk: "t.references", hasMany: "has_many",
    belongsTo: "belongs_to", hasOne: "has_one",
    manyToMany: "has_and_belongs_to_many",
    transaction: "ActiveRecord.Base.transaction", raw: "find_by_sql",
    hook: "before_save", afterHook: "after_save",
    validate: "validates", scope: "scope",
  }),
  M("ecto", "elixir", ["Ecto.Schema", "Ecto.Query"], {
    schema: "Ecto.Schema", column: "field", query: "from",
    insert: "Repo.insert", find: "Repo.get", all: "Repo.all",
    delete: "Repo.delete", changeset: "cast",
    transaction: "Repo.transaction", raw: "Ecto.Adapters.SQL.query",
    hasMany: "has_many",
    belongsTo: "belongs_to", hasOne: "has_one", manyToMany: "many_to_many",
  }),
  M("eloquent", "php", ["Illuminate\\Database\\Eloquent\\Model", "Eloquent_Model"], {
    base: "Model", table: "DB.table", find: "find", create: "create",
    hasMany: "hasMany", belongsTo: "belongsTo", hasOne: "hasOne",
    manyToMany: "belongsToMany", transaction: "DB.transaction",
    raw: "DB.raw", hook: "booted", scope: "scope",
    fillable: "fillable", casts: "casts",
  }),
  M("mikroorm", "typescript", ["@mikro-orm/core"], {
    client: "MikroORM", entity: "Entity", column: "Property",
    pk: "PrimaryKey", belongsTo: "ManyToOne", hasMany: "OneToMany",
    hasOne: "OneToOne", manyToMany: "ManyToMany",
    find: "em.find", create: "em.create", delete: "em.remove",
    transaction: "em.transactional", raw: "em.execute",
    hook: "BeforeCreate", afterHook: "AfterCreate",
  }),
  M("tortoise", "python", ["tortoise", "tortoise.models", "tortoise.fields"], {
    client: "Tortoise.init", base: "Model", string: "fields.CharField",
    text: "fields.TextField", int: "fields.IntField",
    float: "fields.FloatField", bool: "fields.BooleanField",
    datetime: "fields.DatetimeField", date: "fields.DateField",
    fk: "fields.ForeignKeyField",
    transaction: "in_transaction", find: "Model.get",
    create: "Model.create", all: "Model.all",
  }),
  // Django ORM is distinct from the django backend preset: models.*
  // field classes + manager API (objects.filter/get/create).
  M("djangoorm", "python", ["django.db", "django.db.models"], {
    base: "models.Model", string: "models.CharField",
    text: "models.TextField", int: "models.IntegerField",
    float: "models.FloatField", bool: "models.BooleanField",
    datetime: "models.DateTimeField", date: "models.DateField",
    fk: "models.ForeignKey", hasOne: "models.OneToOneField",
    manyToMany: "models.ManyToManyField", json: "models.JSONField",
    query: "Model.objects.filter", find: "Model.objects.get",
    create: "Model.objects.create", all: "Model.objects.all",
    transaction: "transaction.atomic", raw: "Model.objects.raw",
    hook: "post_save", migrate: "makemigrations",
  }),
  // Objection: knex-backed active-record-ish Model; relations are a
  // relationMappings getter, schema lives in migrations/JSON schema.
  M("objection", "typescript", ["objection"], {
    base: "Model", client: "Model.knex", query: "Model.query",
    transaction: "Model.transaction", relations: "relationMappings",
    table: "tableName", hook: "$beforeInsert", afterHook: "$afterInsert",
  }),
  // Doctrine ORM (php): EntityManager + attribute/annotation mapping;
  // flush/persist unit-of-work has no name counterpart in most ORMs.
  M("doctrine", "php", ["Doctrine\\ORM\\EntityManager", "Doctrine\\ORM\\Mapping\\Entity"], {
    client: "EntityManager", entity: "Entity", column: "Column",
    pk: "Id", repository: "getRepository", query: "createQuery",
    transaction: "em.transactional", persist: "em.persist",
    flush: "em.flush", raw: "em.getConnection",
  }),
  // sqlx (rust): compile-time-checked SQL, no model layer at all;
  // query macros and pool types are the whole surface.
  M("sqlx", "rust", ["sqlx"], {
    client: ["PgPool", "SqlitePool", "MySqlPool"],
    query: "query", transaction: "pool.begin", migrate: "migrate",
    connect: "PgPool.connect", raw: "raw_sql",
  }),
  // SQLModel (python): pydantic+SQLAlchemy hybrid; Field/Session/
  // create_engine are SQLAlchemy names under a different model class.
  M("sqlmodel", "python", ["sqlmodel"], {
    base: "SQLModel", field: "Field", session: "Session",
    engine: "create_engine", select: "select",
    relationship: "Relationship", transaction: "session.begin",
  }),
  M("bookshelf", "typescript", ["bookshelf"], {
    client: "bookshelf", base: "bookshelf.Model",
    collection: "bookshelf.Collection", transaction: "bookshelf.transaction",
    find: "fetch", save: "save", forge: "forge", query: "query",
    hasMany: "hasMany", belongsTo: "belongsTo", hasOne: "hasOne",
    manyToMany: "belongsToMany",
  }),
  M("ponyorm", "python", ["pony.orm"], {
    client: "Database", base: "db.Entity", transaction: "db_session",
    query: "select", field: "Required", optionalField: "Optional",
    pk: "PrimaryKey", hasMany: "Set", commit: "commit",
    rollback: "rollback", count: "count",
  }),
], {
  transaction: "T1 transaction: isolation, nesting/savepoints and rollback-on-error differ per ORM",
  hook: "T1 lifecycle hook: firing order and whether bulk operations trigger hooks differ; review side effects",
  raw: "T2 raw SQL: dialect/parameter binding differ; manual rewrite and injection review required",
  client: "T2 client/schema: schema definition and migrations are not name-translatable; manual rewrite required",
  base: "T2 model base: active-record vs data-mapper vs declarative mapping differ fundamentally; manual rewrite required",
  query: "T1 query builder: chaining, eager-loading and generated SQL differ per ORM",
  find: "T1 find: missing-row behaviour (null vs raise) and eager-loading differ per ORM",
  create: "T1 create: validation, defaults and returned-instance state differ per ORM",
  hasMany: "T1 has-many relation: lazy vs eager loading and cascade defaults differ per ORM",
  belongsTo: "T1 belongs-to relation: foreign-key naming and nullability differ per ORM",
  hasOne: "T1 has-one relation: uniqueness enforcement and loading differ per ORM",
  manyToMany: "T1 many-to-many relation: join-table naming and cascade differ per ORM",
  collection: "T2 collection class: Bookshelf collection semantics have no direct counterpart; manual rewrite required",
  save: "T1 save: insert-vs-update detection and timestamp handling differ per ORM",
  forge: "T2 forge: Bookshelf unsaved-instance construction is library-specific; manual rewrite required",
  field: "T1 field declaration: type, nullability and default semantics differ per ORM",
  optionalField: "T2 optional field: Pony Optional attribute semantics are library-specific; manual rewrite required",
  pk: "T1 primary key: generation strategy (serial/uuid/natural) differs per ORM",
  commit: "T1 commit: flush ordering and session expiry after commit differ per ORM",
  rollback: "T1 rollback: savepoint vs full-transaction scope differs per ORM",
  count: "T1 count aggregate: query translation and distinct handling differ per ORM",
});

// Testing. describe/it/expect names mostly coincide; mocking, fixtures
// and assertion styles do not. Cypress/playwright are test runners and
// browser drivers; puppeteer is only a driver, so it pairs in e2e
// below, not against unit frameworks it does not replace.
defineGroup("testing", [
  M("jest", "", ["@jest/globals"], {
    describe: "describe", test: ["test", "it"], assertion: "expect",
    beforeEach: "beforeEach", afterEach: "afterEach",
    beforeAll: "beforeAll", afterAll: "afterAll", namespace: "jest",
    mockFn: "jest.fn", mockModule: "jest.mock", spy: "jest.spyOn",
    skip: "test.skip", only: "test.only", parametrize: "test.each",
  }),
  M("vitest", "", ["vitest"], {
    describe: "describe", test: ["test", "it"], assertion: "expect",
    beforeEach: "beforeEach", afterEach: "afterEach",
    beforeAll: "beforeAll", afterAll: "afterAll", namespace: "vi",
    mockFn: "vi.fn", mockModule: "vi.mock", spy: "vi.spyOn",
    bench: "bench", skip: "test.skip", only: "test.only",
    parametrize: "test.each",
  }),
  M("mocha", "typescript", ["mocha"], {
    root: "Mocha", describe: "describe", test: ["it", "specify"],
    beforeEach: "beforeEach", afterEach: "afterEach",
    beforeAll: "before", afterAll: "after",
    skip: ["it.skip", "describe.skip"], only: ["it.only", "describe.only"],
  }),
  M("pytest", "python", ["pytest"], {
    root: "pytest",
    fixture: ["fixture", "pytest.fixture"], raises: ["raises", "pytest.raises"],
    mark: "pytest.mark", approx: "pytest.approx",
    skip: ["pytest.skip", "skip"], parametrize: "pytest.mark.parametrize",
    mock: "monkeypatch",
  }),
  M("unittest", "python", ["unittest"], {
    base: "TestCase", assertion: "self.assertEqual",
    assertTrue: "self.assertTrue", beforeEach: "setUp",
    afterEach: "tearDown", main: "unittest.main", mock: "Mock",
    patch: "patch",
  }),
  M("rspec", "ruby", ["rspec"], {
    describe: "describe", test: "it", assertion: "expect",
    beforeEach: "before", afterEach: "after", let: "let",
    skip: "skip", only: "fit",
    subject: "subject", context: "context",
  }),
  M("junit", "java", ["org.junit.jupiter.api.Test",
    "org.junit.jupiter.api.BeforeEach", "org.junit.jupiter.api.Assertions"], {
    test: "Test", beforeEach: "BeforeEach", afterEach: "AfterEach",
    beforeAll: "BeforeAll", afterAll: "AfterAll",
    assertion: "assertEquals", assertTrue: "assertTrue",
    displayName: "DisplayName", skip: "Disabled",
    parametrize: "ParameterizedTest",
  }),
  M("xunit", "csharp", ["Xunit"], {
    test: ["Fact", "Theory"], assertion: "Assert.Equal",
    parametrize: "InlineData",
    assertTrue: "Assert.True", fixture: "IClassFixture",
  }),
  M("phpunit", "php", ["PHPUnit\\Framework\\TestCase", "TestCase"], {
    base: "TestCase", assertion: "this.assertEquals",
    assertTrue: "this.assertTrue", beforeEach: "setUp",
    afterEach: "tearDown", test: "Test", mock: "this.createMock",
    skip: "this.markTestSkipped", parametrize: "DataProvider",
  }),
  M("exunit", "elixir", ["ExUnit.Case"], {
    describe: "describe", test: "test", assertion: "assert",
    beforeEach: "setup", doctest: "doctest", skip: "skip",
  }),
  M("cypress", "typescript", ["cypress"], {
    describe: "describe", test: "it", assertion: "expect",
    beforeEach: "beforeEach", afterEach: "afterEach",
    visit: "cy.visit", get: "cy.get", contains: "cy.contains",
    intercept: "cy.intercept", skip: "it.skip", only: "it.only",
    screenshot: "cy.screenshot",
  }),
  M("playwright", "", ["@playwright/test", "playwright"], {
    describe: "test.describe", test: "test", assertion: "expect",
    beforeEach: "test.beforeEach", afterEach: "test.afterEach",
    visit: "page.goto", get: "page.locator",
    browser: "chromium", devices: "devices", skip: "test.skip",
    only: "test.only", screenshot: "page.screenshot",
    evaluate: "page.evaluate",
  }),
  // AVA: test is the default export; assertions are t.* methods.
  M("ava", "typescript", ["ava"], {
    test: "test", beforeEach: "test.beforeEach",
    afterEach: "test.afterEach", beforeAll: "test.before",
    afterAll: "test.after", skip: "test.skip", only: "test.only",
    assertion: "t.is", plan: "t.plan", serial: "test.serial",
    todo: "test.todo",
  }),
  M("jasmine", "typescript", ["jasmine"], {
    describe: "describe", test: "it", assertion: "expect",
    beforeEach: "beforeEach", afterEach: "afterEach",
    beforeAll: "beforeAll", afterAll: "afterAll",
    mockFn: "jasmine.createSpy", spy: "spyOn", skip: "xit",
    only: "fit", clock: "jasmine.clock",
  }),
  // Chai is assertions only (no runner): expect/assert/should styles.
  // Against mocha/pytest only the root name maps; the runner half of
  // those pairs stays unmapped, never faked from an assertion library.
  M("chai", "typescript", ["chai"], {
    root: "chai", assertion: "expect", assert: "assert",
    should: "should", config: "chai.config", use: "chai.use",
  }),
  // Bun's built-in runner: jest-shaped globals from "bun:test".
  M("buntest", "typescript", ["bun:test"], {
    describe: "describe", test: ["test", "it"], assertion: "expect",
    beforeEach: "beforeEach", afterEach: "afterEach",
    beforeAll: "beforeAll", afterAll: "afterAll",
    mockFn: "mock", spy: "spyOn", skip: "test.skip", only: "test.only",
    parametrize: "test.each", setSystemTime: "setSystemTime",
  }),
  // Node's built-in runner: node:test + node:assert (assert import
  // collapses to node:test primary). mock is an object, not a factory.
  M("nodetest", "typescript", ["node:test", "node:assert"], {
    describe: "describe", test: ["test", "it"],
    beforeEach: "beforeEach", afterEach: "afterEach",
    beforeAll: "before", afterAll: "after", mockFn: "mock.fn",
    assertion: "assert.strictEqual", assertTrue: "assert.ok",
    skip: "test.skip", only: "test.only",
  }),
], {
  mockFn: "T1 mocking: hoisting, auto-mock and restore semantics differ; mocks must be re-reviewed",
  fixture: "T2 fixtures: setup/teardown scoping differs fundamentally; manual rewrite required",
  describe: "T1 test structure: grouping, parallelism and isolation differ per runner",
  test: "T1 test definition: async/timeout/retry semantics differ per runner",
  assertion: "T1 assertions: equality/matcher semantics differ (deep vs strict, async)",
  root: "T2 runner/assertion split: assertion-only and runner-only libraries do not replace each other; the missing half is manual work",
  skip: "T1 skip/only: focused-test behaviour in CI (fail-on-only) differs per runner",
});
defineGroup("e2e", [
  M("cypress", "", ["cypress"], {}),
  M("playwright", "", ["@playwright/test", "playwright"], {}),
  M("puppeteer", "", ["puppeteer"], {
    browser: "puppeteer", devices: "KnownDevices",
    launch: "puppeteer.launch", visit: "page.goto", get: "page.$",
    screenshot: "page.screenshot", evaluate: "page.evaluate",
  }),
  // Testing Library: DOM queries by role/text, no browser. It pairs
  // here on the query concept only; render/fireEvent/waitFor have no
  // browser-driver counterpart and stay unmapped against all three.
  // WebdriverIO: browser/$ globals, WebDriver protocol (not CDP).
  M("webdriverio", "typescript", ["webdriverio", "@wdio/globals"], {
    browser: "browser", visit: "browser.url", get: "$",
    screenshot: "browser.saveScreenshot", evaluate: "browser.execute",
    waitFor: "browser.waitUntil",
  }),
  // TestCafe: fixture/test controller t, Selector queries, no
  // WebDriver/CDP; page-object model differs from all drivers above.
  M("testcafe", "typescript", ["testcafe"], {
    visit: "t.navigateTo", get: "Selector",
    screenshot: "t.takeScreenshot", evaluate: "ClientFunction",
    fixture: "fixture", waitFor: "t.wait",
  }),
  M("testinglibrary", "typescript", ["@testing-library/react", "@testing-library/dom"], {
    render: "render", screen: "screen", get: "screen.getByText",
    queryBy: "screen.queryByText", findBy: "screen.findByText",
    fireEvent: "fireEvent", waitFor: "waitFor", cleanup: "cleanup",
    act: "act", within: "within",
  }),
], {
  visit: "T1 e2e navigation: auto-waiting/retry semantics differ (cypress/playwright retry, puppeteer does not)",
  get: "T1 e2e selector: selector engines and strictness differ; flakiness profile changes",
  browser: "T2 browser driver: contexts, CDP access and test-runner integration differ fundamentally; manual rewrite required",
  screenshot: "T1 e2e screenshot: full-page/element capture, masking and baseline comparison differ per driver",
  evaluate: "T2 e2e evaluate: in-page execution context, serialisation and CSP handling differ fundamentally; manual rewrite required",
  waitFor: "T1 e2e wait: polling vs auto-wait/retry semantics differ; fixed waits stay flaky after rename",
  fixture: "T2 e2e fixture: TestCafe fixture/page declaration has no driver equivalent; manual rewrite required",
});

// State management. Store/atom/machine models differ; only the
// creation, action, selector and hook entrypoint names map.
defineGroup("state", [
  M("redux", "typescript", ["@reduxjs/toolkit", "react-redux"], {
    store: ["configureStore", "createStore"], reducer: "createSlice",
    action: "createAction", selector: "createSelector",
    provider: "Provider", useStore: "useSelector", dispatch: "useDispatch",
    initialState: "initialState",
  }),
  M("zustand", "typescript", ["zustand", "zustand/middleware"], {
    store: "create", persist: "persist", devtools: "devtools",
    effect: "subscribeWithSelector",
  }),
  M("mobx", "typescript", ["mobx", "mobx-react-lite"], {
    atom: "observable", action: "action", selector: "computed",
    effect: "autorun", reaction: "reaction",
    makeObservable: "makeObservable", observer: "observer",
    provider: "Provider", dispatch: "runInAction",
  }),
  M("pinia", "typescript", ["pinia"], {
    store: "defineStore", provider: "createPinia",
    activePinia: "setActivePinia", effect: "$subscribe",
    initialState: "state",
  }),
  M("vuex", "typescript", ["vuex"], {
    store: "createStore", useStore: "useStore", mapState: "mapState",
    mapGetters: "mapGetters", mapActions: "mapActions",
    dispatch: "store.dispatch", effect: "store.subscribe",
    initialState: "state",
  }),
  M("ngrx", "typescript", ["@ngrx/store", "@ngrx/effects"], {
    store: "provideStore", reducer: "createReducer",
    action: ["createAction", "createActionGroup"],
    selector: "createSelector", effect: "createEffect",
    provider: "provideState", dispatch: "store.dispatch",
    initialState: "initialState",
  }),
  M("jotai", "typescript", ["jotai"], {
    atom: "atom", useStore: ["useAtom", "useAtomValue", "useSetAtom"],
    provider: "Provider", effect: "atomEffect",
  }),
  M("xstate", "typescript", ["xstate", "@xstate/react"], {
    machine: "createMachine", actor: ["createActor", "interpret"],
    useStore: "useMachine", action: "assign", effect: "spawn",
    provider: "createActorContext", initialState: "context",
  }),
  M("recoil", "typescript", ["recoil"], {
    atom: "atom", selector: "selector",
    useStore: ["useRecoilState", "useRecoilValue", "useSetRecoilState"],
    provider: "RecoilRoot", effect: "atomEffect",
    snapshot: "useRecoilSnapshot", family: "atomFamily",
  }),
  M("valtio", "typescript", ["valtio"], {
    store: "proxy", useStore: "useSnapshot", effect: "subscribe",
    snapshot: "snapshot", subscribeKey: "subscribeKey",
  }),
  M("nanostores", "typescript", ["nanostores"], {
    atom: "atom", selector: "computed", effect: "onMount",
    action: "action", map: "map", deepMap: "deepMap",
  }),
  // Effector: store/event/effect units + sample wiring; no provider
  // in core (effector-react's useUnit is a separate concept below).
  M("effector", "typescript", ["effector", "effector-react"], {
    store: "createStore", action: "createEvent", effect: "createEffect",
    selector: "combine", sample: "sample", domain: "createDomain",
    useStore: "useUnit", restore: "restore",
  }),
  // TanStack Store: framework-agnostic Store/Derived; the react
  // binding's useStore collapses to the core primary import.
  M("tanstackstore", "typescript", ["@tanstack/store", "@tanstack/react-store"], {
    store: "Store", selector: "Derived", useStore: "useStore",
    batch: "batch",
  }),
  // Preact Signals: signal/computed/effect/batch, fine-grained and
  // framework-agnostic (also @preact/signals-react). Reading .value
  // vs calling a getter is not a rename (T1 atom note).
  M("preactsignals", "typescript", ["@preact/signals", "@preact/signals-react"], {
    atom: "signal", selector: "computed", effect: "effect",
    batch: "batch", untracked: "untracked",
  }),
], {
  store: "T1 store: update/notification granularity differs; re-render behaviour must be re-checked",
  atom: "T1 atom: identity, families and persistence semantics differ per library",
  effect: "T1 effects/subscriptions: timing and cleanup differ; leaks possible after rename",
});

// CSS utility frameworks (config/plugin APIs; utility class names in
// markup are not code and are not renamed).
defineGroup("css-utility", [
  M("tailwind", "typescript", ["tailwindcss", "tailwindcss/plugin"], {
    plugin: "plugin",
  }),
  M("unocss", "typescript", ["unocss"], {
    config: "defineConfig", preset: "presetUno",
    transformer: "transformerDirectives", plugin: "UnoCSS",
  }),
  M("windicss", "typescript", ["windicss/helpers", "windicss/plugin"], {
    config: "defineConfig", plugin: "plugin",
  }),
], {
  plugin: "T2 css utility: utility class names in markup are not renamed; config/preset models differ fundamentally",
  config: "T1 css config: theme/token scales differ; generated utilities must be diffed",
});

// CSS preprocessors, JS compile APIs. Stylesheet syntax itself goes
// through the css/scss language presets, not these name maps.
defineGroup("css-preprocessor", [
  M("sass", "typescript", ["sass"], {
    compile: ["compileString", "compile"],
  }),
  M("less", "typescript", ["less"], { compile: "less.render" }),
  M("stylus", "typescript", ["stylus"], {
    compile: ["stylus.render", "stylus"],
  }),
  // PostCSS is a plugin pipeline over plain CSS, not a preprocessor
  // language: compile bridges entry only, plugins are T2 below.
  M("postcss", "typescript", ["postcss"], {
    compile: "postcss", process: "processor.process",
    plugin: "plugin", parse: "postcss.parse",
  }),
  // Lightning CSS: native transformer/minifier, targets/features
  // config instead of a plugin chain.
  M("lightningcss", "typescript", ["lightningcss"], {
    compile: "transform", bundle: "bundle",
    compose: "composeVisitors", browserslist: "browserslistToTargets",
  }),
], {
  compile: "T1 css compile: stylesheet syntax goes through css/scss language presets; compile options/source-maps differ",
  process: "T1 postcss process: plugin order, async plugins and source-map chaining differ per pipeline",
  plugin: "T2 postcss plugin: AST visitor API has no preprocessor equivalent; manual rewrite required",
  parse: "T2 css parse: AST node shapes differ fundamentally; manual rewrite required",
  bundle: "T2 lightningcss bundle: @import bundling and dependency analysis are tool-specific; manual rewrite required",
  compose: "T2 lightningcss visitors: visitor composition is tool-specific; manual rewrite required",
  browserslist: "T1 browserslist targets: target query resolution and feature lowering differ per tool",
});

// Build tools (config/build/dev entrypoints). Turbopack has no
// standalone config API: its config is the NextConfig turbopack key,
// so build/dev concepts are absent and stay unmapped against it.
defineGroup("build", [
  M("vite", "typescript", ["vite"], {
    config: "defineConfig", build: "build", dev: "createServer",
    preview: "preview", pluginType: "Plugin",
  }),
  M("webpack", "typescript", ["webpack", "webpack-dev-server"], {
    config: "Configuration", build: "webpack", dev: "DevServer",
    bannerPlugin: "BannerPlugin",
  }),
  M("rollup", "typescript", ["rollup"], {
    config: "defineConfig", build: "rollup", dev: "watch",
    pluginType: "Plugin",
  }),
  M("esbuild", "typescript", ["esbuild"], {
    config: "BuildOptions", build: "build", dev: "serve",
    pluginType: "Plugin",
  }),
  M("parcel", "typescript", ["@parcel/core"], {
    config: "InitialParcelOptions", build: "Parcel",
  }),
  M("turbopack", "typescript", ["next"], { config: "NextConfig" }),
  M("rspack", "typescript", ["@rspack/core"], {
    config: "RspackOptions", build: "rspack", pluginType: "RspackPluginInstance",
    dev: "RspackDevServer",
  }),
  M("rolldown", "typescript", ["rolldown"], {
    config: "defineConfig", build: "rolldown", dev: "watch",
    pluginType: "Plugin",
  }),
  M("farm", "typescript", ["@farmfe/core"], {
    config: "defineConfig", build: "build", dev: "start",
    preview: "preview", pluginType: "JsPlugin", compiler: "Compiler",
  }),
  // tsup is CLI-first: defineConfig/build are the whole JS surface,
  // entry/format options live in config, not exports (unmapped T1).
  M("tsup", "typescript", ["tsup"], {
    config: "defineConfig", build: "build",
  }),
], {
  config: "T2 config: bundler config schemas differ fundamentally; manual rewrite required",
  build: "T1 build: plugin/loader ecosystems are not interchangeable by rename",
  dev: "T2 dev server: HMR protocol, middleware and proxy model differ fundamentally; manual rewrite required",
  preview: "T1 preview server: static serving, SPA fallback and header defaults differ per tool",
  pluginType: "T2 plugin type: plugin hook lifecycle differs fundamentally; plugins must be rewritten by hand",
  bannerPlugin: "T2 banner plugin: webpack-specific plugin; manual rewrite required",
  compiler: "T2 compiler class: Farm compiler lifecycle is tool-specific; manual rewrite required",
});

// Mobile UI. Widget/view names map; layout, state and lifecycle models
// do not (flutter build(), swiftui body, compose recomposition, RN
// flexbox) and stay verbatim/T1.
defineGroup("mobile", [
  M("reactnative", "typescript", ["react-native", "@react-navigation/native"], {
    app: "AppRegistry", view: "View", text: "Text", image: "Image",
    button: "Button", list: ["FlatList", "SectionList"],
    scroll: "ScrollView", input: "TextInput",
    pressable: ["Pressable", "TouchableOpacity"], style: "StyleSheet",
    platform: "Platform", alert: "Alert.alert",
    navigation: "NavigationContainer",
  }),
  M("flutter", "dart", ["package:flutter/material.dart", "package:flutter/widgets.dart"], {
    app: ["MaterialApp", "CupertinoApp", "WidgetsApp"], run: "runApp",
    view: "Container", text: "Text", image: "Image",
    button: ["ElevatedButton", "TextButton", "OutlinedButton"],
    list: "ListView", scroll: "SingleChildScrollView", input: "TextField",
    scaffold: "Scaffold", state: "StatefulWidget", context: "BuildContext",
    column: "Column", row: "Row", stack: "Stack", padding: "Padding",
    center: "Center", alert: "showDialog", navigation: "Navigator",
  }),
  M("swiftui", "swift", ["SwiftUI"], {
    app: "App", view: "View", text: "Text", image: "Image",
    button: "Button", list: "List", scroll: "ScrollView",
    input: "TextField", state: "State", binding: "Binding",
    observed: "ObservedObject", context: "Environment",
    navigation: "NavigationStack", column: "VStack", row: "HStack",
    stack: "ZStack", spacer: "Spacer",
  }),
  M("compose", "kotlin", ["androidx.compose.material3",
    "androidx.compose.runtime", "androidx.compose.foundation.layout"], {
    app: "setContent", text: "Text", image: "Image", button: "Button",
    list: "LazyColumn", input: ["TextField", "OutlinedTextField"],
    state: "remember", binding: "mutableStateOf", column: "Column",
    row: "Row", stack: "Box", scaffold: "Scaffold", spacer: "Spacer",
    theme: "MaterialTheme", alert: "AlertDialog", navigation: "NavHost",
    context: "LocalContext",
  }),
  M("ionic", "typescript", ["@ionic/react", "@ionic/angular", "@ionic/vue"], {
    app: "IonApp", view: "IonContent", text: "IonText",
    image: "IonImg", button: "IonButton", list: "IonList",
    input: "IonInput",
    scaffold: "IonPage", alert: "IonAlert",
    navigation: "IonRouterOutlet", column: "IonCol", row: "IonRow",
    stack: "IonGrid",
  }),
  M("nativescript", "typescript", ["@nativescript/core"], {
    app: "Application", view: "Page", text: "Label",
    image: "Image", button: "Button", list: "ListView",
    scroll: "ScrollView", input: "TextField",
    navigation: "Frame", column: "StackLayout", row: "FlexboxLayout",
    stack: "GridLayout", alert: "Dialogs.alert", platform: "Device",
  }),
  // Capacitor is a native bridge for web apps, not a widget toolkit:
  // only app/platform/alert bridge; view/text/button stay unmapped.
  M("capacitor", "typescript", ["@capacitor/core", "@capacitor/dialog"], {
    app: "Capacitor", platform: "Capacitor.getPlatform",
    alert: "Dialog.alert", registerPlugin: "registerPlugin",
    isNative: "Capacitor.isNativePlatform",
  }),
], {
  view: "T1 view: layout systems (flexbox/constraints/CSS) differ; visual parity not implied",
  state: "T1 state: widget state/lifecycle models differ per toolkit",
  navigation: "T2 navigation: stack/router models differ fundamentally; manual rewrite required",
  app: "T2 mobile app entry: lifecycle, root-view mounting and native-bridge registration differ fundamentally; manual rewrite required",
  text: "T1 mobile text: typography, accessibility and text-layout defaults differ per toolkit",
  button: "T1 mobile button: press states, accessibility roles and platform styling differ per toolkit",
  list: "T1 mobile list: virtualisation/recycling, item templates and scroll performance differ per toolkit",
  input: "T1 mobile input: keyboard, autocorrect and focus/return-key semantics differ per toolkit",
  platform: "T1 mobile platform: platform detection values and OS-version semantics differ per toolkit",
  alert: "T1 mobile alert: dialog presentation, button roles and dismissal semantics differ per toolkit",
  registerPlugin: "T2 capacitor plugin: native plugin registration/bridge has no widget-toolkit equivalent; manual rewrite required",
  isNative: "T1 capacitor isNative: web vs native-shell detection differs from platform checks elsewhere",
});

// ---- MEGACOOK3: gap categories (http/cli/validation/dates/charts/ui/
// routing/forms/query/utility/data/css-in-js) ----
// Same honesty rules: alias-level only, every rename T1, concepts with
// no counterpart stay verbatim + fw/alias-unmapped, notes classify the
// semantic gap T1 (bridged, review) vs T2 (manual rewrite). Receiver
// names are conventional (app/client/session/chart/d/schema/parser).

// HTTP clients. Verb methods map dotted; error shapes, interceptors,
// retry/streaming and sync-vs-async models do not. aiohttp/reqwest are
// async-only, requests sync-only: that gap is T2, not a rename.
defineGroup("http", [
  M("axios", "", ["axios"], {
    root: "axios", client: "axios.create", get: "axios.get", post: "axios.post",
    put: "axios.put", delete: "axios.delete", patch: "axios.patch",
    head: "axios.head", request: "axios.request",
    intercept: "axios.interceptors", error: "AxiosError",
    cancel: "axios.CancelToken", defaults: "axios.defaults",
  }),
  M("got", "typescript", ["got"], {
    root: "got", client: "got.extend", get: "got.get", post: "got.post",
    put: "got.put", delete: "got.delete", patch: "got.patch",
    head: "got.head", error: "RequestError",
    stream: "got.stream", paginate: "got.paginate",
  }),
  M("ky", "typescript", ["ky"], {
    root: "ky", client: "ky.create", get: "ky.get", post: "ky.post",
    put: "ky.put", delete: "ky.delete", patch: "ky.patch",
    head: "ky.head", error: "HTTPError", timeout: "TimeoutError",
  }),
  M("superagent", "typescript", ["superagent"], {
    root: "superagent", client: "superagent.agent", get: "superagent.get",
    post: "superagent.post", put: "superagent.put",
    delete: "superagent.delete", patch: "superagent.patch",
    head: "superagent.head",
  }),
  M("requests", "", ["requests"], {
    root: "requests", client: "requests.Session", get: "requests.get",
    post: "requests.post", put: "requests.put",
    delete: "requests.delete", patch: "requests.patch",
    head: "requests.head", request: "requests.request",
    error: "RequestException", auth: "HTTPBasicAuth",
  }),
  M("httpx", "", ["httpx"], {
    root: "httpx", client: "httpx.Client", asyncClient: "httpx.AsyncClient",
    get: "httpx.get", post: "httpx.post", put: "httpx.put",
    delete: "httpx.delete", patch: "httpx.patch",
    head: "httpx.head", request: "httpx.request",
    error: "HTTPStatusError", transport: "httpx.MockTransport",
  }),
  M("aiohttp", "python", ["aiohttp"], {
    root: "aiohttp", client: "aiohttp.ClientSession", get: "session.get",
    post: "session.post", put: "session.put",
    delete: "session.delete", patch: "session.patch",
    head: "session.head", error: "ClientError",
    timeout: "aiohttp.ClientTimeout", connector: "aiohttp.TCPConnector",
  }),
  M("reqwest", "rust", ["reqwest"], {
    root: "reqwest", client: "reqwest.Client", get: "reqwest.get",
    post: "client.post", put: "client.put", delete: "client.delete",
    patch: "client.patch", head: "client.head",
    request: "client.request", error: "reqwest.Error",
  }),
  M("faraday", "ruby", ["faraday"], {
    root: "Faraday", client: "Faraday.new", get: "Faraday.get", post: "Faraday.post",
    put: "Faraday.put", delete: "Faraday.delete",
    patch: "Faraday.patch", head: "Faraday.head",
    request: "conn.run_request", error: "Faraday.Error",
  }),
  M("guzzle", "php", ["GuzzleHttp\\Client", "GuzzleClient"], {
    root: "GuzzleHttp", client: "GuzzleHttp.Client", get: "client.get",
    post: "client.post", put: "client.put", delete: "client.delete",
    patch: "client.patch", head: "client.head",
    request: "client.request", error: "GuzzleException",
    pool: "Pool",
  }),
], {
  get: "T1 http: response/error shapes, JSON parsing and status handling differ per client",
  client: "T1 http client: base URL, headers, timeout and retry defaults differ; re-review config",
  intercept: "T2 interceptors/hooks: middleware chains have no name-level equivalent; manual rewrite required",
  error: "T1 http errors: exception hierarchy and retryable-status classification differ",
});

// Validation. Builder names map; composition (chaining vs wrapping),
// coercion, error formats and inference do not. ajv is JSON-Schema
// compile/validate, arktype string-syntax types: both T2 vs builders.
defineGroup("validation", [
  M("zod", "", ["zod"], {
    root: "z", string: "z.string", number: "z.number", boolean: "z.boolean",
    object: "z.object", array: "z.array", literal: "z.literal",
    enum: "z.enum", optional: "z.optional", nullable: "z.nullable",
    union: "z.union", record: "z.record", tuple: "z.tuple",
    validate: "schema.parse", safeValidate: "schema.safeParse",
    error: "ZodError", coerce: "z.coerce", date: "z.date",
    discriminated: "z.discriminatedUnion", refine: "schema.refine",
  }),
  M("valibot", "", ["valibot"], {
    string: "string", number: "number", boolean: "boolean",
    object: "object", array: "array", literal: "literal",
    enum: "picklist", optional: "optional", nullable: "nullable",
    union: "union", record: "record", tuple: "tuple",
    validate: "parse", safeValidate: "safeParse",
    error: "ValiError", date: "date", discriminated: "variant",
    pipe: "pipe",
  }),
  M("yup", "typescript", ["yup"], {
    string: "string", number: "number", boolean: "boolean",
    object: "object", array: "array", date: "date", mixed: "mixed",
    validate: "schema.validate", safeValidate: "schema.isValid",
    error: "ValidationError", enum: "schema.oneOf",
    literal: "schema.equals", tuple: "tuple", lazy: "lazy",
  }),
  M("joi", "typescript", ["joi"], {
    root: "Joi", string: "Joi.string", number: "Joi.number", boolean: "Joi.boolean",
    object: "Joi.object", array: "Joi.array", date: "Joi.date",
    validate: "schema.validate", error: "ValidationError",
    enum: "schema.valid", union: "Joi.alternatives",
  }),
  M("arktype", "typescript", ["arktype"], {
    schema: "type", validate: "schema.assert", error: "ArkErrors",
    scope: "scope", match: "match", module: "module",
  }),
  M("ajv", "typescript", ["ajv"], {
    client: "Ajv", validate: "ajv.validate", compile: "ajv.compile",
    addSchema: "ajv.addSchema", error: "ajv.errors",
    formats: "addFormats",
  }),
  M("pydantic", "python", ["pydantic"], {
    base: "BaseModel", field: "Field",
    validate: "BaseModel.model_validate", error: "ValidationError",
    config: "ConfigDict", fieldValidator: "field_validator",
    modelValidator: "model_validator", adapter: "TypeAdapter",
    root: "RootModel",
  }),
  M("marshmallow", "python", ["marshmallow"], {
    base: "Schema", field: "fields.Field", string: "fields.String",
    number: "fields.Float", int: "fields.Integer",
    boolean: "fields.Boolean", date: "fields.Date",
    validate: "schema.load", safeValidate: "schema.validate",
    error: "ValidationError", postLoad: "post_load",
    preLoad: "pre_load", validates: "validates",
  }),
  M("superstruct", "typescript", ["superstruct"], {
    string: "string", number: "number", boolean: "boolean",
    object: "object", array: "array", literal: "literal",
    enum: "enums", optional: "optional", nullable: "nullable",
    union: "union", record: "record", tuple: "tuple",
    validate: "assert", safeValidate: "is", error: "StructError",
    date: "date", refine: "refine", coerce: "coerce", create: "create",
    exactType: "type", intersection: "intersection", lazy: "lazy",
    partial: "partial", assign: "assign", omit: "omit", pick: "pick",
    any: "any", unknown: "unknown", never: "never", func: "func",
    instance: "instance", map: "map", set: "set", size: "size",
    pattern: "pattern", nonempty: "nonempty", defaulted: "defaulted",
    deprecated: "deprecated", dynamic: "dynamic",
  }),
  // class-validator: decorator-per-field model; there is no schema
  // builder, so string/object/etc stay unmapped against builders (T2
  // via the is* notes), only validate/error bridge.
  M("classvalidator", "typescript", ["class-validator"], {
    validate: "validate", validateSync: "validateSync",
    error: "ValidationError", isString: "IsString",
    isNumber: "IsNumber", isBoolean: "IsBoolean",
    isOptional: "IsOptional", isEnum: "IsEnum", isDate: "IsDate",
    isArray: "IsArray", isObject: "IsObject", isInt: "IsInt",
    isEmail: "IsEmail", isUrl: "IsUrl", isNotEmpty: "IsNotEmpty",
    isUUID: "IsUUID", minLength: "MinLength", maxLength: "MaxLength",
    min: "Min", max: "Max", validateNested: "ValidateNested",
    isInstance: "IsInstance",
  }),
  // typia: compile-time transformer over TS types; no runtime schema
  // object exists to rename to a builder (T2), validate/is/assert only.
  M("typia", "typescript", ["typia"], {
    validate: "validate", safeValidate: "is", assert: "assert",
    createIs: "createIs", createAssert: "createAssert",
    createValidate: "createValidate", stringify: "json.stringify",
    parseJson: "json.parse", random: "random", application: "application",
  }),
], {
  validate: "T1 validation: throw-vs-return-errors, coercion and error message formats differ",
  string: "T1 schema builder: composition style (chain vs wrap) and defaults differ; arguments carried verbatim",
  schema: "T2 schema syntax: string/JSON-schema definitions have no builder equivalent; manual rewrite required",
  error: "T1 validation errors: issue paths/codes differ; consumers of error shape must be re-checked",
  number: "T1 schema builder: NaN/Infinity acceptance and coercion defaults differ",
  boolean: "T1 schema builder: truthy-string coercion defaults differ",
  object: "T1 schema builder: unknown-key policy (strip/allow/error) differs per library",
  array: "T1 schema builder: element coercion and tuple-vs-array strictness differ",
  literal: "T1 literal schema: equality semantics for objects/NaN differ",
  enum: "T1 enum schema: accepted value set derivation (TS enum vs list) differs",
  optional: "T1 optional: missing vs undefined vs null acceptance differs per library",
  nullable: "T1 nullable: null vs undefined acceptance differs per library",
  union: "T1 union schema: branch selection and error reporting differ per library",
  record: "T1 record schema: key validation and prototype-key handling differ",
  tuple: "T1 tuple schema: rest-element and length strictness differ",
  safeValidate: "T1 safe validate: result shape (boolean vs result object) differs; call sites must be re-checked",
  coerce: "T2 coercion: coercion rules differ fundamentally and can mask bad input; manual review required",
  date: "T1 date schema: string-to-Date coercion and invalid-date handling differ",
  discriminated: "T1 discriminated union: discriminator key handling and error paths differ",
  refine: "T1 refinement: async support and error message plumbing differ",
  root: "T2 schema root: namespace/root-class construction differs fundamentally; manual rewrite required",
  pipe: "T2 pipe composition: valibot pipe actions have no chain equivalent; manual rewrite required",
  mixed: "T2 mixed schema: yup mixed base is library-specific; manual rewrite required",
  lazy: "T1 lazy schema: recursion/caching semantics differ per library",
  compile: "T2 compile: JSON-Schema compilation/caching is ajv-specific; manual rewrite required",
  addSchema: "T2 add schema: ajv schema registry is library-specific; manual rewrite required",
  formats: "T2 formats plugin: ajv-formats registration is library-specific; manual rewrite required",
  client: "T2 validator client: instance options (ajv) have no builder equivalent; manual rewrite required",
  base: "T2 model base: class-based schema definition differs fundamentally from builders; manual rewrite required",
  field: "T1 field declaration: default/factory and alias semantics differ per library",
  config: "T2 model config: library-specific config keys; manual rewrite required",
  fieldValidator: "T2 field validator: decorator/hook timing is library-specific; manual rewrite required",
  modelValidator: "T2 model validator: before/after mode semantics are library-specific; manual rewrite required",
  adapter: "T2 type adapter: pydantic TypeAdapter is library-specific; manual rewrite required",
  postLoad: "T2 post-load hook: marshmallow hook timing is library-specific; manual rewrite required",
  preLoad: "T2 pre-load hook: marshmallow hook timing is library-specific; manual rewrite required",
  validates: "T2 validates decorator: marshmallow field validation hook is library-specific; manual rewrite required",
  scope: "T2 scope: arktype scope definitions are library-specific; manual rewrite required",
  match: "T2 match: arktype match cases are library-specific; manual rewrite required",
  module: "T2 module: arktype module export is library-specific; manual rewrite required",
  create: "T1 create-with-coercion: default application and unknown-key handling differ",
  exactType: "T2 exact type: superstruct type() unknown-key rejection is library-specific; manual rewrite required",
  intersection: "T1 intersection schema: merge/conflict semantics differ per library",
  partial: "T1 partial schema: deep vs shallow optionality differs",
  assign: "T2 assign: superstruct schema merging is library-specific; manual rewrite required",
  omit: "T1 omit keys: key set derivation differs per library",
  pick: "T1 pick keys: key set derivation differs per library",
  any: "T1 any schema: acceptance of undefined differs per library",
  unknown: "T1 unknown schema: acceptance semantics differ per library",
  never: "T1 never schema: error reporting differs per library",
  func: "T2 func schema: function-type checking is superstruct-specific; manual rewrite required",
  instance: "T1 instance schema: prototype-chain checking differs per library",
  map: "T1 map schema: key/value validation and coercion differ",
  set: "T1 set schema: element validation differs per library",
  size: "T2 size refinement: superstruct size() bounds are library-specific; manual rewrite required",
  pattern: "T2 pattern refinement: superstruct pattern() is library-specific; manual rewrite required",
  nonempty: "T2 nonempty refinement: superstruct nonempty() is library-specific; manual rewrite required",
  defaulted: "T2 defaulted: superstruct default application is library-specific; manual rewrite required",
  deprecated: "T2 deprecated: superstruct deprecated() warning is library-specific; manual rewrite required",
  dynamic: "T2 dynamic schema: superstruct dynamic() is library-specific; manual rewrite required",
  validateSync: "T2 validate sync: class-validator sync validation skips async constraints; manual review required",
  isString: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isNumber: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isBoolean: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isOptional: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isEnum: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isDate: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isArray: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isObject: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isInt: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isEmail: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isUrl: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isNotEmpty: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  isUUID: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  minLength: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  maxLength: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  min: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  max: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  validateNested: "T2 nested validation: class-transformer instance requirement is library-specific; manual rewrite required",
  isInstance: "T2 decorator validation: per-field decorator model has no builder equivalent; manual rewrite required",
  assert: "T1 assert validation: thrown error shape differs per library",
  createIs: "T2 createIs: typia compile-time guard generation is library-specific; manual rewrite required",
  createAssert: "T2 createAssert: typia compile-time generation is library-specific; manual rewrite required",
  createValidate: "T2 createValidate: typia compile-time generation is library-specific; manual rewrite required",
  stringify: "T2 typia json stringify: compile-time serializer is library-specific; manual rewrite required",
  parseJson: "T2 typia json parse: compile-time validating parser is library-specific; manual rewrite required",
  random: "T2 typia random: type-driven generation is library-specific; manual rewrite required",
  application: "T2 typia application: JSON-schema application generation is library-specific; manual rewrite required",
});

// Dates. Moment/dayjs objects mutable-vs-immutable and plugin models
// differ; date-fns is pure functions; luxon DateTime is zone-aware.
// Format tokens are mostly, not wholly, compatible (T1).
defineGroup("dates", [
  M("moment", "", ["moment"], {
    parse: "moment", format: "d.format", add: "d.add",
    subtract: "d.subtract", diff: "d.diff", valid: "d.isValid",
    type: "Moment", utc: "moment.utc", duration: "moment.duration",
    unix: "moment.unix", clone: "d.clone", startOf: "d.startOf",
    endOf: "d.endOf", fromNow: "d.fromNow",
  }),
  M("dayjs", "", ["dayjs"], {
    parse: "dayjs", format: "d.format", add: "d.add",
    subtract: "d.subtract", diff: "d.diff", valid: "d.isValid",
    type: "Dayjs", utc: "dayjs.utc", unix: "dayjs.unix",
    clone: "d.clone", startOf: "d.startOf", endOf: "d.endOf",
    fromNow: "d.fromNow", extend: "dayjs.extend",
  }),
  M("datefns", "typescript", ["date-fns"], {
    parse: "parseISO", format: "format",
    add: ["add", "addDays", "addMonths", "addYears"],
    subtract: ["sub", "subDays", "subMonths"],
    diff: "differenceInDays", valid: "isValid",
    startOf: "startOfDay", endOf: "endOfDay",
    fromNow: "formatDistanceToNow", parseFormat: "parse",
    isBefore: "isBefore", isAfter: "isAfter",
  }),
  M("luxon", "typescript", ["luxon"], {
    parse: "DateTime.fromISO", format: "d.toFormat", add: "d.plus",
    subtract: "d.minus", diff: "d.diff", valid: "d.isValid",
    type: "DateTime", utc: "DateTime.utc", duration: "Duration",
    interval: "Interval", zone: "d.setZone", startOf: "d.startOf",
    endOf: "d.endOf", fromNow: "d.toRelative",
  }),
  M("tempo", "typescript", ["@formkit/tempo"], {
    parse: "parse", format: "format", add: "addDay",
    diff: "diffDays", valid: "isValid",
    fromNow: "relative", range: "range",
  }),
  M("spacetime", "typescript", ["spacetime"], {
    parse: "spacetime", format: "d.format", add: "d.add",
    subtract: "d.subtract", diff: "d.diff", valid: "d.isValid",
    startOf: "d.startOf", endOf: "d.endOf", fromNow: "d.fromNow",
    zone: "d.goto", clone: "d.clone", unix: "d.epoch",
  }),
  M("jsjoda", "typescript", ["@js-joda/core"], {
    parse: "LocalDateTime.parse", format: "d.format", add: "d.plus",
    subtract: "d.minus", type: "LocalDateTime", zone: "ZoneId.of",
    duration: "Duration", instant: "Instant", localDate: "LocalDate",
    formatter: "DateTimeFormatter.ofPattern",
  }),
  M("chrono", "rust", ["chrono"], {
    parse: "DateTime.parse_from_rfc3339", format: "d.format",
    add: "d.checked_add_signed", subtract: "d.checked_sub_signed",
    type: "DateTime", utc: "Utc", local: "Local", duration: "Duration",
    unix: "d.timestamp", naive: "NaiveDateTime",
    parseFormat: "NaiveDateTime.parse_from_str",
  }),
], {
  format: "T1 date format: format tokens differ (moment/dayjs vs date-fns vs luxon); output must be snapshot-checked",
  add: "T1 date arithmetic: DST/month-end clamping and mutability differ per library",
  parse: "T1 date parse: strictness, timezone default and invalid-date handling differ",
  subtract: "T1 date arithmetic: DST/month-end clamping and mutability differ per library",
  diff: "T1 date diff: unit rounding and DST handling differ per library",
  valid: "T1 validity check: invalid-date representation differs per library",
  type: "T1 date type: timezone awareness carried by the type differs per library",
  utc: "T1 utc construction: input interpretation (local vs utc fields) differs per library",
  duration: "T2 duration: duration algebra and ISO-8601 parsing differ fundamentally; manual rewrite required",
  unix: "T1 unix epoch: seconds vs milliseconds unit differs per library; verify magnitude",
  clone: "T1 clone: mutability model differs; cloned-instance independence must be re-checked",
  startOf: "T1 start of unit: week-start and timezone handling differ per library",
  endOf: "T1 end of unit: inclusive/exclusive boundary differs per library",
  fromNow: "T1 relative time: locale, thresholds and rounding differ per library",
  extend: "T2 plugin extend: dayjs plugin registration has no counterpart; manual rewrite required",
  parseFormat: "T1 parse with format: format tokens and strictness differ per library",
  isBefore: "T1 comparison: invalid-date comparison behaviour differs per library",
  isAfter: "T1 comparison: invalid-date comparison behaviour differs per library",
  interval: "T2 interval: luxon Interval algebra is library-specific; manual rewrite required",
  zone: "T1 timezone conversion: zone name database and gap/overlap handling differ per library",
  range: "T2 date range: tempo range generation is library-specific; manual rewrite required",
  instant: "T2 instant: js-joda Instant epoch semantics are library-specific; manual rewrite required",
  localDate: "T1 local date type: date-only arithmetic differs per library",
  formatter: "T2 formatter factory: pattern letter meanings differ fundamentally; manual rewrite required",
  local: "T1 local timezone type: system-zone resolution differs per library",
  naive: "T2 naive datetime: timezone-less type has no aware equivalent; manual rewrite required",
});

// CLI. Decorator (click) vs annotation (typer) vs builder (commander/
// clap/cobra) vs argparse: option/argument names map, help generation,
// completion and exit-code behaviour do not.
defineGroup("cli", [
  M("click", "", ["click"], {
    command: "click.command", group: "click.group",
    option: ["option", "click.option"],
    argument: ["argument", "click.argument"],
    echo: ["echo", "click.echo"], confirm: "click.confirm",
    prompt: "click.prompt", progress: "click.progressbar",
    testing: "CliRunner",
  }),
  M("typer", "", ["typer"], {
    app: "Typer", command: "app.command",
    option: ["Option", "typer.Option"],
    argument: ["Argument", "typer.Argument"],
    echo: ["echo", "typer.echo"], confirm: "typer.confirm",
    prompt: "typer.prompt", progress: "typer.progressbar",
    testing: "CliRunner",
  }),
  M("commander", "typescript", ["commander"], {
    app: "Command", command: "program.command", option: "Option",
    argument: "Argument", parse: "program.parse",
    version: "program.version", help: "program.help",
    action: "program.action", hook: "program.hook",
  }),
  M("yargs", "typescript", ["yargs"], {
    app: "yargs", command: "parser.command", option: "parser.option",
    argument: "parser.positional", parse: "parser.parse",
    version: "parser.version", help: "parser.help",
    demand: "parser.demandCommand", middleware: "parser.middleware",
  }),
  M("argparse", "python", ["argparse"], {
    app: "ArgumentParser", argument: "parser.add_argument",
    parse: "parser.parse_args", group: "parser.add_argument_group",
    subparsers: "parser.add_subparsers", help: "parser.print_help",
    error: "parser.error", namespace: "Namespace",
  }),
  M("cobra", "go", ["github.com/spf13/cobra"], {
    command: "cobra.Command", option: "cmd.Flags",
    parse: "cmd.Execute", help: "cmd.Help", version: "cmd.Version",
    echo: "cmd.Println", group: "cmd.AddGroup",
    addCommand: "rootCmd.AddCommand", completion: "cmd.GenBashCompletion",
  }),
  M("clap", "rust", ["clap"], {
    command: "Command", argument: "Arg",
    parse: "cmd.get_matches", derive: "Parser", subcommand: "Subcommand",
    valueEnum: "ValueEnum",
  }),
  M("thor", "ruby", ["thor"], {
    app: "Thor", option: "option", argument: "argument",
    parse: "Thor.start", echo: "say", group: "Thor::Group",
    help: "Thor.help", desc: "desc",
  }),
], {
  option: "T1 cli option: defaults, env fallback, prompting and type coercion differ per library",
  command: "T1 cli command: subcommand dispatch, help and completion generation differ",
  parse: "T1 cli parse: error messages, exit codes and unknown-flag handling differ",
});

// Charts. Imperative canvas (chartjs/echarts/highcharts/apex),
// declarative components (recharts), grammar (d3), figure (matplotlib)
// and trace (plotly) models are T2 apart; only entrypoint, chart-type
// component and lifecycle (render/update/destroy) names map.
defineGroup("charts", [
  M("chartjs", "typescript", ["chart.js"], {
    root: "Chart", update: "chart.update", destroy: "chart.destroy",
    register: "Chart.register", resize: "chart.resize",
    type: "ChartType", line: "LineController", bar: "BarController",
    pie: "PieController", scatter: "ScatterController",
  }),
  M("echarts", "typescript", ["echarts"], {
    root: "echarts.init", render: "chart.setOption",
    destroy: "chart.dispose", resize: "chart.resize",
    registerTheme: "echarts.registerTheme", connect: "echarts.connect",
    line: "LineChart", bar: "BarChart", pie: "PieChart",
    scatter: "ScatterChart",
  }),
  M("recharts", "typescript", ["recharts"], {
    root: "ResponsiveContainer", line: "LineChart", bar: "BarChart",
    pie: "PieChart", scatter: "ScatterChart", area: "AreaChart",
    axis: "XAxis", yAxis: "YAxis", tooltip: "Tooltip",
    legend: "Legend", cartesianGrid: "CartesianGrid", cell: "Cell",
  }),
  M("d3", "typescript", ["d3"], {
    root: ["d3.select", "select"], line: "line", area: "area",
    pie: "pie", axis: "axisBottom", scale: "scaleLinear",
    scaleBand: "scaleBand", scaleTime: "scaleTime",
    transition: "transition", brush: "brush", zoom: "zoom",
  }),
  M("plotly", "typescript", ["plotly.js", "react-plotly.js"], {
    root: "Plotly.newPlot", destroy: "Plotly.purge",
    update: "Plotly.react", component: "Plot",
    addTraces: "Plotly.addTraces", relayout: "Plotly.relayout",
  }),
  M("matplotlib", "python", ["matplotlib.pyplot"], {
    root: "plt.figure", line: "plt.plot", bar: "plt.bar",
    scatter: "plt.scatter", pie: "plt.pie", render: "plt.show",
    subplot: "plt.subplots", xlabel: "plt.xlabel",
    ylabel: "plt.ylabel", title: "plt.title", legend: "plt.legend",
    save: "plt.savefig", axis: "plt.axis",
  }),
  M("highcharts", "typescript", ["highcharts"], {
    root: "Highcharts.chart", update: "chart.update",
    destroy: "chart.destroy", setOptions: "Highcharts.setOptions",
    stock: "Highcharts.stockChart", render: "chart.redraw",
  }),
  M("apexcharts", "typescript", ["apexcharts"], {
    root: "ApexCharts", render: "chart.render",
    destroy: "chart.destroy", update: "chart.updateOptions",
    appendData: "chart.appendData",
  }),
  // Victory: declarative components like recharts, Victory* prefixed.
  M("victory", "typescript", ["victory"], {
    root: "VictoryChart", line: "VictoryLine", bar: "VictoryBar",
    pie: "VictoryPie", scatter: "VictoryScatter", area: "VictoryArea",
    axis: "VictoryAxis", tooltip: "VictoryTooltip",
    legend: "VictoryLegend", container: "VictoryContainer",
    theme: "VictoryTheme",
  }),
  // Nivo: one Responsive* component per chart type, subpath packages
  // (@nivo/line, @nivo/bar, ...) collapse to the line primary. The
  // line component doubles as the root entrypoint name.
  M("nivo", "typescript", ["@nivo/line", "@nivo/bar", "@nivo/pie", "@nivo/scatterplot"], {
    root: "ResponsiveLine", bar: "ResponsiveBar", pie: "ResponsivePie",
    scatter: "ResponsiveScatter", heatmap: "ResponsiveHeatMap",
    theme: "useTheme",
  }),
  // Seaborn (python): statistical plots over matplotlib; root is the
  // module, render/save are matplotlib's plt.* (different import).
  M("seaborn", "python", ["seaborn"], {
    root: ["seaborn", "sns"], line: "sns.lineplot", bar: "sns.barplot",
    scatter: "sns.scatterplot", heatmap: "sns.heatmap",
    histogram: "sns.histplot", box: "sns.boxplot",
    theme: "sns.set_theme", render: "plt.show", save: "plt.savefig",
  }),
  // Altair (python): Vega-Lite grammar; mark_* methods on a Chart.
  M("altair", "python", ["altair"], {
    root: "alt.Chart", line: "chart.mark_line", bar: "chart.mark_bar",
    scatter: "chart.mark_point", area: "chart.mark_area",
    save: "chart.save", encode: "chart.encode",
    transform: "chart.transform_filter",
  }),
], {
  root: "T2 chart root: imperative/declarative/grammar chart models differ fundamentally; manual rewrite required",
  line: "T1 chart type: data shape, scales and animation defaults differ per library",
  destroy: "T1 chart lifecycle: disposal/listener cleanup semantics differ",
});

// UI component libraries. Component names map; props, theming,
// accessibility behaviour and controlled/uncontrolled models do not.
// Radix is unstyled primitives (subpath imports collapse); shadcn is
// copy-paste source, deliberately not a member.
defineGroup("ui", [
  M("mui", "typescript", ["@mui/material"], {
    button: "Button", input: "TextField", dialog: "Dialog",
    select: "Select", checkbox: "Checkbox", switch: "Switch",
    table: "Table", card: "Card", tabs: "Tabs", tooltip: "Tooltip",
    alert: "Alert", avatar: "Avatar", badge: "Badge", menu: "Menu",
    drawer: "Drawer", provider: "ThemeProvider", slider: "Slider",
    radio: "Radio", progress: "LinearProgress", snackbar: "Snackbar",
    autocomplete: "Autocomplete", pagination: "Pagination",
  }),
  M("antd", "typescript", ["antd"], {
    button: "Button", input: "Input", dialog: "Modal",
    select: "Select", checkbox: "Checkbox", switch: "Switch",
    table: "Table", card: "Card", tabs: "Tabs", tooltip: "Tooltip",
    alert: "Alert", avatar: "Avatar", badge: "Badge", menu: "Menu",
    drawer: "Drawer", provider: "ConfigProvider", slider: "Slider",
    radio: "Radio", progress: "Progress", snackbar: "message",
    autocomplete: "AutoComplete", pagination: "Pagination",
    form: "Form", upload: "Upload", tree: "Tree",
  }),
  M("chakra", "typescript", ["@chakra-ui/react"], {
    button: "Button", input: "Input", dialog: "Modal",
    select: "Select", checkbox: "Checkbox", switch: "Switch",
    table: "Table", card: "Card", tabs: "Tabs", tooltip: "Tooltip",
    alert: "Alert", avatar: "Avatar", badge: "Badge", menu: "Menu",
    drawer: "Drawer", provider: "ChakraProvider", slider: "Slider",
    radio: "Radio", progress: "Progress", snackbar: "useToast",
    pagination: "Pagination",
  }),
  M("mantine", "typescript", ["@mantine/core"], {
    button: "Button", input: "TextInput", dialog: "Modal",
    select: "Select", checkbox: "Checkbox", switch: "Switch",
    table: "Table", card: "Card", tabs: "Tabs", tooltip: "Tooltip",
    alert: "Alert", avatar: "Avatar", badge: "Badge", menu: "Menu",
    drawer: "Drawer", provider: "MantineProvider", slider: "Slider",
    radio: "Radio", progress: "Progress", autocomplete: "Autocomplete",
    pagination: "Pagination", form: "useForm",
  }),
  M("radix", "typescript", ["@radix-ui/react-dialog", "@radix-ui/react-select", "@radix-ui/react-tabs"], {
    dialog: "Dialog", select: "Select", checkbox: "Checkbox",
    switch: "Switch", tabs: "Tabs", tooltip: "Tooltip",
    avatar: "Avatar", menu: "DropdownMenu", slider: "Slider",
    radio: "RadioGroup", progress: "Progress", alert: "AlertDialog",
    popover: "Popover", accordion: "Accordion", separator: "Separator",
  }),
  M("vuetify", "typescript", ["vuetify", "vuetify/components"], {
    button: "VBtn", input: "VTextField", dialog: "VDialog",
    select: "VSelect", checkbox: "VCheckbox", switch: "VSwitch",
    table: "VDataTable", card: "VCard", tabs: "VTabs",
    tooltip: "VTooltip", alert: "VAlert", avatar: "VAvatar",
    badge: "VBadge", menu: "VMenu", drawer: "VNavigationDrawer",
    provider: "createVuetify", slider: "VSlider", radio: "VRadio",
    progress: "VProgressLinear", snackbar: "VSnackbar",
    autocomplete: "VAutocomplete", pagination: "VPagination",
    form: "VForm",
  }),
  M("elementplus", "typescript", ["element-plus"], {
    button: "ElButton", input: "ElInput", dialog: "ElDialog",
    select: "ElSelect", checkbox: "ElCheckbox", switch: "ElSwitch",
    table: "ElTable", card: "ElCard", tabs: "ElTabs",
    tooltip: "ElTooltip", alert: "ElAlert", avatar: "ElAvatar",
    badge: "ElBadge", menu: "ElMenu", drawer: "ElDrawer",
    provider: "ElConfigProvider", slider: "ElSlider", radio: "ElRadio",
    progress: "ElProgress", snackbar: "ElMessage",
    autocomplete: "ElAutocomplete", pagination: "ElPagination",
    form: "ElForm", upload: "ElUpload", tree: "ElTree",
  }),
  M("primereact", "typescript", ["primereact"], {
    button: "Button", input: "InputText", dialog: "Dialog",
    select: "Dropdown", checkbox: "Checkbox", switch: "InputSwitch",
    table: "DataTable", card: "Card", tabs: "TabView",
    tooltip: "Tooltip", alert: "Message", avatar: "Avatar",
    badge: "Badge", menu: "Menu", drawer: "Sidebar",
    slider: "Slider", radio: "RadioButton", progress: "ProgressBar",
    snackbar: "Toast", autocomplete: "AutoComplete",
    pagination: "Paginator", tree: "Tree",
  }),
], {
  button: "T1 ui component: props/variants/theming differ per library; name rename only",
  dialog: "T1 dialog: focus trap, portal and open-state models differ; accessibility must be re-checked",
  provider: "T1 theme provider: theme shape and CSS-variable strategy differ fundamentally",
  table: "T2 data table: sorting/filtering/pagination/virtualization models differ; manual rewrite required",
});

// Routing (client). Link/params/navigate names map; route definition,
// data loading, guards and history models do not.
defineGroup("routing", [
  M("reactrouter", "typescript", ["react-router-dom", "react-router"], {
    provider: "BrowserRouter", routes: "Routes", route: "Route",
    link: "Link", navLink: "NavLink", navigate: "useNavigate",
    params: "useParams", location: "useLocation", outlet: "Outlet",
    data: "useLoaderData", redirect: "redirect",
    searchParams: "useSearchParams", match: "useMatch",
    blocker: "useBlocker", fetcher: "useFetcher",
  }),
  M("tanstackrouter", "typescript", ["@tanstack/react-router"], {
    provider: "RouterProvider", router: "createRouter",
    route: "createRoute", link: "Link", navigate: "useNavigate",
    params: "useParams", location: "useRouterState",
    outlet: "Outlet", redirect: "redirect",
    searchParams: "useSearch", match: "useMatch",
    blocker: "useBlocker", rootRoute: "createRootRoute",
  }),
  M("vuerouter", "typescript", ["vue-router"], {
    router: "createRouter", link: "RouterLink", outlet: "RouterView",
    routeHook: "useRoute", routerHook: "useRouter",
    history: "createWebHistory", hashHistory: "createWebHashHistory",
    guard: "beforeEach", params: "route.params",
  }),
  M("wouter", "typescript", ["wouter"], {
    provider: "Router", routes: "Switch", route: "Route",
    link: "Link", location: "useLocation", params: "useParams",
    redirect: "Redirect", match: "useRoute", searchParams: "useSearch",
  }),
  // Angular Router: DI-provided, ActivatedRoute observables; guards
  // and resolvers are classes/functions, not route-tree props.
  M("angularrouter", "typescript", ["@angular/router"], {
    provider: "provideRouter", module: "RouterModule",
    router: "Router", routeHook: "ActivatedRoute",
    link: "RouterLink", navLink: "RouterLinkActive",
    outlet: "RouterOutlet", routes: "Routes",
    guard: "CanActivateFn", resolver: "ResolveFn",
  }),
  // svelte-spa-router: hash routing, params/location are stores,
  // link is an action (use:link), navigation is push/pop/replace.
  M("svelterouter", "typescript", ["svelte-spa-router"], {
    router: "Router", link: "link", params: "params",
    location: "location", navigate: "push", back: "pop",
    replace: "replace", querystring: "querystring",
  }),
], {
  link: "T1 routing link: active-state, prefetch and relative-resolution semantics differ",
  params: "T1 route params: typing/validation and decoding differ per router",
  redirect: "T1 redirect: throw-vs-return and status semantics differ",
  route: "T2 route definition: file-based vs config vs JSX route trees differ fundamentally; manual rewrite required",
  guard: "T2 route guards: guard/resolver execution, DI and redirect-on-deny models differ fundamentally; manual rewrite required",
  navigate: "T1 navigation: history stack, scroll restoration and relative resolution differ per router",
  outlet: "T1 outlet: nested-route rendering and context passing differ per router",
});

// Forms. useForm/field names map; validation timing, dirty/touched
// tracking and submission models do not.
defineGroup("forms", [
  M("reacthookform", "typescript", ["react-hook-form"], {
    useForm: "useForm", form: "Form", controller: "Controller",
    provider: "FormProvider", fieldArray: "useFieldArray",
    watch: "useWatch", formState: "useFormState",
    register: "register", handleSubmit: "handleSubmit",
  }),
  M("formik", "typescript", ["formik"], {
    useForm: "useFormik", form: "Formik", field: "Field",
    formElement: "Form", error: "ErrorMessage",
    fieldArray: "FieldArray", connect: "connect",
  }),
  M("veevalidate", "typescript", ["vee-validate"], {
    useForm: "useForm", field: "useField", formElement: "Form",
    fieldComponent: "Field", error: "ErrorMessage",
    rule: "defineRule", fieldArray: "useFieldArray",
    watch: "useFieldValue",
  }),
  M("tanstackform", "typescript", ["@tanstack/react-form"], {
    useForm: "useForm", field: "form.Field", subscribe: "form.Subscribe",
    validator: "formOptions", store: "useStore",
  }),
  // React Final Form: Form/Field components + useForm/useField hooks
  // over final-form's subscription model.
  M("finalform", "typescript", ["react-final-form", "final-form"], {
    useForm: "useForm", form: "Form", field: "Field",
    useField: "useField", spy: "FormSpy", mutators: "arrayMutators",
  }),
  // Angular forms: reactive FormGroup/FormControl tree or template
  // NgForm; validators are functions, dirty/touched are control state.
  M("angularforms", "typescript", ["@angular/forms"], {
    form: "FormGroup", field: "FormControl", builder: "FormBuilder",
    validators: "Validators", formElement: "NgForm",
    fieldArray: "FormArray", model: "NgModel",
  }),
  // SvelteKit Superforms: superForm over a server-validated form
  // object; validation schema lives server-side (zod/valibot/...).
  M("superforms", "typescript", ["sveltekit-superforms"], {
    useForm: "superForm", form: "form", validate: "superValidate",
    message: "message", defaults: "defaults", fieldProxy: "formFieldProxy",
  }),
], {
  useForm: "T1 form state: validation timing, dirty/touched and reset semantics differ",
  field: "T1 field binding: controlled vs uncontrolled and ref registration differ",
  fieldArray: "T1 field arrays: key identity and move/swap semantics differ",
});

// Data fetching / server state. Query/mutation hook names map; cache
// keys, invalidation, retry and suspense models do not (T2 cache).
defineGroup("query", [
  M("reactquery", "typescript", ["@tanstack/react-query"], {
    query: "useQuery", mutation: "useMutation", client: "QueryClient",
    provider: "QueryClientProvider", clientHook: "useQueryClient",
    invalidate: "queryClient.invalidateQueries",
    suspenseQuery: "useSuspenseQuery", infinite: "useInfiniteQuery",
    mutationState: "useMutationState", isFetching: "useIsFetching",
  }),
  M("swr", "typescript", ["swr"], {
    query: "useSWR", mutation: "useSWRMutation", provider: "SWRConfig",
    invalidate: "mutate", infinite: "useSWRInfinite",
    subscription: "useSWRSubscription",
  }),
  M("apollo", "typescript", ["@apollo/client"], {
    query: "useQuery", mutation: "useMutation", client: "ApolloClient",
    provider: "ApolloProvider", tag: "gql", cache: "InMemoryCache",
    subscription: "useSubscription", lazyQuery: "useLazyQuery",
    fragment: "useFragment",
  }),
  M("urql", "typescript", ["urql"], {
    query: "useQuery", mutation: "useMutation", client: "Client",
    provider: "Provider", tag: "gql", cache: "cacheExchange",
    subscription: "useSubscription", exchange: "fetchExchange",
  }),
  M("vuequery", "typescript", ["@tanstack/vue-query"], {
    query: "useQuery", mutation: "useMutation", client: "QueryClient",
    provider: "VueQueryPlugin", clientHook: "useQueryClient",
    invalidate: "queryClient.invalidateQueries",
    infinite: "useInfiniteQuery", isFetching: "useIsFetching",
  }),
  M("sveltequery", "typescript", ["@tanstack/svelte-query"], {
    query: "createQuery", mutation: "createMutation",
    client: "QueryClient", provider: "QueryClientProvider",
    clientHook: "useQueryClient",
    invalidate: "queryClient.invalidateQueries",
    infinite: "createInfiniteQuery",
  }),
  // Relay: compiler-generated artifacts + normalized store; query
  // documents are not rename-translatable (tag note T2), only hook
  // entry points bridge.
  M("relay", "typescript", ["react-relay", "relay-runtime"], {
    query: "useLazyLoadQuery", mutation: "useMutation",
    client: "Environment", provider: "RelayEnvironmentProvider",
    clientHook: "useRelayEnvironment", tag: "graphql",
    fragment: "useFragment", subscription: "useSubscription",
    pagination: "usePaginationFragment", refetch: "useRefetchableFragment",
    cache: "RecordSource",
  }),
], {
  query: "T1 query hook: cache key, stale/retry and suspense semantics differ per library",
  mutation: "T1 mutation: optimistic update and invalidation models differ",
  cache: "T2 cache: normalized vs key-based cache models differ fundamentally; manual rewrite required",
  client: "T2 query client: cache/store construction and defaults differ fundamentally; manual rewrite required",
  provider: "T1 provider: client provisioning and SSR hydration differ per library",
  clientHook: "T1 client hook: missing-provider behaviour differs per library",
  invalidate: "T1 invalidation: key matching (exact/prefix) and refetch defaults differ per library",
  suspenseQuery: "T1 suspense query: throw-on-error and fallback semantics differ per library",
  infinite: "T1 infinite query: page-param derivation and flattening differ per library",
  mutationState: "T2 mutation state: tanstack mutation-state subscription is library-specific; manual rewrite required",
  isFetching: "T1 fetching indicator: filter semantics differ per library",
  subscription: "T2 subscription: transport, reconnect and cache-update model differ fundamentally; manual rewrite required",
  tag: "T2 graphql tag: document compilation/codegen differs fundamentally; documents must be rewritten by hand",
  lazyQuery: "T1 lazy query: trigger/result shape differs per library",
  fragment: "T2 fragment hook: fragment masking and data-masking rules differ fundamentally; manual rewrite required",
  exchange: "T2 exchange pipeline: urql exchange composition is library-specific; manual rewrite required",
  pagination: "T2 pagination fragment: relay connection spec is library-specific; manual rewrite required",
  refetch: "T2 refetchable fragment: relay refetch semantics are library-specific; manual rewrite required",
});

// Utility. Bare names (map/filter/get) are generic: shadow protection
// keeps locally bound names, everything else renames T1. Ramda is
// curried/data-last, lodash data-first: argument order is T2.
defineGroup("utility", [
  M("lodash", "", ["lodash"], {
    root: "_", map: ["_.map", "map"], filter: ["_.filter", "filter"],
    reduce: ["_.reduce", "reduce"], cloneDeep: ["_.cloneDeep", "cloneDeep"],
    debounce: ["_.debounce", "debounce"], throttle: ["_.throttle", "throttle"],
    groupBy: ["_.groupBy", "groupBy"], uniq: ["_.uniq", "uniq"],
    flatten: ["_.flatten", "flatten"], get: ["_.get", "get"],
    set: ["_.set", "set"], merge: ["_.merge", "merge"],
    pick: ["_.pick", "pick"], omit: ["_.omit", "omit"],
    curry: ["_.curry", "curry"], compose: ["_.flowRight", "flowRight"],
    pipe: ["_.flow", "flow"], chunk: ["_.chunk", "chunk"],
    sortBy: ["_.sortBy", "sortBy"], keyBy: ["_.keyBy", "keyBy"],
  }),
  M("underscore", "", ["underscore"], {
    root: "_", map: ["_.map", "map"], filter: ["_.filter", "filter"],
    reduce: ["_.reduce", "reduce"], debounce: ["_.debounce", "debounce"],
    throttle: ["_.throttle", "throttle"], groupBy: ["_.groupBy", "groupBy"],
    uniq: ["_.uniq", "uniq"], flatten: ["_.flatten", "flatten"],
    pick: ["_.pick", "pick"], omit: ["_.omit", "omit"],
    compose: ["_.compose", "compose"], chunk: ["_.chunk", "chunk"],
    sortBy: ["_.sortBy", "sortBy"], keyBy: ["_.indexBy", "indexBy"],
    template: ["_.template", "template"],
  }),
  M("ramda", "typescript", ["ramda"], {
    map: "map", filter: "filter", reduce: "reduce", cloneDeep: "clone",
    groupBy: "groupBy", uniq: "uniq", flatten: "flatten",
    get: "prop", set: "assoc", merge: "mergeDeepRight",
    pick: "pick", omit: "omit", curry: "curry", compose: "compose",
    pipe: "pipe", sortBy: "sortBy", lens: "lensProp",
    evolve: "evolve", when: "when", unless: "unless",
  }),
  M("radash", "typescript", ["radash"], {
    map: "map", filter: "filter", cloneDeep: "clone",
    debounce: "debounce", throttle: "throttle", groupBy: "group",
    uniq: "unique", flatten: "flat", get: "get", set: "set",
    pick: "pick", omit: "omit", compose: "compose", chunk: "cluster",
    sortBy: "sort", keyBy: "objectify", retry: "retry",
    parallel: "parallel", tryit: "tryit",
  }),
  M("estoolkit", "typescript", ["es-toolkit"], {
    cloneDeep: "cloneDeep", debounce: "debounce", throttle: "throttle",
    groupBy: "groupBy", uniq: "uniq", flatten: "flatten", get: "get",
    set: "set", merge: "merge", pick: "pick", omit: "omit",
    curry: "curry", chunk: "chunk", sortBy: "sortBy", keyBy: "keyBy",
    uniqBy: "uniqBy",
  }),
  M("remeda", "typescript", ["remeda"], {
    map: "map", filter: "filter", reduce: "reduce", cloneDeep: "clone",
    groupBy: "groupBy", uniq: "unique", flatten: "flat", get: "prop",
    set: "set", merge: "mergeDeep", pick: "pick", omit: "omit",
    pipe: "pipe", chunk: "chunk", sortBy: "sortBy", keyBy: "indexBy",
    uniqBy: "uniqueBy",
  }),
], {
  map: "T1 utility: argument order/currying differs (lodash data-first vs ramda data-last); call sites must be re-checked",
  get: "T1 utility get: path syntax and default-value semantics differ",
  cloneDeep: "T1 clone: deep-clone handling of functions/class instances differs",
  filter: "T1 utility: argument order/currying and iteratee shorthand differ; call sites must be re-checked",
  reduce: "T1 utility reduce: accumulator/iteratee argument order and initial-value handling differ",
  debounce: "T1 debounce: leading/trailing/maxWait options differ per library",
  throttle: "T1 throttle: leading/trailing edge semantics differ per library",
  groupBy: "T1 groupBy: key coercion (string vs SameValueZero) differs per library",
  uniq: "T1 uniq: equality semantics (SameValueZero vs deep) differ per library",
  flatten: "T1 flatten: depth argument and sparse-array handling differ per library",
  set: "T1 utility set: path syntax, mutation vs copy, and array creation differ",
  merge: "T1 merge: mutation, array merging and prototype-pollution guards differ per library",
  pick: "T1 pick: missing-key and inherited-property handling differ",
  omit: "T1 omit: key matching semantics differ per library",
  curry: "T1 curry: arity detection and placeholder support differ per library",
  compose: "T1 compose: right-to-left order is shared, arity/this handling differs",
  pipe: "T1 pipe: data-first vs function-first argument order differs per library",
  chunk: "T1 chunk: size validation and remainder handling differ",
  sortBy: "T1 sortBy: stability, iteratee shorthand and mutation differ per library",
  keyBy: "T1 keyBy: duplicate-key winner and key coercion differ per library",
  root: "T2 utility root: lodash/underscore namespace object has no named-export equivalent; manual rewrite required",
  template: "T2 template: underscore template delimiters/settings are library-specific; manual rewrite required",
  lens: "T2 lens: ramda lens algebra is library-specific; manual rewrite required",
  evolve: "T2 evolve: ramda transformation spec is library-specific; manual rewrite required",
  when: "T2 when: ramda conditional combinator is library-specific; manual rewrite required",
  unless: "T2 unless: ramda conditional combinator is library-specific; manual rewrite required",
  retry: "T2 retry: radash retry/backoff options are library-specific; manual rewrite required",
  parallel: "T2 parallel: radash concurrency limiter is library-specific; manual rewrite required",
  tryit: "T2 tryit: radash error-tuple wrapper is library-specific; manual rewrite required",
  uniqBy: "T1 uniqBy: iteratee key equality semantics differ per library",
});

// Data frames / arrays. Eager (pandas) vs lazy (polars) vs labelled
// N-d (xarray) vs ndarray (numpy): names map, execution model is T2.
defineGroup("data", [
  M("numpy", "", ["numpy"], {
    array: "np.array", mean: "np.mean", sum: "np.sum",
    zeros: "np.zeros", ones: "np.ones", arange: "np.arange",
    concat: "np.concatenate", reshape: "arr.reshape",
    transpose: "np.transpose", dot: "np.dot", load: "np.load",
    save: "np.save", random: "np.random.default_rng",
  }),
  M("pandas", "", ["pandas"], {
    dataframe: "DataFrame", series: "Series", readCsv: "read_csv",
    readParquet: "read_parquet", readJson: "read_json",
    readExcel: "read_excel", concat: "pd.concat", merge: "pd.merge",
    groupby: "df.groupby", mean: "df.mean", pivot: "df.pivot_table",
    melt: "df.melt", toCsv: "df.to_csv", apply: "df.apply",
    loc: "df.loc", iloc: "df.iloc",
  }),
  M("polars", "", ["polars"], {
    dataframe: "DataFrame", series: "Series", readCsv: "read_csv",
    readParquet: "read_parquet", readJson: "read_json",
    readExcel: "read_excel", concat: "pl.concat", merge: "df.join",
    groupby: "df.group_by", mean: "df.mean", col: "pl.col",
    lazy: "LazyFrame", scanCsv: "scan_csv", pivot: "df.pivot",
    melt: "df.unpivot", toCsv: "df.write_csv", apply: "df.map_elements",
    select: "df.select", filter: "df.filter",
  }),
  M("danfojs", "typescript", ["danfojs", "danfojs-node"], {
    dataframe: "DataFrame", series: "Series", readCsv: "readCSV",
    readJson: "readJSON", readExcel: "readExcel",
    concat: "concat", merge: "merge", groupby: "df.groupby",
    mean: "df.mean", toCsv: "df.toCSV", apply: "df.apply",
    loc: "df.loc", iloc: "df.iloc",
  }),
  // Arquero: column tables + verbs/op expressions, no index/Series.
  M("arquero", "typescript", ["arquero"], {
    dataframe: "table", readCsv: "loadCSV", readJson: "loadJSON",
    concat: "concat", merge: "join", groupby: "groupby",
    mean: "op.mean", filter: "filter", select: "select",
    rollup: "rollup", derive: "derive",
  }),
  M("xarray", "python", ["xarray"], {
    dataframe: "Dataset", series: "DataArray",
    readDataset: "open_dataset", concat: "xr.concat",
    merge: "xr.merge", groupby: "ds.groupby", mean: "ds.mean",
    sel: "ds.sel", isel: "ds.isel", toNetcdf: "ds.to_netcdf",
    apply: "xr.apply_ufunc",
  }),
], {
  dataframe: "T2 data model: eager/lazy/labelled execution and index semantics differ fundamentally; manual rewrite required",
  groupby: "T1 groupby: aggregation, null handling and ordering semantics differ",
  merge: "T1 join/merge: key matching, suffixes and row-order semantics differ",
  array: "T1 array: dtype/shape/broadcasting semantics differ",
  mean: "T1 aggregation: null/NaN handling and axis semantics differ",
  readCsv: "T1 io: type inference, date parsing and null values differ per reader",
  series: "T1 series: index alignment, dtype coercion and labelled-dimension semantics differ per library",
  readJson: "T1 io: record orientation, nested flattening and type inference differ per reader",
  readExcel: "T1 io: sheet selection, header rows and date/number coercion differ per reader",
  concat: "T1 concat: axis, index/column alignment and dtype promotion differ per library",
  toCsv: "T1 io write: index inclusion, quoting and float formatting differ per writer",
  apply: "T2 apply: row/column callback model and vectorisation differ fundamentally; manual rewrite required",
  filter: "T1 filter: predicate expression model (mask vs verb vs op) and null handling differ per library",
  select: "T1 select: column selection/renaming and expression semantics differ per library",
  rollup: "T2 arquero rollup: aggregation verb has no direct equivalent elsewhere; manual rewrite required",
  derive: "T2 arquero derive: column-expression verb has no direct equivalent elsewhere; manual rewrite required",
});

// CSS-in-JS. Runtime (styled/emotion) vs zero-runtime (stitches/panda
// extraction): styled/css names map, SSR and cascade behaviour T2.
defineGroup("css-in-js", [
  M("styledcomponents", "typescript", ["styled-components"], {
    styled: "styled", css: "css", keyframes: "keyframes",
    provider: "ThemeProvider", global: "createGlobalStyle",
    theme: "useTheme", serverSheet: "ServerStyleSheet",
  }),
  M("emotion", "typescript", ["@emotion/styled", "@emotion/react"], {
    styled: "styled", css: "css", keyframes: "keyframes",
    provider: "ThemeProvider", global: "Global", theme: "useTheme",
    cache: "createCache", classNames: "ClassNames",
  }),
  M("stitches", "typescript", ["@stitches/react"], {
    config: "createStitches", styled: "styled", css: "css",
    keyframes: "keyframes", global: "globalCss", theme: "createTheme",
    getCssText: "getCssText",
  }),
  // vanilla-extract: build-time .css.ts, style() not styled().
  M("vanillaextract", "typescript",
    ["@vanilla-extract/css", "@vanilla-extract/recipes"], {
    css: "style", keyframes: "keyframes", global: "globalStyle",
    theme: "createTheme", variants: "styleVariants",
    contract: "createThemeContract", vars: "createVar",
  }),
  // Linaria: zero-runtime extraction of styled/css template literals.
  M("linaria", "typescript", ["@linaria/react", "@linaria/core"], {
    styled: "styled", css: "css", cx: "cx",
  }),
  M("pandacss", "typescript", ["@pandacss/dev", "styled-system/css"], {
    config: "defineConfig", css: "css", cva: "cva",
    styled: "styled", keyframes: "defineKeyframes",
    global: "defineGlobalStyles", token: "token",
    patterns: "definePattern",
  }),
], {
  styled: "T1 styled: prop filtering, theme access and SSR extraction differ per library",
  css: "T2 css runtime: runtime vs zero-runtime extraction changes cascade/SSR fundamentally; manual review required",
  provider: "T1 theme provider: theme shape and token system differ",
  keyframes: "T1 keyframes: name scoping, SSR emission and animation-name references differ per library",
  global: "T2 global styles: global selector/cascade behaviour differs fundamentally; manual review required",
  theme: "T2 theme: runtime theme object vs build-time contract/vars differ fundamentally; manual rewrite required",
  config: "T2 css-in-js config: build extraction, token and recipe models differ fundamentally; manual rewrite required",
  variants: "T2 style variants: variant recipe model is library-specific; manual rewrite required",
  contract: "T2 theme contract: build-time theme contract has no runtime equivalent; manual rewrite required",
  vars: "T2 css vars: scoped variable creation is library-specific; manual rewrite required",
  cx: "T1 cx: class merging/conflict resolution differs per library",
});

// ---- MEGACOOK4: auth / i18n / animation / graphics / maps, plus
// routing/state/forms/testing/orm/charts deepenings above ----
// Same honesty rules: alias-level only, every rename T1, concepts with
// no counterpart stay verbatim + fw/alias-unmapped, notes classify the
// semantic gap T1 (bridged, review) vs T2 (manual rewrite).

// Auth. Session/token models are T2 apart (cookie session vs JWT vs
// hosted IdP vs BaaS auth); only entrypoint, session-read, sign-in/out
// and provider names map. Every member declares a session concept so
// no pair is alias-empty, but the rename is never equivalence: e.g.
// passport.session (middleware) -> auth (Clerk server helper) is a
// signpost for manual rewrite, flagged by the T2 session note.
defineGroup("auth", [
  M("nextauth", "typescript", ["next-auth", "next-auth/react"], {
    factory: "NextAuth", provider: "SessionProvider",
    sessionHook: "useSession", signIn: "signIn", signOut: "signOut",
    session: ["getServerSession", "auth"], csrf: "getCsrfToken",
    providers: "getProviders",
    config: ["NextAuthOptions", "AuthOptions"],
  }),
  M("clerk", "typescript", ["@clerk/nextjs"], {
    provider: "ClerkProvider", sessionHook: "useAuth",
    userHook: "useUser", session: "auth", user: "currentUser",
    middleware: "clerkMiddleware", signInButton: "SignInButton",
    signOutButton: "SignOutButton", protect: "auth.protect",
    organization: "useOrganization",
  }),
  M("auth0", "typescript", ["@auth0/nextjs-auth0"], {
    provider: "UserProvider", userHook: "useUser",
    session: "getSession", loginHandler: "handleLogin",
    logoutHandler: "handleLogout", callbackHandler: "handleCallback",
    accessToken: "getAccessToken", guard: "withPageAuthRequired",
    apiGuard: "withApiAuthRequired",
  }),
  M("betterauth", "typescript", ["better-auth", "better-auth/react"], {
    factory: "betterAuth", client: "createAuthClient",
    session: "auth.api.getSession", sessionHook: "useSession",
    signIn: "authClient.signIn", signOut: "authClient.signOut",
    adapter: ["drizzleAdapter", "prismaAdapter"], plugin: "twoFactor",
  }),
  M("supabase", "typescript", ["@supabase/supabase-js"], {
    client: "createClient", session: "supabase.auth.getSession",
    signIn: "supabase.auth.signInWithPassword",
    signOut: "supabase.auth.signOut", user: "supabase.auth.getUser",
    oauth: "supabase.auth.signInWithOAuth",
    sessionHook: "supabase.auth.onAuthStateChange",
    resetPassword: "supabase.auth.resetPasswordForEmail",
  }),
  M("firebase", "typescript", ["firebase/auth", "firebase/app"], {
    app: "initializeApp", auth: "getAuth",
    signIn: "signInWithEmailAndPassword", signOut: "signOut",
    sessionHook: "onAuthStateChanged", session: "auth.currentUser",
    oauth: "signInWithPopup", oauthProvider: "GoogleAuthProvider",
    createUser: "createUserWithEmailAndPassword",
    resetPassword: "sendPasswordResetEmail",
  }),
  M("passport", "typescript", ["passport"], {
    root: "passport", initialize: "passport.initialize",
    session: "passport.session", authenticate: "passport.authenticate",
    use: "passport.use", strategy: "Strategy",
    serialize: "passport.serializeUser",
    deserialize: "passport.deserializeUser",
  }),
  M("djangoauth", "python", ["django.contrib.auth"], {
    signIn: "login", signOut: "logout", authenticate: "authenticate",
    guard: "login_required", userModel: "get_user_model",
    session: "request.session", user: "request.user",
    createUser: "UserCreationForm",
  }),
  M("devise", "ruby", ["devise"], {
    user: "current_user", signIn: "sign_in", signOut: "sign_out",
    authenticate: "authenticate_user!", signedIn: "user_signed_in?",
    session: "session", routes: "devise_for",
  }),
], {
  session: "T2 session: cookie/JWT/hosted-IdP session models, expiry and revocation differ fundamentally; manual rewrite required",
  signIn: "T1 sign-in: credential/OAuth flow, error shapes and redirect handling differ per provider",
  signOut: "T1 sign-out: local vs federated logout and session invalidation differ",
  provider: "T1 auth provider: context shape and loading states differ; consumers must be re-checked",
  factory: "T2 auth config: providers, callbacks, adapter and secret handling have no name-level equivalent; manual rewrite required",
  sessionHook: "T1 session hook: loading/unauthenticated states and refetch behaviour differ",
  authenticate: "T1 authenticate: strategy/middleware ordering and failure handling differ",
  middleware: "T2 auth middleware: route matching and redirect-on-deny models differ fundamentally; manual rewrite required",
  guard: "T1 route guard: redirect target and return-url handling differ",
  oauth: "T1 oauth: provider config, scopes and callback handling differ per library",
  user: "T1 current user: user object shape and freshness (cached vs fetched) differ",
});

// i18n. Message format (ICU vs i18next plurals vs gettext), locale
// negotiation and fallback chains are T2; hook/component/provider and
// translate-function names map.
defineGroup("i18n", [
  M("i18next", "typescript", ["i18next"], {
    instance: "i18next", init: "i18next.init",
    create: "createInstance", t: "i18next.t",
    changeLanguage: "i18next.changeLanguage", locale: "i18next.language",
    resource: "i18next.addResourceBundle",
  }),
  M("reacti18next", "typescript", ["react-i18next"], {
    hook: "useTranslation", component: "Trans",
    provider: "I18nextProvider", init: "initReactI18next",
    hoc: "withTranslation", instance: "getI18n",
    changeLanguage: "i18n.changeLanguage",
  }),
  M("vuei18n", "typescript", ["vue-i18n"], {
    init: "createI18n", hook: "useI18n", component: "I18nT",
    legacy: "VueI18n",
  }),
  M("nextintl", "typescript", ["next-intl"], {
    hook: "useTranslations", locale: "useLocale",
    formatter: "useFormatter", provider: "NextIntlClientProvider",
    messages: "useMessages", now: "useNow", timeZone: "useTimeZone",
  }),
  M("reactintl", "typescript", ["react-intl"], {
    provider: "IntlProvider", hook: "useIntl",
    component: "FormattedMessage", defineMessages: "defineMessages",
    defineMessage: "defineMessage", create: "createIntl",
    t: "intl.formatMessage", cache: "createIntlCache",
    dateComponent: "FormattedDate", numberComponent: "FormattedNumber",
  }),
  M("lingui", "typescript", ["@lingui/react", "@lingui/core"], {
    provider: "I18nProvider", hook: "useLingui", component: "Trans",
    t: "t", instance: "i18n", changeLanguage: "i18n.activate",
    load: "i18n.load", locale: "i18n.locale",
    defineMessage: "defineMessage",
  }),
  M("sveltei18n", "typescript", ["svelte-i18n"], {
    init: "init", locale: "locale", t: "t", messages: "addMessages",
    loading: "isLoading", dateFormat: "date", numberFormat: "number",
    timeFormat: "time",
  }),
], {
  hook: "T1 i18n hook: namespace/key typing, suspense and fallback behaviour differ per library",
  t: "T2 message format: ICU vs i18next plural/context syntax and interpolation differ fundamentally; messages must be rewritten by hand",
  provider: "T1 i18n provider: locale/messages plumbing and SSR hydration differ",
  init: "T2 i18n init: resource loading, fallback chains and locale detection have no name-level equivalent; manual rewrite required",
  component: "T1 translated component: rich-text tag mapping and values interpolation differ",
  locale: "T1 locale: negotiation, persistence and change propagation differ",
  create: "T1 i18n instance: instance scoping and resource-store shape differ",
  changeLanguage: "T1 language switch: async resource loading and re-render propagation differ",
  instance: "T1 i18n instance: singleton vs scoped instance semantics differ",
});

// Animation. Declarative component (framer-motion/react-spring) vs
// imperative timeline (gsap/anime) vs WAAPI helpers (motion) vs
// keyframe playback (lottie): animate/spring/scroll names map,
// easing, interruption and layout-animation models are T2.
defineGroup("animation", [
  M("framermotion", "typescript", ["framer-motion"], {
    component: "motion", presence: "AnimatePresence",
    spring: "useSpring", scroll: "useScroll", transform: "useTransform",
    animate: "animate", controls: ["useAnimation", "useAnimationControls"],
    inView: "useInView", reducedMotion: "useReducedMotion",
    motionValue: "useMotionValue", layout: "LayoutGroup",
    play: "controls.start", stop: "controls.stop",
  }),
  M("reactspring", "typescript", ["@react-spring/web"], {
    component: "animated", spring: "useSpring",
    transition: "useTransition", trail: "useTrail", chain: "useChain",
    scroll: "useScroll", inView: "useInView",
    reducedMotion: "useReducedMotion", play: "api.start",
    pause: "api.pause", stop: "api.stop", config: "config",
  }),
  M("gsap", "typescript", ["gsap"], {
    root: "gsap", animate: "gsap.to", from: "gsap.from",
    timeline: "gsap.timeline", register: "gsap.registerPlugin",
    scroll: "ScrollTrigger", ticker: "gsap.ticker", set: "gsap.set",
    defaults: "gsap.defaults", utils: "gsap.utils",
    context: "gsap.context", matchMedia: "gsap.matchMedia",
  }),
  // anime.js v3 surface (anime.*); v4 renamed these to bare
  // animate/stagger/createTimeline — version must be checked by hand.
  M("animejs", "typescript", ["animejs"], {
    animate: "anime", timeline: "anime.timeline",
    stagger: "anime.stagger", set: "anime.set", remove: "anime.remove",
    play: "animation.play", pause: "animation.pause",
    restart: "animation.restart", seek: "animation.seek",
    speed: "anime.speed",
  }),
  M("motion", "typescript", ["motion"], {
    animate: "animate", scroll: "scroll", inView: "inView",
    timeline: "timeline", stagger: "stagger", hover: "hover",
    press: "press", spring: "spring", glide: "glide",
  }),
  M("lottie", "typescript", ["lottie-web"], {
    root: "lottie", animate: "lottie.loadAnimation",
    play: "lottie.play", pause: "lottie.pause", stop: "lottie.stop",
    destroy: "lottie.destroy", setSpeed: "lottie.setSpeed",
    goToAndPlay: "lottie.goToAndPlay",
  }),
], {
  animate: "T2 animation model: declarative vs imperative vs WAAPI vs keyframe playback differ fundamentally; manual rewrite required",
  spring: "T1 spring: stiffness/damping/mass parameterisation and rest thresholds differ per library",
  scroll: "T1 scroll animation: trigger points, scrubbing and pinning semantics differ",
  component: "T1 animated component: prop/style interpolation and layout animation differ",
  timeline: "T1 timeline: sequencing, labels and timeScale semantics differ",
  presence: "T2 exit animation: unmount/exit coordination has no imperative equivalent; manual rewrite required",
  play: "T1 playback control: interruption, reversal and completion callbacks differ",
  root: "T1 animation root: global defaults and ticker/RAF ownership differ",
  stagger: "T1 stagger: distribution, grid and easing of staggered delays differ",
  inView: "T1 in-view trigger: threshold, once-vs-repeat and margin semantics differ",
});

// Graphics (3D + 2D canvas). Scene-graph, material/shader, asset
// pipeline and render-loop ownership are T2; scene/group/texture/
// camera/component names map. Konva/fabric are 2D canvas scene
// graphs — they pair on scene/group/shape names only.
defineGroup("graphics", [
  M("three", "typescript", ["three"], {
    scene: "Scene", camera: ["PerspectiveCamera", "OrthographicCamera"],
    renderer: "WebGLRenderer", mesh: "Mesh", group: "Group",
    vector: "Vector3", color: "Color", material: "MeshStandardMaterial",
    geometry: "BoxGeometry", light: "DirectionalLight",
    texture: "TextureLoader", raycaster: "Raycaster", clock: "Clock",
    animation: "AnimationMixer", controls: "OrbitControls",
  }),
  M("babylon", "typescript", ["@babylonjs/core"], {
    scene: "Scene", camera: ["FreeCamera", "ArcRotateCamera"],
    renderer: "Engine", mesh: "Mesh", group: "TransformNode",
    vector: "Vector3", color: "Color3", material: "StandardMaterial",
    light: "DirectionalLight", texture: "Texture",
    animation: "Animation", ray: "Ray",
  }),
  M("pixi", "typescript", ["pixi.js"], {
    app: "Application", scene: "Container", sprite: "Sprite",
    graphics: "Graphics", texture: "Texture", text: "Text",
    renderer: ["Renderer", "WebGLRenderer"], ticker: "Ticker",
    assets: "Assets", filter: "Filter",
  }),
  M("playcanvas", "typescript", ["playcanvas"], {
    app: "Application", entity: "Entity", scene: "Scene",
    vector: "Vec3", color: "Color", material: "StandardMaterial",
    texture: "Texture", asset: "Asset", script: "createScript",
    light: "LightComponent", camera: "CameraComponent",
  }),
  M("konva", "typescript", ["konva"], {
    root: "Konva", scene: "Konva.Stage", layer: "Konva.Layer",
    shape: "Konva.Rect", group: "Konva.Group", image: "Konva.Image",
    text: "Konva.Text", animation: "Konva.Animation",
    tween: "Konva.Tween", circle: "Konva.Circle", line: "Konva.Line",
  }),
  M("fabric", "typescript", ["fabric"], {
    root: "fabric", scene: "fabric.Canvas", shape: "fabric.Rect",
    group: "fabric.Group", image: "fabric.Image", text: "fabric.Text",
    circle: "fabric.Circle", line: "fabric.Line", path: "fabric.Path",
    activeSelection: "fabric.ActiveSelection",
  }),
], {
  scene: "T2 scene graph: transform, culling, lighting and render-loop ownership differ fundamentally; manual rewrite required",
  renderer: "T2 renderer: WebGL/WebGPU backend, context and resize handling differ fundamentally; manual rewrite required",
  texture: "T1 texture: loading, colour space, mipmaps and disposal semantics differ",
  animation: "T1 animation: mixer/clip vs tween vs canvas redraw models differ",
  group: "T1 group node: transform inheritance and pivot semantics differ",
  camera: "T1 camera: projection, controls and near/far conventions differ",
  material: "T2 material/shader: PBR parameters and shader authoring have no name-level equivalent; manual rewrite required",
  app: "T1 app bootstrap: canvas ownership, ticker and resize behaviour differ",
  root: "T1 graphics root: global namespace vs module exports differ; import shape must be re-checked",
  text: "T1 text rendering: font loading, layout and resolution scaling differ",
});

// Maps. Tile/vector basemap, style spec, projection and layer models
// are T2 (Leaflet raster vs MapLibre/Mapbox GL vector styles vs
// OpenLayers projections vs Google hosted); map/marker/popup names
// map. deck.gl is a data-overlay layer system, not a basemap.
defineGroup("maps", [
  M("leaflet", "typescript", ["leaflet"], {
    root: "L", map: "L.map", marker: "L.marker", popup: "L.popup",
    tileLayer: "L.tileLayer", circle: "L.circle", polygon: "L.polygon",
    polyline: "L.polyline", latLng: "L.latLng", control: "L.control",
    icon: "L.icon", geojson: "L.geoJSON", layer: "L.layerGroup",
  }),
  M("maplibre", "typescript", ["maplibre-gl"], {
    root: "maplibregl", map: ["maplibregl.Map", "Map"],
    marker: ["maplibregl.Marker", "Marker"],
    popup: ["maplibregl.Popup", "Popup"],
    control: "maplibregl.NavigationControl",
    lngLat: "maplibregl.LngLat", scale: "maplibregl.ScaleControl",
    geolocate: "maplibregl.GeolocateControl",
    attribution: "maplibregl.AttributionControl",
  }),
  M("mapbox", "typescript", ["mapbox-gl"], {
    root: "mapboxgl", map: "mapboxgl.Map", marker: "mapboxgl.Marker",
    popup: "mapboxgl.Popup", control: "mapboxgl.NavigationControl",
    lngLat: "mapboxgl.LngLat", accessToken: "mapboxgl.accessToken",
    scale: "mapboxgl.ScaleControl",
    geolocate: "mapboxgl.GeolocateControl",
  }),
  M("openlayers", "typescript", ["ol"], {
    map: "Map", view: "View", tileLayer: "Tile", source: "OSM",
    feature: "Feature", popup: "Overlay", projection: "fromLonLat",
    geojson: "GeoJSON", layer: "VectorLayer", control: "defaults",
    icon: "Icon", style: "Style", point: "Point",
  }),
  M("googlemaps", "typescript", ["@googlemaps/js-api-loader"], {
    loader: "Loader", map: "google.maps.Map",
    marker: ["google.maps.Marker", "google.maps.marker.AdvancedMarkerElement"],
    popup: "google.maps.InfoWindow", latLng: "google.maps.LatLng",
    circle: "google.maps.Circle", polygon: "google.maps.Polygon",
    polyline: "google.maps.Polyline", geocoder: "google.maps.Geocoder",
    directions: "google.maps.DirectionsService",
    places: "google.maps.places.PlacesService",
  }),
  M("deckgl", "typescript", ["@deck.gl/core", "@deck.gl/layers"], {
    map: "Deck", layer: ["ScatterplotLayer", "GeoJsonLayer"],
    view: "MapView", layerBase: "Layer",
    coordinate: "COORDINATE_SYSTEM", controller: "MapController",
  }),
], {
  map: "T2 basemap: tile/vector style spec, projection and layer model differ fundamentally; manual rewrite required",
  marker: "T1 marker: DOM vs symbol-layer markers, anchoring and clustering differ",
  popup: "T1 popup: anchoring, close behaviour and HTML sanitisation differ",
  tileLayer: "T1 tile layer: URL template, attribution and retina handling differ",
  layer: "T2 layer model: raster/vector/data layer composition has no name-level equivalent; manual rewrite required",
  root: "T1 maps root: global namespace vs module exports differ; import shape must be re-checked",
  geojson: "T1 geojson: source/layer split, styling and update semantics differ",
  control: "T1 map control: positioning and built-in control sets differ",
  latLng: "T1 coordinates: lat/lng argument order and projection differ per library — check every call site",
});

// ---- MEGACOOK5: realtime / queue / cache / search / payments / email ----
// Same honesty rules: alias-level only, every rename T1, concepts with
// no counterpart stay verbatim + fw/alias-unmapped, notes classify the
// semantic gap T1 (bridged, review) vs T2 (manual rewrite). A member
// is only listed where a real entrypoint/send-or-equivalent name
// exists; deliberate gaps (paddle subscription creation, mollie
// webhook signatures, lunr document deletion) stay unmapped.

// Realtime. Rooms/channels, ack, presence, reconnection and hosting
// models are T2 apart (self-hosted socket server vs hosted pub/sub
// vs SignalR hubs); only factory, send, subscribe/join and
// disconnect names map. sockjs handlers are property assignments,
// not subscriptions, and are flagged as such.
defineGroup("realtime", [
  M("socketio", "typescript", ["socket.io", "socket.io-client"], {
    factory: "Server", client: "io", on: ["io.on", "socket.on"],
    send: "socket.emit", broadcast: "io.emit", join: "socket.join",
    leave: "socket.leave", disconnect: "socket.disconnect",
    namespace: "io.of",
  }),
  M("ws", "typescript", ["ws"], {
    factory: "WebSocketServer", client: "WebSocket", on: "wss.on",
    send: "ws.send", disconnect: "ws.close", ping: "ws.ping",
    terminate: "ws.terminate",
  }),
  M("pusher", "typescript", ["pusher-js"], {
    factory: "Pusher", subscribe: "pusher.subscribe", on: "channel.bind",
    send: "channel.trigger", disconnect: "pusher.disconnect",
    unsubscribe: "pusher.unsubscribe",
  }),
  M("ably", "typescript", ["ably"], {
    factory: "Realtime", subscribe: "ably.channels.get",
    on: "channel.subscribe", send: "channel.publish",
    disconnect: "ably.close", history: "channel.history",
    presence: "channel.presence.enter",
  }),
  M("signalr", "typescript", ["@microsoft/signalr"], {
    factory: "HubConnectionBuilder", on: "connection.on",
    send: "connection.send", invoke: "connection.invoke",
    start: "connection.start", disconnect: "connection.stop",
  }),
  M("sockjs", "typescript", ["sockjs-client"], {
    factory: "SockJS", send: "sock.send", disconnect: "sock.close",
    on: "sock.onmessage", open: "sock.onopen", error: "sock.onerror",
  }),
  M("uwebsockets", "typescript", ["uWebSockets.js"], {
    factory: "App", route: "app.ws", send: "ws.send",
    subscribe: "ws.subscribe", broadcast: "ws.publish",
    listen: "app.listen", disconnect: "ws.close",
    unsubscribe: "ws.unsubscribe",
  }),
], {
  factory: "T2 realtime bootstrap: self-hosted server vs hosted pub/sub vs hub connection, auth and scaling differ fundamentally; manual rewrite required",
  send: "T1 send: event naming, serialisation, acknowledgement and client-event restrictions differ per library",
  on: "T1 event handler: handler registration vs property assignment and reconnection replay differ; check every handler",
  disconnect: "T1 disconnect: graceful close vs terminate, reason codes and reconnect policy differ",
  subscribe: "T1 subscribe: channel naming, authorisation and presence semantics differ per service",
  join: "T1 room join: rooms are server-side in socket.io and have no client pub/sub equivalent; membership must be re-modelled",
  broadcast: "T1 broadcast: fan-out scope (all, room, topic subscribers) and ordering guarantees differ",
  client: "T1 realtime client: transport fallback, reconnection backoff and auth handshake differ",
});

// Queue/jobs. Broker, delivery guarantee (at-least-once vs
// exactly-once claims), retry/backoff and concurrency models are T2;
// only enqueue, handler-registration and schedule names map.
// bee-queue createJob does not enqueue until job.save(); the rename
// is a signpost, flagged by the enqueue note. Sidekiq handler is the
// perform instance method; celery handler is the app.task decorator.
defineGroup("queue", [
  M("bullmq", "typescript", ["bullmq"], {
    queue: "Queue", handler: "Worker", add: "queue.add",
    events: "QueueEvents", flow: "FlowProducer", pause: "queue.pause",
  }),
  M("bull", "typescript", ["bull"], {
    queue: "Queue", add: "queue.add", handler: "queue.process",
    on: "queue.on", pause: "queue.pause",
  }),
  M("agenda", "typescript", ["agenda"], {
    queue: "Agenda", handler: "agenda.define", add: "agenda.now",
    schedule: "agenda.schedule", every: "agenda.every",
    start: "agenda.start", stop: "agenda.stop",
  }),
  M("pgboss", "typescript", ["pg-boss"], {
    queue: "PgBoss", add: "boss.send", handler: "boss.work",
    schedule: "boss.schedule", start: "boss.start", stop: "boss.stop",
    createQueue: "boss.createQueue",
  }),
  M("beequeue", "typescript", ["bee-queue"], {
    queue: "Queue", add: "queue.createJob", handler: "queue.process",
    on: "queue.on",
  }),
  M("celery", "python", ["celery"], {
    queue: "Celery", handler: "app.task",
    add: ["task.delay", "app.send_task"], schedule: "task.apply_async",
    shared: "shared_task",
  }),
  M("rq", "python", ["rq"], {
    queue: "Queue", handler: "Worker", add: "queue.enqueue",
    schedule: ["queue.enqueue_at", "queue.enqueue_in"],
  }),
  M("sidekiq", "ruby", ["sidekiq"], {
    queue: "Sidekiq", handler: "perform", add: "perform_async",
    schedule: ["perform_in", "perform_at"],
  }),
], {
  queue: "T2 queue backend: broker/store (redis vs postgres vs mongo), delivery guarantees and job persistence differ fundamentally; manual rewrite required",
  add: "T1 enqueue: payload serialisation, job-id deduplication, retry/backoff defaults and two-step create-then-save models differ",
  handler: "T2 job handler: concurrency, acknowledgement, timeout and failure/retry semantics differ fundamentally; manual rewrite required",
  schedule: "T1 scheduled job: delay vs absolute time, timezone and missed-run handling differ per library",
  start: "T1 queue start: worker polling, leader election and graceful-shutdown semantics differ",
  every: "T1 recurring job: cron syntax, timezone and overlap/skip policy differ; schedules must be re-checked",
  events: "T1 queue events: event names and delivery (local vs distributed) differ per library",
});

// Cache/KV. Backend (redis vs in-process vs hosted HTTP), eviction
// and consistency are T2; get/set/delete names map. TTL units differ
// (seconds vs milliseconds) and are flagged on every expire rename.
// Pub/sub exists only on the redis clients; keyv/cache-manager/
// django/rails have no publish name here and stay unmapped.
defineGroup("cache", [
  M("ioredis", "typescript", ["ioredis"], {
    factory: "Redis", get: "redis.get", set: "redis.set",
    del: "redis.del", expire: "redis.expire", ttl: "redis.ttl",
    publish: "redis.publish", subscribe: "redis.subscribe",
    pipeline: "redis.pipeline", multi: "redis.multi", incr: "redis.incr",
  }),
  M("noderedis", "typescript", ["redis"], {
    factory: "createClient", get: "client.get", set: "client.set",
    del: "client.del", expire: "client.expire", ttl: "client.ttl",
    publish: "client.publish", subscribe: "client.subscribe",
    connect: "client.connect", multi: "client.multi", incr: "client.incr",
  }),
  M("upstash", "typescript", ["@upstash/redis"], {
    factory: "Redis", get: "redis.get", set: "redis.set",
    del: "redis.del", expire: "redis.expire", ttl: "redis.ttl",
    pipeline: "redis.pipeline", incr: "redis.incr",
  }),
  M("keyv", "typescript", ["keyv"], {
    factory: "Keyv", get: "keyv.get", set: "keyv.set",
    del: "keyv.delete", clear: "keyv.clear", has: "keyv.has",
    disconnect: "keyv.disconnect",
  }),
  M("cachemanager", "typescript", ["cache-manager"], {
    factory: "caching", get: "cache.get", set: "cache.set",
    del: "cache.del", clear: "cache.reset", wrap: "cache.wrap",
    ttl: "cache.ttl",
  }),
  M("memcached", "typescript", ["memcached"], {
    factory: "Memcached", get: "memcached.get", set: "memcached.set",
    del: "memcached.del", clear: "memcached.flush",
    expire: "memcached.touch", incr: "memcached.incr",
  }),
  M("djangocache", "python", ["django.core.cache"], {
    get: "cache.get", set: "cache.set", del: "cache.delete",
    clear: "cache.clear", addOnly: "cache.add", expire: "cache.touch",
    wrap: "cache.get_or_set", incr: "cache.incr", ttl: "cache.ttl",
  }),
  M("railscache", "ruby", ["active_support"], {
    get: "Rails.cache.read", set: "Rails.cache.write",
    del: "Rails.cache.delete", clear: "Rails.cache.clear",
    wrap: "Rails.cache.fetch", incr: "Rails.cache.increment",
  }),
], {
  factory: "T2 cache backend: redis vs memcached vs in-process vs hosted HTTP, eviction and consistency differ fundamentally; manual rewrite required",
  get: "T1 cache get: serialisation, miss sentinel (null vs undefined) and stampede behaviour differ",
  set: "T1 cache set: TTL argument position/units and serialisation differ; check every call site",
  del: "T1 cache delete: single vs multi-key and missing-key result differ per library",
  expire: "T1 cache expire: TTL units differ (seconds vs milliseconds) and touch-vs-expire semantics differ; verify units by hand",
  publish: "T2 cache pub/sub: redis pub/sub has no keyv/cache-manager/django/rails equivalent; manual rewrite required",
  clear: "T2 cache clear: flush scope (own namespace vs whole server) differs fundamentally; manual rewrite required",
  wrap: "T1 cache wrap/fetch: block evaluation, race/stampede protection and TTL handling differ",
  incr: "T1 cache increment: atomicity, initial value and overflow behaviour differ per backend",
});

// Search. Hosted index vs in-memory index, query DSL and ranking are
// T2; only client, search and document add/delete names map. Algolia
// names are the v4 client surface (initIndex/saveObject); v5 renamed
// them, so version must be checked by hand. Lunr indexes are
// immutable once built: it has no delete concept and stays unmapped.
defineGroup("search", [
  M("elasticsearch", "typescript", ["@elastic/elasticsearch"], {
    client: "Client", search: "client.search",
    addDocument: "client.index", delete: "client.delete",
    update: "client.update", getDoc: "client.get",
    createIndex: "client.indices.create", count: "client.count",
  }),
  M("opensearch", "typescript", ["@opensearch-project/opensearch"], {
    client: "Client", search: "client.search",
    addDocument: "client.index", delete: "client.delete",
    update: "client.update", getDoc: "client.get",
    createIndex: "client.indices.create", count: "client.count",
  }),
  M("algolia", "typescript", ["algoliasearch"], {
    client: "algoliasearch", search: "index.search",
    addDocument: "index.saveObject", delete: "index.deleteObject",
    update: "index.partialUpdateObject", getDoc: "index.getObject",
    createIndex: "client.initIndex", clear: "index.clearObjects",
  }),
  M("meilisearch", "typescript", ["meilisearch"], {
    client: "MeiliSearch", search: "index.search",
    addDocument: "index.addDocuments", delete: "index.deleteDocument",
    update: "index.updateDocuments", getDoc: "index.getDocument",
    createIndex: "client.createIndex", settings: "index.updateSettings",
  }),
  M("typesense", "typescript", ["typesense"], {
    client: "Client", search: "documents.search",
    addDocument: "documents.create", delete: "documents.delete",
    update: "documents.update", createIndex: "collections.create",
  }),
  M("lunr", "typescript", ["lunr"], {
    client: "lunr", search: "idx.search", addDocument: "builder.add",
    field: "builder.field", ref: "builder.ref",
  }),
  M("minisearch", "typescript", ["minisearch"], {
    client: "MiniSearch", search: "miniSearch.search",
    addDocument: "miniSearch.add", addMany: "miniSearch.addAll",
    delete: ["miniSearch.remove", "miniSearch.discard"],
    autoSuggest: "miniSearch.autoSuggest",
  }),
  M("fusejs", "typescript", ["fuse.js"], {
    client: "Fuse", search: "fuse.search", addDocument: "fuse.add",
    delete: "fuse.remove", replace: "fuse.setCollection",
  }),
], {
  client: "T2 search client: hosted/clustered index vs in-memory index, credentials and scaling differ fundamentally; manual rewrite required",
  search: "T2 search query: query DSL, ranking, typo tolerance, faceting and pagination differ fundamentally; queries must be rewritten by hand",
  addDocument: "T1 index document: document-id field, partial vs replace semantics and indexing latency (sync vs async task) differ",
  delete: "T1 delete document: missing-document behaviour and async deletion tasks differ per engine",
  createIndex: "T2 index creation: schema/mapping, analyzers and settings have no name-level equivalent; manual rewrite required",
  update: "T1 update document: partial-update merge semantics and scripted updates differ per engine",
  getDoc: "T1 get document: realtime vs near-realtime visibility differs per engine",
});

// Payments. Money movement is T2 throughout: auth/capture, 3-D
// Secure, idempotency, minor-unit amounts and webhook verification
// have no rename-level equivalent. Only client, charge/order,
// customer and refund names map as signposts. Deliberate gaps:
// paddle subscriptions are created via checkout/transaction (no
// create name), mollie has no webhook signature helper (fetch the
// payment by id instead); both stay unmapped, never faked. Square
// names are the paymentsApi-era SDK surface; check SDK version.
defineGroup("payments", [
  M("stripe", "typescript", ["stripe"], {
    client: "Stripe", charge: "stripe.paymentIntents.create",
    checkout: "stripe.checkout.sessions.create",
    customer: "stripe.customers.create",
    subscription: "stripe.subscriptions.create",
    refund: "stripe.refunds.create",
    webhook: "stripe.webhooks.constructEvent",
    price: "stripe.prices.create", product: "stripe.products.create",
  }),
  M("paddle", "typescript", ["@paddle/paddle-node-sdk"], {
    client: "Paddle", charge: "paddle.transactions.create",
    customer: "paddle.customers.create",
    refund: "paddle.adjustments.create",
    webhook: "paddle.webhooks.unmarshal",
    price: "paddle.prices.create", product: "paddle.products.create",
  }),
  M("razorpay", "typescript", ["razorpay"], {
    client: "Razorpay", charge: "razorpay.orders.create",
    customer: "razorpay.customers.create",
    subscription: "razorpay.subscriptions.create",
    refund: "razorpay.payments.refund",
    webhook: "validateWebhookSignature", price: "razorpay.plans.create",
  }),
  M("square", "typescript", ["square"], {
    client: "Client", charge: "client.paymentsApi.createPayment",
    customer: "client.customersApi.createCustomer",
    subscription: "client.subscriptionsApi.createSubscription",
    refund: "client.refundsApi.refundPayment",
    webhook: "WebhooksHelper.isValidWebhookEventSignature",
  }),
  M("braintree", "typescript", ["braintree"], {
    client: "BraintreeGateway", charge: "gateway.transaction.sale",
    customer: "gateway.customer.create",
    subscription: "gateway.subscription.create",
    refund: "gateway.transaction.refund",
    webhook: "gateway.webhookNotification.parse",
    clientToken: "gateway.clientToken.generate",
  }),
  M("mollie", "typescript", ["@mollie/api-client"], {
    client: "createMollieClient", charge: "mollie.payments.create",
    customer: "mollie.customers.create",
    subscription: "mollie.customerSubscriptions.create",
    refund: "mollie.paymentRefunds.create",
  }),
], {
  client: "T2 payment client: credentials, environment (test/live) and merchant-of-record model differ fundamentally; manual rewrite required",
  charge: "T2 charge: auth/capture flow, 3-D Secure, idempotency keys and minor-unit amounts differ fundamentally; manual rewrite required",
  customer: "T1 payment customer: stored payment-method attachment and deduplication differ per provider",
  subscription: "T2 subscription: billing cycles, proration, dunning and trial semantics differ fundamentally; manual rewrite required",
  refund: "T1 refund: partial-refund limits, fee handling and settlement timing differ per provider",
  webhook: "T2 webhook verification: signature scheme, timestamp tolerance and event catalogue differ fundamentally; manual rewrite required",
  checkout: "T1 hosted checkout: redirect flow, success/cancel handling and tax collection differ per provider",
  price: "T1 price/plan: recurring interval, currency and tax-inclusive modelling differ per provider",
});

// Email (transactional). Transport, deliverability, template and
// domain-verification models are T2; only client and send names map.
// Provider templates (postmark/SES) have no nodemailer/django
// equivalent and stay unmapped against them.
defineGroup("email", [
  M("resend", "typescript", ["resend"], {
    client: "Resend", send: "resend.emails.send",
    get: "resend.emails.get", batch: "resend.batch.send",
    domain: "resend.domains.create",
  }),
  M("sendgrid", "typescript", ["@sendgrid/mail"], {
    client: "sgMail", send: "sgMail.send", batch: "sgMail.sendMultiple",
    apiKey: "sgMail.setApiKey",
  }),
  M("mailgun", "typescript", ["mailgun.js"], {
    client: "Mailgun", send: "mg.messages.create",
    domain: "mg.domains.create",
  }),
  M("postmark", "typescript", ["postmark"], {
    client: "ServerClient", send: "client.sendEmail",
    template: "client.sendEmailWithTemplate",
    batch: "client.sendEmailBatch",
  }),
  M("nodemailer", "typescript", ["nodemailer"], {
    client: "createTransport", send: "transporter.sendMail",
    verify: "transporter.verify", testAccount: "createTestAccount",
  }),
  M("ses", "typescript", ["@aws-sdk/client-ses"], {
    client: "SESClient", send: "client.send",
    command: "SendEmailCommand", template: "SendTemplatedEmailCommand",
    verifyIdentity: "VerifyEmailIdentityCommand",
  }),
  M("djangoemail", "python", ["django.core.mail"], {
    client: "get_connection", send: "send_mail",
    message: "EmailMessage", multi: "EmailMultiAlternatives",
    batch: "send_mass_mail",
  }),
], {
  client: "T2 email transport: hosted API vs SMTP vs framework backend, credentials and sending limits differ fundamentally; manual rewrite required",
  send: "T1 email send: message shape, attachment encoding, headers and error/bounce handling differ per provider",
  batch: "T1 batch send: per-message personalisation, partial-failure and rate-limit semantics differ",
  template: "T2 email template: provider-hosted templates vs local rendering have no name-level equivalent; manual rewrite required",
  domain: "T2 sending domain: SPF/DKIM/DMARC verification flow differs fundamentally; manual DNS work required",
  verify: "T1 transport verify: connection/auth check semantics differ per transport",
});

// ---- MEGACOOK6: logging / storage / sms / analytics / errortracking /
// pdf / image ----
// Same honesty rules: alias-level only, every rename T1, concepts with
// no counterpart stay verbatim + fw/alias-unmapped, notes classify the
// semantic gap T1 (bridged, review) vs T2 (manual rewrite). Deliberate
// gaps stay unmapped: azureblob presign (SAS generation is not a
// getSignedUrl), cloudinary get/presign (delivery-URL model, no object
// fetch), posthog page (capture of a pageview event, no page name in
// the table), reactpdf page/text against imperative pdf writers.

// Logging. Sink/transport wiring, structured-field vs printf-style
// arguments and level vocabularies are T2/T1 apart; only factory,
// level-method, child/context and flush names map. loguru's warn is
// logger.warning (no logger.warn in the table), zap/logrus level
// methods are capitalised, and fatal differs: zap/logrus fatal exits
// the process, winston/pino/bunyan fatal is just a level.
defineGroup("logging", [
  M("winston", "typescript", ["winston"], {
    factory: "createLogger", info: "logger.info", warn: "logger.warn",
    error: "logger.error", debug: "logger.debug",
    verbose: "logger.verbose", child: "logger.child", add: "logger.add",
  }),
  M("pino", "typescript", ["pino"], {
    factory: "pino", info: "logger.info", warn: "logger.warn",
    error: "logger.error", debug: "logger.debug", fatal: "logger.fatal",
    child: "logger.child", flush: "logger.flush",
  }),
  M("bunyan", "typescript", ["bunyan"], {
    factory: "createLogger", info: "log.info", warn: "log.warn",
    error: "log.error", debug: "log.debug", fatal: "log.fatal",
    child: "log.child", add: "log.addStream",
  }),
  M("log4js", "typescript", ["log4js"], {
    factory: "getLogger", configure: "configure", info: "logger.info",
    warn: "logger.warn", error: "logger.error", debug: "logger.debug",
    fatal: "logger.fatal",
  }),
  // loguru has no factory: a preconfigured `logger` singleton is
  // imported ready-made, so createLogger/get_logger -> loguru stays
  // unmapped instead of renaming the logger root itself.
  M("loguru", "python", ["loguru"], {
    info: "logger.info", warn: "logger.warning",
    error: "logger.error", debug: "logger.debug",
    success: "logger.success", child: "logger.bind", add: "logger.add",
    exception: "logger.exception", catch: "logger.catch",
  }),
  M("structlog", "python", ["structlog"], {
    factory: "get_logger", configure: "structlog.configure",
    info: "logger.info", warn: "logger.warning", error: "logger.error",
    debug: "logger.debug", child: "logger.bind",
  }),
  M("zap", "go", ["go.uber.org/zap"], {
    factory: ["NewProduction", "NewDevelopment", "NewExample"],
    info: "logger.Info", warn: "logger.Warn", error: "logger.Error",
    debug: "logger.Debug", fatal: "logger.Fatal", child: "logger.With",
    sugar: "logger.Sugar", flush: "logger.Sync", field: "zap.String",
  }),
  M("logrus", "go", ["github.com/sirupsen/logrus"], {
    factory: "New", info: "log.Info", warn: ["log.Warn", "log.Warning"],
    error: "log.Error", debug: "log.Debug", fatal: "log.Fatal",
    child: ["log.WithField", "log.WithFields"], level: "log.SetLevel",
    format: "log.SetFormatter",
  }),
], {
  factory: "T2 logger bootstrap: sink/transport wiring, format/encoder and sampling differ fundamentally; manual rewrite required",
  info: "T1 log info: structured fields vs printf-style arguments and message/field ordering differ per library",
  warn: "T1 log warn: warning vs warn naming and level filtering differ; check the level is enabled in the target",
  error: "T1 log error: error-object serialisation and stack capture differ per library",
  debug: "T1 log debug: debug enablement (env/level) and call-site overhead differ per library",
  fatal: "T1 log fatal: zap/logrus fatal exits the process, winston/pino/bunyan fatal is only a level; exit behaviour must be re-checked",
  child: "T1 child logger: bound-field inheritance, mutability and context propagation differ per library",
  add: "T2 log sink: transports/streams/handlers have no name-level equivalent; manual rewrite required",
  configure: "T2 logger configuration: appenders/categories/processors differ fundamentally; manual rewrite required",
  flush: "T1 log flush: buffered vs synchronous writes and flush-on-exit semantics differ",
  exception: "T1 log exception: traceback capture and chaining differ per library",
});

// Object storage. Bucket/container model, consistency, versioning and
// presigning are T2; only client and put/get/delete/list names map.
// s3/boto3 put/get are command/object shapes, not execution (s3 needs
// client.send), cloudinary has no object get/presign (delivery URLs),
// and azureblob presign is omitted: SAS generation is a different
// flow, not a signed-URL getter.
defineGroup("storage", [
  M("s3", "typescript", ["@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner"], {
    client: "S3Client", put: "PutObjectCommand", get: "GetObjectCommand",
    del: "DeleteObjectCommand", list: "ListObjectsV2Command",
    head: "HeadObjectCommand", presign: "getSignedUrl", send: "client.send",
  }),
  M("gcs", "typescript", ["@google-cloud/storage"], {
    client: "Storage", bucket: "storage.bucket",
    put: ["file.save", "bucket.upload"], get: "file.download",
    del: "file.delete", list: "bucket.getFiles",
    presign: "file.getSignedUrl", exists: "file.exists",
  }),
  M("azureblob", "typescript", ["@azure/storage-blob"], {
    client: "BlobServiceClient",
    container: "blobServiceClient.getContainerClient",
    put: ["blockBlobClient.upload", "blockBlobClient.uploadData"],
    get: "blobClient.download", del: "blobClient.delete",
    list: "containerClient.listBlobsFlat", exists: "blobClient.exists",
  }),
  M("minio", "typescript", ["minio"], {
    client: "Client", put: "minioClient.putObject",
    get: "minioClient.getObject", del: "minioClient.removeObject",
    list: "minioClient.listObjects",
    presign: ["minioClient.presignedGetObject", "minioClient.presignedPutObject"],
    createBucket: "minioClient.makeBucket",
  }),
  M("cloudinary", "typescript", ["cloudinary"], {
    client: "v2", put: "cloudinary.uploader.upload",
    del: "cloudinary.uploader.destroy", list: "cloudinary.api.resources",
    rename: "cloudinary.uploader.rename",
    sign: "cloudinary.utils.api_sign_request",
  }),
  M("boto3", "python", ["boto3"], {
    client: ["boto3.client", "boto3.resource"], put: "s3.put_object",
    get: "s3.get_object", del: "s3.delete_object",
    list: "s3.list_objects_v2", head: "s3.head_object",
    presign: "s3.generate_presigned_url", uploadFile: "s3.upload_file",
    downloadFile: "s3.download_file",
  }),
], {
  client: "T2 storage client: credentials, region/endpoint and bucket-vs-container model differ fundamentally; manual rewrite required",
  put: "T1 object put: command construction vs direct upload, multipart thresholds and content-type defaults differ; s3 still needs client.send",
  get: "T1 object get: stream vs buffer vs file download and range/conditional semantics differ per library",
  del: "T1 object delete: versioning, soft-delete and missing-key behaviour differ per provider",
  list: "T2 object list: pagination/continuation tokens, prefix/delimiter and eventual-consistency semantics differ fundamentally; manual rewrite required",
  presign: "T2 presigned URL: signing scheme, expiry limits and method binding differ fundamentally; manual rewrite required",
  exists: "T1 object exists: head-request cost and error-vs-false semantics differ per library",
  head: "T1 object head/metadata: metadata field names and casing differ per provider",
});

// SMS. Sender-id/number provisioning, segment encoding, delivery
// receipts and compliance are T2; only client and send names map.
// sns send is a PublishCommand construction (needs client.send), and
// telnyx call is omitted: its call-control model has no calls.create
// equivalent in this table.
defineGroup("sms", [
  M("twilio", "typescript", ["twilio"], {
    client: "Twilio", send: "client.messages.create",
    call: "client.calls.create", list: "client.messages.list",
  }),
  M("vonage", "typescript", ["@vonage/server-sdk"], {
    client: "Vonage", send: "vonage.sms.send",
    call: "vonage.voice.createOutboundCall",
  }),
  M("messagebird", "typescript", ["messagebird"], {
    client: "init", send: "messagebird.messages.create",
    balance: "messagebird.balance.read",
  }),
  M("plivo", "typescript", ["plivo"], {
    client: "Client", send: "client.messages.create",
    call: "client.calls.create",
  }),
  M("telnyx", "typescript", ["telnyx"], {
    client: "Telnyx", send: "telnyx.messages.create",
  }),
  M("sns", "typescript", ["@aws-sdk/client-sns"], {
    client: "SNSClient", send: "PublishCommand",
    topic: "CreateTopicCommand", subscribe: "SubscribeCommand",
    sendCommand: "client.send",
  }),
], {
  client: "T2 sms client: credentials, sender-id/number provisioning and regional compliance differ fundamentally; manual rewrite required",
  send: "T1 sms send: sender format, segment/encoding rules, delivery receipts and error shapes differ; sns PublishCommand still needs client.send",
  call: "T2 voice call: call-control/webhook models differ fundamentally; manual rewrite required",
  list: "T1 message list: pagination and retention windows differ per provider",
  subscribe: "T1 topic subscribe: protocol/confirmation flow differs per provider",
});

// Product analytics. Identity merging, consent/autocapture and event
// schema are T2; only init/client, track, identify, page, group,
// reset and flush names map. Amplitude's bare init/track/identify
// rename wherever unbound (shadow-protected when locally bound).
// posthog page is omitted: pageview is a captured event there, not a
// page() name in this table.
defineGroup("analytics", [
  M("posthog", "typescript", ["posthog-js"], {
    init: "posthog.init", track: "posthog.capture",
    identify: "posthog.identify", reset: "posthog.reset",
    group: "posthog.group", setPerson: "posthog.setPersonProperties",
    optOut: "posthog.opt_out_capturing",
    featureFlag: "posthog.isFeatureEnabled",
  }),
  M("mixpanel", "typescript", ["mixpanel-browser"], {
    init: "mixpanel.init", track: "mixpanel.track",
    identify: "mixpanel.identify", page: "mixpanel.track_pageview",
    reset: "mixpanel.reset", setPerson: "mixpanel.people.set",
    alias: "mixpanel.alias", optOut: "mixpanel.opt_out_tracking",
  }),
  M("amplitude", "typescript", ["@amplitude/analytics-browser"], {
    init: "init", track: "track", identify: "identify", reset: "reset",
    setUser: "setUserId", group: "groupIdentify", optOut: "setOptOut",
    flush: "flush",
  }),
  M("segment", "typescript", ["@segment/analytics-node"], {
    client: "Analytics", track: "analytics.track",
    identify: "analytics.identify", page: "analytics.page",
    group: "analytics.group", alias: "analytics.alias",
    flush: "analytics.flush", screen: "analytics.screen",
  }),
  M("plausible", "typescript", ["@plausible-analytics/tracker"], {
    init: "init", track: "track", page: "trackPageview",
  }),
  M("fathom", "typescript", ["fathom-client"], {
    init: "load", track: "trackEvent", page: "trackPageview",
    setSite: "setSite",
  }),
  M("rudderstack", "typescript", ["@rudderstack/rudder-sdk-node"], {
    client: "Analytics", track: "client.track",
    identify: "client.identify", page: "client.page",
    group: "client.group", alias: "client.alias", flush: "client.flush",
  }),
], {
  init: "T2 analytics init: autocapture, consent defaults, session/device id and data residency differ fundamentally; manual rewrite required",
  client: "T2 analytics client: write-key/source model, batching and destination routing differ fundamentally; manual rewrite required",
  track: "T1 analytics track: event naming, property schema and timestamp/session attribution differ per vendor",
  identify: "T2 analytics identify: anonymous-to-known identity merging and aliasing rules differ fundamentally; manual rewrite required",
  page: "T1 analytics page: automatic vs explicit pageview and referrer/UTM capture differ per vendor",
  group: "T1 analytics group: group traits, membership cardinality and identify-before-group ordering differ",
  reset: "T1 analytics reset: device/session id regeneration and opt-out persistence differ per vendor",
  optOut: "T2 analytics opt-out: consent persistence and legal basis handling differ fundamentally; manual rewrite required",
  flush: "T1 analytics flush: batch size/interval and flush-on-unload semantics differ",
  alias: "T1 analytics alias: alias direction and merge timing differ per vendor",
  screen: "T1 analytics screen: screen naming and previous-screen attribution differ per vendor",
  setPerson: "T2 analytics person properties: profile merge and property persistence differ fundamentally; manual rewrite required",
  setUser: "T2 analytics set user: identity merge rules differ fundamentally; manual rewrite required",
  featureFlag: "T2 analytics feature flag: flag evaluation/allocation is vendor-specific; manual rewrite required",
  setSite: "T2 fathom setSite: site-id switching is vendor-specific; manual rewrite required",
});

// Error tracking. Grouping/fingerprinting, source-map upload, PII
// scrubbing and sampling are T2; only init/client, capture, message,
// user/context and breadcrumb names map. rollbar capture covers both
// error and critical levels (synonyms, collapse reported when both
// are used in one module).
defineGroup("errortracking", [
  M("sentry", "typescript", ["@sentry/node"], {
    init: "Sentry.init", capture: "Sentry.captureException",
    message: "Sentry.captureMessage", user: "Sentry.setUser",
    breadcrumb: "Sentry.addBreadcrumb", context: "Sentry.setContext",
    tag: "Sentry.setTag", span: "Sentry.startSpan",
  }),
  M("bugsnag", "typescript", ["@bugsnag/js"], {
    init: "Bugsnag.start", capture: "Bugsnag.notify",
    breadcrumb: "Bugsnag.leaveBreadcrumb", user: "Bugsnag.setUser",
    context: "Bugsnag.addMetadata",
    featureFlag: "Bugsnag.addFeatureFlag",
  }),
  M("rollbar", "typescript", ["rollbar"], {
    client: "Rollbar", capture: ["rollbar.error", "rollbar.critical"],
    message: "rollbar.info", configure: "rollbar.configure",
  }),
  M("airbrake", "typescript", ["@airbrake/node"], {
    client: "Notifier", capture: "notifier.notify",
    filter: "notifier.addFilter",
  }),
  M("appsignal", "typescript", ["@appsignal/javascript"], {
    client: "Appsignal", capture: "appsignal.sendError",
    breadcrumb: "appsignal.addBreadcrumb",
    context: "appsignal.setTags",
  }),
  // New Relic agent is instrumentation-first: noticeError bridges
  // capture, transactions/spans have no name here and stay unmapped.
  M("newrelic", "typescript", ["newrelic"], {
    client: "newrelic", capture: "newrelic.noticeError",
    user: "newrelic.setUserId", context: "newrelic.addCustomAttribute",
    transaction: "newrelic.startWebTransaction",
  }),
  M("honeybadger", "typescript", ["@honeybadger-io/js"], {
    init: "Honeybadger.configure", capture: "Honeybadger.notify",
    context: "Honeybadger.setContext",
    breadcrumb: "Honeybadger.addBreadcrumb",
  }),
], {
  init: "T2 error-tracking init: DSN/project model, sampling, release/source-map wiring differ fundamentally; manual rewrite required",
  client: "T2 error-tracking client: project/credential model and transport batching differ fundamentally; manual rewrite required",
  capture: "T1 error capture: grouping/fingerprinting, severity mapping and handled-vs-unhandled classification differ per vendor",
  message: "T1 error message: message grouping and level vocabulary differ per vendor",
  user: "T2 error user context: PII fields, scrubbing defaults and retention differ fundamentally; manual rewrite required",
  breadcrumb: "T1 breadcrumb: category vocabulary, buffer size and auto-instrumentation differ per vendor",
  context: "T1 error context: context/tag/metadata scoping and merge order differ per vendor",
  configure: "T2 error-tracking configure: payload/person/environment model differs fundamentally; manual rewrite required",
  tag: "T1 error tag: tag cardinality, indexing and scoping differ per vendor",
  span: "T2 error span: tracing/transaction model differs fundamentally; manual rewrite required",
  featureFlag: "T2 error feature flag: flag context attached to errors is vendor-specific; manual rewrite required",
  filter: "T2 error filter: pre-send filtering/scrubbing hooks differ fundamentally; manual rewrite required",
  transaction: "T2 newrelic transaction: APM transaction model has no error-tracker equivalent; manual rewrite required",
});

// PDF generation. Layout models are T2 apart (imperative cursor vs
// document-definition vs component tree vs HTML/CSS vs flowables);
// only factory, text, save/render and addPage names map. reactpdf
// page/text/view have no imperative counterpart and stay unmapped
// against jspdf/pdfkit; its render bridges to pdfmake getBuffer,
// weasyprint write_pdf and reportlab build as output generation only.
defineGroup("pdf", [
  M("jspdf", "typescript", ["jspdf"], {
    factory: "jsPDF", text: "doc.text", save: "doc.save",
    addPage: "doc.addPage", image: "doc.addImage",
    output: "doc.output", setFont: "doc.setFont",
  }),
  M("pdfkit", "typescript", ["pdfkit"], {
    factory: "PDFDocument", text: "doc.text", addPage: "doc.addPage",
    image: "doc.image", finish: "doc.end", setFont: "doc.font",
    pipe: "doc.pipe",
  }),
  M("pdfmake", "typescript", ["pdfmake"], {
    factory: "pdfMake.createPdf", save: "pdfDoc.download",
    render: "pdfDoc.getBuffer", open: "pdfDoc.open",
    print: "pdfDoc.print",
  }),
  M("reactpdf", "typescript", ["@react-pdf/renderer"], {
    document: "Document", page: "Page", text: "Text", view: "View",
    render: ["renderToFile", "renderToBuffer", "renderToStream"],
    stylesheet: "StyleSheet",
  }),
  M("weasyprint", "python", ["weasyprint"], {
    factory: "HTML", render: "html.write_pdf", css: "CSS",
    fontConfig: "FontConfiguration",
  }),
  M("reportlab", "python", ["reportlab"], {
    factory: "SimpleDocTemplate", render: "doc.build",
    text: "Paragraph", spacer: "Spacer", table: "Table",
    pageBreak: "PageBreak",
  }),
], {
  factory: "T2 pdf document: page size/margins, font embedding and layout model differ fundamentally; manual rewrite required",
  text: "T2 pdf text: cursor coordinates vs flowable/component layout, wrapping and font metrics differ fundamentally; manual rewrite required",
  save: "T1 pdf save: browser download vs file write and filename handling differ per library",
  render: "T1 pdf render/output: sync vs async, buffer vs file vs stream and error reporting differ per library",
  addPage: "T1 pdf addPage: current-page cursor and margin reset semantics differ per library",
  image: "T1 pdf image: format support, DPI scaling and embedding differ per library",
  setFont: "T1 pdf font: built-in vs embedded fonts and style naming differ per library",
  page: "T2 pdf page component: component-tree pagination has no imperative equivalent; manual rewrite required",
});

// Image processing. Native codec dependencies, colour management and
// EXIF handling are T2; only factory/open, resize, format, save/
// buffer, rotate and crop/extract names map. nodecanvas is a drawing
// surface, not a pipeline: it shares only factory/open/buffer, and
// resize/format against it stay unmapped.
defineGroup("image", [
  // sharp() opens an existing image into a pipeline, so it is the
  // open concept (Jimp.read/Image.open), not a blank-canvas factory.
  M("sharp", "typescript", ["sharp"], {
    open: "sharp", resize: "image.resize", format: "image.toFormat",
    save: "image.toFile", buffer: "image.toBuffer",
    rotate: "image.rotate", crop: "image.extract",
    metadata: "image.metadata", composite: "image.composite",
  }),
  M("jimp", "typescript", ["jimp"], {
    open: "Jimp.read", resize: "image.resize",
    save: ["image.write", "image.writeAsync"],
    buffer: ["image.getBuffer", "image.getBufferAsync"],
    rotate: "image.rotate", crop: "image.crop", flip: "image.flip",
  }),
  M("pillow", "python", ["PIL"], {
    factory: "Image.new", open: "Image.open", resize: "image.resize",
    save: "image.save", rotate: "image.rotate", crop: "image.crop",
    convert: "image.convert", thumbnail: "image.thumbnail",
  }),
  M("nodecanvas", "typescript", ["canvas"], {
    factory: "createCanvas", open: "loadImage",
    buffer: "canvas.toBuffer", draw: "ctx.drawImage",
    text: "ctx.fillText", context: "canvas.getContext",
  }),
  M("skimage", "python", ["skimage"], {
    open: "io.imread", save: "io.imsave", resize: "transform.resize",
    convert: "color.rgb2gray", rotate: "transform.rotate",
    crop: "util.crop", threshold: "filters.threshold_otsu",
  }),
  // OpenCV arrays are BGR uint8 by default: convert/open renames do
  // not bridge channel order or dtype range (T1 notes say so).
  M("opencv", "python", ["cv2"], {
    open: "cv2.imread", save: "cv2.imwrite", resize: "cv2.resize",
    convert: "cv2.cvtColor", blur: "cv2.GaussianBlur",
    edges: "cv2.Canny", threshold: "cv2.threshold",
  }),
  M("gm", "typescript", ["gm"], {
    factory: "gm", resize: "image.resize", format: "image.setFormat",
    save: "image.write", buffer: "image.toBuffer",
    rotate: "image.rotate", crop: "image.crop", size: "image.size",
  }),
], {
  factory: "T2 image factory: native codec dependencies, colour management and EXIF defaults differ fundamentally; manual rewrite required",
  open: "T2 image open: native codec dependencies, format sniffing, animated/multi-frame handling and lazy vs eager decode differ fundamentally; manual rewrite required",
  resize: "T1 image resize: fit modes, kernel/filter choice and aspect-ratio defaults differ per library",
  format: "T1 image format: encoder options, quality scales and metadata stripping differ per library",
  save: "T1 image save: format inference from extension, async/callback shape and overwrite semantics differ",
  buffer: "T1 image buffer: output format argument position and mime naming differ per library",
  rotate: "T1 image rotate: EXIF auto-rotation, background fill and angle direction differ per library",
  crop: "T1 image crop/extract: coordinate origin, box vs region-object argument shape, bounds checking and pre/post-resize ordering differ per library",
  convert: "T1 image convert: colour-mode vocabulary and palette handling differ per library",
  metadata: "T1 image metadata: EXIF/ICC fields exposed and orientation handling differ per library",
  composite: "T1 image composite: blend modes, gravity/positioning and alpha handling differ per library",
  flip: "T1 image flip: axis naming (flip vs flop) and EXIF interaction differ per library",
  draw: "T2 image draw: canvas drawing surface has no pipeline equivalent; manual rewrite required",
  text: "T2 image text: font rendering/layout differs fundamentally; manual rewrite required",
  context: "T2 image context: canvas 2d context has no pipeline equivalent; manual rewrite required",
  size: "T1 image size: header-only vs decoded dimensions and orientation handling differ per library",
  thumbnail: "T1 image thumbnail: in-place vs new-image and aspect-ratio semantics differ per library",
  threshold: "T1 image threshold: Otsu vs fixed threshold, return shape and dtype range differ per library",
  blur: "T1 image blur: kernel/border handling and dtype range differ per library",
  edges: "T2 image edges: Canny parameters/hysteresis are algorithm-specific; manual rewrite required",
});

// ---- MEGACOOK7: templating / llm / vectordb / messaging / editor /
// spreadsheet / hashing ----
// Same honesty rules: alias-level only, every rename T1, concepts with
// no counterpart stay verbatim + fw/alias-unmapped, notes classify the
// semantic gap T1 (bridged, review) vs T2 (manual rewrite). Every
// concept in these tables carries a note, so every derived alias and
// every unmapped concept name surfaces its gap. Deliberate gaps stay
// unmapped: handlebars has no render (a compiled template is called),
// jinja2/twig autoescaping is environment config not an escape call,
// vercelai has no client class, hashlib digests are not password
// hashes, monaco has no document model name in this table.

// Templating. Syntax (delimiters, whitespace control, inheritance,
// filters) is T2 apart and never rewritten; only render/compile,
// environment/loader, escape, helper/filter registration and cache
// names map. ejs/pug/mustache/nunjucks render a string directly,
// jinja2/twig render through an environment, erb/liquidjs through an
// instance, handlebars only compiles.
defineGroup("templating", [
  M("ejs", "typescript", ["ejs"], {
    render: "render", compile: "compile", renderFile: "renderFile",
    escape: "escapeXML", clearCache: "clearCache",
  }),
  M("pug", "typescript", ["pug"], {
    render: "render", compile: "compile", renderFile: "renderFile",
    compileFile: "compileFile", precompile: "compileClient",
  }),
  // No render: handlebars.compile returns the render function itself.
  M("handlebars", "typescript", ["handlebars"], {
    compile: "compile", precompile: "precompile",
    registerHelper: "registerHelper", registerPartial: "registerPartial",
    escape: "escapeExpression", safeString: "SafeString",
  }),
  M("nunjucks", "typescript", ["nunjucks"], {
    render: "render", renderString: "renderString", compile: "compile",
    configure: "configure", environment: "Environment",
    loader: ["FileSystemLoader", "WebLoader"], template: "Template",
    addFilter: "env.addFilter", addGlobal: "env.addGlobal",
    getTemplate: "env.getTemplate",
  }),
  M("mustache", "typescript", ["mustache"], {
    render: "render", compile: "parse", escape: "escape",
    writer: "Writer", clearCache: "clearCache",
  }),
  M("jinja2", "python", ["jinja2"], {
    environment: "Environment", template: "Template",
    loader: ["FileSystemLoader", "DictLoader", "PackageLoader"],
    autoescape: "select_autoescape", render: "template.render", compile: "env.from_string",
    undefined: "Undefined",
    strictUndefined: "StrictUndefined",
  }),
  M("twig", "php", ["twig/twig"], {
    environment: "Environment",
    loader: ["FilesystemLoader", "ArrayLoader", "ChainLoader"],
    render: "twig.render", compile: "twig.createTemplate",
    display: "twig.display",
    addFilter: "twig.addFilter", addFunction: "twig.addFunction",
    addGlobal: "twig.addGlobal", extension: "AbstractExtension",
  }),
  M("erb", "ruby", ["erb"], {
    factory: "ERB", compile: "ERB.new", render: "erb.result",
    resultWithHash: "erb.result_with_hash", escape: "html_escape",
  }),
  M("liquidjs", "typescript", ["liquidjs"], {
    factory: "Liquid", compile: "engine.parse", render: "engine.render",
    renderString: "engine.parseAndRender",
    renderFile: "engine.renderFile",
    addFilter: "engine.registerFilter", registerTag: "engine.registerTag",
  }),
], {
  render: "T2 template render: template syntax, delimiters, whitespace control and inheritance differ fundamentally; the template body needs manual rewrite",
  compile: "T1 template compile: compiled-template call signature (from_string/createTemplate/parse included), caching and source-map/debug output differ per engine",
  renderFile: "T1 template renderFile: search paths, extension resolution and file caching differ per engine",
  compileFile: "T1 template compileFile: file watching and dependency tracking differ per engine",
  precompile: "T2 template precompile: precompiled output format and runtime version coupling differ fundamentally; manual rewrite required",
  escape: "T1 template escape: escaped character set and already-safe marking differ per engine",
  clearCache: "T1 template clearCache: what is cached (compiled fn vs parsed tokens) and cache keying differ",
  registerHelper: "T2 template helper: helper argument/options shape and safe-string handling have no name-level equivalent in other engines; manual rewrite required",
  registerPartial: "T2 template partial: partial resolution, context inheritance and indentation rules differ fundamentally; manual rewrite required",
  safeString: "T2 template safe string: the no-escape marker type is engine-specific; manual rewrite required",
  configure: "T2 template configure: loader chain, autoescape and cache settings differ fundamentally; manual rewrite required",
  environment: "T2 template environment: loader, autoescape, undefined behaviour and extension registration differ fundamentally; manual rewrite required",
  loader: "T2 template loader: search path, package/namespace resolution and reload semantics differ fundamentally; manual rewrite required",
  template: "T1 template object: render argument shape and block/inheritance introspection differ per engine",
  addFilter: "T1 template filter registration: filter argument shape and async support differ per engine",
  addGlobal: "T1 template global: global visibility in included/extended templates differs per engine",
  getTemplate: "T1 template getTemplate: name resolution and caching differ per engine",
  writer: "T2 template writer: the render pipeline object is mustache-specific; manual rewrite required",
  autoescape: "T2 template autoescape: per-extension autoescape selection is jinja2 environment config, not an escape call; manual rewrite required",
  renderString: "T2 template renderString: template syntax differs fundamentally; the template body needs manual rewrite",
  undefined: "T2 template undefined: missing-variable behaviour (empty vs error vs chainable) is engine config; manual rewrite required",
  strictUndefined: "T2 template strict undefined: missing-variable behaviour is engine config; manual rewrite required",
  display: "T1 template display: echo-vs-return output handling differs per engine",
  addFunction: "T1 template function registration: function argument shape and safe marking differ per engine",
  extension: "T2 template extension: the extension lifecycle (filters/functions/globals/token parsers) is engine-specific; manual rewrite required",
  factory: "T2 template engine factory: syntax, delimiters and sandboxing differ fundamentally; manual rewrite required",
  resultWithHash: "T1 template result_with_hash: local-binding exposure differs from context-object rendering",
  registerTag: "T2 template tag: custom tag parse/render lifecycle is liquid-specific; manual rewrite required",
});

// LLM SDKs. Provider, model catalogue, request/response and tool-call
// shapes are T2 apart; only client, chat/generate, embed, stream and
// message/document names map. vercelai is provider-agnostic functions
// with no client class, langchain/llamaindex are frameworks over
// providers, ollama is a local server client: client/chat renames
// between those shapes are entry-point bridges, not equivalence.
defineGroup("llm", [
  M("openai", "typescript", ["openai"], {
    client: "OpenAI", azureClient: "AzureOpenAI",
    chat: "client.chat.completions.create",
    responses: "client.responses.create",
    embed: "client.embeddings.create",
    moderation: "client.moderations.create",
    image: "client.images.generate",
    transcribe: "client.audio.transcriptions.create",
  }),
  M("anthropic", "typescript", ["@anthropic-ai/sdk"], {
    client: "Anthropic", chat: "client.messages.create",
    stream: "client.messages.stream",
    countTokens: "client.messages.countTokens",
    batches: "client.messages.batches.create",
  }),
  // No client: provider is a model argument, not a constructed client.
  M("vercelai", "typescript", ["ai"], {
    generate: "generateText", stream: "streamText",
    generateObject: "generateObject", streamObject: "streamObject",
    embed: "embed", embedMany: "embedMany", tool: "tool",
    generateImage: "generateImage",
  }),
  M("langchain", "typescript",
    ["@langchain/openai", "@langchain/core/messages", "langchain"], {
    chatModel: "ChatOpenAI", embedModel: "OpenAIEmbeddings",
    humanMessage: "HumanMessage", systemMessage: "SystemMessage",
    aiMessage: "AIMessage", promptTemplate: "PromptTemplate",
    invoke: "model.invoke", stream: "model.stream",
    embed: "embeddings.embedQuery",
    embedDocuments: "embeddings.embedDocuments",
  }),
  M("llamaindex", "typescript", ["llamaindex"], {
    client: "OpenAI", embedModel: "OpenAIEmbedding",
    document: "Document", index: "VectorStoreIndex",
    fromDocuments: "VectorStoreIndex.fromDocuments",
    splitter: "SentenceSplitter", settings: "Settings",
    embed: "embedding.getTextEmbedding",
    embedDocuments: "embedding.getTextEmbeddings",
    query: "queryEngine.query", chat: "chatEngine.chat",
  }),
  M("ollama", "typescript", ["ollama"], {
    client: "Ollama", chat: "ollama.chat", generate: "ollama.generate",
    embed: "ollama.embed", list: "ollama.list", pull: "ollama.pull",
    show: "ollama.show",
  }),
  M("cohere", "typescript", ["cohere-ai"], {
    client: "CohereClient", chat: "cohere.chat", embed: "cohere.embed",
    rerank: "cohere.rerank", classify: "cohere.classify",
    tokenize: "cohere.tokenize",
  }),
], {
  client: "T2 llm client: credentials, base URL, provider/model catalogue and retry semantics differ fundamentally; manual rewrite required",
  azureClient: "T2 llm azure client: deployment/resource routing is Azure-specific; manual rewrite required",
  chat: "T2 llm chat: message shape, system-prompt placement, tool-call format and response object differ fundamentally; manual rewrite required",
  responses: "T2 llm responses API: stateful response/thread model has no chat-completions equivalent; manual rewrite required",
  embed: "T1 llm embed: model, dimensionality and input batching limits differ per provider; stored vectors are not portable",
  moderation: "T2 llm moderation: category taxonomy and thresholds are provider-specific; manual rewrite required",
  image: "T2 llm image generation: model, size/quality options and output format differ fundamentally; manual rewrite required",
  transcribe: "T2 llm transcription: audio formats, diarization and timestamp granularity differ fundamentally; manual rewrite required",
  stream: "T1 llm stream: event/chunk shape, tool-call deltas and abort semantics differ per SDK",
  countTokens: "T1 llm countTokens: tokenizer is model-specific; counts do not transfer between providers",
  batches: "T2 llm batches: batch file format, completion window and result retrieval differ fundamentally; manual rewrite required",
  generate: "T2 llm generate: prompt vs messages, model argument and result object differ fundamentally; manual rewrite required",
  generateObject: "T2 llm generateObject: schema enforcement (native structured output vs tool coercion) differs fundamentally; manual rewrite required",
  streamObject: "T2 llm streamObject: partial-object streaming semantics differ fundamentally; manual rewrite required",
  embedMany: "T1 llm embedMany: batching, parallelism and per-value error handling differ per SDK",
  tool: "T2 llm tool definition: schema format and execute/approval lifecycle differ fundamentally; manual rewrite required",
  generateImage: "T2 llm image generation: model and output options differ fundamentally; manual rewrite required",
  chatModel: "T2 llm chat model: provider wrapper config, callbacks and runnable interface differ fundamentally; manual rewrite required",
  embedModel: "T1 llm embedding model: model, dimensionality and batching differ; stored vectors are not portable",
  humanMessage: "T1 llm human message: content-part shape (text/image/tool result) differs per framework",
  systemMessage: "T1 llm system message: placement (message vs top-level param) differs per provider",
  aiMessage: "T1 llm ai message: tool-call and reasoning-part representation differs per framework",
  promptTemplate: "T2 llm prompt template: template syntax and partial-variable semantics are framework-specific; manual rewrite required",
  invoke: "T2 llm invoke: runnable input/output types and config propagation differ fundamentally; manual rewrite required",
  embedDocuments: "T1 llm embedDocuments: document-vs-query embedding asymmetry and batching differ per provider",
  document: "T1 llm document: metadata, id generation and node parsing differ per framework",
  index: "T2 llm index: storage, chunking and retrieval pipeline differ fundamentally; manual rewrite required",
  fromDocuments: "T2 llm index fromDocuments: chunking, embedding and persistence pipeline differ fundamentally; manual rewrite required",
  splitter: "T1 llm splitter: chunk size units, overlap and separator hierarchy differ per framework",
  settings: "T2 llm settings: global model/embedding defaults are framework-specific; manual rewrite required",
  query: "T2 llm query engine: retrieval, reranking and synthesis pipeline differ fundamentally; manual rewrite required",
  list: "T1 llm list models: local model inventory vs provider catalogue are different sets",
  pull: "T2 llm pull: downloading a local model has no hosted-provider equivalent; manual rewrite required",
  show: "T1 llm show model: local model metadata shape differs per runtime",
  rerank: "T1 llm rerank: model, top-n semantics and score scale differ per provider",
  classify: "T2 llm classify: fine-tuned classifier model and label set are provider-specific; manual rewrite required",
  tokenize: "T1 llm tokenize: tokenizer is model-specific; token ids do not transfer",
});

// Vector databases. Index/collection schema (dimensions, metric,
// payload/metadata model), consistency and filtering are T2 apart;
// only client/connect, create/get collection, insert/upsert,
// query/search, delete and count names map. query (by vector/id) and
// search (ranked retrieval) are kept as separate concepts where a
// library distinguishes them.
defineGroup("vectordb", [
  M("pinecone", "typescript", ["@pinecone-database/pinecone"], {
    client: "Pinecone", index: "pc.index",
    createCollection: "pc.createIndex", listCollections: "pc.listIndexes",
    upsert: "index.upsert", query: "index.query",
    delete: ["index.deleteOne", "index.deleteMany", "index.deleteAll"],
    fetch: "index.fetch", stats: "index.describeIndexStats",
  }),
  M("weaviate", "typescript", ["weaviate-client"], {
    connect: ["weaviate.connectToWeaviateCloud", "weaviate.connectToLocal"],
    collection: "client.collections.get",
    createCollection: "client.collections.create",
    collectionExists: "client.collections.exists",
    insert: "collection.data.insert",
    insertMany: "collection.data.insertMany",
    query: ["collection.query.nearVector", "collection.query.nearText",
      "collection.query.hybrid"],
    delete: "collection.data.deleteById",
  }),
  M("qdrant", "typescript", ["@qdrant/js-client-rest"], {
    client: "QdrantClient", createCollection: "client.createCollection",
    getCollection: "client.getCollection", upsert: "client.upsert",
    search: "client.search", query: "client.query",
    delete: "client.delete", scroll: "client.scroll",
    count: "client.count",
  }),
  M("chroma", "typescript", ["chromadb"], {
    client: "ChromaClient", createCollection: "client.createCollection",
    getOrCreateCollection: "client.getOrCreateCollection",
    getCollection: "client.getCollection", insert: "collection.add",
    upsert: "collection.upsert", query: "collection.query",
    delete: "collection.delete", count: "collection.count",
    peek: "collection.peek",
  }),
  M("milvus", "typescript", ["@zilliz/milvus2-sdk-node"], {
    client: "MilvusClient", createCollection: "client.createCollection",
    insert: "client.insert", upsert: "client.upsert",
    search: "client.search", query: "client.query",
    delete: "client.delete", flush: "client.flush",
    loadCollection: "client.loadCollection", count: "client.count",
  }),
  M("lancedb", "typescript", ["@lancedb/lancedb"], {
    connect: "connect", createCollection: "db.createTable",
    getCollection: "db.openTable", insert: "table.add",
    search: ["table.search", "table.vectorSearch"],
    delete: "table.delete", count: "table.countRows",
  }),
], {
  client: "T2 vectordb client: endpoint, credentials and tenancy model differ fundamentally; manual rewrite required",
  connect: "T2 vectordb connect: cloud vs local/embedded deployment and auth differ fundamentally; manual rewrite required",
  index: "T1 vectordb index handle: namespace/host resolution and eventual consistency differ per vendor",
  createCollection: "T2 vectordb create collection: dimension, metric, schema/payload model and sharding differ fundamentally; manual rewrite required",
  listCollections: "T1 vectordb list collections: pagination and metadata shape differ per vendor",
  collection: "T1 vectordb collection handle: schema typing and tenant selection differ per vendor",
  collectionExists: "T1 vectordb collection exists: error-vs-false semantics differ per vendor",
  getCollection: "T1 vectordb get collection: missing-collection error shape differs per vendor",
  getOrCreateCollection: "T1 vectordb get-or-create: embedding-function defaults on create differ per vendor",
  upsert: "T1 vectordb upsert: id type, metadata/payload shape and partial-update semantics differ per vendor",
  insert: "T1 vectordb insert: duplicate-id behaviour (error vs overwrite) and embedding generation differ per vendor",
  insertMany: "T1 vectordb insert many: batch atomicity and per-item error reporting differ per vendor",
  query: "T1 vectordb query: filter language, score direction (distance vs similarity) and result shape differ per vendor",
  search: "T1 vectordb search: filter language, score direction and hybrid/rerank options differ per vendor",
  delete: "T1 vectordb delete: delete-by-id vs by-filter, tombstoning and visibility latency differ per vendor",
  fetch: "T1 vectordb fetch: missing-id representation and metadata inclusion differ per vendor",
  stats: "T1 vectordb stats: reported counts are vendor-specific and often eventually consistent",
  scroll: "T1 vectordb scroll: cursor/offset pagination semantics differ per vendor",
  count: "T1 vectordb count: exact vs approximate and filter support differ per vendor",
  peek: "T1 vectordb peek: sample ordering is unspecified and vendor-specific",
  flush: "T2 vectordb flush: segment sealing/persistence model is milvus-specific; manual rewrite required",
  loadCollection: "T2 vectordb load collection: in-memory loading/replica model is milvus-specific; manual rewrite required",
});

// Messaging / brokers. Delivery guarantees, ordering, partitioning,
// ack/redelivery and topology declaration are T2 apart; only
// client/connect, producer/consumer, publish/subscribe, send/receive
// and ack names map. pulsar's client.subscribe creates a consumer, so
// it is the consumer concept, not subscribe; zeromq has no broker, so
// its socket types map only to each other and bind/connect stay
// unmapped against broker clients.
defineGroup("messaging", [
  M("kafkajs", "typescript", ["kafkajs"], {
    client: "Kafka", producer: "kafka.producer",
    consumer: "kafka.consumer", admin: "kafka.admin",
    send: "producer.send", sendBatch: "producer.sendBatch",
    subscribe: "consumer.subscribe", run: "consumer.run",
    connect: ["producer.connect", "consumer.connect"],
    disconnect: ["producer.disconnect", "consumer.disconnect"],
  }),
  M("amqplib", "typescript", ["amqplib"], {
    connect: "connect", channel: "connection.createChannel",
    assertQueue: "channel.assertQueue",
    assertExchange: "channel.assertExchange",
    send: "channel.sendToQueue", publish: "channel.publish",
    consume: "channel.consume", ack: "channel.ack",
    nack: "channel.nack", prefetch: "channel.prefetch",
    close: "connection.close",
  }),
  M("nats", "typescript", ["nats"], {
    connect: "connect", publish: "nc.publish",
    subscribe: "nc.subscribe", request: "nc.request",
    codec: "StringCodec", jetstream: "nc.jetstream",
    drain: "nc.drain", close: "nc.close",
  }),
  M("zeromq", "typescript", ["zeromq"], {
    publisher: "Publisher", subscriber: "Subscriber",
    requester: "Request", replier: "Reply",
    dealer: "Dealer", router: "Router",
    send: "socket.send", receive: "socket.receive",
    bind: "socket.bind", connectSocket: "socket.connect",
    subscribe: "socket.subscribe",
  }),
  M("pulsar", "typescript", ["pulsar-client"], {
    client: "Client", producer: "client.createProducer",
    consumer: "client.subscribe", send: "producer.send",
    receive: "consumer.receive", ack: "consumer.acknowledge",
    close: ["client.close", "producer.close", "consumer.close"],
  }),
  M("mqtt", "typescript", ["mqtt"], {
    connect: "connect", publish: "client.publish",
    subscribe: "client.subscribe", unsubscribe: "client.unsubscribe",
    close: "client.end", reconnect: "client.reconnect",
  }),
], {
  client: "T2 messaging client: broker discovery, auth and topology model differ fundamentally; manual rewrite required",
  connect: "T2 messaging connect: endpoint, credentials, TLS and reconnect policy differ fundamentally; manual rewrite required",
  producer: "T1 messaging producer: partitioning/keying, batching and idempotence defaults differ per broker",
  consumer: "T2 messaging consumer: consumer-group, offset/ack and rebalance model differ fundamentally; manual rewrite required",
  admin: "T2 messaging admin: topic/ACL administration is broker-specific; manual rewrite required",
  send: "T1 messaging send: key/partition routing, headers/properties and delivery confirmation differ per broker",
  sendBatch: "T1 messaging send batch: batch atomicity and per-message error reporting differ per broker",
  subscribe: "T1 messaging subscribe: topic pattern syntax, QoS/durability and replay-from semantics differ per broker",
  run: "T2 messaging consumer run: handler concurrency, offset commit and rebalance callbacks differ fundamentally; manual rewrite required",
  disconnect: "T1 messaging disconnect: in-flight message draining on shutdown differs per broker",
  channel: "T2 messaging channel: AMQP channel multiplexing has no equivalent in the other clients; manual rewrite required",
  assertQueue: "T2 messaging assert queue: queue declaration arguments (durable, TTL, dead-letter) are AMQP-specific; manual rewrite required",
  assertExchange: "T2 messaging assert exchange: exchange routing types are AMQP-specific; manual rewrite required",
  publish: "T1 messaging publish: routing key/topic, QoS and retained-message semantics differ per broker",
  consume: "T2 messaging consume: push delivery, prefetch and ack model differ fundamentally; manual rewrite required",
  ack: "T1 messaging ack: ack scope (single vs cumulative) and redelivery behaviour differ per broker",
  nack: "T1 messaging nack: requeue vs dead-letter behaviour differs per broker",
  prefetch: "T1 messaging prefetch: in-flight window units and per-consumer vs per-channel scope differ",
  close: "T1 messaging close: graceful drain vs immediate socket close (mqtt end) differs per client",
  request: "T1 messaging request: reply inbox, timeout and no-responder semantics differ per broker",
  codec: "T2 messaging codec: payload encoding helpers are client-specific; manual rewrite required",
  jetstream: "T2 messaging jetstream: persistent stream/consumer model is NATS-specific; manual rewrite required",
  drain: "T1 messaging drain: subscription draining and publish flushing order differ per client",
  publisher: "T2 messaging publisher socket: brokerless socket pattern, no broker delivery guarantees; manual rewrite required",
  subscriber: "T2 messaging subscriber socket: topic filtering is prefix-based and brokerless; manual rewrite required",
  requester: "T2 messaging request socket: strict send/receive alternation is ZeroMQ-specific; manual rewrite required",
  replier: "T2 messaging reply socket: strict receive/send alternation is ZeroMQ-specific; manual rewrite required",
  dealer: "T2 messaging dealer socket: asynchronous request-reply framing is ZeroMQ-specific; manual rewrite required",
  router: "T2 messaging router socket: identity framing is ZeroMQ-specific; manual rewrite required",
  receive: "T1 messaging receive: blocking vs callback delivery and multipart framing differ per client",
  bind: "T2 messaging bind: listening endpoint ownership is brokerless-socket specific; manual rewrite required",
  connectSocket: "T2 messaging socket connect: endpoint and reconnect semantics are brokerless-socket specific; manual rewrite required",
  unsubscribe: "T1 messaging unsubscribe: in-flight delivery after unsubscribe differs per broker",
  reconnect: "T1 messaging reconnect: session resumption and resubscription differ per broker",
});

// Rich-text / code editors. Document model (immutable state vs DOM
// contenteditable vs schema tree), selection and plugin systems are
// T2 apart; only editor/view/state classes, createEditor, node/mark,
// schema/plugin and content get/set names map. monaco is a code
// editor with no rich-text document names here, quill's Delta and
// lexical's $-functions stay unmapped against schema editors.
defineGroup("editor", [
  M("codemirror", "typescript",
    ["@codemirror/view", "@codemirror/state", "codemirror"], {
    view: "EditorView", state: "EditorState", basicSetup: "basicSetup",
    keymap: "keymap", lineNumbers: "lineNumbers",
    theme: "EditorView.theme", compartment: "Compartment",
    stateField: "StateField", stateEffect: "StateEffect",
    focus: "view.focus",
  }),
  M("monaco", "typescript", ["monaco-editor"], {
    createEditor: "monaco.editor.create",
    defineTheme: "monaco.editor.defineTheme",
    createModel: "monaco.editor.createModel",
    setModelLanguage: "monaco.editor.setModelLanguage",
    registerLanguage: "monaco.languages.register",
    completionProvider: "monaco.languages.registerCompletionItemProvider",
    focus: "editor.focus",
  }),
  M("tiptap", "typescript", ["@tiptap/core", "@tiptap/react"], {
    editor: "Editor", extension: "Extension", node: "Node",
    mark: "Mark", useEditor: "useEditor",
    editorContent: "EditorContent", generateHTML: "generateHTML",
    focus: "editor.commands.focus",
    generateJSON: "generateJSON",
  }),
  M("quill", "typescript", ["quill"], {
    editor: "Quill", register: "Quill.register",
    getContents: "quill.getContents", setContents: "quill.setContents",
    getText: "quill.getText", setText: "quill.setText",
    format: "quill.format", insertText: "quill.insertText",
    focus: "quill.focus",
    root: "quill.root",
  }),
  M("lexical", "typescript", ["lexical", "@lexical/react"], {
    createEditor: "createEditor", root: "$getRoot",
    selection: "$getSelection", paragraph: "$createParagraphNode",
    textNode: "$createTextNode", composer: "LexicalComposer",
    richTextPlugin: "RichTextPlugin", historyPlugin: "HistoryPlugin",
    update: "editor.update",
    registerUpdateListener: "editor.registerUpdateListener",
    focus: "editor.focus",
  }),
  M("slate", "typescript", ["slate", "slate-react"], {
    createEditor: "createEditor", editor: "Editor",
    transforms: "Transforms", node: "Node", element: "Element",
    text: "Text", range: "Range", point: "Point", path: "Path",
    editable: "Editable", slateComponent: "Slate",
    focus: "ReactEditor.focus",
    withReact: "withReact",
  }),
  M("prosemirror", "typescript",
    ["prosemirror-state", "prosemirror-view", "prosemirror-model"], {
    state: "EditorState", view: "EditorView", schema: "Schema",
    plugin: "Plugin", domParser: "DOMParser",
    domSerializer: "DOMSerializer", node: "Node", mark: "Mark",
    fragment: "Fragment", selection: "Selection", focus: "view.focus",
    transaction: "Transaction",
  }),
], {
  view: "T2 editor view: DOM ownership, decoration and event handling differ fundamentally; manual rewrite required",
  state: "T2 editor state: immutable state, transaction and selection model differ fundamentally; manual rewrite required",
  basicSetup: "T2 editor basic setup: bundled extension set is CodeMirror-specific; manual rewrite required",
  keymap: "T1 editor keymap: keybinding precedence and platform key naming differ per editor",
  lineNumbers: "T1 editor line numbers: gutter rendering differs per editor",
  theme: "T2 editor theme: theme specification format differs fundamentally; manual rewrite required",
  compartment: "T2 editor compartment: dynamic extension reconfiguration is CodeMirror-specific; manual rewrite required",
  stateField: "T2 editor state field: state extension lifecycle is editor-specific; manual rewrite required",
  stateEffect: "T2 editor state effect: effect dispatch semantics are editor-specific; manual rewrite required",
  createEditor: "T2 editor create: mount element, initial document and plugin wiring differ fundamentally; manual rewrite required",
  defineTheme: "T2 editor define theme: token colour rules are editor-specific; manual rewrite required",
  createModel: "T2 editor model: text model, language mode and URI identity are monaco-specific; manual rewrite required",
  setModelLanguage: "T1 editor set language: language id vocabulary differs per editor",
  registerLanguage: "T2 editor register language: tokeniser contribution format is editor-specific; manual rewrite required",
  completionProvider: "T2 editor completion provider: completion item shape and trigger semantics differ fundamentally; manual rewrite required",
  editor: "T2 editor class: document model, commands and lifecycle differ fundamentally; manual rewrite required",
  extension: "T2 editor extension: extension lifecycle and schema contribution differ fundamentally; manual rewrite required",
  node: "T1 editor node: node spec, content expression and attribute model differ per editor",
  mark: "T1 editor mark: mark exclusivity, inclusive behaviour and attribute model differ per editor",
  useEditor: "T1 editor useEditor hook: instance lifecycle and re-render triggers differ per framework binding",
  editorContent: "T1 editor content component: mount/unmount and portal behaviour differ per binding",
  generateHTML: "T1 editor generate HTML: serialisation of custom nodes/marks differs per editor",
  generateJSON: "T1 editor generate JSON: document JSON schema is editor-specific and not portable",
  register: "T2 editor register: module/format registration is quill-specific; manual rewrite required",
  getContents: "T2 editor get contents: Delta vs document tree representation differs fundamentally; manual rewrite required",
  setContents: "T2 editor set contents: Delta vs document tree representation differs fundamentally; manual rewrite required",
  getText: "T1 editor get text: block separator and embed representation differ per editor",
  setText: "T1 editor set text: selection preservation after replace differs per editor",
  format: "T1 editor format: format name vocabulary and range semantics differ per editor",
  insertText: "T1 editor insert text: index units and format inheritance differ per editor",
  root: "T1 editor root: root element ownership and contenteditable attributes differ per editor",
  selection: "T2 editor selection: anchor/focus model and node selection differ fundamentally; manual rewrite required",
  paragraph: "T1 editor paragraph node: node type identity is editor-schema-specific",
  textNode: "T1 editor text node: text node creation and formatting flags differ per editor",
  composer: "T2 editor composer: React context/plugin composition is lexical-specific; manual rewrite required",
  richTextPlugin: "T2 editor rich text plugin: plugin composition model is editor-specific; manual rewrite required",
  historyPlugin: "T1 editor history plugin: undo grouping and merge delay differ per editor",
  update: "T2 editor update: update batching and discrete/tag semantics are lexical-specific; manual rewrite required",
  registerUpdateListener: "T1 editor update listener: listener payload and dirty-element reporting differ per editor",
  transforms: "T2 editor transforms: operation vocabulary and normalisation differ fundamentally; manual rewrite required",
  element: "T1 editor element: element predicate and void/inline classification differ per editor",
  text: "T1 editor text: text leaf shape and mark storage differ per editor",
  range: "T2 editor range: anchor/focus point model differs fundamentally; manual rewrite required",
  point: "T2 editor point: path/offset addressing is editor-specific; manual rewrite required",
  path: "T2 editor path: tree addressing scheme is editor-specific; manual rewrite required",
  editable: "T1 editor editable component: rendering and event handler props differ per binding",
  slateComponent: "T2 editor Slate component: context provider shape is slate-specific; manual rewrite required",
  withReact: "T2 editor withReact: plugin wrapping is slate-specific; manual rewrite required",
  schema: "T2 editor schema: node/mark spec format differs fundamentally; manual rewrite required",
  plugin: "T2 editor plugin: plugin state, props and view lifecycle differ fundamentally; manual rewrite required",
  domParser: "T1 editor DOM parser: parse rules and whitespace handling differ per editor",
  domSerializer: "T1 editor DOM serializer: serialised DOM shape for custom nodes differs per editor",
  fragment: "T1 editor fragment: fragment slicing and replacement semantics differ per editor",
  transaction: "T2 editor transaction: step model and mapping differ fundamentally; manual rewrite required",
  focus: "T1 editor focus: focus placement (start/end/selection restore) and scroll behaviour differ per editor",
});

// Spreadsheets. File-format coverage (xlsx vs xls vs csv), styling,
// formula evaluation and streaming are T2 apart; only workbook,
// load/save, sheet create/get, row append, cell access and merge
// names map. sheetjs is data-centric (no styling model in this
// table), poi/phpspreadsheet are class-heavy, excelize is Go
// error-return style: renames bridge entry points only.
defineGroup("spreadsheet", [
  M("exceljs", "typescript", ["exceljs"], {
    workbook: "Workbook",
    createSheet: "workbook.addWorksheet",
    getSheet: "workbook.getWorksheet",
    addRow: "worksheet.addRow", addRows: "worksheet.addRows",
    save: "workbook.xlsx.writeFile",
    load: ["workbook.xlsx.readFile", "workbook.xlsx.load"],
    writeBuffer: "workbook.xlsx.writeBuffer",
    cell: "worksheet.getCell", mergeCells: "worksheet.mergeCells",
  }),
  M("sheetjs", "typescript", ["xlsx"], {
    newWorkbook: "utils.book_new",
    createSheet: "utils.book_append_sheet",
    load: ["readFile", "read"], save: "writeFile", write: "write",
    jsonToSheet: "utils.json_to_sheet",
    aoaToSheet: "utils.aoa_to_sheet",
    sheetToJson: "utils.sheet_to_json",
    encodeCell: "utils.encode_cell", decodeCell: "utils.decode_cell",
  }),
  M("openpyxl", "python", ["openpyxl"], {
    workbook: "Workbook", load: "load_workbook",
    worksheet: "Worksheet", createSheet: "wb.create_sheet",
    activeSheet: "wb.active", addRow: "ws.append", save: "wb.save",
    cell: "ws.cell", mergeCells: "ws.merge_cells",
    iterRows: "ws.iter_rows",
  }),
  M("excelize", "go", ["github.com/xuri/excelize/v2"], {
    newWorkbook: "NewFile", load: "OpenFile",
    createSheet: "f.NewSheet", setCellValue: "f.SetCellValue",
    getCellValue: "f.GetCellValue", getRows: "f.GetRows",
    save: ["f.SaveAs", "f.Save"], addRow: "f.SetSheetRow",
    mergeCells: "f.MergeCell",
  }),
  M("poi", "java", ["org.apache.poi"], {
    workbook: ["XSSFWorkbook", "HSSFWorkbook"],
    load: "WorkbookFactory.create", createSheet: "wb.createSheet",
    getSheet: ["wb.getSheetAt", "wb.getSheet"],
    addRow: "sheet.createRow", save: "wb.write", close: "wb.close",
  }),
  M("phpspreadsheet", "php", ["phpoffice/phpspreadsheet"], {
    workbook: "Spreadsheet", ioFactory: "IOFactory",
    load: "IOFactory::load",
    createSheet: "spreadsheet.createSheet",
    activeSheet: "spreadsheet.getActiveSheet",
    setCellValue: "sheet.setCellValue", cell: "sheet.getCell",
    writer: "Xlsx", save: "writer.save",
  }),
], {
  workbook: "T2 spreadsheet workbook: format variant (xlsx/xls), styling and formula model differ fundamentally; manual rewrite required",
  newWorkbook: "T1 spreadsheet new workbook: default sheet creation differs per library",
  createSheet: "T1 spreadsheet create sheet: title validation, position argument and duplicate-title behaviour differ per library",
  getSheet: "T1 spreadsheet get sheet: by-name vs by-index and missing-sheet behaviour differ per library",
  addRow: "T1 spreadsheet add row: row index base, value coercion and style inheritance differ per library",
  addRows: "T1 spreadsheet add rows: batch style application differs per library",
  save: "T1 spreadsheet save: format inference from extension, async vs sync and overwrite semantics differ per library",
  load: "T2 spreadsheet load: format detection, formula/data-only mode and memory model differ fundamentally; manual rewrite required",
  writeBuffer: "T1 spreadsheet write buffer: buffer type and compression options differ per library",
  write: "T1 spreadsheet write: output type option vocabulary is sheetjs-specific",
  cell: "T1 spreadsheet cell access: address vs row/column addressing and cell creation on access differ per library",
  mergeCells: "T1 spreadsheet merge cells: range argument shape and value retention differ per library",
  worksheet: "T1 spreadsheet worksheet type: sheet object API surface differs per library",
  activeSheet: "T1 spreadsheet active sheet: active-tab persistence differs per library",
  iterRows: "T1 spreadsheet iter rows: bounds, values-only mode and empty-cell handling differ per library",
  jsonToSheet: "T1 spreadsheet json to sheet: header derivation and date handling differ per library",
  aoaToSheet: "T1 spreadsheet aoa to sheet: origin option and sparse array handling differ per library",
  sheetToJson: "T1 spreadsheet sheet to json: header row, defval and raw-vs-formatted values differ per library",
  encodeCell: "T1 spreadsheet encode cell: zero-based row/column convention differs per library",
  decodeCell: "T1 spreadsheet decode cell: zero-based row/column convention differs per library",
  setCellValue: "T1 spreadsheet set cell value: type inference for dates/formulas differs per library",
  getCellValue: "T1 spreadsheet get cell value: formatted vs raw value and formula result handling differ per library",
  getRows: "T1 spreadsheet get rows: trailing empty cell trimming differs per library",
  ioFactory: "T2 spreadsheet IO factory: reader/writer identification is phpspreadsheet-specific; manual rewrite required",
  writer: "T2 spreadsheet writer: per-format writer classes are phpspreadsheet-specific; manual rewrite required",
  close: "T1 spreadsheet close: resource release and save-on-close behaviour differ per library",
});

// Password hashing. Algorithm, cost parameters and encoded-hash
// format are T2 apart and hashes are NOT portable between libraries
// unless the scheme matches; only hash/verify, salt generation,
// sync variants and rehash-check names map. hashlib is general
// digests/KDFs, not a password-hash format: its sha256/md5 names stay
// unmapped against bcrypt/argon2; pbkdf2_hmac is its hash entry
// point and bridges to hash only as a T2 manual-rewrite rename.
defineGroup("hashing", [
  M("bcrypt", "typescript", ["bcrypt"], {
    hash: "hash", verify: "compare", salt: "genSalt",
    hashSync: "hashSync", verifySync: "compareSync",
    saltSync: "genSaltSync", getRounds: "getRounds",
  }),
  M("bcryptjs", "typescript", ["bcryptjs"], {
    hash: "hash", verify: "compare", salt: "genSalt",
    hashSync: "hashSync", verifySync: "compareSync",
    saltSync: "genSaltSync", getRounds: "getRounds",
  }),
  M("argon2", "typescript", ["argon2"], {
    hash: "hash", verify: "verify", needsRehash: "needsRehash",
    argon2id: "argon2id", argon2i: "argon2i", argon2d: "argon2d",
  }),
  M("passlib", "python", ["passlib"], {
    context: "CryptContext", hash: "pwd_context.hash",
    verify: "pwd_context.verify", identify: "pwd_context.identify",
    needsRehash: "pwd_context.needs_update", pbkdf2: "pbkdf2_sha256",
  }),
  M("hashlib", "python", ["hashlib"], {
    hash: "pbkdf2_hmac", scrypt: "scrypt", sha256: "sha256",
    sha512: "sha512", md5: "md5", blake2b: "blake2b",
    sha3_256: "sha3_256", newDigest: "new",
    algorithms: "algorithms_available",
  }),
  M("libsodium", "typescript", ["libsodium-wrappers"], {
    ready: "ready", hash: "crypto_pwhash_str",
    verify: "crypto_pwhash_str_verify",
    generichash: "crypto_generichash",
    randomBytes: "randombytes_buf",
    saltBytes: "crypto_pwhash_SALTBYTES",
    opsLimit: "crypto_pwhash_OPSLIMIT_INTERACTIVE",
  }),
], {
  hash: "T2 password hash: algorithm, cost parameters and encoded format differ fundamentally; existing hashes need scheme-matched verification, manual rewrite required",
  verify: "T1 password verify: timing behaviour and malformed-hash error vs false differ per library",
  salt: "T2 password salt: salt generation/encoding is scheme-specific; most modern APIs generate it inside hash, manual rewrite required",
  hashSync: "T1 password hash sync: blocking the event loop for the KDF duration; cost parameters differ per library",
  verifySync: "T1 password verify sync: blocking behaviour and malformed-hash handling differ per library",
  saltSync: "T1 password salt sync: blocking behaviour and salt encoding differ per library",
  getRounds: "T1 password get rounds: cost extraction only works for bcrypt-format hashes",
  needsRehash: "T1 password needs rehash: parameter comparison and target policy differ per library",
  argon2id: "T2 argon2 variant constant: variant selection is argon2-specific; manual rewrite required",
  argon2i: "T2 argon2 variant constant: variant selection is argon2-specific; manual rewrite required",
  argon2d: "T2 argon2 variant constant: variant selection is argon2-specific; manual rewrite required",
  context: "T2 password context: scheme list and deprecation policy are passlib-specific; manual rewrite required",
  identify: "T1 password identify scheme: recognised hash formats differ per library",
  pbkdf2: "T2 pbkdf2: iteration count, salt handling and encoded format differ fundamentally; manual rewrite required",
  scrypt: "T2 scrypt: n/r/p parameters and encoded format differ fundamentally; manual rewrite required",
  sha256: "T2 sha256 digest: a fast digest is not a password hash; manual rewrite required",
  sha512: "T2 sha512 digest: a fast digest is not a password hash; manual rewrite required",
  md5: "T2 md5 digest: broken fast digest, never a password hash; manual rewrite required",
  blake2b: "T2 blake2b digest: keyed hashing parameters differ fundamentally; manual rewrite required",
  sha3_256: "T2 sha3 digest: a fast digest is not a password hash; manual rewrite required",
  newDigest: "T2 digest factory: algorithm name vocabulary is hashlib-specific; manual rewrite required",
  algorithms: "T1 digest algorithms list: available set depends on the OpenSSL build",
  ready: "T2 libsodium ready: WASM initialisation promise is libsodium-wrappers-specific; manual rewrite required",
  generichash: "T2 generichash: keyed BLAKE2b parameters differ fundamentally; manual rewrite required",
  randomBytes: "T1 random bytes: CSPRNG source and output type differ per library",
  saltBytes: "T2 pwhash salt bytes constant: parameter sizing is libsodium-specific; manual rewrite required",
  opsLimit: "T2 pwhash ops limit constant: cost parameter scale is libsodium-specific; manual rewrite required",
});

// ---- MEGACOOK8: markdown/idgen/jwt/featureflags/terminalui/ml/cron/csv ----
// Same rules as above: identity name = same spelling in target, not T0
// equivalence (semantics still differ, note says how); a shared concept
// is a T1 rename for review; a concept only one side has stays verbatim
// and is reported fw/alias-unmapped with its T2 note. No concept here
// is claimed exact.

// Markdown processors. Extension/plugin ecosystems, raw-HTML handling
// and sanitisation are T2 apart; only render/parse entry points and
// plugin registration names bridge. Output HTML is never identical by
// rename: snapshot-check it.
defineGroup("markdown", [
  M("marked", "typescript", ["marked"], {
    render: "marked.parse", lexer: "marked.lexer", renderer: "Renderer",
    use: "marked.use", walkTokens: "marked.walkTokens",
    setOptions: "marked.setOptions", parseInline: "marked.parseInline",
  }),
  M("markdownit", "typescript", ["markdown-it"], {
    factory: "MarkdownIt", render: "md.render",
    renderInline: "md.renderInline", use: "md.use", parse: "md.parse",
    renderer: "md.renderer", setOptions: "md.set",
    enable: "md.enable", disable: "md.disable",
  }),
  // remark is unified: parse/stringify are mdast stages, HTML comes
  // from remark-html in the plugin chain, not a render() call.
  M("remark", "typescript", ["remark", "unified"], {
    factory: "remark", processor: "unified", use: "processor.use",
    render: "processor.stringify", parse: "processor.parse",
    run: "processor.run", process: "processor.process",
    remarkParse: "remarkParse", remarkHtml: "remarkHtml",
    remarkGfm: "remarkGfm",
  }),
  M("micromark", "typescript", ["micromark"], {
    render: "micromark", parse: "parse", compile: "compile",
    preprocess: "preprocess", postprocess: "postprocess",
  }),
  M("showdown", "typescript", ["showdown"], {
    factory: "Converter", render: "converter.makeHtml",
    setOption: "converter.setOption", setFlavor: "converter.setFlavor",
    getOption: "converter.getOption", extension: "converter.addExtension",
  }),
  M("pythonmarkdown", "python", ["markdown"], {
    render: "markdown.markdown", factory: "Markdown",
    convert: "md.convert", reset: "md.reset", extension: "Extension",
  }),
], {
  render: "T1 markdown render: dialect (CommonMark/GFM/extensions), raw-HTML passthrough and sanitisation differ; output must be snapshot-checked and sanitised separately",
  lexer: "T2 markdown lexer: token shapes are marked-specific; manual rewrite required",
  renderer: "T2 markdown renderer: renderer override model differs fundamentally; manual rewrite required",
  use: "T2 markdown plugin: plugin/extension API differs fundamentally; extensions must be rewritten by hand",
  walkTokens: "T2 walk tokens: marked token mutation hook is library-specific; manual rewrite required",
  setOptions: "T1 markdown options: option names and defaults (breaks, gfm, header ids) differ per library",
  parseInline: "T1 inline parse: inline-only rendering and link handling differ per library",
  factory: "T2 markdown factory: processor construction and preset selection differ fundamentally; manual rewrite required",
  renderInline: "T1 inline render: inline-only rendering and link handling differ per library",
  parse: "T2 markdown parse: AST/token shapes (mdast vs tokens) differ fundamentally; manual rewrite required",
  enable: "T2 rule enable: markdown-it rule toggling is library-specific; manual rewrite required",
  disable: "T2 rule disable: markdown-it rule toggling is library-specific; manual rewrite required",
  processor: "T2 unified processor: pipeline construction is unified-specific; manual rewrite required",
  run: "T2 processor run: mdast transform stage is unified-specific; manual rewrite required",
  process: "T1 process: full parse-transform-stringify pipeline; plugin chain must be rebuilt by hand",
  remarkParse: "T2 remark-parse plugin: unified plugin wiring is library-specific; manual rewrite required",
  remarkHtml: "T2 remark-html plugin: sanitisation options are library-specific; manual rewrite required",
  remarkGfm: "T2 remark-gfm plugin: GFM feature set differs per library; manual rewrite required",
  compile: "T2 micromark compile: event-stream compilation is library-specific; manual rewrite required",
  preprocess: "T2 micromark preprocess: chunk preprocessing is library-specific; manual rewrite required",
  postprocess: "T2 micromark postprocess: chunk postprocessing is library-specific; manual rewrite required",
  setOption: "T1 markdown option: option names and defaults differ per library",
  setFlavor: "T2 flavor preset: showdown flavor bundles are library-specific; manual rewrite required",
  getOption: "T1 markdown get option: option names differ per library",
  extension: "T2 markdown extension: extension registration model differs fundamentally; manual rewrite required",
  convert: "T1 markdown convert: instance state reuse/reset semantics differ per library",
  reset: "T2 markdown reset: python-markdown instance reset is library-specific; manual rewrite required",
});

// ID generation. Format, length, sortability, entropy source and
// collision guarantees are T1/T2 apart; an ID minted by one scheme is
// not parseable by another. generate bridges entry points only.
defineGroup("idgen", [
  M("uuid", "typescript", ["uuid"], {
    generate: "v4", v1: "v1", v3: "v3", v5: "v5", v6: "v6", v7: "v7",
    parse: "parse", stringify: "stringify", validate: "validate",
    version: "version", nil: "NIL", max: "MAX",
  }),
  M("nanoid", "typescript", ["nanoid"], {
    generate: "nanoid", customAlphabet: "customAlphabet",
    customRandom: "customRandom", urlAlphabet: "urlAlphabet",
  }),
  M("ulid", "typescript", ["ulid"], {
    generate: "ulid", monotonic: "monotonicFactory",
    decodeTime: "decodeTime", encodeTime: "encodeTime",
    encodeRandom: "encodeRandom", decodeRandom: "decodeRandom",
  }),
  M("cuid2", "typescript", ["@paralleldrive/cuid2"], {
    generate: "createId", init: "init", isCuid: "isCuid",
    fingerprint: "getFingerprint",
  }),
  M("ksuid", "typescript", ["ksuid"], {
    generate: "KSUID.randomSync", factory: "KSUID", parse: "KSUID.parse",
    fromParts: "KSUID.fromParts",
  }),
  M("shortuuid", "python", ["shortuuid"], {
    generate: "uuid", encode: "encode", decode: "decode",
    setAlphabet: "set_alphabet", getAlphabet: "get_alphabet",
    random: "random",
  }),
], {
  generate: "T1 id generate: format, length, sortability and entropy differ; stored IDs and DB column types must be re-checked",
  v1: "T2 uuid v1: timestamp+MAC node id leaks host/time; manual review required before any rename",
  v3: "T2 uuid v3: MD5 namespace hashing is uuid-specific; manual rewrite required",
  v5: "T2 uuid v5: SHA-1 namespace hashing is uuid-specific; manual rewrite required",
  v6: "T2 uuid v6: reordered timestamp layout is uuid-specific; manual rewrite required",
  v7: "T2 uuid v7: unix-ms timestamp layout is uuid-specific; sortability guarantees differ, manual review required",
  parse: "T2 id parse: accepted formats and error behaviour differ fundamentally; manual rewrite required",
  stringify: "T2 uuid stringify: byte-array layout is uuid-specific; manual rewrite required",
  validate: "T1 id validate: accepted versions/formats differ per scheme",
  version: "T2 uuid version: version extraction is uuid-specific; manual rewrite required",
  nil: "T2 nil uuid constant: scheme-specific sentinel; manual rewrite required",
  max: "T2 max uuid constant: scheme-specific sentinel; manual rewrite required",
  customAlphabet: "T2 custom alphabet: alphabet/length collision maths is nanoid-specific; manual rewrite required",
  customRandom: "T2 custom random: RNG injection is nanoid-specific; manual rewrite required",
  urlAlphabet: "T2 url alphabet constant: nanoid-specific; manual rewrite required",
  monotonic: "T2 monotonic factory: same-ms increment guarantee is ulid-specific; manual rewrite required",
  decodeTime: "T2 decode time: timestamp extraction layout is ulid-specific; manual rewrite required",
  encodeTime: "T2 encode time: timestamp encoding layout is ulid-specific; manual rewrite required",
  encodeRandom: "T2 encode random: randomness encoding is ulid-specific; manual rewrite required",
  decodeRandom: "T2 decode random: randomness decoding is ulid-specific; manual rewrite required",
  init: "T2 cuid2 init: length/fingerprint configuration is library-specific; manual rewrite required",
  isCuid: "T1 id check: accepted format differs per scheme",
  fingerprint: "T2 fingerprint: cuid2 host fingerprinting is library-specific; manual rewrite required",
  factory: "T2 ksuid class: instance API is library-specific; manual rewrite required",
  fromParts: "T2 ksuid fromParts: timestamp/payload assembly is library-specific; manual rewrite required",
  encode: "T2 shortuuid encode: alphabet encoding of a UUID is library-specific; manual rewrite required",
  decode: "T2 shortuuid decode: alphabet decoding is library-specific; manual rewrite required",
  setAlphabet: "T2 set alphabet: global alphabet mutation is shortuuid-specific; manual rewrite required",
  getAlphabet: "T2 get alphabet: shortuuid-specific; manual rewrite required",
  random: "T1 random id: length/alphabet/entropy differ per scheme",
});

// JWT sign/verify. Algorithm allow-lists, key formats (PEM/JWK/oct),
// claims validation defaults (exp/aud/iss) and error taxonomy are
// security-critical T1/T2: rename only, then re-audit verification.
// decode-without-verify must never become an authorization path.
defineGroup("jwt", [
  M("jsonwebtoken", "typescript", ["jsonwebtoken"], {
    sign: "sign", verify: "verify", decode: "decode",
    error: "JsonWebTokenError", expired: "TokenExpiredError",
    notBefore: "NotBeforeError",
  }),
  M("jose", "typescript", ["jose"], {
    sign: "SignJWT", verify: "jwtVerify", decode: "decodeJwt",
    encrypt: "EncryptJWT", decrypt: "jwtDecrypt",
    generateKey: "generateKeyPair", exportJwk: "exportJWK",
    importJwk: "importJWK", decodeHeader: "decodeProtectedHeader",
  }),
  // PyJWT decode() verifies by default: it is the verify concept, and
  // there is deliberately no unverified-decode alias here.
  M("pyjwt", "python", ["jwt"], {
    sign: "jwt.encode", verify: "jwt.decode",
    error: "InvalidTokenError", expired: "ExpiredSignatureError",
    decodeHeader: "jwt.get_unverified_header",
    decodeClaims: "jwt.get_unverified_claims",
  }),
  M("golangjwt", "go", ["github.com/golang-jwt/jwt/v5"], {
    sign: "token.SignedString", verify: "jwt.Parse",
    parseClaims: "jwt.ParseWithClaims", newToken: "jwt.NewWithClaims",
    claims: "jwt.MapClaims", method: "jwt.SigningMethodHS256",
    expired: "jwt.ErrTokenExpired", parser: "jwt.NewParser",
  }),
  M("jjwt", "java", ["io.jsonwebtoken"], {
    sign: "signWith", verify: "parseSignedClaims", builder: "Jwts.builder",
    parser: "Jwts.parser", compact: "compact",
  }),
  // firebase/php-jwt (ruby jwt gem also imports as "jwt", colliding
  // with PyJWT's import source in this table: identity rewrite).
  M("firebasejwt", "php", ["Firebase\\JWT\\JWT"], {
    sign: "JWT.encode", verify: "JWT.decode", key: "Key",
    error: "SignatureInvalidException", expired: "ExpiredException",
  }),
], {
  sign: "T2 jwt sign: algorithm selection, key format and header/claims assembly differ fundamentally; manual rewrite and security review required",
  verify: "T1 jwt verify: algorithm allow-list and exp/aud/iss validation defaults differ; security review required, not rename-only",
  decode: "T2 jwt decode: unverified decoding must never authorize; manual review required",
  error: "T1 jwt errors: error taxonomy differs; catch sites must be re-checked",
  expired: "T1 token expired: clock-skew tolerance and error shape differ per library",
  notBefore: "T2 not-before error: jsonwebtoken-specific; manual rewrite required",
  encrypt: "T2 jwe encrypt: JWE content-encryption model is jose-specific here; manual rewrite required",
  decrypt: "T2 jwe decrypt: JWE decryption model is jose-specific here; manual rewrite required",
  generateKey: "T2 key generation: key type/extractability defaults differ fundamentally; manual rewrite required",
  exportJwk: "T2 export JWK: key export format is jose-specific here; manual rewrite required",
  importJwk: "T2 import JWK: key import validation is jose-specific here; manual rewrite required",
  decodeHeader: "T2 decode header: unverified header access must never authorize; manual review required",
  decodeClaims: "T2 unverified claims: must never authorize; manual review required",
  parseClaims: "T1 parse with claims: claims type binding and validation options differ",
  newToken: "T2 new token: golang-jwt token construction is library-specific; manual rewrite required",
  claims: "T1 claims map: numeric-date handling and claim name conventions differ",
  method: "T2 signing method constant: algorithm registry is library-specific; manual rewrite required",
  parser: "T2 jwt parser: parser option model differs fundamentally; manual rewrite required",
  builder: "T2 jwt builder: jjwt builder chain is library-specific; manual rewrite required",
  compact: "T2 compact serialization: jjwt builder terminal call is library-specific; manual rewrite required",
  key: "T2 jwt key object: firebase/php-jwt Key wrapper is library-specific; manual rewrite required",
});

// Feature flags. Targeting context shape, evaluation defaults on
// provider outage, streaming vs polling and exposure logging are
// T1/T2 apart; evaluate/client entry points only bridge.
defineGroup("featureflags", [
  M("launchdarkly", "typescript", ["@launchdarkly/node-server-sdk"], {
    client: "init", evaluate: "client.variation",
    boolVariation: "client.boolVariation",
    stringVariation: "client.stringVariation",
    numberVariation: "client.numberVariation",
    jsonVariation: "client.jsonVariation",
    allFlags: "client.allFlagsState", identify: "client.identify",
    track: "client.track", close: "client.close",
    waitForInit: "client.waitForInitialization",
  }),
  M("growthbook", "typescript", ["@growthbook/growthbook"], {
    client: "GrowthBook", evaluate: "gb.evalFeature", isOn: "gb.isOn",
    getFeatureValue: "gb.getFeatureValue",
    setAttributes: "gb.setAttributes", loadFeatures: "gb.loadFeatures",
    setFeatures: "gb.setFeatures", destroy: "gb.destroy",
  }),
  M("unleash", "typescript", ["unleash-client"], {
    client: "initialize", evaluate: "unleash.isEnabled",
    getVariant: "unleash.getVariant", destroy: "unleash.destroy",
    count: "unleash.count", countVariant: "unleash.countVariant",
  }),
  M("openfeature", "typescript", ["@openfeature/server-sdk"], {
    client: "OpenFeature.getClient", evaluate: "client.getBooleanValue",
    stringValue: "client.getStringValue",
    numberValue: "client.getNumberValue",
    objectValue: "client.getObjectValue",
    setProvider: "OpenFeature.setProvider",
    setContext: "OpenFeature.setContext",
    addHooks: "OpenFeature.addHooks",
  }),
  M("splitio", "typescript", ["@splitsoftware/splitio"], {
    factory: "SplitFactory", client: "factory.client",
    evaluate: "client.getTreatment",
    treatments: "client.getTreatments", track: "client.track",
    destroy: "client.destroy", manager: "factory.manager",
  }),
  M("configcat", "typescript", ["@configcat/sdk"], {
    client: "getClient", evaluate: "client.getValueAsync",
    forceRefresh: "client.forceRefreshAsync", dispose: "client.dispose",
    waitForReady: "client.waitForReady",
    getAllKeys: "client.getAllKeysAsync",
  }),
], {
  client: "T2 flag client: provider config, polling/streaming and offline behaviour differ fundamentally; manual rewrite required",
  evaluate: "T1 flag evaluate: context shape, fallback/default on outage and exposure logging differ per provider; review defaults",
  boolVariation: "T1 bool variation: context shape and fallback differ per provider",
  stringVariation: "T1 string variation: context shape and fallback differ per provider",
  numberVariation: "T1 number variation: context shape and fallback differ per provider",
  jsonVariation: "T1 json variation: context shape and fallback differ per provider",
  allFlags: "T2 all flags state: bulk evaluation snapshot model is provider-specific; manual rewrite required",
  identify: "T2 identify: context registration/anonymous handling is provider-specific; manual rewrite required",
  track: "T1 flag track: event/metric semantics and attribution differ per provider",
  close: "T1 flag client close: flush-on-shutdown behaviour differs per provider",
  waitForInit: "T2 wait for init: readiness signalling is provider-specific; manual rewrite required",
  isOn: "T1 flag is-on: context shape and fallback differ per provider",
  getFeatureValue: "T1 feature value: context shape and fallback differ per provider",
  setAttributes: "T1 set attributes: targeting attribute vocabulary differs per provider",
  loadFeatures: "T2 load features: feature payload fetching/caching is provider-specific; manual rewrite required",
  setFeatures: "T2 set features: local feature injection is provider-specific; manual rewrite required",
  destroy: "T1 flag destroy: flush/teardown behaviour differs per provider",
  getVariant: "T1 get variant: variant payload shape and fallback differ per provider",
  count: "T2 count metric: unleash impact metrics are provider-specific; manual rewrite required",
  countVariant: "T2 count variant: unleash impact metrics are provider-specific; manual rewrite required",
  stringValue: "T1 string flag value: context shape and fallback differ per provider",
  numberValue: "T1 number flag value: context shape and fallback differ per provider",
  objectValue: "T1 object flag value: context shape and fallback differ per provider",
  setProvider: "T2 set provider: OpenFeature provider registration is library-specific; manual rewrite required",
  setContext: "T1 set context: context merging/scoping differs per provider",
  addHooks: "T2 flag hooks: OpenFeature hook lifecycle is library-specific; manual rewrite required",
  factory: "T2 flag factory: split factory config is provider-specific; manual rewrite required",
  treatments: "T1 treatments: bulk evaluation context/fallback differ per provider",
  manager: "T2 flag manager: split manager API is provider-specific; manual rewrite required",
  forceRefresh: "T2 force refresh: config refresh model is provider-specific; manual rewrite required",
  dispose: "T1 flag dispose: flush/teardown behaviour differs per provider",
  waitForReady: "T2 wait for ready: readiness signalling is provider-specific; manual rewrite required",
  getAllKeys: "T2 get all keys: key enumeration is provider-specific; manual rewrite required",
});

// Terminal UIs. Rendering model (React reconciler vs widget tree vs
// Elm update loop vs immediate-mode draw), input handling and layout
// are T2 apart; run/box/text/list entry points only bridge.
defineGroup("terminalui", [
  M("ink", "typescript", ["ink"], {
    run: "render", box: "Box", text: "Text", useInput: "useInput",
    useApp: "useApp", useStdout: "useStdout", static: "Static",
    spacer: "Spacer", newline: "Newline", useFocus: "useFocus",
  }),
  M("blessed", "typescript", ["blessed"], {
    screen: "blessed.screen", box: "blessed.box", text: "blessed.text",
    list: "blessed.list", form: "blessed.form", key: "screen.key",
    run: "screen.render", destroy: "screen.destroy",
  }),
  M("textual", "python", ["textual"], {
    app: "App", compose: "compose", widget: "Widget", static: "Static",
    button: "Button", input: "Input", header: "Header",
    footer: "Footer", run: "app.run", screen: "Screen",
    listView: "ListView",
  }),
  M("bubbletea", "go", ["github.com/charmbracelet/bubbletea"], {
    program: "tea.NewProgram", model: "tea.Model", cmd: "tea.Cmd",
    msg: "tea.Msg", run: "program.Run", quit: "tea.Quit",
    batch: "tea.Batch", tick: "tea.Tick", sequence: "tea.Sequence",
  }),
  M("ratatui", "rust", ["ratatui"], {
    terminal: "Terminal", frame: "Frame", widget: "Widget",
    block: "Block", text: "Paragraph", list: "List", table: "Table",
    layout: "Layout", run: "terminal.draw", gauge: "Gauge",
    tabs: "Tabs", scrollbar: "Scrollbar",
  }),
  M("tview", "go", ["github.com/rivo/tview"], {
    app: "tview.NewApplication", box: "tview.NewBox",
    text: "tview.NewTextView", list: "tview.NewList",
    form: "tview.NewForm", run: "app.Run", draw: "app.Draw",
    table: "tview.NewTable", flex: "tview.NewFlex",
    pages: "tview.NewPages", stop: "app.Stop",
  }),
], {
  run: "T2 tui run: event-loop/render ownership differs fundamentally; manual rewrite of the main loop required",
  box: "T1 tui box: layout (flex vs absolute) and border/style props differ per library",
  text: "T1 tui text: wrapping, styling markup and width measurement differ per library",
  useInput: "T2 useInput hook: ink input hook is library-specific; manual rewrite required",
  useApp: "T2 useApp hook: ink app hook is library-specific; manual rewrite required",
  useStdout: "T2 useStdout hook: ink stdout hook is library-specific; manual rewrite required",
  static: "T2 static region: ink/textual static rendering model is library-specific; manual rewrite required",
  spacer: "T2 spacer: ink flex spacer is library-specific; manual rewrite required",
  newline: "T2 newline: ink newline component is library-specific; manual rewrite required",
  useFocus: "T2 useFocus hook: ink focus management is library-specific; manual rewrite required",
  screen: "T2 tui screen: screen ownership/alternate-screen handling differs fundamentally; manual rewrite required",
  list: "T1 tui list: selection, scrolling and keybindings differ per library",
  form: "T2 tui form: form focus/submit model differs fundamentally; manual rewrite required",
  key: "T2 key binding: key name vocabulary and handler registration differ fundamentally; manual rewrite required",
  destroy: "T1 tui destroy: terminal restore behaviour differs per library",
  app: "T2 tui app: application class/lifecycle differs fundamentally; manual rewrite required",
  compose: "T2 compose: textual widget composition is library-specific; manual rewrite required",
  widget: "T2 widget base: widget lifecycle/render contract differs fundamentally; manual rewrite required",
  button: "T1 tui button: activation keys and styling differ per library",
  input: "T1 tui input: editing keys, validation and masking differ per library",
  header: "T2 header widget: textual header is library-specific; manual rewrite required",
  footer: "T2 footer widget: textual footer/key display is library-specific; manual rewrite required",
  listView: "T2 list view: textual ListView is library-specific; manual rewrite required",
  program: "T2 tea program: bubbletea program construction is library-specific; manual rewrite required",
  model: "T2 tea model: Elm model interface is bubbletea-specific; manual rewrite required",
  cmd: "T2 tea cmd: command/effect model is bubbletea-specific; manual rewrite required",
  msg: "T2 tea msg: message model is bubbletea-specific; manual rewrite required",
  quit: "T1 tui quit: shutdown/cleanup sequencing differs per library",
  batch: "T2 tea batch: command batching is bubbletea-specific; manual rewrite required",
  tick: "T2 tea tick: timer command is bubbletea-specific; manual rewrite required",
  sequence: "T2 tea sequence: command sequencing is bubbletea-specific; manual rewrite required",
  terminal: "T2 ratatui terminal: backend/buffer ownership is library-specific; manual rewrite required",
  frame: "T2 ratatui frame: draw-frame API is library-specific; manual rewrite required",
  block: "T2 ratatui block: border/title widget is library-specific; manual rewrite required",
  table: "T1 tui table: column sizing, selection and styling differ per library",
  layout: "T2 tui layout: constraint solver differs fundamentally; manual rewrite required",
  gauge: "T2 gauge widget: ratatui gauge is library-specific; manual rewrite required",
  tabs: "T2 tabs widget: ratatui tabs are library-specific; manual rewrite required",
  scrollbar: "T2 scrollbar widget: ratatui scrollbar is library-specific; manual rewrite required",
  draw: "T1 tui draw: redraw scheduling/thread-safety differs per library",
  flex: "T2 flex container: tview flex layout is library-specific; manual rewrite required",
  pages: "T2 pages container: tview page switching is library-specific; manual rewrite required",
  stop: "T1 tui stop: terminal restore behaviour differs per library",
});

// ML libraries (python). Estimator vs nn.Module vs Keras model are
// T2 apart; fit/predict entry points bridge for the estimator-shaped
// libraries only, pytorch training loops stay manual.
defineGroup("ml", [
  M("scikitlearn", "python", ["sklearn"], {
    model: "BaseEstimator", fit: "model.fit", predict: "model.predict",
    transform: "model.transform", score: "model.score",
    pipeline: "Pipeline", scaler: "StandardScaler",
    split: "train_test_split", crossVal: "cross_val_score",
    gridSearch: "GridSearchCV",
  }),
  M("pytorch", "python", ["torch"], {
    model: "nn.Module", tensor: "torch.tensor", optimizer: "Adam",
    loss: "nn.CrossEntropyLoss", trainMode: "model.train",
    evalMode: "model.eval", save: "torch.save", load: "torch.load",
    device: "torch.device", noGrad: "torch.no_grad",
    dataloader: "DataLoader", dataset: "Dataset",
  }),
  M("tensorflow", "python", ["tensorflow"], {
    model: "tf.keras.Model", sequential: "Sequential", dense: "Dense",
    compile: "model.compile", fit: "model.fit", predict: "model.predict",
    evaluate: "model.evaluate", tensor: "tf.constant",
    variable: "tf.Variable", save: "model.save",
  }),
  M("keras", "python", ["keras"], {
    model: "Model", sequential: "Sequential", dense: "Dense",
    compile: "model.compile", fit: "model.fit", predict: "model.predict",
    evaluate: "model.evaluate", input: "Input",
    earlyStopping: "EarlyStopping", save: "model.save",
  }),
  M("xgboost", "python", ["xgboost"], {
    model: "XGBModel", classifier: "XGBClassifier",
    regressor: "XGBRegressor", fit: "model.fit",
    predict: "model.predict", train: "xgb.train", dmatrix: "DMatrix",
    save: "model.save_model", load: "model.load_model",
  }),
  M("lightgbm", "python", ["lightgbm"], {
    model: "LGBMModel", classifier: "LGBMClassifier",
    regressor: "LGBMRegressor", fit: "model.fit",
    predict: "model.predict", train: "lgb.train", dataset: "Dataset",
    save: "model.save_model", load: "model.load_model",
  }),
], {
  model: "T2 ml model base: estimator vs nn.Module vs Keras model differ fundamentally; manual rewrite required",
  fit: "T1 ml fit: hyperparameter names, validation splitting and early-stopping defaults differ per library",
  predict: "T1 ml predict: output shape (labels vs probabilities) and batching differ per library",
  transform: "T2 ml transform: sklearn transformer protocol is library-specific; manual rewrite required",
  score: "T2 ml score: sklearn scorer defaults are library-specific; manual rewrite required",
  pipeline: "T2 ml pipeline: sklearn pipeline composition is library-specific; manual rewrite required",
  scaler: "T2 standard scaler: sklearn preprocessing is library-specific; manual rewrite required",
  split: "T1 train/test split: shuffle/stratify defaults differ per library",
  crossVal: "T2 cross-validation: sklearn CV splitters/scorers are library-specific; manual rewrite required",
  gridSearch: "T2 grid search: sklearn search protocol is library-specific; manual rewrite required",
  tensor: "T2 tensor: dtype/device/autograd semantics differ fundamentally; manual rewrite required",
  optimizer: "T2 optimizer: parameter groups and LR schedule wiring differ fundamentally; manual rewrite required",
  loss: "T1 loss: reduction and label-format expectations differ per library",
  trainMode: "T2 train mode: pytorch module mode switching is library-specific; manual rewrite required",
  evalMode: "T2 eval mode: pytorch module mode switching is library-specific; manual rewrite required",
  save: "T2 ml save: serialisation format is library-specific and not portable; manual rewrite required",
  load: "T2 ml load: serialisation format and unsafe-deserialisation risk differ fundamentally; manual rewrite required",
  device: "T2 device placement: pytorch device model is library-specific; manual rewrite required",
  noGrad: "T2 no-grad: autograd disabling is pytorch-specific; manual rewrite required",
  dataloader: "T2 dataloader: batching/shuffling/worker model differs fundamentally; manual rewrite required",
  dataset: "T2 dataset: dataset protocol differs fundamentally; manual rewrite required",
  sequential: "T1 sequential model: layer stacking semantics differ per library",
  dense: "T1 dense layer: initializer/activation defaults differ per library",
  compile: "T2 ml compile: optimizer/loss/metric wiring differs fundamentally; manual rewrite required",
  evaluate: "T1 ml evaluate: metric aggregation and return shape differ per library",
  variable: "T2 tf variable: tensorflow variable semantics are library-specific; manual rewrite required",
  input: "T1 input layer: shape/dtype declaration differs per library",
  earlyStopping: "T1 early stopping: monitor/patience/restore defaults differ per library",
  classifier: "T1 classifier: hyperparameter names and class-weight handling differ per library",
  regressor: "T1 regressor: hyperparameter names and objective defaults differ per library",
  train: "T2 ml train: native training API and eval-set wiring differ fundamentally; manual rewrite required",
  dmatrix: "T2 dmatrix: xgboost data container is library-specific; manual rewrite required",
});

// Scheduling/cron. Expression dialect (5 vs 6 fields, seconds, ?/L/W),
// timezone/DST handling, missed-run policy and persistence are T2
// apart; schedule/start/stop entry points only bridge.
defineGroup("cron", [
  M("nodecron", "typescript", ["node-cron"], {
    schedule: "cron.schedule", validate: "cron.validate",
    getTasks: "cron.getTasks",
  }),
  M("croner", "typescript", ["croner"], {
    schedule: "Cron", nextRun: "job.nextRun", stop: "job.stop",
    pause: "job.pause", resume: "job.resume", trigger: "job.trigger",
    isRunning: "job.isRunning",
  }),
  M("apscheduler", "python", ["apscheduler"], {
    scheduler: "BackgroundScheduler", schedule: "scheduler.add_job",
    start: "scheduler.start", shutdown: "scheduler.shutdown",
    cronTrigger: "CronTrigger", intervalTrigger: "IntervalTrigger",
    pause: "scheduler.pause_job", resume: "scheduler.resume_job",
    remove: "scheduler.remove_job",
  }),
  M("quartz", "java", ["org.quartz"], {
    scheduler: "StdSchedulerFactory", schedule: "scheduler.scheduleJob",
    start: "scheduler.start", shutdown: "scheduler.shutdown",
    jobBuilder: "JobBuilder", triggerBuilder: "TriggerBuilder",
    cronSchedule: "CronScheduleBuilder", pause: "scheduler.pauseJob",
    resume: "scheduler.resumeJob", deleteJob: "scheduler.deleteJob",
  }),
  M("robfigcron", "go", ["github.com/robfig/cron/v3"], {
    scheduler: "cron.New", schedule: "c.AddFunc", addJob: "c.AddJob",
    start: "c.Start", stop: "c.Stop", parser: "cron.NewParser",
    entry: "c.Entry", remove: "c.Remove",
  }),
  M("schedulepy", "python", ["schedule"], {
    schedule: "schedule.every", runPending: "schedule.run_pending",
    runAll: "schedule.run_all", clear: "schedule.clear",
    cancel: "schedule.cancel_job", nextRun: "schedule.next_run",
  }),
], {
  schedule: "T2 cron schedule: expression dialect, timezone/DST and missed-run policy differ fundamentally; manual rewrite and schedule audit required",
  validate: "T1 cron validate: accepted expression dialect differs per library",
  getTasks: "T2 get tasks: node-cron task registry is library-specific; manual rewrite required",
  nextRun: "T1 next run: timezone/DST computation differs per library",
  stop: "T1 cron stop: in-flight job handling differs per library",
  pause: "T1 cron pause: missed-run behaviour on resume differs per library",
  resume: "T1 cron resume: missed-run behaviour differs per library",
  trigger: "T2 cron trigger: manual-fire semantics are library-specific; manual rewrite required",
  isRunning: "T1 is-running check: state model differs per library",
  scheduler: "T2 scheduler: persistence, clustering and executor model differ fundamentally; manual rewrite required",
  start: "T1 scheduler start: startup misfire handling differs per library",
  shutdown: "T1 scheduler shutdown: wait-for-jobs behaviour differs per library",
  cronTrigger: "T2 cron trigger class: apscheduler trigger model is library-specific; manual rewrite required",
  intervalTrigger: "T2 interval trigger: apscheduler trigger model is library-specific; manual rewrite required",
  remove: "T1 remove job: unknown-job error behaviour differs per library",
  jobBuilder: "T2 job builder: quartz job-detail model is library-specific; manual rewrite required",
  triggerBuilder: "T2 trigger builder: quartz trigger model is library-specific; manual rewrite required",
  cronSchedule: "T2 cron schedule builder: quartz expression dialect is library-specific; manual rewrite required",
  deleteJob: "T1 delete job: trigger cleanup behaviour differs per library",
  addJob: "T2 add job: robfig Job interface is library-specific; manual rewrite required",
  parser: "T2 cron parser: robfig parser options/descriptors are library-specific; manual rewrite required",
  entry: "T2 cron entry: robfig entry inspection is library-specific; manual rewrite required",
  runPending: "T2 run pending: schedule polling loop is library-specific; manual rewrite required",
  runAll: "T2 run all: schedule run-all semantics are library-specific; manual rewrite required",
  clear: "T2 clear jobs: schedule registry clearing is library-specific; manual rewrite required",
  cancel: "T1 cancel job: unknown-job behaviour differs per library",
});

// CSV parse/format. Streaming vs whole-string, header handling, quote/
// escape rules, type coercion and error recovery are T1/T2 apart;
// parse/format entry points only bridge. Identity parse->parse is
// same spelling, not same semantics.
defineGroup("csv", [
  M("papaparse", "typescript", ["papaparse"], {
    parse: "Papa.parse", format: "Papa.unparse",
    parseRemote: "Papa.parseRemote", abort: "parser.abort",
  }),
  M("csvparse", "typescript", ["csv-parse"], {
    parse: "parse", parser: "Parser",
  }),
  M("fastcsv", "typescript", ["@fast-csv/parse", "@fast-csv/format"], {
    parse: "parse", parseString: "parseString", parseFile: "parseFile",
    format: "format", write: "write", writeToString: "writeToString",
    writeToPath: "writeToPath",
  }),
  M("d3dsv", "typescript", ["d3-dsv"], {
    parse: "csvParse", format: "csvFormat", parseRows: "csvParseRows",
    formatRows: "csvFormatRows", autoType: "autoType",
    tsvParse: "tsvParse", tsvFormat: "tsvFormat",
  }),
  M("pycsv", "python", ["csv"], {
    parse: "csv.reader", format: "csv.writer", dictReader: "csv.DictReader",
    dictWriter: "csv.DictWriter", registerDialect: "csv.register_dialect",
    fieldSizeLimit: "csv.field_size_limit", sniffer: "csv.Sniffer",
  }),
  M("encodingcsv", "go", ["encoding/csv"], {
    parse: "csv.NewReader", format: "csv.NewWriter",
    readAll: "reader.ReadAll", writeAll: "writer.WriteAll",
    read: "reader.Read", write: "writer.Write", flush: "writer.Flush",
  }),
], {
  parse: "T1 csv parse: streaming vs whole-string, header handling, quote/escape rules and type coercion differ; row shape must be re-checked",
  format: "T1 csv format: quoting policy, delimiter and line terminator defaults differ per library",
  parseRemote: "T2 parse remote: papaparse download/worker model is library-specific; manual rewrite required",
  abort: "T2 parser abort: papaparse abort handle is library-specific; manual rewrite required",
  parser: "T2 csv parser class: stream parser lifecycle differs fundamentally; manual rewrite required",
  parseString: "T1 parse string: header handling and type coercion differ per library",
  parseFile: "T1 parse file: encoding and error handling differ per library",
  write: "T1 csv write: quoting policy and stream lifecycle differ per library",
  writeToString: "T1 write to string: quoting policy and header handling differ per library",
  writeToPath: "T1 write to path: encoding and overwrite behaviour differ per library",
  parseRows: "T1 parse rows: headerless row shape differs per library",
  formatRows: "T1 format rows: quoting policy differs per library",
  autoType: "T2 auto type: d3-dsv type inference is library-specific; manual rewrite required",
  tsvParse: "T1 tsv parse: header handling and type coercion differ per library",
  tsvFormat: "T1 tsv format: quoting policy differs per library",
  dictReader: "T2 dict reader: python csv DictReader restkey/restval semantics are library-specific; manual rewrite required",
  dictWriter: "T2 dict writer: python csv DictWriter extrasaction semantics are library-specific; manual rewrite required",
  registerDialect: "T2 register dialect: python csv dialect registry is library-specific; manual rewrite required",
  fieldSizeLimit: "T2 field size limit: python csv global limit is library-specific; manual rewrite required",
  sniffer: "T2 csv sniffer: python csv dialect sniffing is library-specific; manual rewrite required",
  readAll: "T1 read all rows: error recovery and record shape differ per library",
  writeAll: "T1 write all rows: quoting policy and flush behaviour differ per library",
  read: "T1 read record: EOF/error signalling differs per library",
  write: "T1 write record: quoting policy and buffering differ per library",
  flush: "T1 csv flush: buffering model differs per library",
});

// ---- MEGACOOK9: graphql / dbdriver / mocking / di / rpc /
// serialization / compression / decimal, plus deepened e2e,
// css-preprocessor, mobile, data, css-in-js, analytics,
// errortracking, image above ----
// Same honesty rules: identity name = same spelling in target, not
// T0 equivalence; a shared concept is a T1 rename for review; a
// concept only one side has stays verbatim and is reported
// fw/alias-unmapped with its T2 note. Every concept in the new
// tables carries a note, and every member declares an entry/client
// concept so no pair is alias-empty -- that bridge is a signpost
// for manual rewrite (T2), never equivalence. No synonyms in the
// new tables: new members introduce no many-to-one source collapse
// (frameworkAliasCollisions inventory asserted in tests).

// GraphQL servers/execution. Schema language, resolver context,
// directives, federation and subscription transports are T2 apart;
// only entry, schema construction, execute, parse/print and type
// names bridge. strawberry/ariadne are code-first/SDL-first Python,
// apolloserver/yogagraphql/mercurius are server frameworks over
// graphql-js: entry renames between those shapes are not equivalence.
defineGroup("graphql", [
  M("graphqljs", "typescript", ["graphql"], {
    entry: "graphql", buildSchema: "buildSchema", parse: "parse",
    print: "print", validate: "validate", schema: "GraphQLSchema",
    objectType: "GraphQLObjectType", stringType: "GraphQLString",
    nonNull: "GraphQLNonNull", listType: "GraphQLList",
    execute: "execute", subscribe: "subscribe",
  }),
  M("apolloserver", "typescript", ["@apollo/server"], {
    entry: "ApolloServer", start: "startStandaloneServer",
    execute: "server.executeOperation", schema: "typeDefs",
    resolvers: "resolvers", plugin: "ApolloServerPluginLandingPageLocalDefault",
  }),
  M("yogagraphql", "typescript", ["graphql-yoga"], {
    entry: "createYoga", schema: "createSchema",
    resolvers: "resolvers", pubsub: "createPubSub",
    maskedErrors: "maskError",
  }),
  M("mercurius", "typescript", ["mercurius"], {
    entry: "mercurius", schema: "schema", resolvers: "resolvers",
    loaders: "loaders", subscription: "subscription",
  }),
  M("strawberry", "python", ["strawberry"], {
    entry: "strawberry.Schema",
    type: "strawberry.type", field: "strawberry.field",
    execute: "schema.execute_sync", federation: "strawberry.federation.Schema",
  }),
  M("ariadne", "python", ["ariadne"], {
    entry: "make_executable_schema", queryType: "QueryType",
    mutationType: "MutationType", execute: "graphql_sync",
    loadSchema: "load_schema_from_path", snakeCase: "snake_case_fallback_resolvers",
  }),
], {
  entry: "T2 graphql entry: schema-first vs code-first, server framework vs execution library and transport differ fundamentally; manual rewrite required",
  buildSchema: "T1 graphql buildSchema: SDL parsing, directive handling and resolver attachment differ per library",
  parse: "T1 graphql parse: AST node shapes and location info differ per library",
  print: "T1 graphql print: formatting, directive ordering and description handling differ per library",
  validate: "T1 graphql validate: rule set and error shapes differ per library",
  schema: "T2 graphql schema: type system, directives, federation and resolver wiring differ fundamentally; manual rewrite required",
  objectType: "T2 graphql object type: programmatic type construction has no SDL/code-first equivalent; manual rewrite required",
  stringType: "T1 graphql string scalar: coercion/serialisation of non-string values differs per library",
  nonNull: "T1 graphql non-null: null propagation and error paths differ per executor",
  listType: "T1 graphql list: item nullability and iterable handling differ per executor",
  execute: "T1 graphql execute: context, variable coercion, error format and async execution differ per library",
  subscribe: "T2 graphql subscribe: subscription transport (WS/SSE) and async iterator model differ fundamentally; manual rewrite required",
  start: "T2 apollo start: standalone HTTP server setup has no equivalent in execution libraries; manual rewrite required",
  resolvers: "T2 graphql resolvers: resolver signature, context and parent/args shape differ fundamentally; manual rewrite required",
  plugin: "T2 apollo plugin: server plugin lifecycle is Apollo-specific; manual rewrite required",
  pubsub: "T2 yoga pubsub: in-memory pub/sub scaling and subscription delivery are library-specific; manual rewrite required",
  maskedErrors: "T2 yoga masked errors: error masking policy is library-specific; manual rewrite required",
  loaders: "T2 mercurius loaders: batched loader declaration is mercurius-specific; manual rewrite required",
  subscription: "T2 mercurius subscription: pub/sub broker and transport are library-specific; manual rewrite required",
  type: "T2 strawberry type: dataclass-based type definition has no SDL equivalent; manual rewrite required",
  field: "T2 strawberry field: resolver/field declaration is code-first specific; manual rewrite required",
  federation: "T2 strawberry federation: entity/key directive model is federation-specific; manual rewrite required",
  queryType: "T2 ariadne query type: bindable resolver registration is ariadne-specific; manual rewrite required",
  mutationType: "T2 ariadne mutation type: bindable resolver registration is ariadne-specific; manual rewrite required",
  loadSchema: "T1 ariadne load schema: SDL file loading/globbing differs per library",
  snakeCase: "T2 ariadne snake case: fallback resolver naming is ariadne-specific; manual rewrite required",
});

// Database drivers (below ORMs). Wire protocol, parameter binding
// ($1 vs ? vs named), pooling, transaction isolation and type
// mapping are T2 apart; only client/connect, query/execute,
// transaction and close names bridge. mongodb is a document store:
// find/insertOne have no SQL counterpart and stay unmapped against
// SQL drivers. bettersqlite3/rusqlite are embedded and synchronous.
defineGroup("dbdriver", [
  M("pg", "typescript", ["pg"], {
    entry: "Pool", client: "Client", connect: "pool.connect",
    query: "pool.query", end: "pool.end", types: "types",
  }),
  M("mysql2", "typescript", ["mysql2/promise", "mysql2"], {
    entry: "createPool", connect: "createConnection",
    query: "pool.query", execute: "pool.execute", end: "pool.end",
    format: "format",
  }),
  M("bettersqlite3", "typescript", ["better-sqlite3"], {
    entry: "Database", prepare: "db.prepare", get: "stmt.get",
    all: "stmt.all", run: "stmt.run", transaction: "db.transaction",
    exec: "db.exec", pragma: "db.pragma", close: "db.close",
  }),
  M("mongodb", "typescript", ["mongodb"], {
    entry: "MongoClient", connect: "client.connect",
    collection: "db.collection", find: "collection.find",
    insertOne: "collection.insertOne", updateOne: "collection.updateOne",
    deleteOne: "collection.deleteOne", close: "client.close",
    objectId: "ObjectId",
  }),
  M("psycopg", "python", ["psycopg"], {
    entry: "psycopg.connect",
    execute: "conn.execute", cursor: "conn.cursor",
    commit: "conn.commit", rollback: "conn.rollback",
    close: "conn.close", pipeline: "conn.pipeline",
  }),
  M("rusqlite", "rust", ["rusqlite"], {
    entry: "Connection", connect: "Connection.open",
    execute: "conn.execute", prepare: "conn.prepare",
    queryRow: "conn.query_row", transaction: "conn.transaction",
    close: "conn.close",
  }),
], {
  entry: "T2 db driver entry: wire protocol, pooling, embedded vs server and credentials differ fundamentally; manual rewrite required",
  client: "T2 db client: single-connection vs pool checkout semantics differ fundamentally; manual rewrite required",
  connect: "T2 db connect: connection string, TLS, pooling and checkout/release differ fundamentally; manual rewrite required",
  query: "T1 db query: parameter binding syntax, row shape and type mapping differ per driver",
  end: "T1 db pool end: draining in-flight queries and idle-client handling differ per driver",
  types: "T2 pg types: Postgres type-parser registry is driver-specific; manual rewrite required",
  execute: "T1 db execute: prepared-statement vs simple-query protocol and parameter binding differ per driver",
  format: "T2 mysql format: client-side SQL interpolation/escaping is mysql2-specific and unsafe to carry over; manual rewrite required",
  prepare: "T1 db prepare: statement caching, parameter binding and lifetime differ per driver",
  get: "T1 db get row: missing-row representation (undefined vs error) differs per driver",
  all: "T1 db all rows: row shape, column naming and memory materialisation differ per driver",
  run: "T1 db run: last-insert-id/changes reporting differs per driver",
  transaction: "T2 db transaction: isolation, savepoints, nesting and retry-on-serialization differ fundamentally; manual rewrite required",
  exec: "T1 db exec: multi-statement execution and error reporting differ per driver",
  pragma: "T2 sqlite pragma: SQLite pragmas have no server-database equivalent; manual rewrite required",
  close: "T1 db close: in-flight work draining and use-after-close errors differ per driver",
  collection: "T2 mongodb collection: document collection has no SQL table equivalent; manual rewrite required",
  find: "T2 mongodb find: filter document, cursor and projection model differ fundamentally from SQL; manual rewrite required",
  insertOne: "T2 mongodb insertOne: document shape, _id generation and write concern differ fundamentally; manual rewrite required",
  updateOne: "T2 mongodb updateOne: update operators and upsert semantics differ fundamentally; manual rewrite required",
  deleteOne: "T2 mongodb deleteOne: filter matching and write concern differ fundamentally; manual rewrite required",
  objectId: "T2 mongodb ObjectId: id generation/ordering has no SQL key equivalent; manual rewrite required",
  cursor: "T1 db cursor: server-side vs client-side cursor, iteration and row factory differ per driver",
  commit: "T1 db commit: autocommit defaults and transaction state after commit differ per driver",
  rollback: "T1 db rollback: savepoint and aborted-transaction state differ per driver",
  pipeline: "T2 psycopg pipeline: Postgres pipeline mode is driver-specific; manual rewrite required",
  queryRow: "T1 db query_row: missing-row error and row mapping differ per driver",
});

// Mocking/test doubles. Hoisting, module registry interception,
// network interception and strictness/verification models are T2
// apart; only entry, mock/stub/spy, patch, verify and restore names
// bridge. msw/nock intercept HTTP, they do not mock functions:
// handler/server names stay unmapped against sinon/mockito.
defineGroup("mocking", [
  M("sinon", "typescript", ["sinon"], {
    entry: "sinon", stub: "stub", spy: "spy", mock: "mock",
    fake: "fake", restore: "restore", fakeTimers: "useFakeTimers",
    sandbox: "createSandbox",
  }),
  M("msw", "typescript", ["msw", "msw/node"], {
    entry: "setupServer", http: "http", response: "HttpResponse",
    listen: "server.listen", close: "server.close",
    resetHandlers: "server.resetHandlers", delay: "delay",
  }),
  M("nock", "typescript", ["nock"], {
    entry: "nock", reply: "scope.reply", get: "scope.get",
    cleanAll: "cleanAll", disableNetConnect: "disableNetConnect",
    isDone: "scope.isDone",
  }),
  M("unittestmock", "python", ["unittest.mock"], {
    entry: "unittest.mock", mock: "Mock", magicMock: "MagicMock",
    patch: "patch", call: "call", assertCalled: "mock.assert_called_with",
    createAutospec: "create_autospec", sentinel: "sentinel",
  }),
  M("mockito", "java", ["org.mockito.Mockito"], {
    entry: "Mockito", mock: "Mockito.mock", spy: "Mockito.spy",
    when: "Mockito.when", verify: "Mockito.verify",
    any: "ArgumentMatchers.any", captor: "ArgumentCaptor.forClass",
  }),
  M("gomock", "go", ["go.uber.org/mock/gomock"], {
    entry: "gomock", controller: "gomock.NewController",
    expect: "mock.EXPECT", finish: "ctrl.Finish", any: "gomock.Any",
    inOrder: "gomock.InOrder",
  }),
], {
  entry: "T2 mocking entry: function doubles vs module interception vs HTTP interception differ fundamentally; manual rewrite required",
  stub: "T1 mock stub: programmable behaviour, call recording and restore semantics differ per library",
  spy: "T1 mock spy: call-through vs replacement and argument recording differ per library",
  mock: "T1 mock object: strictness, auto-speccing and unexpected-call behaviour differ per library",
  fake: "T1 sinon fake: fake callback/returns behaviour is sinon-shaped; review after rename",
  restore: "T1 mock restore: what is restored (stubbed methods, timers, handlers) differs per library",
  fakeTimers: "T2 fake timers: clock faking scope (Date, setTimeout, rAF) differs fundamentally; manual rewrite required",
  sandbox: "T2 sinon sandbox: grouped fake/restore lifecycle is sinon-specific; manual rewrite required",
  http: "T2 msw http: request handler declaration has no function-mock equivalent; manual rewrite required",
  response: "T2 msw response: mocked HTTP response construction is msw-specific; manual rewrite required",
  listen: "T2 msw listen: network interception startup and unhandled-request policy differ fundamentally; manual rewrite required",
  close: "T1 mock close: interception teardown and pending-request handling differ per library",
  resetHandlers: "T2 msw resetHandlers: runtime handler reset is msw-specific; manual rewrite required",
  delay: "T1 msw delay: artificial latency units and real-timer interaction differ per library",
  reply: "T2 nock reply: HTTP interceptor reply chain has no function-mock equivalent; manual rewrite required",
  get: "T2 nock get: HTTP verb interceptor declaration is nock-specific; manual rewrite required",
  cleanAll: "T1 nock cleanAll: interceptor cleanup scope differs per library",
  disableNetConnect: "T2 nock disableNetConnect: real-network blocking policy is nock-specific; manual rewrite required",
  isDone: "T1 nock isDone: pending-interceptor assertion semantics differ per library",
  magicMock: "T2 MagicMock: magic-method support is Python-specific; manual rewrite required",
  patch: "T2 mock patch: patch-target resolution (where looked up vs where defined) differs fundamentally; manual rewrite required",
  call: "T1 mock call: expected-call representation and ordering assertions differ per library",
  assertCalled: "T1 mock assert called: argument equality and call-count semantics differ per library",
  createAutospec: "T2 autospec: signature-checked mock creation is Python-specific; manual rewrite required",
  sentinel: "T2 sentinel: unique sentinel objects are unittest.mock-specific; manual rewrite required",
  when: "T1 mockito when: stubbing strictness and argument matching differ per library",
  verify: "T1 mock verify: verification mode, ordering and no-more-interactions semantics differ per library",
  any: "T1 mock any matcher: type checking of the any-matcher differs per library",
  captor: "T2 argument captor: captured-argument model is mockito-specific; manual rewrite required",
  controller: "T2 gomock controller: generated mocks and controller lifecycle are gomock-specific; manual rewrite required",
  expect: "T2 gomock EXPECT: generated EXPECT recorder has no handwritten-mock equivalent; manual rewrite required",
  finish: "T1 gomock finish: expectation checking timing (deferred vs explicit) differs per library",
  inOrder: "T1 mock inOrder: ordering constraint scope differs per library",
});

// Dependency injection. Registration models (decorators vs modules
// vs providers dict vs codegen), scopes/lifetimes and resolution
// errors are T2 apart; only container/entry, bind/register,
// resolve/get, inject and singleton names bridge.
defineGroup("di", [
  M("inversify", "typescript", ["inversify"], {
    entry: "Container", injectable: "injectable",
    inject: "inject", bind: "container.bind", resolve: "container.get",
    unbind: "container.unbind",
  }),
  M("tsyringe", "typescript", ["tsyringe"], {
    entry: "container", injectable: "injectable",
    inject: "inject", register: "container.register",
    resolve: "container.resolve", singleton: "singleton",
    autoInjectable: "autoInjectable",
  }),
  M("awilix", "typescript", ["awilix"], {
    entry: "createContainer", register: "container.register",
    resolve: "container.resolve", asClass: "asClass",
    asFunction: "asFunction", asValue: "asValue", scope: "container.createScope",
  }),
  M("dependencyinjector", "python", ["dependency_injector"], {
    entry: "containers.DeclarativeContainer",
    factory: "providers.Factory", singleton: "providers.Singleton",
    configuration: "providers.Configuration",
    resource: "providers.Resource", wiring: "container.wire",
  }),
  M("guice", "java", ["com.google.inject.Guice"], {
    entry: "Guice.createInjector", module: "AbstractModule",
    inject: "Inject", resolve: "injector.getInstance",
    bind: "binder.bind", singleton: "Singleton",
  }),
  M("phpdi", "php", ["DI\\ContainerBuilder", "php-di/php-di"], {
    entry: "ContainerBuilder", resolve: "container.get",
    autowire: "autowire", create: "create", definitions: "addDefinitions",
  }),
], {
  entry: "T2 di entry: decorator vs module vs provider-dict vs builder registration differ fundamentally; manual rewrite required",
  injectable: "T1 di injectable: metadata emission (reflect-metadata/decorators) and marking requirements differ per library",
  inject: "T1 di inject: token/key resolution and optional/property injection differ per library",
  bind: "T1 di bind: binding DSL, scope/lifetime and constant/provider variants differ per library",
  resolve: "T1 di resolve: missing-binding errors, circular-dependency detection and scope differ per library",
  unbind: "T2 inversify unbind: binding removal/snapshot model is inversify-specific; manual rewrite required",
  register: "T1 di register: token, provider shape and lifetime options differ per library",
  singleton: "T1 di singleton: singleton scope root (container vs injector vs process) differs per library",
  autoInjectable: "T2 tsyringe autoInjectable: constructor auto-resolution is tsyringe-specific; manual rewrite required",
  asClass: "T2 awilix asClass: resolver builder chain is awilix-specific; manual rewrite required",
  asFunction: "T2 awilix asFunction: resolver builder chain is awilix-specific; manual rewrite required",
  asValue: "T1 awilix asValue: value registration vs constant binding semantics differ per library",
  scope: "T2 awilix scope: scoped container lifetime/disposal is awilix-specific; manual rewrite required",
  factory: "T1 di factory provider: argument overriding and provider composition differ per library",
  configuration: "T2 dependency-injector configuration: config provider/env loading is library-specific; manual rewrite required",
  resource: "T2 dependency-injector resource: init/shutdown resource lifecycle is library-specific; manual rewrite required",
  wiring: "T2 dependency-injector wiring: @inject wiring into modules is library-specific; manual rewrite required",
  module: "T2 guice module: module configure/bind DSL has no decorator equivalent; manual rewrite required",
  autowire: "T1 php-di autowire: autowiring heuristics and definition compilation differ per library",
  create: "T1 php-di create: object-creation definition semantics differ per library",
  definitions: "T2 php-di definitions: definition file/array format is php-di-specific; manual rewrite required",
});

// RPC frameworks. Transport (HTTP/JSON vs HTTP/2 protobuf vs
// contract-first REST), schema/codegen and error models are T2
// apart; only entry, router/procedure, client and server names
// bridge. ts-rest is contract-first REST, not RPC: contract/client
// bridge as signposts only.
defineGroup("rpc", [
  M("trpc", "typescript", ["@trpc/server", "@trpc/client"], {
    entry: "initTRPC", router: "router", procedure: "publicProcedure",
    client: "createTRPCProxyClient", input: "procedure.input",
    query: "procedure.query", mutation: "procedure.mutation",
    middleware: "middleware",
  }),
  M("orpc", "typescript", ["@orpc/server", "@orpc/client"], {
    entry: "os", procedure: "os.handler", router: "os.router",
    client: "createORPCClient", implement: "implement",
    input: "os.input", output: "os.output",
  }),
  M("tsrest", "typescript", ["@ts-rest/core", "@ts-rest/express"], {
    entry: "initContract",
    client: "initClient", router: "contract.router",
    endpoints: "createExpressEndpoints",
  }),
  M("grpcjs", "typescript", ["@grpc/grpc-js", "@grpc/proto-loader"], {
    entry: "Server",
    loadPackage: "loadPackageDefinition", credentials: "credentials",
    clientConstructor: "makeClientConstructor",
    status: "status",
  }),
  M("connectrpc", "typescript",
    ["@connectrpc/connect", "@connectrpc/connect-node"], {
    entry: "createClient",
    transport: "createConnectTransport", error: "ConnectError",
    routerTransport: "createRouterTransport", code: "Code",
  }),
  M("grpcio", "python", ["grpc"], {
    entry: "grpc.server",
    channel: "grpc.insecure_channel", secureChannel: "grpc.secure_channel",
    credentials: "grpc.ssl_channel_credentials",
    statusCode: "grpc.StatusCode",
  }),
], {
  entry: "T2 rpc entry: transport, schema/codegen and error model differ fundamentally; manual rewrite required",
  router: "T2 rpc router: procedure nesting, merging and path derivation differ fundamentally; manual rewrite required",
  procedure: "T2 rpc procedure: input validation, middleware chain and handler signature differ fundamentally; manual rewrite required",
  client: "T1 rpc client: proxy vs generated stub, batching and transport options differ per library",
  input: "T1 rpc input: validator library and input coercion differ per framework",
  query: "T1 trpc query: query vs mutation HTTP semantics/caching differ per framework",
  mutation: "T1 trpc mutation: mutation invalidation and HTTP semantics differ per framework",
  middleware: "T2 rpc middleware: context extension and next/opts shape differ fundamentally; manual rewrite required",
  implement: "T2 orpc implement: contract implementation binding is orpc-specific; manual rewrite required",
  output: "T1 orpc output: output validation/serialisation differs per framework",
  endpoints: "T2 ts-rest endpoints: express endpoint wiring is ts-rest-specific; manual rewrite required",
  loadPackage: "T2 grpc loadPackage: proto loading/codegen model is grpc-specific; manual rewrite required",
  credentials: "T2 rpc credentials: TLS/channel credentials differ fundamentally; manual rewrite required",
  clientConstructor: "T2 grpc clientConstructor: generated client constructor is grpc-specific; manual rewrite required",
  status: "T1 grpc status: status-code vocabulary mapping differs per framework",
  transport: "T2 connect transport: Connect/gRPC/gRPC-Web protocol selection is connect-specific; manual rewrite required",
  error: "T1 rpc error: error code/details/metadata shape differs per framework",
  routerTransport: "T2 connect routerTransport: in-process transport is connect-specific; manual rewrite required",
  code: "T1 connect code: error-code vocabulary mapping differs per framework",
  channel: "T2 grpc channel: channel options, load balancing and retry policy differ fundamentally; manual rewrite required",
  secureChannel: "T2 grpc secureChannel: TLS credentials and authority override differ fundamentally; manual rewrite required",
  statusCode: "T1 grpc statusCode: status-code vocabulary mapping differs per framework",
});

// Binary serialization. Wire format compatibility is never implied
// by a rename: protobuf/avro need schemas, msgpack/cbor/bson are
// schemaless but mutually unreadable, flatbuffers is zero-copy
// builder-based. Only entry, encode/decode and schema names bridge.
defineGroup("serialization", [
  M("protobufjs", "typescript", ["protobufjs"], {
    entry: "protobuf", root: "Root", load: "protobuf.load", lookupType: "root.lookupType",
    encode: "message.encode", decode: "message.decode",
    verify: "message.verify", create: "message.create",
  }),
  M("msgpack", "typescript", ["@msgpack/msgpack"], {
    entry: "ExtensionCodec", encode: "encode", decode: "decode",
    encoder: "Encoder", decoder: "Decoder",
  }),
  M("avrojs", "typescript", ["avro-js"], {
    entry: "avro.Type", schema: "avro.parse", type: "Type",
    encode: "type.toBuffer", decode: "type.fromBuffer",
    isValid: "type.isValid",
  }),
  M("cborx", "typescript", ["cbor-x"], {
    entry: "addExtension", encode: "encode", decode: "decode",
    encoder: "Encoder", decoder: "Decoder",
  }),
  M("flatbuffers", "typescript", ["flatbuffers"], {
    entry: "Builder", finish: "builder.finish",
    byteBuffer: "ByteBuffer", createString: "builder.createString",
  }),
  M("bson", "typescript", ["bson"], {
    entry: "BSON", encode: "serialize", decode: "deserialize",
    objectId: "ObjectId", decimal128: "Decimal128", binary: "Binary",
  }),
], {
  entry: "T2 serialization entry: wire formats are mutually unreadable and schema requirements differ fundamentally; manual rewrite required",
  load: "T1 protobuf load: .proto loading, import resolution and keepCase options differ per library",
  root: "T2 protobuf root: reflection namespace/schema loading is protobuf-specific; manual rewrite required",
  lookupType: "T2 protobuf lookupType: schema type resolution is protobuf-specific; manual rewrite required",
  encode: "T1 serialization encode: wire format, type mapping (dates, bigint, undefined) and options differ; output bytes are not interchangeable",
  decode: "T1 serialization decode: type revival (dates, maps, bigint) and malformed-input errors differ per format",
  verify: "T1 protobuf verify: message verification strictness differs per library",
  create: "T1 protobuf create: default-field population differs per library",
  encoder: "T1 serialization encoder: streaming/reuse and extension registration differ per library",
  decoder: "T1 serialization decoder: streaming, partial-input and type-revival behaviour differ per library",
  schema: "T2 avro schema: schema evolution/compatibility rules are avro-specific; manual rewrite required",
  type: "T2 avro type: compiled schema type has no schemaless equivalent; manual rewrite required",
  isValid: "T1 avro isValid: validation strictness and error detail differ per library",
  finish: "T2 flatbuffers finish: root-table finalisation is flatbuffers-specific; manual rewrite required",
  byteBuffer: "T2 flatbuffers ByteBuffer: zero-copy read buffer is flatbuffers-specific; manual rewrite required",
  createString: "T2 flatbuffers createString: offset-based string creation is flatbuffers-specific; manual rewrite required",
  objectId: "T2 bson ObjectId: MongoDB id type has no generic serialization equivalent; manual rewrite required",
  decimal128: "T2 bson Decimal128: decimal128 representation is BSON-specific; manual rewrite required",
  binary: "T1 bson Binary: binary subtype handling differs per format",
});

// Compression. Formats (gzip/zlib/deflate/brotli/LZ-string) are
// not interchangeable by rename; streaming vs sync, dictionary and
// window options are T1/T2. Only entry, compress/decompress and
// gzip/deflate/inflate names bridge.
defineGroup("compression", [
  M("pako", "typescript", ["pako"], {
    compress: "deflate", decompress: "inflate",
    gzip: "gzip", ungzip: "ungzip", deflateRaw: "deflateRaw",
    inflateRaw: "inflateRaw", deflater: "Deflate", inflater: "Inflate",
  }),
  M("fflate", "typescript", ["fflate"], {
    compress: "gzipSync", decompress: "gunzipSync",
    zlib: "zlibSync", unzlib: "unzlibSync", deflate: "deflateSync",
    inflate: "inflateSync", zip: "zipSync", unzip: "unzipSync",
  }),
  M("lzstring", "typescript", ["lz-string"], {
    compress: "compress", decompress: "decompress",
    compressBase64: "compressToBase64",
    decompressBase64: "decompressFromBase64",
    compressUri: "compressToEncodedURIComponent",
    decompressUri: "decompressFromEncodedURIComponent",
  }),
  M("nodezlib", "typescript", ["node:zlib"], {
    compress: "gzipSync", decompress: "gunzipSync",
    deflate: "deflateSync", inflate: "inflateSync",
    brotliCompress: "brotliCompressSync",
    brotliDecompress: "brotliDecompressSync", createGzip: "createGzip",
  }),
  M("zlibpy", "python", ["zlib"], {
    compress: "zlib.compress",
    decompress: "zlib.decompress", compressObj: "zlib.compressobj",
    decompressObj: "zlib.decompressobj", crc32: "zlib.crc32",
    adler32: "zlib.adler32",
  }),
  M("flate2", "rust", ["flate2"], {
    compress: "GzEncoder", decompress: "GzDecoder",
    zlibEncoder: "ZlibEncoder", deflateEncoder: "DeflateEncoder",
    compression: "Compression",
  }),
], {
  compress: "T1 compression compress: format, level scale, dictionary and sync-vs-streaming differ per library; output bytes differ",
  decompress: "T1 compression decompress: format detection, trailing-data and corrupt-input errors differ per library",
  gzip: "T1 gzip: header fields (mtime, filename) and level scale differ per library",
  ungzip: "T1 gunzip: multi-member gzip handling differs per library",
  deflateRaw: "T1 deflateRaw: raw deflate window/dictionary handling differs per library",
  inflateRaw: "T1 inflateRaw: raw inflate window/dictionary handling differs per library",
  deflater: "T2 pako Deflate: streaming chunk/flush model is pako-specific; manual rewrite required",
  inflater: "T2 pako Inflate: streaming chunk/flush model is pako-specific; manual rewrite required",
  zlib: "T1 zlib format: wrapper/checksum handling differs per library",
  unzlib: "T1 unzlib: wrapper/checksum validation differs per library",
  deflate: "T1 deflate: zlib-wrapper vs raw distinction and level scale differ per library",
  inflate: "T1 inflate: zlib-wrapper vs raw distinction and dictionary handling differ per library",
  zip: "T2 fflate zip: archive container (entries, timestamps) has no single-stream equivalent; manual rewrite required",
  unzip: "T2 fflate unzip: archive extraction/filtering is library-specific; manual rewrite required",
  compressBase64: "T2 lz-string base64: LZ-string encoding is not gzip/deflate; manual rewrite required",
  decompressBase64: "T2 lz-string base64 decode: LZ-string encoding is not gzip/deflate; manual rewrite required",
  compressUri: "T2 lz-string URI: URI-safe LZ encoding is library-specific; manual rewrite required",
  decompressUri: "T2 lz-string URI decode: URI-safe LZ encoding is library-specific; manual rewrite required",
  brotliCompress: "T1 brotli compress: quality/window/mode options differ per library",
  brotliDecompress: "T1 brotli decompress: streaming and corrupt-input errors differ per library",
  createGzip: "T2 node createGzip: Node stream transform lifecycle has no sync equivalent; manual rewrite required",
  compressObj: "T2 zlib compressobj: incremental compression object/flush semantics are Python-specific; manual rewrite required",
  decompressObj: "T2 zlib decompressobj: incremental decompression/unused-data semantics are Python-specific; manual rewrite required",
  crc32: "T1 crc32: signedness of the returned checksum differs per library",
  adler32: "T1 adler32: signedness of the returned checksum differs per library",
  zlibEncoder: "T2 flate2 ZlibEncoder: writer-ownership/flush model is Rust-specific; manual rewrite required",
  deflateEncoder: "T2 flate2 DeflateEncoder: writer-ownership/flush model is Rust-specific; manual rewrite required",
  compression: "T1 flate2 Compression: level scale mapping differs per library",
});

// Decimal/money arithmetic. Precision/rounding modes, exponent
// handling and currency allocation are T1/T2; identity names
// (Decimal, plus, toFixed) are same spelling, not equivalence.
// dinero/currencyjs are money (minor units, currency), the rest
// are arbitrary-precision decimals: entry bridges as signpost.
defineGroup("decimal", [
  M("decimaljs", "typescript", ["decimal.js"], {
    entry: "Decimal", add: "d.plus", subtract: "d.minus",
    multiply: "d.times", divide: "d.dividedBy", toFixed: "d.toFixed",
    sqrt: "d.sqrt", setConfig: "Decimal.set",
  }),
  M("bignumberjs", "typescript", ["bignumber.js"], {
    entry: "BigNumber", add: "n.plus", subtract: "n.minus",
    multiply: "n.multipliedBy", divide: "n.dividedBy",
    toFixed: "n.toFixed", sqrt: "n.sqrt", config: "BigNumber.config",
  }),
  M("bigjs", "typescript", ["big.js"], {
    entry: "Big", add: "n.plus", subtract: "n.minus",
    multiply: "n.times", divide: "n.div", toFixed: "n.toFixed",
    sqrt: "n.sqrt",
  }),
  M("dinero", "typescript", ["dinero.js"], {
    entry: "dinero", add: "add", subtract: "subtract",
    multiply: "multiply", allocate: "allocate",
    toDecimal: "toDecimal", currency: "USD",
  }),
  M("currencyjs", "typescript", ["currency.js"], {
    entry: "currency", add: "c.add", subtract: "c.subtract",
    multiply: "c.multiply", divide: "c.divide", format: "c.format",
    distribute: "c.distribute",
  }),
  M("pydecimal", "python", ["decimal"], {
    entry: "Decimal", quantize: "d.quantize",
    getContext: "getcontext", localContext: "localcontext",
    sqrt: "d.sqrt",
  }),
], {
  entry: "T2 decimal entry: arbitrary-precision decimal vs money-in-minor-units models differ fundamentally; manual rewrite required",
  add: "T1 decimal add: precision, rounding and exponent handling differ per library",
  subtract: "T1 decimal subtract: precision, rounding and exponent handling differ per library",
  multiply: "T1 decimal multiply: precision/rounding of the product differs per library",
  divide: "T1 decimal divide: division precision and rounding mode differ per library; results can differ in last digits",
  toFixed: "T1 decimal toFixed: rounding mode and exponent notation thresholds differ per library",
  sqrt: "T1 decimal sqrt: precision and rounding of irrational results differ per library",
  setConfig: "T2 Decimal.set: global precision/rounding config is decimal.js-specific; manual rewrite required",
  config: "T2 BigNumber.config: global config (decimal places, rounding) is bignumber.js-specific; manual rewrite required",
  allocate: "T2 dinero allocate: remainder distribution across ratios is money-specific; manual rewrite required",
  toDecimal: "T1 dinero toDecimal: scale/formatting of the decimal string differs per library",
  currency: "T2 dinero currency: currency object (code, base, exponent) is dinero-specific; manual rewrite required",
  format: "T1 currency format: symbol placement, grouping and negative formatting differ per library",
  distribute: "T2 currency distribute: penny distribution remainder handling is money-specific; manual rewrite required",
  quantize: "T2 pydecimal quantize: exponent quantisation with context traps is Python-specific; manual rewrite required",
  getContext: "T2 pydecimal getcontext: thread context/precision/traps are Python-specific; manual rewrite required",
  localContext: "T2 pydecimal localcontext: context manager scoping is Python-specific; manual rewrite required",
});

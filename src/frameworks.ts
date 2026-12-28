// Framework/lib translation: declarative mapping presets applied on IR.
// A framework preset = import rewrite + alias rename map + call renames.
// Alias renames apply everywhere the name can appear: import specifiers,
// the default-import alias, bare references, member chains (called or
// not), and named types. `calls` renames apply in callee position only
// (e.g. res.json -> return is only valid as a call). Anything the map
// does not cover stays verbatim and is reported T1, never silently kept.
import type { Expr, Module } from "./ir";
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
      if (target === key) return null; // identity: declared same-name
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

  return {
    module: walk(module) as Module,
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
    losses.t1("fw/alias-collision", `renaming to ${name} collides with a local top-level binding of the same name`);
  const m = result.module;
  for (const d of m.decls) {
    if (d.kind === "import" && pair.imports[d.source]) {
      losses.t1(`fw/import`, `${d.source} -> ${pair.imports[d.source]}`);
      d.source = pair.imports[d.source]!;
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
) {
  const f = getFramework(from), t = getFramework(to);
  return defineFramework({
    id: `fw/${f.name.toLowerCase()}->${t.name.toLowerCase()}`,
    name: `${f.name}->${t.name}`, lang: t.lang, calls, imports, aliases,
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
definePair("express", "axum", { "app.get": "Router.route", "app.post": "Router.route" }, { express: "axum" });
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

function defineGroup(category: string, declared: Member[]): void {
  FRAMEWORK_GROUPS[category] = declared.map((m) => m.name);
  // A member in two categories (cypress/playwright: testing + e2e)
  // keeps its earlier concept table; later declarations extend it.
  const members = declared.map((m) => {
    const prior = memberDefs.get(m.name);
    const merged: Member = prior
      ? { ...prior, ...m, lang: m.lang || prior.lang,
          imports: m.imports.length ? m.imports : prior.imports,
          roots: m.roots ?? prior.roots,
          concepts: { ...prior.concepts, ...m.concepts } }
      : m;
    memberDefs.set(m.name, merged);
    return merged;
  });
  for (const m of members) {
    if (fw.has(`fw/${m.name}`)) continue;
    if (!m.lang) throw new Error(`framework member ${m.name}: new base preset needs a lang`);
    defineFramework({ id: `fw/${m.name}`, name: m.name, lang: m.lang, imports: {}, calls: {} });
  }
  const canon = (v: string | string[]) => (Array.isArray(v) ? v[0]! : v);
  const syns = (v: string | string[]) => (Array.isArray(v) ? v : [v]);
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
    const id = `fw/${a.name}->${b.name}`;
    const hand = fw.get(id);
    defineFramework({
      id, name: `${a.name}->${b.name}`, lang: getFramework(b.name).lang,
      calls: hand?.calls ?? {},
      imports: { ...imports, ...(hand?.imports ?? {}) },
      aliases: { ...aliases, ...(hand?.aliases ?? {}) },
    });
  }
}

// Frontend core. preact hooks live in preact/hooks, so preact has no
// state/effect concept: react useState -> preact stays unmapped T1.
defineGroup("frontend", [
  M("react", "", ["react"], {
    state: "useState", effect: "useEffect", memo: "useMemo", ref: "useRef",
    reducer: "useReducer", callback: "useCallback", transition: "useTransition",
    contextCreate: "createContext", contextUse: "useContext",
    element: "createElement", fragment: "Fragment", id: "useId",
    component: "Component",
  }, ["React"]),
  M("vue", "", ["vue"], {
    state: "ref", effect: ["watchEffect", "watch"], memo: "computed",
    reactive: "reactive", contextCreate: "provide", contextUse: "inject",
    element: "h", fragment: "Fragment", id: "useId",
    mount: "onMounted", unmount: "onUnmounted",
    props: "defineProps", emits: "defineEmits",
  }),
  M("svelte", "", ["svelte"], {
    state: "state", effect: "effect", memo: "derived",
    contextCreate: "setContext", contextUse: "getContext",
    mount: "onMount", unmount: "onDestroy", props: "props",
  }),
  M("angular", "", ["@angular/core"], {
    state: "signal", memo: "computed", effect: "effect",
    contextUse: "inject", props: "input", emits: "output",
    component: "Component",
  }),
  M("solid", "", ["solid-js"], {
    state: "createSignal", effect: "createEffect", memo: "createMemo",
    contextCreate: "createContext", contextUse: "useContext",
    mount: "onMount", resource: "createResource", show: "Show", each: "For",
  }),
  M("preact", "", ["preact"], {
    element: "h", fragment: "Fragment", contextCreate: "createContext",
    component: "Component", ref: "createRef", render: "render",
  }),
  M("qwik", "typescript", ["@builder.io/qwik"], {
    state: "useSignal", memo: "useComputed$", effect: ["useTask$", "useVisibleTask$"],
    contextCreate: "createContextId", contextUse: "useContext",
    component: "component$", store: "useStore", resource: "useResource$",
  }),
]);

// Meta-frameworks. Subpath imports (next/link, $app/navigation, ...)
// collapse to the primary import on rewrite; that loss is the fw/import
// T1 entry. Loader/data shapes differ per framework, names only.
defineGroup("meta", [
  M("next", "typescript", ["next/link", "next/navigation", "next/head", "next/image", "next"], {
    link: "Link", router: "useRouter", params: "useParams",
    pathname: "usePathname", searchParams: "useSearchParams",
    head: "Head", image: "Image", redirect: "redirect",
    notFound: "notFound", loader: "getServerSideProps",
  }),
  M("nuxt", "typescript", ["#app", "#components", "vue-router"], {
    link: "NuxtLink", router: "useRouter", route: "useRoute",
    head: "useHead", data: ["useFetch", "useAsyncData"],
    navigate: "navigateTo", image: "NuxtImg", props: "defineProps",
    state: "useState",
  }),
  M("sveltekit", "typescript", ["@sveltejs/kit", "$app/navigation", "$app/state"], {
    navigate: "goto", loader: "load", redirect: "redirect",
    error: "error", props: "props", route: "page",
  }),
  M("remix", "typescript", ["@remix-run/react", "@remix-run/node"], {
    link: "Link", navigate: "useNavigate", params: "useParams",
    loader: "loader", action: "action", redirect: "redirect",
    head: "Meta", form: "Form", data: "useLoaderData",
  }),
  M("astro", "typescript", ["astro:content", "astro:transitions"], {
    props: "Astro.props", data: "getCollection", redirect: "Astro.redirect",
    params: "Astro.params", url: "Astro.url", glob: "Astro.glob",
    navigate: "navigate", loader: "getStaticPaths",
  }),
]);

// Backend, any host language to any other. Receiver names are the
// conventional ones (app/r/e/c/ctx/res/reply); nest/spring route
// decorators are their own concept, so Get/GetMapping stay unmapped
// against express-style routers instead of faking a route call.
defineGroup("backend", [
  M("express", "", ["express"], {
    factory: "express", get: "app.get", post: "app.post", put: "app.put",
    delete: "app.delete", patch: "app.patch", listen: "app.listen",
    use: "app.use", json: "res.json", redirect: "res.redirect",
    router: "express.Router",
  }),
  M("fastify", "", ["fastify"], {
    factory: "fastify", get: "app.get", post: "app.post", put: "app.put",
    delete: "app.delete", patch: "app.patch", listen: "app.listen",
    use: "app.use", json: "reply.send", redirect: "reply.redirect",
  }),
  M("koa", "", ["koa"], {
    factory: "Koa", listen: "app.listen", use: "app.use",
    json: "ctx.body", redirect: "ctx.redirect",
  }),
  M("hono", "", ["hono"], {
    factory: "Hono", get: "app.get", post: "app.post", put: "app.put",
    delete: "app.delete", patch: "app.patch", listen: "serve",
    use: "app.use", json: "c.json", redirect: "c.redirect",
  }),
  M("nestjs", "", ["@nestjs/common", "@nestjs/core"], {
    factory: "NestFactory", listen: "app.listen", use: "app.use",
    routeGet: "Get", routePost: "Post", routePut: "Put",
    routeDelete: "Delete", routePatch: "Patch",
    json: "res.json", redirect: "res.redirect",
  }),
  M("fastapi", "", ["fastapi"], {
    factory: "FastAPI", get: "app.get", post: "app.post", put: "app.put",
    delete: "app.delete", patch: "app.patch", listen: "uvicorn.run",
    use: "app.add_middleware", redirect: "RedirectResponse",
  }),
  M("flask", "", ["flask"], {
    factory: "Flask", get: ["app.get", "app.route"], post: "app.post",
    put: "app.put", delete: "app.delete", patch: "app.patch",
    listen: "app.run", use: "app.before_request", json: "jsonify",
    redirect: "redirect",
  }),
  M("django", "", ["django.http", "django.shortcuts", "django.urls"], {
    json: "JsonResponse", response: "HttpResponse", route: "path",
    redirect: "redirect",
  }),
  M("gin", "", ["github.com/gin-gonic/gin"], {
    factory: ["gin.Default", "gin.New"], get: "r.GET", post: "r.POST",
    put: "r.PUT", delete: "r.DELETE", patch: "r.PATCH", listen: "r.Run",
    use: "r.Use", json: "c.JSON", redirect: "c.Redirect",
  }),
  M("echo", "", ["github.com/labstack/echo/v4"], {
    factory: "echo.New", get: "e.GET", post: "e.POST", put: "e.PUT",
    delete: "e.DELETE", patch: "e.PATCH", listen: "e.Start",
    use: "e.Use", json: "c.JSON", redirect: "c.Redirect",
  }),
  M("fiber", "", ["github.com/gofiber/fiber/v2"], {
    factory: "fiber.New", get: "app.Get", post: "app.Post", put: "app.Put",
    delete: "app.Delete", patch: "app.Patch", listen: "app.Listen",
    use: "app.Use", json: "c.JSON", redirect: "c.Redirect",
  }),
  M("chi", "", ["github.com/go-chi/chi/v5"], {
    factory: "chi.NewRouter", get: "r.Get", post: "r.Post", put: "r.Put",
    delete: "r.Delete", patch: "r.Patch", listen: "http.ListenAndServe",
    use: "r.Use", redirect: "http.Redirect",
  }),
  M("axum", "", ["axum"], {
    factory: "Router", json: "Json", listen: "axum.serve",
    redirect: "Redirect",
  }),
  M("actix", "", ["actix_web"], {
    factory: "App", get: "web.get", post: "web.post", put: "web.put",
    delete: "web.delete", patch: "web.patch", json: "web.Json",
    listen: "HttpServer.new",
  }),
  M("rocket", "", ["rocket"], {
    factory: "rocket.build", route: "routes", json: "Json",
    listen: "rocket.launch", redirect: "Redirect",
  }),
  M("warp", "", ["warp"], {
    listen: "warp.serve", route: "warp.path", redirect: "warp.redirect",
  }),
  M("rails", "", ["action_controller", "active_record"], {
    json: "render", redirect: "redirect_to", get: "get", post: "post",
    put: "put", delete: "delete", patch: "patch",
  }),
  M("laravel", "", ["Illuminate\\Support\\Facades\\Route", "Illuminate\\Http\\Request", "Facades_Route", "Request"], {
    get: "Route.get", post: "Route.post", put: "Route.put",
    delete: "Route.delete", patch: "Route.patch", json: "JsonResponse",
    redirect: "redirect", use: "Route.middleware",
  }),
  M("spring", "", ["org.springframework.boot.SpringApplication",
    "org.springframework.web.bind.annotation.GetMapping",
    "org.springframework.web.bind.annotation.PostMapping",
    "org.springframework.web.bind.annotation.PutMapping",
    "org.springframework.web.bind.annotation.DeleteMapping",
    "org.springframework.web.bind.annotation.PatchMapping"], {
    factory: "SpringApplication", routeGet: "GetMapping",
    routePost: "PostMapping", routePut: "PutMapping",
    routeDelete: "DeleteMapping", routePatch: "PatchMapping",
    json: "ResponseEntity", redirect: "RedirectView",
  }),
  M("aspnet", "csharp", ["Microsoft.AspNetCore.Builder", "Microsoft.AspNetCore.Http"], {
    factory: "WebApplication", get: "app.MapGet", post: "app.MapPost",
    put: "app.MapPut", delete: "app.MapDelete", patch: "app.MapPatch",
    listen: "app.Run", use: "app.Use", json: "Results.Json",
    redirect: "Results.Redirect", router: "app.MapGroup",
  }),
  M("phoenix", "", ["Phoenix.Controller", "Phoenix.Router"], {
    json: "json", redirect: "redirect", get: "get", post: "post",
    put: "put", delete: "delete", patch: "patch", use: "plug",
  }),
]);

// ORM/DB. Schema/query models differ fundamentally (generated client,
// active record, unit of work, query builder); only entrypoint, base
// class, column-type and relation names map, the rest is unmapped T1.
defineGroup("orm", [
  M("prisma", "", ["@prisma/client"], {
    client: "PrismaClient", transaction: "prisma.$transaction",
    raw: "prisma.$queryRaw",
  }),
  M("drizzle", "", ["drizzle-orm"], {
    client: "drizzle", table: ["pgTable", "mysqlTable", "sqliteTable"],
    string: "varchar", text: "text", int: "integer", float: "real",
    bool: "boolean", datetime: "timestamp", date: "date", json: "jsonb",
    pk: "serial", transaction: "db.transaction", raw: "sql",
  }),
  M("typeorm", "typescript", ["typeorm"], {
    client: "DataSource", base: "BaseEntity", entity: "Entity",
    column: "Column", pk: "PrimaryGeneratedColumn", fk: "JoinColumn",
    repository: "getRepository", transaction: "dataSource.transaction",
    raw: "dataSource.query", hasMany: "OneToMany",
    belongsTo: "ManyToOne", hasOne: "OneToOne", manyToMany: "ManyToMany",
  }),
  M("sequelize", "typescript", ["sequelize"], {
    client: "Sequelize", base: "Model", model: "sequelize.define",
    string: "DataTypes.STRING", text: "DataTypes.TEXT",
    int: "DataTypes.INTEGER", float: "DataTypes.FLOAT",
    bool: "DataTypes.BOOLEAN", datetime: "DataTypes.DATE",
    json: "DataTypes.JSON", transaction: "sequelize.transaction",
    raw: "sequelize.query", hasMany: "hasMany", belongsTo: "belongsTo",
    hasOne: "hasOne", manyToMany: "belongsToMany",
  }),
  M("mongoose", "typescript", ["mongoose"], {
    client: "mongoose", schema: "Schema", model: "mongoose.model",
    connect: "mongoose.connect", pk: "ObjectId",
    transaction: "mongoose.startSession",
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
    transaction: "session.begin", raw: "text",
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
    raw: "DB.raw",
  }),
]);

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
    describe: "describe", test: ["it", "specify"],
    beforeEach: "beforeEach", afterEach: "afterEach",
    beforeAll: "before", afterAll: "after",
    skip: ["it.skip", "describe.skip"], only: ["it.only", "describe.only"],
  }),
  M("pytest", "python", ["pytest"], {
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
]);
defineGroup("e2e", [
  M("cypress", "", ["cypress"], {}),
  M("playwright", "", ["@playwright/test", "playwright"], {}),
  M("puppeteer", "", ["puppeteer"], {
    browser: "puppeteer", devices: "KnownDevices",
    launch: "puppeteer.launch", visit: "page.goto", get: "page.$",
    screenshot: "page.screenshot", evaluate: "page.evaluate",
  }),
]);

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
]);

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
]);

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
]);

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
]);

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
]);

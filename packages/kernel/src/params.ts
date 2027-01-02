// Parameter manifest + dead-parameter detector — INV dead surface: a
// declared parameter nobody consumes (or that is observable only on surfaces
// that are not exposed) is a load-time error, never a silent no-op knob
// (.agents/PRD.md §6). The mirror image is also
// drift: consumption of a name the manifest never declared.
//
// Three consumption sources, same detector:
//   1. explicit ParamUse records (registry / codegen knows what it read)
//   2. extractConsumedParams() — heuristic scan of source text
//   3. IR function parameters vs. name references in the body
//      (collectIrParamUses, scope-aware for shadowing)
import type {ViewExpr as Expr, ViewModule as Module, ViewStmt as Stmt} from "./ir";
import { semanticHash } from "./schema-hash";

export type ParamType =
  | "string" | "number" | "boolean" | "enum" | "string[]" | "number[]" | "any";

export type ParamDecl = {
  name: string;
  type?: ParamType;
  /** allowed values when type === "enum" */
  values?: string[];
  default?: unknown;
  required?: boolean;
  description?: string;
  /** surfaces this parameter is observable on; empty/omitted = all surfaces */
  surfaces?: string[];
  /** environment variable that may supply it, e.g. "APP_PORT" */
  env?: string;
  /** old names that still resolve to this parameter (counted as consumed) */
  aliases?: string[];
};

export type ParamManifest = {
  schema: "slop.params/1";
  name?: string;
  /** surfaces actually shipped/exposed; params observable only elsewhere are dead */
  exposedSurfaces?: string[];
  params: ParamDecl[];
};

export type ParamUse = {
  name: string;
  /** surface the consumption happened on, when known */
  surface?: string;
  /** who consumed it: file path, registry fn, preset id, … */
  by?: string;
};

export type ParamIssue = {
  code: string;
  param?: string;
  message: string;
};

export class ParamManifestError extends Error {
  code = "SLOP-PARAM-002";
  constructor(public issues: ParamIssue[]) {
    super(`invalid parameter manifest: ${issues.map((i) => i.message).join("; ")}`);
    this.name = "ParamManifestError";
  }
}

export class DeadParameterError extends Error {
  code = "SLOP-PARAM-001";
  constructor(public report: DeadParamReport) {
    const dead = report.dead.map((d) => `${d.name} (${d.reason})`).join(", ");
    const unknown = report.unknownConsumed.map((u) => u.name).join(", ");
    super(
      `dead parameter(s): ${dead || "none"}` +
      (unknown ? `; consumed but undeclared: ${unknown}` : ""));
    this.name = "DeadParameterError";
  }
}

const NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const ENV_RE = /^[A-Z][A-Z0-9_]*$/;

/** Structural validation. Returns every issue found; [] means valid. */
export function validateParamManifest(m: ParamManifest): ParamIssue[] {
  const issues: ParamIssue[] = [];
  const bad = (param: string | undefined, message: string) =>
    issues.push({ code: "SLOP-PARAM-002", param, message });
  if (m.schema !== "slop.params/1")
    bad(undefined, `schema must be "slop.params/1", got ${JSON.stringify(m.schema)}`);
  if (!Array.isArray(m.params)) { bad(undefined, "params must be an array"); return issues; }

  const seen = new Map<string, string>(); // name/alias -> owning param
  for (const p of m.params) {
    if (!p.name || !NAME_RE.test(p.name)) {
      bad(p.name, `bad parameter name ${JSON.stringify(p.name)}`);
      continue;
    }
    for (const key of [p.name, ...(p.aliases ?? [])]) {
      const owner = seen.get(key);
      if (owner) bad(p.name, `"${key}" already declared by parameter "${owner}"`);
      else seen.set(key, p.name);
    }
    if (p.env !== undefined && !ENV_RE.test(p.env))
      bad(p.name, `env ${JSON.stringify(p.env)} is not a SCREAMING_SNAKE name`);
    if (p.type === "enum") {
      if (!p.values?.length) bad(p.name, `type "enum" requires non-empty values`);
      else if (p.default !== undefined && !p.values.includes(p.default as string))
        bad(p.name, `default ${JSON.stringify(p.default)} is not one of values [${p.values.join(", ")}]`);
    } else if (p.values?.length) {
      bad(p.name, `values given but type is ${JSON.stringify(p.type ?? "any")}, not "enum"`);
    }
    if (p.required && p.default !== undefined)
      bad(p.name, `required parameter must not also declare a default (one of them is dead)`);
    if (p.default !== undefined && p.type && p.type !== "enum") {
      const err = typeError(p, p.default);
      if (err) bad(p.name, `default ${err}`);
    }
    if (p.surfaces !== undefined && p.surfaces.length === 0)
      bad(p.name, `surfaces: [] means observable nowhere — declare surfaces or omit the field`);
  }
  return issues;
}

/** Validate and return the manifest, or throw ParamManifestError. */
export function defineParamManifest(m: ParamManifest): ParamManifest {
  const issues = validateParamManifest(m);
  if (issues.length) throw new ParamManifestError(issues);
  return m;
}

/** Semantic hash of the manifest (descriptions don't break peers). */
export const paramManifestHash = (m: ParamManifest): string => semanticHash(m);

function typeError(p: ParamDecl, value: unknown): string | undefined {
  switch (p.type ?? "any") {
    case "any": return undefined;
    case "string": return typeof value === "string" ? undefined : `must be a string, got ${typeof value}`;
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? undefined : `must be a finite number, got ${JSON.stringify(value)}`;
    case "boolean": return typeof value === "boolean" ? undefined : `must be a boolean, got ${typeof value}`;
    case "enum":
      return typeof value === "string" && (p.values ?? []).includes(value)
        ? undefined : `must be one of [${(p.values ?? []).join(", ")}], got ${JSON.stringify(value)}`;
    case "string[]":
      return Array.isArray(value) && value.every((v) => typeof v === "string")
        ? undefined : "must be an array of strings";
    case "number[]":
      return Array.isArray(value) && value.every((v) => typeof v === "number" && Number.isFinite(v))
        ? undefined : "must be an array of finite numbers";
  }
}

// ------------------------------------------------------------ dead detector

export type DeadParam = {
  name: string;
  reason: "never-consumed" | "unexposed-surface-only";
  detail: string;
};

export type DeadParamReport = {
  schema: "slop.params-report/1";
  ok: boolean;
  alive: string[];
  dead: DeadParam[];
  /** consumed names (aliases resolved away) the manifest never declared */
  unknownConsumed: { name: string; by?: string }[];
  /** consumption that arrived via an alias, canonical name -> aliases used */
  aliasUses: Record<string, string[]>;
  counts: { declared: number; alive: number; dead: number; unknownConsumed: number };
};

/**
 * Declared vs. consumed. A parameter is dead when nothing consumes it, or
 * when every surface it is observable on is outside the exposed set
 * (manifest.exposedSurfaces, overridable per call) — even if some
 * unexposed surface consumes it. Consumption on an unexposed surface does
 * not resurrect a parameter whose declared surfaces are all unexposed.
 */
export function detectDeadParams(
  manifest: ParamManifest,
  consumed: (string | ParamUse)[],
  opts: { exposedSurfaces?: string[] } = {},
): DeadParamReport {
  defineParamManifest(manifest);
  const exposed = opts.exposedSurfaces ?? manifest.exposedSurfaces;
  const byName = new Map<string, ParamDecl>();
  const aliasOf = new Map<string, string>();
  for (const p of manifest.params) {
    byName.set(p.name, p);
    for (const a of p.aliases ?? []) aliasOf.set(a, p.name);
  }

  const uses = new Map<string, ParamUse[]>();
  const unknownConsumed: { name: string; by?: string }[] = [];
  const aliasUses: Record<string, string[]> = {};
  for (const raw of consumed) {
    const use: ParamUse = typeof raw === "string" ? { name: raw } : raw;
    const canonical = byName.has(use.name) ? use.name : aliasOf.get(use.name);
    if (!canonical) { unknownConsumed.push({ name: use.name, by: use.by }); continue; }
    if (canonical !== use.name)
      (aliasUses[canonical] ??= []).push(use.name);
    (uses.get(canonical) ?? uses.set(canonical, []).get(canonical)!).push(use);
  }

  const alive: string[] = [];
  const dead: DeadParam[] = [];
  for (const p of manifest.params) {
    const observable = p.surfaces?.length ? p.surfaces : undefined;
    if (exposed && observable && !observable.some((s) => exposed.includes(s))) {
      dead.push({
        name: p.name, reason: "unexposed-surface-only",
        detail: `observable only on [${observable.join(", ")}], exposed surfaces are [${exposed.join(", ")}]`,
      });
      continue;
    }
    if (!uses.has(p.name)) {
      dead.push({
        name: p.name, reason: "never-consumed",
        detail: "declared in the manifest but no consumer reads it",
      });
      continue;
    }
    alive.push(p.name);
  }

  return {
    schema: "slop.params-report/1",
    ok: dead.length === 0 && unknownConsumed.length === 0,
    alive, dead, unknownConsumed, aliasUses,
    counts: {
      declared: manifest.params.length, alive: alive.length,
      dead: dead.length, unknownConsumed: unknownConsumed.length,
    },
  };
}

/** detectDeadParams, but a non-ok report throws DeadParameterError. */
export function assertNoDeadParams(
  manifest: ParamManifest,
  consumed: (string | ParamUse)[],
  opts: { exposedSurfaces?: string[] } = {},
): DeadParamReport {
  const report = detectDeadParams(manifest, consumed, opts);
  if (!report.ok) throw new DeadParameterError(report);
  return report;
}

// ------------------------------------------------------- source-text scan

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Heuristic consumption scan over source text. A parameter counts as
 * consumed when a file mentions it as a whole word, as `params.<name>` /
 * `config.<name>` / `options.<name>`, in a `{{name}}` template slot, or via
 * its declared env var. This is evidence, not proof: dynamic access
 * (`params[key]`) is invisible to it — pass explicit ParamUse records for
 * those. Comments/strings are NOT stripped, so a mention in a comment
 * counts; treat a clean scan as "probably alive", a dead hit as "check".
 */
export function extractConsumedParams(
  files: { path: string; content: string }[],
  manifest: ParamManifest,
): ParamUse[] {
  defineParamManifest(manifest);
  const uses: ParamUse[] = [];
  for (const p of manifest.params) {
    const names = [p.name, ...(p.aliases ?? [])];
    const patterns = names.map((n) => new RegExp(
      `(?:\\b(?:params|config|options|settings)\\.${escapeRe(n)}\\b` +
      `|\\{\\{\\s*${escapeRe(n)}\\s*\\}\\}` +
      `|["']${escapeRe(n)}["']` +
      `|\\b${escapeRe(n)}\\b)`));
    if (p.env) patterns.push(new RegExp(`\\b${escapeRe(p.env)}\\b`));
    for (const f of files)
      if (patterns.some((re) => re.test(f.content)))
        uses.push({ name: p.name, by: f.path });
  }
  return uses;
}

// ---------------------------------------------------------------- resolving

/**
 * Resolve values against the manifest: defaults applied, required enforced,
 * types checked, unknown keys refused (a typo'd key is a dead parameter in
 * reverse). No silent coercion — pass env strings through parseEnvValue.
 */
export function resolveParams(
  manifest: ParamManifest,
  values: Record<string, unknown> = {},
): Record<string, unknown> {
  defineParamManifest(manifest);
  const issues: ParamIssue[] = [];
  const known = new Map<string, ParamDecl>();
  for (const p of manifest.params) {
    known.set(p.name, p);
    for (const a of p.aliases ?? []) known.set(a, p);
  }
  const supplied = new Map<string, unknown>();
  for (const [key, value] of Object.entries(values)) {
    const decl = known.get(key);
    if (!decl) {
      issues.push({ code: "SLOP-PARAM-003", param: key,
        message: `unknown parameter "${key}" — not declared in the manifest` });
      continue;
    }
    if (supplied.has(decl.name))
      issues.push({ code: "SLOP-PARAM-003", param: decl.name,
        message: `parameter "${decl.name}" supplied twice (directly and/or via alias "${key}")` });
    supplied.set(decl.name, value);
  }
  const out: Record<string, unknown> = {};
  for (const p of manifest.params) {
    if (supplied.has(p.name)) {
      const err = typeError(p, supplied.get(p.name));
      if (err) issues.push({ code: "SLOP-PARAM-003", param: p.name, message: `"${p.name}" ${err}` });
      else out[p.name] = supplied.get(p.name);
    } else if (p.default !== undefined) out[p.name] = p.default;
    else if (p.required)
      issues.push({ code: "SLOP-PARAM-003", param: p.name,
        message: `required parameter "${p.name}" was not supplied` });
  }
  if (issues.length) throw new ParamManifestError(issues);
  return out;
}

/** Parse an env-var string for a declared parameter; refuses bad values. */
export function parseEnvValue(p: ParamDecl, raw: string): unknown {
  switch (p.type ?? "any") {
    case "number": {
      const n = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(n))
        throw new ParamManifestError([{ code: "SLOP-PARAM-003", param: p.name,
          message: `env ${p.env ?? p.name}=${JSON.stringify(raw)} is not a finite number` }]);
      return n;
    }
    case "boolean":
      if (["true", "1", "yes"].includes(raw.toLowerCase())) return true;
      if (["false", "0", "no"].includes(raw.toLowerCase())) return false;
      throw new ParamManifestError([{ code: "SLOP-PARAM-003", param: p.name,
        message: `env ${p.env ?? p.name}=${JSON.stringify(raw)} is not a boolean (true/false/1/0/yes/no)` }]);
    case "string[]": return raw === "" ? [] : raw.split(",").map((s) => s.trim());
    case "number[]": return raw === "" ? [] : raw.split(",").map((s) => parseEnvValue({ ...p, type: "number" }, s.trim()));
    default: {
      const err = typeError(p, raw);
      if (err) throw new ParamManifestError([{ code: "SLOP-PARAM-003", param: p.name, message: `"${p.name}" ${err}` }]);
      return raw;
    }
  }
}

// ------------------------------------------------------------- IR functions

export type IrFnParamReport = {
  fn: string;
  declared: string[];
  used: string[];
  /** declared but never referenced before being shadowed — dead parameters */
  dead: string[];
};

/**
 * Per-function declared-vs-used parameters over IR. Scope-aware: a `let`,
 * loop variable or lambda parameter with the same name shadows the outer
 * parameter, so references after the shadowing declaration do not count
 * as uses of it. Nested lambdas DO count (closure capture is a real use)
 * unless they shadow the name themselves.
 */
export function collectIrParamUses(module: Module): IrFnParamReport[] {
  const reports: IrFnParamReport[] = [];
  for (const decl of module.decls) {
    if (decl.kind !== "fn") continue;
    const declared = decl.params.map((p) => p.name);
    const used = new Set<string>();
    // defaults may reference earlier parameters
    const scope = new Set<string>();
    for (const p of decl.params) {
      if (p.default) exprUses(p.default, scope, used);
      scope.add(p.name);
    }
    stmtsUses(decl.body, new Set(scope), used);
    reports.push({
      fn: decl.name, declared,
      used: declared.filter((n) => used.has(n)),
      dead: declared.filter((n) => !used.has(n)),
    });
  }
  return reports;
}

function exprUses(e: Expr, scope: Set<string>, used: Set<string>): void {
  switch (e.kind) {
    case "name": if (scope.has(e.name)) used.add(e.name); return;
    case "interp": for (const p of e.parts) if (typeof p !== "string") exprUses(p, scope, used); return;
    case "array": for (const i of e.items) exprUses(i, scope, used); return;
    case "map": for (const en of e.entries) { exprUses(en.key, scope, used); exprUses(en.value, scope, used); } return;
    case "binary": exprUses(e.left, scope, used); exprUses(e.right, scope, used); return;
    case "unary": case "await": exprUses(e.expr, scope, used); return;
    case "call":
      exprUses(e.callee, scope, used);
      for (const a of e.args) exprUses(a, scope, used);
      return;
    case "member": exprUses(e.object, scope, used); return;
    case "index": exprUses(e.object, scope, used); exprUses(e.index, scope, used); return;
    case "lambda": {
      const inner = new Set(scope);
      for (const p of e.params) {
        if (p.default) exprUses(p.default, inner, used);
        inner.delete(p.name); // lambda param shadows outer name from here on
      }
      if (Array.isArray(e.body)) stmtsUses(e.body, inner, used);
      else exprUses(e.body, inner, used);
      return;
    }
    default: return; // literals, null, native
  }
}

function stmtsUses(stmts: Stmt[], scope: Set<string>, used: Set<string>): void {
  for (const s of stmts) {
    switch (s.kind) {
      case "let":
        if (s.init) exprUses(s.init, scope, used);
        scope.delete(s.name); // shadows any parameter of the same name
        break;
      case "assign":
        exprUses(s.target, scope, used); exprUses(s.value, scope, used); break;
      case "return": if (s.value) exprUses(s.value, scope, used); break;
      case "expr": exprUses(s.expr, scope, used); break;
      case "if":
        exprUses(s.cond, scope, used);
        stmtsUses(s.then, new Set(scope), used);
        if (s.else) stmtsUses(s.else, new Set(scope), used);
        break;
      case "while":
        exprUses(s.cond, scope, used);
        stmtsUses(s.body, new Set(scope), used);
        break;
      case "forRange": {
        exprUses(s.from, scope, used); exprUses(s.to, scope, used);
        const inner = new Set(scope); inner.delete(s.name);
        stmtsUses(s.body, inner, used);
        break;
      }
      case "forEach": {
        exprUses(s.iter, scope, used);
        const inner = new Set(scope); inner.delete(s.name);
        stmtsUses(s.body, inner, used);
        break;
      }
      case "forC": {
        const inner = new Set(scope);
        if (s.init) stmtsUses([s.init], inner, used);
        if (s.cond) exprUses(s.cond, inner, used);
        stmtsUses(s.body, new Set(inner), used);
        if (s.step) stmtsUses([s.step], inner, used);
        break;
      }
      default: break; // break/continue/comment/native
    }
  }
}

/** Convenience: every dead IR function parameter in a module, flattened. */
export function deadIrParams(module: Module): { fn: string; param: string }[] {
  return collectIrParamUses(module)
    .flatMap((r) => r.dead.map((param) => ({ fn: r.fn, param })));
}

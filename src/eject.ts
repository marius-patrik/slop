// Eject — INV-10: eject always possible, and the ejected project stands
// alone. Given translated files (+ the project manifest that produced them),
// emit a standalone project: package.json, README.md, run.sh and an
// eject-manifest.json with per-file hashes. No slop runtime dependency:
// ejectProject refuses to emit one, checkEject (the eject test) scans every
// import/require/dynamic-import and package.json entry to prove none snuck
// back in, and relative imports must resolve inside the ejected tree.
//
// Pure core (ejectProject / checkEject) + filesystem edge (ejectToDirectory,
// via project.ts writeTree so path/symlink safety is shared, not re-rolled).
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { writeTree, type ProjectReport, type TreeFile } from "./project";
import {
  assertNoDeadParams, detectDeadParams, extractConsumedParams,
  type DeadParamReport, type ParamManifest, type ParamUse,
} from "./params";
import { schemaFingerprint, type SchemaFingerprint } from "./schema-hash";

export type EjectManifestInput = {
  name?: string;
  version?: string;
  description?: string;
  /** source language/preset id the files were translated from */
  from?: string;
  /** target language/preset id, e.g. "lang/typescript" */
  to?: string;
  /** per-file provenance, e.g. ProjectReport.files */
  files?: { path: string; outPath?: string; status?: string; tier?: string; reason?: string }[];
};

export type EjectInput = {
  /** translated files (e.g. translateTree(...).files) */
  files: TreeFile[];
  /** project report or loose manifest describing how files were produced */
  manifest?: ProjectReport | EjectManifestInput;
  name?: string;
  version?: string;
  description?: string;
  /** entry file inside the tree; inferred when omitted (app kind) */
  entry?: string;
  kind?: "app" | "library";
  runtime?: "bun" | "node";
  /** declared dependencies — versions are never invented by eject */
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  license?: string;
  /** parameter manifest: dead parameters refuse the eject unless allowed */
  params?: ParamManifest;
  /** explicit consumption records, merged with the source-text scan */
  consumedParams?: (string | ParamUse)[];
  allowDeadParams?: boolean;
  /** schema/IR value whose semantic+artifact hash is pinned in the manifest */
  schema?: unknown;
  schemaVersion?: string;
  /** what to do when translated files already contain a generated path */
  onCollision?: "refuse" | "replace";
};

export type EjectReport = {
  schema: "slop.eject/1";
  name: string;
  version: string;
  kind: "app" | "library";
  runtime: "bun" | "node";
  entry?: string;
  from?: string;
  to?: string;
  /** every emitted path, sorted */
  files: string[];
  generated: string[];
  replaced: string[];
  /** bare imports with no declared dependency (never version-guessed) */
  undeclaredImports: { path: string; specifier: string }[];
  paramReport?: DeadParamReport;
  schemaFingerprint?: SchemaFingerprint;
  check: EjectCheck;
};

export class EjectError extends Error {
  code = "SLOP-EJECT-001";
  constructor(message: string) { super(message); this.name = "EjectError"; }
}

export const GENERATED_PATHS = ["package.json", "README.md", "run.sh", "eject-manifest.json"] as const;

/** Package names that would make the ejected project depend on slop. */
const SLOP_PACKAGES = new Set(["slop", "@marius-patrik/slop", "slop-runtime"]);

const isSlopSpecifier = (spec: string) =>
  SLOP_PACKAGES.has(spec) || spec.startsWith("slop/") ||
  spec.startsWith("@marius-patrik/slop/");

const normPath = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
const sha256Bytes = (content: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(content).digest("hex")}`;

function validateTreePaths(files: TreeFile[]): void {
  const seen = new Set<string>();
  for (const f of files) {
    const raw = f.path;
    if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.startsWith("\\") ||
        /^[a-zA-Z]:[\\/]/.test(raw))
      throw new EjectError(`eject: refusing absolute or empty path ${JSON.stringify(raw)}`);
    const path = normPath(raw);
    if (!path || path.split("/").some((s) => s === ".." || s === "" || s === "."))
      throw new EjectError(`eject: refusing path traversal ${JSON.stringify(raw)}`);
    if (seen.has(path)) throw new EjectError(`eject: duplicate file path ${path}`);
    seen.add(path);
  }
}

function sanitiseName(raw: string): string {
  const name = raw.toLowerCase().replace(/^@/, "").replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  if (!name || name.length > 214)
    throw new EjectError(`eject: cannot derive a valid package name from ${JSON.stringify(raw)}`);
  if (SLOP_PACKAGES.has(name))
    throw new EjectError(`eject: package name "${name}" would shadow the slop runtime`);
  return name;
}

const ENTRY_CANDIDATES = [
  "src/main.ts", "src/main.js", "src/index.ts", "src/index.js",
  "main.ts", "main.js", "index.ts", "index.js",
  "src/main.mjs", "main.mjs", "src/index.mjs", "index.mjs",
];

function inferEntry(paths: Set<string>): string | undefined {
  for (const c of ENTRY_CANDIDATES) if (paths.has(c)) return c;
  const code = [...paths].filter((p) => /\.(ts|js|mjs|cjs)$/.test(p));
  return code.length === 1 ? code[0] : undefined;
}

// ------------------------------------------------------------ import scan

export type ImportRef = {
  path: string;
  specifier: string;
  kind: "import" | "export" | "require" | "dynamic-import" | "python" | "rust" | "go";
  /** resolved in-tree path for relative specifiers, when found */
  resolved?: string;
};

const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

/** Strip // and block comments, respecting strings/template literals, so a
 *  commented-out `import "slop"` does not fail the eject test. */
function stripComments(src: string): string {
  let out = "", i = 0, state: "code" | "line" | "block" | "str" = "code", quote = "";
  while (i < src.length) {
    const c = src[i], next = src[i + 1] ?? "";
    if (state === "code") {
      if (c === "/" && next === "/") { state = "line"; i += 2; continue; }
      if (c === "/" && next === "*") { state = "block"; i += 2; continue; }
      if (c === '"' || c === "'" || c === "`") { state = "str"; quote = c; }
      out += c; i++;
    } else if (state === "line") {
      if (c === "\n") { state = "code"; out += c; }
      i++;
    } else if (state === "block") {
      if (c === "*" && next === "/") { state = "code"; i += 2; continue; }
      if (c === "\n") out += c;
      i++;
    } else { // string
      out += c;
      if (c === "\\") { out += next; i += 2; continue; }
      if (c === quote) state = "code";
      i++;
    }
  }
  return out;
}

const JS_IMPORT_RES: { kind: ImportRef["kind"]; re: RegExp }[] = [
  { kind: "import", re: /\bimport\s+(?:[^'";]*?\sfrom\s+)?["']([^"']+)["']/g },
  { kind: "export", re: /\bexport\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/g },
  { kind: "require", re: /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g },
  { kind: "dynamic-import", re: /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g },
];

/** Every import-like reference in the tree (JS/TS, Python, Rust, Go). */
export function scanImports(files: TreeFile[]): ImportRef[] {
  const paths = new Set(files.map((f) => normPath(f.path)));
  const refs: ImportRef[] = [];
  for (const f of files) {
    const path = normPath(f.path);
    if (typeof f.content !== "string") continue;
    if (CODE_EXT.test(path)) {
      const src = stripComments(f.content);
      for (const { kind, re } of JS_IMPORT_RES)
        for (const m of src.matchAll(re))
          refs.push({ path, specifier: m[1], kind, resolved: resolveRelative(path, m[1], paths) });
    } else if (path.endsWith(".py")) {
      for (const m of f.content.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm))
        refs.push({ path, specifier: m[1] ?? m[2], kind: "python" });
    } else if (path.endsWith(".rs")) {
      for (const m of f.content.matchAll(/^\s*(?:pub\s+)?use\s+([A-Za-z_][\w:]*)/gm))
        refs.push({ path, specifier: m[1].split("::")[0], kind: "rust" });
    } else if (path.endsWith(".go")) {
      for (const m of f.content.matchAll(/\bimport\s+(?:\(\s*)?(?:[\w.]+\s+)?"([^"]+)"/g))
        refs.push({ path, specifier: m[1], kind: "go" });
    }
  }
  return refs;
}

function resolveRelative(fromPath: string, spec: string, paths: Set<string>): string | undefined {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined;
  const segs = fromPath.split("/").slice(0, -1);
  for (const part of spec.split("/")) {
    if (part === "." || part === "") continue;
    else if (part === "..") { if (!segs.length) return undefined; segs.pop(); }
    else segs.push(part);
  }
  const base = segs.join("/");
  const candidates = [base, `${base}.ts`, `${base}.js`, `${base}.tsx`, `${base}.jsx`,
    `${base}.mjs`, `${base}.json`,
    base.replace(/\.js$/, ".ts"), base.replace(/\.mjs$/, ".mts"),
    `${base}/index.ts`, `${base}/index.js`];
  return candidates.find((c) => paths.has(c));
}

const NODE_BUILTINS = new Set([
  "assert", "buffer", "child_process", "crypto", "events", "fs", "http",
  "https", "net", "os", "path", "process", "stream", "url", "util", "zlib",
]);

const barePackage = (spec: string) =>
  spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];

// -------------------------------------------------------------- eject test

export type EjectIssue = {
  code: string;
  path?: string;
  message: string;
};

export type EjectCheck = {
  schema: "slop.eject-check/1";
  ok: boolean;
  issues: EjectIssue[];
  imports: ImportRef[];
  counts: { files: number; imports: number; issues: number };
};

/**
 * The eject test: prove a tree stands alone. Fails when generated files are
 * missing, package.json is invalid or depends on / scripts into slop, any
 * code file imports slop (any language scanned), a relative import escapes
 * or dangles outside the tree, a bare import has no declared dependency, or
 * eject-manifest.json hashes no longer match the files (drift/tamper).
 * Mentions of slop in README/docs are provenance, not dependency — not scanned.
 */
export function checkEject(
  files: TreeFile[],
  opts: { expectedSchemaHash?: string } = {},
): EjectCheck {
  const issues: EjectIssue[] = [];
  const bad = (path: string | undefined, message: string) =>
    issues.push({ code: "SLOP-EJECT-002", path, message });
  const byPath = new Map(files.map((f) => [normPath(f.path), f]));

  for (const required of GENERATED_PATHS)
    if (!byPath.has(required)) bad(required, `missing generated file ${required}`);

  let declaredDeps = new Set<string>();
  const pkgFile = byPath.get("package.json");
  if (pkgFile && typeof pkgFile.content === "string") {
    try {
      const pkg = JSON.parse(pkgFile.content) as Record<string, unknown>;
      if (typeof pkg.name !== "string" || !pkg.name) bad("package.json", "package.json has no name");
      if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+$/.test(pkg.version))
        bad("package.json", `package.json version ${JSON.stringify(pkg.version)} is not x.y.z`);
      for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        const deps = pkg[field] as Record<string, string> | undefined;
        for (const dep of Object.keys(deps ?? {})) {
          declaredDeps.add(dep);
          if (isSlopSpecifier(dep))
            bad("package.json", `${field} includes slop runtime dependency "${dep}"`);
        }
      }
      const scripts = (pkg.scripts ?? {}) as Record<string, string>;
      for (const [name, cmd] of Object.entries(scripts))
        if (/(^|[\s;&|])slop(\s|$)/.test(cmd) || cmd.includes("node_modules/slop"))
          bad("package.json", `script "${name}" invokes slop: ${JSON.stringify(cmd)}`);
    } catch (e) {
      if (e instanceof SyntaxError) bad("package.json", `package.json is not valid JSON: ${e.message}`);
      else throw e;
    }
  }

  const runSh = byPath.get("run.sh");
  if (runSh && typeof runSh.content === "string" &&
      /(^|[\s;&|])slop(\s|$)/m.test(runSh.content.replace(/^#.*$/gm, "")))
    bad("run.sh", "run.sh invokes slop");

  const imports = scanImports(files);
  for (const ref of imports) {
    if (isSlopSpecifier(ref.specifier) || ref.specifier === "slop" ||
        (/(^|\/)slop(\/|$)/.test(ref.specifier) &&
         !["import", "export", "require", "dynamic-import"].includes(ref.kind)))
      bad(ref.path, `imports slop runtime: ${JSON.stringify(ref.specifier)} (${ref.kind})`);
    else if (ref.specifier.startsWith("./") || ref.specifier.startsWith("../")) {
      if (!ref.resolved)
        bad(ref.path, `relative import ${JSON.stringify(ref.specifier)} does not resolve inside the ejected tree`);
    } else if (CODE_EXT.test(ref.path)) {
      const pkg = barePackage(ref.specifier);
      if (!ref.specifier.startsWith("node:") && !NODE_BUILTINS.has(pkg) &&
          !declaredDeps.has(pkg))
        bad(ref.path, `bare import ${JSON.stringify(ref.specifier)} has no declared dependency in package.json`);
    }
  }

  const manifestFile = byPath.get("eject-manifest.json");
  if (manifestFile && typeof manifestFile.content === "string") {
    try {
      const manifest = JSON.parse(manifestFile.content) as {
        files?: { path: string; sha256: string }[];
        schemaFingerprint?: SchemaFingerprint;
      };
      for (const entry of manifest.files ?? []) {
        const file = byPath.get(normPath(entry.path));
        if (!file) bad(entry.path, "listed in eject-manifest.json but missing from tree");
        else if (sha256Bytes(file.content) !== entry.sha256)
          bad(entry.path, "content hash differs from eject-manifest.json (drift since eject)");
      }
      if (opts.expectedSchemaHash &&
          manifest.schemaFingerprint?.semanticHash !== opts.expectedSchemaHash)
        bad("eject-manifest.json",
          `schema semantic hash ${manifest.schemaFingerprint?.semanticHash ?? "(none)"} != expected ${opts.expectedSchemaHash}`);
    } catch (e) {
      if (e instanceof SyntaxError) bad("eject-manifest.json", `eject-manifest.json is not valid JSON: ${e.message}`);
      else throw e;
    }
  }

  return {
    schema: "slop.eject-check/1", ok: issues.length === 0, issues, imports,
    counts: { files: files.length, imports: imports.length, issues: issues.length },
  };
}

/** checkEject, but a failing tree throws EjectError listing every issue. */
export function assertEjected(files: TreeFile[], opts: { expectedSchemaHash?: string } = {}): EjectCheck {
  const check = checkEject(files, opts);
  if (!check.ok)
    throw new EjectError(
      `eject test failed:\n${check.issues.map((i) => `- ${i.path ?? "?"}: ${i.message}`).join("\n")}`);
  return check;
}

// ------------------------------------------------------------------ eject

function manifestInput(m?: ProjectReport | EjectManifestInput): EjectManifestInput {
  if (!m) return {};
  if ((m as ProjectReport).schema === "slop.project/1") {
    const r = m as ProjectReport;
    return { to: r.to, files: r.files };
  }
  return m as EjectManifestInput;
}

/**
 * Emit the standalone project (pure). Deterministic: no timestamps, sorted
 * manifest, input file order preserved with generated files appended.
 * Refuses (EjectError / DeadParameterError) rather than emitting a project
 * that secretly needs slop, overwrites a translated file, has no entry
 * point, or carries dead parameters.
 */
export function ejectProject(input: EjectInput): { files: TreeFile[]; report: EjectReport } {
  validateTreePaths(input.files);
  const manifest = manifestInput(input.manifest);
  const kind = input.kind ?? "app";
  const runtime = input.runtime ?? "bun";
  const name = sanitiseName(input.name ?? manifest.name ?? "ejected-app");
  const version = input.version ?? manifest.version ?? "0.1.0";
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw new EjectError(`eject: version ${JSON.stringify(version)} is not x.y.z`);
  const description = input.description ?? manifest.description;

  for (const [field, deps] of [["dependencies", input.dependencies],
                               ["devDependencies", input.devDependencies]] as const)
    for (const dep of Object.keys(deps ?? {}))
      if (isSlopSpecifier(dep))
        throw new EjectError(`eject: ${field} includes slop runtime dependency "${dep}" — ejected projects must stand alone`);
  for (const [script, cmd] of Object.entries(input.scripts ?? {}))
    if (/(^|[\s;&|])slop(\s|$)/.test(cmd))
      throw new EjectError(`eject: script "${script}" invokes slop: ${JSON.stringify(cmd)}`);

  const paths = new Set(input.files.map((f) => normPath(f.path)));
  const collisions = GENERATED_PATHS.filter((p) => paths.has(p));
  if (collisions.length && (input.onCollision ?? "refuse") === "refuse")
    throw new EjectError(
      `eject: translated files already contain ${collisions.join(", ")}; ` +
      `pass onCollision:"replace" to overwrite them explicitly`);
  const kept = input.files.filter((f) => !GENERATED_PATHS.includes(normPath(f.path) as never));
  const keptPaths = new Set(kept.map((f) => normPath(f.path)));

  const entry = input.entry ? normPath(input.entry) : inferEntry(keptPaths);
  if (input.entry && !keptPaths.has(entry!))
    throw new EjectError(`eject: entry ${JSON.stringify(input.entry)} is not in the translated files`);
  if (kind === "app" && !entry)
    throw new EjectError(
      "eject: no entry point found (looked for src/main.*, src/index.*, main.*, index.*, " +
      "or a single code file) — pass entry explicitly or kind:\"library\"");

  // Dead parameters refuse the eject (INV dead surface) unless waived.
  let paramReport: DeadParamReport | undefined;
  if (input.params) {
    const textFiles = kept
      .filter((f): f is { path: string; content: string } => typeof f.content === "string")
      .map((f) => ({ path: normPath(f.path), content: f.content }));
    const consumed = [...extractConsumedParams(textFiles, input.params),
                      ...(input.consumedParams ?? [])];
    // allowDeadParams still reports honestly, it just doesn't refuse
    paramReport = input.allowDeadParams
      ? detectDeadParams(input.params, consumed)
      : assertNoDeadParams(input.params, consumed);
  }

  const fingerprint = input.schema !== undefined
    ? schemaFingerprint(input.schema, input.schemaVersion) : undefined;

  const runCmd = entry ? `${runtime} ${entry}` : undefined;
  const pkg: Record<string, unknown> = {
    name, version,
    ...(description ? { description } : {}),
    private: true,
    type: "module",
    ...(entry ? (kind === "library"
      ? { main: entry, exports: { ".": `./${entry}` } }
      : { main: entry }) : {}),
    scripts: {
      ...(runCmd && kind === "app" ? { start: runCmd } : {}),
      ...(input.scripts ?? {}),
    },
    ...(input.dependencies && Object.keys(input.dependencies).length
      ? { dependencies: sortRecord(input.dependencies) } : {}),
    ...(input.devDependencies && Object.keys(input.devDependencies).length
      ? { devDependencies: sortRecord(input.devDependencies) } : {}),
    ...(input.license ? { license: input.license } : {}),
  };

  const provenance = (manifest.files ?? [])
    .filter((f) => f.outPath && keptPaths.has(normPath(f.outPath)));
  const readme = renderReadme({
    name, version, description, kind, runtime, entry,
    from: manifest.from, to: manifest.to, provenance,
    files: [...keptPaths].sort(), params: input.params, fingerprint,
    dependencies: input.dependencies,
  });
  const runSh = entry && kind === "app"
    ? `#!/bin/sh\n# Standalone entry point — no slop runtime required.\nset -eu\ncd "$(dirname "$0")"\nexec ${runtime} ${entry} "$@"\n`
    : `#!/bin/sh\n# Library project: import it from ${entry ?? "the package entry"}; nothing to run directly.\nset -eu\necho "${name} is a library — import { ... } from \\"${name}\\""\n`;

  const generated: TreeFile[] = [
    { path: "package.json", content: JSON.stringify(pkg, null, 2) + "\n" },
    { path: "README.md", content: readme },
    { path: "run.sh", content: runSh },
  ];
  const allButManifest = [...kept, ...generated];
  const ejectManifest = {
    schema: "slop.eject/1",
    name, version, kind, runtime,
    ...(entry ? { entry } : {}),
    ...(manifest.from ? { from: manifest.from } : {}),
    ...(manifest.to ? { to: manifest.to } : {}),
    ...(fingerprint ? { schemaFingerprint: fingerprint } : {}),
    ...(input.params ? { params: input.params } : {}),
    files: allButManifest
      .map((f) => ({ path: normPath(f.path), sha256: sha256Bytes(f.content) }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  };
  const files = [...allButManifest,
    { path: "eject-manifest.json", content: JSON.stringify(ejectManifest, null, 2) + "\n" }];

  const check = checkEject(files);
  const declared = new Set([
    ...Object.keys(input.dependencies ?? {}),
    ...Object.keys(input.devDependencies ?? {}),
  ]);
  const undeclaredImports = check.imports
    .filter((r) => CODE_EXT.test(r.path) && !r.specifier.startsWith(".") &&
      !r.specifier.startsWith("node:") && !NODE_BUILTINS.has(barePackage(r.specifier)) &&
      !declared.has(barePackage(r.specifier)) && !isSlopSpecifier(r.specifier))
    .map((r) => ({ path: r.path, specifier: r.specifier }));

  // An import of slop in translated code is a hard refusal, not a report
  // line: emitting it would break the standalone promise silently.
  const slopIssues = check.issues.filter((i) => i.message.includes("imports slop runtime"));
  if (slopIssues.length)
    throw new EjectError(
      `eject: translated code still depends on slop:\n` +
      slopIssues.map((i) => `- ${i.path}: ${i.message}`).join("\n"));

  return {
    files,
    report: {
      schema: "slop.eject/1", name, version, kind, runtime,
      ...(entry ? { entry } : {}),
      ...(manifest.from ? { from: manifest.from } : {}),
      ...(manifest.to ? { to: manifest.to } : {}),
      files: files.map((f) => normPath(f.path)).sort(),
      generated: [...GENERATED_PATHS],
      replaced: collisions,
      undeclaredImports,
      ...(paramReport ? { paramReport } : {}),
      ...(fingerprint ? { schemaFingerprint: fingerprint } : {}),
      check,
    },
  };
}

const sortRecord = (r: Record<string, string>) =>
  Object.fromEntries(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)));

function renderReadme(o: {
  name: string; version: string; description?: string;
  kind: "app" | "library"; runtime: "bun" | "node"; entry?: string;
  from?: string; to?: string;
  provenance: NonNullable<EjectManifestInput["files"]>;
  files: string[]; params?: ParamManifest;
  fingerprint?: SchemaFingerprint; dependencies?: Record<string, string>;
}): string {
  const lines: string[] = [`# ${o.name}`, ""];
  if (o.description) lines.push(o.description, "");
  lines.push(
    "Standalone project, ejected from slop. It has **no slop runtime " +
    "dependency** — everything needed to run it is in this tree plus the " +
    "dependencies declared in `package.json`.", "",
    "## Run", "");
  if (o.kind === "app" && o.entry)
    lines.push("```sh", "./run.sh        # or:", `${o.runtime} ${o.entry}`, "```", "");
  else
    lines.push(`Import it as a library${o.entry ? ` (entry: \`${o.entry}\`)` : ""}.`, "");
  if (o.dependencies && Object.keys(o.dependencies).length)
    lines.push("Install dependencies first (`bun install` / `npm install`).", "");

  lines.push("## Provenance", "");
  if (o.from || o.to)
    lines.push(`Translated${o.from ? ` from \`${o.from}\`` : ""}${o.to ? ` to \`${o.to}\`` : ""} by slop, then ejected.`, "");
  if (o.provenance.length) {
    lines.push("| file | status | tier |", "|---|---|---|");
    for (const f of o.provenance)
      lines.push(`| \`${f.outPath}\` | ${f.status ?? ""} | ${f.tier ?? ""} |`);
    lines.push("");
  }
  lines.push("Files:", "", ...o.files.map((f) => `- \`${f}\``), "");

  if (o.params?.params.length) {
    lines.push("## Parameters", "", "| name | type | default | required | env |",
      "|---|---|---|---|---|");
    for (const p of o.params.params)
      lines.push(`| \`${p.name}\` | ${p.type ?? "any"} | ` +
        `${p.default !== undefined ? `\`${JSON.stringify(p.default)}\`` : ""} | ` +
        `${p.required ? "yes" : ""} | ${p.env ? `\`${p.env}\`` : ""} |`);
    lines.push("");
  }
  if (o.fingerprint)
    lines.push("## Schema", "",
      `- semantic hash: \`${o.fingerprint.semanticHash}\``,
      `- artifact hash: \`${o.fingerprint.artifactHash}\``,
      ...(o.fingerprint.version ? [`- schema version: \`${o.fingerprint.version}\``] : []),
      "", "Peers must present the same semantic hash in the handshake; " +
      "a mismatch is a refusal, not silent drift.", "");
  lines.push("`eject-manifest.json` pins a SHA-256 per file; if a file " +
    "changes after eject, the manifest hash check reports the drift.", "");
  return lines.join("\n");
}

/**
 * Eject straight to a directory. Refuses a non-empty target unless
 * force:true (never silently merges into someone's tree). run.sh is
 * written as a normal file; chmod +x is the caller's / git's job.
 */
export function ejectToDirectory(
  dir: string, input: EjectInput, opts: { force?: boolean } = {},
): { written: string[]; report: EjectReport } {
  if (!opts.force && existsSync(dir) && readdirSync(dir).length)
    throw new EjectError(`eject: target directory ${dir} is not empty (pass force:true to write into it)`);
  const { files, report } = ejectProject(input);
  return { written: writeTree(dir, files), report };
}

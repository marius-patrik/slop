// Incremental translation: content-addressed cache + import dependency
// graph + a planner that retranslates only what changed (and whatever
// depends on it). Reuses translate()/presetForPath(); per-file results go
// through src/file-api.ts so diagnostics + line maps come along for free.
// See docs/INCREMENTAL.md for semantics and limits.
import { createHash } from "node:crypto";
import { canonical } from "./ir";
import type { LossReport } from "./loss";
import { getPreset, listPresets, type LanguagePreset } from "./preset";
import { isBinaryContent, presetForPath, type TreeFile } from "./project";
import {
  outPathFor, translateText,
  type Diagnostic, type SourceMapish,
} from "./file-api";
import "./langs/index";

// ------------------------------------------------------------------ modes

/**
 * interpret-dev: fast loop — line maps on, a refused file is reported and
 *   the run still succeeds (original copied, like translateTree).
 * compile-release: line maps off by default, any refusal fails the run.
 * Both defaults are overridable per-option; the mode is always recorded in
 * the plan and always part of the cache key.
 */
export type IncrementalMode = "interpret-dev" | "compile-release";

export type IncrementalOptions = {
  /** target language: preset id, name or extension */
  to: string;
  /** if set, only files detected as this language are translated */
  from?: string;
  mode?: IncrementalMode;
  allowLossy?: boolean;
  quietSemantics?: boolean;
  /** default: true in interpret-dev, false in compile-release */
  sourceMap?: boolean;
  /** caller-supplied preset version: one string for all presets, or per
   *  preset id ("lang/python"). Combined with an automatic fingerprint of
   *  the preset's data + lift/emit source, so editing a preset invalidates
   *  even without a version bump. */
  presetVersion?: string | Record<string, string>;
  /** extra caller options folded into the cache key verbatim */
  extra?: Record<string, unknown>;
  cache?: TranslationCache;
};

type ResolvedOptions = Required<Pick<IncrementalOptions,
  "mode" | "allowLossy" | "quietSemantics" | "sourceMap">> & {
  to: LanguagePreset;
  from?: LanguagePreset;
  presetVersion?: string | Record<string, string>;
  extra?: Record<string, unknown>;
};

function resolveOptions(opts: IncrementalOptions): ResolvedOptions {
  const mode = opts.mode ?? "interpret-dev";
  return {
    mode,
    to: getPreset(opts.to),
    from: opts.from ? getPreset(opts.from) : undefined,
    allowLossy: opts.allowLossy ?? false,
    quietSemantics: opts.quietSemantics ?? false,
    sourceMap: opts.sourceMap ?? mode === "interpret-dev",
    presetVersion: opts.presetVersion,
    extra: opts.extra,
  };
}

// ---------------------------------------------------------------- hashing

export function contentHash(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

const shortHash = (s: string) =>
  createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * Version string for a preset: `<id>@<caller version|auto>:<fingerprint>`.
 * The fingerprint covers extensions, semantics, call-renaming tables and
 * the lift/emit function sources, so any preset edit changes it.
 */
export function presetVersion(
  preset: string | LanguagePreset,
  override?: string | Record<string, string>,
): string {
  const p = typeof preset === "string" ? getPreset(preset) : preset;
  const caller = typeof override === "string" ? override : override?.[p.id];
  const fingerprint = shortHash(canonical({
    extensions: p.extensions,
    semantics: p.semantics,
    liftCalls: p.liftCalls ?? null,
    emitCalls: p.emitCalls ?? null,
    lift: String(p.lift),
    emit: String(p.emit),
  }));
  return `${p.id}@${caller ?? "auto"}:${fingerprint}`;
}

/** Canonical hash of everything (besides content) that can change output. */
export function optionsHash(opts: IncrementalOptions & { fromId?: string }): string {
  const r = resolveOptions(opts);
  return shortHash(canonical({
    mode: r.mode,
    from: opts.fromId ?? r.from?.id ?? null,
    to: r.to.id,
    allowLossy: r.allowLossy,
    quietSemantics: r.quietSemantics,
    sourceMap: r.sourceMap,
    extra: r.extra ?? null,
  }));
}

export type CacheKeyInput = {
  content: string | Uint8Array;
  /** source preset id/name/extension, or a preset object */
  from: string | LanguagePreset;
  to: string | LanguagePreset;
  mode?: IncrementalMode;
  allowLossy?: boolean;
  quietSemantics?: boolean;
  sourceMap?: boolean;
  presetVersion?: string | Record<string, string>;
  extra?: Record<string, unknown>;
};

/**
 * Cache key = hash(content) + source/target preset versions + options.
 * Same content under different options/mode/preset version is a different
 * entry; identical inputs always produce the identical key.
 */
export function cacheKeyFor(input: CacheKeyInput): string {
  const from = typeof input.from === "string" ? getPreset(input.from) : input.from;
  const to = typeof input.to === "string" ? getPreset(input.to) : input.to;
  const mode = input.mode ?? "interpret-dev";
  const parts = {
    content: contentHash(input.content),
    from: presetVersion(from, input.presetVersion),
    to: presetVersion(to, input.presetVersion),
    options: {
      mode,
      allowLossy: input.allowLossy ?? false,
      quietSemantics: input.quietSemantics ?? false,
      sourceMap: input.sourceMap ?? mode === "interpret-dev",
      extra: input.extra ?? null,
    },
  };
  return `slop-cache/1:${shortHash(canonical(parts))}:${parts.content.slice(0, 16)}`;
}

// ------------------------------------------------------------------ cache

export type CachedTranslation = {
  code: string;
  irHash?: string;
  report?: LossReport;
  diagnostics: Diagnostic[];
  sourceMap?: SourceMapish;
};

export type CacheEntry = {
  key: string;
  contentHash: string;
  from: string;
  to: string;
  /** presetVersion() strings the entry was produced under */
  presetVersions: { source: string; target: string };
  optionsHash: string;
  mode: IncrementalMode;
  result: CachedTranslation;
};

/**
 * In-memory translation cache. Refusals are never stored (they retry every
 * run, so fixing the source or preset is picked up immediately).
 * serialize()/deserialize() round-trip through JSON for on-disk persistence
 * by the caller; this class itself touches no filesystem.
 */
export class TranslationCache {
  private entries = new Map<string, CacheEntry>();
  hits = 0;
  misses = 0;

  get(key: string): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (entry) this.hits++; else this.misses++;
    return entry;
  }
  /** Lookup without touching hit/miss stats (planner peeks). */
  peek(key: string): CacheEntry | undefined {
    return this.entries.get(key);
  }
  set(entry: CacheEntry): void {
    this.entries.set(entry.key, entry);
  }
  has(key: string): boolean {
    return this.entries.has(key);
  }
  delete(key: string): boolean {
    return this.entries.delete(key);
  }
  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
  }
  get size(): number {
    return this.entries.size;
  }
  keys(): string[] {
    return [...this.entries.keys()].sort();
  }
  serialize(): string {
    return JSON.stringify({
      schema: "slop.cache/1",
      entries: [...this.entries.values()],
    });
  }
  static deserialize(json: string): TranslationCache {
    const parsed = JSON.parse(json) as { schema?: string; entries?: CacheEntry[] };
    if (parsed.schema !== "slop.cache/1" || !Array.isArray(parsed.entries))
      throw new Error("TranslationCache.deserialize: not a slop.cache/1 payload");
    const cache = new TranslationCache();
    for (const entry of parsed.entries) cache.set(entry);
    return cache;
  }
}

// ---------------------------------------------------------- dependency graph

export type ImportRef = {
  /** specifier exactly as written / lifted, e.g. "./util", "util", "os" */
  specifier: string;
  names?: string[];
  /** resolved file path within the set, when it resolves locally */
  resolved?: string;
  /** how the specifier was found */
  via: "ir" | "scan";
};

export type GraphNode = {
  path: string;
  imports: ImportRef[];
  /** resolved local files this file imports */
  dependencies: string[];
  /** local files that import this file */
  dependents: string[];
  /** specifiers that did not resolve to a file in the set (stdlib/external) */
  unresolved: string[];
};

export type DependencyGraph = {
  schema: "slop.deps/1";
  nodes: Record<string, GraphNode>;
  edges: { from: string; to: string; specifier: string }[];
  /** import cycles, each a path list starting/ending at the same file */
  cycles: string[][];
};

const normPath = (p: string) =>
  p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/** Resolve "." / ".." segments; returns null if it escapes the root. */
function joinNorm(base: string, rel: string): string | null {
  const segs = (base ? base.split("/") : []).concat(rel.split("/"));
  const out: string[] = [];
  for (const seg of segs) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

// Regex fallback for files whose preset lift fails (or is unknown).
// Covers the common static forms; dynamic import()/require with a
// non-literal, and re-export chains through barrels, are not followed.
const IMPORT_PATTERNS: RegExp[] = [
  /\bimport\s+(?:[^'";]*?\s+from\s+)?["']([^"']+)["']/g,   // TS/JS/Dart/Scala
  /\bexport\s+[^'";]*?\s+from\s+["']([^"']+)["']/g,        // TS re-export
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,                  // CJS
  /^\s*from\s+([.\w]+)\s+import\b/gm,                      // Python from x import
  /^\s*import\s+([\w.]+)/gm,                               // Python / Go / Java-ish
  /^\s*#\s*include\s+"([^"]+)"/gm,                         // C/C++ local include
  /^\s*use\s+([\w:]+)/gm,                                  // Rust-ish
  /^\s*require\s+["']([^"']+)["']/gm,                      // Ruby/Lua-ish
];

function scanImports(source: string): ImportRef[] {
  const seen = new Set<string>();
  const refs: ImportRef[] = [];
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const m of source.matchAll(pattern)) {
      const specifier = m[1]!;
      if (!seen.has(specifier)) {
        seen.add(specifier);
        refs.push({ specifier, via: "scan" });
      }
    }
  }
  return refs;
}

/** Imports via the preset's IR lift when possible, regex scan otherwise. */
export function extractImports(path: string, source: string): ImportRef[] {
  const preset = presetForPath(path);
  if (preset) {
    try {
      const { module } = preset.lift(source);
      const refs: ImportRef[] = [];
      for (const decl of module.decls) {
        if (decl.kind !== "import") continue;
        // Python `from . import util`: submodule names are the real targets.
        if (/^\.+$/.test(decl.source) && decl.names?.length) {
          for (const name of decl.names)
            refs.push({ specifier: `${decl.source}${name}`, names: [name], via: "ir" });
        } else {
          refs.push({ specifier: decl.source, names: decl.names, via: "ir" });
        }
      }
      if (refs.length) return refs;
      // A successful lift with no imports is authoritative only if the
      // scan also finds none; some presets drop import decls silently.
      const scanned = scanImports(source);
      return scanned.length ? scanned : refs;
    } catch {
      /* fall through to scan */
    }
  }
  return scanImports(source);
}

function resolveSpecifier(
  importer: string, specifier: string, known: Set<string>,
): string | undefined {
  const dir = dirOf(importer);
  const dotted = specifier.replace(/::/g, "/").replace(/\./g, "/");
  const bases = new Set<string>();
  const add = (p: string | null) => { if (p) bases.add(p); };
  if (specifier.startsWith(".")) {
    // "./util", "../util", and Python ".util" / "..pkg.mod"
    const pyRelative = /^\.+[A-Za-z_]/.test(specifier);
    if (pyRelative) {
      const dots = specifier.match(/^\.+/)![0].length;
      let base = dir;
      for (let i = 1; i < dots; i++) base = dirOf(base);
      add(joinNorm(base, specifier.slice(dots).replace(/\./g, "/")));
    } else {
      add(joinNorm(dir, specifier));
    }
  } else {
    add(joinNorm(dir, specifier));
    add(joinNorm("", specifier));
    add(joinNorm(dir, dotted));
    add(joinNorm("", dotted));
  }

  const extensions = new Set<string>();
  for (const path of known) {
    const m = /\.([^/.]+)$/.exec(path);
    if (m) extensions.add(m[1]!);
  }
  for (const preset of listPresets())
    for (const e of preset.extensions) extensions.add(e.replace(/^\./, ""));

  for (const base of bases) {
    if (known.has(base)) return base;
    const stem = base.replace(/\.[^/.]+$/, "");
    for (const ext of extensions) {
      if (known.has(`${base}.${ext}`)) return `${base}.${ext}`;
      if (known.has(`${stem}.${ext}`)) return `${stem}.${ext}`;
      if (known.has(`${base}/index.${ext}`)) return `${base}/index.${ext}`;
      if (known.has(`${base}/__init__.${ext}`)) return `${base}/__init__.${ext}`;
    }
  }
  return undefined;
}

function findCycles(nodes: Record<string, GraphNode>): string[][] {
  const cycles: string[][] = [];
  const seen = new Set<string>();
  const state = new Map<string, "open" | "done">();
  const stack: string[] = [];
  const visit = (path: string) => {
    state.set(path, "open");
    stack.push(path);
    for (const dep of nodes[path]?.dependencies ?? []) {
      if (state.get(dep) === "open") {
        const cycle = [...stack.slice(stack.indexOf(dep)), dep];
        const body = cycle.slice(0, -1);
        const rotations = body.map((_, i) =>
          [...body.slice(i), ...body.slice(0, i)].join("\0"));
        const key = rotations.sort()[0]!;
        if (!seen.has(key)) { seen.add(key); cycles.push(cycle); }
      } else if (!state.has(dep)) {
        visit(dep);
      }
    }
    stack.pop();
    state.set(path, "done");
  };
  for (const path of Object.keys(nodes).sort())
    if (!state.has(path)) visit(path);
  return cycles;
}

/**
 * Build the file -> imports graph over a file set. Only specifiers that
 * resolve to another file in the set become edges; the rest (stdlib,
 * packages) are listed per-node as `unresolved`, never silently dropped.
 */
export function buildDependencyGraph(files: TreeFile[]): DependencyGraph {
  const paths = files.map((f) => normPath(f.path));
  const known = new Set(paths);
  const nodes: Record<string, GraphNode> = {};
  for (const path of paths)
    nodes[path] = { path, imports: [], dependencies: [], dependents: [], unresolved: [] };

  const edges: DependencyGraph["edges"] = [];
  files.forEach((file, i) => {
    const path = paths[i]!;
    const node = nodes[path]!;
    if (typeof file.content !== "string" || isBinaryContent(file.content)) return;
    node.imports = extractImports(path, file.content);
    const deps = new Set<string>();
    for (const ref of node.imports) {
      ref.resolved = resolveSpecifier(path, ref.specifier, known);
      if (ref.resolved && ref.resolved !== path) {
        deps.add(ref.resolved);
        edges.push({ from: path, to: ref.resolved, specifier: ref.specifier });
      } else if (!ref.resolved) {
        node.unresolved.push(ref.specifier);
      }
    }
    node.dependencies = [...deps].sort();
  });
  for (const node of Object.values(nodes))
    for (const dep of node.dependencies) nodes[dep]!.dependents.push(node.path);
  for (const node of Object.values(nodes)) node.dependents.sort();
  edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  return { schema: "slop.deps/1", nodes, edges, cycles: findCycles(nodes) };
}

/**
 * Changed files plus every transitive dependent (reverse-edge closure).
 * Cycle-safe. Unknown paths in `changed` are kept (a deleted/renamed file
 * still invalidates its old dependents if the caller passes them).
 */
export function invalidateDependents(
  graph: DependencyGraph, changed: Iterable<string>,
): string[] {
  const invalidated = new Set<string>();
  const queue: string[] = [];
  for (const path of changed) {
    const p = normPath(path);
    if (!invalidated.has(p)) { invalidated.add(p); queue.push(p); }
  }
  while (queue.length) {
    const path = queue.shift()!;
    for (const dependent of graph.nodes[path]?.dependents ?? [])
      if (!invalidated.has(dependent)) {
        invalidated.add(dependent);
        queue.push(dependent);
      }
  }
  return [...invalidated].sort();
}

// ------------------------------------------------------------------ planner

export type PreviousFileState = {
  contentHash: string;
  cacheKey?: string;
  dependencies?: string[];
};

export type IncrementalState = {
  schema: "slop.incremental-state/1";
  mode: IncrementalMode;
  /** canonical target preset id */
  to: string;
  files: Record<string, PreviousFileState>;
};

export type PlanAction = "translate" | "cached" | "copy";
export type PlanReason =
  | "new" | "changed" | "dependent-of-changed" | "cache-miss"
  | "options-or-preset-changed" | "unchanged" | "cache-hit"
  | "already-target" | "untranslated";

export type PlanEntry = {
  path: string;
  outPath: string;
  action: PlanAction;
  reason: PlanReason;
  contentHash: string;
  cacheKey?: string;
  from?: string;
  dependencies: string[];
  dependents: string[];
};

export type IncrementalPlan = {
  schema: "slop.incremental-plan/1";
  mode: IncrementalMode;
  /** canonical target preset id */
  to: string;
  entries: PlanEntry[];
  /** files whose content/options changed vs previous state (or are new) */
  changed: string[];
  /** changed + transitive dependents: everything scheduled to retranslate */
  invalidated: string[];
  /** paths present in previous state but absent now */
  removed: string[];
  graph: DependencyGraph;
  counts: { total: number; translate: number; cached: number; copy: number };
};

type Classified = {
  file: TreeFile;
  path: string;
  hash: string;
  sourcePreset?: LanguagePreset;
  translatable: boolean;
  copyReason?: PlanReason;
  cacheKey?: string;
};

function classify(files: TreeFile[], r: ResolvedOptions): Classified[] {
  return files.map((file) => {
    const path = normPath(file.path);
    const hash = contentHash(file.content);
    const detected = presetForPath(path);
    const binary = isBinaryContent(file.content);
    if (binary || !detected || (r.from && detected.id !== r.from.id))
      return { file, path, hash, sourcePreset: detected, translatable: false, copyReason: "untranslated" };
    if (detected.id === r.to.id)
      return { file, path, hash, sourcePreset: detected, translatable: false, copyReason: "already-target" };
    return {
      file, path, hash, sourcePreset: detected, translatable: true,
      cacheKey: cacheKeyFor({
        content: file.content, from: detected, to: r.to, mode: r.mode,
        allowLossy: r.allowLossy, quietSemantics: r.quietSemantics,
        sourceMap: r.sourceMap, presetVersion: r.presetVersion, extra: r.extra,
      }),
    };
  });
}

/**
 * Plan an incremental run: which files translate, which come from cache,
 * which copy unchanged. With `previous` state, a file retranslates iff it
 * is new/changed, its cache key changed (options/preset), it (transitively)
 * depends on such a file, or the cache has no entry for it. Without
 * previous state, content-addressed cache hits are served as-is and
 * everything else translates.
 */
export function planIncremental(
  files: TreeFile[],
  opts: IncrementalOptions & { previous?: IncrementalState },
): IncrementalPlan {
  const r = resolveOptions(opts);
  const cache = opts.cache;
  const graph = buildDependencyGraph(files);
  const classified = classify(files, r);
  const previous = opts.previous?.files ?? {};

  const changed: string[] = [];
  const keyChanged = new Set<string>();
  for (const c of classified) {
    const prev = previous[c.path];
    if (!opts.previous) continue;
    if (!prev || prev.contentHash !== c.hash) changed.push(c.path);
    else if (c.cacheKey && prev.cacheKey && prev.cacheKey !== c.cacheKey) {
      changed.push(c.path);
      keyChanged.add(c.path);
    }
  }
  const removed = Object.keys(previous)
    .filter((p) => !graph.nodes[p]).sort();
  // Removed files invalidate whoever used to depend on them.
  const invalidated = new Set(invalidateDependents(graph, changed));
  if (removed.length && opts.previous) {
    for (const [path, prev] of Object.entries(previous))
      if (graph.nodes[path] && prev.dependencies?.some((d) => removed.includes(d)))
        for (const p of invalidateDependents(graph, [path])) invalidated.add(p);
  }

  const entries: PlanEntry[] = classified.map((c) => {
    const node = graph.nodes[c.path];
    const base = {
      path: c.path,
      outPath: c.translatable && c.sourcePreset
        ? outPathFor(c.path, r.to) : c.path,
      contentHash: c.hash,
      cacheKey: c.cacheKey,
      from: c.sourcePreset?.id,
      dependencies: node?.dependencies ?? [],
      dependents: node?.dependents ?? [],
    };
    if (!c.translatable)
      return { ...base, action: "copy" as const, reason: c.copyReason! };
    const hit = c.cacheKey ? cache?.peek(c.cacheKey) : undefined;
    if (invalidated.has(c.path)) {
      const reason: PlanReason = keyChanged.has(c.path)
        ? "options-or-preset-changed"
        : changed.includes(c.path)
          ? (previous[c.path] ? "changed" : "new")
          : "dependent-of-changed";
      return { ...base, action: "translate" as const, reason };
    }
    if (hit)
      return {
        ...base, action: "cached" as const,
        reason: opts.previous ? "unchanged" : "cache-hit",
      };
    return {
      ...base, action: "translate" as const,
      reason: opts.previous ? "cache-miss" : "new",
    };
  });

  const counts = { total: entries.length, translate: 0, cached: 0, copy: 0 };
  for (const e of entries) counts[e.action]++;

  return {
    schema: "slop.incremental-plan/1",
    mode: r.mode, to: r.to.id, entries,
    changed: changed.sort(),
    invalidated: [...invalidated].filter((p) => graph.nodes[p]).sort(),
    removed, graph, counts,
  };
}

// ---------------------------------------------------------------- execution

export type IncrementalFileResult = {
  path: string;
  outPath: string;
  status: "translated" | "cached" | "copied" | "refused";
  reason: PlanReason;
  contentHash: string;
  cacheKey?: string;
  from?: string;
  code?: string;
  irHash?: string;
  report?: LossReport;
  diagnostics: Diagnostic[];
  sourceMap?: SourceMapish;
};

export type IncrementalResult = {
  schema: "slop.incremental/1";
  mode: IncrementalMode;
  to: string;
  /** false iff any file refused in compile-release mode (dev reports only) */
  ok: boolean;
  plan: IncrementalPlan;
  /** output tree, same shape as translateTree's files */
  files: TreeFile[];
  results: IncrementalFileResult[];
  counts: {
    total: number; translated: number; cached: number;
    copied: number; refused: number;
  };
  /** pass back as `previous` on the next run */
  state: IncrementalState;
  cacheStats: { hits: number; misses: number; size: number };
};

/**
 * Execute a plan: cached entries emit stored code without retranslating,
 * planned translations run through translateText() and populate the cache,
 * refusals copy the original (never abort, never cached), copies pass
 * through. Output-path collisions refuse the later file, original copied —
 * same never-overwrite rule as translateTree.
 */
export function executeIncremental(
  files: TreeFile[],
  opts: IncrementalOptions & { previous?: IncrementalState },
): IncrementalResult {
  const r = resolveOptions(opts);
  const cache = opts.cache ?? new TranslationCache();
  const plan = planIncremental(files, { ...opts, cache });
  const byPath = new Map(files.map((f) => [normPath(f.path), f]));

  const out: TreeFile[] = [];
  const results: IncrementalFileResult[] = [];
  const reserved = new Set<string>();
  const counts = { total: plan.entries.length, translated: 0, cached: 0, copied: 0, refused: 0 };

  const emit = (
    result: IncrementalFileResult, content: string | Uint8Array,
  ) => {
    reserved.add(result.outPath);
    out.push({ path: result.outPath, content });
    counts[result.status]++;
    results.push(result);
  };

  for (const entry of plan.entries) {
    const file = byPath.get(entry.path)!;
    const base: IncrementalFileResult = {
      path: entry.path, outPath: entry.outPath,
      status: "copied", reason: entry.reason,
      contentHash: entry.contentHash, cacheKey: entry.cacheKey,
      from: entry.from, diagnostics: [],
    };

    if (entry.action === "copy") {
      if (reserved.has(entry.outPath)) {
        emit({ ...base, status: "refused", diagnostics: [{
          severity: "error", code: "SLOP-INCR-001", spanSource: "none",
          message: `output path collision: ${entry.outPath} already emitted`,
          path: entry.path,
        }] }, file.content);
      } else {
        emit(base, typeof file.content === "string" ? file.content : file.content.slice());
      }
      continue;
    }

    if (entry.action === "cached" && entry.cacheKey) {
      const hit = cache.get(entry.cacheKey);
      if (hit) {
        if (reserved.has(entry.outPath)) {
          emit({ ...base, status: "refused", outPath: entry.path, diagnostics: [{
            severity: "error", code: "SLOP-INCR-001", spanSource: "none",
            message: `output path collision: ${entry.outPath} already emitted; original copied`,
            path: entry.path,
          }] }, file.content);
        } else {
          emit({
            ...base, status: "cached", code: hit.result.code,
            irHash: hit.result.irHash, report: hit.result.report,
            diagnostics: hit.result.diagnostics, sourceMap: hit.result.sourceMap,
          }, hit.result.code);
        }
        continue;
      }
      // Cache evicted between plan and execute: fall through to translate.
    }

    const source = typeof file.content === "string"
      ? file.content : new TextDecoder().decode(file.content);
    const translated = translateText(source, {
      to: r.to.id, from: entry.from, path: entry.path,
      allowLossy: r.allowLossy, quietSemantics: r.quietSemantics,
      sourceMap: r.sourceMap,
    });

    if (!translated.ok || translated.code === undefined) {
      emit({
        ...base, status: "refused", outPath: entry.path,
        report: translated.report, diagnostics: translated.diagnostics,
      }, file.content);
      continue;
    }
    if (reserved.has(entry.outPath)) {
      emit({
        ...base, status: "refused", outPath: entry.path,
        report: translated.report,
        diagnostics: [...translated.diagnostics, {
          severity: "error", code: "SLOP-INCR-001", spanSource: "none",
          message: `output path collision: ${entry.outPath} already emitted; original copied`,
          path: entry.path,
        }],
      }, file.content);
      continue;
    }

    if (entry.cacheKey && entry.from) {
      cache.set({
        key: entry.cacheKey,
        contentHash: entry.contentHash,
        from: entry.from, to: r.to.id,
        presetVersions: {
          source: presetVersion(entry.from, r.presetVersion),
          target: presetVersion(r.to, r.presetVersion),
        },
        optionsHash: optionsHash({ ...opts, fromId: entry.from }),
        mode: r.mode,
        result: {
          code: translated.code, irHash: translated.irHash,
          report: translated.report, diagnostics: translated.diagnostics,
          sourceMap: translated.sourceMap,
        },
      });
    }
    emit({
      ...base, status: "translated", code: translated.code,
      irHash: translated.irHash, report: translated.report,
      diagnostics: translated.diagnostics, sourceMap: translated.sourceMap,
    }, translated.code);
  }

  const state: IncrementalState = {
    schema: "slop.incremental-state/1",
    mode: r.mode, to: r.to.id,
    files: Object.fromEntries(plan.entries.map((e) => [e.path, {
      contentHash: e.contentHash, cacheKey: e.cacheKey,
      dependencies: e.dependencies,
    }])),
  };

  return {
    schema: "slop.incremental/1",
    mode: r.mode, to: r.to.id,
    ok: r.mode === "interpret-dev" ? true : counts.refused === 0,
    plan, files: out, results, counts, state,
    cacheStats: { hits: cache.hits, misses: cache.misses, size: cache.size },
  };
}

// ------------------------------------------------------------- stateful API

/**
 * Stateful convenience wrapper: holds the cache and previous-run state
 * across calls, so a watch loop is just `translator.execute(files)` per
 * change batch. Options are fixed at construction except per-call overrides
 * (an override that changes output changes cache keys, correctly).
 */
export class IncrementalTranslator {
  readonly cache: TranslationCache;
  private state?: IncrementalState;
  private graph?: DependencyGraph;

  constructor(private opts: IncrementalOptions) {
    this.cache = opts.cache ?? new TranslationCache();
  }

  get previousState(): IncrementalState | undefined {
    return this.state;
  }
  get lastGraph(): DependencyGraph | undefined {
    return this.graph;
  }

  plan(files: TreeFile[], overrides: Partial<IncrementalOptions> = {}): IncrementalPlan {
    const plan = planIncremental(files, {
      ...this.opts, ...overrides, cache: this.cache, previous: this.state,
    });
    this.graph = plan.graph;
    return plan;
  }

  execute(
    files: TreeFile[], overrides: Partial<IncrementalOptions> = {},
  ): IncrementalResult {
    const result = executeIncremental(files, {
      ...this.opts, ...overrides, cache: this.cache, previous: this.state,
    });
    this.state = result.state;
    this.graph = result.plan.graph;
    return result;
  }

  /** Changed paths + transitive dependents, per the most recent graph. */
  invalidateDependents(changed: Iterable<string>): string[] {
    if (!this.graph)
      throw new Error("IncrementalTranslator: no graph yet — plan() or execute() first");
    return invalidateDependents(this.graph, changed);
  }

  /** Forget previous state (next run replans from cache contents alone). */
  reset(keepCache = true): void {
    this.state = undefined;
    this.graph = undefined;
    if (!keepCache) this.cache.clear();
  }
}

// Incremental cache/graph/planner + individual file API.
// Run: bun test tests/incremental.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IncrementalTranslator, TranslationCache, buildDependencyGraph, cacheKeyFor,
  contentHash, executeIncremental, extractImports, invalidateDependents,
  planIncremental, presetVersion,
} from "../../packages/kernel/src/incremental";
import {
  buildLineMap, lookupOutputLine, translateFile, translateText,
} from "../../packages/kernel/src/file-api";
import type { TreeFile } from "../../packages/kernel/src/project";

const PY_ADD = "def add(a: int, b: int) -> int:\n    return a + b\n";
const PY_EVAL = "def run(code: str) -> int:\n    return eval(code)\n";

// a -> b -> c chain, d independent (stdlib import only)
const chain = (cBody = "return 1"): TreeFile[] => [
  { path: "src/a.py", content: "from b import bee\n\ndef ay() -> int:\n    return bee()\n" },
  { path: "src/b.py", content: "from c import cee\n\ndef bee() -> int:\n    return cee()\n" },
  { path: "src/c.py", content: `def cee() -> int:\n    ${cBody}\n` },
  { path: "src/d.py", content: "import os\n\ndef dee() -> int:\n    return 4\n" },
];

const tmpRoots: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "slop-incr-"));
  tmpRoots.push(dir);
  return dir;
}
afterAll(() => { for (const d of tmpRoots) rmSync(d, { recursive: true, force: true }); });

describe("content hash + cache key", () => {
  test("hash is stable and content-sensitive", () => {
    expect(contentHash(PY_ADD)).toBe(contentHash(PY_ADD));
    expect(contentHash(PY_ADD)).not.toBe(contentHash(PY_ADD + "\n"));
    expect(contentHash(new Uint8Array([1, 2]))).toBe(contentHash(new Uint8Array([1, 2])));
  });

  test("key folds in preset version, mode and options", () => {
    const base = { content: PY_ADD, from: "python", to: "ts" };
    const key = cacheKeyFor(base);
    expect(cacheKeyFor(base)).toBe(key);
    expect(cacheKeyFor({ ...base, content: PY_ADD + "# x\n" })).not.toBe(key);
    expect(cacheKeyFor({ ...base, to: "rust" })).not.toBe(key);
    expect(cacheKeyFor({ ...base, mode: "compile-release" })).not.toBe(key);
    expect(cacheKeyFor({ ...base, allowLossy: true })).not.toBe(key);
    expect(cacheKeyFor({ ...base, quietSemantics: true })).not.toBe(key);
    expect(cacheKeyFor({ ...base, presetVersion: "2" })).not.toBe(key);
    expect(cacheKeyFor({ ...base, presetVersion: { "lang/python": "2" } })).not.toBe(key);
    expect(cacheKeyFor({ ...base, presetVersion: { "lang/rust": "2" } })).toBe(key);
    expect(cacheKeyFor({ ...base, extra: { optLevel: 2 } })).not.toBe(key);
  });

  test("presetVersion carries id, caller version and a fingerprint", () => {
    expect(presetVersion("python")).toMatch(/^lang\/python@auto:[0-9a-f]{16}$/);
    expect(presetVersion("python", "7")).toMatch(/^lang\/python@7:[0-9a-f]{16}$/);
    expect(presetVersion("python")).not.toBe(presetVersion("typescript"));
  });
});

describe("TranslationCache", () => {
  test("get/set/stats + JSON round-trip", () => {
    const cache = new TranslationCache();
    const key = cacheKeyFor({ content: PY_ADD, from: "python", to: "ts" });
    expect(cache.get(key)).toBeUndefined();
    expect(cache.misses).toBe(1);
    cache.set({
      key, contentHash: contentHash(PY_ADD),
      from: "lang/python", to: "lang/typescript",
      presetVersions: { source: presetVersion("python"), target: presetVersion("ts") },
      optionsHash: "x", mode: "interpret-dev",
      result: { code: "// sentinel\n", diagnostics: [] },
    });
    expect(cache.peek(key)?.result.code).toBe("// sentinel\n");
    expect(cache.hits).toBe(0); // peek does not count
    expect(cache.get(key)?.result.code).toBe("// sentinel\n");
    expect(cache.hits).toBe(1);
    const restored = TranslationCache.deserialize(cache.serialize());
    expect(restored.size).toBe(1);
    expect(restored.peek(key)?.result.code).toBe("// sentinel\n");
    expect(() => TranslationCache.deserialize("{}")).toThrow(/slop\.cache\/1/);
  });

  test("a cache hit is emitted verbatim, without retranslating", () => {
    const cache = new TranslationCache();
    const key = cacheKeyFor({ content: PY_ADD, from: "python", to: "ts" });
    cache.set({
      key, contentHash: contentHash(PY_ADD),
      from: "lang/python", to: "lang/typescript",
      presetVersions: { source: presetVersion("python"), target: presetVersion("ts") },
      optionsHash: "x", mode: "interpret-dev",
      result: { code: "// sentinel, not real output\n", diagnostics: [] },
    });
    const r = executeIncremental([{ path: "add.py", content: PY_ADD }], { to: "ts", cache });
    expect(r.counts).toMatchObject({ cached: 1, translated: 0 });
    expect(r.files[0]).toEqual({ path: "add.ts", content: "// sentinel, not real output\n" });
    expect(r.results[0]!.reason).toBe("cache-hit");
  });
});

describe("dependency graph", () => {
  test("imports resolve locally; stdlib is unresolved, not dropped", () => {
    const graph = buildDependencyGraph(chain());
    expect(graph.schema).toBe("slop.deps/1");
    expect(graph.nodes["src/a.py"]!.dependencies).toEqual(["src/b.py"]);
    expect(graph.nodes["src/b.py"]!.dependencies).toEqual(["src/c.py"]);
    expect(graph.nodes["src/c.py"]!.dependents).toEqual(["src/b.py"]);
    expect(graph.nodes["src/d.py"]!.dependencies).toEqual([]);
    expect(graph.nodes["src/d.py"]!.unresolved).toEqual(["os"]);
    expect(graph.edges).toHaveLength(2);
    expect(graph.cycles).toEqual([]);
  });

  test("relative TS imports, extension/index resolution, cycles", () => {
    const graph = buildDependencyGraph([
      { path: "src/main.ts", content: 'import { x } from "./util";\nimport { y } from "./lib";\nexport const z = x + y;\n' },
      { path: "src/util.ts", content: 'import { z } from "./main";\nexport const x = 1;\n' },
      { path: "src/lib/index.ts", content: "export const y = 2;\n" },
    ]);
    expect(graph.nodes["src/main.ts"]!.dependencies)
      .toEqual(["src/lib/index.ts", "src/util.ts"]);
    expect(graph.cycles).toHaveLength(1);
    expect(graph.cycles[0]).toContain("src/main.ts");
    expect(graph.cycles[0]).toContain("src/util.ts");
    // invalidation is cycle-safe and reaches the whole cycle + importers
    expect(invalidateDependents(graph, ["src/util.ts"]))
      .toEqual(["src/main.ts", "src/util.ts"]);
  });

  test("invalidateDependents is the transitive reverse closure", () => {
    const graph = buildDependencyGraph(chain());
    expect(invalidateDependents(graph, ["src/c.py"]))
      .toEqual(["src/a.py", "src/b.py", "src/c.py"]);
    expect(invalidateDependents(graph, ["src/b.py"]))
      .toEqual(["src/a.py", "src/b.py"]);
    expect(invalidateDependents(graph, ["src/d.py"])).toEqual(["src/d.py"]);
  });

  test("extractImports falls back to scanning unliftable text", () => {
    const refs = extractImports("x.unknownext", 'import { a } from "./a";\nconst b = require("./b");\n');
    expect(refs.map((r) => r.specifier).sort()).toEqual(["./a", "./b"]);
    expect(refs.every((r) => r.via === "scan")).toBe(true);
  });
});

describe("planner + execution", () => {
  test("first run translates all; unchanged rerun is all cache", () => {
    const t = new IncrementalTranslator({ to: "ts" });
    const first = t.execute(chain());
    expect(first.mode).toBe("interpret-dev");
    expect(first.plan.mode).toBe("interpret-dev");
    expect(first.counts).toMatchObject({ total: 4, translated: 4, cached: 0, refused: 0 });
    expect(first.files.map((f) => f.path))
      .toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
    expect(first.state.schema).toBe("slop.incremental-state/1");

    const second = t.execute(chain());
    expect(second.counts).toMatchObject({ translated: 0, cached: 4 });
    expect(second.plan.changed).toEqual([]);
    expect(second.plan.invalidated).toEqual([]);
    expect(second.results.every((r) => r.reason === "unchanged")).toBe(true);
    expect(second.files).toEqual(first.files);
  });

  test("plan only changed: leaf edit retranslates its dependents, not d", () => {
    const t = new IncrementalTranslator({ to: "ts" });
    t.execute(chain());
    const plan = t.plan(chain("return 2"));
    expect(plan.changed).toEqual(["src/c.py"]);
    expect(plan.invalidated).toEqual(["src/a.py", "src/b.py", "src/c.py"]);
    const byPath = Object.fromEntries(plan.entries.map((e) => [e.path, e]));
    expect(byPath["src/c.py"]).toMatchObject({ action: "translate", reason: "changed" });
    expect(byPath["src/b.py"]).toMatchObject({ action: "translate", reason: "dependent-of-changed" });
    expect(byPath["src/a.py"]).toMatchObject({ action: "translate", reason: "dependent-of-changed" });
    expect(byPath["src/d.py"]).toMatchObject({ action: "cached", reason: "unchanged" });
    expect(plan.counts).toEqual({ total: 4, translate: 3, cached: 1, copy: 0 });
    expect(t.invalidateDependents(["src/c.py"]))
      .toEqual(["src/a.py", "src/b.py", "src/c.py"]);

    const r = t.execute(chain("return 2"));
    expect(r.counts).toMatchObject({ translated: 3, cached: 1 });
    expect(String(r.files.find((f) => f.path === "src/c.ts")!.content)).toContain("return 2");
  });

  test("options or preset-version change invalidates despite same content", () => {
    const t = new IncrementalTranslator({ to: "ts" });
    t.execute(chain());
    const quiet = t.plan(chain(), { quietSemantics: true });
    expect(quiet.counts.translate).toBe(4);
    expect(quiet.entries.every((e) => e.reason === "options-or-preset-changed")).toBe(true);

    const bumped = t.plan(chain(), { presetVersion: { "lang/python": "2" } });
    expect(bumped.counts.translate).toBe(4);
  });

  test("cold cache with previous state retranslates as cache-miss", () => {
    const t = new IncrementalTranslator({ to: "ts" });
    const { state } = t.execute(chain());
    const plan = planIncremental(chain(), { to: "ts", previous: state });
    expect(plan.changed).toEqual([]);
    expect(plan.entries.every((e) => e.action === "translate" && e.reason === "cache-miss"))
      .toBe(true);
  });

  test("removed dependency invalidates its old dependents", () => {
    const t = new IncrementalTranslator({ to: "ts" });
    t.execute(chain());
    const withoutC = chain().filter((f) => f.path !== "src/c.py");
    const plan = t.plan(withoutC);
    expect(plan.removed).toEqual(["src/c.py"]);
    const byPath = Object.fromEntries(plan.entries.map((e) => [e.path, e]));
    expect(byPath["src/b.py"]!.action).toBe("translate");
    expect(byPath["src/a.py"]!.action).toBe("translate");
    expect(byPath["src/d.py"]!.action).toBe("cached");
  });

  test("copy bucket: unknown, binary and already-target pass through", () => {
    const r = executeIncremental([
      { path: "README.unknownext", content: "hi\n" },
      { path: "logo.bin", content: new Uint8Array([0, 1, 2]) },
      { path: "already.ts", content: "export const x = 1;\n" },
      { path: "add.py", content: PY_ADD },
    ], { to: "ts" });
    expect(r.counts).toMatchObject({ copied: 3, translated: 1, refused: 0 });
    expect(r.files.map((f) => f.path))
      .toEqual(["README.unknownext", "logo.bin", "already.ts", "add.ts"]);
  });

  test("refusal copies original, is not cached, retries next run", () => {
    const t = new IncrementalTranslator({ to: "ts" });
    const files = [{ path: "run.py", content: PY_EVAL }];
    const first = t.execute(files);
    expect(first.counts).toMatchObject({ refused: 1, translated: 0 });
    expect(first.files[0]).toEqual({ path: "run.py", content: PY_EVAL });
    expect(first.results[0]!.diagnostics.some((d) => d.severity === "error")).toBe(true);
    expect(t.cache.size).toBe(0);
    const second = t.execute(files);
    expect(second.results[0]!.status).toBe("refused");
  });
});

describe("modes", () => {
  test("mode is in the plan; dev maps lines, release does not by default", () => {
    const dev = executeIncremental(chain(), { to: "ts", mode: "interpret-dev" });
    expect(dev.plan.mode).toBe("interpret-dev");
    expect(dev.results[0]!.sourceMap?.schema).toBe("slop.sourcemap/1");

    const release = executeIncremental(chain(), { to: "ts", mode: "compile-release" });
    expect(release.plan.mode).toBe("compile-release");
    expect(release.mode).toBe("compile-release");
    expect(release.results[0]!.sourceMap).toBeUndefined();
    // mode is part of the key, so the two runs never share entries
    expect(dev.results[0]!.cacheKey).not.toBe(release.results[0]!.cacheKey);

    const releaseMapped = executeIncremental(chain(),
      { to: "ts", mode: "compile-release", sourceMap: true });
    expect(releaseMapped.results[0]!.sourceMap).toBeDefined();
  });

  test("refusal: dev reports and succeeds, release fails the run", () => {
    const files = [{ path: "run.py", content: PY_EVAL }];
    expect(executeIncremental(files, { to: "ts" }).ok).toBe(true);
    expect(executeIncremental(files, { to: "ts", mode: "compile-release" }).ok).toBe(false);
  });
});

describe("file API: translateText", () => {
  test("code, report, diagnostics and line map", () => {
    const r = translateText(PY_ADD, { from: "python", to: "ts", path: "add.py" });
    expect(r.ok).toBe(true);
    expect(r.from).toBe("lang/python");
    expect(r.to).toBe("lang/typescript");
    expect(r.outPath).toBe("add.ts");
    expect(r.code).toContain("export function add(a: number, b: number): number {");
    expect(r.irHash).toBeDefined();
    // semantics delta = warnings, no span fabricated for whole-file deltas
    expect(r.diagnostics.length).toBeGreaterThan(0);
    expect(r.diagnostics.every((d) => d.severity === "warning")).toBe(true);
    expect(r.diagnostics.every((d) => d.spanSource === "none" && !d.span)).toBe(true);

    const map = r.sourceMap!;
    expect(map.schema).toBe("slop.sourcemap/1");
    expect(map.source).toBe("add.py");
    expect(map.file).toBe("add.ts");
    expect(map.mappings).toHaveLength(r.code!.trimEnd().split("\n").length);
    expect(lookupOutputLine(map, 1)).toBe(1); // def add -> export function add
    expect(lookupOutputLine(map, 2)).toBe(2); // return a + b
    expect(map.mappings[0]!.kind).toBe("anchor");
  });

  test("refusal is data: error diagnostic with a located span", () => {
    const r = translateText(PY_EVAL, { from: "python", to: "ts", path: "run.py" });
    expect(r.ok).toBe(false);
    expect(r.code).toBeUndefined();
    const err = r.diagnostics.find((d) => d.severity === "error")!;
    expect(err.code).toBe("SLOP-LOSS-002");
    expect(err.construct).toBe("python/eval");
    expect(err.spanSource).toBe("located");
    expect(err.span).toMatchObject({ line: 2, column: 12, endColumn: 16 });
    expect(PY_EVAL.slice(err.span!.start, err.span!.end)).toBe("eval");
  });

  test("unknown language / undetectable source are diagnostics, not throws", () => {
    const bad = translateText(PY_ADD, { from: "python", to: "nope-lang" });
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics[0]!.code).toBe("SLOP-FILE-002");
    const noFrom = translateText(PY_ADD, { to: "ts" });
    expect(noFrom.ok).toBe(false);
    expect(noFrom.diagnostics[0]!.code).toBe("SLOP-FILE-003");
    // ...but a path supplies detection
    expect(translateText(PY_ADD, { to: "ts", path: "x/add.py" }).ok).toBe(true);
  });

  test("already-target returns input unchanged", () => {
    const r = translateText(PY_ADD, { from: "python", to: "python", path: "add.py" });
    expect(r).toMatchObject({ ok: true, alreadyTarget: true, code: PY_ADD });
  });

  test("buildLineMap: synthetic closers, unmapped lines stay null", () => {
    const map = buildLineMap("def f() -> int:\n    return 1\n",
      "export function f(): number {\n  return 1;\n}\n// generated banner zzz\n");
    expect(map.mappings.map((m) => m.inputLine)).toEqual([1, 2, 2, null]);
    expect(map.mappings[2]!.kind).toBe("synthetic");
    expect(map.mappings[3]!.kind).toBe("unmapped");
  });
});

describe("file API: translateFile", () => {
  test("reads, detects by extension, optionally writes", () => {
    const dir = tmp();
    const src = join(dir, "add.py");
    writeFileSync(src, PY_ADD);
    const r = translateFile(src, { to: "ts" });
    expect(r.ok).toBe(true);
    expect(r.outPath).toBe(join(dir, "add.ts"));
    expect(existsSync(join(dir, "add.ts"))).toBe(false); // no write by default

    const written = translateFile(src, { to: "ts", write: true });
    expect(written.ok).toBe(true);
    expect(readFileSync(join(dir, "add.ts"), "utf8")).toContain("export function add");
  });

  test("missing and binary files are diagnostics; input never clobbered", () => {
    const dir = tmp();
    const missing = translateFile(join(dir, "nope.py"), { to: "ts" });
    expect(missing.ok).toBe(false);
    expect(missing.diagnostics[0]!.code).toBe("SLOP-FILE-001");

    const bin = join(dir, "x.py");
    writeFileSync(bin, new Uint8Array([0x61, 0, 0x62]));
    const binary = translateFile(bin, { to: "ts" });
    expect(binary.ok).toBe(false);
    expect(binary.diagnostics[0]!.code).toBe("SLOP-FILE-005");

    const src = join(dir, "add.py");
    writeFileSync(src, PY_ADD);
    mkdirSync(join(dir, "sub"), { recursive: true });
    const clobber = translateFile(src, { to: "python", write: true });
    expect(clobber.ok).toBe(false);
    expect(clobber.diagnostics.some((d) => d.code === "SLOP-FILE-006")).toBe(true);
    expect(readFileSync(src, "utf8")).toBe(PY_ADD);
  });
});

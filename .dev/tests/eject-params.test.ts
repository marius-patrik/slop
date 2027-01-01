// Slice D: eject (standalone project + eject test), parameter manifest +
// dead-parameter detector, schema hash handshake.
// Run: bun test tests/eject-params.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertEjected, checkEject, ejectProject, ejectToDirectory, scanImports, EjectError,
} from "../../packages/kernel/src/eject";
import {
  assertNoDeadParams, collectIrParamUses, deadIrParams, defineParamManifest,
  detectDeadParams, extractConsumedParams, parseEnvValue, resolveParams,
  DeadParameterError, type ParamManifest,
} from "../../packages/kernel/src/params";
import {
  artifactHash, canonicalJson, checkCompatibility, handshake, irSemanticHash,
  negotiateVersion, offerFor, parseVersion, schemaFingerprint, semanticHash,
  SchemaMismatchError,
} from "../../packages/kernel/src/schema-hash";
import { translateTree } from "../../packages/kernel/src/project";
import { T, type Module } from "../../packages/kernel/src/ir";

const tmpRoots: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "slop-eject-"));
  tmpRoots.push(dir);
  return dir;
}
afterAll(() => { for (const d of tmpRoots) rmSync(d, { recursive: true, force: true }); });

const APP = [
  { path: "src/main.ts", content: `import { add } from "./util";\nconsole.log(add(1, 2));\n` },
  { path: "src/util.ts", content: `export function add(a: number, b: number): number { return a + b; }\n` },
];
const fileOf = (files: { path: string; content: string | Uint8Array }[], p: string) =>
  files.find((f) => f.path === p)?.content as string;

// ------------------------------------------------------------------- eject

describe("ejectProject", () => {
  test("emits standalone project: package.json/README/run.sh/manifest, no slop dep", () => {
    const { files, report } = ejectProject({
      files: APP, name: "My App!", manifest: { from: "lang/python", to: "lang/typescript" },
    });
    expect(report).toMatchObject({
      schema: "slop.eject/1", name: "my-app", version: "0.1.0",
      kind: "app", runtime: "bun", entry: "src/main.ts",
      from: "lang/python", to: "lang/typescript", undeclaredImports: [],
    });
    const pkg = JSON.parse(fileOf(files, "package.json"));
    expect(pkg).toMatchObject({
      name: "my-app", version: "0.1.0", type: "module", main: "src/main.ts",
      scripts: { start: "bun src/main.ts" },
    });
    expect(pkg.dependencies).toBeUndefined();
    expect(JSON.stringify(pkg)).not.toContain('"slop"');
    expect(fileOf(files, "run.sh")).toContain("exec bun src/main.ts");
    expect(fileOf(files, "README.md")).toContain("no slop runtime");
    expect(fileOf(files, "README.md")).toContain("lang/python");
    const manifest = JSON.parse(fileOf(files, "eject-manifest.json"));
    expect(manifest.schema).toBe("slop.eject/1");
    expect(manifest.files.map((f: { path: string }) => f.path)).toContain("src/main.ts");
    expect(report.check.ok).toBe(true);
    expect(assertEjected(files).ok).toBe(true);
  });

  test("deterministic: same input, byte-identical output", () => {
    const a = ejectProject({ files: APP, name: "app" });
    const b = ejectProject({ files: APP, name: "app" });
    expect(a.files).toEqual(b.files);
  });

  test("accepts a translateTree ProjectReport as manifest", () => {
    const { files, report } = translateTree(
      [{ path: "src/mod.py", content: "def add(a: int, b: int) -> int:\n    return a + b\n" }],
      { to: "ts" });
    const ejected = ejectProject({ files, manifest: report, name: "mod", kind: "library" });
    expect(ejected.report.to).toBe("lang/typescript");
    expect(fileOf(ejected.files, "README.md")).toContain("src/mod.ts");
    expect(fileOf(ejected.files, "README.md")).toContain("translated");
    expect(JSON.parse(fileOf(ejected.files, "package.json")).exports)
      .toEqual({ ".": "./src/mod.ts" });
  });

  test("refuses slop dependency, slop script, bad version, traversal, duplicates", () => {
    expect(() => ejectProject({ files: APP, dependencies: { slop: "^0.1.0" } }))
      .toThrow(/slop runtime dependency/);
    expect(() => ejectProject({ files: APP, scripts: { go: "slop translate x" } }))
      .toThrow(/invokes slop/);
    expect(() => ejectProject({ files: APP, version: "1.0" })).toThrow(EjectError);
    expect(() => ejectProject({ files: [{ path: "../evil.ts", content: "" }] }))
      .toThrow(/traversal/);
    expect(() => ejectProject({ files: [...APP, APP[0]] })).toThrow(/duplicate/);
  });

  test("refuses translated code that still imports slop (any form)", () => {
    for (const src of [
      `import { translate } from "slop";\n`,
      `import x from "slop/src/ir";\n`,
      `const s = require("@marius-patrik/slop");\n`,
      `const s = await import("slop");\n`,
      `export * from "slop";\n`,
    ]) {
      expect(() => ejectProject({
        files: [{ path: "src/main.ts", content: src }],
      })).toThrow(/still depends on slop/);
    }
    // commented-out import is not a dependency
    const ok = ejectProject({
      files: [{ path: "src/main.ts", content: `// import x from "slop";\nconsole.log(1);\n` }],
    });
    expect(ok.report.check.ok).toBe(true);
  });

  test("collision with generated paths refuses unless replace is explicit", () => {
    const files = [...APP, { path: "README.md", content: "# mine\n" }];
    expect(() => ejectProject({ files })).toThrow(/already contain README\.md/);
    const replaced = ejectProject({ files, onCollision: "replace" });
    expect(replaced.report.replaced).toEqual(["README.md"]);
    expect(fileOf(replaced.files, "README.md")).toContain("Standalone project");
  });

  test("no entry point refuses for app; library kind and explicit entry work", () => {
    const files = [
      { path: "src/a.ts", content: "export const a = 1;\n" },
      { path: "src/b.ts", content: "export const b = 2;\n" },
    ];
    expect(() => ejectProject({ files })).toThrow(/no entry point/);
    expect(ejectProject({ files, kind: "library", entry: "src/a.ts" }).report.entry)
      .toBe("src/a.ts");
    expect(() => ejectProject({ files, entry: "src/nope.ts" })).toThrow(/not in the translated/);
  });

  test("undeclared bare imports are reported, never version-guessed", () => {
    const { files, report } = ejectProject({
      files: [{ path: "src/main.ts", content: `import _ from "lodash";\nimport { readFileSync } from "node:fs";\n` }],
    });
    expect(report.undeclaredImports).toEqual([{ path: "src/main.ts", specifier: "lodash" }]);
    expect(JSON.parse(fileOf(files, "package.json")).dependencies).toBeUndefined();
    expect(report.check.ok).toBe(false);
    const declared = ejectProject({
      files: [{ path: "src/main.ts", content: `import _ from "lodash";\n` }],
      dependencies: { lodash: "^4.17.21" },
    });
    expect(declared.report.check.ok).toBe(true);
  });

  test("params: dead parameter refuses eject; consumed/waived pass, report kept", () => {
    const params: ParamManifest = {
      schema: "slop.params/1",
      params: [
        { name: "port", type: "number", default: 3000, env: "APP_PORT" },
        { name: "theme", type: "string", default: "dark" },
      ],
    };
    const files = [{ path: "src/main.ts", content: `const port = process.env.APP_PORT;\n` }];
    expect(() => ejectProject({ files, params })).toThrow(DeadParameterError);
    const waived = ejectProject({ files, params, allowDeadParams: true });
    expect(waived.report.paramReport?.dead.map((d) => d.name)).toEqual(["theme"]);
    const explicit = ejectProject({ files, params, consumedParams: ["theme"] });
    expect(explicit.report.paramReport?.ok).toBe(true);
    expect(fileOf(explicit.files, "README.md")).toContain("`port`");
  });

  test("schema fingerprint pinned in manifest + README, verifiable", () => {
    const schema = { type: "object", required: ["id"], properties: { id: { type: "string" } } };
    const { files, report } = ejectProject({
      files: APP, schema, schemaVersion: "2.1.0",
    });
    expect(report.schemaFingerprint?.semanticHash).toBe(semanticHash(schema));
    expect(assertEjected(files, { expectedSchemaHash: semanticHash(schema) }).ok).toBe(true);
    expect(checkEject(files, { expectedSchemaHash: semanticHash({ other: 1 }) }).ok).toBe(false);
  });

  test("ejectToDirectory writes tree; non-empty target refused without force", () => {
    const dir = join(tmp(), "out");
    const { written } = ejectToDirectory(dir, { files: APP, name: "app" });
    expect(written).toContain("package.json");
    expect(existsSync(join(dir, "run.sh"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name).toBe("app");
    expect(() => ejectToDirectory(dir, { files: APP })).toThrow(/not empty/);
    expect(ejectToDirectory(dir, { files: APP }, { force: true }).written.length)
      .toBeGreaterThan(0);
  });
});

describe("checkEject (eject test)", () => {
  test("catches drift, dangling relative imports, missing files, python/rust/go slop", () => {
    const { files } = ejectProject({ files: APP, name: "app" });
    const drifted = files.map((f) =>
      f.path === "src/util.ts" ? { ...f, content: "export const x = 1;\n" } : f);
    const drift = checkEject(drifted);
    expect(drift.ok).toBe(false);
    expect(drift.issues.some((i) => i.message.includes("drift"))).toBe(true);

    const dangling = checkEject([
      ...files.filter((f) => f.path !== "src/util.ts"),
    ]);
    expect(dangling.issues.some((i) => i.message.includes("does not resolve"))).toBe(true);

    expect(checkEject(APP).issues.map((i) => i.message).join(" "))
      .toContain("missing generated file package.json");

    for (const [path, content] of [
      ["main.py", "import slop\n"],
      ["src/lib.rs", "use slop::ir::Module;\n"],
      ["main.go", `import "github.com/marius-patrik/slop"\n`],
    ] as const) {
      const refs = scanImports([{ path, content }]);
      expect(refs.length).toBeGreaterThan(0);
      const check = checkEject([...files, { path, content }]);
      expect(check.issues.some((i) => i.message.includes("imports slop"))).toBe(true);
    }
  });

  test("relative import escaping the tree fails; .js -> .ts sibling resolves", () => {
    const { files } = ejectProject({
      files: [
        { path: "src/main.ts", content: `import { add } from "./util.js";\n` },
        { path: "src/util.ts", content: "export const add = (a: number, b: number) => a + b;\n" },
      ],
    });
    expect(checkEject(files).ok).toBe(true);
    const escaping = checkEject([
      ...files,
      { path: "src/evil.ts", content: `import x from "../../secret";\n` },
    ]);
    expect(escaping.ok).toBe(false);
  });
});

// ------------------------------------------------------------------ params

const MANIFEST: ParamManifest = {
  schema: "slop.params/1", name: "app",
  exposedSurfaces: ["cli", "api"],
  params: [
    { name: "port", type: "number", default: 3000, env: "APP_PORT" },
    { name: "host", type: "string", required: true, aliases: ["hostname"] },
    { name: "mode", type: "enum", values: ["dev", "prod"], default: "dev" },
    { name: "tuiTheme", type: "string", default: "dark", surfaces: ["tui"] },
    { name: "unused", type: "boolean", default: false },
  ],
};

describe("parameter manifest", () => {
  test("validation: duplicates, alias collisions, enum, required+default, env", () => {
    expect(() => defineParamManifest(MANIFEST)).not.toThrow();
    const bad = (params: ParamManifest["params"]) =>
      () => defineParamManifest({ schema: "slop.params/1", params });
    expect(bad([{ name: "a" }, { name: "a" }])).toThrow(/already declared/);
    expect(bad([{ name: "a", aliases: ["b"] }, { name: "b" }])).toThrow(/already declared/);
    expect(bad([{ name: "m", type: "enum" }])).toThrow(/requires non-empty values/);
    expect(bad([{ name: "m", type: "enum", values: ["x"], default: "y" }]))
      .toThrow(/not one of values/);
    expect(bad([{ name: "r", required: true, default: 1 }])).toThrow(/must not also/);
    expect(bad([{ name: "e", env: "lower" }])).toThrow(/SCREAMING_SNAKE/);
    expect(bad([{ name: "s", surfaces: [] }])).toThrow(/observable nowhere/);
    expect(bad([{ name: "n", type: "number", default: "x" }])).toThrow(/finite number/);
  });

  test("dead detector: never-consumed, unexposed-surface-only, unknown, aliases", () => {
    const report = detectDeadParams(MANIFEST, ["port", "hostname", "mode", "tuiTheme", "typo"]);
    expect(report.ok).toBe(false);
    expect(report.alive).toEqual(["port", "host", "mode"]);
    expect(report.dead).toEqual([
      expect.objectContaining({ name: "tuiTheme", reason: "unexposed-surface-only" }),
      expect.objectContaining({ name: "unused", reason: "never-consumed" }),
    ]);
    expect(report.unknownConsumed).toEqual([{ name: "typo", by: undefined }]);
    expect(report.aliasUses).toEqual({ host: ["hostname"] });
    expect(report.counts).toEqual({ declared: 5, alive: 3, dead: 2, unknownConsumed: 1 });
    expect(() => assertNoDeadParams(MANIFEST, ["port"])).toThrow(DeadParameterError);
    // exposing the tui surface resurrects tuiTheme
    const withTui = detectDeadParams(MANIFEST,
      ["port", "host", "mode", "tuiTheme", "unused"],
      { exposedSurfaces: ["cli", "api", "tui"] });
    expect(withTui.ok).toBe(true);
  });

  test("extractConsumedParams scans word/env/template mentions with provenance", () => {
    const uses = extractConsumedParams([
      { path: "a.ts", content: "const p = process.env.APP_PORT; const h = config.host;\n" },
      { path: "b.md", content: "mode is {{mode}}\n" },
    ], MANIFEST);
    expect(uses).toContainEqual({ name: "port", by: "a.ts" });
    expect(uses).toContainEqual({ name: "host", by: "a.ts" });
    expect(uses).toContainEqual({ name: "mode", by: "b.md" });
    expect(uses.map((u) => u.name)).not.toContain("unused");
  });

  test("resolveParams: defaults, required, unknown keys, aliases, types", () => {
    expect(resolveParams(MANIFEST, { hostname: "localhost" }))
      .toEqual({ port: 3000, host: "localhost", mode: "dev", tuiTheme: "dark", unused: false });
    expect(() => resolveParams(MANIFEST, {})).toThrow(/required parameter "host"/);
    expect(() => resolveParams(MANIFEST, { host: "x", prot: 1 })).toThrow(/unknown parameter "prot"/);
    expect(() => resolveParams(MANIFEST, { host: "x", port: "3000" })).toThrow(/finite number/);
    expect(() => resolveParams(MANIFEST, { host: "x", hostname: "y" })).toThrow(/supplied twice/);
    expect(() => resolveParams(MANIFEST, { host: "x", mode: "stage" })).toThrow(/one of/);
  });

  test("parseEnvValue parses strictly per type", () => {
    expect(parseEnvValue({ name: "port", type: "number", env: "APP_PORT" }, "8080")).toBe(8080);
    expect(() => parseEnvValue({ name: "port", type: "number" }, "abc")).toThrow(/not a finite/);
    expect(parseEnvValue({ name: "flag", type: "boolean" }, "yes")).toBe(true);
    expect(() => parseEnvValue({ name: "flag", type: "boolean" }, "maybe")).toThrow(/not a boolean/);
    expect(parseEnvValue({ name: "tags", type: "string[]" }, "a, b")).toEqual(["a", "b"]);
    expect(parseEnvValue({ name: "mode", type: "enum", values: ["dev", "prod"] }, "prod")).toBe("prod");
  });

  test("IR fn params: dead, closure capture counts, shadowing does not", () => {
    const mod: Module = {
      decls: [
        { kind: "fn", name: "add", params: [{ name: "a", type: T.int }, { name: "b", type: T.int }],
          ret: T.int,
          body: [{ kind: "return", value: { kind: "binary", op: "+", left: { kind: "name", name: "a" }, right: { kind: "name", name: "b" } } }] },
        { kind: "fn", name: "shadowed", params: [{ name: "x" }],
          body: [
            { kind: "let", name: "x", mutable: false, init: { kind: "int", value: 1 } },
            { kind: "return", value: { kind: "name", name: "x" } },
          ] },
        { kind: "fn", name: "captures", params: [{ name: "n" }, { name: "dead" }],
          body: [{ kind: "return", value: { kind: "lambda", params: [{ name: "m" }],
            body: { kind: "binary", op: "+", left: { kind: "name", name: "n" }, right: { kind: "name", name: "m" } } } }] },
        { kind: "fn", name: "lambdaShadow", params: [{ name: "v" }],
          body: [{ kind: "return", value: { kind: "lambda", params: [{ name: "v" }],
            body: { kind: "name", name: "v" } } }] },
      ],
    };
    expect(collectIrParamUses(mod)).toEqual([
      { fn: "add", declared: ["a", "b"], used: ["a", "b"], dead: [] },
      { fn: "shadowed", declared: ["x"], used: [], dead: ["x"] },
      { fn: "captures", declared: ["n", "dead"], used: ["n"], dead: ["dead"] },
      { fn: "lambdaShadow", declared: ["v"], used: [], dead: ["v"] },
    ]);
    expect(deadIrParams(mod)).toEqual([
      { fn: "shadowed", param: "x" }, { fn: "captures", param: "dead" },
      { fn: "lambdaShadow", param: "v" },
    ]);
  });
});

// ------------------------------------------------------------- schema hash

describe("schema hash", () => {
  const schema = {
    type: "object", description: "a user", required: ["id", "name"],
    properties: { id: { type: "string" }, name: { type: "string", description: "display" } },
  };

  test("canonical JSON: key order irrelevant, lossy values refused", () => {
    expect(canonicalJson({ b: 1, a: [true, null] })).toBe('{"a":[true,null],"b":1}');
    expect(canonicalJson({ a: undefined, b: -0 })).toBe('{"b":0}');
    expect(() => canonicalJson({ x: Number.NaN })).toThrow(/non-finite/);
    expect(() => canonicalJson([undefined])).toThrow(/undefined/);
    const circ: Record<string, unknown> = {}; circ.self = circ;
    expect(() => canonicalJson(circ)).toThrow(/circular/);
    expect(() => canonicalJson({ f: () => 1 })).toThrow(/unsupported/);
  });

  test("semantic ignores docs/span/set order; artifact does not", () => {
    const reworded = {
      properties: { name: { description: "renamed doc", type: "string" }, id: { type: "string" } },
      required: ["name", "id", "id"], description: "other", type: "object",
      span: { start: 0, end: 9, line: 1 },
    };
    expect(semanticHash(reworded)).toBe(semanticHash(schema));
    expect(artifactHash(reworded)).not.toBe(artifactHash(schema));
    const changed = { ...schema, required: ["id"] };
    expect(semanticHash(changed)).not.toBe(semanticHash(schema));
    const fp = schemaFingerprint(schema, "1.2.0");
    expect(fp).toMatchObject({ schema: "slop.schema-hash/1", algorithm: "sha256", version: "1.2.0" });
    expect(fp.semanticHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test("IR semantic hash ignores spans", () => {
    const a: Module = { decls: [{ kind: "const", name: "X", value: { kind: "int", value: 1, span: { start: 0, end: 1, line: 1 } } }] };
    const b: Module = { decls: [{ kind: "const", name: "X", value: { kind: "int", value: 1, span: { start: 5, end: 6, line: 9 } } }] };
    expect(irSemanticHash(a)).toBe(irSemanticHash(b));
  });

  test("version parse + negotiation picks highest common, disjoint = none", () => {
    expect(parseVersion("2")).toEqual({ major: 2, minor: 0, patch: 0, raw: "2" });
    expect(() => parseVersion("v2")).toThrow(/bad version/);
    expect(negotiateVersion(["1.0.0", "2.1.0", "2.0.0"], ["2.0.0", "2.1.0", "3.0.0"]))
      .toBe("2.1.0");
    expect(negotiateVersion(["1.0.0"], ["2.0.0"])).toBeUndefined();
  });

  test("handshake: exact, artifact drift, mismatch refusal naming both hashes", () => {
    const server = offerFor(schema, ["1.0.0", "2.0.0"], { name: "daemon" });
    const exact = handshake(offerFor(schema, ["2.0.0"], { name: "panel" }), server);
    expect(exact).toMatchObject({ compatible: true, status: "exact", negotiatedVersion: "2.0.0" });

    const drifted = offerFor({ ...schema, description: "reworded" }, ["2.0.0"]);
    const drift = handshake(drifted, server);
    expect(drift.status).toBe("compatible");
    expect(drift.reasons.join(" ")).toContain("artifact drift");

    const stale = offerFor({ ...schema, required: ["id"] }, ["2.0.0"], { name: "panel" });
    const refused = checkCompatibility(stale, server);
    expect(refused).toMatchObject({ compatible: false, status: "incompatible" });
    expect(refused.reasons.join(" ")).toContain(stale.semanticHash);
    expect(refused.reasons.join(" ")).toContain(server.semanticHash);
    expect(() => handshake(stale, server)).toThrow(SchemaMismatchError);
    expect(() => handshake(stale, server)).toThrow(/panel -> daemon/);

    // declared compat alias is the only way a different semantic hash passes
    const aliasServer = { ...server, acceptedSemanticHashes: [stale.semanticHash] };
    expect(handshake(stale, aliasServer).status).toBe("compatible");
  });

  test("handshake: no common version refuses even with matching hash", () => {
    const client = offerFor(schema, ["1.0.0"]);
    const server = offerFor(schema, ["2.0.0"]);
    const result = checkCompatibility(client, server);
    expect(result.compatible).toBe(false);
    expect(result.reasons.join(" ")).toContain("no common version");
    expect(() => checkCompatibility({ versions: ["1"], semanticHash: "bogus" }, server))
      .toThrow(/not "sha256:/);
  });
});

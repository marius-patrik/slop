// CLI wiring + index exports: every megacook module reachable from
// src/index.ts (collisions aliased, never silently dropped) and from a
// CLI subcommand.
// Run: bun test tests/cli-index.test.ts
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";

// Each CLI spawn imports every preset (~0.5s); a test makes several.
setDefaultTimeout(60_000);
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as api from "../../packages/kernel/src/index";
import type {
  Diagnostic, EjectImportRef, ImportRef, IncrementalImportRef,
  PresetDiagnostic,
} from "../../packages/kernel/src/index";

const CLI = join(import.meta.dir, "..", "..", "packages", "kernel", "src", "cli.ts");
function run(args: string[], stdin?: string) {
  const p = Bun.spawnSync(["bun", CLI, ...args],
    stdin === undefined ? {} : { stdin: new TextEncoder().encode(stdin) });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

const tmpRoots: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "slop-cli-index-"));
  tmpRoots.push(dir);
  return dir;
}
afterAll(() => { for (const d of tmpRoots) rmSync(d, { recursive: true, force: true }); });

describe("index exports", () => {
  test("every megacook module is reachable from src/index.ts", () => {
    const need = [
      // preset-registry / lsp-bootstrap
      "PresetRegistry", "presetRegistry", "packageFromLanguagePreset",
      "presetGapReport", "satisfiesRange", "bootstrapFromLsp",
      "parseLspHarvestJson", "confirmProposals",
      // stitch
      "planStitch", "tryPlanStitch", "capabilityMatrix", "manifestJson",
      // loss-algebra / verify-tiers
      "tierJoin", "mergeReports", "composeChain", "checkBudget",
      "explainReport", "runVerifyTiers", "modelCheckStub",
      // eject / params / schema-hash
      "ejectProject", "ejectToDirectory", "checkEject", "scanImports",
      "validateParamManifest", "detectDeadParams", "extractConsumedParams",
      "schemaFingerprint", "semanticHash", "handshake",
      // incremental / file-api
      "IncrementalTranslator", "TranslationCache", "executeIncremental",
      "buildDependencyGraph", "translateFile", "translateText",
      "diagnosticsFromReport",
    ] as const;
    for (const name of need) expect(api[name], name).toBeDefined();
  });

  test("Diagnostic/ImportRef collisions resolve to distinct aliased types", () => {
    // Canonical Diagnostic is file-api's (severity/spanSource required);
    // preset-registry's is PresetDiagnostic.
    const diag: Diagnostic = {
      severity: "warning", code: "SLOP-LOSS-001", message: "m",
      spanSource: "none",
    };
    const presetDiag: PresetDiagnostic = {
      code: "SLOP-REG-001", message: "m", preset: "lang/toy",
    };
    // Canonical ImportRef is incremental's (via required); eject's is
    // EjectImportRef (path/kind required).
    const imp: ImportRef = { specifier: "./util", via: "scan" };
    const incrImp: IncrementalImportRef = imp;
    const ejectImp: EjectImportRef = {
      path: "src/main.ts", specifier: "./util", kind: "import",
    };
    expect([diag.code, presetDiag.preset, incrImp.via, ejectImp.kind])
      .toEqual(["SLOP-LOSS-001", "lang/toy", "scan", "import"]);
  });

  test("seeded registry: every built-in preset packages + registers", () => {
    const registry = new api.PresetRegistry();
    for (const preset of api.listPresets())
      registry.register(
        api.packageFromLanguagePreset(preset, { version: "0.1.0" }),
        { allowSharedExtension: true });
    expect(registry.list().length).toBe(api.listPresets().length);
    expect(registry.get("lang/rust").id).toBe("lang/rust"); // println! key
    expect(registry.get("racket").id).toBe("lang/racket"); // number->string
  });
});

describe("cli: presets / lsp-bootstrap / stitch", () => {
  test("presets lists packages; ref resolves; unknown ref exits 1", () => {
    const all = run(["presets"]);
    expect(all.code).toBe(0);
    expect(all.out).toContain("lang/python@0.1.0");
    const one = run(["presets", "python", "--json"]);
    expect(one.code).toBe(0);
    const pkg = JSON.parse(one.out);
    expect(pkg.pin).toBe("lang/python@0.1.0");
    expect(pkg.hash).toMatch(/^[0-9a-f]{8}$/);
    expect(run(["presets", "lang/nope"]).code).toBe(1);
  });

  test("lsp-bootstrap prints unconfirmed proposals, --out writes P0 draft", () => {
    const dir = tmp();
    const harvest = join(dir, "harvest.json");
    writeFileSync(harvest, JSON.stringify({
      language: { name: "Toy", extensions: ["toy"] },
      initializeResult: { capabilities: { hoverProvider: true } },
      documentSymbols: [{ name: "add", kind: 12 }],
    }));
    const draft = join(dir, "draft.json");
    const r = run(["lsp-bootstrap", harvest, "--out", draft]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("lang/toy");
    expect(r.out).toContain("unconfirmed");
    const pkg = JSON.parse(readFileSync(draft, "utf8"));
    expect(pkg.schema).toBe("slop.preset-package/1");
    expect(pkg.conformance).toBe("P0");
    const viaStdin = run(["lsp-bootstrap", "-", "--json"],
      readFileSync(harvest, "utf8"));
    expect(JSON.parse(viaStdin.out).honesty.confirmed).toBe(false);
  });

  test("stitch plans seams, --capabilities, --manifest, refusal exits 2", () => {
    const dir = tmp();
    const app = join(dir, "app.json");
    writeFileSync(app, JSON.stringify({
      name: "demo",
      modules: [
        { id: "web", lang: "typescript", exports: [{ name: "page", params: [] }] },
        { id: "ml", lang: "python", exports: [{ name: "predict", params: [] }] },
      ],
    }));
    const r = run(["stitch", app]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("web -> ml  sidecar-process");
    expect(JSON.parse(run(["stitch", app, "--manifest"]).out).schema)
      .toBe("slop.stitch.manifest/1");
    const caps = run(["stitch", "--capabilities", "--json"]);
    expect(JSON.parse(caps.out).schema).toBe("slop.stitch.capabilities/1");
    const empty = join(dir, "empty.json");
    writeFileSync(empty, JSON.stringify({ name: "x", modules: [] }));
    expect(run(["stitch", empty]).code).toBe(2);
    expect(run(["stitch", empty, "--allow-lossy"]).code).toBe(0);
  });
});

describe("cli: loss / verify-tiers / schema-hash", () => {
  const report = (tier: string, refused = false) => JSON.stringify({
    schema: "slop.loss/1", source: "lang/python", target: "lang/typescript",
    tier, refused,
    entries: [{ code: "SLOP-LOSS-001", tier, construct: "python/eval", message: "bridged" }],
  });

  test("loss merges, explains, budget + refused exit 2, bad input exits 1", () => {
    const dir = tmp();
    const a = join(dir, "a.json"), b = join(dir, "b.json");
    writeFileSync(a, report("T1"));
    writeFileSync(b, report("T1"));
    const merged = run(["loss", a, b]);
    expect(merged.code).toBe(0);
    expect(JSON.parse(merged.out).entries).toHaveLength(1); // deduped
    expect(run(["loss", a, "--explain"]).out).toContain("python/eval");
    expect(run(["loss", a, "--budget-max-tier", "T0"]).code).toBe(2);
    expect(run(["loss", a, "--budget-max-entries", "0"]).code).toBe(2);
    expect(run(["loss", a, "--budget-max-tier", "T1"]).code).toBe(0);
    writeFileSync(b, report("T2", true));
    expect(run(["loss", b]).code).toBe(2);
    writeFileSync(b, "{}");
    expect(run(["loss", b]).code).toBe(1);
    // compose: chain endpoints must match (python->ts then ts->rust)
    writeFileSync(b, JSON.stringify({
      schema: "slop.loss/1", source: "lang/typescript", target: "lang/rust",
      tier: "T0", refused: false, entries: [],
    }));
    const composed = run(["loss", a, b, "--compose"]);
    expect(composed.code).toBe(0);
    expect(JSON.parse(composed.out).target).toBe("lang/rust");
  });

  test("verify-tiers reports evidence; incomplete exits 4, refused 2", () => {
    const dir = tmp();
    const src = join(dir, "add.py");
    writeFileSync(src, "def add(a: int, b: int) -> int:\n    return a + b\n\nprint(add(1, 2))\n");
    const r = run(["verify-tiers", "--from", "python", "--to", "typescript",
      src, "--up-to", "V1", "--json"]);
    // V1 (type/lint) is honestly skipped for TS -> incomplete, never a pass.
    expect(r.code).toBe(4);
    const result = JSON.parse(r.out);
    expect(result.schema).toBe("slop.verify-tiers/1");
    expect(result.evidence.map((e: { tier: string }) => e.tier)).toEqual(["V0", "V1"]);
    writeFileSync(src, "print(eval('1'))\n");
    expect(run(["verify-tiers", "--from", "python", "--to", "typescript", src]).code).toBe(2);
    expect(run(["verify-tiers", "--to", "typescript", src, "--up-to", "V9"]).code).toBe(1);
  });

  test("schema-hash fingerprints; --expect-hash mismatch exits 2", () => {
    const dir = tmp();
    const v = join(dir, "v.json");
    writeFileSync(v, JSON.stringify({ a: 1, description: "x" }));
    const r = run(["schema-hash", v, "--version", "1.0.0"]);
    expect(r.code).toBe(0);
    const fp = JSON.parse(r.out);
    expect(fp.schema).toBe("slop.schema-hash/1");
    expect(fp.semanticHash).toStartWith("sha256:");
    expect(run(["schema-hash", v, "--expect-hash", fp.semanticHash]).code).toBe(0);
    expect(run(["schema-hash", v, "--expect-hash", "sha256:deadbeef"]).code).toBe(2);
  });
});

describe("cli: eject / params / incremental / file", () => {
  function project(): string {
    const dir = tmp();
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "main.ts"),
      'import { add } from "./util";\nconsole.log(add(1, 2));\n');
    writeFileSync(join(dir, "src", "util.ts"),
      "export function add(a: number, b: number): number { return a + b; }\n");
    writeFileSync(join(dir, "src", "add.py"),
      "def add(a: int, b: int) -> int:\n    return a + b\n");
    return dir;
  }

  test("eject writes standalone tree; --check passes it, fails raw tree", () => {
    const dir = project();
    const out = join(dir, "..", `ejected-${Date.now()}`);
    const r = run(["eject", dir, "--out", out, "--name", "demo"]);
    expect(r.code).toBe(0);
    expect(existsSync(join(out, "package.json"))).toBe(true);
    expect(existsSync(join(out, "eject-manifest.json"))).toBe(true);
    expect(run(["eject", "--check", out]).code).toBe(0);
    expect(run(["eject", "--check", dir]).code).toBe(2);
    expect(run(["eject", dir]).code).toBe(1); // --out required
  });

  test("params: dead param exits 2, clean manifest exits 0, invalid exits 2", () => {
    const dir = project();
    writeFileSync(join(dir, "src", "app.ts"), "const t = params.theme;\n");
    const manifest = join(dir, "manifest.json");
    writeFileSync(manifest, JSON.stringify({
      schema: "slop.params/1",
      params: [
        { name: "theme", type: "string", default: "dark" },
        { name: "unusedKnob", type: "boolean", default: false },
      ],
    }));
    const r = run(["params", manifest, "--src", join(dir, "src")]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("dead unusedKnob");
    writeFileSync(manifest, JSON.stringify({
      schema: "slop.params/1",
      params: [{ name: "theme", type: "string", default: "dark" }],
    }));
    expect(run(["params", manifest, "--src", join(dir, "src")]).code).toBe(0);
    writeFileSync(manifest, JSON.stringify({ schema: "nope", params: [] }));
    expect(run(["params", manifest, "--src", join(dir, "src")]).code).toBe(2);
  });

  test("incremental translates, second run hits the persisted cache", () => {
    const dir = project();
    const out = join(dir, "..", `incr-${Date.now()}`);
    const cache = join(dir, "cache.json");
    const first = run(["incremental", "--to", "typescript", dir,
      "--out", out, "--cache", cache]);
    expect(first.code).toBe(0);
    expect(first.err).toContain("1 translated");
    expect(existsSync(join(out, "src", "add.ts"))).toBe(true);
    expect(JSON.parse(readFileSync(cache, "utf8")).schema).toBe("slop.cache/1");
    const second = run(["incremental", "--to", "typescript", dir,
      "--out", out, "--cache", cache]);
    expect(second.code).toBe(0);
    expect(second.err).toContain("1 cached");
  });

  test("file translates one file; refused exits 2; --json has diagnostics", () => {
    const dir = project();
    const r = run(["file", "--to", "typescript", join(dir, "src", "add.py")]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("function add");
    const j = run(["file", "--to", "typescript",
      join(dir, "src", "add.py"), "--json"]);
    const result = JSON.parse(j.out);
    expect(result.ok).toBe(true);
    expect(result.from).toBe("lang/python");
    expect(Array.isArray(result.diagnostics)).toBe(true);
    const bad = join(dir, "bad.py");
    writeFileSync(bad, "print(eval('1'))\n");
    expect(run(["file", "--to", "typescript", bad]).code).toBe(2);
    expect(run(["file", "--to", "typescript", join(dir, "nope.py")]).code).toBe(1);
  });

  test("help lists every subcommand; unknown command exits 1", () => {
    const help = run(["--help"]);
    expect(help.code).toBe(0);
    for (const cmd of ["presets", "lsp-bootstrap", "stitch", "loss",
      "verify-tiers", "eject", "params", "schema-hash", "incremental", "file"])
      expect(help.out).toContain(`cli.ts ${cmd}`);
    expect(run(["frobnicate"]).code).toBe(1);
  });
});

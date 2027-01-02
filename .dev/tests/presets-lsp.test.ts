import { describe, expect, test } from "bun:test";
import {
  PresetRegistry, PresetCompileError, packageFromLanguagePreset, presetGapReport,
  satisfiesRange, type PresetPackage,
} from "../../packages/kernel/src/preset-registry";
import {
  addLanguageViaLsp, bootstrapFromLsp, buildLanguageSpec, confirmProposals,
  createDefinitionLspServer, decodeSemanticTokens, definitionLspTransport,
  harvestViaSpawner, harvestViaTransport, materializeSpecPreset,
  parseLspHarvestJson, presetFromDefinition, registerHarvestDraft,
  serveDefinitionLsp, type LspHarvestInput, type LspTransport,
} from "../../packages/kernel/src/lsp-bootstrap";
import {
  definitionCoverage, emitPresetFromDefinition, emitTemplate, isDraft,
  packageFromDefinition, specFromDefinition, validateDefinition,
} from "../../packages/kernel/src/preset-definition";
import { quireDefinition } from "../../packages/kernel/src/preset-definitions";
import type { Semantics } from "../../packages/kernel/src/preset";
import {
  createIrLspServer, frameMessage, LspFrameParser, serveIrLsp,
} from "../../packages/kernel/src/lsp-client";
import { EXPR_TAGS, STMT_TAGS } from "../../packages/kernel/src/ir";

const SEM: Semantics = {
  intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
  null: "option", string: "utf8", async: "future", memory: "rc",
};

const pkg = (over: Partial<PresetPackage>): PresetPackage => ({
  schema: "slop.preset-package/1", id: "lang/toy", name: "Toy", version: "1.0.0",
  kind: "language", extensions: ["toy"], semantics: SEM, conformance: "P1",
  mappings: [{ key: "decl/fn", target: "ir:fn", tier: "T0" }],
  ...over,
});

describe("preset registry: register/list/get/pin", () => {
  test("register, get by id/name/extension, list filtered", () => {
    const r = new PresetRegistry();
    r.register(pkg({}));
    r.register(pkg({ id: "mixin/async-await", name: "AsyncAwait", kind: "mixin",
      extensions: [], semantics: { async: "promise" }, conformance: "P2" }));
    expect(r.get("lang/toy").version).toBe("1.0.0");
    expect(r.get("toy").id).toBe("lang/toy");
    expect(r.get("Toy").id).toBe("lang/toy");
    expect(r.list().map((p) => p.id)).toEqual(["lang/toy", "mixin/async-await"]);
    expect(r.list({ kind: "mixin" })).toHaveLength(1);
    expect(r.list({ minConformance: "P2" }).map((p) => p.id)).toEqual(["mixin/async-await"]);
    expect(r.pin("lang/toy").pin).toBe("lang/toy@1.0.0");
    expect(r.pin("lang/toy").hash).toMatch(/^[0-9a-f]{8}$/);
  });

  test("version pin + ranges pick highest satisfying", () => {
    const r = new PresetRegistry();
    for (const version of ["1.0.0", "1.2.0", "1.2.1", "2.0.0-beta.1", "2.0.0"])
      r.register(pkg({ version }));
    expect(r.versions("lang/toy")).toEqual(["1.0.0", "1.2.0", "1.2.1", "2.0.0-beta.1", "2.0.0"]);
    expect(r.get("lang/toy@1.2.0").version).toBe("1.2.0"); // exact pin
    expect(r.get("lang/toy@^1.0.0").version).toBe("1.2.1");
    expect(r.get("lang/toy@~1.2.0").version).toBe("1.2.1");
    expect(r.get("lang/toy@>=1.0.0 <1.2.1").version).toBe("1.2.0");
    expect(r.get("lang/toy@1.x").version).toBe("1.2.1");
    expect(r.get("lang/toy").version).toBe("2.0.0");
    expect(() => r.get("lang/toy@^3.0.0")).toThrow(/no version of lang\/toy satisfies/);
    expect(satisfiesRange("0.2.5", "^0.2.0")).toBe(true);
    expect(satisfiesRange("0.3.0", "^0.2.0")).toBe(false);
  });

  test("identical re-register idempotent; rewritten pin refused", () => {
    const r = new PresetRegistry();
    r.register(pkg({}));
    expect(() => r.register(pkg({}))).not.toThrow();
    expect(() => r.register(pkg({ description: "changed" })))
      .toThrow(/SLOP-REG-002.*already registered with different content/s);
  });

  test("extension collision names both sides", () => {
    const r = new PresetRegistry();
    r.register(pkg({}));
    expect(() => r.register(pkg({ id: "lang/other", name: "Other" })))
      .toThrow(/extension "\.toy" already claimed by lang\/toy@1\.0\.0/);
    expect(() => r.register(pkg({ id: "lang/other", name: "Other" }),
      { allowSharedExtension: true })).not.toThrow();
    expect(() => r.get("toy")).toThrow(/ambiguous/);
  });

  test("validation: undeclared semantics, bad id/version/tier, duplicate key", () => {
    const r = new PresetRegistry();
    expect(() => r.register(pkg({ semantics: { async: "future" } })))
      .toThrow(/SLOP-REG-005.*undeclared semantics/s);
    expect(() => r.register(pkg({ id: "Toy" }))).toThrow(/bad preset id/);
    expect(() => r.register(pkg({ version: "1.0" }))).toThrow(/not semver/);
    expect(() => r.register(pkg({ mappings: [
      { key: "decl/fn", target: "ir:fn", tier: "T0" },
      { key: "decl/fn", target: "ir:other", tier: "T1" },
    ] }))).toThrow(/duplicate mapping key/);
    // draft registration is the explicit escape hatch
    const draft = r.registerDraft(pkg({ semantics: {}, draft: true }));
    expect(draft.draft).toBe(true);
  });

  test("unknown preset error lists known ids", () => {
    const r = new PresetRegistry();
    r.register(pkg({}));
    expect(() => r.get("lang/nope")).toThrow(/unknown preset.*lang\/toy/s);
    expect(r.has("lang/toy")).toBe(true);
    expect(r.has("lang/nope")).toBe(false);
  });
});

describe("preset composition", () => {
  const seeded = () => {
    const r = new PresetRegistry();
    r.register(pkg({ id: "lang/base", name: "Base", extensions: ["base"], conformance: "P2",
      mappings: [
        { key: "decl/fn", target: "ir:fn", tier: "T0" },
        { key: "stmt/let", target: "ir:let", tier: "T2" },
      ], liftCalls: { "console.log": "print" } }));
    r.register(pkg({ id: "mixin/jsx", name: "Jsx", kind: "mixin", extensions: [],
      semantics: {}, conformance: "P1",
      mappings: [{ key: "expr/jsx", target: "ir:jsx", tier: "T1" }] }));
    r.register(pkg({ id: "mixin/conflicting", name: "Conflicting", kind: "mixin", extensions: [],
      semantics: {}, mappings: [{ key: "expr/jsx", target: "ir:other", tier: "T1" }] }));
    return r;
  };

  test("extends inherits, own entry overrides, provenance + constituents tracked", () => {
    const r = seeded();
    const resolved = r.compose(pkg({ id: "lang/dialect", name: "Dialect", extensions: ["dia"],
      extends: "lang/base@^1.0.0", mixins: ["mixin/jsx"], conformance: "P3",
      mappings: [{ key: "decl/fn", target: "ir:fn-dialect", tier: "T1" }] }));
    expect(resolved.constituents).toEqual(["lang/base@1.0.0", "mixin/jsx@1.0.0", "lang/dialect@1.0.0"]);
    expect(resolved.mappings.map((m) => m.key)).toEqual(["decl/fn", "expr/jsx", "stmt/let"]);
    const fn = resolved.mappings.find((m) => m.key === "decl/fn")!;
    expect(fn.target).toBe("ir:fn-dialect");
    expect(fn.origin).toBe("lang/dialect@1.0.0");
    expect(fn.overriddenFrom).toEqual(["lang/base@1.0.0"]);
    expect(resolved.notes.some((n) => n.includes("loosened T0 -> T1"))).toBe(true);
    expect(resolved.liftCalls).toEqual({ "console.log": "print" });
    // conformance = min over constituents, never inflated by the child
    expect(resolved.conformance).toBe("P1");
    expect(resolved.missingSemantics).toEqual([]);
  });

  test("mixin conflict is a compile error naming both, no last-wins", () => {
    const r = seeded();
    let err: unknown;
    try {
      r.compose(pkg({ id: "lang/x", name: "X", extensions: ["x"],
        extends: "lang/base", mixins: ["mixin/jsx", "mixin/conflicting"] }));
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PresetCompileError);
    expect(String(err)).toContain("SLOP-REG-007");
    expect(String(err)).toContain("mixin/jsx@1.0.0");
    expect(String(err)).toContain("mixin/conflicting@1.0.0");
    expect(String(err)).toContain("no silent last-wins");
  });

  test("explicit override resolves a would-be conflict deliberately", () => {
    const r = seeded();
    const resolved = r.compose(
      pkg({ id: "lang/x", name: "X", extensions: ["x"], extends: "lang/base", mixins: ["mixin/jsx"] }),
      { overrides: [{ key: "expr/jsx", target: "ir:chosen", tier: "T1" }] });
    expect(resolved.mappings.find((m) => m.key === "expr/jsx")!.target).toBe("ir:chosen");
  });

  test("tier tightening requires a fixture; with one it composes", () => {
    const r = seeded();
    const tighten = (fixture?: { input: string; expected: string }) =>
      pkg({ id: "lang/x", name: "X", extensions: ["x"], extends: "lang/base",
        mappings: [{ key: "stmt/let", target: "ir:let", tier: "T0", fixture }] });
    expect(() => r.compose(tighten())).toThrow(/SLOP-REG-008.*tier tightening/s);
    const ok = r.compose(tighten({ input: "let a = 1", expected: "ir:let a=1" }));
    expect(ok.mappings.find((m) => m.key === "stmt/let")!.tier).toBe("T0");
  });

  test("semantics: mixin disagreement conflicts; own override is recorded", () => {
    const r = seeded();
    r.register(pkg({ id: "mixin/gc", name: "Gc", kind: "mixin", extensions: [],
      semantics: { memory: "gc" }, mappings: [] }));
    expect(() => r.compose(pkg({ id: "lang/x", name: "X", extensions: ["x"],
      extends: "lang/base", mixins: ["mixin/gc"] })))
      .toThrow(/mixin conflict on semantics\.memory/);
    const resolved = r.compose(pkg({ id: "lang/x", name: "X", extensions: ["x"],
      extends: "lang/base", semantics: { ...SEM, memory: "gc" } }));
    expect(resolved.semantics.memory).toBe("gc");
    expect(resolved.notes.some((n) => n.includes("semantics.memory"))).toBe(true);
  });

  test("composition cycle refused with the path", () => {
    const r = new PresetRegistry();
    r.register(pkg({ id: "lang/a", name: "A", extensions: ["a"], extends: "lang/b" }));
    r.register(pkg({ id: "lang/b", name: "B", extensions: ["b"], extends: "lang/a" }));
    expect(() => r.compose("lang/a")).toThrow(/composition cycle: lang\/a@1\.0\.0 -> lang\/b@1\.0\.0 -> lang\/a@1\.0\.0/);
  });

  test("explain shows provenance, unconfirmed + undeclared warnings", () => {
    const r = new PresetRegistry();
    r.registerDraft(pkg({ semantics: { async: "future" }, draft: true, conformance: "P0",
      mappings: [{ key: "decl/fn", target: "ir:fn", tier: "T1", confidence: 0.8,
        provenance: { source: "lsp-harvest", confirmed: false, ref: "toy-ls 1.0" } }] }));
    const text = r.formatExplain("lang/toy");
    expect(text).toContain("decl/fn -> ir:fn [T1] from lang/toy@1.0.0");
    expect(text).toContain("UNCONFIRMED");
    expect(text).toContain("confidence=0.80");
    expect(text).toContain("semantics undeclared");
    // composing a draft into a usable preset refuses
    expect(() => r.compose("lang/toy")).toThrow(/undeclared semantics/);
  });

  test("planner gate: conformance level + unconfirmed entries", () => {
    const r = new PresetRegistry();
    r.register(pkg({ conformance: "P1" }));
    const resolved = r.compose("lang/toy");
    expect(r.canUse(resolved, "parse").ok).toBe(true);
    expect(r.canUse(resolved, "lower-t0").ok).toBe(true);
    expect(r.canUse(resolved, "transform").ok).toBe(false);
    expect(() => r.assertCanUse(resolved, "migration")).toThrow(/SLOP-REG-010/);

    const r2 = new PresetRegistry();
    r2.register(pkg({ conformance: "P3", mappings: [{ key: "decl/fn", target: "ir:fn", tier: "T1",
      provenance: { source: "lsp-harvest", confirmed: false } }] }));
    const unconfirmed = r2.compose("lang/toy");
    expect(r2.canUse(unconfirmed, "transform").reasons.join()).toContain("unconfirmed");
  });

  test("packageFromLanguagePreset + gap report", () => {
    const r = new PresetRegistry();
    const fromRuntime = packageFromLanguagePreset({
      schema: "slop.preset/1", id: "lang/toy", name: "Toy", extensions: ["toy"],
      semantics: SEM, liftCalls: { "toy.print": "print" }, emitCalls: { print: "toy.print" },
      lift: () => { throw new Error("unused"); }, emit: () => { throw new Error("unused"); },
    }, { version: "0.3.0" });
    r.register(fromRuntime);
    const resolved = r.compose("lang/toy");
    expect(resolved.mappings.map((m) => m.key)).toContain("liftCall/toy.print");
    const gap = presetGapReport(resolved, [
      { construct: "liftCall/toy.print", count: 10 },
      { construct: "expr/match", count: 7 },
      { construct: "decl/trait", count: 3 },
    ]);
    expect(gap.unmapped).toEqual([
      { construct: "expr/match", count: 7 }, { construct: "decl/trait", count: 3 }]);
    expect(gap.coverage).toBeCloseTo(0.5);
  });
});

// ------------------------------------------------------------- LSP harvest

const harvestFixture: LspHarvestInput = {
  language: { name: "ToyLang", extensions: ["toy"] },
  server: { command: "toy-ls --stdio" },
  initializeResult: {
    serverInfo: { name: "toy-ls", version: "1.4.0" },
    capabilities: {
      documentSymbolProvider: true,
      completionProvider: { triggerCharacters: ["."] },
      hoverProvider: true,
      semanticTokensProvider: {
        legend: { tokenTypes: ["keyword", "function", "variable", "type"], tokenModifiers: ["declaration", "readonly"] },
        full: true,
      },
    },
  },
  documentSymbols: [
    { name: "add", kind: 12, detail: "(a: Int, b: Int) -> Int", children: [] },
    { name: "Point", kind: 23, children: [
      { name: "x", kind: 8 }, { name: "y", kind: 8 },
    ] },
    { name: "Color", kind: 10, children: [{ name: "Red", kind: 22 }] },
    { name: "MAX", kind: 14 },
    { name: "mystery", kind: 99 },
  ],
  // keyword@0:0 len3, function@0:4 len3 decl, variable@1:2 len1, type@1:5 len3
  semanticTokens: { data: [0, 0, 3, 0, 0, 0, 4, 3, 1, 1, 1, 2, 1, 2, 0, 0, 3, 3, 3, 0] },
  completion: { items: [
    { label: "fun", kind: 14 }, { label: "val", kind: 14 }, { label: "var", kind: 14 },
    { label: "true", kind: 14 }, { label: "false", kind: 14 }, { label: "null", kind: 14 },
    { label: "println", kind: 3, detail: "(String) -> Unit" },
    { label: "Int", kind: 7 }, { label: "String", kind: 7 }, { label: "Boolean", kind: 7 },
    { label: "Double", kind: 7 }, { label: "Unit", kind: 7 },
    { kind: 14 },
  ] },
  fixtures: [{ name: "add.toy", source: "fun add(a: Int, b: Int) -> Int { return a + b }" }],
};

describe("LSP bootstrap", () => {
  test("capabilities, symbols, tokens, completion -> unconfirmed proposals", () => {
    const r = bootstrapFromLsp(harvestFixture);
    expect(r.server).toEqual({ name: "toy-ls", version: "1.4.0", command: "toy-ls --stdio" });
    expect(r.capabilities.documentSymbol).toBe(true);
    expect(r.capabilities.rename).toBe(false);
    const byKey = new Map(r.proposals.map((p) => [p.key, p]));
    expect(byKey.get("decl/fn")!.target).toBe("ir:fn");
    expect(byKey.get("decl/struct")!.target).toBe("ir:struct");
    expect(byKey.get("decl/enum")!.target).toBe("ir:enum");
    expect(byKey.get("decl/field")!.evidence.join()).toContain("Point.x");
    expect(byKey.get("token/keyword")!.classification).toBe("syntax");
    expect(byKey.get("capability/completion")!.classification).toBe("capability");
    for (const p of r.proposals) {
      expect(p.provenance.confirmed).toBe(false);
      expect(p.provenance.source).toContain("lsp-harvest");
      expect(p.confidence).toBeLessThan(1);
      expect(p.tier).toBe("T1"); // never T0 from harvest alone
    }
    expect(r.warnings.some((w) => w.message.includes("unknown SymbolKind 99"))).toBe(true);
    expect(r.warnings.some((w) => w.message.includes("without a label"))).toBe(true);
  });

  test("syntax-not-semantics honesty is structural", () => {
    const r = bootstrapFromLsp(harvestFixture);
    expect(r.honesty).toMatchObject({ syntaxNotSemantics: true, semanticsDeclared: false, confirmed: false });
    expect(r.packageDraft).toMatchObject({ id: "lang/toylang", draft: true, conformance: "P0", semantics: {} });
    expect(r.specMissing).toContain("semantics");
    expect(r.fixtures.filter((f) => f.kind === "proposal-stub")
      .every((f) => f.expected === null && f.status === "unconfirmed")).toBe(true);
    // draft registers, but composing it into a usable preset refuses
    const registry = new PresetRegistry();
    registerHarvestDraft(registry, r);
    expect(() => registry.compose("lang/toylang")).toThrow(/undeclared semantics/);
    const explained = registry.formatExplain("lang/toylang");
    expect(explained).toContain("DRAFT");
    expect(explained).toContain("UNCONFIRMED");
  });

  test("spec draft from keyword/type/print evidence; author completes it", () => {
    const r = bootstrapFromLsp(harvestFixture);
    expect(r.specDraft).toMatchObject({
      name: "ToyLang", fn: "fun", letConst: "val", letVar: "var",
      print: "println", trueLit: "true", falseLit: "false", nullLit: "null",
    });
    expect(r.specDraft.types).toMatchObject({ int: "Int", string: "String", bool: "Boolean", float: "Double", void: "Unit" });
    expect(r.specMissing).toEqual(["semantics"]); // everything else harvested
    const spec = buildLanguageSpec(r, { semantics: SEM });
    expect(spec.fn).toBe("fun");
    // materialize via existing presetFromSpec (global registration side effect)
    const preset = materializeSpecPreset(
      bootstrapFromLsp({ ...harvestFixture, language: { name: "ToyLangMat", extensions: ["toymat"] } }),
      { semantics: SEM });
    const emitted = preset.emit({ decls: [{ kind: "fn", name: "add",
      params: [{ name: "a", type: { kind: "int" } }], ret: { kind: "int" },
      body: [{ kind: "return", value: { kind: "name", name: "a" } }] }] });
    expect(emitted.code).toContain("fun add(a: Int): Int");
  });

  test("incomplete harvest: missing fields named, no invention", () => {
    const r = bootstrapFromLsp({ language: { name: "Bare" } });
    expect(r.proposals).toEqual([]);
    expect(r.specMissing).toContain("fn");
    expect(r.specMissing).toContain("extensions");
    expect(() => buildLanguageSpec(r, { semantics: SEM })).toThrow(/author must supply:.*fn/);
    expect(r.warnings.some((w) => w.code === "SLOP-LSP-000")).toBe(true);
  });

  test("semantic token decoding: deltas, modifiers, malformed data", () => {
    const legend = { tokenTypes: ["keyword", "function"], tokenModifiers: ["declaration"] };
    const { tokens, warnings } = decodeSemanticTokens(
      [0, 0, 3, 0, 0, 0, 4, 3, 1, 1, 2, 1, 2, 9, 0, 1], legend);
    expect(tokens).toEqual([
      { line: 0, character: 0, length: 3, type: "keyword", modifiers: [] },
      { line: 0, character: 4, length: 3, type: "function", modifiers: ["declaration"] },
      // third token: type index 9 outside legend -> skipped with warning;
      // trailing int (length % 5) warned
    ]);
    expect(warnings).toHaveLength(2);
    expect(decodeSemanticTokens("nope", legend).tokens).toEqual([]);
  });

  test("confirmProposals is the trust gate; unknown keys refused", () => {
    const r = bootstrapFromLsp(harvestFixture);
    const confirmed = confirmProposals(r.packageDraft, { keys: ["decl/fn"], confirmer: "patrik" });
    const fn = confirmed.mappings!.find((m) => m.key === "decl/fn")!;
    expect(fn.provenance).toMatchObject({ confirmed: true, ref: "confirmed by patrik" });
    expect(confirmed.mappings!.find((m) => m.key === "decl/enum")!.provenance!.confirmed).toBe(false);
    expect(confirmed.conformance).toBe("P0"); // confirmation != fixture evidence
    expect(() => confirmProposals(r.packageDraft, { keys: ["nope"], confirmer: "x" }))
      .toThrow(/unknown mapping keys: nope/);
  });

  test("conflicting print proposals: one mapping per key, dropped named", () => {
    const r = bootstrapFromLsp({
      language: { name: "TwoPrints", extensions: ["tp"] },
      completion: [
        { label: "print", kind: 3 }, { label: "println", kind: 3 },
      ],
    });
    const prints = r.proposals.filter((p) => p.key === "call/print");
    expect(prints).toHaveLength(1);
    expect(r.warnings.some((w) => w.code === "SLOP-LSP-008")).toBe(true);
    // draft must be registrable (no duplicate mapping keys)
    expect(() => registerHarvestDraft(new PresetRegistry(), r)).not.toThrow();
  });

  test("parseLspHarvestJson round-trip + bad JSON refused", () => {
    const parsed = parseLspHarvestJson(JSON.stringify(harvestFixture));
    expect(bootstrapFromLsp(parsed).language.id).toBe("lang/toylang");
    expect(() => parseLspHarvestJson("{nope")).toThrow(/SLOP-LSP-001.*invalid harvest JSON/s);
    expect(() => parseLspHarvestJson("[1]")).toThrow(/must be an object/);
  });

  test("injected transport harvest; per-feature failure becomes warning", async () => {
    const calls: string[] = [];
    const transport: LspTransport = {
      async request(method) {
        calls.push(method);
        if (method === "initialize") return harvestFixture.initializeResult;
        if (method === "textDocument/documentSymbol") return harvestFixture.documentSymbols;
        if (method === "textDocument/semanticTokens/full") throw new Error("not supported");
        if (method === "textDocument/completion") return harvestFixture.completion;
        throw new Error(`unexpected ${method}`);
      },
      notify(method) { calls.push(method); },
    };
    const r = await harvestViaTransport(transport, {
      language: { name: "ToyLang", extensions: ["toy"] },
      uri: "file:///add.toy", source: "fun add() {}",
    });
    expect(calls).toEqual(["initialize", "initialized", "textDocument/didOpen",
      "textDocument/documentSymbol",
      "textDocument/semanticTokens/full", "textDocument/completion"]);
    expect(r.proposals.some((p) => p.key === "decl/fn")).toBe(true);
    expect(r.warnings.some((w) => w.code === "SLOP-LSP-007" && w.message.includes("semanticTokens"))).toBe(true);
    expect(r.fixtures[0]).toMatchObject({ kind: "source", status: "provided" });
  });

  test("injected spawner harvests and always disposes", async () => {
    let disposed = false;
    const r = await harvestViaSpawner(
      async (command) => {
        expect(command).toBe("toy-ls");
        return {
          async request(method) {
            return method === "initialize" ? harvestFixture.initializeResult : [];
          },
          dispose() { disposed = true; },
        };
      },
      "toy-ls",
      { language: { name: "ToyLang", extensions: ["toy"] }, uri: "file:///a.toy" },
    );
    expect(disposed).toBe(true);
    expect(r.server.command).toBe("toy-ls");
    expect(r.packageDraft.lsp?.command).toBe("toy-ls");
  });
});

// ------------------------------------------------- generated IR LSP server

const IR_URI = "file:///src/add.ir.json";
const irModule = {
  schema: "slop.ir/1",
  id: "src/add.ts",
  imports: [{
    source: "./helper", resolved: "src/helper.ts", kind: "module",
    bindings: [{ local: "helper", imported: "helper" }],
  }],
  exports: [{ local: "add", exported: "add" }],
  types: [{ name: "Props", kind: "interface",
    text: "interface Props { title: string }", line: 1 }],
  body: [
    { k: "fnDecl", name: "add", fn: { k: "fn", name: "add",
      params: [
        { pattern: { k: "name", name: "a" } },
        { pattern: { k: "name", name: "b" } },
      ],
      body: [{ k: "return", value: { k: "binary", op: "+",
        left: { k: "name", name: "a" },
        right: { k: "call", callee: { k: "name", name: "helper" },
          args: [{ expr: { k: "name", name: "b" } }] } } }],
    } },
    // tuplePat is a Pattern tag, not an expr/stmt tag: no diagnostic,
    // and both bound names become symbols.
    { k: "var", kind: "let", decls: [{
      pattern: { k: "tuplePat", items: [
        { k: "name", name: "count" }, { k: "name", name: "label" }] },
      init: { k: "lit", value: 0 },
    }] },
    { k: "classDecl", name: "Widget", class: { k: "class", name: "Widget",
      decorators: [], members: [
        { kind: "field", name: "title", decorators: [] },
        { kind: "method", name: "render", decorators: [],
          value: { k: "fn", params: [], body: [
            { k: "return", value: { k: "name", name: "add" } }] } },
      ] } },
    { k: "enum", name: "Legacy",
      members: [{ name: "On", value: { k: "lit", value: 1 } }] },
    { k: "structDecl", name: "Point",
      fields: [{ name: "x", ty: "number" }, { name: "y", ty: "number" }] },
    { k: "enumDecl", name: "Color",
      variants: [{ name: "Red", fields: [] }] },
    { k: "traitDecl", name: "Drawable",
      methods: [{ name: "draw", params: [], retTy: "void" }] },
    { k: "implDecl", trait: "Drawable", ty: "Point",
      methods: [{ name: "draw", params: [], body: [] }] },
    { k: "typeAlias", name: "UserId", ty: "string" },
    { k: "constDecl", name: "MAX", ty: "number",
      value: { k: "lit", value: 10 } },
    { k: "constDecl", name: "total", value: { k: "call",
      callee: { k: "name", name: "add" },
      args: [{ expr: { k: "lit", value: 1 } }] } },
  ],
  losses: [],
  lineCount: 40,
};
const irText = JSON.stringify(irModule, null, 2);

/** LSP position of the nth (0-based) occurrence of `needle`, plus
 *  `inside` characters into it. */
function posOf(text: string, needle: string, occurrence = 0, inside = 1) {
  let index = -1;
  for (let i = 0; i <= occurrence; i++) {
    index = text.indexOf(needle, index + 1);
    if (index < 0) throw new Error(`needle not found: ${needle} #${occurrence}`);
  }
  const before = text.slice(0, index + inside);
  return {
    line: before.split("\n").length - 1,
    character: before.length - (before.lastIndexOf("\n") + 1),
  };
}

function openedIrServer(text = irText, uri = IR_URI) {
  const server = createIrLspServer();
  const call = (id: number, method: string, params?: unknown) =>
    (server.handle({ jsonrpc: "2.0", id, method, params })[0] as any);
  const notify = (method: string, params?: unknown) =>
    server.handle({ jsonrpc: "2.0", method, params }) as any[];
  const init = call(1, "initialize", { capabilities: {} });
  notify("initialized", {});
  const published = notify("textDocument/didOpen", {
    textDocument: { uri, languageId: "slop-ir", version: 1, text },
  });
  return { server, call, notify, init, published };
}

describe("generated IR LSP server", () => {
  test("initialize advertises the full generated surface; lifecycle", () => {
    const { server, call, notify, init } = openedIrServer();
    const caps = init.result.capabilities;
    expect(caps.textDocumentSync).toEqual({ openClose: true, change: 1 });
    expect(caps.documentSymbolProvider).toBe(true);
    expect(caps.hoverProvider).toBe(true);
    expect(caps.definitionProvider).toBe(true);
    expect(caps.referencesProvider).toBe(true);
    expect(caps.completionProvider).toBeDefined();
    expect(caps.diagnosticProvider).toBeDefined();
    expect(caps.semanticTokensProvider.full).toBe(true);
    expect(caps.semanticTokensProvider.legend.tokenTypes)
      .toContain("function");
    expect(caps.semanticTokensProvider.legend.tokenModifiers)
      .toEqual(["declaration", "readonly"]);
    expect(init.result.serverInfo.name).toBe("slop-ir-lsp");

    expect(call(99, "textDocument/rename", {}).error.code).toBe(-32601);
    expect(call(100, "shutdown").result).toBeNull();
    expect(server.shutdownReceived).toBe(true);
    // After shutdown only exit is honoured.
    expect(call(101, "textDocument/hover", {}).error.code).toBe(-32600);
    notify("exit");
    expect(server.exited).toBe(true);
    expect(server.exitCode).toBe(0);

    const abrupt = createIrLspServer();
    abrupt.handle({ jsonrpc: "2.0", method: "exit" });
    expect(abrupt.exitCode).toBe(1); // exit without shutdown
  });

  test("clean document: zero diagnostics, symbols from decls/types/imports", () => {
    const { call, published } = openedIrServer();
    expect(published).toHaveLength(1);
    expect(published[0].method).toBe("textDocument/publishDiagnostics");
    expect(published[0].params.diagnostics).toEqual([]);
    const pull = call(2, "textDocument/diagnostic",
      { textDocument: { uri: IR_URI } });
    expect(pull.result).toEqual({ kind: "full", items: [] });

    const symbols = call(3, "textDocument/documentSymbol",
      { textDocument: { uri: IR_URI } }).result;
    expect(symbols.map((s: any) => s.name)).toEqual([
      "helper", "Props", "add", "count", "label", "Widget", "Legacy",
      "Point", "Color", "Drawable", "Point", "UserId", "MAX", "total",
    ]);
    // First symbol per name: Point is both the structDecl and the
    // implDecl that implements Drawable for it.
    const byName = new Map<string, any>();
    for (const s of symbols) if (!byName.has(s.name)) byName.set(s.name, s);
    expect(byName.get("add").kind).toBe(12); // Function
    expect(byName.get("Widget").kind).toBe(5); // Class
    expect(byName.get("Point").kind).toBe(23); // Struct (first Point)
    expect(byName.get("Color").kind).toBe(10); // Enum
    expect(byName.get("Drawable").kind).toBe(11); // Interface
    expect(byName.get("MAX").kind).toBe(14); // Constant
    expect(byName.get("count").kind).toBe(13); // Variable
    expect(byName.get("helper").detail).toContain('from "./helper"');
    // Children: class members, struct fields, variants, trait methods.
    expect(byName.get("Widget").children.map((s: any) => s.name))
      .toEqual(["title", "render"]);
    expect(byName.get("Point").children.map((s: any) => s.name))
      .toEqual(["x", "y"]);
    expect(byName.get("Color").children.map((s: any) => s.name))
      .toEqual(["Red"]);
    expect(byName.get("Drawable").children.map((s: any) => s.name))
      .toEqual(["draw"]);
    // selectionRange covers exactly the name text in the JSON.
    const add = byName.get("add");
    const line = irText.split("\n")[add.selectionRange.start.line];
    expect(line.slice(add.selectionRange.start.character,
      add.selectionRange.end.character)).toBe("add");
    expect(add.range).toEqual(add.selectionRange);
  });

  test("hover derives tag and declaration descriptions from the tables", () => {
    const { call } = openedIrServer();
    const tagHover = call(2, "textDocument/hover", {
      textDocument: { uri: IR_URI },
      position: posOf(irText, '"fnDecl"'),
    }).result;
    expect(tagHover.contents.value).toContain("**fnDecl**");
    expect(tagHover.contents.value).toContain("stmt tag");
    expect(tagHover.contents.value).toContain(
      `STMT_TAGS[${STMT_TAGS.indexOf("fnDecl")}]`);
    expect(tagHover.contents.value).toContain("decl/fn"); // IR_TAG_MAP

    const exprHover = call(3, "textDocument/hover", {
      textDocument: { uri: IR_URI },
      position: posOf(irText, '"binary"'),
    }).result;
    expect(exprHover.contents.value).toContain("expr tag");

    // Third `"add"` string is the fnDecl name (after exports local/exported).
    const declHover = call(4, "textDocument/hover", {
      textDocument: { uri: IR_URI },
      position: posOf(irText, '"add"', 2),
    }).result;
    expect(declHover.contents.value).toContain("**add**");
    expect(declHover.contents.value).toContain("fnDecl declaration");
    expect(declHover.contents.value).toContain("src/add.ts");
  });

  test("definition and references follow declaration name occurrences", () => {
    const { call } = openedIrServer();
    // Last `"add"` is the callee reference inside constDecl total.
    const occurrences = irText.split('"add"').length - 1;
    const referencePos = posOf(irText, '"add"', occurrences - 1);
    const definition = call(2, "textDocument/definition", {
      textDocument: { uri: IR_URI }, position: referencePos,
    }).result;
    expect(definition).toHaveLength(1);
    expect(definition[0].uri).toBe(IR_URI);
    const declLine = irText.split("\n")[definition[0].range.start.line];
    // Pretty JSON: the fnDecl tag sits on the line above its name.
    expect(irText.split("\n")[definition[0].range.start.line - 1])
      .toContain('"k": "fnDecl"');
    expect(declLine.slice(definition[0].range.start.character,
      definition[0].range.end.character)).toBe("add");

    const references = call(3, "textDocument/references", {
      textDocument: { uri: IR_URI }, position: referencePos,
      context: { includeDeclaration: true },
    }).result;
    // exports local+exported, fnDecl name, fn name, render body, total.
    expect(references).toHaveLength(occurrences);
    const withoutDecl = call(4, "textDocument/references", {
      textDocument: { uri: IR_URI }, position: referencePos,
      context: { includeDeclaration: false },
    }).result;
    expect(withoutDecl).toHaveLength(occurrences - 1);
    expect(withoutDecl).not.toContainEqual(definition[0]);
  });

  test("semantic tokens delta-encode declaration names", () => {
    const { call, init } = openedIrServer();
    const legend = init.result.capabilities
      .semanticTokensProvider.legend;
    const { data } = call(2, "textDocument/semanticTokens/full",
      { textDocument: { uri: IR_URI } }).result;
    expect(data.length % 5).toBe(0);
    const lines = irText.split("\n");
    const decoded: { name: string; type: string; modifiers: number }[] = [];
    let line = 0, character = 0;
    for (let i = 0; i < data.length; i += 5) {
      line += data[i];
      character = data[i] === 0 ? character + data[i + 1] : data[i + 1];
      decoded.push({
        name: lines[line].slice(character, character + data[i + 2]),
        type: legend.tokenTypes[data[i + 3]],
        modifiers: data[i + 4],
      });
    }
    const names = decoded.map((t) => t.name);
    for (const expected of ["helper", "Props", "add", "count", "Widget",
      "title", "render", "Point", "x", "Color", "Red", "Drawable",
      "draw", "UserId", "MAX", "total"])
      expect(names).toContain(expected);
    expect(decoded.find((t) => t.name === "add")!.type).toBe("function");
    expect(decoded.find((t) => t.name === "helper")!.type).toBe("namespace");
    // Every token is a declaration; MAX is also readonly.
    expect(decoded.every((t) => (t.modifiers & 1) === 1)).toBe(true);
    expect(decoded.find((t) => t.name === "MAX")!.modifiers & 2).toBe(2);
  });

  test("completion offers every IR tag plus declaration names", () => {
    const { call } = openedIrServer();
    const { items } = call(2, "textDocument/completion", {
      textDocument: { uri: IR_URI }, position: { line: 0, character: 0 },
    }).result;
    const labels = items.map((i: any) => i.label);
    for (const tag of [...EXPR_TAGS, ...STMT_TAGS])
      expect(labels).toContain(tag);
    // Tags in both tables complete once, labelled as both.
    expect(labels.filter((l: string) => l === "block")).toHaveLength(1);
    expect(items.find((i: any) => i.label === "block").detail)
      .toContain("expr+stmt");
    for (const name of ["add", "helper", "Props", "Point", "MAX"])
      expect(labels).toContain(name);
    expect(labels).toContain("slop.ir/1");
    expect(items.find((i: any) => i.label === "fnDecl").detail)
      .toContain("stmt tag");
  });

  test("unknown expr/stmt tags are errors at the tag itself", () => {
    const bad = JSON.stringify({
      schema: "slop.ir/1", id: "src/bad.ts", imports: [], exports: [],
      types: [], losses: [], lineCount: 3,
      body: [
        { k: "watDecl", name: "x" },
        { k: "fnDecl", name: "f", fn: { k: "fn", params: [], body: [
          { k: "expr", expr: { k: "nopeExpr" } }] } },
      ],
    }, null, 2);
    const { call, published } = openedIrServer(bad);
    const diagnostics = published[0].params.diagnostics;
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics.every((d: any) => d.severity === 1)).toBe(true);
    expect(diagnostics.map((d: any) => d.code))
      .toEqual(["SLOP-LSP-201", "SLOP-LSP-201"]);
    expect(diagnostics[0].message).toContain('unknown-tag: "watDecl"');
    expect(diagnostics[1].message).toContain('unknown-tag: "nopeExpr"');
    const lines = bad.split("\n");
    for (const [diagnostic, tag] of
      [[diagnostics[0], "watDecl"], [diagnostics[1], "nopeExpr"]] as const) {
      const { start, end } = diagnostic.range;
      expect(lines[start.line].slice(start.character, end.character))
        .toBe(tag);
    }
    const pull = call(2, "textDocument/diagnostic",
      { textDocument: { uri: IR_URI } }).result;
    expect(pull.items).toEqual(diagnostics);
  });

  test("invalid JSON, missing schema/id are named diagnostics", () => {
    const broken = openedIrServer("{ nope");
    const invalid = broken.published[0].params.diagnostics;
    expect(invalid).toHaveLength(1);
    expect(invalid[0].severity).toBe(1);
    expect(invalid[0].message).toContain("invalid-json:");
    expect(broken.call(2, "textDocument/documentSymbol",
      { textDocument: { uri: IR_URI } }).result).toEqual([]);

    const bare = openedIrServer(JSON.stringify({ body: [] }));
    const warnings = bare.published[0].params.diagnostics;
    expect(warnings.every((d: any) => d.severity === 2)).toBe(true);
    expect(warnings.map((d: any) => d.message.split(":")[0]).sort())
      .toEqual(["missing-id", "missing-schema"]);

    const wrongSchema = openedIrServer(JSON.stringify(
      { schema: "slop.ir/99", id: "src/x.ts", body: [] }));
    expect(wrongSchema.published[0].params.diagnostics[0].message)
      .toContain('unknown-schema: "slop.ir/99"');
  });

  test("ConvertBundle documents span modules; didChange/didClose publish", () => {
    const bundle = JSON.stringify({
      schema: "slop.convert/1", root: ".",
      modules: [
        { id: "src/a.ts", imports: [], exports: [], types: [],
          losses: [], lineCount: 1,
          body: [{ k: "fnDecl", name: "alpha",
            fn: { k: "fn", params: [], body: [] } }] },
        { id: "src/b.ts", imports: [], exports: [], types: [],
          losses: [], lineCount: 1,
          body: [{ k: "constDecl", name: "beta",
            value: { k: "lit", value: 2 } }] },
      ],
      components: [], functions: [], procedures: [], losses: [],
      stats: { files: 2, filesZeroT2: 2, filesZeroLoss: 2, ms: 1,
        lossesByConstruct: [] },
    }, null, 2);
    const { call, notify, published } = openedIrServer(bundle);
    expect(published[0].params.diagnostics).toEqual([]);
    const symbols = call(2, "textDocument/documentSymbol",
      { textDocument: { uri: IR_URI } }).result;
    expect(symbols.map((s: any) => s.name)).toEqual(["alpha", "beta"]);

    // Full-sync change to a broken document, then back to clean.
    const brokenChange = notify("textDocument/didChange", {
      textDocument: { uri: IR_URI, version: 2 },
      contentChanges: [{ text: JSON.stringify(
        { schema: "slop.ir/1", id: "src/a.ts",
          body: [{ k: "nopeStmt" }] }) }],
    });
    expect(brokenChange[0].params.diagnostics).toHaveLength(1);
    expect(brokenChange[0].params.version).toBe(2);
    const fixedChange = notify("textDocument/didChange", {
      textDocument: { uri: IR_URI, version: 3 },
      contentChanges: [{ text: bundle }],
    });
    expect(fixedChange[0].params.diagnostics).toEqual([]);
    const closed = notify("textDocument/didClose",
      { textDocument: { uri: IR_URI } });
    expect(closed[0].params).toEqual({ uri: IR_URI, diagnostics: [] });
  });

  test("serveIrLsp runs the framed stdio loop end to end", async () => {
    const framed = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "initialized", params: {} },
      { jsonrpc: "2.0", method: "textDocument/didOpen", params: {
        textDocument: { uri: IR_URI, languageId: "slop-ir",
          version: 1, text: irText } } },
      { jsonrpc: "2.0", id: 2, method: "shutdown" },
      { jsonrpc: "2.0", method: "exit" },
    ].map(frameMessage);
    const all = new Uint8Array(
      framed.reduce((sum, chunk) => sum + chunk.length, 0));
    let at = 0;
    for (const chunk of framed) { all.set(chunk, at); at += chunk.length; }
    async function* splitInput() {
      // Deliberately unaligned chunks: framing must reassemble.
      for (let i = 0; i < all.length; i += 7)
        yield all.slice(i, i + 7);
    }
    const written: Uint8Array[] = [];
    const code = await serveIrLsp({
      input: splitInput(),
      write: (chunk) => { written.push(chunk); },
    });
    expect(code).toBe(0);
    const parser = new LspFrameParser();
    const messages = written.flatMap((chunk) => parser.push(chunk)) as any[];
    expect(messages.map((m) => m.method ?? `result:${m.id}`)).toEqual([
      "result:1", "textDocument/publishDiagnostics", "result:2",
    ]);
    expect(messages[0].result.serverInfo.name).toBe("slop-ir-lsp");
    expect(messages[1].params.diagnostics).toEqual([]);
    expect(messages[2].result).toBeNull();
  });
});

// ------------------------------------- invented language: Quire as data
//
// Quire does not exist outside preset-definitions.ts. These tests are
// the proof that a non-existing language needs no bespoke code: the
// definition validates, every projection derives from its tables,
// IR <-> Quire translation runs through the generic spec engine, and
// the LSP server is generated from the definition and harvested back
// through the same add-language path a real server would take.

const QUIRE_SRC = `chant add(a: Whole, b: Whole) -> Whole {
  return a + b;
}

scroll Point {
  bind x: Whole;
}

chant main() -> Hush {
  bind total: Whole = add(1, 2);
  loose ready: Truth = aye;
  sing(total);
}
`;

describe("invented language (lang/quire, definition only)", () => {
  test("definition validates; generated LSP identity is honest", () => {
    validateDefinition(quireDefinition);
    expect(isDraft(quireDefinition)).toBe(false);
    expect(quireDefinition.identity.lsp).toEqual(
      { generated: true, languageId: "quire" });
    expect(quireDefinition.verifiedAgainst).toBeUndefined();
    expect(quireDefinition.conformance).toBe("P0");
    // A generated server claiming a binary/pin is a false claim.
    const lying = structuredClone(quireDefinition);
    lying.identity.lsp = { generated: true, command: "quire-ls", pin: "1.0" };
    expect(() => validateDefinition(lying)).toThrow(/SLOP-DEF-013/);
    const dupKeyword = structuredClone(quireDefinition);
    dupKeyword.syntax.nodeMap.loose_statement!.keyword = "bind";
    expect(() => validateDefinition(dupKeyword)).toThrow(/SLOP-DEF-012/);
  });

  test("registry package, spec, and convert preset derive from tables", () => {
    const pkg = packageFromDefinition(quireDefinition);
    expect(pkg.id).toBe("lang/quire");
    expect(pkg.lsp).toBeUndefined(); // no binary to spawn, none invented
    expect(pkg.description).toContain("no external LSP binary");
    const byKey = new Map(pkg.mappings!.map((m) => [m.key, m]));
    expect(byKey.get("node/chant_declaration")!.target).toBe("ir:fn");
    expect(byKey.get("node/spell_block")).toMatchObject(
      { target: "ir:native", tier: "T2" });
    expect(byKey.get("type/Whole")!.target).toBe("ir:i64");
    expect(byKey.get("emit/ir:fn")!.target).toContain("chant {name}");
    const registry = new PresetRegistry();
    registry.register(pkg);
    expect(registry.compose("lang/quire").mappings.length)
      .toBe(pkg.mappings!.length);

    const spec = specFromDefinition(quireDefinition);
    expect(spec).toMatchObject({ name: "Quire", fn: "chant",
      letConst: "bind", letVar: "loose", print: "sing",
      trueLit: "aye", falseLit: "nay", nullLit: "voidless",
      retArrow: " -> ", arrayOf: "List<{of}>" });
    expect(spec.types).toEqual({ int: "Whole", float: "Real",
      bool: "Truth", string: "Text", void: "Hush", any: "Anything" });

    const emitPreset = emitPresetFromDefinition(quireDefinition);
    expect(emitPreset.name).toBe("quire");
    expect(emitPreset.extension).toBe("quire");
    expect(emitPreset.syntax).toMatchObject({ fn: "chant", let: "bind",
      letMut: "loose", struct: "scroll", enum: "kindred", trait: "vow" });
    expect(emitPreset.syntax.literals).toEqual(
      { true: "aye", false: "nay", null: "voidless" });
    expect(emitPreset.verifiedAgainst).toBeUndefined();

    expect(emitTemplate(quireDefinition, "ir:fn",
      { name: "add", params: "a: Whole", ret: "Whole", body: "return a;" }))
      .toEqual({ code: "chant add(a: Whole) -> Whole {\nreturn a;\n}" });
    const cov = definitionCoverage(quireDefinition,
      { chant_declaration: 2, spell_block: 1, mystery_construct: 3 });
    expect(cov).toMatchObject({ mapped: 2, refused: 1,
      missing: [{ construct: "mystery_construct", count: 3 }] });
  });

  test("IR -> Quire and Quire declaration -> IR via declarative tables", () => {
    const preset = presetFromDefinition(quireDefinition);
    expect(preset.id).toBe("lang/quire");
    expect(preset.emitCalls).toEqual({ print: "sing" });
    expect(preset.liftCalls).toEqual({ sing: "print" });

    const emitted = preset.emit({ decls: [{ kind: "fn", name: "add",
      params: [{ name: "a", type: { kind: "int" } },
               { name: "b", type: { kind: "int" } }],
      ret: { kind: "int" },
      body: [{ kind: "return", value: { kind: "binary", op: "+",
        left: { kind: "name", name: "a" },
        right: { kind: "name", name: "b" } } }] }] });
    expect(emitted.code).toBe(
      "chant add(a: Whole, b: Whole) -> Whole {\n  return (a + b);\n}\n");
    expect(emitted.losses.entries).toEqual([]);

    // The scroll declaration is excluded: spec lift normalises
    // fn/let/call/literal keywords only, struct-shaped declarations
    // have no spec-lift path yet (nodeMap/template/LSP cover them).
    const lifted = preset.lift(
      QUIRE_SRC.replace(/scroll Point \{[^}]*\}\n\n/, ""));
    // Spec lift is T1 keyword-normalisation and says so.
    expect(lifted.losses.entries).toContainEqual(expect.objectContaining(
      { tier: "T1", construct: "spec/Quire" }));
    const add = lifted.module.decls.find(
      (d: any) => d.kind === "fn" && d.name === "add") as any;
    expect(add.params.map((p: any) => p.name)).toEqual(["a", "b"]);
    // Whole -> number in the TS-shaped lift: int widens to float,
    // the same named limit Kotlin/Swift spec lift carries.
    expect(add.params[0].type.kind).toBe("float");
    expect(add.body).toEqual([{ kind: "return", value: { kind: "binary",
      op: "+", left: { kind: "name", name: "a" },
      right: { kind: "name", name: "b" } } }]);
    const main = lifted.module.decls.find(
      (d: any) => d.kind === "fn" && d.name === "main") as any;
    expect(main.body.map((s: any) => s.kind)).toContain("let");
    // sing(total) lifts back to the IR-neutral print call.
    expect(JSON.stringify(main.body)).toContain('"name":"print"');
    // Round-trip: lifted IR re-emits as Quire with the same surface
    // (Real, not Whole, after the int->float widening above).
    const reEmitted = preset.emit(lifted.module);
    expect(reEmitted.code).toContain("chant add(a: Real, b: Real) -> Real");
    expect(reEmitted.code).toContain("sing(total)");
  });

  test("generated LSP server: symbols, tokens, completion, diagnostics", () => {
    const server = createDefinitionLspServer(quireDefinition);
    const call = (id: number, method: string, params?: unknown) =>
      server.handle({ jsonrpc: "2.0", id, method, params })[0] as any;
    const notify = (method: string, params?: unknown) =>
      server.handle({ jsonrpc: "2.0", method, params }) as any[];
    const uri = "file:///add.quire";
    const init = call(1, "initialize", { capabilities: {} });
    expect(init.result.serverInfo).toEqual(
      { name: "slop-generated-quire-lsp", version: "0.1.0" });
    expect(init.result.capabilities.semanticTokensProvider.legend.tokenTypes)
      .toContain("keyword");
    notify("initialized", {});
    const published = notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "quire", version: 1, text: QUIRE_SRC } });
    expect(published[0].params.diagnostics).toEqual([]);

    const symbols = call(2, "textDocument/documentSymbol",
      { textDocument: { uri } }).result;
    expect(symbols.map((s: any) => [s.name, s.kind])).toEqual([
      ["add", 12], ["Point", 23], ["x", 14], ["main", 12],
      ["total", 14], ["ready", 13],
    ]);

    const { items } = call(3, "textDocument/completion",
      { textDocument: { uri }, position: { line: 0, character: 0 } }).result;
    const byLabel = new Map<string, any>(
      items.map((i: any) => [i.label, i]));
    expect(byLabel.get("chant").detail).toBe("slop-spec:fn");
    expect(byLabel.get("bind").detail).toBe("slop-spec:letConst");
    expect(byLabel.get("sing").detail).toBe("slop-spec:print");
    expect(byLabel.get("Whole").detail).toBe("slop-spec:type:int");
    expect(byLabel.get("Count").detail).toContain("ir:u64"); // Whole won int
    expect(byLabel.get("spell").detail).toContain("spell_block");

    const legend = init.result.capabilities.semanticTokensProvider.legend;
    const { data } = call(4, "textDocument/semanticTokens/full",
      { textDocument: { uri } }).result;
    const { tokens } = decodeSemanticTokens(data, legend);
    const lines = QUIRE_SRC.split("\n");
    const textOf = (t: any) =>
      lines[t.line].slice(t.character, t.character + t.length);
    expect(tokens.filter((t) => t.type === "keyword").map(textOf))
      .toContain("chant");
    expect(tokens.filter((t) => t.type === "type").map(textOf))
      .toContain("Whole");
    const addToken = tokens.find((t) => textOf(t) === "add")!;
    expect(addToken.type).toBe("function");
    expect(addToken.modifiers).toContain("declaration");

    const hover = call(5, "textDocument/hover", { textDocument: { uri },
      position: { line: 0, character: 15 } }).result; // on Whole
    expect(hover.contents.value).toContain("ir:i64");
    const definition = call(6, "textDocument/definition",
      { textDocument: { uri }, position: { line: 9, character: 23 } }).result;
    expect(definition[0].range.start.line).toBe(0); // add(1, 2) -> chant add

    // Refused construct + unbalanced delimiter are named diagnostics.
    const broken = notify("textDocument/didChange", {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: "spell {\n  chant broken() -> Whole {\n" }] });
    const diagnostics = broken[0].params.diagnostics;
    expect(diagnostics.some((d: any) => d.code === "SLOP-LSP-202" &&
      d.message.includes("spell_block"))).toBe(true);
    expect(diagnostics.some((d: any) => d.code === "SLOP-LSP-203")).toBe(true);
    expect(diagnostics.every((d: any) => d.severity === 1 &&
      d.source === "lang/quire")).toBe(true);

    expect(call(99, "textDocument/rename", {}).error.code).toBe(-32601);
    expect(call(100, "shutdown").result).toBeNull();
    notify("exit");
    expect(server.exitCode).toBe(0);
  });

  test("add-language harvests the generated server back into a draft", async () => {
    const transport = definitionLspTransport(quireDefinition);
    try {
      const { result, definition, packageDraft, nextSteps } =
        await addLanguageViaLsp(transport, {
          language: { id: quireDefinition.id, name: quireDefinition.name,
            extensions: quireDefinition.identity.extensions },
          uri: "file:///add.quire", source: QUIRE_SRC, languageId: "quire",
          probePositions: [{ line: 0, character: 7 }],
          semantics: quireDefinition.semantics,
          lsp: { generated: true, languageId: "quire" },
        });
      const byKey = new Map(result.proposals.map((p) => [p.key, p]));
      expect(byKey.get("decl/fn")!.target).toBe("ir:fn");
      expect(byKey.get("keyword/fn")).toMatchObject({ target: "chant",
        provenance: { source: "lsp-harvest+declared-detail", confirmed: false } });
      expect(byKey.get("keyword/letConst")!.target).toBe("bind");
      expect(byKey.get("keyword/letVar")!.target).toBe("loose");
      expect(byKey.get("keyword/trueLit")!.target).toBe("aye");
      expect(byKey.get("keyword/nullLit")!.target).toBe("voidless");
      expect(byKey.get("call/print")!.target).toBe("sing");
      expect(byKey.get("type/int")!.target).toBe("Whole");
      expect(result.specDraft).toMatchObject({ fn: "chant",
        letConst: "bind", letVar: "loose", print: "sing" });
      expect(result.specMissing).toEqual(["semantics"]);
      expect(result.proposals.every((p) => !p.provenance.confirmed)).toBe(true);

      // Recovered draft: core tables back, templates/semantics not
      // invented, generated identity preserved, still P0 draft package.
      expect(definition.syntax.nodeMap["decl/fn"]!.to).toBe("ir:fn");
      expect(definition.types.Whole).toMatchObject({ to: "ir:int", tier: "T1" });
      expect(definition.idioms).toEqual(
        { templates: {}, calls: { print: "sing" } });
      expect(definition.identity.lsp).toEqual(
        { generated: true, languageId: "quire" });
      expect(packageDraft.draft).toBe(true);
      expect(packageDraft.mappings!.every(
        (m) => m.provenance?.confirmed === false)).toBe(true);
      expect(nextSteps.join("\n")).toContain("no external LSP binary");
      expect(nextSteps.join("\n")).not.toContain("pin the LSP server version");
    } finally {
      await transport.dispose!();
    }
  });

  test("serveDefinitionLsp runs the framed stdio loop end to end", async () => {
    const uri = "file:///add.quire";
    const framed = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "initialized", params: {} },
      { jsonrpc: "2.0", method: "textDocument/didOpen", params: {
        textDocument: { uri, languageId: "quire", version: 1,
          text: QUIRE_SRC } } },
      { jsonrpc: "2.0", id: 2, method: "shutdown" },
      { jsonrpc: "2.0", method: "exit" },
    ].map(frameMessage);
    const all = new Uint8Array(
      framed.reduce((sum, chunk) => sum + chunk.length, 0));
    let at = 0;
    for (const chunk of framed) { all.set(chunk, at); at += chunk.length; }
    async function* splitInput() {
      for (let i = 0; i < all.length; i += 7)
        yield all.slice(i, i + 7);
    }
    const written: Uint8Array[] = [];
    const code = await serveDefinitionLsp(quireDefinition, {
      input: splitInput(), write: (chunk) => { written.push(chunk); } });
    expect(code).toBe(0);
    const parser = new LspFrameParser();
    const messages = written.flatMap((chunk) => parser.push(chunk)) as any[];
    expect(messages.map((m) => m.method ?? `result:${m.id}`)).toEqual([
      "result:1", "textDocument/publishDiagnostics", "result:2"]);
    expect(messages[0].result.serverInfo.name).toBe("slop-generated-quire-lsp");
    expect(messages[1].params.diagnostics).toEqual([]);
  });
});

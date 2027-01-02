// LSP bootstrap live path: real framing client against a fake server
// process, definition -> package derivation, diagnostics oracle.
// Real-server proof (rust-analyzer, blood) is scripts/lsp-bootstrap-proof.ts;
// this suite stays offline and deterministic.
import { describe, expect, test } from "bun:test";
import { frameMessage, LspFrameParser, spawnLspServer, checkWithLsp }
  from "../../packages/kernel/src/lsp-client";
import { addLanguageViaLsp, harvestViaTransport }
  from "../../packages/kernel/src/lsp-bootstrap";
import { validateDefinition, packageFromDefinition, emitTemplate,
         definitionCoverage, definitionSize } from "../../packages/kernel/src/preset-definition";
import { bloodDefinition, quireDefinition, rustDefinition }
  from "../../packages/kernel/src/preset-definitions";
import { PresetRegistry } from "../../packages/kernel/src/preset-registry";

describe("LSP framing", () => {
  test("round-trips split chunks and extra headers", () => {
    const parser = new LspFrameParser();
    const framed = frameMessage({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    expect(parser.push(framed.slice(0, 10))).toEqual([]);
    expect(parser.push(framed.slice(10))).toEqual([
      { jsonrpc: "2.0", id: 1, result: { ok: true } }]);
    const withType = new TextEncoder().encode(
      "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n" +
      "Content-Length: 2\r\n\r\n{}");
    expect(parser.push(withType)).toEqual([{}]);
  });
  test("malformed header is a hard error, never a guess", () => {
    const parser = new LspFrameParser();
    expect(() => parser.push(new TextEncoder().encode("X-Nope: 1\r\n\r\n{}")))
      .toThrow(/SLOP-LSP-101/);
  });
});

// A minimal LSP server in-process via a bun -e script: initialize,
// symbols, semantic tokens, completion, hover, diagnostics on open.
const FAKE_SERVER = `
const enc = new TextEncoder();
const send = (m) => { const b = enc.encode(JSON.stringify(m));
  process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n");
  process.stdout.write(b); };
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf("\\r\\n\\r\\n"); if (end < 0) break;
    const len = Number(/content-length:\\s*(\\d+)/i.exec(buf.slice(0, end))[1]);
    if (buf.length < end + 4 + len) break;
    const msg = JSON.parse(buf.slice(end + 4, end + 4 + len).toString());
    buf = buf.slice(end + 4 + len);
    const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") reply({ capabilities: {
      documentSymbolProvider: true, hoverProvider: true,
      semanticTokensProvider: { legend: { tokenTypes: ["function", "keyword"], tokenModifiers: [] } },
      completionProvider: {} }, serverInfo: { name: "fake-ls", version: "1.0" } });
    else if (msg.method === "textDocument/didOpen") {
      const text = msg.params.textDocument.text;
      send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics",
        params: { uri: msg.params.textDocument.uri, diagnostics:
          text.includes("BROKEN")
            ? [{ severity: 1, code: "E0425", source: "fake",
                 message: "cannot find value", range: { start: {line:0,character:0}, end: {line:0,character:6} } }]
            : [] } });
    }
    else if (msg.method === "textDocument/documentSymbol")
      reply([{ name: "add", kind: 12, detail: "fn(i64) -> i64",
               range: { start: {line:0,character:0}, end: {line:0,character:20} },
               selectionRange: { start: {line:0,character:3}, end: {line:0,character:6} } }]);
    else if (msg.method === "textDocument/semanticTokens/full")
      reply({ data: [0, 0, 2, 1, 0, 0, 3, 3, 0, 0] });
    else if (msg.method === "textDocument/completion")
      reply([{ label: "fn", kind: 14 }, { label: "println", kind: 3 }]);
    else if (msg.method === "textDocument/hover")
      reply({ contents: { kind: "markdown", value: "fn add(x: i64) -> i64" } });
    else if (msg.method === "textDocument/signatureHelp")
      reply({ signatures: [{ label: "add(x: i64)" }] });
    else if (msg.method === "textDocument/definition")
      reply([{ uri: "file:///add.fake", range: { start: {line:0,character:0}, end: {line:0,character:3} } }]);
    else if (msg.method === "textDocument/references") reply([]);
    else if (msg.method === "shutdown") reply(null);
    else if (msg.method === "exit") process.exit(0);
    else if (msg.id !== undefined) reply(null);
  }
});`;

describe("live harvest through real client", () => {
  test("symbols/tokens/completion/hover/signature/diagnostics harvested", async () => {
    const client = spawnLspServer("bun", ["-e", FAKE_SERVER], { timeoutMs: 10_000 });
    try {
      const result = await harvestViaTransport(client, {
        language: { name: "FakeLang", extensions: ["fake"] },
        uri: "file:///add.fake", languageId: "fake",
        source: "fn add(x) { BROKEN }",
        probePositions: [{ line: 0, character: 4 }],
        diagnosticsWaitMs: 3_000,
      });
      const keys = result.proposals.map((p) => p.key);
      expect(keys).toContain("decl/fn");
      expect(keys).toContain("token/function");
      expect(keys).toContain("diagnostic/fake:E0425");
      expect(keys).toContain("capability/symbol-identity");
      expect(result.proposals.every((p) => !p.provenance.confirmed)).toBe(true);
      expect(result.specMissing).toContain("semantics");
      // diagnostics oracle: clean code -> no severity-1
      const clean = await checkWithLsp(client, {
        uri: "file:///clean.fake", languageId: "fake",
        source: "fn add(x) { x }", waitMs: 3_000 });
      expect(clean.filter((d) => d.severity === 1)).toEqual([]);
      const broken = await checkWithLsp(client, {
        uri: "file:///broken.fake", languageId: "fake",
        source: "BROKEN", waitMs: 3_000 });
      expect(broken[0]?.code).toBe("E0425");
    } finally {
      await client.dispose();
    }
  }, 30_000);
});

describe("language definition (preset as data)", () => {
  test("builtin definitions validate and derive registry packages", () => {
    for (const def of [rustDefinition, bloodDefinition]) {
      validateDefinition(def);
      const pkg = packageFromDefinition(def);
      expect(pkg.id).toBe(def.id);
      expect(pkg.mappings!.length).toBeGreaterThan(10);
      expect(pkg.mappings!.every((m) => m.provenance?.confirmed)).toBe(true);
      const registry = new PresetRegistry();
      registry.register(pkg);
      expect(registry.get(def.id).id).toBe(def.id);
    }
    expect(definitionSize(bloodDefinition).templates).toBe(4);
  });
  test("refusal without reason and T1 without note are invalid", () => {
    const bad = structuredClone(rustDefinition);
    bad.syntax.nodeMap.macro_invocation = { to: null };
    expect(() => validateDefinition(bad)).toThrow(/SLOP-DEF-005/);
  });
  test("template emission refuses missing template/slot by name", () => {
    expect(emitTemplate(bloodDefinition, "ir:fn",
      { name: "add", params: "x: i64", ret: "i64", body: "x" }))
      .toEqual({ code: "pub fn add(x: i64) -> i64 {\nx\n}" });
    expect(emitTemplate(bloodDefinition, "ir:class", {}))
      .toEqual({ refused: "lang/blood has no idiom template for ir:class" });
    const missing = emitTemplate(bloodDefinition, "ir:fn", { name: "add" });
    expect("refused" in missing && missing.refused).toContain("{params}");
  });
  test("coverage ranks missing constructs (preset-gap backlog)", () => {
    const cov = definitionCoverage(rustDefinition,
      { function_item: 10, macro_invocation: 3, lifetime: 7 });
    expect(cov.mapped).toBe(10);
    expect(cov.refused).toBe(3);
    expect(cov.missing).toEqual([{ construct: "lifetime", count: 7 }]);
    expect(cov.coverage).toBeCloseTo(13 / 20);
  });
});

// Quire has no LSP binary — it does not exist. The bootstrap path
// generates the server from the definition and harvests it live as
// a real subprocess over framed stdio, exactly like a real server.
describe("invented language live harvest (generated server subprocess)", () => {
  test("add-language over spawned generated Quire server + diagnostics oracle", async () => {
    const root = `${import.meta.dir}/../..`;
    const script =
      `import { serveDefinitionLsp } from ${JSON.stringify(`${root}/packages/kernel/src/lsp-bootstrap.ts`)};\n` +
      `import { quireDefinition } from ${JSON.stringify(`${root}/packages/kernel/src/preset-definitions.ts`)};\n` +
      `await serveDefinitionLsp(quireDefinition, { exit: true });\n`;
    const client = spawnLspServer("bun", ["-e", script], { timeoutMs: 15_000 });
    const source = `chant add(a: Whole, b: Whole) -> Whole {
  return a + b;
}

chant main() -> Hush {
  bind total: Whole = add(1, 2);
  sing(total);
}
`;
    try {
      const { result, definition, packageDraft, nextSteps } =
        await addLanguageViaLsp(client, {
          language: { id: quireDefinition.id, name: quireDefinition.name,
            extensions: quireDefinition.identity.extensions },
          uri: "file:///add.quire", source, languageId: "quire",
          probePositions: [{ line: 0, character: 7 }],
          diagnosticsWaitMs: 3_000,
          semantics: quireDefinition.semantics,
          lsp: { generated: true, languageId: "quire" },
        });
      expect(result.server.name).toBe("slop-generated-quire-lsp");
      const byKey = new Map(result.proposals.map((p) => [p.key, p]));
      expect(byKey.get("decl/fn")!.target).toBe("ir:fn");
      expect(byKey.get("keyword/fn")!.target).toBe("chant");
      expect(byKey.get("keyword/letConst")!.target).toBe("bind");
      expect(byKey.get("call/print")!.target).toBe("sing");
      expect(byKey.get("type/int")!.target).toBe("Whole");
      expect(result.specDraft).toMatchObject({ fn: "chant", print: "sing" });
      expect(result.specMissing).toEqual(["semantics"]);
      expect(result.proposals.every((p) => !p.provenance.confirmed)).toBe(true);
      expect(definition.identity.lsp).toEqual(
        { generated: true, languageId: "quire" });
      expect(definition.types.Whole).toMatchObject({ to: "ir:int", tier: "T1" });
      expect(packageDraft.draft).toBe(true);
      expect(nextSteps.join("\n")).toContain("no external LSP binary");

      // Diagnostics oracle against the generated server: clean Quire
      // is clean, a refused spell block is a severity-1 diagnostic.
      const clean = await checkWithLsp(client, {
        uri: "file:///clean.quire", languageId: "quire",
        source, waitMs: 3_000 });
      expect(clean.filter((d) => d.severity === 1)).toEqual([]);
      const broken = await checkWithLsp(client, {
        uri: "file:///broken.quire", languageId: "quire",
        source: "spell {\n  chant broken() -> Whole { return 0; }\n}\n",
        waitMs: 3_000 });
      expect(broken.some((d) => d.severity === 1 &&
        d.code === "SLOP-LSP-202")).toBe(true);
    } finally {
      await client.dispose();
    }
  }, 30_000);

  test("quire definition derives a registry package with no fake binary", () => {
    validateDefinition(quireDefinition);
    const pkg = packageFromDefinition(quireDefinition);
    expect(pkg.mappings!.length).toBeGreaterThan(10);
    expect(pkg.lsp).toBeUndefined();
    const registry = new PresetRegistry();
    registry.register(pkg);
    expect(registry.get("lang/quire").id).toBe("lang/quire");
    expect(definitionSize(quireDefinition)).toMatchObject(
      { nodeMapEntries: 12, templates: 8, hooks: 2 });
  });
});

import { test, expect } from "bun:test";
import { s } from "../src/v2/schema.ts";
import type { ComponentDef } from "../src/v2/core.ts";
import {
  WasmUnsupportedEffectError, diffComponents, diffSchemas, formatMigrationReport,
  genCodegenMetadata, genCodegenMetadataJson, genRustCrate, genRustCrateWithEnums,
  genSignatures, genTsTypes, migrationHints,
} from "../src/v2/codegen/index.ts";

const status = s.enum(["open", "in-progress", "done"]);

// Enum in arg + return; effects declared on the action (load: fs+net)
// and left undeclared on the other (save) on purpose.
const Doc = {
  name: "Doc",
  props: s.object({}), params: s.object({}),
  state: s.object({ status }),
  actions: {
    load: {
      input: s.object({ path: s.string() }), rust: "doc_load",
      args: { path: { from: "input" } }, returns: status,
      effects: ["net", "fs.read"], // reversed on purpose: canonical order out
    },
    save: {
      input: s.object({ status }), rust: "doc_save",
      args: { status: { from: "input" } }, returns: s.boolean(),
    },
    ping: {
      input: s.object({}), rust: "doc_ping", args: {}, returns: s.boolean(),
      effects: ["pure"],
    },
  },
} as unknown as ComponentDef;

// --- enum codegen is the default, not opt-in --------------------------------

test("enum default: genRustCrate/signatures/TS need no opt-in flag", () => {
  const crate = genRustCrate(Doc, { target: "native" });
  expect(crate.libRs).toContain("pub enum DocLoadResult {");
  // shape-canonical: save's identical status enum is the same type, not a duplicate
  expect(crate.libRs).not.toContain("DocSaveStatus");
  expect(crate.libRs).not.toContain("status: String");
  expect(crate.signatures.rust).toEqual([
    "pub fn doc_load(path: String) -> DocLoadResult",
    "pub fn doc_save(status: DocLoadResult) -> bool",
    "pub fn doc_ping() -> bool",
  ]);
  expect(crate.signatures.ts[1]).toBe(
    `declare function doc_save(status: DocLoadResult): boolean;`);
  expect(genTsTypes(Doc, { target: "native" }))
    .toContain(`export type DocLoadResult = "open" | "in-progress" | "done";`);
  // legacy name is the same function, not a different mode
  expect(genRustCrateWithEnums).toBe(genRustCrate);
});

// --- effects/capabilities in metadata + wasm refusal -------------------------

test("effects: metadata declares per-action capabilities, undeclared != pure", () => {
  const meta = genCodegenMetadata(Doc, { target: "native" });
  expect(meta).toEqual({
    schemaVersion: 1, component: "Doc", target: "native",
    enums: [
      { name: "DocLoadResult", values: ["open", "in-progress", "done"] },
    ],
    structs: [],
    actions: [
      { action: "load", rust: "doc_load", declared: true, effects: ["fs.read", "net"], scopes: [],
        wasm: "unsupported",
        refusals: [
          { action: "load", effect: "fs.read", code: "codegen/wasm-unsupported-effect",
            reason: "wasm host provides no filesystem imports" },
          { action: "load", effect: "net", code: "codegen/wasm-unsupported-effect",
            reason: "wasm host provides no network imports" },
        ] },
      { action: "ping", rust: "doc_ping", declared: true, effects: ["pure"], scopes: [],
        wasm: "supported", refusals: [] },
      { action: "save", rust: "doc_save", declared: false, effects: [], scopes: [],
        wasm: "undeclared", refusals: [] },
    ],
  });
  // metadata travels with the generated crate + TS types
  const crate = genRustCrate(Doc, { target: "native" });
  expect(crate.metadata).toEqual(meta);
  expect(crate.libRs).toContain("pub const SLOP_CODEGEN_METADATA: &str = ");
  expect(crate.libRs).toContain('\\"fs.read\\"');
  expect(genTsTypes(Doc, { target: "native" })).toContain("export const DOC_CODEGEN_METADATA = ");
  expect(genSignatures(Doc, { target: "native" }).metadata).toEqual(meta);
});

test("effects: wasm target refuses declared host effects by name", () => {
  for (const run of [
    () => genCodegenMetadata(Doc, { target: "wasm" }),
    () => genRustCrate(Doc, { target: "wasm" }),
    () => genRustCrate(Doc), // default target "all" ships the wasm export
    () => genSignatures(Doc),
    () => genTsTypes(Doc, { target: "wasm" }),
  ]) {
    let err: unknown;
    try { run(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(WasmUnsupportedEffectError);
    const refusal = err as WasmUnsupportedEffectError;
    expect(refusal.code).toBe("codegen/wasm-unsupported-effect");
    expect(refusal.message).toContain("load -> fs.read");
    expect(refusal.message).toContain("load -> net");
    expect(refusal.refusals.map((r) => r.effect)).toEqual(["fs.read", "net"]);
  }
  // pure + undeclared do not refuse on wasm; options map can declare/override
  expect(genCodegenMetadata(Doc, { target: "wasm", effects: { load: ["pure"] } })
    .actions.find((a) => a.action === "load")!.wasm).toBe("supported");
  expect(() => genCodegenMetadata(Doc, { target: "wasm", effects: { save: ["clock"] } }))
    .toThrow("save -> clock");
});

test("effects: unknown / contradictory / stray declarations fail loud", () => {
  expect(() => genCodegenMetadata(Doc, { target: "native", effects: { save: ["telepathy"] } }))
    .toThrow("codegen/unknown-effect");
  expect(() => genCodegenMetadata(Doc, { target: "native", effects: { save: ["pure", "net"] } }))
    .toThrow("codegen/contradictory-effects");
  expect(() => genCodegenMetadata(Doc, { target: "native", effects: { nope: ["pure"] } }))
    .toThrow("codegen/unknown-action");
});

test("effects: core scopes (write/clock) are metadata, not wasm host refusals", () => {
  // core.ts action effects are surface/auth scopes; Rust stays pure
  // (Timer-style: `now` arrives as input), so default codegen must not refuse.
  const Scoped = {
    ...Doc, name: "Scoped",
    actions: {
      tick: { input: s.object({ now: s.integer() }), rust: "scoped_tick",
        args: { now: { from: "input" } }, returns: s.boolean(), effects: ["write", "clock"] },
    },
  } as unknown as ComponentDef;
  const meta = genCodegenMetadata(Scoped); // default target "all": no refusal
  expect(meta.actions).toEqual([
    { action: "tick", rust: "scoped_tick", declared: false, effects: [],
      scopes: ["clock", "write"], wasm: "undeclared", refusals: [] },
  ]);
  expect(genSignatures(Scoped).rust).toEqual(["pub fn scoped_tick(now: i64) -> bool"]);
  // a true host clock is declared via the options map and still refuses wasm
  expect(() => genCodegenMetadata(Scoped, { target: "wasm", effects: { tick: ["clock"] } }))
    .toThrow("tick -> clock");
});

// --- schema diff migration hints ---------------------------------------------

test("migration: every change carries a specific hint", () => {
  const before = s.object({ name: s.string(), count: s.integer(), status });
  const after = s.object({
    name: s.string(), total: s.integer(), // rename
    status: s.enum(["open", "done", "archived"]), // removed + added value
    owner: s.string(), // required added
    nick: s.optional(s.string()), // additive
  });
  const changes = diffSchemas(before, after);
  for (const c of changes) expect(c.migration.length).toBeGreaterThan(20);
  const byKind = Object.fromEntries(changes.map((c) => [c.kind, c.migration]));
  expect(byKind["field-renamed"]).toContain("rename persisted/caller key count to total");
  expect(byKind["required-added"]).toContain("backfill owner for every persisted payload");
  expect(byKind["field-added"]).toContain("no migration required for nick");
  expect(byKind["enum-value-removed"]).toContain('map persisted status = "in-progress"');
  expect(byKind["enum-value-added"]).toContain('handle "archived"');
  expect(migrationHints(changes).map((h) => h.kind)).toEqual(changes.map((c) => c.kind));
});

test("migration: report snapshot, breaking first, empty diff", () => {
  const changes = diffSchemas(
    s.object({ a: s.string(), b: s.integer() }),
    s.object({ a: s.string(), c: s.optional(s.string()) }));
  expect(formatMigrationReport(changes)).toBe(
    "breaking — migrate before deploying:\n" +
    "- [breaking] b (field-removed): drop b from persisted payloads and callers before deploying; archive its values first if they are still needed\n" +
    "\nnon-breaking:\n" +
    "- [non-breaking] c (field-added): no migration required for c: old payloads load unchanged; backfill only if a value is wanted for existing records\n");
  expect(formatMigrationReport([])).toBe("no schema changes: no migration required\n");
  // component-level hints too (action rename names the new action)
  const renamed = { ...Doc, actions: { fetch: (Doc.actions as any).load, save: (Doc.actions as any).save, ping: (Doc.actions as any).ping } } as unknown as ComponentDef;
  const actionChange = diffComponents(Doc, renamed).find((c) => c.kind === "action-renamed")!;
  expect(actionChange.migration).toContain("rename callers of actions.load to fetch");
});

// --- deterministic output -----------------------------------------------------

test("deterministic: repeated + reordered declarations give identical bytes", () => {
  const a = genRustCrate(Doc, { target: "native" });
  const b = genRustCrate(Doc, { target: "native" });
  expect(b.libRs).toBe(a.libRs);
  expect(b.functionsStub).toBe(a.functionsStub);
  expect(b.metadataJson).toBe(a.metadataJson);
  // effect order + declaration-map key order do not leak into output
  const j1 = genCodegenMetadataJson(Doc, { target: "native", effects: { load: ["net", "fs.read"], save: ["pure"] } });
  const j2 = genCodegenMetadataJson(Doc, { target: "native", effects: { save: ["pure"], load: ["fs.read", "net"] } });
  expect(j2).toBe(j1);
  const d1 = formatMigrationReport(diffSchemas(s.object({ x: s.number() }), s.object({ x: s.integer(), y: s.string() })));
  const d2 = formatMigrationReport(diffSchemas(s.object({ x: s.number() }), s.object({ x: s.integer(), y: s.string() })));
  expect(d2).toBe(d1);
  expect(genTsTypes(Doc, { target: "native" })).toBe(genTsTypes(Doc, { target: "native" }));
});

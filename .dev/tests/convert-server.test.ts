// Server track: registry extraction + Zod->JSON Schema + generators.
// Run: bun test tests/convert-server.test.ts tests/convert-server-generate.test.ts
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractRegistry } from "../../packages/kernel/src/convert/server/extract";
import type { Registry } from "../../packages/kernel/src/convert/server/types";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "slop-convert-server-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const FIXTURE = {
  "packages/server/src/procedure.ts": `
export const t = {} as any;
export const protectedProcedure = {} as any;
export const publicProcedure = {} as any;
export const hostProcedure = {} as any;
`,
  "packages/server/src/inputs.ts": `
import { z } from "zod";
export const MAX_NAME = 64;
export const pageInput = z.object({
  limit: z.number().int().min(1).max(100).default(20),
  cursor: z.string().uuid().optional(),
});
export const kindEnum = z.enum(["file", "folder"] as const);
const baseShape = { workspaceId: z.string().uuid() };
export const renameInput = z.object({
  ...baseShape,
  name: z.string().trim().min(1).max(MAX_NAME),
  kind: kindEnum,
  tags: z.array(z.string()).max(2 * 4).optional(),
  meta: z.record(z.string(), z.unknown()).nullable(),
});
export function boundedText(max: number) {
  return z.string().max(max);
}
`,
  "packages/server/src/files.ts": `
import { z } from "zod";
import { boundedText, pageInput, renameInput } from "./inputs";
import { hostProcedure, protectedProcedure, t } from "./procedure";

export const filesRouter = t.router({
  list: protectedProcedure.input(pageInput).query(async () => []),
  /** Rename a file. */
  rename: protectedProcedure.input(renameInput).mutation(async () => ({})),
  remove: hostProcedure
    .input(z.object({ id: z.string(), note: boundedText(10).optional() }))
    .mutation(async () => ({})),
  ping: publicProcedureShim.query(async () => "pong"),
});
const publicProcedureShim = protectedProcedure;
export const extraProcedures = {
  search: protectedProcedure
    .input(z.object({ q: z.string() }).optional())
    .query(async () => []),
};
`,
  "packages/server/src/trpc.ts": `
import { extraProcedures, filesRouter } from "./files";
import { publicProcedure, t } from "./procedure";

export const appRouter = t.router({
  health: publicProcedure.query(async () => ({ ok: true })),
  files: filesRouter,
  filesAlias: filesRouter,
  nested: t.router({ ...extraProcedures }),
});
`,
};

describe("extractRegistry on fixture", () => {
  const registry: Registry = extractRegistry(fixture(FIXTURE));
  const byId = new Map(registry.procedures.map((p) => [p.id, p]));

  test("composes router paths incl. alias, nested router and spread", () => {
    expect([...byId.keys()].sort()).toEqual([
      "files.list", "files.ping", "files.remove", "files.rename",
      "filesAlias.list", "filesAlias.ping", "filesAlias.remove", "filesAlias.rename",
      "health", "nested.search",
    ]);
    expect(byId.get("health")!.auth).toBe("public");
    expect(byId.get("files.remove")!.auth).toBe("host");
    expect(byId.get("files.rename")!.kind).toBe("mutation");
    expect(byId.get("files.rename")!.description).toBe("Rename a file.");
    expect(byId.get("files.list")!.file).toBe("packages/server/src/files.ts");
  });

  test("zod object -> JSON Schema with defaults, formats, required", () => {
    const schema = byId.get("files.list")!.inputSchema!;
    expect(schema.type).toBe("object");
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(props.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 100, default: 20 });
    expect(props.cursor).toMatchObject({ type: "string", format: "uuid" });
    // limit has a default and cursor is optional: neither is required input
    expect(schema.required).toBeUndefined();
    expect(byId.get("files.list")!.inputExact).toBe(true);
  });

  test("shape spread, enum const, const bound, arithmetic bound, record, nullable", () => {
    const p = byId.get("files.rename")!;
    const props = (p.inputSchema!.properties as Record<string, Record<string, unknown>>);
    expect(props.workspaceId).toMatchObject({ format: "uuid" });
    expect(props.name).toMatchObject({ minLength: 1, maxLength: 64 });
    expect(props.kind).toMatchObject({ enum: ["file", "folder"] });
    expect(props.tags).toMatchObject({ type: "array", maxItems: 8 });
    expect(props.meta).toMatchObject({ anyOf: [{ type: "object" }, { type: "null" }] });
    // .trim() is exact: transform wraps the input schema, chain order
    // preserved (min/max validate the trimmed string), no loss.
    expect(props.name).toMatchObject({ "x-slop-transform": "trim" });
    expect(p.inputExact).toBe(true);
    expect(registry.losses.some((l) => l.construct === "zod-chain/trim")).toBe(false);
  });

  test("schema helper call resolves with parameter substitution", () => {
    const props = byId.get("files.remove")!.inputSchema!.properties as Record<string, Record<string, unknown>>;
    expect(props.note).toMatchObject({ type: "string", maxLength: 10 });
  });

  test("optional whole input is marked, not dropped", () => {
    expect(byId.get("nested.search")!.inputSchema!["x-slop-optional"]).toBe(true);
  });

  test("stats add up", () => {
    const s = registry.stats;
    expect(s.reachable).toBe(10);
    expect(s.queries + s.mutations).toBe(10);
    expect(s.byAuth.public + s.byAuth.protected + s.byAuth.host).toBe(10);
    expect(s.schemaCoveragePct).toBeGreaterThan(0);
    expect(s.zodConstructors[0]![1]).toBeGreaterThan(0);
  });
});

const DOCKFLOW = join(process.env.HOME ?? "", "workspace/dockflow");
describe.skipIf(!existsSync(join(DOCKFLOW, "packages/server/src/trpc.ts")))(
  "extractRegistry on real DockFlow (read-only)",
  () => {
    test("full scan numbers", () => {
      const registry = extractRegistry(DOCKFLOW);
      const s = registry.stats;
      console.log(
        `dockflow scan: reachable=${s.reachable} q=${s.queries} m=${s.mutations} ` +
        `auth=${JSON.stringify(s.byAuth)} coverage=${s.schemaCoveragePct}% ` +
        `defs=${s.definitionsFound} unreachable=${s.unreachable.length} files=${s.filesScanned}`,
      );
      expect(s.reachable).toBeGreaterThan(3000);
      expect(s.queries + s.mutations).toBe(s.reachable);
      expect(s.byAuth.public).toBeGreaterThan(0);
      expect(s.byAuth.host).toBeGreaterThan(0);
      expect(s.schemaCoveragePct).toBeGreaterThan(50);
      // every unreachable definition is named with file:line
      for (const u of s.unreachable) expect(u.file).toContain("packages/server/src/");
      // no duplicate ids survive composition
      expect(new Set(registry.procedures.map((p) => p.id)).size).toBe(s.reachable);
    }, 60_000);
  },
);

import { validateSchema } from "../../packages/kernel/src/convert/server/zod-schema";

describe("zod transform validation semantics", () => {
  const name = { type: "object", required: ["name"], properties: {
    name: { type: "string", "x-slop-transform": "trim",
      "x-slop-input": { type: "string" }, minLength: 1, maxLength: 64 } } };
  test("trim applied before minLength: whitespace-only rejected", () => {
    expect(validateSchema(name, { name: "   " }).ok).toBe(false);
    const r = validateSchema(name, { name: "  Ada  " });
    expect(r.ok).toBe(true);
    expect(r.value).toEqual({ name: "Ada" });
  });
  test("constraint before trim validates the raw string", () => {
    const s = { type: "string", "x-slop-transform": "toLowerCase",
      "x-slop-input": { type: "string", minLength: 3 }, maxLength: 2 };
    expect(validateSchema(s, "AB").ok).toBe(false); // raw too short
    expect(validateSchema(s, "ABC").ok).toBe(false); // lowered too long
    const t = { type: "string", "x-slop-transform": "trim",
      "x-slop-input": { type: "string", minLength: 3 }, minLength: 1 };
    expect(validateSchema(t, " a ").value).toBe("a");
    expect(validateSchema(t, " a ").ok).toBe(true);
  });
});

// Server track generators: pure registry -> axum / clap / MCP text.
import { describe, expect, test } from "bun:test";
import {
  generateAxumTableDriven,
  generateClapModule,
  generateMcpTools,
  generateMcpToolsJson,
  mcpExcludedProcedures,
} from "../../packages/kernel/src/convert/server/generate";
import type { Registry } from "../../packages/kernel/src/convert/server/types";

const registry: Registry = {
  schema: "slop.convert/1",
  router: { module: "trpc.ts", export: "appRouter" },
  losses: [],
  stats: {
    reachable: 3, queries: 1, mutations: 2,
    byAuth: { public: 1, protected: 1, host: 1 },
    withInput: 2, inputExact: 2, schemaCoveragePct: 100,
    definitionsFound: 3, unreachable: [],
    zodConstructors: [], zodChainMethods: [], filesScanned: 1,
  },
  procedures: [
    {
      id: "health", kind: "query", auth: "public", inputSchema: null,
      inputExact: true, file: "packages/server/src/trpc.ts", line: 10,
      bodyRef: { module: "packages/server/src/trpc.ts", line: 10 }, effects: ["read"],
    },
    {
      id: "files.renameFile", kind: "mutation", auth: "protected",
      inputSchema: {
        type: "object",
        properties: {
          fileId: { type: "string", format: "uuid" },
          newName: { type: "string", maxLength: 64 },
          overwrite: { type: "boolean" },
          mode: { type: "string", enum: ["move", "copy"] },
          options: { type: "object", properties: { deep: { type: "boolean" } } },
        },
        required: ["fileId", "newName"],
      },
      inputExact: true, file: "packages/server/src/files.ts", line: 42,
      bodyRef: { module: "packages/server/src/files.ts", line: 42 }, effects: ["read"],
      description: "Rename a file.",
    },
    {
      id: "files.deleteFile", kind: "mutation", auth: "host",
      inputSchema: { type: "object", properties: { fileId: { type: "string" } }, required: ["fileId"] },
      inputExact: true, file: "packages/server/src/files.ts", line: 55,
      bodyRef: { module: "packages/server/src/files.ts", line: 55 }, effects: ["write","host","destructive"],
    },
    {
      id: "mcp.createToken", kind: "mutation", auth: "protected",
      inputSchema: null, inputExact: true,
      file: "packages/server/src/mcp/router.ts", line: 7,
      bodyRef: { module: "packages/server/src/mcp/router.ts", line: 7 }, effects: ["write"],
    },
  ],
};

describe("table-driven axum + clap (no per-procedure generated code)", () => {
  test("axum: one wildcard route, data from cli-registry.json", () => {
    const out = generateAxumTableDriven();
    expect(out).toContain('include_str!("cli-registry.json")');
    expect(out).not.toContain("files.renameFile");
    expect(generateAxumTableDriven()).toBe(out);
  });
  test("clap: generic builder only, zero per-procedure code", () => {
    const out = generateClapModule();
    expect(out).toContain('include_str!("cli-registry.json")');
    expect(out).not.toContain('Command::new("files")');
    expect(out).not.toContain("rename-file");
  });
});

describe("generateMcpTools", () => {
  const tools = generateMcpTools(registry);
  test("mirrors DockFlow naming, exclusion, reserved fields, classes", () => {
    expect(tools.map((t) => t.name)).toEqual([
      "dockflow_files_deleteFile",
      "dockflow_files_renameFile",
      "dockflow_health",
    ]);
    const rename = tools.find((t) => t.path === "files.renameFile")!;
    expect(rename.toolClass).toBe("write");
    expect(rename.description).toBe("Rename a file.");
    expect(rename.inputKind).toBe("object");
    const props = rename.inputSchema.properties as Record<string, unknown>;
    expect(props._confirm).toBeDefined();
    expect(props._idempotencyKey).toBeDefined();
    expect(props.fileId).toBeDefined();
    const del = tools.find((t) => t.path === "files.deleteFile")!;
    expect(del.toolClass).toBe("gated"); // host + destructive name
    const health = tools.find((t) => t.path === "health")!;
    expect(health.toolClass).toBe("read");
    expect(health.inputKind).toBe("none");
    const hprops = health.inputSchema.properties as Record<string, unknown>;
    expect(hprops._confirm).toBeDefined();
    expect(hprops._idempotencyKey).toBeUndefined();
  });
  test("excluded set is named and enumerable: tools + excluded == procedures", () => {
    expect(mcpExcludedProcedures(registry)).toEqual(["mcp.createToken"]);
    expect(tools.length + mcpExcludedProcedures(registry).length)
      .toBe(registry.procedures.length);
  });
  test("interned JSON expands back to exactly the same tools", () => {
    const data = JSON.parse(generateMcpToolsJson(registry));
    expect(data.schema).toBe("slop.mcp-tools/2");
    const expand = (v: any): any =>
      Array.isArray(v) ? v.map(expand)
      : v && typeof v === "object"
        ? (Object.keys(v).length === 1 && typeof v.$slopRef === "number"
            ? expand(data.nodes[v.$slopRef])
            : Object.fromEntries(
                Object.entries(v).map(([k, x]) => [k, expand(x)])))
        : v;
    const expanded = data.tools.map((t: any) => ({
      ...t, inputSchema: expand({ $slopRef: t.inputSchema }),
    }));
    expect(expanded).toEqual(JSON.parse(JSON.stringify(tools)));
  });
});

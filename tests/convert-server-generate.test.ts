// Server track generators: pure registry -> axum / clap / MCP text.
import { describe, expect, test } from "bun:test";
import {
  generateAxum,
  generateClap,
  generateMcpTools,
} from "../src/convert/server/generate";
import type { Registry } from "../src/convert/server/types";

const registry: Registry = {
  schema: "slop.convert/1",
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
      bodyRef: { module: "packages/server/src/trpc.ts", line: 10 },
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
      bodyRef: { module: "packages/server/src/files.ts", line: 42 },
      description: "Rename a file.",
    },
    {
      id: "files.deleteFile", kind: "mutation", auth: "host",
      inputSchema: { type: "object", properties: { fileId: { type: "string" } }, required: ["fileId"] },
      inputExact: true, file: "packages/server/src/files.ts", line: 55,
      bodyRef: { module: "packages/server/src/files.ts", line: 55 },
    },
    {
      id: "mcp.createToken", kind: "mutation", auth: "protected",
      inputSchema: null, inputExact: true,
      file: "packages/server/src/mcp/router.ts", line: 7,
      bodyRef: { module: "packages/server/src/mcp/router.ts", line: 7 },
    },
  ],
};

describe("generateAxum", () => {
  const out = generateAxum(registry);
  test("route table + POST /rpc/<id> per procedure", () => {
    expect(out).toContain('id: "files.renameFile", kind: Kind::Mutation, auth: Auth::Protected');
    expect(out).toContain('.route("/rpc/files.renameFile", post(rpc_handler::<S>))');
    expect(out).toContain('.route("/rpc/health", post(rpc_handler::<S>))');
    expect(out).toContain("crate::runtime::dispatch");
  });
  test("deterministic", () => {
    expect(generateAxum(registry)).toBe(out);
  });
});

describe("generateClap", () => {
  const out = generateClap(registry);
  test("nested subcommands, kebab flags, typed parsers, --json, idempotency", () => {
    expect(out).toContain('clap::Command::new("files")');
    expect(out).toContain('clap::Command::new("rename-file")');
    expect(out).toContain('.long("file-id")');
    expect(out).toContain('.required(true)');
    expect(out).toContain('ArgAction::SetTrue'); // overwrite boolean
    expect(out).toContain('.value_parser(["move", "copy"])');
    expect(out).toContain('.long("json")');
    expect(out).toContain('.long("idempotency-key")');
    // nested object field has no scalar flag; it rides --json
    expect(out).not.toContain('.long("options")');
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
});

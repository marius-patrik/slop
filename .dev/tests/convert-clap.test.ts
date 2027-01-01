// Table-driven clap: registry data + one generic builder.
import { describe, expect, test } from "bun:test";
import { generateClapModule } from "../../packages/kernel/src/convert/server/generate";
import {
  buildCliRegistry,
  buildSchemaGraph,
  compactCliData,
  expandSchema,
  generateCliRegistryJson,
  generateInternedRegistryJson,
  stableStringify,
} from "../../packages/kernel/src/convert/server/clap/registry-data";
import type { Registry } from "../../packages/kernel/src/convert/server/types";

const shared = {
  type: "object",
  properties: {
    fileId: { type: "string", format: "uuid", description: "File to act on" },
    mode: { type: "string", enum: ["move", "copy"], default: "move" },
    tags: { type: "array", items: { type: "string" } },
    options: { type: "object", properties: { deep: { type: "boolean" } } },
    json: { type: "string" },
  },
  required: ["fileId"],
};

const registry: Registry = {
  schema: "slop.convert/1",
  router: { module: "trpc.ts", export: "appRouter" },
  losses: [],
  stats: {
    reachable: 4, queries: 1, mutations: 3,
    byAuth: { public: 1, protected: 2, host: 1 },
    withInput: 3, inputExact: 3, schemaCoveragePct: 100,
    definitionsFound: 4, unreachable: [],
    zodConstructors: [], zodChainMethods: [], filesScanned: 1,
  },
  procedures: [
    {
      id: "health", kind: "query", auth: "public", inputSchema: null,
      inputExact: true, file: "trpc.ts", line: 10,
      bodyRef: { module: "trpc.ts", line: 10 }, effects: ["read"],
    },
    {
      id: "files.copy", kind: "mutation", auth: "host",
      inputSchema: shared, inputExact: true, file: "files.ts", line: 197,
      bodyRef: { module: "files.ts", line: 197 }, effects: ["write","host","destructive"],
      description: "Copy a file/directory (clipboard paste). Destination must not exist.",
    },
    {
      id: "files.move", kind: "mutation", auth: "protected",
      inputSchema: structuredClone(shared), inputExact: true,
      file: "files.ts", line: 210, bodyRef: { module: "files.ts", line: 210 }, effects: ["write"],
    },
    {
      id: "integrations.githubRepositories", kind: "query", auth: "protected",
      inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100, default: 30 } } },
      inputExact: true, file: "gh.ts", line: 5,
      bodyRef: { module: "gh.ts", line: 5 }, effects: ["read"],
    },
  ],
};

describe("buildCliRegistry", () => {
  const data = buildCliRegistry(registry);

  test("help comes from doc comments, fallback is honest and counted", () => {
    const copy = data.procedures.find((p) => p.id === "files.copy")!;
    expect(copy.about).toBe("Copy a file/directory (clipboard paste).");
    expect(copy.longAbout).toContain("Destination must not exist.");
    expect(copy.longAbout).toContain("Procedure files.copy (mutation, host auth)");
    expect(copy.descriptionSource).toBe("doc");
    const move = data.procedures.find((p) => p.id === "files.move")!;
    expect(move.about).toBe("Move (files mutation)");
    expect(move.descriptionSource).toBe("fallback");
    expect(data.stats.withDocDescription).toBe(1);
    expect(data.stats.fallbackDescriptions).toBe(3);
  });

  test("args: typed, enum values, defaults, json for nested, reserved renamed", () => {
    const copy = data.procedures.find((p) => p.id === "files.copy")!;
    const byName = Object.fromEntries(copy.args.map((a) => [a.name, a]));
    expect(byName.fileId).toMatchObject({ long: "file-id", type: "string", required: true });
    expect(byName.fileId!.help).toContain("File to act on");
    expect(byName.fileId!.help).toContain("format: uuid");
    expect(byName.mode).toMatchObject({ type: "enum", possibleValues: ["move", "copy"], defaultValue: "move", required: false });
    expect(byName.tags).toMatchObject({ type: "array", itemType: "string" });
    expect(byName.options!.type).toBe("json");
    expect(byName.json!.long).toBe("input-json");
    const gh = data.procedures.find((p) => p.id === "integrations.githubRepositories")!;
    expect(gh.path).toEqual(["integrations", "github-repositories"]);
    expect(gh.args[0]).toMatchObject({ type: "integer", defaultValue: "30" });
    expect(gh.args[0]!.help).toContain(">= 1");
  });

  test("aliases only when long and sibling-unique", () => {
    const gh = data.procedures.find((p) => p.id === "integrations.githubRepositories")!;
    expect(gh.aliases.length).toBe(1);
    const copy = data.procedures.find((p) => p.id === "files.copy")!;
    expect(copy.aliases).toEqual([]);
  });

  test("schema graph interns shared structure and round-trips", () => {
    const graph = buildSchemaGraph(registry);
    // files.copy and files.move share one root node.
    expect(graph.roots.get("files.copy")).toBe(graph.roots.get("files.move"));
    const expanded = expandSchema(graph, graph.roots.get("files.copy")!);
    expect(stableStringify(expanded)).toBe(stableStringify(shared));
    expect(expandSchema(graph, null)).toBeNull();
  });

  test("compact data omits defaults and fallback help", () => {
    const compact = compactCliData(data) as { procedures: Record<string, unknown>[] };
    const move = compact.procedures.find((p) => p.id === "files.move")!;
    expect(move.about).toBeUndefined();
    expect(move.longAbout).toBeUndefined();
    const copy = compact.procedures.find((p) => p.id === "files.copy")!;
    expect(copy.about).toContain("Copy a file");
    expect(String(copy.longAbout)).not.toContain("Procedure files.copy");
    const json = generateCliRegistryJson(registry);
    expect(json).not.toContain('"schemas"');
    expect(JSON.parse(json).schema).toBe("slop.convert.cli/1");
  });

  test("interned registry json is far smaller than inlined", () => {
    const interned = generateInternedRegistryJson(registry);
    const inlined = JSON.stringify(registry);
    expect(interned.length).toBeLessThan(inlined.length);
    expect(JSON.parse(interned).schemas.length).toBeGreaterThan(0);
  });
});

describe("generateClapModule", () => {
  test("emits generic builder only, zero per-procedure code", () => {
    const out = generateClapModule();
    expect(out).toContain("pub fn build_cli");
    expect(out).toContain('include_str!("cli-registry.json")');
    expect(out).not.toContain("files.copy");
    expect(out).not.toContain('Command::new("copy")');
    // Same bytes regardless of registry size: data carries procedures.
    const empty = generateClapModule();
    expect(out).toBe(empty);
  });
});

// Pure generators: registry in, text out. The driver track places the
// emitted Rust into the output workspace; nothing here touches disk.
//
// Runtime contract the generated Rust expects (driver/runtime tracks):
//   crate::runtime::dispatch(state, procedure_id, input: Value,
//                            headers: &HeaderMap) -> Result<Value, ApiError>
// Auth, idempotency, RLS context and error mapping live behind dispatch
// (see .agents/PRD.md §8); generated code is only the route/command/tool
// table derived from the single registry declaration.

import type { JsonSchema, Procedure, Registry } from "./types";


// ---------- clap CLI (table-driven) ----------
//
// Root fix, 2027-01-01: the old generator emitted 26,922 lines / 2.4 MB
// of per-procedure builder code. Now procedures are DATA
// (clap/registry-data.ts -> cli-registry.json) and one generic builder
// (clap/builder.rs, emitted verbatim) constructs the command tree at
// startup. generateClapModule returns that builder module; the driver
// writes cli.rs + cli-registry.json (generateCliRegistryJson) beside it,
// and the table-driven axum module reads the same data file.

export { generateClapModule } from "./clap/builder";
import {
  generateCliRegistryJson,
  generateInternedRegistryJson,
} from "./clap/registry-data";

export { generateCliRegistryJson, generateInternedRegistryJson };
export { generateAxumTableDriven } from "./clap/axum";
export {
  buildCliRegistry,
  buildSchemaGraph,
  compactCliData,
  expandSchema,
  type CliArg,
  type CliProcedure,
  type CliRegistryData,
} from "./clap/registry-data";

// ---------- MCP tools ----------

export interface McpTool {
  name: string;
  path: string;
  type: "query" | "mutation";
  toolClass: "read" | "write" | "gated";
  description: string;
  inputSchema: JsonSchema;
  inputKind: "object" | "value" | "none";
  auth: Procedure["auth"];
  effects: string[];
}

function stripOptional(schema: JsonSchema): JsonSchema {
  const { ["x-slop-optional"]: _ignored, ...rest } = schema;
  return rest;
}

/**
 * MCP projection policy, named once: procedures in the MCP transport's
 * own namespace (`mcp.*` — token/grant management for the MCP surface
 * itself) are not exposed as MCP tools. This mirrors the source app's
 * own tool registry (DockFlow `packages/server/src/mcp/
 * build-tool-registry.ts`: `if (path.startsWith('mcp.')) continue;`)
 * and is a security boundary, not a loss: exposing token creation over
 * MCP would let a tool caller mint its own credentials. Every other
 * surface (axum /rpc, clap) still carries all procedures. The excluded
 * set is enumerable from the registry via mcpExcludedProcedures, so
 * tools + excluded == procedures always (DockFlow: 3,289 + 8 = 3,297).
 */
export const MCP_TRANSPORT_NAMESPACE = "mcp.";

export function mcpExcludedProcedures(registry: Registry): string[] {
  return registry.procedures
    .filter((p) => p.id.startsWith(MCP_TRANSPORT_NAMESPACE))
    .map((p) => p.id)
    .sort();
}

export function generateMcpTools(registry: Registry): McpTool[] {
  const confirm = {
    type: "string",
    description:
      "Confirmation token for gated tools: call once without it, get a token + summary, show the human, then re-call identical input with _confirm set.",
  };
  const idempotency = {
    type: "string", minLength: 1, maxLength: 255,
    description:
      "Idempotency key for this mutation: retrying the identical call with the same key returns the stored result without re-executing; reusing the key for a different call is a conflict. Use one unique key per intended mutation.",
  };
  const tools: McpTool[] = [];
  for (const p of registry.procedures) {
    if (p.id.startsWith(MCP_TRANSPORT_NAMESPACE)) continue; // policy above
    const reserved: Record<string, JsonSchema> = p.kind === "mutation"
      ? { _confirm: confirm, _idempotencyKey: idempotency }
      : { _confirm: confirm };
    let inputSchema: JsonSchema;
    let inputKind: McpTool["inputKind"];
    if (p.inputSchema === null) {
      inputSchema = { type: "object", properties: reserved };
      inputKind = "none";
    } else if (p.inputSchema.type === "object" && p.inputSchema.properties) {
      const base = stripOptional(p.inputSchema);
      inputSchema = {
        ...base,
        properties: { ...(base.properties as object), ...reserved },
      };
      if (p.inputSchema["x-slop-optional"] === true) delete inputSchema.required;
      inputKind = "object";
    } else {
      inputSchema = {
        type: "object",
        properties: {
          value: { ...stripOptional(p.inputSchema), description: "Procedure input" },
          ...reserved,
        },
      };
      inputKind = "value";
    }
    const toolClass: McpTool["toolClass"] =
      p.kind === "query" ? "read"
      : p.effects.includes("host") || p.effects.includes("destructive") ? "gated"
      : "write";
    tools.push({
      name: `dockflow_${p.id.replaceAll(".", "_")}`,
      path: p.id,
      type: p.kind,
      toolClass,
      description:
        p.description ??
        `Dockflow ${p.id} (${p.kind}, ${toolClass}).` +
          (toolClass === "gated"
            ? " Gated: first call returns a confirmation token + summary; only re-call with _confirm after the human approves."
            : " Runs with the signed-in account, identical to the UI.") +
          (p.kind === "mutation"
            ? " Accepts _idempotencyKey: an identical retry with the same key returns the stored result without re-executing."
            : ""),
      inputSchema,
      inputKind,
      auth: p.auth,
      effects: p.effects,
    });
  }
  return tools.sort((a, b) => a.name.localeCompare(b.name));
}

export function generateMcpToolsJson(registry: Registry): string {
  return JSON.stringify(generateMcpTools(registry), null, 1) + "\n";
}

/** Interned registry JSON (hash-consed schemas); was 72 MB inlined. */
export function generateRegistryJson(registry: Registry): string {
  return generateInternedRegistryJson(registry);
}

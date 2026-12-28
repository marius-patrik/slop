/**
 * MCP surface for a slop component instance (JSON-RPC 2.0, tools only).
 *
 * Tool naming: `${def.name}.${action}` — namespaced so tools from several
 * components can share one MCP server without colliding. `tools/call` also
 * accepts the bare action name for convenience.
 */
import {
  jsonSafe,
  stateOf,
  validateParams,
  type ParamDef,
  type SurfaceInstance,
} from "./cli.ts";

export interface McpTool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, object>;
    required: string[];
    additionalProperties: false;
  };
}

function paramSchema(def: ParamDef): object {
  const schema: Record<string, unknown> = { type: def.type };
  if (def.description) schema.description = def.description;
  if (def.default !== undefined) schema.default = jsonSafe(def.default);
  if (def.enum) schema.enum = def.enum.map((e) => jsonSafe(e));
  if (def.min !== undefined) schema.minimum = def.min;
  if (def.max !== undefined) schema.maximum = def.max;
  return schema;
}

export function mcpTools(instance: SurfaceInstance): McpTool[] {
  return Object.entries(instance.def.actions ?? {}).map(([action, def]) => {
    const properties: Record<string, object> = {};
    const required: string[] = [];
    for (const [name, pdef] of Object.entries(def.params ?? {})) {
      properties[name] = paramSchema(pdef);
      if (pdef.required && pdef.default === undefined) required.push(name);
    }
    return {
      name: `${instance.def.name}.${action}`,
      description: def.description ?? `${action} on ${instance.def.name}`,
      inputSchema: {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      },
    };
  });
}

function result(id: unknown, value: unknown): object {
  return { jsonrpc: "2.0", id, result: value };
}

function rpcError(id: unknown, code: number, message: string): object {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolText(payload: unknown, isError: boolean): object {
  return {
    content: [
      {
        type: "text",
        text: typeof payload === "string" ? payload : JSON.stringify(payload),
      },
    ],
    isError,
  };
}

/**
 * Handle one JSON-RPC message. Returns the response object, or null for
 * notifications (messages without an id), which get no reply.
 */
export async function handleMcp(
  instance: SurfaceInstance,
  msg: any,
): Promise<any | null> {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    // Malformed: reply only if it carries an id we can echo.
    if (msg && typeof msg === "object" && "id" in msg && msg.id !== undefined) {
      return rpcError(msg.id, -32600, "Invalid Request");
    }
    return null;
  }
  if (!("id" in msg) || msg.id === undefined) return null; // notification
  const id = msg.id;

  switch (msg.method) {
    case "initialize":
      return result(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: `slop-${instance.def.name}`, version: "0.1.0" },
      });
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, { tools: mcpTools(instance) });
    case "tools/call": {
      const name: unknown = msg.params?.name;
      const args: unknown = msg.params?.arguments ?? {};
      try {
        if (typeof name !== "string" || name === "")
          throw new Error("tools/call requires a tool name");
        if (!args || typeof args !== "object" || Array.isArray(args))
          throw new Error("tools/call arguments must be an object");
        const prefix = `${instance.def.name}.`;
        const action = name.startsWith(prefix) ? name.slice(prefix.length) : name;
        const def = instance.def.actions?.[action];
        if (!def) throw new Error(`unknown tool "${name}"`);
        const params = validateParams(def.params, args as Record<string, unknown>);
        const value = await instance.dispatch(action, params);
        return result(
          id,
          toolText(
            { result: jsonSafe(value) ?? null, state: stateOf(instance) },
            false,
          ),
        );
      } catch (e) {
        return result(
          id,
          toolText(e instanceof Error ? e.message : String(e), true),
        );
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

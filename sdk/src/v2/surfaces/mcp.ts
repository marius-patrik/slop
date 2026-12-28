// MCP mode of the v2 registry: JSON-RPC 2.0, tools only, stdio transport.
// Tools are `<Component>.<action>` for every registered component, input
// schemas projected from the same v2 schemas. tools/call dispatches
// through the registry: same validation, same {result,state} payload,
// same error codes as CLI/API/TUI (as isError tool results, per MCP).
import { toJsonSchema, type Schema } from "../schema.ts";
import { Registry, asSurfaceError } from "./registry.ts";
import { authorize, bearerToken, type AuthConfig } from "./auth.ts";

/** Tools per instance: `<instanceId>.<action>` (id defaults to component
 *  name, so single-instance tool names are unchanged). */
export function mcpToolsV2(registry: Registry) {
  return registry.instances().flatMap(({ id, component }) => {
    const def = registry.def(id);
    return Object.entries(def.actions).map(([action, a]) => ({
      name: `${id}.${action}`,
      description: a.description ?? `${action} on ${component} (${id})`,
      inputSchema: toJsonSchema(a.input as Schema<unknown>),
      effects: [...(a.effects ?? [])],
    }));
  });
}
export interface McpOpts { auth?: AuthConfig }

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: unknown, code: number, message: string) =>
  ({ jsonrpc: "2.0", id, error: { code, message } });

/** One JSON-RPC message -> response object, or null for notifications. */
export async function handleMcpV2(registry: Registry, msg: any, opts: McpOpts = {}): Promise<any | null> {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    return msg && typeof msg === "object" && msg.id !== undefined
      ? rpcError(msg.id, -32600, "Invalid Request") : null;
  }
  if (msg.id === undefined) return null; // notification
  const id = msg.id;
  switch (msg.method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "slop-v2-registry", version: "0.1.0" },
      });
    case "ping": return rpcResult(id, {});
    case "tools/list": {
      try { authorize(opts.auth, bearerToken(msg.params?._meta?.authorization), ["read"], "tools/list"); }
      catch (e) { const se = asSurfaceError(e); return rpcError(id, -32001, `${se.code}: ${se.message}`); }
      return rpcResult(id, { tools: mcpToolsV2(registry) });
    }
    case "tools/call": {
      try {
        const name: unknown = msg.params?.name;
        const args: unknown = msg.params?.arguments ?? {};
        if (typeof name !== "string" || !name.includes("."))
          throw Object.assign(new Error(`unknown tool "${String(name)}" (expected <Component>.<action>)`),
                              { code: "unknown_action" });
        const dot = name.indexOf(".");
        const target = name.slice(0, dot), action = name.slice(dot + 1);
        const actionDef = registry.def(target).actions[action];
        if (actionDef) authorize(opts.auth, bearerToken(msg.params?._meta?.authorization), actionDef.effects ?? [], `tools/call ${name}`);
        const res = await registry.dispatch(target, action, args);
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(res) }],
          structuredContent: res,
          isError: false,
        });
      } catch (e) {
        const se = asSurfaceError(e);
        const payload = { error: se.toJSON() };
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
          isError: true,
        });
      }
    }
    default: return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

export interface McpStdioIo {
  input: AsyncIterable<string | Uint8Array>;
  write: (line: string) => void | Promise<void>;
}

/** JSON-lines stdio loop: one request per line in, one response per line out. */
export async function runMcpStdioV2(registry: Registry, io: McpStdioIo, opts: McpOpts = {}): Promise<void> {
  const dec = new TextDecoder();
  let buf = "";
  const handleLine = async (line: string) => {
    if (!line.trim()) return;
    let msg: unknown;
    try { msg = JSON.parse(line); }
    catch { await io.write(JSON.stringify(rpcError(null, -32700, "Parse error")) + "\n"); return; }
    const res = await handleMcpV2(registry, msg, opts);
    if (res !== null) await io.write(JSON.stringify(res) + "\n");
  };
  for await (const chunk of io.input) {
    buf += typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      await handleLine(line);
    }
  }
  if (buf.trim()) await handleLine(buf);
}

/** Serve MCP on this process's stdin/stdout (Bun). */
export async function serveMcpStdioV2(registry: Registry, opts: McpOpts = {}): Promise<void> {
  const Bun = (globalThis as any).Bun;
  if (!Bun) throw new Error("serveMcpStdioV2 requires Bun (or pass io to runMcpStdioV2)");
  await runMcpStdioV2(registry, {
    input: Bun.stdin.stream(),
    write: (line) => { process.stdout.write(line); },
  }, opts);
}

// MCP mode of the v2 registry: JSON-RPC 2.0, tools only, stdio transport.
// Tools are `<Component>.<action>` for every registered component, input
// schemas projected from the same v2 schemas. tools/call dispatches
// through the registry: same validation, same {result,state} payload,
// same error codes as CLI/API/TUI (as isError tool results, per MCP).
//
// Auth (opts.auth): token per message in params._meta.authorization
// ("Bearer <token>" or raw) / params._meta.token (params.authorization /
// params.token also accepted; never inside tools/call arguments, which
// stay pure action input). Scopes = action effects + "read", optional
// per-action policy hook; unset/NO_AUTH_LOCALHOST = trusted local stdio.
// Configured auth gates every request method (initialize/ping included)
// before dispatch: 401 "unauthorized" / 403 "forbidden" as isError tool
// results for tools/call, as JSON-RPC errors (-32001/-32003, data
// {code,status}) otherwise. Over stdio, a token presented successfully
// once (e.g. on initialize) authenticates the rest of that session with
// that token's scopes.
import { toJsonSchema, type Schema } from "../schema.ts";
import { Registry, asSurfaceError } from "./registry.ts";
import {
  AuthError, NO_AUTH_LOCALHOST, authenticate, authorize, bearerToken,
  normalizeAuth, scopesFor, type AuthConfig,
} from "./auth.ts";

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
export interface McpOpts {
  auth?: AuthConfig | typeof NO_AUTH_LOCALHOST;
  /** Trusted-transport assertion that this session already presented a
   *  token holding these scopes (set by runMcpStdioV2). Only set this
   *  from a transport that verified the token itself. */
  sessionScopes?: readonly string[];
}

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: unknown, code: number, message: string, data?: unknown) =>
  ({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

const authRpcError = (id: unknown, e: AuthError) =>
  rpcError(id, e.status === 401 ? -32001 : -32003, e.message,
    { code: e.code, status: e.status });

function presentedToken(msg: any): string | null {
  const meta = msg?.params?._meta;
  const raw = meta?.authorization ?? meta?.token ??
    msg?.params?.authorization ?? msg?.params?.token;
  return typeof raw === "string" ? bearerToken(raw) : null;
}

/** One JSON-RPC message -> response object, or null for notifications. */
export async function handleMcpV2(registry: Registry, msg: any, opts: McpOpts = {}): Promise<any | null> {
  const auth = normalizeAuth(opts.auth);
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    return msg && typeof msg === "object" && msg.id !== undefined
      ? rpcError(msg.id, -32600, "Invalid Request") : null;
  }
  if (msg.id === undefined) return null; // notification
  const id = msg.id;
  const token = presentedToken(msg);
  const toolName: unknown = msg.method === "tools/call" ? msg.params?.name : undefined;
  const dot = typeof toolName === "string" ? toolName.indexOf(".") : -1;
  const ctx = {
    surface: "mcp" as const, operation: msg.method,
    ...(dot > 0 ? { component: (toolName as string).slice(0, dot),
                    action: (toolName as string).slice(dot + 1) } : {}),
    ...(opts.sessionScopes ? { sessionScopes: opts.sessionScopes } : {}),
  };

  // Authenticate before method handling/dispatch: no existence leak.
  // Scope + policy are checked per method by authorize below.
  try { await authenticate(auth, token, msg.method, opts.sessionScopes); }
  catch (e) {
    if (!(e instanceof AuthError)) throw e;
    if (msg.method !== "tools/call") return authRpcError(id, e);
    const payload = { error: e.toJSON() };
    return rpcResult(id, {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
      isError: true,
    });
  }

  switch (msg.method) {
    case "initialize":
    case "ping": {
      try { await authorize(auth, token, [], msg.method, ctx); }
      catch (e) {
        if (e instanceof AuthError) return authRpcError(id, e);
        throw e;
      }
      return msg.method === "ping" ? rpcResult(id, {}) : rpcResult(id, {
        protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "slop-v2-registry", version: "0.1.0" },
      });
    }
    case "tools/list": {
      try { await authorize(auth, token, ["read"], "tools/list", ctx); }
      catch (e) {
        if (e instanceof AuthError) return authRpcError(id, e);
        const se = asSurfaceError(e); return rpcError(id, -32001, `${se.code}: ${se.message}`);
      }
      return rpcResult(id, { tools: mcpToolsV2(registry) });
    }
    case "tools/call": {
      try {
        const name: unknown = msg.params?.name;
        const args: unknown = msg.params?.arguments ?? {};
        if (typeof name !== "string" || !name.includes("."))
          throw Object.assign(new Error(`unknown tool "${String(name)}" (expected <Component>.<action>)`),
                              { code: "unknown_action" });
        const d = name.indexOf(".");
        const target = name.slice(0, d), action = name.slice(d + 1);
        const actionDef = registry.def(target).actions[action];
        // Unknown action still gets policy (scope []), then dispatch's
        // shared unknown_action error.
        await authorize(auth, token, actionDef?.effects ?? [], `tools/call ${name}`, ctx);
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
    default: {
      try { await authorize(auth, token, [], msg.method, ctx); }
      catch (e) {
        if (e instanceof AuthError) return authRpcError(id, e);
        throw e;
      }
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
    }
  }
}

export interface McpStdioIo {
  input: AsyncIterable<string | Uint8Array>;
  write: (line: string) => void | Promise<void>;
}

/** JSON-lines stdio loop: one request per line in, one response per line out.
 *  A token presented successfully once authenticates the rest of the
 *  session with that token's scopes. */
export async function runMcpStdioV2(registry: Registry, io: McpStdioIo, opts: McpOpts = {}): Promise<void> {
  const auth = normalizeAuth(opts.auth); // config errors fail before serving, not per line
  const dec = new TextDecoder();
  let buf = "";
  let sessionScopes = opts.sessionScopes;
  const handleLine = async (line: string) => {
    if (!line.trim()) return;
    let msg: unknown;
    try { msg = JSON.parse(line); }
    catch { await io.write(JSON.stringify(rpcError(null, -32700, "Parse error")) + "\n"); return; }
    const res = await handleMcpV2(registry, msg, { ...opts, sessionScopes });
    // Successful gated request that presented a token => session is authed
    // with that token's scopes. (Success under token auth implies the
    // presented token matched; auth/policy failures return error shapes,
    // excluded here.)
    const token = presentedToken(msg);
    if (auth && token && res !== null && !res.error && res.result?.isError !== true) {
      const scopes = scopesFor(auth, token);
      if (scopes) sessionScopes = scopes;
    }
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

/** Serve MCP on this process's stdin/stdout (Bun). Default auth is
 *  NO_AUTH_LOCALHOST; pass {auth: authFromEnv()} to require a token. */
export async function serveMcpStdioV2(registry: Registry, opts: McpOpts = {}): Promise<void> {
  const Bun = (globalThis as any).Bun;
  if (!Bun) throw new Error("serveMcpStdioV2 requires Bun (or pass io to runMcpStdioV2)");
  await runMcpStdioV2(registry, {
    input: Bun.stdin.stream(),
    write: (line) => { process.stdout.write(line); },
  }, opts);
}

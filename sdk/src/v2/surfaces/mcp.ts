// MCP mode of the v2 registry: JSON-RPC 2.0, tools only, stdio transport.
// Tools are `<Component>.<action>` for every registered component, input
// schemas projected from the same v2 schemas. tools/call dispatches
// through the registry: same validation, same {result,state} payload,
// same error codes as CLI/API/TUI (as isError tool results, per MCP).
//
// Auth (additive, opt-in): default is MCP_NO_AUTH_LOCALHOST — no auth,
// exactly the historical local-stdio behaviour. Pass {auth:{token}} or
// {auth:{envVar:"SLOP_MCP_TOKEN", env}} (see mcpAuthFromEnv) to require
// the client to present the token per message in
// params._meta.authorization ("Bearer <token>" or raw) / params._meta.token
// (params.authorization / params.token also accepted; never inside
// tools/call arguments, which stay pure action input). Over stdio, a
// token presented successfully once (e.g. on initialize) authenticates
// the rest of that session. Missing/invalid -> named "unauthorized"
// (401), per-action policy hook returning false/throwing -> "forbidden"
// (403): as isError tool results for tools/call, as JSON-RPC errors
// (-32001/-32003, data {code,status}) for other methods. Tokens are
// compared in constant time and never logged or echoed.
import { toJsonSchema, type Schema } from "../schema.ts";
import { Registry, asSurfaceError } from "./registry.ts";

/** Explicit name of the default: no auth, trusted local stdio only. */
export const MCP_NO_AUTH_LOCALHOST = "no-auth-localhost" as const;
export const DEFAULT_MCP_TOKEN_ENV_VAR = "SLOP_MCP_TOKEN";

export type McpAuthErrorCode = "unauthorized" | "forbidden";

/** Named 401/403 error; message never contains the presented/expected token. */
export class McpAuthError extends Error {
  readonly status: 401 | 403;
  constructor(public code: McpAuthErrorCode, message: string) {
    super(message);
    this.name = "McpAuthError";
    this.status = code === "unauthorized" ? 401 : 403;
  }
  toJSON() { return { code: this.code, message: this.message, status: this.status }; }
}

export interface McpPolicyContext {
  surface: "mcp";
  /** JSON-RPC method, e.g. "initialize" | "tools/list" | "tools/call" | "ping". */
  operation: string;
  component?: string;
  action?: string;
  /** True only when a configured token matched (this message or session). */
  authenticated: boolean;
}

/**
 * Per-action authorization hook, run after authentication (401 first).
 * Return false (or throw) to deny with 403 "forbidden"; return
 * true/undefined to allow. A thrown McpAuthError is preserved; any other
 * throw fails closed as a generic 403 (its message is not leaked).
 * The context never carries the token.
 */
export type McpPolicyHook = (
  ctx: McpPolicyContext,
) => boolean | void | Promise<boolean | void>;

export interface McpAuthOptions {
  /** "no-auth-localhost" (default) or "token". Token mode with no token
   *  and no envVar is a config error, never silently open. */
  mode?: typeof MCP_NO_AUTH_LOCALHOST | "token";
  /** Expected token(s), injected by config. Empty strings are ignored. */
  token?: string | readonly string[];
  /** Name of the env var holding the expected token. When set, auth is
   *  required even if the var is currently unset (fail closed, 401). */
  envVar?: string;
  /** Injected environment (defaults to process.env when envVar is set).
   *  Read per message, so rotation in the object takes effect live. */
  env?: Record<string, string | undefined>;
  policy?: McpPolicyHook;
}

export interface McpOptions {
  auth?: McpAuthOptions | typeof MCP_NO_AUTH_LOCALHOST;
  /** Trusted-transport assertion that this session already authenticated
   *  (set by runMcpStdioV2 after a successful token presentation).
   *  Only set this from a transport that verified the token itself. */
  authenticatedSession?: boolean;
}

/** Auth options reading the expected token from an injected environment. */
export function mcpAuthFromEnv(
  env: Record<string, string | undefined> =
    (globalThis as any).process?.env ?? {},
  envVar: string = DEFAULT_MCP_TOKEN_ENV_VAR,
  policy?: McpPolicyHook,
): McpAuthOptions {
  return { mode: "token", env, envVar, ...(policy ? { policy } : {}) };
}

/**
 * Constant-time token equality: both sides are SHA-256 digested first
 * (when WebCrypto is available, hiding length), then compared with no
 * early exit. Falls back to a no-early-exit byte compare.
 */
export async function mcpConstantTimeTokenEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const subtle = (globalThis as any).crypto?.subtle;
  let x: Uint8Array, y: Uint8Array;
  if (subtle?.digest) {
    [x, y] = await Promise.all([
      subtle.digest("SHA-256", enc.encode(a)).then((d: ArrayBuffer) => new Uint8Array(d)),
      subtle.digest("SHA-256", enc.encode(b)).then((d: ArrayBuffer) => new Uint8Array(d)),
    ]);
  } else { x = enc.encode(a); y = enc.encode(b); }
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function normalizeAuth(auth: McpOptions["auth"]): McpAuthOptions {
  if (auth === undefined || auth === MCP_NO_AUTH_LOCALHOST) return {};
  const hasToken = (Array.isArray(auth.token) ? auth.token : [auth.token])
    .some((t) => typeof t === "string" && t.length > 0);
  if (auth.mode === MCP_NO_AUTH_LOCALHOST && (hasToken || auth.envVar))
    throw new Error("mcp auth: mode no-auth-localhost conflicts with token/envVar");
  if (auth.mode === "token" && !hasToken && !auth.envVar)
    throw new Error("mcp auth: mode token requires token or envVar (refusing to serve unauthenticated)");
  return auth;
}

function expectedTokens(auth: McpAuthOptions): string[] {
  const out: string[] = [];
  for (const t of Array.isArray(auth.token) ? auth.token : [auth.token])
    if (typeof t === "string" && t.length > 0 && !out.includes(t)) out.push(t);
  if (auth.envVar) {
    const env = auth.env ?? (globalThis as any).process?.env ?? {};
    const v = env[auth.envVar];
    if (typeof v === "string" && v.length > 0 && !out.includes(v)) out.push(v);
  }
  return out;
}

function presentedToken(msg: any): string | null {
  const meta = msg?.params?._meta;
  const raw = meta?.authorization ?? meta?.token ??
    msg?.params?.authorization ?? msg?.params?.token;
  if (typeof raw !== "string") return null;
  const m = /^Bearer[ \t]+(.+)$/i.exec(raw.trim());
  return (m ? m[1]! : raw).trim();
}

const forbiddenMessage = (ctx: Omit<McpPolicyContext, "authenticated">) =>
  `forbidden: policy denies ${ctx.operation}` +
  (ctx.component ? ` on ${ctx.component}${ctx.action ? `.${ctx.action}` : ""}` : "");

async function authorizeMcp(
  auth: McpAuthOptions, msg: any,
  ctx: Omit<McpPolicyContext, "authenticated">,
  authenticatedSession: boolean,
): Promise<void> {
  const expected = expectedTokens(auth);
  const authRequired = auth.mode === "token" || auth.envVar !== undefined || expected.length > 0;
  let authenticated = false;
  if (authRequired) {
    if (authenticatedSession) authenticated = true;
    else {
      const presented = presentedToken(msg);
      if (presented) {
        // Compare against every configured token, no early exit on match.
        const matches = await Promise.all(
          expected.map((t) => mcpConstantTimeTokenEqual(presented, t)));
        authenticated = matches.some(Boolean);
      }
    }
    if (!authenticated)
      throw new McpAuthError("unauthorized",
        "unauthorized: missing or invalid token (present params._meta.authorization)");
  }
  if (auth.policy) {
    let allowed: boolean | void;
    try { allowed = await auth.policy({ ...ctx, authenticated }); }
    catch (e) {
      if (e instanceof McpAuthError) throw e;
      throw new McpAuthError("forbidden", forbiddenMessage(ctx));
    }
    if (allowed === false) throw new McpAuthError("forbidden", forbiddenMessage(ctx));
  }
}

export function mcpToolsV2(registry: Registry) {
  return registry.names().flatMap((name) => {
    const def = registry.def(name);
    return Object.entries(def.actions).map(([action, a]) => ({
      name: `${def.name}.${action}`,
      description: a.description ?? `${action} on ${def.name}`,
      inputSchema: toJsonSchema(a.input as Schema<unknown>),
    }));
  });
}

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: unknown, code: number, message: string, data?: unknown) =>
  ({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

const authRpcError = (id: unknown, e: McpAuthError) =>
  rpcError(id, e.status === 401 ? -32001 : -32003, e.message,
    { code: e.code, status: e.status });

/** One JSON-RPC message -> response object, or null for notifications. */
export async function handleMcpV2(
  registry: Registry, msg: any, opts: McpOptions = {},
): Promise<any | null> {
  const auth = normalizeAuth(opts.auth);
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    return msg && typeof msg === "object" && msg.id !== undefined
      ? rpcError(msg.id, -32600, "Invalid Request") : null;
  }
  if (msg.id === undefined) return null; // notification
  const id = msg.id;

  // Auth before dispatch/method handling: no existence leak, and the
  // policy hook sees the requested component/action for tools/call.
  const toolName: unknown = msg.method === "tools/call" ? msg.params?.name : undefined;
  const dot = typeof toolName === "string" ? toolName.indexOf(".") : -1;
  try {
    await authorizeMcp(auth, msg, {
      surface: "mcp", operation: msg.method,
      ...(dot > 0 ? { component: (toolName as string).slice(0, dot),
                      action: (toolName as string).slice(dot + 1) } : {}),
    }, opts.authenticatedSession === true);
  } catch (e) {
    if (!(e instanceof McpAuthError)) throw e;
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
      return rpcResult(id, {
        protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "slop-v2-registry", version: "0.1.0" },
      });
    case "ping": return rpcResult(id, {});
    case "tools/list": return rpcResult(id, { tools: mcpToolsV2(registry) });
    case "tools/call": {
      try {
        const name: unknown = msg.params?.name;
        const args: unknown = msg.params?.arguments ?? {};
        if (typeof name !== "string" || !name.includes("."))
          throw Object.assign(new Error(`unknown tool "${String(name)}" (expected <Component>.<action>)`),
                              { code: "unknown_action" });
        const d = name.indexOf(".");
        const res = await registry.dispatch(name.slice(0, d), name.slice(d + 1), args);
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

/** JSON-lines stdio loop: one request per line in, one response per line out.
 *  A token presented successfully once authenticates the rest of the session. */
export async function runMcpStdioV2(
  registry: Registry, io: McpStdioIo, opts: McpOptions = {},
): Promise<void> {
  const auth = normalizeAuth(opts.auth); // config errors fail before serving, not per line
  const authRequired = auth.mode === "token" || auth.envVar !== undefined ||
    expectedTokens(auth).length > 0;
  const dec = new TextDecoder();
  let buf = "";
  let authenticatedSession = opts.authenticatedSession === true;
  const handleLine = async (line: string) => {
    if (!line.trim()) return;
    let msg: unknown;
    try { msg = JSON.parse(line); }
    catch { await io.write(JSON.stringify(rpcError(null, -32700, "Parse error")) + "\n"); return; }
    const res = await handleMcpV2(registry, msg, { ...opts, authenticatedSession });
    // Successful gated request that presented a token => session is authed.
    // (Success under token auth implies the presented token matched;
    // policy denial / auth failure return error shapes, excluded here.)
    if (authRequired && res !== null && !res.error && res.result?.isError !== true &&
        presentedToken(msg) !== null)
      authenticatedSession = true;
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
 *  no-auth-localhost; pass {auth: mcpAuthFromEnv()} to require a token. */
export async function serveMcpStdioV2(
  registry: Registry, opts: McpOptions = {},
): Promise<void> {
  const Bun = (globalThis as any).Bun;
  if (!Bun) throw new Error("serveMcpStdioV2 requires Bun (or pass io to runMcpStdioV2)");
  await runMcpStdioV2(registry, {
    input: Bun.stdin.stream(),
    write: (line) => { process.stdout.write(line); },
  }, opts);
}

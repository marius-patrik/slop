import { describe, expect, test } from "bun:test";
import { tsHost } from "../src/v2/core.ts";
import {
  API_NO_AUTH_LOCALHOST, ApiAuthError, MCP_NO_AUTH_LOCALHOST, McpAuthError,
  Registry, apiAuthFromEnv, apiConstantTimeTokenEqual, createApiHandlerV2,
  handleMcpV2, mcpAuthFromEnv, mcpConstantTimeTokenEqual, runMcpStdioV2,
  serveApiV2, type ApiPolicyContext, type McpPolicyContext,
} from "../src/v2/surfaces/index.ts";
import { Counter } from "../examples/counter-v2/Counter.tsx";

const SECRET = "test-secret-token-do-not-echo";
const WRONG = "wrong-token-do-not-echo";

function freshRegistry() {
  const registry = new Registry();
  registry.register(Counter, tsHost([Counter]), { props: { label: "Hits", initial: 10 } });
  return registry;
}
const apiPost = (handler: (r: Request) => Promise<Response>, action: string,
                 headers: Record<string, string> = {}, body: unknown = {}) =>
  handler(new Request(`http://x/components/Counter/actions/${action}`,
    { method: "POST", headers, body: JSON.stringify(body) }));
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const mcpCall = (name: string, args: unknown = {}, meta?: unknown) => ({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: { name, arguments: args, ...(meta !== undefined ? { _meta: meta } : {}) },
});

describe("api auth", () => {
  test("default and explicit no-auth-localhost stay open (backwards compat)", async () => {
    for (const opts of [{}, { auth: API_NO_AUTH_LOCALHOST },
                        { auth: { mode: API_NO_AUTH_LOCALHOST } }] as const) {
      const r = freshRegistry();
      const res = await apiPost(createApiHandlerV2(r, opts as any), "increment");
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).state).toEqual({ count: 11 });
    }
    expect(API_NO_AUTH_LOCALHOST).toBe("no-auth-localhost");
  });

  test("missing/wrong/malformed token: 401 unauthorized, no echo, state untouched", async () => {
    const r = freshRegistry();
    const handler = createApiHandlerV2(r, { auth: { token: SECRET } });
    for (const headers of [{}, bearer(WRONG), { Authorization: SECRET },
                           { Authorization: `Basic ${SECRET}` },
                           { "X-Api-Key": WRONG }] as Record<string, string>[]) {
      const res = await apiPost(handler, "increment", headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
      const body = await res.text();
      expect(JSON.parse(body).error).toEqual({
        code: "unauthorized", status: 401,
        message: "unauthorized: missing or invalid bearer token",
      });
      expect(body).not.toContain(SECRET);
      expect(body).not.toContain(WRONG);
    }
    // reads are gated too, and auth precedes route/component existence
    expect((await handler(new Request("http://x/components/Counter/state"))).status).toBe(401);
    expect((await handler(new Request("http://x/components/Nope/state"))).status).toBe(401);
    expect((await handler(new Request("http://x/nope"))).status).toBe(401);
    // CORS preflight stays credential-free
    expect((await handler(new Request("http://x/", { method: "OPTIONS" }))).status).toBe(204);
    expect(r.state("Counter")).toEqual({ count: 10 });
    expect(r.instance("Counter").events.length).toBe(0);
  });

  test("correct Bearer / X-Api-Key / second configured token dispatch", async () => {
    const r = freshRegistry();
    const handler = createApiHandlerV2(r, { auth: { token: [SECRET, "second-token"] } });
    let res = await apiPost(handler, "increment", bearer(SECRET), { amount: 5 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).state).toEqual({ count: 15 });
    res = await apiPost(handler, "increment", { "X-Api-Key": "second-token" });
    expect(((await res.json()) as any).state).toEqual({ count: 16 });
    res = await handler(new Request("http://x/manifest", { headers: bearer(SECRET) }));
    expect(res.status).toBe(200);
  });

  test("env-injected token: helper + explicit envVar, live rotation, unset fails closed", async () => {
    const env: Record<string, string | undefined> = { SLOP_API_TOKEN: SECRET };
    const r = freshRegistry();
    const handler = createApiHandlerV2(r, { auth: apiAuthFromEnv(env) });
    expect((await apiPost(handler, "increment", bearer(SECRET))).status).toBe(200);
    env.SLOP_API_TOKEN = "rotated-token";
    expect((await apiPost(handler, "increment", bearer(SECRET))).status).toBe(401);
    expect((await apiPost(handler, "increment", bearer("rotated-token"))).status).toBe(200);
    delete env.SLOP_API_TOKEN; // envVar set but unset: fail closed, never open
    expect((await apiPost(handler, "increment", bearer("rotated-token"))).status).toBe(401);

    const explicit = createApiHandlerV2(freshRegistry(),
      { auth: { envVar: "MY_TOKEN", env: { MY_TOKEN: SECRET } } });
    expect((await apiPost(explicit, "increment", bearer(SECRET))).status).toBe(200);
  });

  test("token mode without token/envVar is a config error, not open", () => {
    expect(() => createApiHandlerV2(freshRegistry(), { auth: { mode: "token" } }))
      .toThrow("requires token or envVar");
    expect(() => createApiHandlerV2(freshRegistry(),
      { auth: { mode: API_NO_AUTH_LOCALHOST, token: SECRET } })).toThrow("conflicts");
  });

  test("per-action policy: deny one action 403 forbidden, allow others, ctx has no token", async () => {
    const seen: ApiPolicyContext[] = [];
    const r = freshRegistry();
    const handler = createApiHandlerV2(r, { auth: { token: SECRET, policy: (ctx) => {
      seen.push(ctx);
      return ctx.action !== "reset";
    } } });
    expect((await apiPost(handler, "increment", bearer(SECRET))).status).toBe(200);
    const denied = await apiPost(handler, "reset", bearer(SECRET));
    expect(denied.status).toBe(403);
    const body = await denied.text();
    expect(JSON.parse(body).error).toEqual({
      code: "forbidden", status: 403,
      message: "forbidden: policy denies action on Counter.reset",
    });
    expect(body).not.toContain(SECRET);
    expect(r.state("Counter")).toEqual({ count: 11 }); // reset never dispatched
    expect(seen.at(-1)).toEqual({
      surface: "api", operation: "action", component: "Counter", action: "reset",
      method: "POST", pathname: "/components/Counter/actions/reset", authenticated: true,
    });
    expect(JSON.stringify(seen)).not.toContain(SECRET);
    // 401 precedes policy: unauthenticated denied action is unauthorized
    expect((await apiPost(handler, "reset")).status).toBe(401);
  });

  test("policy works in no-auth mode; throwing policy fails closed without leaking", async () => {
    const r = freshRegistry();
    const handler = createApiHandlerV2(r, { auth: { policy: (ctx) => {
      if (ctx.action === "reset") throw new Error(`internal detail ${SECRET}`);
    } } });
    expect((await apiPost(handler, "increment")).status).toBe(200);
    const denied = await apiPost(handler, "reset");
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(SECRET);
    expect(r.state("Counter")).toEqual({ count: 11 });
    // a thrown ApiAuthError is preserved as-is
    const named = createApiHandlerV2(freshRegistry(), { auth: { policy: () => {
      throw new ApiAuthError("forbidden", "forbidden: named policy denial");
    } } });
    expect(((await (await apiPost(named, "increment")).json()) as any).error.message)
      .toBe("forbidden: named policy denial");
  });

  test("serveApiV2 passes auth through over real HTTP", async () => {
    const server = serveApiV2(freshRegistry(), { port: 0, auth: { token: SECRET } });
    try {
      const url = `http://127.0.0.1:${server.port}/components/Counter/actions/increment`;
      const post = (headers: Record<string, string> = {}) => fetch(url,
        { method: "POST", headers, body: "{}" });
      expect((await post()).status).toBe(401);
      const ok = await post(bearer(SECRET));
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as any).state).toEqual({ count: 11 });
    } finally { server.stop(true); }
  });
});

describe("mcp auth", () => {
  test("default and explicit no-auth-localhost stay open (backwards compat)", async () => {
    for (const opts of [{}, { auth: MCP_NO_AUTH_LOCALHOST }] as const) {
      const res = await handleMcpV2(freshRegistry(),
        mcpCall("Counter.increment"), opts as any);
      expect(res.result.isError).toBe(false);
      expect(res.result.structuredContent.state).toEqual({ count: 11 });
    }
    expect(MCP_NO_AUTH_LOCALHOST).toBe("no-auth-localhost");
  });

  test("missing/wrong token on tools/call: isError unauthorized 401, no echo, untouched", async () => {
    const r = freshRegistry();
    const opts = { auth: { token: SECRET } };
    for (const meta of [undefined, { authorization: `Bearer ${WRONG}` },
                        { token: WRONG }, { authorization: 42 }]) {
      const res = await handleMcpV2(r, mcpCall("Counter.increment", {}, meta), opts);
      expect(res.result.isError).toBe(true);
      expect(res.result.structuredContent.error.code).toBe("unauthorized");
      expect(res.result.structuredContent.error.status).toBe(401);
      expect(JSON.stringify(res)).not.toContain(SECRET);
      expect(JSON.stringify(res)).not.toContain(WRONG);
    }
    // token inside arguments is action input, never a credential
    const inArgs = await handleMcpV2(r,
      mcpCall("Counter.increment", { token: SECRET }), opts);
    expect(inArgs.result.structuredContent.error.code).toBe("unauthorized");
    expect(r.state("Counter")).toEqual({ count: 10 });
    expect(r.instance("Counter").events.length).toBe(0);
  });

  test("correct token via _meta.authorization Bearer / _meta.token raw dispatches", async () => {
    const r = freshRegistry();
    const opts = { auth: { token: SECRET } };
    let res = await handleMcpV2(r,
      mcpCall("Counter.increment", { amount: 5 }, { authorization: `Bearer ${SECRET}` }), opts);
    expect(res.result.isError).toBe(false);
    expect(res.result.structuredContent.state).toEqual({ count: 15 });
    res = await handleMcpV2(r, mcpCall("Counter.increment", {}, { token: SECRET }), opts);
    expect(res.result.structuredContent.state).toEqual({ count: 16 });
  });

  test("initialize/tools/list/ping gated: JSON-RPC -32001 with named data", async () => {
    const r = freshRegistry();
    const opts = { auth: { token: SECRET } };
    for (const method of ["initialize", "tools/list", "ping"]) {
      const res = await handleMcpV2(r, { jsonrpc: "2.0", id: 7, method, params: {} }, opts);
      expect(res.error.code).toBe(-32001);
      expect(res.error.data).toEqual({ code: "unauthorized", status: 401 });
      expect(JSON.stringify(res)).not.toContain(SECRET);
      const ok = await handleMcpV2(r, { jsonrpc: "2.0", id: 7, method,
        params: { _meta: { authorization: `Bearer ${SECRET}` } } }, opts);
      expect(ok.error).toBeUndefined();
      expect(ok.result).toBeDefined();
    }
    // notifications still get no reply, authed or not
    expect(await handleMcpV2(r,
      { jsonrpc: "2.0", method: "notifications/initialized" }, opts)).toBeNull();
  });

  test("env-injected token + config errors mirror the API surface", async () => {
    const env: Record<string, string | undefined> = { SLOP_MCP_TOKEN: SECRET };
    const opts = { auth: mcpAuthFromEnv(env) };
    const ok = await handleMcpV2(freshRegistry(),
      mcpCall("Counter.increment", {}, { token: SECRET }), opts);
    expect(ok.result.isError).toBe(false);
    delete env.SLOP_MCP_TOKEN; // fail closed
    const closed = await handleMcpV2(freshRegistry(),
      mcpCall("Counter.increment", {}, { token: SECRET }), opts);
    expect(closed.result.structuredContent.error.code).toBe("unauthorized");

    await expect(handleMcpV2(freshRegistry(), mcpCall("Counter.increment"),
      { auth: { mode: "token" } })).rejects.toThrow("requires token or envVar");
    await expect(runMcpStdioV2(freshRegistry(),
      { input: (async function* () {})(), write: () => {} }, { auth: { mode: "token" } }))
      .rejects.toThrow("requires token or envVar");
  });

  test("per-action policy: deny reset 403 forbidden, allow increment, ctx has no token", async () => {
    const seen: McpPolicyContext[] = [];
    const r = freshRegistry();
    const opts = { auth: { token: SECRET, policy: (ctx: McpPolicyContext) => {
      seen.push(ctx);
      return ctx.action !== "reset";
    } } };
    const meta = { authorization: `Bearer ${SECRET}` };
    expect((await handleMcpV2(r, mcpCall("Counter.increment", {}, meta), opts))
      .result.isError).toBe(false);
    const denied = await handleMcpV2(r, mcpCall("Counter.reset", {}, meta), opts);
    expect(denied.result.isError).toBe(true);
    expect(denied.result.structuredContent.error).toEqual({
      code: "forbidden", status: 403,
      message: "forbidden: policy denies tools/call on Counter.reset",
    });
    expect(JSON.stringify(denied)).not.toContain(SECRET);
    expect(r.state("Counter")).toEqual({ count: 11 });
    expect(seen.at(-1)).toEqual({
      surface: "mcp", operation: "tools/call", component: "Counter",
      action: "reset", authenticated: true,
    });
    // policy denial on a non-tool method is a -32003 JSON-RPC error
    const listDenied = await handleMcpV2(r,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } },
      { auth: { token: SECRET, policy: (ctx: McpPolicyContext) => ctx.operation !== "tools/list" } });
    expect(listDenied.error.code).toBe(-32003);
    expect(listDenied.error.data).toEqual({ code: "forbidden", status: 403 });
    // throwing policy fails closed without leaking its message
    const thrown = await handleMcpV2(r, mcpCall("Counter.increment", {}, meta),
      { auth: { token: SECRET, policy: () => { throw new Error(SECRET); } } });
    expect(thrown.result.structuredContent.error.code).toBe("forbidden");
    expect(JSON.stringify(thrown)).not.toContain(SECRET);
    expect(new McpAuthError("unauthorized", "x").status).toBe(401);
  });

  test("stdio session: token on initialize authenticates later calls; without it, gated", async () => {
    const run = async (lines: unknown[]) => {
      const out: string[] = [];
      await runMcpStdioV2(freshRegistry(), {
        input: (async function* () {
          yield lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
        })(),
        write: (line) => { out.push(line); },
      }, { auth: { token: SECRET } });
      return out.join("").trim().split("\n").map((l) => JSON.parse(l));
    };
    const authed = await run([
      { jsonrpc: "2.0", id: 1, method: "initialize",
        params: { _meta: { authorization: `Bearer ${SECRET}` } } },
      mcpCall("Counter.increment", { amount: 5 }),
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
    ]);
    expect(authed[0].error).toBeUndefined();
    expect(authed[1].result.structuredContent.state).toEqual({ count: 15 });
    expect(authed[2].result.tools.length).toBe(3);

    const unauthed = await run([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      mcpCall("Counter.increment"),
    ]);
    expect(unauthed[0].error.data).toEqual({ code: "unauthorized", status: 401 });
    expect(unauthed[1].result.structuredContent.error.code).toBe("unauthorized");
  });
});

describe("constant-time compare", () => {
  test("equal / unequal / different length / empty, both surfaces", async () => {
    for (const eq of [apiConstantTimeTokenEqual, mcpConstantTimeTokenEqual]) {
      expect(await eq(SECRET, SECRET)).toBe(true);
      expect(await eq(SECRET, WRONG)).toBe(false);
      expect(await eq(SECRET, SECRET + "x")).toBe(false);
      expect(await eq("", "")).toBe(true);
      expect(await eq("", SECRET)).toBe(false);
    }
  });
});

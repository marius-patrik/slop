// Auth hardening beyond scoped tokens (v2-registry-auth.test.ts):
// auth-before-routing, strict Bearer/X-Api-Key, env token fail-closed,
// per-action policy hook, named AuthError, MCP session auth.
import { describe, expect, test } from "bun:test";
import { tsHost } from "../src/v2/core.ts";
import {
  AuthError, NO_AUTH_LOCALHOST, Registry, authFromEnv,
  constantTimeTokenEqual, createApiHandlerV2, handleMcpV2,
  runMcpStdioV2, serveApiV2, type AuthPolicyContext,
} from "../src/v2/surfaces/index.ts";
import { Counter } from "../examples/counter-v2/Counter.tsx";
import { Todo } from "../examples/components/Todo.tsx";

const SECRET = "test-secret-token-do-not-echo";
const WRONG = "wrong-token-do-not-echo";
// Counter actions declare no effects, so any valid token may dispatch;
// scope denial itself is covered in v2-registry-auth.test.ts.
const full = { tokens: { [SECRET]: ["*"], "second-token": ["*"] } };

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
  test("default and explicit NO_AUTH_LOCALHOST stay open (backwards compat)", async () => {
    for (const opts of [{}, { auth: NO_AUTH_LOCALHOST }] as const) {
      const r = freshRegistry();
      const res = await apiPost(createApiHandlerV2(r, opts), "increment");
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).state).toEqual({ count: 11 });
    }
    expect(NO_AUTH_LOCALHOST).toBe("no-auth-localhost");
  });

  test("missing/wrong/malformed token: 401 unauthorized, no echo, state untouched", async () => {
    const r = freshRegistry();
    const handler = createApiHandlerV2(r, { auth: full });
    for (const headers of [{}, bearer(WRONG), { Authorization: SECRET },
                           { Authorization: `Basic ${SECRET}` },
                           { "X-Api-Key": WRONG }] as Record<string, string>[]) {
      const res = await apiPost(handler, "increment", headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
      const body = await res.text();
      const error = JSON.parse(body).error;
      expect(error.code).toBe("unauthorized");
      expect(error.status).toBe(401);
      expect(body).not.toContain(SECRET);
      expect(body).not.toContain(WRONG);
    }
    // reads, root, unknown routes/components gated: auth precedes existence
    expect((await handler(new Request("http://x/"))).status).toBe(401);
    expect((await handler(new Request("http://x/components/Counter/state"))).status).toBe(401);
    expect((await handler(new Request("http://x/components/Nope/state"))).status).toBe(401);
    expect((await handler(new Request("http://x/nope"))).status).toBe(401);
    expect((await handler(new Request("http://x/", { method: "OPTIONS" }))).status).toBe(204);
    expect(r.state("Counter")).toEqual({ count: 10 });
    expect(r.instance("Counter").events.length).toBe(0);
  });

  test("correct Bearer / X-Api-Key / second configured token dispatch", async () => {
    const r = freshRegistry();
    const handler = createApiHandlerV2(r, { auth: full });
    let res = await apiPost(handler, "increment", bearer(SECRET), { amount: 5 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).state).toEqual({ count: 15 });
    res = await apiPost(handler, "increment", { "X-Api-Key": "second-token" });
    expect(((await res.json()) as any).state).toEqual({ count: 16 });
    res = await handler(new Request("http://x/manifest", { headers: bearer(SECRET) }));
    expect(res.status).toBe(200);
    res = await handler(new Request("http://x/", { headers: bearer(SECRET) }));
    expect(res.status).toBe(200);
  });

  test("env-injected token: helper, live rotation, unset fails closed", async () => {
    const env: Record<string, string | undefined> = { SLOP_API_TOKEN: SECRET };
    const handler = createApiHandlerV2(freshRegistry(), { auth: authFromEnv(env) });
    expect((await apiPost(handler, "increment", bearer(SECRET))).status).toBe(200);
    env.SLOP_API_TOKEN = "rotated-token";
    expect((await apiPost(handler, "increment", bearer(SECRET))).status).toBe(401);
    expect((await apiPost(handler, "increment", bearer("rotated-token"))).status).toBe(200);
    delete env.SLOP_API_TOKEN; // configured but unset: fail closed, never open
    expect((await apiPost(handler, "increment", bearer("rotated-token"))).status).toBe(401);
    const scoped = createApiHandlerV2(freshRegistry(),
      { auth: authFromEnv({ MY_TOKEN: SECRET }, "MY_TOKEN", ["read"]) });
    expect((await scoped(new Request("http://x/manifest", { headers: bearer(SECRET) }))).status).toBe(200);
  });

  test("empty auth config is a config error, not open; empty tokens fail closed", async () => {
    expect(() => createApiHandlerV2(freshRegistry(), { auth: {} }))
      .toThrow("requires tokens, env, or policy");
    const handler = createApiHandlerV2(freshRegistry(), { auth: { tokens: {} } });
    expect((await apiPost(handler, "increment", bearer(SECRET))).status).toBe(401);
  });

  test("per-action policy: deny one action 403, allow others, ctx has no token", async () => {
    const seen: AuthPolicyContext[] = [];
    const r = freshRegistry();
    const handler = createApiHandlerV2(r, { auth: { ...full, policy: (ctx) => {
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
    expect(r.state("Counter")).toEqual({ count: 11 });
    expect(seen.at(-1)).toEqual({
      surface: "api", operation: "action", component: "Counter", action: "reset",
      method: "POST", pathname: "/components/Counter/actions/reset",
      authenticated: true, scopes: ["*"],
    });
    expect(JSON.stringify(seen)).not.toContain(SECRET);
    expect((await apiPost(handler, "reset")).status).toBe(401); // 401 precedes policy
  });

  test("policy-only gates without token; throwing policy fails closed, no leak", async () => {
    const r = freshRegistry();
    const handler = createApiHandlerV2(r, { auth: { policy: (ctx) => {
      if (ctx.action === "reset") throw new Error(`internal detail ${SECRET}`);
    } } });
    expect((await apiPost(handler, "increment")).status).toBe(200);
    const denied = await apiPost(handler, "reset");
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(SECRET);
    expect(r.state("Counter")).toEqual({ count: 11 });
    const named = createApiHandlerV2(freshRegistry(), { auth: { policy: () => {
      throw new AuthError("forbidden", "forbidden: named policy denial");
    } } });
    expect(((await (await apiPost(named, "increment")).json()) as any).error.message)
      .toBe("forbidden: named policy denial");
    const asyncPolicy = createApiHandlerV2(freshRegistry(),
      { auth: { policy: async (ctx) => ctx.action !== "reset" } });
    expect((await apiPost(asyncPolicy, "reset")).status).toBe(403);
  });

  test("serveApiV2 passes auth through over real HTTP", async () => {
    const server = serveApiV2(freshRegistry(), { port: 0, auth: full });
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
  test("default and explicit NO_AUTH_LOCALHOST stay open", async () => {
    for (const opts of [{}, { auth: NO_AUTH_LOCALHOST }] as const) {
      const res = await handleMcpV2(freshRegistry(), mcpCall("Counter.increment"), opts);
      expect(res.result.isError).toBe(false);
      expect(res.result.structuredContent.state).toEqual({ count: 11 });
    }
  });

  test("missing/wrong token tools/call: isError unauthorized 401, no echo, untouched", async () => {
    const r = freshRegistry();
    const opts = { auth: full };
    for (const meta of [undefined, { authorization: `Bearer ${WRONG}` },
                        { token: WRONG }, { authorization: 42 }]) {
      const res = await handleMcpV2(r, mcpCall("Counter.increment", {}, meta), opts);
      expect(res.result.isError).toBe(true);
      expect(res.result.structuredContent.error.code).toBe("unauthorized");
      expect(res.result.structuredContent.error.status).toBe(401);
      expect(JSON.stringify(res)).not.toContain(SECRET);
      expect(JSON.stringify(res)).not.toContain(WRONG);
    }
    const inArgs = await handleMcpV2(r, mcpCall("Counter.increment", { token: SECRET }), opts);
    expect(inArgs.result.structuredContent.error.code).toBe("unauthorized");
    const unknown = await handleMcpV2(r, mcpCall("Nope.increment"), opts);
    expect(unknown.result.structuredContent.error.code).toBe("unauthorized");
    expect(r.state("Counter")).toEqual({ count: 10 });
    expect(r.instance("Counter").events.length).toBe(0);
  });

  test("correct token via _meta.authorization Bearer / _meta.token raw dispatches", async () => {
    const r = freshRegistry();
    const opts = { auth: full };
    let res = await handleMcpV2(r,
      mcpCall("Counter.increment", { amount: 5 }, { authorization: `Bearer ${SECRET}` }), opts);
    expect(res.result.isError).toBe(false);
    expect(res.result.structuredContent.state).toEqual({ count: 15 });
    res = await handleMcpV2(r, mcpCall("Counter.increment", {}, { token: SECRET }), opts);
    expect(res.result.structuredContent.state).toEqual({ count: 16 });
  });

  test("initialize/tools/list/ping gated: JSON-RPC -32001 with named data", async () => {
    const r = freshRegistry();
    const opts = { auth: full };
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
    expect(await handleMcpV2(r,
      { jsonrpc: "2.0", method: "notifications/initialized" }, opts)).toBeNull();
  });

  test("env-injected token + config errors mirror the API surface", async () => {
    const env: Record<string, string | undefined> = { SLOP_MCP_TOKEN: SECRET };
    const opts = { auth: authFromEnv(env, "SLOP_MCP_TOKEN") };
    const ok = await handleMcpV2(freshRegistry(),
      mcpCall("Counter.increment", {}, { token: SECRET }), opts);
    expect(ok.result.isError).toBe(false);
    delete env.SLOP_MCP_TOKEN;
    const closed = await handleMcpV2(freshRegistry(),
      mcpCall("Counter.increment", {}, { token: SECRET }), opts);
    expect(closed.result.structuredContent.error.code).toBe("unauthorized");
    await expect(handleMcpV2(freshRegistry(), mcpCall("Counter.increment"),
      { auth: {} })).rejects.toThrow("requires tokens, env, or policy");
    await expect(runMcpStdioV2(freshRegistry(),
      { input: (async function* () {})(), write: () => {} }, { auth: {} }))
      .rejects.toThrow("requires tokens, env, or policy");
  });

  test("per-action policy: deny reset 403, allow increment, ctx has no token", async () => {
    const seen: AuthPolicyContext[] = [];
    const r = freshRegistry();
    const opts = { auth: { ...full, policy: (ctx: AuthPolicyContext) => {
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
      action: "reset", authenticated: true, scopes: ["*"],
    });
    const listDenied = await handleMcpV2(r,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } },
      { auth: { ...full, policy: (ctx: AuthPolicyContext) => ctx.operation !== "tools/list" } });
    expect(listDenied.error.code).toBe(-32003);
    expect(listDenied.error.data).toEqual({ code: "forbidden", status: 403 });
    const thrown = await handleMcpV2(r, mcpCall("Counter.increment", {}, meta),
      { auth: { ...full, policy: () => { throw new Error(SECRET); } } });
    expect(thrown.result.structuredContent.error.code).toBe("forbidden");
    expect(JSON.stringify(thrown)).not.toContain(SECRET);
    expect(new AuthError("unauthorized", "x").status).toBe(401);
  });

  test("stdio session: token on initialize authenticates later calls with its scopes", async () => {
    const run = async (lines: unknown[]) => {
      const out: string[] = [];
      await runMcpStdioV2(freshRegistry(), {
        input: (async function* () {
          yield lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
        })(),
        write: (line) => { out.push(line); },
      }, { auth: full });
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

    // session keeps presented token's scopes, never widens to "*"
    const r = new Registry();
    r.register(Todo as never, tsHost([Todo as never]));
    const out: string[] = [];
    await runMcpStdioV2(r, {
      input: (async function* () {
        yield [
          { jsonrpc: "2.0", id: 1, method: "initialize",
            params: { _meta: { authorization: "Bearer reader" } } },
          { jsonrpc: "2.0", id: 2, method: "tools/call",
            params: { name: "Todo.add", arguments: { title: "x" } } },
        ].map((l) => JSON.stringify(l)).join("\n") + "\n";
      })(),
      write: (line) => { out.push(line); },
    }, { auth: { tokens: { reader: ["read"] } } });
    const replies = out.join("").trim().split("\n").map((l) => JSON.parse(l));
    expect(replies[0].error).toBeUndefined();
    expect(replies[1].result.isError).toBe(true);
    expect(replies[1].result.structuredContent.error.code).toBe("forbidden");
  });
});

describe("constant-time compare", () => {
  test("equal / unequal / different length / empty", async () => {
    expect(await constantTimeTokenEqual(SECRET, SECRET)).toBe(true);
    expect(await constantTimeTokenEqual(SECRET, WRONG)).toBe(false);
    expect(await constantTimeTokenEqual(SECRET, SECRET + "x")).toBe(false);
    expect(await constantTimeTokenEqual("", "")).toBe(true);
    expect(await constantTimeTokenEqual("", SECRET)).toBe(false);
  });
});

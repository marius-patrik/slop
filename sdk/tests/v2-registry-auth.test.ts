// Multi-instance registry routing + auth (scopes = effects) on API/MCP.
import { test, expect } from "bun:test";
import { tsHost } from "../src/v2/core.ts";
import { Registry } from "../src/v2/surfaces/registry.ts";
import { runCliV2, cliHelp } from "../src/v2/surfaces/cli.ts";
import { createApiHandlerV2 } from "../src/v2/surfaces/api.ts";
import { handleMcpV2, mcpToolsV2 } from "../src/v2/surfaces/mcp.ts";
import { Counter } from "../examples/counter-v2/Counter.tsx";
import { Todo } from "../examples/components/Todo.tsx";
import { Timer } from "../examples/components/Timer.tsx";

const multi = () => {
  const r = new Registry();
  r.register(Counter as never, tsHost([Counter as never]), { id: "hits", props: { label: "Hits" } });
  r.register(Counter as never, tsHost([Counter as never]), { id: "misses", props: { label: "Misses", initial: 10 } });
  r.register(Todo as never, tsHost([Todo as never]));
  return r;
};

test("multi-instance: same def twice, independent state, id routing everywhere", async () => {
  const r = multi();
  expect(r.instances()).toEqual([
    { id: "hits", component: "Counter" }, { id: "misses", component: "Counter" }, { id: "Todo", component: "Todo" },
  ]);
  expect(() => r.register(Counter as never, tsHost([Counter as never]), { id: "hits" })).toThrow(/already registered/);
  await r.dispatch("hits", "increment", { amount: 2 });
  expect(r.state("hits")).toEqual({ count: 2 });
  expect(r.state("misses")).toEqual({ count: 10 });
  // ambiguous component name refused with the ids named; unique name works
  await expect(r.dispatch("Counter", "increment", {})).rejects.toThrow(/ambiguous.*hits, misses/);
  await r.dispatch("Todo", "add", { title: "x" });
  // CLI by id
  const out: string[] = [];
  expect(await runCliV2(r, ["misses", "add", "--amount", "5"], { out: (s) => out.push(s), err: () => {} })).toBe(0);
  expect(JSON.parse(out[0]!).state).toEqual({ count: 15 });
  expect(cliHelp(r)).toContain("hits (Counter)");
  // API /instances/:id
  const api = createApiHandlerV2(r);
  const res = await api(new Request("http://x/instances/hits/actions/increment", { method: "POST", body: '{"amount":3}' }));
  expect((await res.json()).state).toEqual({ count: 5 });
  const root = await (await api(new Request("http://x/"))).json();
  expect(root.links.instances.hits.actions.add).toBe("/instances/hits/actions/add");
  expect(root.links.instances.Todo.actions.add).toBe("/components/Todo/actions/add");
  // MCP tools per instance
  expect(mcpToolsV2(r).map((t) => t.name)).toContain("misses.reset");
  const call = await handleMcpV2(r, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "misses.reset", arguments: {} } });
  expect(call.result.structuredContent.state).toEqual({ count: 0 });
  // manifest: one entry per instance
  expect(r.manifest().components.map((c) => c.id)).toEqual(["hits", "misses", "Todo"]);
});

test("auth: API bearer scopes = effects; 401 unknown, 403 missing scope", async () => {
  const r = new Registry();
  r.register(Timer as never, tsHost([Timer as never]));
  const auth = { tokens: { reader: ["read"], writer: ["read", "write"], full: ["*"] } };
  const api = createApiHandlerV2(r, { auth });
  const post = (token?: string) => api(new Request("http://x/components/Timer/actions/start", {
    method: "POST", body: '{"now":1000}',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }));
  expect((await post()).status).toBe(401);
  expect((await post("nope")).status).toBe(401);
  const forbidden = await post("writer"); // start needs write+clock
  expect(forbidden.status).toBe(403);
  expect((await forbidden.json()).error.message).toContain("lacks scope(s) clock");
  expect(r.state("Timer")).toMatchObject({ status: "idle" }); // untouched
  expect((await post("full")).status).toBe(200);
  // read scope gates state/manifest
  expect((await api(new Request("http://x/components/Timer/state"))).status).toBe(401);
  expect((await api(new Request("http://x/components/Timer/state", { headers: { authorization: "Bearer reader" } }))).status).toBe(200);
  expect((await api(new Request("http://x/manifest", { headers: { authorization: "Bearer writer" } }))).status).toBe(200);
});

test("auth: MCP _meta token, tools/list read, tools/call effects", async () => {
  const r = new Registry();
  r.register(Todo as never, tsHost([Todo as never]));
  const auth = { tokens: { reader: ["read"], writer: ["read", "write"] } };
  const list = (token?: string) => handleMcpV2(r,
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: token ? { _meta: { authorization: `Bearer ${token}` } } : {} }, { auth });
  expect((await list()).error.message).toContain("unauthorized");
  expect((await list("reader")).result.tools.length).toBe(4);
  const call = (token: string) => handleMcpV2(r, { jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "Todo.add", arguments: { title: "x" }, _meta: { authorization: `Bearer ${token}` } } }, { auth });
  const denied = await call("reader");
  expect(denied.result.isError).toBe(true);
  expect(denied.result.structuredContent.error.code).toBe("forbidden");
  expect((await call("writer")).result.isError).toBe(false);
  // no auth configured = trusted local (unchanged behaviour)
  const open = await handleMcpV2(r, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
  expect(open.result.tools.length).toBe(4);
});

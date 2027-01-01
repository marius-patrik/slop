import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { defineComponent, s, tsHost } from "../src/v2/core.ts";
import { wasmHost } from "../src/v2/hosts.ts";
import {
  Registry, SurfaceError, createApiHandlerV2, createTuiSession,
  handleMcpV2, mcpToolsV2, runCliV2, serveApiV2,
} from "../src/v2/surfaces/index.ts";
import { Counter } from "../examples/counter-v2/Counter.tsx";

// The one Counter sequence every surface must reproduce exactly:
// initial 10 -> increment{} 11 -> increment{5} 16 -> add{-6} 10 -> reset 0
const EXPECTED = [
  { result: 11, state: { count: 11 } },
  { result: 16, state: { count: 16 } },
  { result: 10, state: { count: 10 } },
  { result: 0, state: { count: 0 } },
];
const pick = (r: any) => ({ result: r.result, state: r.state });

function freshRegistry() {
  const registry = new Registry();
  registry.register(Counter, tsHost([Counter]), { props: { label: "Hits", initial: 10 } });
  return registry;
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { io: { out: (x: string) => out.push(x), err: (x: string) => err.push(x) },
           out: () => out.join(""), err: () => err.join("") };
}

describe("registry", () => {
  test("manifest projects schemas, actions, tests, modes", () => {
    const m = freshRegistry().manifest();
    expect(m.surfaces).toEqual(["cli", "mcp", "api", "tui"]);
    const c = m.components[0]!;
    expect(c.name).toBe("Counter");
    expect(Object.keys(c.actions)).toEqual(["increment", "add", "reset"]);
    expect((c.actions.add as any).input.required).toEqual(["amount"]);
    expect(c.tests).toEqual(["increment twice", "add then reset"]);
  });

  test("duplicate registration and unknown component are shared errors", () => {
    const r = freshRegistry();
    expect(() => r.register(Counter, tsHost([Counter]))).toThrow(SurfaceError);
    expect(() => r.def("Nope")).toThrow('unknown component "Nope" (known: Counter)');
  });

  test("definition tests honored (and a failing one really fails)", async () => {
    expect(await freshRegistry().runDefinitionTests()).toEqual([
      { component: "Counter", name: "increment twice", ok: true, steps: 2 },
      { component: "Counter", name: "add then reset", ok: true, steps: 2 },
    ]);
    const Broken = defineComponent({
      name: "Broken", props: s.object({}), params: s.object({}),
      state: s.object({ flag: s.boolean() }), initial: () => ({ flag: false }),
      actions: { set: {
        input: s.object({ flag: s.boolean({ default: true }) }), rust: "broken_set",
        args: { flag: { from: "input", path: "flag" } }, applyTo: "flag",
        returns: s.boolean(), ts: ({ flag }) => flag as boolean,
      } },
      view: () => ({ tag: "div", props: {}, children: [] }),
      tests: [{ name: "wrong expectation", steps: [{ action: "set", input: {}, expectState: { flag: false } }] }],
    });
    const r = new Registry();
    r.register(Broken, tsHost([Broken]));
    const [res] = await r.runDefinitionTests("Broken");
    expect(res!.ok).toBe(false);
    expect(res!.error).toContain("!= expected");
    // boolean flag coercion on CLI, same registry
    const c = capture();
    expect(await runCliV2(r, ["Broken", "set", "--flag"], c.io)).toBe(0);
    expect(JSON.parse(c.out()).state).toEqual({ flag: true });
  });
});

describe("parity: same Counter sequence on every surface", () => {
  test("CLI argv", async () => {
    const r = freshRegistry();
    const seq: any[] = [];
    for (const argv of [
      ["Counter", "increment"],
      ["Counter", "increment", "--amount", "5"],
      ["Counter", "add", "--amount=-6"],
      ["Counter", "reset"],
    ]) {
      const c = capture();
      expect(await runCliV2(r, argv, c.io)).toBe(0);
      seq.push(pick(JSON.parse(c.out())));
    }
    expect(seq).toEqual(EXPECTED);
    expect(r.instance("Counter").events.map((e) => e.action))
      .toEqual(["increment", "increment", "add", "reset"]);
  });

  test("CLI --json, help/list/state/view/test/manifest", async () => {
    const r = freshRegistry();
    const c = capture();
    expect(await runCliV2(r, ["Counter", "add", "--json", '{"amount":3}'], c.io)).toBe(0);
    expect(pick(JSON.parse(c.out()))).toEqual({ result: 13, state: { count: 13 } });
    for (const [argv, needle] of [
      [["help"], "Counter increment"], [["list"], "Counter"],
      [["state", "Counter"], '"count": 13'], [["view", "Counter"], "Hits"],
      [["manifest"], '"surfaces"'],
    ] as [string[], string][]) {
      const cc = capture();
      expect(await runCliV2(r, argv, cc.io)).toBe(0);
      expect(cc.out()).toContain(needle);
    }
    const t = capture();
    expect(await runCliV2(r, ["test", "Counter"], t.io)).toBe(0);
    expect(JSON.parse(t.out()).every((x: any) => x.ok)).toBe(true);
  });

  test("MCP tools/call (in-process handler)", async () => {
    const r = freshRegistry();
    expect(mcpToolsV2(r).map((t) => t.name))
      .toEqual(["Counter.increment", "Counter.add", "Counter.reset"]);
    expect((mcpToolsV2(r)[1]!.inputSchema as any).required).toEqual(["amount"]);
    const init = await handleMcpV2(r, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(init.result.serverInfo.name).toBe("slop-v2-registry");
    expect(await handleMcpV2(r, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    const seq: any[] = [];
    let id = 2;
    for (const [name, args] of [
      ["Counter.increment", {}], ["Counter.increment", { amount: 5 }],
      ["Counter.add", { amount: -6 }], ["Counter.reset", {}],
    ] as [string, object][]) {
      const res = await handleMcpV2(r, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } });
      expect(res.result.isError).toBe(false);
      seq.push(pick(res.result.structuredContent));
      expect(pick(JSON.parse(res.result.content[0].text))).toEqual(seq.at(-1));
    }
    expect(seq).toEqual(EXPECTED);
  });

  test("MCP tools/call over real stdio subprocess", async () => {
    const root = new URL("../../../", import.meta.url).pathname;
    const script = `
      import { tsHost } from ${JSON.stringify(root + "packages/sdk/src/v2/core.ts")};
      import { Registry, serveMcpStdioV2 } from ${JSON.stringify(root + "packages/sdk/src/v2/surfaces/index.ts")};
      import { Counter } from ${JSON.stringify(root + "packages/sdk/examples/counter-v2/Counter.tsx")};
      const r = new Registry();
      r.register(Counter, tsHost([Counter]), { props: { initial: 10 } });
      await serveMcpStdioV2(r);`;
    const proc = Bun.spawn(["bun", "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ...[["Counter.increment", {}], ["Counter.increment", { amount: 5 }],
          ["Counter.add", { amount: -6 }], ["Counter.reset", {}]]
        .map(([name, args], i) => ({ jsonrpc: "2.0", id: 3 + i, method: "tools/call", params: { name, arguments: args } })),
    ];
    proc.stdin.write(lines.map((l) => JSON.stringify(l) + "\n").join(""));
    await proc.stdin.end();
    const stdout = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const responses = stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(responses.map((x: any) => x.id)).toEqual([1, 2, 3, 4, 5, 6]); // notification: no reply
    expect(responses[1].result.tools.map((t: any) => t.name))
      .toEqual(["Counter.increment", "Counter.add", "Counter.reset"]);
    expect(responses.slice(2).map((x: any) => pick(x.result.structuredContent))).toEqual(EXPECTED);
  }, 20000);

  test("HTTP API over a real server (ephemeral port)", async () => {
    const server = serveApiV2(freshRegistry(), { port: 0 });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const root = await (await fetch(base + "/")).json() as any;
      expect(root.components).toEqual(["Counter"]);
      expect(root.links.components.Counter.actions.add).toBe("/components/Counter/actions/add");
      const seq: any[] = [];
      for (const [action, body] of [
        ["increment", {}], ["increment", { input: { amount: 5 } }],
        ["add", { amount: -6 }], ["reset", {}],
      ] as [string, object][]) {
        const res = await fetch(`${base}/components/Counter/actions/${action}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
        seq.push(pick(await res.json()));
      }
      expect(seq).toEqual(EXPECTED);
      expect(await (await fetch(base + "/components/Counter/state")).json()).toEqual({ count: 0 });
      const view = await (await fetch(base + "/components/Counter/view")).json() as any;
      expect(view.html).toContain("<output>0</output>");
      const tests = await fetch(base + "/components/Counter/tests", { method: "POST" });
      expect(tests.status).toBe(200);
      expect(((await tests.json()) as any).results.every((x: any) => x.ok)).toBe(true);
    } finally { server.stop(true); }
  });

  test("TUI keys", async () => {
    const r = freshRegistry();
    const tui = createTuiSession(r, "Counter");
    expect(tui.render()).toContain("[1] increment");
    expect(tui.render()).toContain("state: {\"count\":10}");
    const seq: any[] = [];
    // 1=increment (Enter: default), 1 + "5", 2=add + "-6", 3=reset (no fields)
    for (const keys of ["1\n", "15\n", "2-6\n", "3"]) {
      const res = await tui.sendKeys(keys);
      expect(res.dispatched?.error).toBeUndefined();
      seq.push(pick(res.dispatched));
      expect(res.output).toContain(`state: ${JSON.stringify(res.dispatched!.state)}`);
    }
    expect(seq).toEqual(EXPECTED);
    expect((await tui.handleKey("q")).quit).toBe(true);
  });

  test("host-agnostic: same CLI sequence step via real Rust WASM host", async () => {
    const wasm = readFileSync(new URL("../examples/counter-v2/counter.wasm", import.meta.url));
    const r = new Registry();
    r.register(Counter, await wasmHost(wasm), { props: { initial: 10 } });
    const c = capture();
    expect(await runCliV2(r, ["Counter", "increment", "--amount", "5"], c.io)).toBe(0);
    expect(pick(JSON.parse(c.out()))).toEqual({ result: 15, state: { count: 15 } });
  });
});

describe("shared validation/errors on every surface", () => {
  test("amount below min: identical message, state untouched", async () => {
    const msg = "amount: 0 < min 1";
    const r = freshRegistry();
    const c = capture();
    expect(await runCliV2(r, ["Counter", "increment", "--amount", "0"], c.io)).toBe(2);
    expect(c.err()).toContain(msg);

    const mcp = await handleMcpV2(r, { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "Counter.increment", arguments: { amount: 0 } } });
    expect(mcp.result.isError).toBe(true);
    expect(mcp.result.structuredContent.error).toEqual({ code: "validation", message: msg });

    const api = await createApiHandlerV2(r)(new Request("http://x/components/Counter/actions/increment",
      { method: "POST", body: JSON.stringify({ amount: 0 }) }));
    expect(api.status).toBe(400);
    expect((await api.json() as any).error).toEqual({ code: "validation", message: msg });

    const tui = createTuiSession(r, "Counter");
    const res = await tui.sendKeys("10\n");
    expect(res.dispatched?.error).toEqual({ code: "validation", message: msg });
    expect(res.output).toContain(`error: ${msg}`);
    expect(r.state("Counter")).toEqual({ count: 10 });
    expect(r.instance("Counter").events.length).toBe(0);
  });

  test("missing required / unknown field / wrong type", async () => {
    const r = freshRegistry();
    const c = capture();
    expect(await runCliV2(r, ["Counter", "add"], c.io)).toBe(2); // Enter-less: dispatch validates
    expect(c.err()).toContain("amount: required");
    const c2 = capture();
    expect(await runCliV2(r, ["Counter", "add", "--bogus", "1"], c2.io)).toBe(2);
    expect(c2.err()).toContain('unknown field "bogus"');
    const c3 = capture();
    expect(await runCliV2(r, ["Counter", "add", "--amount", "abc"], c3.io)).toBe(2);
    expect(c3.err()).toContain('amount: expected integer, got "abc"');

    const handler = createApiHandlerV2(r);
    for (const [body, needle] of [
      [{}, "amount: required"], [{ amount: 1, bogus: 2 }, "bogus: unknown field"],
      [{ amount: "1" }, "amount: expected integer"], ["{bad", "valid JSON"],
    ] as [unknown, string][]) {
      const res = await handler(new Request("http://x/components/Counter/actions/add",
        { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
      expect(res.status).toBe(400);
      expect((await res.json() as any).error.message).toContain(needle);
    }
    // TUI: empty Enter on required field -> same required error
    const tuiRes = await createTuiSession(r, "Counter").sendKeys("2\n");
    expect(tuiRes.dispatched?.error?.message).toContain("amount: required");
    expect(r.state("Counter")).toEqual({ count: 10 });
  });

  test("unknown component/action, routes, methods, rpc method", async () => {
    const r = freshRegistry();
    const c = capture();
    expect(await runCliV2(r, ["Nope", "increment"], c.io)).toBe(2);
    expect(c.err()).toContain('unknown component "Nope"');
    const c2 = capture();
    expect(await runCliV2(r, ["Counter", "nope"], c2.io)).toBe(2);
    expect(c2.err()).toContain('unknown action "nope" on Counter');

    const mcp = await handleMcpV2(r, { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "Counter.nope", arguments: {} } });
    expect(mcp.result.structuredContent.error.code).toBe("unknown_action");
    const rpc = await handleMcpV2(r, { jsonrpc: "2.0", id: 2, method: "resources/list" });
    expect(rpc.error.code).toBe(-32601);

    const handler = createApiHandlerV2(r);
    const post = (p: string) => handler(new Request("http://x" + p, { method: "POST", body: "{}" }));
    expect((await post("/components/Nope/actions/increment")).status).toBe(404);
    const ua = await post("/components/Counter/actions/nope");
    expect(ua.status).toBe(400);
    expect((await ua.json() as any).error.code).toBe("unknown_action");
    expect((await handler(new Request("http://x/nope"))).status).toBe(404);
    expect((await handler(new Request("http://x/components/Counter/state", { method: "POST" }))).status).toBe(405);
    expect((await handler(new Request("http://x/", { method: "OPTIONS" }))).status).toBe(204);

    expect(() => createTuiSession(r, "Nope")).toThrow('unknown component "Nope"');
    const tui = createTuiSession(r, "Counter");
    expect((await tui.handleKey("9")).output).toContain("no action [9]");
    expect((await tui.handleKey("x")).output).toContain("unknown key");
    // Esc cancels a pending field prompt without dispatching
    await tui.handleKey("2");
    expect((await tui.handleKey("\x1b")).output).toContain("cancelled");
    expect(r.state("Counter")).toEqual({ count: 10 });
  });
});

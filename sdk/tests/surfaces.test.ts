import { describe, expect, test } from "bun:test";
import { runCli, type SurfaceInstance, type VNode } from "../src/cli.ts";
import { handleMcp, mcpTools } from "../src/mcp.ts";
import { createApiHandler } from "../src/api.ts";

// Minimal local Counter def as a plain object (define.ts is track A;
// surfaces only rely on the structural SurfaceInstance interface).
const counterDef = {
  name: "Counter",
  description: "A counter",
  props: {},
  params: {},
  actions: {
    increment: {
      description: "Increment by an amount",
      params: {
        by: { type: "integer", description: "Step", default: 1, min: 1 },
      },
    },
    add: {
      description: "Add an amount",
      params: {
        amount: { type: "integer", description: "Amount", required: true },
        note: { type: "string", description: "Optional note" },
      },
    },
    reset: {
      description: "Reset to zero",
      params: {
        confirm: { type: "boolean", description: "Must not be false" },
      },
    },
  },
} as any;

class FakeInstance implements SurfaceInstance {
  def = counterDef;
  props: Record<string, unknown> = {};
  params: Record<string, unknown> = {};
  state = { count: 0 };

  async dispatch(action: string, params: Record<string, unknown> = {}): Promise<unknown> {
    switch (action) {
      case "increment":
        this.state.count += (params.by as number) ?? 1;
        return this.state.count;
      case "add":
        this.state.count += params.amount as number;
        return { count: this.state.count, note: params.note ?? null };
      case "reset":
        if (params.confirm === false) throw new Error("reset not confirmed");
        this.state.count = 0;
        return this.state.count;
      default:
        throw new Error(`unknown action "${action}"`);
    }
  }

  view(): VNode {
    return {
      tag: "div",
      props: { class: "counter" },
      children: [
        { tag: "span", props: {}, children: [`Count: ${this.state.count}`] },
      ],
    };
  }

  snapshot(): object {
    return { ...this.state };
  }
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

describe("cli", () => {
  test("help lists commands, actions and params", async () => {
    const c = capture();
    expect(await runCli(new FakeInstance(), ["help"], c.io)).toBe(0);
    expect(c.out()).toContain("Counter");
    expect(c.out()).toContain("increment");
    expect(c.out()).toContain("--amount <integer> (required)");
    expect(c.out()).toContain("--confirm <boolean>");
    const c2 = capture();
    expect(await runCli(new FakeInstance(), ["--help"], c2.io)).toBe(0);
    expect(c2.out()).toContain("Actions:");
  });

  test("state, view and manifest", async () => {
    const inst = new FakeInstance();
    await inst.dispatch("add", { amount: 3 });

    const s = capture();
    expect(await runCli(inst, ["state"], s.io)).toBe(0);
    expect(JSON.parse(s.out())).toEqual({ count: 3 });

    const v = capture();
    expect(await runCli(inst, ["view"], v.io)).toBe(0);
    expect(v.out()).toContain('div class="counter"');
    expect(v.out()).toContain("  span");
    expect(v.out()).toContain("    Count: 3");

    const m = capture();
    expect(await runCli(inst, ["manifest"], m.io)).toBe(0);
    expect(JSON.parse(m.out()).name).toBe("Counter");
    expect(Object.keys(JSON.parse(m.out()).actions)).toEqual([
      "increment",
      "add",
      "reset",
    ]);
  });

  test("action coerces number/boolean/string and prints result+state", async () => {
    const inst = new FakeInstance();
    const c = capture();
    expect(await runCli(inst, ["add", "--amount", "5", "--note=hi"], c.io)).toBe(0);
    expect(JSON.parse(c.out())).toEqual({
      result: { count: 5, note: "hi" },
      state: { count: 5 },
    });

    const c2 = capture();
    expect(await runCli(inst, ["increment", "--by=2"], c2.io)).toBe(0);
    expect(JSON.parse(c2.out()).state).toEqual({ count: 7 });

    const c3 = capture();
    expect(await runCli(inst, ["increment"], c3.io)).toBe(0); // default by=1
    expect(JSON.parse(c3.out()).state).toEqual({ count: 8 });

    const c4 = capture();
    expect(await runCli(inst, ["reset", "--confirm"], c4.io)).toBe(0);
    expect(JSON.parse(c4.out()).state).toEqual({ count: 0 });
  });

  test("unknown command/action/flag and bad params exit 2", async () => {
    const inst = new FakeInstance();
    for (const argv of [
      ["nope"],
      ["add", "--bogus", "1"],
      ["add"], // missing required amount
      ["add", "--amount", "abc"],
      ["add", "--amount", "1.5"], // not an integer
      ["increment", "--by", "0"], // below min
      ["add", "5"], // positional
      ["state", "extra"],
      [],
    ]) {
      const c = capture();
      expect(await runCli(inst, argv, c.io)).toBe(2);
      expect(c.err().length).toBeGreaterThan(0);
    }
    expect(inst.state.count).toBe(0);
  });

  test("dispatch failure exits 1", async () => {
    const c = capture();
    expect(
      await runCli(new FakeInstance(), ["reset", "--confirm=false"], c.io),
    ).toBe(1);
    expect(c.err()).toContain("reset not confirmed");
  });
});

describe("mcp", () => {
  test("tools are namespaced with JSON-schema input", () => {
    const tools = mcpTools(new FakeInstance());
    expect(tools.map((t) => t.name)).toEqual([
      "Counter.increment",
      "Counter.add",
      "Counter.reset",
    ]);
    const add = tools[1]!;
    expect(add.description).toBe("Add an amount");
    expect(add.inputSchema).toEqual({
      type: "object",
      properties: {
        amount: { type: "integer", description: "Amount" },
        note: { type: "string", description: "Optional note" },
      },
      required: ["amount"],
      additionalProperties: false,
    });
    expect(tools[0]!.inputSchema.properties.by).toEqual({
      type: "integer",
      description: "Step",
      default: 1,
      minimum: 1,
    });
  });

  test("initialize, ping, tools/list", async () => {
    const inst = new FakeInstance();
    expect(
      await handleMcp(inst, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "slop-Counter", version: "0.1.0" },
      },
    });
    expect(await handleMcp(inst, { jsonrpc: "2.0", id: 2, method: "ping" })).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {},
    });
    const list = await handleMcp(inst, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(list.result.tools).toHaveLength(3);
  });

  test("tools/call returns result+state text; bare name also works", async () => {
    const inst = new FakeInstance();
    const res = await handleMcp(inst, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "Counter.add", arguments: { amount: 4 } },
    });
    expect(res.result.isError).toBe(false);
    expect(JSON.parse(res.result.content[0].text)).toEqual({
      result: { count: 4, note: null },
      state: { count: 4 },
    });

    const bare = await handleMcp(inst, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "increment", arguments: {} },
    });
    expect(JSON.parse(bare.result.content[0].text).state).toEqual({ count: 5 });
  });

  test("call errors are isError; notifications null; unknown method -32601", async () => {
    const inst = new FakeInstance();
    for (const params of [
      { name: "Counter.nope", arguments: {} },
      { name: "Counter.add", arguments: {} }, // missing required
      { name: "Counter.add", arguments: { amount: "4" } }, // wrong type
      { name: "Counter.reset", arguments: { confirm: false } }, // dispatch throws
    ]) {
      const res = await handleMcp(inst, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params,
      });
      expect(res.result.isError).toBe(true);
      expect(typeof res.result.content[0].text).toBe("string");
    }

    expect(
      await handleMcp(inst, { jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeNull();

    const unknown = await handleMcp(inst, {
      jsonrpc: "2.0",
      id: 7,
      method: "resources/list",
    });
    expect(unknown.error.code).toBe(-32601);
  });
});

describe("api", () => {
  const req = (path: string, init?: RequestInit) =>
    new Request(`http://localhost${path}`, init);
  const post = (path: string, body: unknown) =>
    req(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  test("GET /, /state, /manifest, /view with CORS", async () => {
    const inst = new FakeInstance();
    await inst.dispatch("increment", { by: 2 });
    const handler = createApiHandler(inst);

    const root = await handler(req("/"));
    expect(root.status).toBe(200);
    expect(root.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const rootBody = await root.json();
    expect(rootBody.component).toBe("Counter");
    expect(rootBody.actions).toEqual(["increment", "add", "reset"]);
    expect(rootBody.links.state).toBe("/state");
    expect(rootBody.links.actions.add).toBe("/actions/add");

    expect(await (await handler(req("/state"))).json()).toEqual({ count: 2 });
    expect((await (await handler(req("/manifest"))).json()).name).toBe("Counter");
    const view = await (await handler(req("/view"))).json();
    expect(view.tag).toBe("div");
    expect(view.children[0].children[0]).toBe("Count: 2");
  });

  test("POST /actions/:name accepts wrapped and bare params", async () => {
    const handler = createApiHandler(new FakeInstance());
    const wrapped = await handler(post("/actions/add", { params: { amount: 3 } }));
    expect(wrapped.status).toBe(200);
    expect(await wrapped.json()).toEqual({
      result: { count: 3, note: null },
      state: { count: 3 },
    });

    const bare = await handler(post("/actions/increment", { by: 2 }));
    expect((await bare.json()).state).toEqual({ count: 5 });

    const empty = await handler(post("/actions/reset", ""));
    expect((await empty.json()).state).toEqual({ count: 0 });
  });

  test("400 validation/unknown action, 404 route, 405 method, OPTIONS", async () => {
    const handler = createApiHandler(new FakeInstance());

    for (const r of [
      post("/actions/nope", {}),
      post("/actions/add", {}), // missing required
      post("/actions/add", { amount: "3" }), // wrong type
      post("/actions/add", { amount: 3, bogus: 1 }),
      post("/actions/add", "{not json"),
      post("/actions/reset", { confirm: false }), // dispatch throws
    ]) {
      const res = await handler(r);
      expect(res.status).toBe(400);
      expect(typeof (await res.json()).error).toBe("string");
    }

    const notFound = await handler(req("/nope"));
    expect(notFound.status).toBe(404);
    expect((await notFound.json()).error).toContain("/nope");

    expect((await handler(post("/state", {}))).status).toBe(405);
    expect((await handler(req("/actions/add"))).status).toBe(405);
    expect((await handler(req("/", { method: "DELETE" }))).status).toBe(405);

    const preflight = await handler(req("/actions/add", { method: "OPTIONS" }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("POST");
  });
});

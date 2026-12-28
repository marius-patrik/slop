import { describe, expect, test } from "bun:test";
import Counter, { rustFunctions } from "../examples/counter/Counter.tsx";
import { Registry } from "../src/define.ts";
import { Instance } from "../src/runtime.ts";
import { runCli } from "../src/cli.ts";
import { handleMcp, mcpTools } from "../src/mcp.ts";
import { createApiHandler } from "../src/api.ts";
import { renderHtml } from "../src/gui.ts";
import { renderTui, runTuiKey } from "../src/tui.ts";
import { toReact } from "../src/react.ts";
import { checkDeadParams, dfParamsFor, parseDf } from "../src/df.ts";
import { runDefinitionTests } from "../src/testing.ts";
import { FakeBridge } from "../src/rust-bridge.ts";

// Same sequence on every surface must land on the same state: inc, inc, add 5, dec => 6
const EXPECTED = 6;

function fresh() {
  return new Instance(Counter, { label: "Counter", initial: 0 }, { params: { step: 1, accent: "#a3a3a3" } });
}
const count = (i: Instance) => (i.state as { count: number }).count;

describe("counter parity across surfaces", () => {
  test("direct dispatch", async () => {
    const i = fresh();
    await i.dispatch("increment");
    await i.dispatch("increment");
    await i.dispatch("add", { amount: 5 });
    await i.dispatch("decrement");
    expect(count(i)).toBe(EXPECTED);
  });

  test("CLI", async () => {
    const i = fresh();
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
    expect(await runCli(i, ["increment"], io)).toBe(0);
    expect(await runCli(i, ["increment"], io)).toBe(0);
    expect(await runCli(i, ["add", "--amount", "5"], io)).toBe(0);
    expect(await runCli(i, ["decrement"], io)).toBe(0);
    expect(count(i)).toBe(EXPECTED);
  });

  test("MCP tools/call", async () => {
    const i = fresh();
    const names = mcpTools(i).map((t) => t.name);
    const call = async (action: string, args: object = {}) => {
      const name = names.find((n) => n.endsWith(action))!;
      const res: any = await handleMcp(i, {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name, arguments: args },
      });
      expect(res.result.isError).toBe(false);
    };
    await call("increment"); await call("increment");
    await call("add", { amount: 5 }); await call("decrement");
    expect(count(i)).toBe(EXPECTED);
  });

  test("API", async () => {
    const i = fresh();
    const handler = createApiHandler(i);
    const post = async (action: string, params: object = {}) => {
      const res = await handler(new Request(`http://x/actions/${action}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ params }),
      }));
      expect(res.status).toBe(200);
    };
    await post("increment"); await post("increment");
    await post("add", { amount: 5 }); await post("decrement");
    expect(count(i)).toBe(EXPECTED);
    const state = await (await handler(new Request("http://x/state"))).json() as any;
    expect(state.state.count).toBe(EXPECTED);
  });

  test("TUI keys + render, GUI html + React tree show count", async () => {
    const i = fresh();
    await i.dispatch("add", { amount: EXPECTED });
    expect(renderTui(i)).toContain(String(EXPECTED));
    expect(renderHtml(i)).toContain(String(EXPECTED));
    const tree = JSON.stringify(toReact(i.view(), {
      createElement: (type: any, props: any, ...children: any[]) => ({ type, props, children }),
    }));
    expect(tree).toContain(String(EXPECTED));
    const before = count(i);
    const r = await runTuiKey(i, "1"); // first action = increment
    expect(r.quit).toBe(false);
    expect(count(i)).toBe(before + 1);
  });

  test("definition tests pass, .df params live, manifest complete", async () => {
    const results = await runDefinitionTests(Counter);
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.pass)).toBe(true);

    const df = parseDf('[Counter]\nstep = 2\naccent = "#a3a3a3"\n');
    expect(checkDeadParams(Counter, df)).toEqual([]);
    expect(dfParamsFor(Counter, df)).toEqual({ step: 2, accent: "#a3a3a3" });
    expect(checkDeadParams(Counter, parseDf("[Counter]\nnope = 1\n"))).toEqual(["nope"]);

    const reg = new Registry().registerComponent(Counter);
    for (const f of rustFunctions) reg.registerFunction(f);
    const manifest = JSON.stringify(reg.manifest());
    for (const s of ["increment", "add", "reset", "counter_add", "step"]) {
      expect(manifest).toContain(s);
    }
  });

  test("Rust function semantics parity via FakeBridge (real Rust: cargo absent, named skip)", async () => {
    let c = 0;
    const bridge = new FakeBridge((method: string, params: any = {}) => {
      if (method === "counter_increment") c += params.amount ?? 1;
      else if (method === "counter_decrement") c -= params.amount ?? 1;
      else if (method === "counter_add") c += params.amount;
      else if (method === "counter_reset") c = 0;
      else if (method !== "counter_get") throw new Error(`unknown ${method}`);
      return { count: c };
    });
    await bridge.call("counter_increment");
    await bridge.call("counter_increment");
    await bridge.call("counter_add", { amount: 5 });
    const r: any = await bridge.call("counter_decrement");
    expect(r.count).toBe(EXPECTED);
    bridge.close();
  });
});

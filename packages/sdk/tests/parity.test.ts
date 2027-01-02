import { describe, expect, test } from "bun:test";
import Counter, { rustFunctions } from "../examples/counter/Counter.tsx";
import { Registry } from "../src/define.ts";
import { Instance } from "../src/runtime.ts";
import { runCli } from "../src/cli.ts";
import { handleMcp, mcpTools } from "../src/mcp.ts";
import { createApiHandler } from "../src/api.ts";
import { renderHtml } from "../src/gui.ts";
import { renderTui, runTuiKey } from "../src/tui.ts";
import { createReactComponent, toReact } from "../src/react.ts";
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

  // One sequence, every surface, per-step state identical:
  // increment, increment, add 5, decrement => 1, 2, 7, 6.
  test("same sequence parity GUI/CLI/API/MCP/TUI in one test, incl GUI view tree", async () => {
    const seq: { action: string; params: Record<string, number> }[] = [
      { action: "increment", params: {} },
      { action: "increment", params: {} },
      { action: "add", params: { amount: 5 } },
      { action: "decrement", params: {} },
    ];
    const trail: Record<string, number[]> = {};
    const record = (surface: string, i: Instance) => (trail[surface] ??= []).push(count(i));

    // Direct dispatch (reference).
    const direct = fresh();
    for (const s of seq) { await direct.dispatch(s.action, s.params); record("direct", direct); }

    // CLI argv.
    const cli = fresh(); const io = { out: () => {}, err: () => {} };
    for (const s of seq) {
      const argv = [s.action, ...Object.entries(s.params).flatMap(([k, v]) => [`--${k}`, String(v)])];
      expect(await runCli(cli, argv, io)).toBe(0); record("cli", cli);
    }

    // HTTP API.
    const api = fresh(); const handler = createApiHandler(api);
    for (const s of seq) {
      const res = await handler(new Request(`http://x/actions/${s.action}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ params: s.params }),
      }));
      expect(res.status).toBe(200); record("api", api);
    }

    // MCP tools/call.
    const mcp = fresh();
    for (const s of seq) {
      const res: any = await handleMcp(mcp, {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: `Counter.${s.action}`, arguments: s.params },
      });
      expect(res.result.isError).toBe(false); record("mcp", mcp);
    }

    // TUI keys (1=increment, 2=decrement, 3=add; add's required amount
    // is the explicit param a host collects).
    const tui = fresh();
    const keyFor: Record<string, string> = { increment: "1", decrement: "2", add: "3" };
    for (const s of seq) {
      const r = await runTuiKey(tui, keyFor[s.action]!, s.params);
      expect(r.output).toContain(`> ${s.action}`); record("tui", tui);
    }

    // GUI: the rendered page's own form defaults + the client script's
    // exact request (POST /actions/:name {params}). add's amount is
    // typed over its step-prefilled default, as a user would.
    const gui = fresh(); const guiHandler = createApiHandler(gui);
    for (const s of seq) {
      const html = renderHtml(gui);
      const form = new RegExp(`data-action-form="${s.action}"([\\s\\S]*?)</div>`).exec(html)![1]!;
      const params: Record<string, number> = {};
      for (const m of form.matchAll(/data-param="([^"]+)"[^>]*value="([^"]*)"/g)) {
        params[m[1]!] = Number(m[2]);
      }
      Object.assign(params, s.params);
      const res = await guiHandler(new Request(`http://x/actions/${s.action}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ params }),
      }));
      expect(res.status).toBe(200); record("gui", gui);
    }

    for (const surface of ["cli", "api", "mcp", "tui", "gui"]) {
      expect(trail[surface]).toEqual(trail.direct!);
    }
    expect(trail.direct).toEqual([1, 2, 7, EXPECTED]);

    // View IR is one declaration: identical data from every instance,
    // and each surface projects that same tree.
    for (const i of [cli, api, mcp, tui, gui]) expect(i.view()).toEqual(direct.view());
    const view = direct.view();
    expect(view.tag).toBe("section");
    expect(view.props).toEqual({ class: "counter", style: "--accent:#a3a3a3" });
    expect(view.children.map((c: any) => c.tag)).toEqual(["h2", "output", "button", "button", "button"]);
    expect((view.children[1] as any).children).toEqual([String(EXPECTED)]);
    expect(view.children.slice(2).map((c: any) => c.props["data-action"]))
      .toEqual(["decrement", "increment", "reset"]);

    const html = renderHtml(gui);
    expect(html).toContain(`<output>${EXPECTED}</output>`);
    expect(html).toContain('style="--accent:#a3a3a3"');
    expect(renderTui(tui)).toContain(String(EXPECTED));
    const apiView = await (await handler(new Request("http://x/view"))).json();
    expect(apiView).toEqual(JSON.parse(JSON.stringify(view)));
    const tree = JSON.stringify(toReact(view, {
      createElement: (type: any, props: any, ...children: any[]) => ({ type, props, children }),
    }));
    expect(tree).toContain(String(EXPECTED));
  });

  // Dead parameters fail loudly on every surface, state untouched:
  // unknown action param, unknown component param/prop, dead .df key.
  test("unknown param fails loudly on every surface", async () => {
    const bad = { bogus: 1 };

    const direct = fresh();
    await expect(direct.dispatch("increment", bad)).rejects.toThrow(/bogus: unknown parameter/);
    expect(count(direct)).toBe(0);
    await expect(direct.dispatch("add", {})).rejects.toThrow(/amount: required/);
    expect(count(direct)).toBe(0);

    const cli = fresh(); const errs: string[] = [];
    expect(await runCli(cli, ["increment", "--bogus", "1"], { out: () => {}, err: (s) => errs.push(s) })).toBe(2);
    expect(errs.join("")).toContain('unknown flag "--bogus"');
    expect(count(cli)).toBe(0);

    const api = fresh(); const handler = createApiHandler(api);
    const res = await handler(new Request("http://x/actions/increment", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ params: bad }),
    }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toContain('unknown param "bogus"');
    expect(count(api)).toBe(0);

    const mcp = fresh();
    const mres: any = await handleMcp(mcp, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "Counter.increment", arguments: bad },
    });
    expect(mres.result.isError).toBe(true);
    expect(mres.result.content[0].text).toContain('unknown param "bogus"');
    expect(count(mcp)).toBe(0);

    const tui = fresh();
    const tr = await runTuiKey(tui, "1", bad);
    expect(tr.output).toContain("error:");
    expect(tr.output).toContain("bogus: unknown parameter");
    expect(count(tui)).toBe(0);

    // GUI: its client script posts to the same API and surfaces the
    // error in #state instead of swallowing it.
    const gui = fresh(); const guiHandler = createApiHandler(gui);
    const gres = await guiHandler(new Request("http://x/actions/increment", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ params: bad }),
    }));
    expect(gres.status).toBe(400);
    expect(renderHtml(gui)).toContain('stateEl.textContent = "error: " + err.message');
    expect(count(gui)).toBe(0);

    // Component-level: unknown param/prop at construction, dead .df key.
    expect(() => new Instance(Counter, {}, { params: bad })).toThrow(/bogus: unknown parameter/);
    expect(() => new Instance(Counter, bad)).toThrow(/bogus: unknown parameter/);
    expect(checkDeadParams(Counter, parseDf("[Counter]\nbogus = 1\n"))).toEqual(["bogus"]);
  });

  // Declared params are live, not dead: accent reaches the view IR and
  // GUI CSS var; step drives GUI input defaults, TUI key and React
  // button dispatch amounts.
  test("accent and step params are live on GUI/TUI/React", async () => {
    const i = new Instance(Counter, { label: "Counter" }, { params: { step: 3, accent: "#ff0000" } });
    expect(i.view().props.style).toBe("--accent:#ff0000");
    const html = renderHtml(i);
    expect(html).toContain("--accent: #ff0000");
    for (const action of ["increment", "decrement", "add"]) {
      expect(html).toMatch(new RegExp(`id="param-${action}-amount"[^>]*value="3"`));
    }
    await runTuiKey(i, "1");
    expect(count(i)).toBe(3);

    const j = new Instance(Counter, { label: "Counter" }, { params: { step: 3, accent: "#ff0000" } });
    const Component = createReactComponent(Counter as any, {
      createElement: (type: any, props: any, ...children: any[]) => ({ type, props, children }),
    }, () => j as any);
    const tree: any = Component({});
    const buttons = tree.children[1].children;
    await buttons.find((b: any) => b.props["data-action"] === "increment").props.onClick();
    expect(count(j)).toBe(3);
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

// Todo/Notes/Timer: real component kinds beyond Counter, projected to
// every surface from the same declaration; effects refused by name.
import { test, expect } from "bun:test";
import { Instance, tsHost, CapabilityError, type FunctionHost } from "../src/v2/core.ts";
import { Registry } from "../src/v2/surfaces/registry.ts";
import { runCliV2 } from "../src/v2/surfaces/cli.ts";
import { createApiHandlerV2 } from "../src/v2/surfaces/api.ts";
import { handleMcpV2 } from "../src/v2/surfaces/mcp.ts";
import { createTuiSession } from "../src/v2/surfaces/tui.ts";
import { renderHtml, renderText } from "../src/v2/jsx-runtime.ts";
import { Todo } from "../examples/components/Todo.tsx";
import { Notes } from "../examples/components/Notes.tsx";
import { Timer } from "../examples/components/Timer.tsx";

const defs = [Todo, Notes, Timer];
const registry = () => {
  const r = new Registry();
  for (const d of defs) r.register(d as never, tsHost(defs as never));
  return r;
};

test("definition tests declared on Todo/Notes/Timer all pass", async () => {
  const results = await registry().runDefinitionTests();
  expect(results.length).toBeGreaterThanOrEqual(4);
  expect(results.filter((r) => !r.ok)).toEqual([]);
});

test("Todo parity: CLI/API/MCP/TUI/GUI-view agree on one sequence", async () => {
  const seq: [string, unknown][] = [
    ["add", { title: "ship", priority: "high" }],
    ["add", { title: "rest" }],
    ["toggle", { id: 1 }],
  ];
  const states: unknown[] = [];
  { // CLI
    const r = registry(); const out: string[] = [];
    for (const [a, input] of seq)
      expect(await runCliV2(r, ["Todo", a, "--json", JSON.stringify(input)], { out: (s) => out.push(s), err: () => {} })).toBe(0);
    states.push(JSON.parse(out.at(-1)!).state);
    expect(renderText(r.instance("Todo").view())).toContain("ship (high)");
    expect(renderHtml(r.instance("Todo").view())).toContain("[x]");
  }
  { // API
    const r = registry(); const api = createApiHandlerV2(r); let body: any;
    for (const [a, input] of seq) {
      const res = await api(new Request(`http://x/components/Todo/actions/${a}`, { method: "POST", body: JSON.stringify(input) }));
      expect(res.status).toBe(200); body = await res.json();
    }
    states.push(body.state);
  }
  { // MCP
    const r = registry(); let res: any;
    for (const [a, input] of seq)
      res = await handleMcpV2(r, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: `Todo.${a}`, arguments: input } });
    states.push(res.result.structuredContent.state);
  }
  { // TUI keys: [1] add -> title, priority prompts
    const r = registry(); const tui = createTuiSession(r, "Todo");
    await tui.sendKeys("1ship\nhigh\n");
    await tui.sendKeys("1rest\n\n");
    const done = await tui.sendKeys("21\n"); // [2] toggle id=1
    states.push(done.dispatched!.state);
  }
  for (const st of states) expect(st).toEqual(states[0]);
  expect(states[0]).toEqual({
    items: [
      { id: 1, title: "ship", done: true, priority: "high" },
      { id: 2, title: "rest", done: false, priority: "normal" },
    ], nextId: 3,
  });
});

test("validation is schema-shared: empty title / bad enum refused everywhere", async () => {
  const r = registry();
  await expect(r.dispatch("Todo", "add", { title: "" })).rejects.toThrow(/title: length 0 < min 1/);
  await expect(r.dispatch("Todo", "add", { title: "x", priority: "urgent" })).rejects.toThrow(/priority/);
  await expect(r.dispatch("Notes", "create", { title: "x", at: -1 })).rejects.toThrow(/at/);
  expect(r.state("Todo")).toEqual({ items: [], nextId: 1 }); // untouched
});

test("effects: host without capability refuses by name before dispatch", async () => {
  const readOnly: FunctionHost = { kind: "readonly", capabilities: [], call: async () => { throw new Error("must not be called"); } };
  const inst = new Instance(Timer as never, readOnly);
  const err = await inst.dispatch("start" as never, { now: 1 } as never).catch((e) => e);
  expect(err).toBeInstanceOf(CapabilityError);
  expect(err.missing).toEqual(["write", "clock"]);
  expect(err.message).toContain("Timer.start: missing capabilities write, clock");
  expect(inst.state).toEqual({ status: "idle", elapsedMs: 0, startedAt: null, targetMs: 0 });
  expect(inst.events).toEqual([]);
  // granted host runs; tools() projects effects as data
  const ok = new Instance(Timer as never, tsHost([Timer as never]));
  await ok.dispatch("start" as never, { now: 10 } as never);
  expect(ok.tools().find((t) => t.name === "Timer.start")!.effects).toEqual(["write", "clock"]);
});

test("manifest projects effects + enum JSON schema", () => {
  const m = registry().manifest();
  const todo = m.components.find((c) => c.name === "Todo")!;
  expect((todo.actions as any).add.effects).toEqual(["write"]);
  expect(JSON.stringify(todo.state)).toContain('"enum":["low","normal","high"]');
});

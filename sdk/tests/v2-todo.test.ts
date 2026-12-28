import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Instance, tsHost } from "../src/v2/core.ts";
import { genRustCrate } from "../src/v2/codegen.ts";
import { renderHtml, renderText } from "../src/v2/jsx-runtime.ts";
import {
  Registry,
  createApiHandlerV2,
  createTuiSession,
  handleMcpV2,
  mcpToolsV2,
  runCliV2,
} from "../src/v2/surfaces/index.ts";
import { Todo, visibleItems } from "../examples/todo-v2/Todo.tsx";
import { Timer } from "../examples/todo-v2/Timer.tsx";
import { makeRegistry } from "../examples/todo-v2/main.ts";

// One sequence, both components, every surface must reproduce it exactly.
// Host is tsHost: the Rust crates are generated + handwritten but NOT
// compiled in this environment (no cargo), so no Rust parity is claimed
// here — see sdk/examples/todo-v2/README.md.
const SEQ: { component: string; action: string; input: Record<string, unknown> }[] = [
  { component: "Todo", action: "add", input: { title: "ship it" } },
  { component: "Todo", action: "add", input: { title: "write tests" } },
  { component: "Todo", action: "toggle", input: { id: 1 } },
  { component: "Todo", action: "filter", input: { filter: "done" } },
  { component: "Timer", action: "set", input: { seconds: 3 } },
  { component: "Timer", action: "start", input: {} },
  { component: "Timer", action: "tick", input: { seconds: 2 } },
];
const FINAL_TODO = {
  list: {
    items: [
      { id: 1, title: "ship it", done: true },
      { id: 2, title: "write tests", done: false },
    ],
    filter: "done",
    next: 3,
  },
};
const FINAL_TIMER = { timer: { duration: 3, remaining: 1, elapsed: 2, status: "running" } };
const pick = (r: any) => ({ component: r.component, action: r.action, result: r.result, state: r.state });

function capture() {
  const out: string[] = [], err: string[] = [];
  return {
    io: { out: (x: string) => out.push(x), err: (x: string) => err.push(x) },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

describe("registry: Todo + Timer in one registry", () => {
  test("manifest projects both definitions, actions as data", () => {
    const m = makeRegistry().manifest();
    expect(m.surfaces).toEqual(["cli", "mcp", "api", "tui"]);
    expect(m.components.map((c) => c.name)).toEqual(["Todo", "Timer"]);
    const todo = m.components[0]!;
    expect(Object.keys(todo.actions)).toEqual(["add", "toggle", "remove", "filter", "clear"]);
    expect((todo.actions.add as any).rust).toBe("todo_add");
    expect((todo.actions.filter as any).input.properties.filter.enum)
      .toEqual(["all", "active", "done"]);
    expect(todo.tests).toEqual(["add, toggle, filter", "seed, remove, clear keeps ids monotonic"]);
    const timer = m.components[1]!;
    expect(Object.keys(timer.actions)).toEqual(["set", "start", "pause", "tick", "reset"]);
    expect(timer.tests).toEqual(["set, start, tick to done", "pause holds, reset restores, set replaces"]);
  });

  test("definition tests declared on both components pass", async () => {
    const results = await makeRegistry().runDefinitionTests();
    expect(results).toHaveLength(4);
    expect(results.every((r) => r.ok)).toBe(true);
  });

  test("MCP tools are projected from the same schemas", () => {
    expect(mcpToolsV2(makeRegistry()).map((t) => t.name)).toEqual([
      "Todo.add", "Todo.toggle", "Todo.remove", "Todo.filter", "Todo.clear",
      "Timer.set", "Timer.start", "Timer.pause", "Timer.tick", "Timer.reset",
    ]);
  });
});

describe("parity: same Todo+Timer sequence on every surface", () => {
  test("registry dispatch (reference sequence)", async () => {
    const r = makeRegistry();
    const seq = [];
    for (const step of SEQ) seq.push(pick(await r.dispatch(step.component, step.action, step.input)));
    expect(r.state("Todo")).toEqual(FINAL_TODO);
    expect(r.state("Timer")).toEqual(FINAL_TIMER);
    expect(seq.at(-1)).toEqual({
      component: "Timer", action: "tick",
      result: FINAL_TIMER.timer, state: FINAL_TIMER,
    });
  });

  async function reference() {
    const r = makeRegistry();
    const seq = [];
    for (const step of SEQ) seq.push(pick(await r.dispatch(step.component, step.action, step.input)));
    return seq;
  }

  test("CLI argv", async () => {
    const r = makeRegistry();
    const seq = [];
    for (const argv of [
      ["Todo", "add", "--title", "ship it"],
      ["Todo", "add", "--title=write tests"],
      ["Todo", "toggle", "--id", "1"],
      ["Todo", "filter", "--filter", "done"],
      ["Timer", "set", "--seconds", "3"],
      ["Timer", "start"],
      ["Timer", "tick", "--seconds", "2"],
    ]) {
      const c = capture();
      expect(await runCliV2(r, argv, c.io)).toBe(0);
      seq.push(pick(JSON.parse(c.out())));
    }
    expect(seq).toEqual(await reference());
    const help = capture();
    expect(await runCliV2(r, ["help"], help.io)).toBe(0);
    expect(help.out()).toContain("Todo add");
    expect(help.out()).toContain("Timer tick");
    const view = capture();
    expect(await runCliV2(r, ["view", "Todo"], view.io)).toBe(0);
    expect(view.out()).toContain("ship it"); // filter=done shows only done
    expect(view.out()).not.toContain("write tests");
  });

  test("MCP tools/call", async () => {
    const r = makeRegistry();
    const seq = [];
    for (const [i, step] of SEQ.entries()) {
      const res = await handleMcpV2(r, {
        jsonrpc: "2.0", id: i + 1, method: "tools/call",
        params: { name: `${step.component}.${step.action}`, arguments: step.input },
      });
      expect(res.result.isError).toBe(false);
      seq.push(pick(res.result.structuredContent));
    }
    expect(seq).toEqual(await reference());
  });

  test("HTTP API handler", async () => {
    const r = makeRegistry();
    const handler = createApiHandlerV2(r);
    const seq = [];
    for (const step of SEQ) {
      const res = await handler(new Request(
        `http://localhost/components/${step.component}/actions/${step.action}`,
        { method: "POST", body: JSON.stringify(step.input) },
      ));
      expect(res.status).toBe(200);
      seq.push(pick(await res.json()));
    }
    expect(seq).toEqual(await reference());
    const state = await handler(new Request("http://localhost/components/Todo/state"));
    expect(await state.json()).toEqual(FINAL_TODO);
  });

  test("TUI key sessions (one per component, same registry)", async () => {
    const r = makeRegistry();
    const todo = createTuiSession(r, "Todo");
    const timer = createTuiSession(r, "Timer");
    // Todo actions: [1]add [2]toggle [3]remove [4]filter [5]clear
    // Timer actions: [1]set [2]start [3]pause [4]tick [5]reset
    const keys: [typeof todo, string][] = [
      [todo, "1ship it\n"],
      [todo, "1write tests\n"],
      [todo, "21\n"],
      [todo, "4done\n"],
      [timer, "13\n"],
      [timer, "2"],
      [timer, "42\n"],
    ];
    const seq = [];
    for (const [session, k] of keys) {
      const res = await session.sendKeys(k);
      expect(res.dispatched?.error).toBeUndefined();
      seq.push(pick(res.dispatched));
    }
    expect(seq).toEqual(await reference());
    expect(todo.render()).toContain("ship it");
  });
});

describe("behaviour and shared errors", () => {
  test("empty title / unknown id: dispatch error, state and events untouched", async () => {
    const r = makeRegistry();
    await r.dispatch("Todo", "add", { title: "real" });
    const before = r.state("Todo");
    await expect(r.dispatch("Todo", "add", { title: "   " }))
      .rejects.toThrow("todo title must not be empty");
    await expect(r.dispatch("Todo", "toggle", { id: 99 }))
      .rejects.toThrow("todo id 99 not found");
    await expect(r.dispatch("Todo", "remove", { id: 99 }))
      .rejects.toThrow("todo id 99 not found");
    expect(r.state("Todo")).toEqual(before);
    expect(r.instance("Todo").events.map((e) => e.action)).toEqual(["add"]);
  });

  test("same error code/message on CLI, MCP and API", async () => {
    const r = makeRegistry();
    const c = capture();
    expect(await runCliV2(r, ["Todo", "toggle", "--id", "99"], c.io)).toBe(1); // dispatch
    expect(c.err()).toContain("todo id 99 not found");

    const mcp = await handleMcpV2(r, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "Todo.toggle", arguments: { id: 99 } },
    });
    expect(mcp.result.isError).toBe(true);
    expect(mcp.result.structuredContent.error)
      .toEqual({ code: "dispatch", message: "todo id 99 not found" });

    const api = await createApiHandlerV2(r)(new Request(
      "http://localhost/components/Todo/actions/toggle",
      { method: "POST", body: JSON.stringify({ id: 99 }) },
    ));
    expect(api.status).toBe(500);
    expect((await api.json()).error)
      .toEqual({ code: "dispatch", message: "todo id 99 not found" });
  });

  test("schema validation before dispatch: bad filter, bad id, unknown field", async () => {
    const r = makeRegistry();
    await expect(r.dispatch("Todo", "filter", { filter: "bogus" }))
      .rejects.toThrow("filter: expected one of all|active|done");
    await expect(r.dispatch("Todo", "toggle", { id: 0 })).rejects.toThrow("id: 0 < min 1");
    await expect(r.dispatch("Todo", "add", { title: "x", nope: 1 }))
      .rejects.toThrow("nope: unknown field");
    await expect(r.dispatch("Timer", "set", { seconds: 0 })).rejects.toThrow("seconds: 0 < min 1");
    const c = capture();
    expect(await runCliV2(r, ["Todo", "filter", "--filter", "bogus"], c.io)).toBe(2); // validation
    expect(r.state("Todo")).toEqual({ list: { items: [], filter: "all", next: 1 } });
  });

  test("filter rule is one definition: visibleItems + view agree", async () => {
    const inst = new Instance(Todo, tsHost([Todo]), { props: { seed: ["a", "b"] } });
    await inst.dispatch("toggle", { id: 1 });
    await inst.dispatch("filter", { filter: "active" });
    expect(visibleItems(inst.state.list).map((i) => i.title)).toEqual(["b"]);
    const html = renderHtml(inst.view());
    expect(html).toContain("<span>b</span>");
    expect(html).not.toContain("<span>a</span>");
    expect(html).toContain("1 active / 1 done / filter: active");
    expect(html).toContain('data-action="toggle"');
    expect(renderText(inst.view())).toContain("[filter] done");
  });

  test("timer view + tick only while running, clamps, done restarts", async () => {
    const inst = new Instance(Timer, tsHost([Timer]), { props: { duration: 2 } });
    await inst.dispatch("tick", { seconds: 1 }); // idle: no-op
    expect(inst.state.timer.remaining).toBe(2);
    await inst.dispatch("start", {});
    await inst.dispatch("tick", { seconds: 9 }); // clamp
    expect(inst.state.timer).toEqual({ duration: 2, remaining: 0, elapsed: 2, status: "done" });
    expect(renderHtml(inst.view())).toContain("<output>0s</output>");
    await inst.dispatch("start", {}); // done -> restart full, running
    expect(inst.state.timer).toEqual({ duration: 2, remaining: 2, elapsed: 0, status: "running" });
  });

  test("concurrent adds serialize: ids unique and monotonic", async () => {
    const inst = new Instance(Todo, tsHost([Todo]));
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => inst.dispatch("add", { title: `t${i}` })),
    );
    expect(inst.state.list.items.map((i) => i.id))
      .toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(inst.state.list.next).toBe(21);
  });
});

describe("codegen projection (generated, not compiled here)", () => {
  test("Rust signatures derive from the same schemas", () => {
    const todo = genRustCrate(Todo);
    expect(todo.functionsStub).toContain("pub fn todo_add(list: TodoAddList, title: String) -> TodoAddResult");
    expect(todo.functionsStub).toContain("pub fn todo_filter(list: TodoFilterList, filter: String) -> TodoFilterResult");
    expect(todo.libRs).toContain('"todo_toggle" =>');
    const timer = genRustCrate(Timer);
    expect(timer.functionsStub).toContain("pub fn timer_tick(timer: TimerTickTimer, seconds: i64) -> TimerTickResult");
    expect(timer.libRs).toContain('"timer_start" =>');
  });

  test("handwritten functions.rs present, no todo!() stubs left", () => {
    for (const dir of ["rust-todo", "rust-timer"]) {
      const src = readFileSync(
        new URL(`../examples/todo-v2/${dir}/src/functions.rs`, import.meta.url), "utf8",
      );
      expect(src).not.toContain('todo!("implement');
      const lib = readFileSync(
        new URL(`../examples/todo-v2/${dir}/src/lib.rs`, import.meta.url), "utf8",
      );
      expect(lib).toContain("dispatch_wasm");
    }
  });
});

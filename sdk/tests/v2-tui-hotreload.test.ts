// Raw TUI loop (injected IO) + hot-reload definition replace.
import { test, expect } from "bun:test";
import { defineComponent, s, tsHost } from "../src/v2/core.ts";
import { Registry } from "../src/v2/surfaces/registry.ts";
import { ANSI, decodeKeys, runRawTui } from "../src/v2/surfaces/tui-raw.ts";
import { Counter } from "../examples/counter-v2/Counter.tsx";
import { Todo } from "../examples/components/Todo.tsx";

test("decodeKeys: sequences collapse, garbage dropped, ctrl-c/tab named", () => {
  expect(decodeKeys("ab\x1b[A\x03\t\x1b[Z\x1b")).toEqual(["a", "b", "up", "ctrl-c", "tab", "shift-tab", "\x1b"]);
  expect(decodeKeys("\x1b[200~paste\x1b[201~")).toEqual([..."paste"]);
  expect(decodeKeys("1\r\x7f")).toEqual(["1", "\r", "\x7f"]);
});

test("raw TUI: alt-screen lifecycle, dispatch, tab switches instance, q quits", async () => {
  const r = new Registry();
  r.register(Counter as never, tsHost([Counter as never]), { id: "hits" });
  r.register(Todo as never, tsHost([Todo as never]));
  const writes: string[] = []; const rawCalls: boolean[] = [];
  async function* input() {
    yield "1"; // Counter [1] increment -> prompt amount
    yield "\n"; // empty = default 1
    yield "\t"; // switch to Todo
    yield "1ship\n\n"; // add ship
    yield "q";
  }
  const done = await runRawTui(r, "hits", {
    input: input(), write: (s) => { writes.push(s); }, setRaw: (v) => rawCalls.push(v),
  });
  expect(done.id).toBe("Todo");
  expect(r.state("hits")).toEqual({ count: 1 });
  expect(r.state("Todo")).toMatchObject({ items: [{ title: "ship" }] });
  expect(writes[0]).toStartWith(ANSI.enter);
  expect(writes.at(-1)).toBe(ANSI.exit);
  expect(rawCalls).toEqual([true, false]);
  expect(writes.join("")).toContain("[Todo]");
});

test("raw TUI: terminal restored on input end and on ctrl-c", async () => {
  const r = new Registry();
  r.register(Counter as never, tsHost([Counter as never]));
  for (const chunks of [[], ["\x03"]]) {
    const writes: string[] = [];
    async function* input() { for (const c of chunks) yield c; }
    await runRawTui(r, "Counter", { input: input(), write: (s) => { writes.push(s); } });
    expect(writes.at(-1)).toBe(ANSI.exit);
  }
});

test("hot reload: compatible def swaps preserving state/events; incompatible refused, old kept", async () => {
  const r = new Registry();
  r.register(Counter as never, tsHost([Counter as never]), { id: "hits" });
  await r.dispatch("hits", "increment", { amount: 4 });
  // v2 of the component: new param with default + new action, same state
  const Counter2 = defineComponent({
    ...Counter, name: "Counter",
    params: s.object({ step: s.integer({ default: 1, min: 1 }), accent: s.string({ default: "#a3a3a3" }), suffix: s.string({ default: "!" }) }),
    actions: { ...Counter.actions,
      double: { input: s.object({}), rust: "counter_double", effects: ["write"],
        args: { value: { from: "state", path: "count" } }, applyTo: "count", returns: s.integer(),
        ts: ({ value }) => (value as number) * 2 } },
  } as never);
  const inst = r.replace("hits", Counter2 as never, tsHost([Counter2 as never]));
  expect(inst.state).toEqual({ count: 4 });
  expect(inst.params).toMatchObject({ suffix: "!" }); // new field defaulted
  expect(inst.events.map((e) => e.action)).toEqual(["increment"]);
  await r.dispatch("hits", "double", {});
  expect(r.state("hits")).toEqual({ count: 8 });
  // incompatible: state schema changes count -> total; refused by name
  const Broken = defineComponent({
    ...Counter, state: s.object({ total: s.integer() }),
    initial: () => ({ total: 0 }),
  } as never);
  expect(() => r.replace("hits", Broken as never)).toThrow(/hot reload hits -> Counter refused.*old definition kept/);
  expect(r.state("hits")).toEqual({ count: 8 }); // untouched
  await r.dispatch("hits", "increment", { amount: 1 });
  expect(r.state("hits")).toEqual({ count: 9 });
});

/** @jsxImportSource ../../src/v2 */
// Todo — first non-Counter component kind: list state, enum field,
// whole-state actions (applyTo "."). Logic declared once as Rust fns
// (rust/functions.rs); ts is the parity-tested fallback. Unknown id =
// unchanged state (documented no-op, same in Rust) — surfaces cannot
// invent a different error.
import { defineComponent, s } from "../../src/v2/core.ts";

const item = s.object({
  id: s.integer({ min: 1 }),
  title: s.string({ min: 1, max: 200 }),
  done: s.boolean({ default: false }),
  priority: s.enum(["low", "normal", "high"] as const, { default: "normal" }),
});
const state = s.object({ items: s.array(item), nextId: s.integer({ min: 1, default: 1 }) });
type State = { items: { id: number; title: string; done: boolean; priority: "low" | "normal" | "high" }[]; nextId: number };

export const Todo = defineComponent({
  name: "Todo",
  description: "Task list with priorities.",
  props: s.object({ label: s.string({ default: "Todo" }) }),
  params: s.object({ showDone: s.boolean({ default: true, description: "GUI/TUI: include completed items" }) }),
  state,
  initial: () => ({ items: [], nextId: 1 }),
  actions: {
    add: {
      description: "Add a task",
      input: s.object({ title: s.string({ min: 1, max: 200 }), priority: s.enum(["low", "normal", "high"] as const, { default: "normal" }) }),
      rust: "todo_add", effects: ["write"],
      args: { state: { from: "state" }, title: { from: "input", path: "title" }, priority: { from: "input", path: "priority" } },
      applyTo: ".", returns: state,
      ts: ({ state: st, title, priority }) => {
        const cur = st as State;
        return { items: [...cur.items, { id: cur.nextId, title: title as string, done: false, priority: priority as State["items"][number]["priority"] }], nextId: cur.nextId + 1 };
      },
    },
    toggle: {
      description: "Flip done for an id (unknown id: unchanged)",
      input: s.object({ id: s.integer({ min: 1 }) }),
      rust: "todo_toggle", effects: ["write"],
      args: { state: { from: "state" }, id: { from: "input", path: "id" } },
      applyTo: ".", returns: state,
      ts: ({ state: st, id }) => {
        const cur = st as State;
        return { ...cur, items: cur.items.map((i) => (i.id === id ? { ...i, done: !i.done } : i)) };
      },
    },
    remove: {
      description: "Remove an id (unknown id: unchanged)",
      input: s.object({ id: s.integer({ min: 1 }) }),
      rust: "todo_remove", effects: ["write"],
      args: { state: { from: "state" }, id: { from: "input", path: "id" } },
      applyTo: ".", returns: state,
      ts: ({ state: st, id }) => {
        const cur = st as State;
        return { ...cur, items: cur.items.filter((i) => i.id !== id) };
      },
    },
    clearDone: {
      description: "Drop all completed tasks",
      input: s.object({}),
      rust: "todo_clear_done", effects: ["write"],
      args: { state: { from: "state" } },
      applyTo: ".", returns: state,
      ts: ({ state: st }) => {
        const cur = st as State;
        return { ...cur, items: cur.items.filter((i) => !i.done) };
      },
    },
  },
  view: ({ props, params, state: st, dispatch }) => (
    <section class="todo">
      <h2>{props.label}</h2>
      <ul>
        {st.items.filter((i) => params.showDone || !i.done).map((i) => (
          <li>
            <button data-action="toggle" onClick={() => dispatch("toggle", { id: i.id })}>{i.done ? "[x]" : "[ ]"}</button>
            {` ${i.title} (${i.priority})`}
          </li>
        ))}
      </ul>
      <button data-action="clearDone" onClick={() => dispatch("clearDone", {})}>clear done</button>
    </section>
  ),
  tests: [
    { name: "add toggle clear", steps: [
      { action: "add", input: { title: "ship" }, expectState: { items: [{ id: 1, title: "ship", done: false, priority: "normal" }], nextId: 2 } },
      { action: "add", input: { title: "rest", priority: "low" } },
      { action: "toggle", input: { id: 1 } },
      { action: "clearDone", input: {}, expectState: { items: [{ id: 2, title: "rest", done: false, priority: "low" }], nextId: 3 } },
    ] },
    { name: "unknown id unchanged", steps: [
      { action: "toggle", input: { id: 99 }, expectState: { items: [], nextId: 1 } },
    ] },
  ],
});
export default Todo;

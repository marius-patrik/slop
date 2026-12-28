/** @jsxImportSource ../../src/v2 */
// Todo v2 — second component family after Counter, proving the v2
// schema-first pattern on list state (not just a scalar):
//   - state is a nested object schema: { list: { items, filter, next } }
//   - every action is data: input schema + Rust fn name + declarative
//     arg binds + applyTo + return schema. No closures on any surface.
//   - `applyTo` writes ONE state path, so list actions return the whole
//     `list` slice (items + filter + next id move together, atomically).
//     That is a real v2 limit, not a style choice — see README.md.
//   - field names are single words on purpose: v2 codegen emits Rust
//     struct fields in snake_case with no serde rename, so a camelCase
//     field (nextId) would break the JSON contract with the Rust host.
//   - logic is declared once per action as a Rust fn (rust-todo/); the
//     `ts` impl is the fallback for hosts without the Rust artifact and
//     must keep the exact same contract (same throws, same trimming).
import { defineComponent, s } from "../../src/v2/core.ts";
import type { Infer } from "../../src/v2/schema.ts";

export const TodoItem = s.object({
  id: s.integer({ min: 1 }),
  title: s.string(),
  done: s.boolean(),
});
export type TodoItem = Infer<typeof TodoItem>;

export const TodoFilter = s.enum(["all", "active", "done"]);
export type TodoFilter = Infer<typeof TodoFilter>;

export const TodoList = s.object({
  items: s.array(TodoItem),
  filter: TodoFilter,
  /** next id to hand out; never reused, even after remove/clear */
  next: s.integer({ min: 1 }),
});
export type TodoList = Infer<typeof TodoList>;

/** The view's filter rule, exported so hosts/tests share one definition. */
export function visibleItems(list: TodoList): TodoItem[] {
  if (list.filter === "active") return list.items.filter((i) => !i.done);
  if (list.filter === "done") return list.items.filter((i) => i.done);
  return list.items;
}

const asList = (v: unknown): TodoList => v as TodoList;
const mustFind = (list: TodoList, id: number): TodoItem => {
  const item = list.items.find((i) => i.id === id);
  if (!item) throw new Error(`todo id ${id} not found`);
  return item;
};

export const Todo = defineComponent({
  name: "Todo",
  description: "Todo list: add, toggle, remove, filter, clear done.",
  props: s.object({
    label: s.string({ default: "Todos" }),
    seed: s.array(s.string(), { default: [], description: "Initial titles, in order" }),
  }),
  params: s.object({
    accent: s.string({ default: "#a3a3a3", description: "Accent colour in the view" }),
  }),
  state: s.object({ list: TodoList }),
  initial: (props) => ({
    list: {
      items: props.seed.map((title, i) => ({ id: i + 1, title, done: false })),
      filter: "all" as TodoFilter,
      next: props.seed.length + 1,
    },
  }),
  actions: {
    add: {
      description: "Add a todo (title is trimmed; empty is an error)",
      input: s.object({ title: s.string() }),
      rust: "todo_add",
      args: { list: { from: "state", path: "list" }, title: { from: "input", path: "title" } },
      applyTo: "list",
      returns: TodoList,
      ts: ({ list, title }) => {
        const l = asList(list);
        const trimmed = (title as string).trim();
        if (!trimmed) throw new Error("todo title must not be empty");
        return {
          ...l,
          items: [...l.items, { id: l.next, title: trimmed, done: false }],
          next: l.next + 1,
        };
      },
    },
    toggle: {
      description: "Flip done on one todo by id (unknown id is an error)",
      input: s.object({ id: s.integer({ min: 1 }) }),
      rust: "todo_toggle",
      args: { list: { from: "state", path: "list" }, id: { from: "input", path: "id" } },
      applyTo: "list",
      returns: TodoList,
      ts: ({ list, id }) => {
        const l = asList(list);
        mustFind(l, id as number);
        return {
          ...l,
          items: l.items.map((i) => (i.id === id ? { ...i, done: !i.done } : i)),
        };
      },
    },
    remove: {
      description: "Remove one todo by id (unknown id is an error)",
      input: s.object({ id: s.integer({ min: 1 }) }),
      rust: "todo_remove",
      args: { list: { from: "state", path: "list" }, id: { from: "input", path: "id" } },
      applyTo: "list",
      returns: TodoList,
      ts: ({ list, id }) => {
        const l = asList(list);
        mustFind(l, id as number);
        return { ...l, items: l.items.filter((i) => i.id !== id) };
      },
    },
    filter: {
      description: "Set which todos the view shows: all | active | done",
      input: s.object({ filter: TodoFilter }),
      rust: "todo_filter",
      args: { list: { from: "state", path: "list" }, filter: { from: "input", path: "filter" } },
      applyTo: "list",
      returns: TodoList,
      ts: ({ list, filter }) => ({ ...asList(list), filter: filter as TodoFilter }),
    },
    clear: {
      description: "Remove every done todo (ids are not reused)",
      input: s.object({}),
      rust: "todo_clear",
      args: { list: { from: "state", path: "list" } },
      applyTo: "list",
      returns: TodoList,
      ts: ({ list }) => {
        const l = asList(list);
        return { ...l, items: l.items.filter((i) => !i.done) };
      },
    },
  },
  view: ({ props, params, state, dispatch }) => {
    const { list } = state;
    const visible = visibleItems(list);
    const active = list.items.filter((i) => !i.done).length;
    const done = list.items.length - active;
    return (
      <section class="todo" style={`--accent:${params.accent}`}>
        <h2>{props.label}</h2>
        <p>{`${active} active / ${done} done / filter: ${list.filter}`}</p>
        {visible.length === 0 ? (
          <p>No todos</p>
        ) : (
          <ul>
            {visible.map((item) => (
              <li data-id={String(item.id)} data-done={String(item.done)}>
                <button
                  data-action="toggle"
                  onClick={() => dispatch("toggle", { id: item.id })}
                >
                  {item.done ? "[x]" : "[ ]"}
                </button>
                <span>{item.title}</span>
                <button
                  data-action="remove"
                  onClick={() => dispatch("remove", { id: item.id })}
                >
                  remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <nav>
          {(["all", "active", "done"] as const).map((f) => (
            <button data-action="filter" onClick={() => dispatch("filter", { filter: f })}>
              {f}
            </button>
          ))}
          <button data-action="clear" onClick={() => dispatch("clear", {})}>
            clear done
          </button>
        </nav>
      </section>
    );
  },
  tests: [
    {
      name: "add, toggle, filter",
      steps: [
        {
          action: "add",
          input: { title: "  write tests  " },
          expectState: {
            list: { items: [{ id: 1, title: "write tests", done: false }], filter: "all", next: 2 },
          },
        },
        {
          action: "add",
          input: { title: "ship it" },
          expectState: {
            list: {
              items: [
                { id: 1, title: "write tests", done: false },
                { id: 2, title: "ship it", done: false },
              ],
              filter: "all",
              next: 3,
            },
          },
        },
        {
          action: "toggle",
          input: { id: 1 },
          expectState: {
            list: {
              items: [
                { id: 1, title: "write tests", done: true },
                { id: 2, title: "ship it", done: false },
              ],
              filter: "all",
              next: 3,
            },
          },
        },
        {
          action: "filter",
          input: { filter: "active" },
          expectState: {
            list: {
              items: [
                { id: 1, title: "write tests", done: true },
                { id: 2, title: "ship it", done: false },
              ],
              filter: "active",
              next: 3,
            },
          },
        },
      ],
    },
    {
      name: "seed, remove, clear keeps ids monotonic",
      props: { seed: ["a", "b", "c"] },
      steps: [
        {
          action: "remove",
          input: { id: 2 },
          expectState: {
            list: {
              items: [
                { id: 1, title: "a", done: false },
                { id: 3, title: "c", done: false },
              ],
              filter: "all",
              next: 4,
            },
          },
        },
        { action: "toggle", input: { id: 3 } },
        {
          action: "clear",
          input: {},
          expectState: {
            list: { items: [{ id: 1, title: "a", done: false }], filter: "all", next: 4 },
          },
        },
        {
          action: "add",
          input: { title: "d" },
          expectState: {
            list: {
              items: [
                { id: 1, title: "a", done: false },
                { id: 4, title: "d", done: false },
              ],
              filter: "all",
              next: 5,
            },
          },
        },
      ],
    },
  ],
});
export default Todo;

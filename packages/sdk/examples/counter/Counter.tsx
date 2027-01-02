// Counter.tsx — THE slop SDK example component.
//
// One definition, every surface: GUI (HTML), TUI, CLI, MCP, API and
// .df all project from this file. State lives in the instance; actions
// are the only way to change it, so every surface stays in sync.
//
// The view is ViewNode IR data built with h() — plain
// { tag, props, children } objects. There is no JSX here and no JSX
// runtime anywhere in the SDK example path: no JSX syntax, no pragma,
// no jsx-runtime import, no React. Surfaces project the IR data
// (HTML string, text, JSON, host createElement); nothing executes JSX.
// (The .tsx extension is retained from the original example path; the
// file contains no JSX.)

import { defineComponent, defineRustFunction, h } from "../../src/define.ts";

export const Counter = defineComponent({
  name: "Counter",
  description: "Counts up and down by a configurable step.",

  // Props: fixed at creation time by whoever mounts the component.
  props: {
    label: { type: "string", default: "Counter", description: "Heading shown above the count" },
    initial: { type: "integer", default: 0, description: "Starting count" },
  },

  // Params: adjustable at runtime (.df / GUI / host). `step` is the GUI
  // default for increment/decrement's `amount`; `accent` feeds the GUI
  // CSS var of the same name.
  params: {
    step: { type: "integer", default: 1, min: 1, description: "Default amount for increment/decrement" },
    accent: { type: "string", default: "#a3a3a3", description: "Accent color (CSS)" },
  },

  initialState: (props: any) => ({ count: props?.initial ?? 0 }),

  // Action run ctx is { state, params } where params are the action's
  // own params (defaults merged by the runtime). That is why the amount
  // is an action param, not read from component params: CLI, MCP and
  // API callers all pass `amount` explicitly, GUI defaults it from the
  // `step` param. Mutate-and-return works under either runtime style.
  actions: {
    increment: {
      description: "Add amount to the count",
      params: {
        amount: { type: "integer", default: 1, min: 1, description: "How much to add" },
      },
      run: ({ state, params }: any) => {
        state.count += params?.amount ?? 1;
        return state;
      },
    },
    decrement: {
      description: "Subtract amount from the count",
      params: {
        amount: { type: "integer", default: 1, min: 1, description: "How much to subtract" },
      },
      run: ({ state, params }: any) => {
        state.count -= params?.amount ?? 1;
        return state;
      },
    },
    add: {
      description: "Add a required amount (may be negative)",
      params: {
        amount: { type: "integer", required: true, description: "How much to add (required)" },
      },
      run: ({ state, params }: any) => {
        state.count += params.amount;
        return state;
      },
    },
    reset: {
      description: "Back to zero",
      run: ({ state }: any) => {
        state.count = 0;
        return state;
      },
    },
  },

  view: ({ state, props, params }: any) =>
    h(
      "section",
      { class: "counter", style: `--accent:${params?.accent ?? "#a3a3a3"}` },
      h("h2", null, props?.label ?? "Counter"),
      h("output", null, String(state.count)),
      h("button", { "data-action": "decrement" }, "-"),
      h("button", { "data-action": "increment" }, "+"),
      h("button", { "data-action": "reset" }, "reset"),
    ),

  // Definition tests: run against a fresh instance (default props) by
  // the SDK test runner; steps dispatch actions in order.
  tests: [
    {
      name: "increment twice",
      steps: [{ action: "increment" }, { action: "increment", expectState: { count: 2 } }],
    },
    {
      name: "add then reset",
      steps: [{ action: "add", params: { amount: 5 }, expectState: { count: 5 } }, { action: "reset", expectState: { count: 0 } }],
    },
  ],
});

export default Counter;

// The same operations as pure Rust functions, for hosts that want the
// logic without an instance (FFI / WASM / generated Rust). Pure: value
// in, value out; the instance above is the stateful projection.
export const rustFunctions = [
  defineRustFunction({
    name: "counter_increment",
    description: "Add amount (default 1) to a counter value",
    params: {
      value: { type: "integer", required: true, description: "Current count" },
      amount: { type: "integer", default: 1, min: 1, description: "How much to add" },
    },
    returns: "integer",
    run: ({ params }: any) => params.value + (params.amount ?? 1),
  }),
  defineRustFunction({
    name: "counter_add",
    description: "Add a required amount (may be negative) to a counter value",
    params: {
      value: { type: "integer", required: true, description: "Current count" },
      amount: { type: "integer", required: true, description: "How much to add (required)" },
    },
    returns: "integer",
    run: ({ params }: any) => params.value + params.amount,
  }),
  defineRustFunction({
    name: "counter_reset",
    description: "Reset a counter value to zero",
    params: {
      value: { type: "integer", required: true, description: "Current count" },
    },
    returns: "integer",
    run: () => 0,
  }),
  defineRustFunction({
    name: "counter_get",
    description: "Read a counter value",
    params: {
      value: { type: "integer", required: true, description: "Current count" },
    },
    returns: "integer",
    run: ({ params }: any) => params.value,
  }),
];

// Counter v2 — view declared as IR data via el() (no JSX runtime),
// zero `any`, logic declared once as Rust fns (not 3 duplicated copies),
// types inferred from schema, view composes a child component.
import { defineComponent, s } from "../../src/v2/core.ts";
import { el, type ViewFn } from "../../src/v2/view-ir.ts";

const Label: ViewFn<{ text: string }> = ({ text }) => el("h2", null, text);

export const Counter = defineComponent({
  name: "Counter",
  description: "Counts up and down by a configurable step.",
  props: s.object({
    label: s.string({ default: "Counter" }),
    initial: s.integer({ default: 0 }),
  }),
  params: s.object({
    step: s.integer({ default: 1, min: 1, description: "GUI default amount" }),
    accent: s.string({ default: "#a3a3a3" }),
  }),
  state: s.object({ count: s.integer() }),
  initial: (props) => ({ count: props.initial }),
  actions: {
    increment: {
      description: "Add amount (default: step param in GUI)",
      input: s.object({ amount: s.integer({ default: 1, min: 1 }) }),
      rust: "counter_increment",
      args: { value: { from: "state", path: "count" }, amount: { from: "input", path: "amount" } },
      applyTo: "count",
      returns: s.integer(),
      ts: ({ value, amount }) => (value as number) + (amount as number),
    },
    add: {
      description: "Add a required amount (may be negative)",
      input: s.object({ amount: s.integer() }),
      rust: "counter_add",
      args: { value: { from: "state", path: "count" }, amount: { from: "input", path: "amount" } },
      applyTo: "count",
      returns: s.integer(),
      ts: ({ value, amount }) => (value as number) + (amount as number),
    },
    reset: {
      description: "Back to zero",
      input: s.object({}),
      rust: "counter_reset",
      args: { value: { from: "state", path: "count" } },
      applyTo: "count",
      returns: s.integer(),
      ts: () => 0,
    },
  },
  view: ({ props, params, state, dispatch }) =>
    el("section", { class: "counter", style: `--accent:${params.accent}` },
      el(Label, { text: props.label }),
      el("output", null, state.count),
      el("button", { "data-action": "increment", onClick: () => dispatch("increment", { amount: params.step }) }, "+"),
      el("button", { "data-action": "reset", onClick: () => dispatch("reset", {}) }, "reset")),
  tests: [
    { name: "increment twice", steps: [{ action: "increment", input: {}, expectState: { count: 1 } }, { action: "increment", input: {}, expectState: { count: 2 } }] },
    { name: "add then reset", steps: [{ action: "add", input: { amount: 5 }, expectState: { count: 5 } }, { action: "reset", input: {}, expectState: { count: 0 } }] },
  ],
});
export default Counter;

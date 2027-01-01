// Timer — enum status state machine. Pure Rust logic: every transition
// takes `now` (epoch ms) as input, so replay/persistence/tests are
// deterministic and no surface hides a clock. Invalid transitions are
// documented no-ops (start while running, pause while idle, ...).
import { defineComponent, s } from "../../src/v2/core.ts";
import { el } from "../../src/v2/view-ir.ts";

const state = s.object({
  status: s.enum(["idle", "running", "paused"] as const, { default: "idle" }),
  elapsedMs: s.integer({ min: 0, default: 0 }),
  startedAt: s.nullable(s.integer({ min: 0 })),
  targetMs: s.integer({ min: 0, default: 0 }),
});
type State = { status: "idle" | "running" | "paused"; elapsedMs: number; startedAt: number | null; targetMs: number };
const live = (st: State, now: number) =>
  st.status === "running" && st.startedAt !== null ? st.elapsedMs + Math.max(0, now - st.startedAt) : st.elapsedMs;

export const Timer = defineComponent({
  name: "Timer",
  description: "Stopwatch with optional target.",
  props: s.object({ label: s.string({ default: "Timer" }) }),
  params: s.object({}),
  state,
  initial: () => ({ status: "idle" as const, elapsedMs: 0, startedAt: null, targetMs: 0 }),
  actions: {
    start: {
      description: "Start/resume at now (no-op while running)",
      input: s.object({ now: s.integer({ min: 0 }) }),
      rust: "timer_start", effects: ["write", "clock"],
      args: { state: { from: "state" }, now: { from: "input", path: "now" } },
      applyTo: ".", returns: state,
      ts: ({ state: st, now }) => {
        const cur = st as State;
        return cur.status === "running" ? cur : { ...cur, status: "running" as const, startedAt: now as number };
      },
    },
    pause: {
      description: "Pause at now, banking elapsed (no-op unless running)",
      input: s.object({ now: s.integer({ min: 0 }) }),
      rust: "timer_pause", effects: ["write", "clock"],
      args: { state: { from: "state" }, now: { from: "input", path: "now" } },
      applyTo: ".", returns: state,
      ts: ({ state: st, now }) => {
        const cur = st as State;
        return cur.status !== "running" ? cur
          : { ...cur, status: "paused" as const, elapsedMs: live(cur, now as number), startedAt: null };
      },
    },
    tick: {
      description: "Bank elapsed up to now without changing status",
      input: s.object({ now: s.integer({ min: 0 }) }),
      rust: "timer_tick", effects: ["clock"],
      args: { state: { from: "state" }, now: { from: "input", path: "now" } },
      applyTo: ".", returns: state,
      ts: ({ state: st, now }) => {
        const cur = st as State;
        return cur.status !== "running" ? cur
          : { ...cur, elapsedMs: live(cur, now as number), startedAt: now as number };
      },
    },
    reset: {
      description: "Back to idle, elapsed 0 (target kept)",
      input: s.object({}),
      rust: "timer_reset", effects: ["write"],
      args: { state: { from: "state" } },
      applyTo: ".", returns: state,
      ts: ({ state: st }) => ({ ...(st as State), status: "idle" as const, elapsedMs: 0, startedAt: null }),
    },
    setTarget: {
      description: "Set target duration ms (0 = none)",
      input: s.object({ targetMs: s.integer({ min: 0 }) }),
      rust: "timer_set_target", effects: ["write"],
      args: { state: { from: "state" }, targetMs: { from: "input", path: "targetMs" } },
      applyTo: ".", returns: state,
      ts: ({ state: st, targetMs }) => ({ ...(st as State), targetMs: targetMs as number }),
    },
  },
  view: ({ props, state: st, dispatch }) =>
    el("section", { class: "timer" },
      el("h2", null, props.label),
      el("output", null, `${st.status} ${st.elapsedMs}ms${st.targetMs ? ` / ${st.targetMs}ms` : ""}`),
      el("button", { "data-action": "start", onClick: () => dispatch("start", { now: Date.now() }) }, "start"),
      el("button", { "data-action": "pause", onClick: () => dispatch("pause", { now: Date.now() }) }, "pause"),
      el("button", { "data-action": "reset", onClick: () => dispatch("reset", {}) }, "reset")),
  tests: [
    { name: "start pause resume", steps: [
      { action: "start", input: { now: 1000 }, expectState: { status: "running", elapsedMs: 0, startedAt: 1000, targetMs: 0 } },
      { action: "start", input: { now: 1500 } },
      { action: "pause", input: { now: 2500 }, expectState: { status: "paused", elapsedMs: 1500, startedAt: null, targetMs: 0 } },
      { action: "start", input: { now: 5000 } },
      { action: "tick", input: { now: 5500 }, expectState: { status: "running", elapsedMs: 2000, startedAt: 5500, targetMs: 0 } },
      { action: "reset", input: {}, expectState: { status: "idle", elapsedMs: 0, startedAt: null, targetMs: 0 } },
    ] },
  ],
});
export default Timer;

/** @jsxImportSource ../../src/v2 */
// Timer v2 — second component in this example, deliberately a different
// state shape from Todo (scalar countdown + status enum, not a list),
// declared with the same schema-first pattern: actions are data
// (input schema + Rust fn + arg binds + applyTo + return schema).
//
// Honest limit: v2 has no host clock/scheduler, so nothing ticks on its
// own. `tick` is an ordinary action a host must dispatch (the view's
// tick button, a CLI call, an interval in a GUI host). This component
// does not claim to be a wall-clock timer by itself — see README.md.
//
// Like Todo, actions return the whole `timer` slice because applyTo
// writes one state path and remaining/elapsed/status move together.
// Field names are single words for the codegen/serde reason in Todo.tsx.
import { defineComponent, s } from "../../src/v2/core.ts";
import type { Infer } from "../../src/v2/schema.ts";

export const TimerStatus = s.enum(["idle", "running", "paused", "done"]);
export type TimerStatus = Infer<typeof TimerStatus>;

export const TimerState = s.object({
  duration: s.integer({ min: 1, description: "Total seconds the timer was set for" }),
  remaining: s.integer({ min: 0 }),
  elapsed: s.integer({ min: 0 }),
  status: TimerStatus,
});
export type TimerState = Infer<typeof TimerState>;

const asTimer = (v: unknown): TimerState => v as TimerState;

export const Timer = defineComponent({
  name: "Timer",
  description: "Countdown timer: set, start, pause, tick, reset. Host drives tick.",
  props: s.object({
    label: s.string({ default: "Timer" }),
    duration: s.integer({ default: 60, min: 1, description: "Initial duration, seconds" }),
  }),
  params: s.object({
    accent: s.string({ default: "#a3a3a3", description: "Accent colour in the view" }),
    step: s.integer({ default: 1, min: 1, description: "Seconds per tick from the view" }),
  }),
  state: s.object({ timer: TimerState }),
  initial: (props) => ({
    timer: { duration: props.duration, remaining: props.duration, elapsed: 0, status: "idle" as TimerStatus },
  }),
  actions: {
    set: {
      description: "Set a new duration and return to idle",
      input: s.object({ seconds: s.integer({ min: 1 }) }),
      rust: "timer_set",
      args: { timer: { from: "state", path: "timer" }, seconds: { from: "input", path: "seconds" } },
      applyTo: "timer",
      returns: TimerState,
      ts: ({ seconds }) => ({
        duration: seconds as number,
        remaining: seconds as number,
        elapsed: 0,
        status: "idle" as TimerStatus,
      }),
    },
    start: {
      description: "Start (or resume) counting; a done timer restarts from full",
      input: s.object({}),
      rust: "timer_start",
      args: { timer: { from: "state", path: "timer" } },
      applyTo: "timer",
      returns: TimerState,
      ts: ({ timer }) => {
        const t = asTimer(timer);
        if (t.status === "done")
          return { duration: t.duration, remaining: t.duration, elapsed: 0, status: "running" as TimerStatus };
        return { ...t, status: "running" as TimerStatus };
      },
    },
    pause: {
      description: "Pause a running timer (no-op unless running)",
      input: s.object({}),
      rust: "timer_pause",
      args: { timer: { from: "state", path: "timer" } },
      applyTo: "timer",
      returns: TimerState,
      ts: ({ timer }) => {
        const t = asTimer(timer);
        return t.status === "running" ? { ...t, status: "paused" as TimerStatus } : t;
      },
    },
    tick: {
      description: "Advance by seconds (default 1); only counts while running, clamps at zero",
      input: s.object({ seconds: s.integer({ default: 1, min: 1 }) }),
      rust: "timer_tick",
      args: { timer: { from: "state", path: "timer" }, seconds: { from: "input", path: "seconds" } },
      applyTo: "timer",
      returns: TimerState,
      ts: ({ timer, seconds }) => {
        const t = asTimer(timer);
        if (t.status !== "running") return t;
        const remaining = Math.max(0, t.remaining - (seconds as number));
        return {
          ...t,
          remaining,
          elapsed: t.duration - remaining,
          status: (remaining === 0 ? "done" : "running") as TimerStatus,
        };
      },
    },
    reset: {
      description: "Back to full duration, idle",
      input: s.object({}),
      rust: "timer_reset",
      args: { timer: { from: "state", path: "timer" } },
      applyTo: "timer",
      returns: TimerState,
      ts: ({ timer }) => {
        const t = asTimer(timer);
        return { duration: t.duration, remaining: t.duration, elapsed: 0, status: "idle" as TimerStatus };
      },
    },
  },
  view: ({ props, params, state, dispatch }) => {
    const { timer } = state;
    return (
      <section class="timer" style={`--accent:${params.accent}`}>
        <h2>{props.label}</h2>
        <output>{`${timer.remaining}s`}</output>
        <p>{`${timer.status} / elapsed ${timer.elapsed}s of ${timer.duration}s`}</p>
        <button data-action="start" onClick={() => dispatch("start", {})}>
          start
        </button>
        <button data-action="pause" onClick={() => dispatch("pause", {})}>
          pause
        </button>
        <button
          data-action="tick"
          onClick={() => dispatch("tick", { seconds: params.step })}
        >
          tick
        </button>
        <button data-action="reset" onClick={() => dispatch("reset", {})}>
          reset
        </button>
      </section>
    );
  },
  tests: [
    {
      name: "set, start, tick to done",
      props: { duration: 3 },
      steps: [
        {
          action: "tick",
          input: {},
          expectState: { timer: { duration: 3, remaining: 3, elapsed: 0, status: "idle" } },
        },
        {
          action: "start",
          input: {},
          expectState: { timer: { duration: 3, remaining: 3, elapsed: 0, status: "running" } },
        },
        {
          action: "tick",
          input: { seconds: 2 },
          expectState: { timer: { duration: 3, remaining: 1, elapsed: 2, status: "running" } },
        },
        {
          action: "tick",
          input: { seconds: 5 },
          expectState: { timer: { duration: 3, remaining: 0, elapsed: 3, status: "done" } },
        },
        {
          action: "start",
          input: {},
          expectState: { timer: { duration: 3, remaining: 3, elapsed: 0, status: "running" } },
        },
      ],
    },
    {
      name: "pause holds, reset restores, set replaces",
      steps: [
        { action: "set", input: { seconds: 10 } },
        { action: "start", input: {} },
        { action: "tick", input: { seconds: 4 } },
        {
          action: "pause",
          input: {},
          expectState: { timer: { duration: 10, remaining: 6, elapsed: 4, status: "paused" } },
        },
        {
          action: "tick",
          input: { seconds: 4 },
          expectState: { timer: { duration: 10, remaining: 6, elapsed: 4, status: "paused" } },
        },
        {
          action: "reset",
          input: {},
          expectState: { timer: { duration: 10, remaining: 10, elapsed: 0, status: "idle" } },
        },
      ],
    },
  ],
});
export default Timer;

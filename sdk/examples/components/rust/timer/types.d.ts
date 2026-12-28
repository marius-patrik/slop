export type TimerStartStateStatus = "idle" | "running" | "paused";
export const TIMER_START_STATE_STATUS_VALUES: readonly TimerStartStateStatus[] = ["idle", "running", "paused"];

export interface TimerStartState {
  status: TimerStartStateStatus;
  elapsedMs: number;
  startedAt: number | null;
  targetMs: number;
}

declare function timer_start(state: TimerStartState, now: number): TimerStartState;

declare function timer_pause(state: TimerStartState, now: number): TimerStartState;

declare function timer_tick(state: TimerStartState, now: number): TimerStartState;

declare function timer_reset(state: TimerStartState): TimerStartState;

declare function timer_set_target(state: TimerStartState, targetMs: number): TimerStartState;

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

export const TIMER_CODEGEN_METADATA = {"schemaVersion":1,"component":"Timer","target":"all","enums":[{"name":"TimerStartStateStatus","values":["idle","running","paused"]}],"structs":["TimerStartState"],"actions":[{"action":"pause","rust":"timer_pause","declared":false,"effects":[],"scopes":["clock","write"],"wasm":"undeclared","refusals":[]},{"action":"reset","rust":"timer_reset","declared":false,"effects":[],"scopes":["write"],"wasm":"undeclared","refusals":[]},{"action":"setTarget","rust":"timer_set_target","declared":false,"effects":[],"scopes":["write"],"wasm":"undeclared","refusals":[]},{"action":"start","rust":"timer_start","declared":false,"effects":[],"scopes":["clock","write"],"wasm":"undeclared","refusals":[]},{"action":"tick","rust":"timer_tick","declared":false,"effects":[],"scopes":["clock"],"wasm":"undeclared","refusals":[]}]} as const;

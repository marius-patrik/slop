// Handwritten once: the actual logic. Signatures generated from schema.
// Same contract as the `ts` fallbacks in ../Timer.tsx. No domain errors
// here (every input is schema-validated before dispatch), so the missing
// Result error channel noted in ../rust-todo/src/functions.rs does not
// bite this component. Distinct arg/result structs per action are a
// codegen artifact; each fn converts explicitly.
use crate::{
    TimerPauseResult, TimerPauseTimer, TimerResetResult, TimerResetTimer, TimerSetResult,
    TimerSetTimer, TimerStartResult, TimerStartTimer, TimerTickResult, TimerTickTimer,
};

pub fn timer_set(_timer: TimerSetTimer, seconds: i64) -> TimerSetResult {
    TimerSetResult {
        duration: seconds,
        remaining: seconds,
        elapsed: 0,
        status: "idle".to_string(),
    }
}

pub fn timer_start(timer: TimerStartTimer) -> TimerStartResult {
    if timer.status == "done" {
        TimerStartResult {
            duration: timer.duration,
            remaining: timer.duration,
            elapsed: 0,
            status: "running".to_string(),
        }
    } else {
        TimerStartResult {
            duration: timer.duration,
            remaining: timer.remaining,
            elapsed: timer.elapsed,
            status: "running".to_string(),
        }
    }
}

pub fn timer_pause(timer: TimerPauseTimer) -> TimerPauseResult {
    TimerPauseResult {
        duration: timer.duration,
        remaining: timer.remaining,
        elapsed: timer.elapsed,
        status: if timer.status == "running" {
            "paused".to_string()
        } else {
            timer.status
        },
    }
}

pub fn timer_tick(timer: TimerTickTimer, seconds: i64) -> TimerTickResult {
    if timer.status != "running" {
        return TimerTickResult {
            duration: timer.duration,
            remaining: timer.remaining,
            elapsed: timer.elapsed,
            status: timer.status,
        };
    }
    let remaining = (timer.remaining - seconds).max(0);
    TimerTickResult {
        duration: timer.duration,
        remaining,
        elapsed: timer.duration - remaining,
        status: if remaining == 0 { "done" } else { "running" }.to_string(),
    }
}

pub fn timer_reset(timer: TimerResetTimer) -> TimerResetResult {
    TimerResetResult {
        duration: timer.duration,
        remaining: timer.duration,
        elapsed: 0,
        status: "idle".to_string(),
    }
}

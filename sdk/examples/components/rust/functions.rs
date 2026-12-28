// Handwritten Rust logic for Todo/Notes/Timer — the ONE implementation
// each action declares (`rust: "todo_add"` etc.). TS fallbacks in the
// .tsx files mirror these exactly and are parity-tested against the
// documented semantics; this file is NOT compiled on the agent VM (no
// cargo/rustc — named, not faked). Codegen (sdk/src/v2/codegen.ts)
// generates the serde dispatch crate around signatures like these;
// enum fields (priority/status) generate real Rust enums, not String.

#[derive(Clone, Debug, PartialEq)]
pub enum Priority { Low, Normal, High }
#[derive(Clone, Debug, PartialEq)]
pub struct TodoItem { pub id: i64, pub title: String, pub done: bool, pub priority: Priority }
#[derive(Clone, Debug, PartialEq)]
pub struct TodoState { pub items: Vec<TodoItem>, pub next_id: i64 }

pub fn todo_add(mut state: TodoState, title: String, priority: Priority) -> TodoState {
    let id = state.next_id;
    state.items.push(TodoItem { id, title, done: false, priority });
    state.next_id += 1;
    state
}
pub fn todo_toggle(mut state: TodoState, id: i64) -> TodoState {
    for item in &mut state.items { if item.id == id { item.done = !item.done; } }
    state
}
pub fn todo_remove(mut state: TodoState, id: i64) -> TodoState {
    state.items.retain(|i| i.id != id);
    state
}
pub fn todo_clear_done(mut state: TodoState) -> TodoState {
    state.items.retain(|i| !i.done);
    state
}

#[derive(Clone, Debug, PartialEq)]
pub struct Note { pub id: i64, pub title: String, pub body: String, pub updated_at: i64 }
#[derive(Clone, Debug, PartialEq)]
pub struct NotesState { pub notes: Vec<Note>, pub next_id: i64 }

pub fn notes_create(mut state: NotesState, title: String, body: String, at: i64) -> NotesState {
    let id = state.next_id;
    state.notes.push(Note { id, title, body, updated_at: at });
    state.next_id += 1;
    state
}
pub fn notes_update(mut state: NotesState, id: i64, title: String, body: String, at: i64) -> NotesState {
    for n in &mut state.notes {
        if n.id == id { n.title = title.clone(); n.body = body.clone(); n.updated_at = at; }
    }
    state
}
pub fn notes_remove(mut state: NotesState, id: i64) -> NotesState {
    state.notes.retain(|n| n.id != id);
    state
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum TimerStatus { Idle, Running, Paused }
#[derive(Clone, Debug, PartialEq)]
pub struct TimerState {
    pub status: TimerStatus, pub elapsed_ms: i64,
    pub started_at: Option<i64>, pub target_ms: i64,
}
fn live(state: &TimerState, now: i64) -> i64 {
    match (state.status, state.started_at) {
        (TimerStatus::Running, Some(s)) => state.elapsed_ms + (now - s).max(0),
        _ => state.elapsed_ms,
    }
}
pub fn timer_start(mut state: TimerState, now: i64) -> TimerState {
    if state.status != TimerStatus::Running {
        state.status = TimerStatus::Running;
        state.started_at = Some(now);
    }
    state
}
pub fn timer_pause(mut state: TimerState, now: i64) -> TimerState {
    if state.status == TimerStatus::Running {
        state.elapsed_ms = live(&state, now);
        state.status = TimerStatus::Paused;
        state.started_at = None;
    }
    state
}
pub fn timer_tick(mut state: TimerState, now: i64) -> TimerState {
    if state.status == TimerStatus::Running {
        state.elapsed_ms = live(&state, now);
        state.started_at = Some(now);
    }
    state
}
pub fn timer_reset(mut state: TimerState) -> TimerState {
    state.status = TimerStatus::Idle;
    state.elapsed_ms = 0;
    state.started_at = None;
    state
}
pub fn timer_set_target(mut state: TimerState, target_ms: i64) -> TimerState {
    state.target_ms = target_ms;
    state
}

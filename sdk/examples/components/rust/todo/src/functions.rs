// Handwritten once: the actual logic. Signatures generated from schema.
use crate::*;
pub fn todo_add(state: TodoAddState, title: String, priority: TodoAddStateItemsPriority) -> TodoAddState {
    todo!("implement todo_add")
}

pub fn todo_toggle(state: TodoAddState, id: i64) -> TodoAddState {
    todo!("implement todo_toggle")
}

pub fn todo_remove(state: TodoAddState, id: i64) -> TodoAddState {
    todo!("implement todo_remove")
}

pub fn todo_clear_done(state: TodoAddState) -> TodoAddState {
    todo!("implement todo_clear_done")
}

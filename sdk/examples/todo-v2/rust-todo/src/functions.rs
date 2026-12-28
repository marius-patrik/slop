// Handwritten once: the actual logic. Signatures generated from schema.
//
// Same contract as the `ts` fallbacks in ../Todo.tsx (trim, monotonic ids,
// unknown id is an error) with one named mismatch: the generated
// signatures return plain values, not Result<_, String>, so there is no
// error channel back to the host. Domain errors therefore panic here
// where TS throws a recoverable error. Fixing that is a codegen change
// (Result-returning signatures), out of scope for this example; until
// then error-path parity between Rust and TS hosts is NOT claimed.
//
// Codegen also emits a distinct struct per action arg/result
// (TodoAddList -> TodoAddResult, ...), so each fn converts item types
// explicitly. Verbose, but mechanical and visible.
use crate::{
    TodoAddList, TodoAddResult, TodoAddResultItems, TodoClearList, TodoClearResult,
    TodoClearResultItems, TodoFilterList, TodoFilterResult, TodoFilterResultItems,
    TodoRemoveList, TodoRemoveResult, TodoRemoveResultItems, TodoToggleList, TodoToggleResult,
    TodoToggleResultItems,
};

pub fn todo_add(list: TodoAddList, title: String) -> TodoAddResult {
    let title = title.trim().to_string();
    if title.is_empty() {
        panic!("todo title must not be empty");
    }
    let mut items: Vec<TodoAddResultItems> = list
        .items
        .into_iter()
        .map(|i| TodoAddResultItems { id: i.id, title: i.title, done: i.done })
        .collect();
    items.push(TodoAddResultItems { id: list.next, title, done: false });
    TodoAddResult { items, filter: list.filter, next: list.next + 1 }
}

pub fn todo_toggle(list: TodoToggleList, id: i64) -> TodoToggleResult {
    if !list.items.iter().any(|i| i.id == id) {
        panic!("todo id {id} not found");
    }
    TodoToggleResult {
        items: list
            .items
            .into_iter()
            .map(|i| TodoToggleResultItems {
                id: i.id,
                title: i.title,
                done: if i.id == id { !i.done } else { i.done },
            })
            .collect(),
        filter: list.filter,
        next: list.next,
    }
}

pub fn todo_remove(list: TodoRemoveList, id: i64) -> TodoRemoveResult {
    if !list.items.iter().any(|i| i.id == id) {
        panic!("todo id {id} not found");
    }
    TodoRemoveResult {
        items: list
            .items
            .into_iter()
            .filter(|i| i.id != id)
            .map(|i| TodoRemoveResultItems { id: i.id, title: i.title, done: i.done })
            .collect(),
        filter: list.filter,
        next: list.next,
    }
}

pub fn todo_filter(list: TodoFilterList, filter: String) -> TodoFilterResult {
    TodoFilterResult {
        items: list
            .items
            .into_iter()
            .map(|i| TodoFilterResultItems { id: i.id, title: i.title, done: i.done })
            .collect(),
        filter,
        next: list.next,
    }
}

pub fn todo_clear(list: TodoClearList) -> TodoClearResult {
    TodoClearResult {
        items: list
            .items
            .into_iter()
            .filter(|i| !i.done)
            .map(|i| TodoClearResultItems { id: i.id, title: i.title, done: i.done })
            .collect(),
        filter: list.filter,
        next: list.next,
    }
}

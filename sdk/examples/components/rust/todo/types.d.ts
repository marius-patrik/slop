export type TodoAddStateItemsPriority = "low" | "normal" | "high";
export const TODO_ADD_STATE_ITEMS_PRIORITY_VALUES: readonly TodoAddStateItemsPriority[] = ["low", "normal", "high"];

export interface TodoAddState {
  items: TodoAddStateItems[];
  nextId: number;
}

export interface TodoAddStateItems {
  id: number;
  title: string;
  done: boolean;
  priority: TodoAddStateItemsPriority;
}

declare function todo_add(state: TodoAddState, title: string, priority: TodoAddStateItemsPriority): TodoAddState;

declare function todo_toggle(state: TodoAddState, id: number): TodoAddState;

declare function todo_remove(state: TodoAddState, id: number): TodoAddState;

declare function todo_clear_done(state: TodoAddState): TodoAddState;

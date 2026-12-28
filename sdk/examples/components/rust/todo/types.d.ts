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

export const TODO_CODEGEN_METADATA = {"schemaVersion":1,"component":"Todo","target":"all","enums":[{"name":"TodoAddStateItemsPriority","values":["low","normal","high"]}],"structs":["TodoAddState","TodoAddStateItems"],"actions":[{"action":"add","rust":"todo_add","declared":false,"effects":[],"scopes":["write"],"wasm":"undeclared","refusals":[]},{"action":"clearDone","rust":"todo_clear_done","declared":false,"effects":[],"scopes":["write"],"wasm":"undeclared","refusals":[]},{"action":"remove","rust":"todo_remove","declared":false,"effects":[],"scopes":["write"],"wasm":"undeclared","refusals":[]},{"action":"toggle","rust":"todo_toggle","declared":false,"effects":[],"scopes":["write"],"wasm":"undeclared","refusals":[]}]} as const;

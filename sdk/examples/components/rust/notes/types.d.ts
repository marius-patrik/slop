export interface NotesCreateState {
  notes: NotesCreateStateNotes[];
  nextId: number;
}

export interface NotesCreateStateNotes {
  id: number;
  title: string;
  body: string;
  updatedAt: number;
}

declare function notes_create(state: NotesCreateState, title: string, body: string, at: number): NotesCreateState;

declare function notes_update(state: NotesCreateState, id: number, title: string, body: string, at: number): NotesCreateState;

declare function notes_remove(state: NotesCreateState, id: number): NotesCreateState;

export const NOTES_CODEGEN_METADATA = {"schemaVersion":1,"component":"Notes","target":"all","enums":[],"structs":["NotesCreateState","NotesCreateStateNotes"],"actions":[{"action":"create","rust":"notes_create","declared":false,"effects":[],"scopes":["clock","write"],"wasm":"undeclared","refusals":[]},{"action":"remove","rust":"notes_remove","declared":false,"effects":[],"scopes":["write"],"wasm":"undeclared","refusals":[]},{"action":"update","rust":"notes_update","declared":false,"effects":[],"scopes":["clock","write"],"wasm":"undeclared","refusals":[]}]} as const;

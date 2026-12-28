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

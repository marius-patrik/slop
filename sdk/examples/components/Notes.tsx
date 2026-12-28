/** @jsxImportSource ../../src/v2 */
// Notes — record-ish list with caller-supplied timestamps (`at`, epoch ms):
// the Rust fn stays pure/deterministic; surfaces that cannot supply a
// clock refuse via the "clock" effect instead of faking time.
import { defineComponent, s } from "../../src/v2/core.ts";

const note = s.object({
  id: s.integer({ min: 1 }),
  title: s.string({ min: 1, max: 200 }),
  body: s.string({ default: "", max: 100_000 }),
  updatedAt: s.integer({ min: 0 }),
});
const state = s.object({ notes: s.array(note), nextId: s.integer({ min: 1, default: 1 }) });
type Note = { id: number; title: string; body: string; updatedAt: number };
type State = { notes: Note[]; nextId: number };

export const Notes = defineComponent({
  name: "Notes",
  description: "Plain-text notes.",
  props: s.object({ label: s.string({ default: "Notes" }) }),
  params: s.object({ previewChars: s.integer({ default: 80, min: 0, max: 1000 }) }),
  state,
  initial: () => ({ notes: [], nextId: 1 }),
  actions: {
    create: {
      description: "Create a note (at = epoch ms, supplied by caller)",
      input: s.object({ title: s.string({ min: 1, max: 200 }), body: s.string({ default: "", max: 100_000 }), at: s.integer({ min: 0 }) }),
      rust: "notes_create", effects: ["write", "clock"],
      args: { state: { from: "state" }, title: { from: "input", path: "title" }, body: { from: "input", path: "body" }, at: { from: "input", path: "at" } },
      applyTo: ".", returns: state,
      ts: ({ state: st, title, body, at }) => {
        const cur = st as State;
        return { notes: [...cur.notes, { id: cur.nextId, title: title as string, body: body as string, updatedAt: at as number }], nextId: cur.nextId + 1 };
      },
    },
    update: {
      description: "Replace title/body of an id (unknown id: unchanged)",
      input: s.object({ id: s.integer({ min: 1 }), title: s.string({ min: 1, max: 200 }), body: s.string({ default: "", max: 100_000 }), at: s.integer({ min: 0 }) }),
      rust: "notes_update", effects: ["write", "clock"],
      args: { state: { from: "state" }, id: { from: "input", path: "id" }, title: { from: "input", path: "title" }, body: { from: "input", path: "body" }, at: { from: "input", path: "at" } },
      applyTo: ".", returns: state,
      ts: ({ state: st, id, title, body, at }) => {
        const cur = st as State;
        return { ...cur, notes: cur.notes.map((n) => (n.id === id ? { id: n.id, title: title as string, body: body as string, updatedAt: at as number } : n)) };
      },
    },
    remove: {
      description: "Delete an id (unknown id: unchanged)",
      input: s.object({ id: s.integer({ min: 1 }) }),
      rust: "notes_remove", effects: ["write"],
      args: { state: { from: "state" }, id: { from: "input", path: "id" } },
      applyTo: ".", returns: state,
      ts: ({ state: st, id }) => {
        const cur = st as State;
        return { ...cur, notes: cur.notes.filter((n) => n.id !== id) };
      },
    },
  },
  view: ({ props, params, state: st, dispatch }) => (
    <section class="notes">
      <h2>{props.label}</h2>
      <ul>
        {st.notes.map((n) => (
          <li>
            <strong>{n.title}</strong>
            {` ${n.body.slice(0, params.previewChars)}`}
            <button data-action="remove" onClick={() => dispatch("remove", { id: n.id })}>delete</button>
          </li>
        ))}
      </ul>
    </section>
  ),
  tests: [
    { name: "create update remove", steps: [
      { action: "create", input: { title: "a", body: "one", at: 1000 }, expectState: { notes: [{ id: 1, title: "a", body: "one", updatedAt: 1000 }], nextId: 2 } },
      { action: "update", input: { id: 1, title: "a2", body: "two", at: 2000 }, expectState: { notes: [{ id: 1, title: "a2", body: "two", updatedAt: 2000 }], nextId: 2 } },
      { action: "remove", input: { id: 1 }, expectState: { notes: [], nextId: 2 } },
    ] },
  ],
});
export default Notes;

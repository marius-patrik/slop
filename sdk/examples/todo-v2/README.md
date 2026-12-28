# Todo + Timer (SDK v2 example)

Two components after Counter, proving the v2 schema-first pattern on
shapes Counter does not cover:

- **Todo** (`Todo.tsx`) — list state. `add / toggle / remove / filter /
  clear`, items `{id, title, done}`, filter `all|active|done`, monotonic
  ids (`next` in state, never reused after remove/clear).
- **Timer** (`Timer.tsx`) — countdown + status enum. `set / start /
  pause / tick / reset`, `idle|running|paused|done`, tick clamps at zero.

Both are declared once — props/params/state/input/return schemas,
actions as data (Rust fn name + declarative arg binds + `applyTo`),
TSX view, tests at the definition — and registered together in one
registry (`main.ts`), so CLI, MCP, HTTP API and TUI are projections of
the same definitions. There is no per-surface implementation.

```sh
bun sdk/examples/todo-v2/main.ts                    # definition tests + manifest
bun sdk/examples/todo-v2/main.ts cli Todo add --title "ship it"
bun sdk/examples/todo-v2/main.ts cli Todo toggle --id 1
bun sdk/examples/todo-v2/main.ts cli Todo filter --filter active
bun sdk/examples/todo-v2/main.ts cli Timer set --seconds 90
bun sdk/examples/todo-v2/main.ts cli help           # every action, from schema
bun sdk/examples/todo-v2/main.ts mcp                # MCP tools on stdio
bun sdk/examples/todo-v2/main.ts api 4321           # HTTP API, localhost
bun sdk/examples/todo-v2/main.ts tui Todo           # terminal session, q quits
bun test sdk/tests/v2-todo.test.ts                  # parity + behaviour tests
bun sdk/examples/todo-v2/gen.ts                     # regenerate Rust crates
```

## Honest limits

- **TS host only, here.** `main.ts` runs the `ts` fallback impls via
  `tsHost`. The Rust crates (`rust-todo/`, `rust-timer/`) are generated
  from the same schemas with handwritten `functions.rs`, but this
  environment has no cargo, so they are **not compiled and not
  parity-tested** — unlike Counter, which ships a committed
  `counter.wasm`. Do not read their presence as Rust/WASM evidence.
- **No error channel in generated Rust.** Codegen signatures return
  plain values, not `Result<_, String>`. Todo's domain errors (empty
  title, unknown id) throw recoverably in TS but `panic!` in Rust.
  Error-path parity is not claimed until codegen gains Result returns.
- **`applyTo` writes one state path.** Actions therefore return the
  whole `list` / `timer` slice so related fields move atomically.
  Fine at this size; it is not a partial-update mechanism.
- **Codegen struct sprawl.** Each action gets distinct arg/result
  structs (`TodoAddList -> TodoAddResult`), so handwritten Rust
  converts between identical shapes per action. Also, codegen emits
  snake_case Rust fields with no serde rename, so schema field names
  here are single words (`next`, not `nextId`) to keep the JSON
  contract intact.
- **Timer does not tick itself.** v2 has no host clock/scheduler;
  `tick` is an action a host must dispatch (view button, CLI, GUI
  interval). No wall-clock behaviour is claimed.
- **No text input in the view.** The v2 JSX runtime has no local
  input-state binding, so the Todo view wires toggle/remove/filter/
  clear buttons but `add` goes through dispatch (CLI/MCP/API/TUI or a
  host form). There is deliberately no decorative dead input.
- **State is in-memory** per registry/process, no auth on API/MCP —
  same limits as the rest of the v2 spike. Localhost only.

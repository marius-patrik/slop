# ADR: SDK v2 — schema-first, Rust logic once, surfaces are projections

## Critique of spike v1 (why "not good enough" was correct)
1. **Logic existed 3×**: TS action closures, TS `rustFunctions` mirrors,
   and an uncompiled Rust crate. Three copies = guaranteed drift; the
   Rust copy was decorative (bridge never wired into dispatch).
2. **Not TSX**: `Counter.tsx` contained `h()` calls; React was a fake
   `createElement`-shaped adapter, no real React, no composition.
3. **No types**: `any` at every authoring call site; schema = 4 scalars,
   no objects/arrays/optional/enum; signatures hand-duplicated TS↔Rust.
4. **Closures can't project**: an action as a TS closure can never become
   a Rust fn, CLI command, or MCP tool — the core abstraction was wrong.
5. **State**: one mutable object, no subscribe (React can't re-render
   properly), no event log, no multi-instance, concurrent dispatch races.

## Alternatives considered (research brief, 2026-12-28)
| Option | Verdict |
|---|---|
| WIT / Component Model + jco | Later, as plugin boundary. CM 1.0 pending, sandbox fights local app |
| wasm-bindgen + tsify | Viable GUI-only; boundary tax, two targets, signatures still Rust-first |
| UniFFI | TS is third-party afterthought, no browser |
| Tauri + specta | Good GUI shell later; solves only GUI, specta v2 RC |
| tRPC | TS-only, disqualifying |
| Dioxus/Leptos | Abandons React authoring, disqualifying |
| protobuf/Connect codegen | Only if public multi-lang API; ceremony, poorer types |
| Custom JSX reconciler / Ink | Ink for TUI if React-TUI required; never write a renderer |
| **Schema-first + generated Rust + registry dispatch (chosen)** | One declaration → TS types, validation, JSON Schema (MCP/API), Rust signatures; logic handwritten once in Rust; native binary modes = CLI/MCP/API/TUI, wasm = GUI offline |

Key insight from research: nothing projects both React markup and Rust
logic to all five surfaces. Split it: **functions project everywhere via
one registry; views share headless state/dispatch, markup per renderer.**

## v2 as implemented (`sdk/src/v2/`, `sdk/examples/counter-v2/`)
- `schema.ts`: rich schemas (object/array/record/enum/optional/nullable),
  `Infer<S>` TS types, validation w/ path errors + defaults, JSON Schema.
- `core.ts`: actions are data — input schema, Rust fn name, declarative
  arg binds, `applyTo` state path. Instance = store: subscribe/version
  (useSyncExternalStore-ready), serialized dispatch, event log,
  schema-valid state invariant, MCP tools projection.
- `codegen.ts`: schema → Rust crate (serde structs, `dispatch(fn,json)`,
  native stdio main, wasm32 alloc/dispatch ABI, no wasm-bindgen).
  `functions.rs` handwritten once, never overwritten.
- `hosts.ts`: `wasmHost` (GUI/Bun/browser), `stdioHost` (native binary
  for CLI/MCP/API/TUI), `tsHost` fallback parity-tested vs wasm.
- `jsx-runtime.ts`: real TSX via `@jsxImportSource`, function-component
  composition, HTML + text renderers of the same tree.

## Verified
- Rust crate compiled native + wasm32 on Mac (cargo 1.100.1);
  native stdio: `counter_increment(41,1) -> {"ok":42}`.
- `bun test sdk/tests/v2.test.ts`: 6 pass — schema, codegen, TS↔WASM
  parity (same sequence, same state/events), concurrency, rejection.
- `tsc --strict` clean on v2 + Counter.tsx (zero `any` in example).

## Honest limits / next leverage (in order)
1. React renderer: real react-dom + `useSyncExternalStore` over Instance
   (store is ready; not yet wired to real React/Vite).
2. Surfaces as modes of one binary/registry: CLI gen, MCP server, HTTP
   API, TUI (Ink or ratatui) — dispatch + tools() already exist.
3. Codegen: enum→Rust enum (currently String), nested struct naming,
   breaking-change diff of schema (buf-style), watch/regenerate.
4. Persistence: event log → file/SQLite, replay on load.
5. Effects: Rust fns needing FS/DB/network — capability context arg,
   native-only, named refusal in wasm (T2-style, never silent).

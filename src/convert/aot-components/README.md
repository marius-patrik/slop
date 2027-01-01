# Workflow 2: TSX components -> full Rust

Patrik's architecture (docs/ONE-CONVERSION.md): two workflows, one
primitive (shared lowering TS/TSX -> IR -> Rust emission).
Workflow 1 converts TS functions to Rust + one registry deriving
server API / MCP / clap CLI. This is Workflow 2: TSX components compile
against those Rust functions to full Rust, and the same components render
to Rune GUI and ratatui TUI from the one primitive.

## Layout and the shared-core merge

- `../aot/expr.ts` — shared core. Generic IR -> Rust expression/statement
  emission over the canonical `Value`. Knows nothing about components;
  plugs in through `EmitHooks` (jsx, hookDecl, hookStmt, resolveName,
  callName).
- `../aot/value.rs` — the ONE canonical dynamic `Value` + JS semantics,
  shared by Workflow 1 and Workflow 2 (the old rt/support fork is
  deleted). Arc<Mutex> interior, Send+Sync. With a real wf1 crate wired,
  the components crate's `support` module re-exports this type from
  there, so there is exactly one Value type identity in the app.
- `component.ts` — component-specific layer: props, hook state slots
  (`Rc<RefCell<Vec<Value>>>`, setters are closures over the slot vec),
  handler methods + `dispatch`, effect registration + `run_effects`,
  render-local functions as struct methods, JSX -> surface-node tree,
  child components instantiated when in the emitted set, lucide -> Icon
  nodes, style decls -> surface `Style`.
- `emit.ts` + `wf1-resolve.ts` — crate assembly. With `opts.wf1`,
  components depend on the real Workflow 1 functions crate
  (`crate::wf1::<module>::<item>`), resolved through re-export chains to
  the origin item; only refs that cannot resolve keep stubs under
  `crate::wf1_stubs`, each a named `wf2/wf1-stub` loss with its reason.
  The wf1 crate splits per package group, SCC-condensed (cyclic groups
  merge; Rust crates cannot cycle), with `slop-rt` holding Value.
- `proof.ts` — emits 5 real DockFlow components to a crate with a proof
  binary (tree JSON, ratatui snapshot, dispatch state-change) and a Rune
  example behind the `rune-proof` feature.
- `scale.ts` — emit all components, counts/losses; optional N-component
  crate for cargo-check extrapolation.

## Semantics notes

- Render returns `surface_node::Node`; the identical tree feeds
  `surface-rune::to_el` and `surface_tui::snapshot_text`. Per-surface
  losses are emitted by those crates, not hidden here.
- Handlers/effects/local functions are struct methods. Captured render
  locals that are not props/state/setters/local-fns are bound Undefined
  with a named `wf2/handler-capture` loss.
- Async is synchronous emission with `wf2/await` / `wf2/async-fn` losses;
  no async suspension exists yet. Host calls (external packages, browser
  APIs) route to `host_call` and are named `wf2/host-binding` losses.
- Nothing here interprets IR at run time in the shipped app: component
  bodies are native Rust statements. `Value` is a dynamic type, not an
  interpreter.

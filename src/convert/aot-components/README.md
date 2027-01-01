# Workflow 2: TSX components -> full Rust

Patrik's architecture (docs/ONE-CONVERSION.md): two workflows, one
primitive (shared lowering TS/TSX -> IR -> Rust emission).
Workflow 1 converts TS functions to Rust + one registry deriving
server API / MCP / clap CLI. This is Workflow 2: TSX components compile
against those Rust functions to full Rust, and the same components render
to Rune GUI and ratatui TUI from the one primitive.

## Layout and the shared-core merge

- `expr.ts` — **shared-core candidate.** Generic IR -> Rust
  expression/statement emission over `support::Value`. Knows nothing about
  components; plugs in through `EmitHooks` (jsx, hookDecl, hookStmt,
  resolveName, callName). At integration this file should move into
  `src/convert/aot/` unchanged and Workflow 1 should import it instead of
  growing a second emitter. If wf1 already has an equivalent, merge by
  keeping one and deleting the other — two emitters is a design failure.
- `support.rs` — **shared-core candidate.** The dynamic `Value` type and
  JS operator/method semantics emitted Rust operates on, plus host-binding
  routing (`host()`/`host_call`, i18n `t` fallback, HOST_LOG). wf1 typed
  emission narrows where `Value` is needed; it should not fork this file.
- `component.ts` — component-specific layer: props, hook state slots
  (`Rc<RefCell<Vec<Value>>>`, setters are closures over the slot vec),
  handler methods + `dispatch`, effect registration + `run_effects`,
  render-local functions as struct methods, JSX -> surface-node tree,
  child components instantiated when in the emitted set, lucide -> Icon
  nodes, style decls -> surface `Style`.
- `emit.ts` — crate assembly: components tree mirroring source paths,
  wf1 stub tree at the exact module paths wf1 will fill
  (`crate::wf1::<module>::<fn>(args: &[Value]) -> Value`), Cargo.toml.
  Integration replaces stubs with real wf1 emission; call sites do not
  change.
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

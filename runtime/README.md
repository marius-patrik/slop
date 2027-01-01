# slop-runtime

Rust runtime executing `slop.convert/1` IR bundles (see
`../docs/ONE-CONVERSION.md`). One crate: `crates/slop-runtime`
(lib `slop_runtime` + demo binary `slop-demo`).

## What surfaces/server tracks can rely on

- `Runtime::from_json(bundle_text)` / `Runtime::with_host(bundle, host)`.
- `rt.render() -> Node`: serializable tree
  `{kind, key?, text?, style, attrs, handlers: {onClick: handler_id}, children}`.
  Element kinds are tag names, `#text`, `#fragment`, `icon:<name>`,
  `embed:<kind>`. Handler ids are stable for the same tree shape.
- `rt.dispatch(handler_id, event_json) -> Node`: runs the handler closure,
  commits effects, re-renders.
- `rt.resolve_query(procedure, args, result) -> Option<Node>`: async query
  results re-enter as actions; pending `query()` promises resolve too.
- `rt.advance_time(ms) -> Option<Node>`: virtual clock, fires timers.
- `rt.call_procedure(id, input) -> Value`: executes a procedure body from
  the bundle (server surface). Body is called as `body(ctx, input)` where
  `ctx = {input, auth}`.
- `Host` trait (`src/host.rs`): log, translate, store_get/set, fetch,
  query (procedure transport; `Ok(None)` = pending), now_ms.
  `MemoryHost` is the in-memory test double.
- Hooks: useState, useRef, useMemo, useCallback, useEffect,
  useLayoutEffect, useReducer, useContext (+ createContext/Provider),
  useSyncExternalStore, useQuery, useMutation, useId, useTransition,
  useDeferredValue, useImperativeHandle. Custom hooks are ordinary IR
  functions calling these.
- Instances keyed by tree path (`root/Child#a`, `root/Child[0]`), hook
  slots by index; unmounted instances run effect cleanups and store
  unsubscribes.

## IR tags

Implemented and needed-but-unnamed tags are listed at the top of
`crates/slop-runtime/src/ir.rs` — that file is the single mirror of
`src/convert/ir.ts`; tag alignment is a one-file change there.
Unknown tags fail with a named error, never silently.

## Known subset limits (named, not silent)

- `await` on a pending promise errors (no async suspension yet);
  resolved/rejected promises and async-function wrapping work.
- RegExp is literal-substring only (no regex engine).
- `instanceof` returns false; `Date` carries epoch-ms only.
- Loop guard at 1e6 iterations per loop execution.

## Verify

```
cargo test --offline
cargo build --offline
./target/debug/slop-demo            # embedded Counter bundle
./target/debug/slop-demo bundle.json
```

# slop SDK GUI — React + Vite renderer over the v2 store

Real React app rendering the v2 `Counter` (`sdk/examples/counter-v2/`)
through the v2 store (`sdk/src/v2`). No second Counter implementation:
the component definition, its TSX view, schemas, and Rust logic are the
same ones the CLI/MCP/API/TUI surfaces project.

## Run

```sh
cd sdk/gui
bun install
bun run dev      # Vite dev server, PORT env overrides 5174
bun run build    # tsc --noEmit && vite build -> dist/ (incl. counter.wasm asset)
bun run preview  # serve dist/, PREVIEW_PORT overrides 4174
bun run test     # bun test ./tests/gui.check.tsx
bun run typecheck
```

## How it works

- **Store → React:** `useInstanceVersion` (`src/useInstance.ts`) is
  `useSyncExternalStore(instance.subscribe, instance.getVersion, …)`.
  Every committed dispatch bumps the instance version and re-renders.
- **View → React:** the Counter view is TSX compiled to renderer-neutral
  VNodes by `sdk/src/v2/jsx-runtime` (a pre-plugin in `vite.config.ts`
  forces that jsxImportSource for the example view; without it,
  plugin-react would compile the view to React elements and silently
  break the VNode contract in the browser). `src/renderer.ts` turns the
  VNode tree into real React elements, event handlers intact, so the
  view's `+`/`reset` buttons dispatch through the store.
- **Dispatch → Rust:** boot loads the committed
  `sdk/examples/counter-v2/counter.wasm` (Vite asset, fetched) and runs
  actions on the WASM host — real Rust. If that fails, the app falls
  back to the **named** `ts-fallback` host and badges it with the
  reason; it never silently pretends Rust ran. The host can be switched
  live in Settings; state and the event log carry across the switch.
- **Adjustable, no dead settings:** `step`/`accent` params and `label`
  prop are validated against the component's own schemas and written to
  the instance (invalid values rejected with the schema error shown);
  density, count size, corner radius, event-log and snapshot toggles
  all drive CSS variables / rendering. OLED theme: true black,
  grayscale surfaces, 1px borders, accent from the `accent` param.

## Tests

`tests/gui.check.tsx` (named `.check.` so the repo-root `bun test`
discovery does not pick it up before this package's deps are installed):
renderer prop/style conversion + fail-closed props, WASM dispatch,
named fallback on WASM failure, host-switch preservation, React
rendering the VNode view with clicks dispatching through the WASM
store, and the full App (boot on WASM, step/label/host/settings wired)
in happy-dom.

## Honest limits

- One component (Counter), hand-wired boot. No generic component
  registry/browser, routing, or multi-instance UI yet.
- Settings/params are in-memory only; nothing persists across reload
  (persistence is a separate track — not touched here).
- Param edits mutate `instance.params` and re-render from the GUI;
  core notifies subscribers on dispatch, not on param mutation, so an
  external param change would not re-render until the next dispatch.
- Verified by bun tests (happy-dom), `tsc`, Vite build, and dev-server
  module inspection. Not verified in a real browser / Patrik's view.

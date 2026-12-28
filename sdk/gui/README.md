# slop SDK GUI — registry-driven React renderer over the v2 store

Real React app rendering registered v2 components (`sdk/src/v2`)
through the v2 store. No second component implementation: definitions,
TSX views, schemas, and Rust logic are the same ones the
CLI/MCP/API/TUI surfaces project. The GUI itself is not hand-wired to
Counter — Counter is simply the only component registered by default
(it is the only v2 example); registering another `ComponentDef` in
`createDefaultRegistry()` (`src/App.tsx`) is the whole integration.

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

- **Registry + routing** (`src/registry.ts`): `ComponentRegistry`
  holds `{id, def, loadWasm?}` entries; duplicate ids and unknown
  lookups fail closed. Hash routes: `#/` registry home, `#/c/<id>`
  component, `#/i/<id>` instance; unknown routes/components/instances
  are shown as such, never silently redirected.
- **Multi-instance**: any number of instances per component, each an
  independent v2 store (state/params/props/events). Create from the
  sidebar/home, duplicate (same props/params, fresh state), remove,
  drag to reorder (or context-menu Move up/down), right-click context
  menu (open/duplicate/move/copy route/remove). Sidebar is
  drag-resizable. Order and width persist.
- **Generic editors/actions**: params/props editors and the action
  panel are derived from the component's schemas (integer/number/
  string/color/boolean/enum/JSON), validated against those schemas —
  invalid values are rejected with the schema error shown, never
  stored. No per-component GUI code. Prop edits re-derive initial
  state until the first dispatch (so e.g. Counter `initial` is live,
  not a dead setting); afterwards they apply to duplicates.
- **Store → React:** `useInstanceVersion` (`src/useInstance.ts`) is
  `useSyncExternalStore(instance.subscribe, instance.getVersion, …)`.
  Every committed dispatch bumps the instance version and re-renders.
- **View → React:** component views are TSX compiled to
  renderer-neutral VNodes by `sdk/src/v2/jsx-runtime` (a pre-plugin in
  `vite.config.ts` forces that jsxImportSource for example views).
  `src/renderer.ts` turns the VNode tree into real React elements,
  event handlers intact, so view buttons dispatch through the store.
- **Dispatch → Rust, per component:** host resolution is per registry
  entry (`src/host.ts`). WASM is primary: entries with a `loadWasm`
  artifact (Counter: committed `counter.wasm`, fetched) run real
  Rust. Entries without one, or whose WASM load fails, run on the
  **named** `ts-fallback` host, badged per instance with the reason —
  never silently pretending Rust ran. The host preference can be
  switched live in Settings; every instance's state and event log
  carry across the switch.
- **Persistence** (`src/settings.ts`): named adapter, shown in the UI.
  Default is `localStorage` (probed, key `slop-sdk-gui:v1`) storing
  settings, host preference, instance order, and per-instance
  `{props, params, state, events}` — so density/accent/step/label,
  counts, and event logs survive reload. The v2 fs event-log store
  (`sdk/src/v2/persistence`) is Node-only, hence the browser adapter
  behind the same snapshot shape. If localStorage is unavailable or
  throws, a named `memory-only` adapter is used and the reason is
  surfaced. Corrupt stored data is backed up to
  `slop-sdk-gui:v1:corrupt` before defaults are used; instances whose
  component is not registered are preserved verbatim in storage and
  listed as unavailable, never dropped.
- **Adjustable, no dead settings:** density, count size, corner
  radius, sidebar width, event-log/snapshot toggles, host, and the
  three icon-size tokens all drive CSS variables/rendering and
  persist. OLED theme: true black, grayscale surfaces, 1px borders,
  accent from the selected instance's `accent` param. Icons exist in
  exactly three sizes (`--icon-s/m/l` tokens, adjustable, count stays
  three; enforced by test).

## Tests

`tests/gui.check.tsx` (named `.check.` so the repo-root `bun test`
discovery does not pick it up before this package's deps are
installed): renderer conversion + fail-closed props, registry/routing/
reorder, settings adapter roundtrip/corruption-backup/clamping/
memory-only fallback, three-icon-sizes + OLED CSS, WASM dispatch,
named fallback (WASM failure and no-artifact component), host-switch
preservation, multi-instance independence, React rendering the VNode
view with clicks dispatching through the WASM store, and the full App
in happy-dom: multi-instance create/independence, step/label/accent/
density persistence across remount, reorder, context-menu
duplicate/remove, a second registered component (Greeter, test-only)
with generic action dispatch on the named fallback, unknown route,
and default-registry boot persisting to localStorage.

## Honest limits

- Only Counter is registered by default — it is the only v2 example
  component in the repo. The registry path is proven with a second
  component in tests, but no second production component exists yet.
- Persistence is localStorage (single browser/profile, ~5MB quota,
  no sync, no checksum/replay verification like the fs event log).
  Save failures are surfaced, not retried.
- Param/prop edits mutate the instance and re-render from the GUI;
  core notifies subscribers on dispatch, not on param mutation, so an
  external param change would not re-render until the next dispatch.
- Drag reorder and sidebar resize use HTML5 drag/pointer events;
  covered by unit tests for reorder logic and menu-based move, not by
  simulated drag gestures. Copy-route needs clipboard permission,
  otherwise the route is shown in the notice.
- Verified by bun tests (happy-dom), `tsc`, and Vite build. Not
  verified in a real browser / Patrik's view.

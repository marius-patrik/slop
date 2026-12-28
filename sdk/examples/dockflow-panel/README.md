# DockFlow panel extraction — ProblemsPanel

One real DockFlow panel running today on the slop sdk v2 JSX runtime,
minimal rewrite. Track C of the Dockflow Rust/Rune migration plan
(strangler: prove a panel lowers before building the compiler).

## Provenance

- Source: `marius-patrik/DockFlow` dev `f764ad65c85d865ffc664abdb6d08da7cdea8f83`,
  `src/panels/ProblemsPanel.tsx`, 160 LOC.
- Chosen because: smallest *real* panel (FileExplorerPanel is 110 LOC but
  delegates everything to the shared FileTree; smaller panels are
  2–47 LOC re-export wrappers). No editor/canvas; deps are query/auth/
  toolbar/i18n/icons/Input/panel-states — all fixture-stubbable.

## Exact rewrites (measured)

`diff` original vs `ProblemsPanel.tsx` here: **11 lines changed +
5 header lines added, 0 body lines changed** (body byte-identical,
verified by diffing from line 12 / line 17 respectively).

- Added: `/** @jsxImportSource ../../src/v2 */` + 4 provenance comments.
- Changed: the 11 import specifiers only, each pointing at `./shims/*`:
  `@tanstack/react-query`, `lucide-react`, `react`, `react-i18next`,
  `@/components/PanelStates`, `@/components/ui/input`,
  `@/lib/auth-client`, `@/lib/layout`, `@/lib/outline`,
  `@/lib/toolbar`, `@/lib/trpc`.
- Hooks (`useState`×2, `useMemo`), Tailwind `className`s, JSX, handlers:
  untouched.

Everything else in this directory is new fixture/harness code, not
rewrites of the panel: `fixture.ts` (diagnostics/session/toolbar/
navigation capture, EN strings copied from DockFlow
`src/i18n/en/part-06.ts`), `shims/` (11 adapters), `main.ts` (proof).

## Run / evidence

```sh
bun sdk/examples/dockflow-panel/main.ts   # 12 checks, exit 0
bun build sdk/examples/dockflow-panel/main.ts --target bun --outfile /tmp/dp.js && bun /tmp/dp.js
```

Checks: file groups + 4 diagnostic rows render; severity icons and
Tailwind classes pass through; toolbar contributions captured
(`4 problems` status); search `onChange` filters to 1 row; toolbar
severity submenu filters to errors; toolbar refresh refetches; row
click opens file + reveals line 42; empty/loading/error+retry/
signed-out states. Output snapshot: `snapshot.txt` (renderText +
renderHtml). Not verified: `tsc` typecheck (no node_modules/tsc in
this clone; Bun transpiles without typechecking), any visual/pixel
parity, real DockFlow data.

## Blockers / what the shims hide (next slices, in order)

1. **Tailwind/className**: classes pass through as literal `className`
   attributes; sdk v2 `renderHtml` does not map `className`→`class`,
   and no Tailwind CSS/theme vars (`text-muted-foreground`,
   `text-destructive`, `hover:bg-accent`, `size-4`…) are resolved.
   Needs the plan's Tailwind-subset compiler or a CSS harness.
2. **Hooks**: shim `useState` is fixture-override by call order,
   `useMemo` evaluates eagerly. No `useEffect`/`useRef`/`useContext`,
   no re-render scheduling — compiler must lower hooks to state fields
   (plan §2). This panel uses only useState/useMemo; corpus panels
   won't be so kind (useEffect ×1,809 in DockFlow components).
3. **Data/auth**: `useQuery`+tRPC `lsp.diagnostics` (5s refetch),
   `useSession` — fixture data only. Real slice = registry procedure
   binding (plan §2/§7), incl. unauthorized/pending/error shapes.
4. **PanelStates** (225 LOC real): shimmed to 3 plain divs. Real one
   pulls `ui/alert|button|empty|kbd|skeleton`, AnimatedIcon, app-store,
   i18n. Extracting it unchanged is the natural next panel-adjacent slice.
5. **Input** (29 LOC real): wraps `@base-ui/react/input` + `cn()` +
   `resolveInputAttributes` + long Tailwind string; shim passes props
   through with no styling/attribute defaults.
6. **Icons**: lucide components shimmed to named `<span data-icon>`;
   real extraction needs lucide path data rendered as SVG/Rune paths,
   sized by the `size-*` classes.
7. **Toolbar/layout/outline**: contributions and navigation captured,
   not rendered/executed. Real host must project toolbar actions/
   status and open-file/reveal into the shell (or CLI/MCP equivalents).
8. **i18n**: EN `problems.*` strings copied; CS/SK + interpolation
   beyond `{{count}}` not wired.
9. **Not yet a sdk v2 component**: no `defineComponent` schema/actions/
   tests wrapper, so no CLI/MCP/API/TUI projection yet. The fixture
   actions (search, filter, refresh, select) are the action set that
   wrapper would declare.

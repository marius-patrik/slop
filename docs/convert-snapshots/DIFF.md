# Real-screen proof diff — PanelLoading (2027-01-01)

Converted component: `packages/client/src/components/panel-loading.tsx`
(real DockFlow component, Workflow 2 Rust emission, props
stage="Converting pages 3 of 12", onCancel present).
Same emitted node tree rendered three ways:
- Rune headless: `rune-panel-loading.png` + `rune-panel-loading.tree.json`
  (CpuPainter fallback, no GPU in VM; 0 named Rune losses from surface-rune)
- ratatui: `tui-panel-loading.txt` (8 named TUI losses in latest run)
- Node tree: `panel-loading.tree.json`
React reference: `react-shell-dockflow.png` (DockFlow screenshot corpus,
`.dev/tests/visual/shell-dockflow.png`) — whole shell, NOT the same screen.
There is no corpus screenshot of PanelLoading, so identical-to-React is
NOT proven by this proof. It proves the pipeline renders a real component
on both surfaces from one tree; fidelity defects below are named.

## What matches the React component definition
- Column layout, gap 12px, padding 16px, height 100%, overflow hidden.
- Stage text "Converting pages 3 of 12", font-size 14px, colour resolved
  from var(--muted-foreground) to rgb(161,161,161) (dark theme oklch 0.708).
- Skeleton sizes: 224x32 and flex-1 min-height 96; aria role/label preserved.
- Child components are real nodes (fix/child-components): Skeleton x2 are
  `box` nodes with data-slot="skeleton", background rgb(38,38,38),
  border-radius 6, parent className sizes merged onto the child root;
  Button is a `button` node (data-variant="outline", data-size="sm")
  containing text "Cancel loading". Zero `custom` nodes in
  `panel-loading.tree.json`. Slow-loading message renders (proof harness
  forces the slow state the 10s timer sets).

## Defects (not identical)
1. ~~Child components Skeleton and Button render as `[custom: …]`
   placeholders~~ FIXED in fix/child-components: root was exact-match
   child id resolution failing on `export *` barrel shims
   (`@/components/ui/skeleton` -> `@dockflow/lib/...`). Resolver now
   follows default/named/star re-exports, barrels, aliases, namespace
   tags and same-file children; proof loads the transitive child closure.
   Remaining Button defect: variant chrome classes come from
   `buttonVariants()` (cva host call) and are not resolved to style
   decls, so the button node carries only flex-shrink from the parent
   className — no border/padding/height yet. Skeleton animate-pulse is
   a motion variant, not emitted.
2. Rune text renders near-white, not rgb(161,161,161): surface-rune does
   not apply Style.color to text nodes yet.
3. No background fill on root (React inherits shell background); Rune
   canvas defaults black, coincidentally close to dark theme.
4. TUI quantisation: skeleton boxes are background-coloured areas with no
   text, so the text snapshot shows blank rows where React shows pulsing
   blocks; proportions approximate, colour not visible in text snapshot.
   Button text does not appear in the TUI snapshot (button node height
   quantises away without resolved variant padding/height).
5. Cancel handler dispatch not exercised in snapshot (onClick prop is
   forwarded to Button and present in tree attrs).

## Whole-tree style defect counts (conversion run 2027-01-01)
- wf2/style-property 12,630 (top: line-height 1,072, white-space 728,
  padding sides ~2,415 — padding/margin sides fixed after this run,
  flex-wrap 565, inset top/left/bottom/right 1,793, text-overflow 480)
- wf2/style-value 1,015 (was 4,255 before var()/oklch resolution;
  top remaining: font-size var(--text-caption) 144, width max-content 24,
  currentColor 26, inherit values)
- wf2/style-variants 1,082 (hover/focus/dark/breakpoint decls not emitted)
Owners: style-property/variants = surface Style + Rune/TUI mapping;
child-component = fixed (fix/child-components), remaining = cva variant
style resolution; text colour = surface-rune.

# Real-screen proof diff — PanelLoading (2027-01-01)

Converted component: `packages/client/src/components/panel-loading.tsx`
(real DockFlow component, Workflow 2 Rust emission, props
stage="Converting pages 3 of 12", onCancel present).
Same emitted node tree rendered three ways:
- Rune headless: `rune-panel-loading.png` + `rune-panel-loading.tree.json`
  (CpuPainter fallback, no GPU in VM; 0 named Rune losses from surface-rune)
- ratatui: `tui-panel-loading.txt` (2 named TUI losses)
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

## Defects (not identical)
1. Child components Skeleton and Button render as `[custom: Skeleton]` /
   `[custom: Button]` placeholders in Rune and TUI — they were not in the
   proof emission set (wf2/child-component-not-emitted, 2,000 whole-tree).
   React shows pulsing skeleton blocks and an outline Cancel button.
2. Rune text renders near-white, not rgb(161,161,161): surface-rune does
   not apply Style.color to text nodes yet.
3. No background fill on root (React inherits shell background); Rune
   canvas defaults black, coincidentally close to dark theme.
4. TUI quantisation: skeleton/button are text placeholders, proportions
   approximate, no colour in text snapshot.
5. Slow-loading message + Cancel handler dispatch not exercised in snapshot.

## Whole-tree style defect counts (conversion run 2027-01-01)
- wf2/style-property 12,630 (top: line-height 1,072, white-space 728,
  padding sides ~2,415 — padding/margin sides fixed after this run,
  flex-wrap 565, inset top/left/bottom/right 1,793, text-overflow 480)
- wf2/style-value 1,015 (was 4,255 before var()/oklch resolution;
  top remaining: font-size var(--text-caption) 144, width max-content 24,
  currentColor 26, inherit values)
- wf2/style-variants 1,082 (hover/focus/dark/breakpoint decls not emitted)
Owners: style-property/variants = surface Style + Rune/TUI mapping;
child-component = wf2 emission set completeness; text colour = surface-rune.

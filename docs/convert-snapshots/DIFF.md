# Real-screen proof diff — PanelLoading (2027-01-01, style-fidelity update)

Converted component: `packages/client/src/components/panel-loading.tsx`
(real DockFlow component, Workflow 2 Rust emission, props
stage="Converting pages 3 of 12", onCancel present).
Same emitted node tree rendered three ways:
- Rune headless: `rune-panel-loading.png` + `rune-panel-loading.tree.json`
  (CpuPainter fallback, no GPU in VM)
- ratatui: `tui-panel-loading.txt` (4 named TUI losses: custom Skeleton x2,
  custom Button, truecolor)
- Node tree: `panel-loading.tree.json`
React reference: `react-shell-dockflow.png` (DockFlow screenshot corpus,
`.dev/tests/visual/shell-dockflow.png`) — whole shell, NOT the same screen.
There is no corpus screenshot of PanelLoading, so identical-to-React is
NOT proven by this proof. It proves the pipeline renders a real component
on both surfaces from one tree; fidelity defects below are named.

## What matches the React component definition
- Column layout, gap 12px, padding 16px, height 100%, overflow hidden.
- Stage text "Converting pages 3 of 12", font-size 14px, line-height 20px
  (new), colour resolved from var(--muted-foreground) to rgb(161,161,161)
  (dark theme oklch 0.708) and now inherited by the text leaf on both
  surfaces (was near-white in Rune: DIFF defect 2, fixed in surface-rune
  + surface-tui inheritance).
- Root paints theme background oklch(0 0 0) when it declares none
  (was canvas default: defect 3, fixed in surface-rune `to_el`).
- Skeleton sizes: 224x32 and flex-1 (flex_grow 1, flex_shrink 1,
  flex_basis 0, min-height 96); aria role/label preserved.
- Cancel button align-self flex-start now emitted (was a style-property
  loss).

## Defects (not identical)
1. Child components Skeleton and Button render as `[custom: Skeleton]` /
   `[custom: Button]` placeholders in Rune and TUI — child-component
   track owns emission-set completeness (wf2/child-component-not-emitted).
   React shows pulsing skeleton blocks and an outline Cancel button.
2. TUI quantisation: skeleton/button are text placeholders, proportions
   approximate, colour not visible in the text snapshot (truecolor is
   emitted; named loss).
3. Slow-loading message + Cancel handler dispatch not exercised in snapshot.
4. rem lengths convert at 16px/rem in wf2 emission; DockFlow's default
   root font is 14px, so rem-derived sizes (gap/padding/widths from
   Tailwind spacing) are ~14% larger than React at default settings.
   Named here, not yet fixed (frontend decls are rem strings; fixing the
   base is a conversion-wide decision).

## Whole-tree style defect counts (style-fidelity track, 2027-01-01)
Measured by whole-tree component emission (2,800 components, scale.ts +
loss recount), before = integration conversion run, after = this branch:
- wf2/style-property: 12,630 -> 0. Typed Style fields now cover inset,
  line-height, white-space, flex-wrap, text-overflow/align/transform/
  decoration, font-family/style/variant-numeric, letter-spacing,
  pointer-events, user-select, object-fit, align-self/content,
  justify-items, flex-basis, order, aspect-ratio, border-style/widths,
  outline, grid template/column/row, background-image, fill/stroke,
  transform, animation, word-break, overflow-wrap, list-style,
  vertical-align, container-type, logical padding/margin/inset sides.
  Remaining untyped declarations (3,054) are carried verbatim in
  Style.extra and name-dropped by each surface (top: child-margin-block-
  start 374, clip 279, transition-property 262, transition-duration 248,
  transition 161, --translate-x 119, transform-origin 112, will-change
  102) — carried, not silent, not applied.
- wf2/style-variants: 1,082 -> 0. 2,118 variant layers emitted into
  Style.variants (hover/focus/dark/breakpoint/container/data-aria/...).
  Surfaces apply hover background (Rune) / focus reversal (TUI) and
  name-drop the rest per layer.
- wf2/style-value: 1,015 -> 561 (further fill:none/stroke-numeric/
  !important/ch/border-radius-inherit fixes landed after that recount,
  exact new total not re-measured). Closed: var(--text-caption/mini/
  micro) 197, max/min/fit-content, currentColor, inherit, max-*:none,
  var() fallback chains, color-mix fractions, Tailwind --color-* palette,
  calc() arithmetic incl. percent-px, vw/vh/ch lengths. Remaining top:
  unresolved component-local vars (--gutter, --available-height/width,
  --as-*, --cp-*, --dh-*), bogus font-size colour vars from source
  arbitrary properties, container-query units (cqi), min() mixed lengths.
Owners: extra/variant application = surfaces; child-component = wf2
emission set; rem base = conversion-wide decision.

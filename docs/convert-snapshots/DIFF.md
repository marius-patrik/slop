# Motion + pixel proof (2027-01-01, motion-pixel track)

## Button tag defect: fixed at root
`@base-ui/react/button` exports `Button` itself (no `.Root` member);
emission matched only `Root`, so it fell through to a tagless Box.
Direct-root primitives now map by package (Button/Input/Separator/
Checkbox/Switch/Slider), and host nodes carry the DOM element Base UI
renders where verified (`button`/`input`/`div`/`svg`/`img`; menu and
select items are divs; unknown members carry no guessed tag).
Regenerated `panel-loading.tree.json`: Cancel node is
`kind=button, tag=button`. Regression tests in
`tests/convert-child-components.test.ts`.

## Motion applied on surfaces
Canonical motion in `surface-node/src/motion.rs`: transition/animation
spec parsing (shorthand + longhands folded in `resolve.rs`), easing
(linear/keywords/cubic-bezier incl. spring overshoot/steps), keyframes
pulse/spin/ping/bounce/enter/exit, transition interpolation
(colour/opacity/transform/length), reduced-motion rest state.
Unknown keyframes and unparseable specs are named losses.
- Wf2 resolves theme motion vars at emission
  (`var(--motion-duration-fast)` -> `120ms` in the Button tree).
- Rune: `RuneState.time_ms` (animation clock) +
  `transition_ms` (hover/focus reached through the transition spec).
- TUI: `TuiState.time_ms`; opacity applied as colour scaling toward
  the terminal background (quantisation named in losses).
- motion/react: static initial/animate/transition objects emit a
  canonical enter spec + `--tw-enter-*` vars + rest style; dynamic
  values, spring physics (approximated as spring cubic-bezier, named),
  gestures/layout/exit-on-unmount stay named `wf2/motion-animation`
  losses with exact reasons.
- Frame-stepping proof (proof crate run): skeleton pulse opacity at
  t=1000ms = 0.5 exactly, motion losses []; Button hover background
  interpolated at 60ms of its 120ms transition; TUI losses 15 -> 14
  (transition-duration no longer dropped). TUI test asserts skeleton
  colour 38 -> 19 at pulse mid-cycle.
- Whole-tree emission census (3,238 components): 2,848 transition
  declarations + 41 animation longhands + 215 typed animations emitted
  as specs; 3 transition vars unresolved (named at surface);
  `wf2/motion-animation` losses 155 (dynamic/spring/gesture/exit).
  Before: 950 transition extra declarations dropped by name on both
  surfaces, skeleton pulse not applied anywhere.

## Pixel proof: same screen, same size, measured
Round 3 said no browser exists in the VM. It does:
chrome-headless-shell in the Playwright cache.
`react-pixel.mjs` bundles the real PanelLoading (DockFlow esbuild +
React, i18n defaultValue stub), compiles DockFlow's real `index.css`
with its tailwindcss v4 postcss plugin (read-only), screenshots
800x500, 14px root, dark, slow state forced via virtual time,
animations paused at t=0: `react-panel-loading.png` +
`react-geometry.json` (element boxes + computed styles).
`pixel-diff.mjs` compares against the Rune PNG (1600x1000 downscaled
to 800x500), writes `pixel-diff-panel-loading.png` (amplified).

Measured vs the existing Rune PNG (variant-apply round, Cancel forced
hover+focus; React shot is rest state — state mismatch named):
**95.50% pixels exact, 97.65% within 8/255 per channel, mean abs
error 1.413.** Diff localises to: skeleton corner radius, text glyph
rasterisation (different font engine), Button hover background +
width. Identical-to-React is still NOT claimed.

Geometry diff (React computed vs converted tree) found and fixed a
real defect class: DockFlow's @theme type scale and radius scale
override Tailwind defaults, but conversion used Tailwind defaults —
text-sm 12.25px vs React 13px, rounded-md 5.25 vs 6.75, button
text-xs 10.5 vs 12. `themeClass` now resolves text-xs..4xl and
rounded-sm..2xl through theme vars first. Regenerated tree matches
React geometry: skeleton radius 6.75, stage font 13px/line-height
18.2 (React box 18.1875), button font 12px, radius 8.75, height
24.5, skeleton 196x28 at 14,14. Remaining geometry delta: skeleton-2
height (flex remainder; React 341.125 vs Rune layout 342.5 in the
older tree JSON, from the line-height defect now fixed — needs the
Rune re-snapshot below to re-measure).

## Not verified
- Rune PNG regeneration: two build attempts (900s each, reusing
  variant-proof target dir) timed out on feature-unification rebuild
  under load; rest-state + t=1000 pulse Rune snapshots not captured.
  Proof example supports them (`SLOP_REST`, `SLOP_TIME_MS`,
  `SLOP_TRANSITION_MS`) once the build lands. Pixel numbers above are
  therefore rest-React vs hover-Rune, pre-type-scale-fix.
- Motion playback beyond spec interpolation: spring physics,
  AnimatePresence exit, layout animation, gestures — named losses.
- Keyframes beyond pulse/spin/ping/bounce/enter/exit (accordion etc.)
  — named losses at surface.

---

# Real-screen proof diff — PanelLoading (2027-01-01, variant-apply track)

Variant/extra application is now canonical in `surface-node`
(`resolve.rs`): one resolver against `SurfaceEnv` (dark, viewport,
container, motion, pointer, rtl) + `NodeState` (hover/focus/active/
disabled/checked, sibling position, group/peer, ancestor data attrs).
Both surfaces render the resolved tree; dropped layers/declarations are
named losses with reasons, inactive-in-env layers are correct CSS
behaviour and not losses.

Whole-tree counts (3,238 components emitted, census of
`variants.insert`/`extra.insert` in generated Rust, classified by the
canonical resolver; `surfaces/crates/surface-node/examples/variant-census.rs`):
- Variant layers 3,264: applied 2,023, inactive in default env
  (dark, 1280px viewport, container=viewport, rest or hover/focus state)
  945, dropped by name 296. Top dropped: placeholder 43, after 20,
  [&::-webkit-scrollbar] 17, [&>span] 7, before 7 — pseudo-elements and
  descendant selectors with no node equivalent.
- Style.extra declarations 3,842: applied 2,195 (space-x/y child
  margins -> gap, sr-only clip -> hidden, margins/padding edges,
  border-radius, outline-*, scale/rotate/translate -> transform,
  custom properties consumed by var(), rendering hints), dropped by
  name 1,647, of which motion (transition-*) 950: surfaces render rest
  state, no transition/animation applied yet. Next: transform-origin
  130, filter 65, clip-path 62, grid-area 41.
- Host components: wf2/child-component-not-emitted 237 -> 90.
  Base UI menu/dialog/select/toast/popover/... primitives now emit real
  node structure (Trigger/Item/Close=Button, Popup/Positioner/Viewport/
  Backdrop=Overlay, Root/Portal/Provider=Fragment, Title/Value/Separator
  =Box, Icon/Indicator=Icon; 127 wf2/host-component-semantics losses for
  positioning/focus-trap/open-state/animation, 20 wf2/host-embed for
  monaco/xyflow/tiptap/xterm embeds).

PanelLoading TUI (`tui-panel-loading.txt`, proof crate 27 components):
skeleton blocks draw as solid background blocks, Cancel Button draws
its child text at intrinsic width (align-self flex-start now honoured
in TUI layout), focused+hovered snapshot resolves hover/focus-visible
variant layers. TUI losses 25 -> 15 (remaining: descendant svg/has-data
layers now applied or inactive, transition-duration motion, radius,
truecolor, font-size, line-height quantisation).
Rune: `to_el_with`/`losses_with` take `RuneState` (env + forced
hovered/focused key or component name); live hover background re-attached
via Rune `.hover()`. `rune-panel-loading.png` regenerated this track
(Cancel forced hover+focus: hover background and focus-visible border
visible, button at intrinsic width via align-self self_start, skeleton
blocks real, text colour inherited). Build attempt 1 timed out at 900s
(feature-unification rebuild), attempt 2 finished 13m56s exit 0.
Rune losses for this tree: 2 (--tw-ring-color unconsumed custom
property, transition-duration motion).

Defects remaining, ranked:
1. Identical-to-React still NOT proven: no same-screen React reference
   for PanelLoading exists in the corpus.
2. Motion: transition/animation declarations (950 whole-tree) and
   skeleton animate-pulse not applied on either surface.
3. Pseudo-elements (placeholder/before/after/scrollbar, ~90 layers) and
   remaining descendant selectors dropped by name.
4. Host behaviour: Base UI positioning/focus-trap/open-state (127),
   embeds (20), remaining child placeholders (90: compound/factory
   exports, cmdk/react-diff-view and other host packages).
5. Container width defaults to viewport width; per-ancestor container
   widths are not threaded through layout yet.
6. Rune transform, background-image, flex-wrap, max-height,
   percent<100 still named losses; TUI radius/shadow/opacity/font-size
   quantisation named.

---

# Real-screen proof diff — PanelLoading (2027-01-01, integration round 2)

Converted component: `packages/client/src/components/panel-loading.tsx`
(real DockFlow component, Workflow 2 Rust emission, props
stage="Converting pages 3 of 12", onCancel present, slow state forced).
Proof crate: 27 components (transitive closure), 99 losses, rem base
derived 14px. Same emitted node tree rendered three ways:
- Rune headless: `rune-panel-loading.png` is the style-fidelity round
  image, NOT regenerated in round 2: the rune_proof example build timed
  out twice at 900s under VM load average 75-82 (other tracks), reusing
  the surfaces target dir. The round-2 tree JSON/TUI below are current;
  the PNG therefore still shows placeholder children.
- ratatui: `tui-panel-loading.txt` (25 named TUI losses)
- Node tree: `panel-loading.tree.json`
React reference: `react-shell-dockflow.png` (DockFlow screenshot corpus,
`.dev/tests/visual/shell-dockflow.png`) — whole shell, NOT the same screen.
There is no corpus screenshot of PanelLoading, so identical-to-React is
NOT proven by this proof. It proves the pipeline renders a real component
on both surfaces from one tree; fidelity defects below are named.

## What matches the React component definition (round 2)
- Child components are real now, not placeholders: Skeleton renders as
  a box with background rgb(38,38,38), border-radius 5.25px, pulse
  animation carried; Button renders outline variant chrome from
  buttonVariants cva expansion (border 1px rgba(255,255,255,0.1),
  radius 8.75px, padding 1.75/8.75px, min-height 24.5px, font 10.5px
  weight 500, align-self flex-start) with text "Cancel loading".
- rem base is derived from the app (14px, appearance.fontSize default),
  not assumed 16: gap 10.5px, padding 14px, skeleton 196x28px,
  stage text 12.25px/17.5px, colour rgb(161,161,161) inherited.
- Column layout, height 100%, overflow hidden, aria role/label kept.

## Defects (not identical), ranked
1. TUI snapshot: skeleton blocks are invisible in text form (background
   only, no glyphs) and the Button renders as an empty bordered box —
   "Cancel loading" text is in the tree but not drawn by surface-tui.
   25 named TUI losses (was 4 when children were placeholders).
2. Host components: 237 wf2/child-component-not-emitted whole-tree
   (round 1: 2,000) still render as placeholders where used.
3. Style values: wf2/style-value 1,116 whole-tree (round-2 count;
   unresolved component-local vars, container-query units, min()
   mixed lengths) — declarations dropped by name.
4. Style.extra: ~3,054 untyped declarations carried verbatim, not
   applied by either surface (transition-*, clip, --translate-x, ...).
5. Variant layers: 2,118 Style.variants layers emitted; surfaces apply
   hover background (Rune) / focus reversal (TUI) and name-drop the
   rest (dark:, breakpoints, aria-*, data-*, [&_svg] descendant rules
   on the Button above).
6. Dynamic className remainder: convert/dynamic-class 1,003 +
   wf2/dynamic-class 1,639 whole-tree; cva/cn expansion resolves
   same-module cva definitions and cn/clsx composition, forwarded
   className props and cross-module cva remain named losses.
7. Slow-loading message + Cancel handler dispatch not exercised in
   snapshot (handler exists in tree).

---

# Real-screen proof diff — PanelLoading (2027-01-01, style-fidelity update)

Converted component: `packages/client/src/components/panel-loading.tsx`
(real DockFlow component, Workflow 2 Rust emission, props
stage="Converting pages 3 of 12", onCancel present).
Same emitted node tree rendered three ways:
- Rune headless: `rune-panel-loading.png` is the style-fidelity round
  image, NOT regenerated in round 2: the rune_proof example build timed
  out twice at 900s under VM load average 75-82 (other tracks), reusing
  the surfaces target dir. The round-2 tree JSON/TUI below are current;
  the PNG therefore still shows placeholder children.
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

## Round 3: same-screen React reference (2027-01-01, integration round 3)

`react-reference.mjs` bundles the REAL DockFlow PanelLoading +
ErrorDetails with DockFlow's own esbuild + react 19 (read-only),
react-i18next stubbed to defaultValue semantics (the same fallback the
converted proof uses), `renderToString`, element tree in
`react-reference.json`. No browser exists in the VM: this is
element-tree evidence, NOT a screenshot. Identical layout/colours are
still NOT proven; that needs a browser-vs-Rune pixel diff.

PanelLoading, same props (stage "Converting pages 3 of 12", onCancel):
- React tree: div > [skeleton div, skeleton div, p stage, button
  "Cancel loading"] (4 children). Converted tree
  (`panel-loading.tree.json`): col > [skeleton, skeleton, p stage,
  p slow-message, button "Cancel loading"] (5 children). The extra
  slow-message p is a STATE difference, not a structure defect: the
  proof harness forces the slow state (10s effect timer) so Cancel
  renders; React initial render has slow=false. With slow forced in
  both, child sequence, tags and texts match exactly.
- Root: React classes box-border flex h-full min-h-0 flex-col gap-3
  overflow-hidden p-4; converted style display:flex,
  flex_direction:column, gap 10.5 (=gap-3 at 14px rem), padding 14
  (=p-4), height 100%, min_height 0, overflow hidden. box-border has
  no converted field (Rune is border-box by default; named in
  STYLE-MAPPING).
- Skeletons: React animate-pulse rounded-md bg-muted h-8 w-56
  max-w-full / min-h-24 min-w-0 flex-1; converted width 196
  (=w-56 at 14px), height 28 (=h-8), max_width 100%, min_height 84
  (=min-h-24), flex_grow 1, background rgb(38,38,38) (bg-muted
  resolved), border_radius 5.25, animation pulse carried as data,
  not applied on surfaces (motion loss, ranked above).
- Stage p: text-sm text-muted-foreground -> font_size 12.25,
  line_height 17.5, color rgb(161,161,161), flex_shrink 0. Match.
- Button: React <button data-variant=outline data-size=sm> with 41
  classes; converted node kind=box with NO tag attr (defect: Button
  primitive node should carry tag=button), style carries border,
  radius, padding, min_height, font 10.5/500, variant layers for
  hover/focus-visible/aria-invalid/dark, extra transition-property.
  Text "Cancel loading" matches.

ErrorDetails, same props (title "Boom", message "something failed"):
- React: div > [details > (summary "Details", pre message),
  button "Copy report"]. Converted (`error-details.tree.json`):
  row div > [box details > (box summary "Details", box pre message),
  box button "Copy report"]. Structure, tags (details/summary/pre),
  texts match exactly; button again kind=box without tag attr.
- Styles: root mt-2 flex flex-wrap items-center gap-2 -> margin,
  display flex, flex_wrap, align_items, gap. pre: bg-muted resolved
  background, radius, padding, font-mono family, text-xs size,
  max_height, overflow, white_space pre-wrap, overflow_wrap.
  summary cursor-pointer text-xs font-medium -> cursor, font_size,
  font_weight, line_height. Match at declaration level; no pixel
  comparison exists.

Remaining fidelity defects ranked (round 3): (1) no pixel proof —
browser screenshot vs Rune PNG diff still owed; (2) Button node
missing tag=button (and presumably other Base UI primitives);
(3) motion/transition/animation not applied (950 extra declarations
whole-tree, skeleton pulse); (4) wf2/style-value 1,584 whole-tree
(component-local CSS vars); (5) dynamic-class 2,046; (6) host
components 84 placeholders + 127 host-behaviour + 20 embeds.

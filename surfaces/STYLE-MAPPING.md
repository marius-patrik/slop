# Style mapping: IR declarations -> Rune / TUI

One table, both surfaces. Anything not exact is a named loss emitted by
`surface_rune::losses()` / `surface_tui::losses()` at render time — this
table is the human-readable form of those two functions; if they disagree,
the code wins and this file is the bug.

Rune pin: anomalyco/rune `ec612a2eae9ed1c13a577b1124bf7c8a426ab6bc`
(dev HEAD re-read 2027-01-01; only `surface-rune` depends on it).

| IR declaration | Rune | TUI (ratatui) |
|---|---|---|
| row / col / flex-direction | `row()` / `col()` | flex layout, main axis horizontal/vertical |
| gap (px) | `.gap(px)` exact | cols: px/8, rows: floor(px/16) |
| padding / margin (px edges) | `.pl/.pr/.pt/.pb`, `.ml/.mr/.mt/.mb` exact | cols px/8; vertical floor(px/16) |
| width/height px | `.w(px)` / `.h(px)` exact | cols px/8, rows round(px/16) |
| width/height 100% | `.w_full()` / `.h_full()` | stretch (align default) |
| width/height % <100 | **loss** `layout/percent-size` | percent of parent, exact in cells |
| flex-grow | `.grow(f)` | share of remaining cells |
| flex-shrink > 0 | `.shrink()` | ignored; fixed sizes win, overflow clips |
| flex-wrap ≠ nowrap | **loss** `layout/flex-wrap` (mapping not verified at pin) | **loss** `layout/flex-wrap` (no flex-line wrapping yet) |
| inset + position absolute/fixed | `.absolute(left, top)` px; right/bottom-only named in losses | placed by inset cols/rows, out of flow |
| line-height / letter-spacing | `TextStyle.line_height` / `.tracking` exact | **loss** `style/line-height` quantised to rows |
| white-space nowrap/pre, text-overflow ellipsis | `.nowrap()`, `.truncate()` | no wrap + `…` truncation exact in cells |
| text-align / text-transform / decoration | align builders partial; underline via `.underline()` | Paragraph alignment, case transform, UNDERLINED modifier |
| colour/font inheritance | inherited colour/size/weight/line-height/tracking/italic to text leaves; root paints theme background | inherited colour/weight/italic; currentColor resolves against inherited |
| variants (hover/focus/dark/breakpoint/container/data-aria/…) | emitted into `Style.variants`; hover background applied, rest **loss** `style/variant` | emitted; hover **loss**, focus reversed, rest **loss** `style/variant` |
| untyped declarations (`Style.extra`) | carried verbatim, **loss** `style/extra` per declaration | carried verbatim, **loss** `style/extra` per declaration |
| justify-content center/end/between | `.justify_center/_end/_between` | run shifted; between = gap distribution not wired |
| align-items center/end | `.align(Align::Center/End)` | cross-axis offset |
| align-items stretch (default) | Rune default | cross-axis fill |
| background / color (sRGB) | `.fill()` / `.color()` via `Color::srgba_u8` (linear conversion inside Rune) | truecolor `Rgb`; **loss** `style/truecolor` (terminal may downgrade to ANSI-256/16) |
| border-width + border-color | `.border(w, c)`; paints inside box (border-box) | 1-cell border if width > 0 |
| border-radius | `.radius(px)` exact | **loss** `style/border-radius`, square corners |
| font-size + font-weight | `TextStyle::new(size, weight)` | **loss** `style/font-size`; weight ≥600 → bold |
| hover variant background | `.hover(c)` | **loss** `style/hover-variant` (focus only; focused = reversed) |
| focus variant | not wired | focused node reversed + bold border |
| dark / breakpoint variants | not wired (runtime resolves theme before tree) | not wired (same) |
| shadow | first layer parsed to `.shadow(offset, blur, colour)`; unparseable **loss** `style/shadow` | **loss** `style/shadow` |
| opacity < 1 / visibility hidden | `.opacity(o)` / `.opacity(0)` | **loss** `style/opacity`; hidden not rendered |
| overflow auto/scroll | `.scroll(ScrollSpec)` | clips; no scroll state yet |
| position absolute / z-index | `.absolute(x, y)` from inset; z-index not wired | inset placement out of flow; z-order = paint order |
| cursor | not wired | n/a |
| motion / transitions | not wired (Rune springs exist) | **loss** by construction: instant |

## Node kinds

| Kind | Rune | TUI |
|---|---|---|
| text | `text().font().color().wrap()` | wrapped paragraph |
| button | labelled `el`, focusable, `on_press` → dispatch | text, focusable, Enter/Space/click → dispatch |
| input | **loss** `control/input`: labelled box (Rune `text_input` wiring pending) | value/placeholder, typing → Change dispatch |
| toggle | role switch + checked, press → dispatch | `[x]`/`[ ]`, press → dispatch |
| select / slider | **loss** `control`: labelled box | `value v` / `[###---]`, focusable |
| icon | **loss** `icon`: name placeholder (lucide mapping pending) | `<name>` |
| image | **loss** `image`: alt placeholder | **loss** `image`: alt placeholder |
| embed (monaco/tiptap/xterm/dockview/three/xyflow) | **loss** `embed`: named placeholder, host/webview surface not wired | **loss** `embed`: named placeholder |
| grid | **loss** `layout/grid`: flex col (Rune css-grid pending) | **loss** `layout/grid`: nested flex splits |
| overlay | **loss** `layout/overlay`: in flow (Rune popup layer pending) | **loss** `layout/overlay`: in flow |
| list / table | flex col/row of children | flex col/row of children |
| custom | name placeholder | name placeholder |

## Events

Both surfaces emit the same `surface_node::DispatchEvent`
(Press / Change / Submit / Key) with node key + handler name; the runtime
owns dispatch. Rune: `.on_press` closure captures key+handler and calls
`Dispatch::dispatch` on the app state. TUI: Tab/BackTab move focus in
document order, Enter/Space press, printable chars edit a focused input,
left click focuses + presses the topmost focusable under the cursor.

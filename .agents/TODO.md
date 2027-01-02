# TODO — slop

> **Head — what this file is.** TODO.md is the open work list. Owner:
> the agents. Edit rules: owned entirely by the agents, freely
> rewritten in any way at any point. Add items freely; delete items
> when done (git history remembers); keep evidence with the item or
> in PRD.md status. Roadmap order is in PLAN.md.

## Now

- [x] One IR: merged 2027-01-02 (`slop.ir/1`, PRD §4).
- [x] LSP bootstrap default path (PLAN 2, 2027-01-02):
      add-language live harvest -> draft definition; Rust 29 /
      Blood 7 / TS 24 proposals, oracle clean+broken; preset
      tables derive from definitions byte-identical; generated
      IR LSP server live-harvested (12 proposals). Remaining:
      Blood signature parsing, definition->executable bridge.
- [ ] Blood whole-app gate (PRD §15). Done 2027-01-02: macro
      expansion/classification (corpus macros 83,295 -> 0 unexpanded),
      Value/rt prelude slice (converted backoff module blood
      check+test green, zero losses), effects derivation
      (Result->fails, host->needs), use-path qualification; corpus
      99.98% zero T2 (15,513/15,516, deterministic rerun).
      Remaining: prelude remainder (Func/Promise variants, shared
      mutation aliasing, host dispatch beyond Math/Number, JSON),
      per-module blood check over the corpus as oracle, 3
      parse-error files, async fn form.
- [ ] Full app shell converted, Rune + TUI screenshots, pixel diff vs
      React same state. Iteration 4 (2027-01-02): same-state React
      reference captured (real App, headless Chrome, 800x500@2x,
      signed-out/no-workspace/defaults; react-pixel.mjs shell mode).
      Fixed: wrapping-text height (unitless line-height was 1.4px),
      skip link hidden at rest (app CSS scan, sr-only/transform),
      welcome placement (heading y 258 -> 52 logical), sidebar row
      28px, embed badge clipped in box, Dockflow version real.
      Pixel diff vs same-state reference: exact 20.84%, near<=8
      81.99%, MAE 17.263 — not identical. Ranked remaining: dynamic
      Renderer/icon component resolution (menubar/omnibar/sidebar
      icons empty, profile-picker grid empty), SidebarMenuButton
      cva style path (labels clipped), responsive shedding at
      800px (React sheds sidebar/footer, converted does not),
      empty GlobalToolbar bar, titlebar version clipped,
      statusbar stray text, embed badge overlaps heading edge.
      Rune losses 110, TUI 289. Snapshots from desktop DockFlow
      checkout (newer CSS than VM reference checkout).
      Iteration 5 approach (Patrik 2027-01-02): stop screenshot
      defect-chasing, geometry-driven convergence. React reference
      element geometry+computed styles (react-pixel.mjs probe:
      identity path, box, display/flex/grid/overflow/line-height)
      vs converted Rune boxes (snap JSON beside rune-shell.png),
      matched by tree identity, deltas clustered by cause
      (flex/grid/var/responsive/icon/cva), fix mechanism once per
      cluster, re-measure numerically each iteration:
      `node .dev/snapshots/pixel-diff.mjs geometry`.
      Baseline (iter4 tree): reactBoxes 57, runeBoxes 0 (snap JSON
      not yet captured), tree 498 nodes / 5 icons / 53 texts,
      missingTexts 27 (menubar File/Edit/View/Window/Help,
      omnibar, profile-picker cards). Pixel exact 20.84% is a
      summary only; delta table is the work list.
      Iter5 measured (2027-01-02, VM build jobs=1, desktop/Mac
      SSH down, same VM DockFlow checkout both sides): before
      pixel exact 21.69% near 82.10% MAE 16.91, matched boxes
      29/57, dx mean/max 114.3/225.3, dy 156.9/317.2, dw
      12.9/42.7, dh 7.9/96.5, missingTexts 27, tree 379
      nodes/12 icons/36 texts. Top cluster: profile cards
      "[object Object]" x6 — root cause text data imports
      (.yaml profile manifests) stubbed; fixed once in
      frontend lower (yaml/toml/md/txt raw-string modules,
      EMIT_EXTS, shell inScope). After: exact 23.11% near
      81.51% MAE 17.42 (content present, misplaced), matched
      44/57, dx 113.2/228.7, dy 63.6/317.2, dw 13.5/65.5,
      dh 9.8/96.5, missingTexts 12, tree 435/12/52.
      Clusters ranked: responsive/position 36 (dx ~-122
      column offset + dy scroll-height), height 7, missing
      menubar/omnibar texts (File/Edit/View/Window/Help,
      search, ctrl+k), titlebar version, zed description.
      Iter5 mechanism fixes landed: dynamic component values
      materialize (registry Renderer/icon-map/render-prop; wf1 JSX
      emitted tag name as string), viewport env
      (innerWidth/matchMedia at 800x500), app-CSS selector rules,
      custom breakpoints, promise child renders nothing,
      surface-rune row derivation. After-measurement owed:
      desktop emit/build/snap same checkout for both, geometry
      delta table + pixel %.
      Iter6 measured (2027-01-02, VM jobs=1-2, desktop/Mac SSH
      down, same VM DockFlow checkout both sides): matched
      52/57, dx mean/max 35.5/240.2, dy 41.1/317.2, dw
      12.9/103.5, dh 8.7/96.5, missingTexts 4 (ctrl+k, k, zed
      description, "0 of 5 done" split), tree 456 nodes/21
      icons/61 texts, pixel exact 25.05% near 79.79% MAE
      18.97. Clusters: small 22, flow/order 13,
      responsive/position 9, height 7, flex/width 1.
      Mechanism fixes: spread-carried children survive
      self-closing forwards (menubar/omnibar texts back),
      closed compound Root gates Portal/Popup content,
      margin-inline:auto centres width-capped box, useState/
      useRef initializers evaluate lazily on first render
      (render-local captures; sidebar auto-collapse at 800px
      now fires, centre column 544 -> 800), dynamic element
      __style declarations applied instead of parked in attrs
      (menubar row). Ranked remaining: omnibar internal stack
      (workspace/search y negative), welcome column top
      offset dy ~-22, profile grid row/column placement (zed
      card), flex-wrap row (export settings), skip-link
      visible, ctrl+k kbd missing.
      Iter7/geometry3 measured (2027-01-02, VM, same checkout):
      matched 56/57, dx 16.1/170.5, dy 18.7/260, dw 8.2/123.6,
      dh 2.5/63, missingTexts 2 (zed desc quote form, "0 of 5
      done" split), tree 528 nodes/83 texts, pixel exact 25.45%
      near 81.35% MAE 17.10. Clusters: small 43, flow 6,
      responsive 4, height 2, flex/width 1. Rune losses 73
      (variant-extra 1576 -> 29: universal scrollbar/border
      decls were accounting inflation, variant-prefixed extra
      now evaluates, deduped by declaration), TUI losses 382.
      Fixes: const cn() class bindings inline (omnibar bar flex),
      child effects run (ctrl+k back), grid native tracks +
      line-clamp (profile cards), flex-wrap, button label boxes,
      absolute pin/max-height/shrink (welcome dy -22 -> -1.5),
      skip-link percent-translate pin offset (y -63 vs React
      -66), React.lazy awaits factory, dynamic-import lazy-UI
      follow, shell wf1 split bins (single crate OOM).
      Remaining ranked: omnibar internal stack (workspace/search
      still column-stacked inside bar, search text w0), titlebar
      "Dockflow" RepoSelector label still absent (dockflow#0
      occurrence is the profile card), 0-of-5 vertical stack,
      get-set-up rows dy +43, statusbar sr-only/icon boxes.
      Iter8/geometry4 measured (2027-01-02, VM jobs=1, same
      DockFlow checkout a67d168d8 both sides): matched 56/57,
      dx 8.9/140.7, dy 13.15/260, dw 5.4/52.1, dh 0.38/7.2,
      pixel exact 27.11% near 81.01% MAE 16.80 (baseline
      56/57, dx 16.1, dy 18.7, dw 8.2, dh 2.5, 25.45%).
      Clusters: small 54, responsive/position 1, flex/width
      1 (was small 43, flow 6, responsive 4, height 2,
      flex 1). Tree 620 nodes/25 icons/90 texts,
      missingTexts 2 (zed desc quote form, "0 of 5 done"
      split). Rune losses 81 (variant-extra 51, shadow 20,
      background-image 6, control/input 2, embed 1,
      overlay 1). Fixes: render-prop materialization
      (spread-carried, dynamic element, recursion strip,
      icon lookup registry), caller className decls over
      component root, selector :is/:where + attribute
      operators, inline text fragments as one run,
      conditional decls in jsx emission. Remaining ranked:
      dockflow#0 identity (titlebar RepoSelector label
      absent, matched profile card dy 260 — the one
      responsive cluster), omnibar search dx -54.8/dw
      +52.1 + workspace dx -39.8, get-set-up column dy
      -19..-23, menubar Help dx +22.1. Not identical.
- [ ] Performance vs original: whole-app table in PLAN.md
      (2027-01-02: conversion 511.9 s, debug binary 400 MB after
      MCP interning, serve RSS 287 MB, /rpc/health p95 2.07 ms).
      Remaining: release-profile build/size/startup on desktop
      (VM 1.5-CPU quota too slow, bins >10 min each) and
      original-side runtime same-host (VM DockFlow node_modules
      incomplete).
- [ ] Self-hosting: measured 472 losses / 3,134 functions, proof slice
      green (PRD §16). Next: regex (123) + unresolved-name (96);
      Bun.spawn/Bun.serve bindings; oxc as crate; stage-1 CLI parity;
      stage-2 fixpoint byte-diff.

## Next

- [x] Host bindings as preset data (2027-01-02: 160 rows -> 223 pkgs,
      identity-proven). Remaining: TS/TSX + Rust deep frontends
      behind preset interface.
- [x] Stitching runner (2027-01-02): live TS<->Python sidecar/HTTP,
      run/deploy CLI, 45 tests. Limits PRD §12.
- [x] SDK declare-once Counter (2027-01-02): GUI/CLI/API/MCP/TUI
      trails [1,2,7,6], dead-param failure every surface, 178 tests.
- [x] Non-existing language Quire (2027-01-02): pure definition,
      IR both directions, generated LSP harvested live, P0 lexical.
- [ ] Identical-to-React fidelity: remaining style/host/motion losses
      ranked by screen impact.
- [ ] Losses remaining 242 total (2027-01-02 iter7, two VM recounts
      byte-identical bundle 53615e2f, functions + whole components
      workspace cargo check clean): host-import 118 (sharp 61, pg 17,
      embedded-postgres 6, named DB/network/browser/native),
      dynamic-import 52 (19 non-literal + 33 partial host
      namespaces), wf2/host-binding 23 (vgpu 16, trpc/ai/shaka/
      jassub/pdfjs partials), wf2/host-embed 15 (monaco 11, xyflow
      3, tiptap 1 interaction chrome), host-component-semantics 5
      (dnd-kit sensors/collision 4, cmdk root 1), rest <=2 each.
      Next implementable: dnd pointer sensors/collision, cmdk root,
      seti-icons data, mermaid/clipper2/harfbuzz partials, generator
      2, hook-host 2, class member decorators 2, zod transform/
      cycle/lazy/regex, procedure/raw 2. Rune keydown routing
      surface obligation (TUI done).

## Housekeeping

- [ ] Keep PRD.md exactly matching repo contents on every change.
- [ ] Skills in `.agents/skills/`: add playbooks for repeated work.
- [ ] No-new-files audit (2027-01-01): recently added code files not
      yet named in PRD layout — `packages/kernel/src/convert/preset/{preset,engine,
      index}.ts`, `packages/kernel/src/convert/preset/presets/{rust,blood}.ts`,
      `packages/kernel/src/convert/rust-frontend.ts`, `packages/rust-frontend/`,
      `.dev/scripts/corpus-rust.ts`, `.dev/tests/convert-rust-blood.test.ts`,
      `.dev/tests/fixtures/rust-blood/shapes.rs`,
      `.dev/tests/convert-selfhost.test.ts`. Justify each in PRD layout or
      fold into existing modules. Skills files are exempt (agents free
      to make skills).

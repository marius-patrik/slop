# TODO — slop

> **Head — what this file is.** TODO.md is the open work list. Owner:
> the agents. Edit rules: owned entirely by the agents, freely
> rewritten in any way at any point. Add items freely; delete items
> when done (git history remembers); keep evidence with the item or
> in PRD.md status. Roadmap order is in PLAN.md.

## Now

- [ ] One IR: merge translator + convert IRs (PLAN 1).
- [ ] LSP bootstrap default path; prove on Blood + Rust, measure
      handwork replaced (PLAN 2).
- [ ] Blood whole-app gate: macro expansion, Value/rt port or typed
      emission, effects derivation (PRD §15). Fixture proof green.
- [ ] Full app shell converted, Rune + TUI screenshots, pixel diff vs
      React same state. Iteration 2 (2027-01-02): 501 nodes, 0 Custom
      placeholders (dynamic component values materialize: Renderer x18,
      ShellBar x3, SortableContext x4, Dockview embed + onReady,
      providers), 54 text nodes with real i18n (entry i18nReady
      awaited, dynamic import() resolves namespace), root 800x500
      theme bg #010101, snapshots in .dev/snapshots/ (shell.tree.json,
      tui-shell.txt, rune-shell.png). Pixel diff vs React shell:
      exact 19.86% (was 40.55% on mostly-black frame), near<=8
      91.83% (was 89.09%), MAE 7.21 (was 11.88). Remaining ranked:
      Rune/TUI layout fidelity (grid-as-col, flex grow/basis heights
      overflow, extra-style var() heights unresolved, absolute inset
      calc), Dockview panel materialization, host register* stubs,
      variant-extra losses 186.
- [ ] Performance vs original: build time, compiled size, RAM,
      execution speed, latency — measured table in PRD status.
- [ ] Self-hosting: measured 472 losses / 3,134 functions, proof slice
      green (PRD §16). Next: regex (123) + unresolved-name (96);
      Bun.spawn/Bun.serve bindings; oxc as crate; stage-1 CLI parity;
      stage-2 fixpoint byte-diff.

## Next

- [ ] Preset-ify TS/TSX + Rust deep frontends; host bindings as data.
- [ ] Stitching runner: two-language app deployed end to end.
- [ ] SDK declare-once beyond Counter spike; dead-parameter failure.
- [ ] Non-existing language example, both directions.
- [ ] Identical-to-React fidelity: remaining style/host/motion losses
      ranked by screen impact.
- [ ] Whole components crate compile without OOM (bin partitioning);
      single 212 MB crate check on desktop exceeded 25 min.
- [ ] Losses remaining 2,513 total (2027-01-02): icon-paths 555,
      custom-hook-host 226, host-import 195, dynamic-import 147x2
      stages, host-component-semantics 141, top-level-destructure
      132, tagged-template 129, regex 107.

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

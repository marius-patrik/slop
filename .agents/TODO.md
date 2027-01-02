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
      React same state. Iteration 3 (2027-01-02): generic layout
      mechanisms landed — fragment/display:contents splice,
      display:none, multi-track + single-cell grid, flex-basis on
      parent axis + precedence over main size, shrink floors
      (min-content; Rune shrink only with explicit min-0), theme
      custom properties seeding var() resolution, absolute inset-pair
      stretch, max-height:100% scroll cap, buffer clipping,
      intrinsic memoisation, shallow node copies, and a root fix:
      colour functions (color-mix) in length slots recursed forever
      in eval_css_length once theme vars resolved. Rune PNG now
      shows sidebar (right, 256px) + welcome recognisably; TUI full
      (welcome, actions, cards, sidebar). Losses: Rune 205 -> 119,
      variant-extra 186 -> 99, TUI 293. Pixel diff vs React shell
      reference (different state/version: profile cards + menu bar
      there, sample-workspace cards here): exact 21.78% (was
      19.86%), near<=8 87.64% (was 91.83%), MAE 12.71 (was 7.21) —
      near/MAE regressed because content is now present but
      misplaced vs a mostly-black frame matching by absence.
      Remaining ranked: wrapping-text height/shrink in Rune,
      welcome vertical placement (justify-center + scroll cap),
      skip-link visible, titlebar alignment, embed placeholder
      overlay, sidebar row height/icons, same-state React reference,
      Dockview panel materialization, host register* stubs.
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
- [ ] Whole components workspace cargo check clean on desktop
      (55 bins now; final run zero errors before desktop SSH dropped
      mid-check 2027-01-02 — rerun to completion).
- [ ] Losses remaining 1,050 total (2027-01-02 iter3): host-import
      142, host-component-semantics 127, convert/class 80,
      aot/unresolved-name 66, tailwind-unknown 63, dynamic-import
      91 across stages, aot/host-binding 58, unknown-classes 40.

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

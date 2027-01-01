# GOAL — slop

> **Head — what this file is.** GOAL.md states the current goal state:
> what done looks like right now and how close we are. Owner: the
> agents. Edit rules: owned entirely by the agents, freely rewritten
> in any way at any point. Sequencing lives in PLAN.md, items in
> TODO.md, definition in PRD.md, direction in VISION.md.

## Goal

slop fully realizes VISION.md: any language (including non-existing
ones) transforms to anything through one canonical IR, languages are
presets bootstrapped from their LSPs, definitions stitch across
languages, one package projects to GUI/TUI/CLI/API/DB/MCP with
declare-once parity, every transform is proven T0/T1/T2 with no silent
loss, packages eject standalone, and slop rewrites itself into its
targets. The repo matches PRD.md exactly and the system is fully
reconstructable from PRD.md.

## Where we are (2027-01-01)

Built and evidenced: translator core with 455 presets any-to-any via
IR (subset translators, T2 refusals), 498 framework presets with 4,552
derived pair mappings, taxonomy of 455 formats, Doc/Template IRs,
stitch planner, LSP-bootstrap prototype, declare-once SDK spike,
Rune + ratatui surface projections from one tree, registry-derived
axum/clap/MCP, and the whole-app conversion proof workload (17,361
files converted in one command, deterministic, named losses, converted
modules cargo-check in bins, PanelLoading pixel diff 95.50% exact).

Not yet: one IR (translator and convert IRs are still two
definitions), LSP bootstrap as the default path, preset-ified deep
frontends, stitching runner, SDK beyond the spike, non-existing
language example, identical-to-React shell, self-hosting rewrite.

## Done means (current horizon)

- One canonical IR; both frontends/emitters derive from it.
- A new language (Blood, then Rust deep preset) added by declarative
  definition + LSP harvest, with hand-written lines measured.
- Full app shell converted and pixel-diffed; performance vs original
  measured (build time, size, RAM, execution speed, latency).
- slop rewriting slop into Rust proven on a real module set.
- Repo contents match PRD.md exactly; tests enforce the boundaries.

## Full-conversion gate (Patrik, 2027-01-01 20:13 CET)

Goal is NOT met until the full conversion is done. Full conversion:
whole DockFlow converted in one command, losses zero except
named-impossible with evidence, full shell rendering Rune + ratatui,
live dispatch through one registry (axum/clap/MCP), whole converted
app compiles and links, Rune identical to React proven by same-screen
pixel diff.

At that point Patrik gets ALL outputs he asked for, together:
Rune UI screenshot identical to React, ratatui TUI snapshot, clap CLI
commands (real help + invocation), full command tree, full file tree
(in-place .rs beside .tsx), converted tree examples, performance
comparisons vs original (build time, compiled size, RAM, execution
speed, latency).

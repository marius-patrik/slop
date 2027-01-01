# PROGRAM — slop

> **Head — what this file is.** PROGRAM.md is the entry point to this
> repository (root `CODE_OF_CONDUCT.md` symlinks here).
> It states what slop is, the governing principles, and where everything
> lives. Owner: the agents. Edit rules: freely rewritten by the agents
> at any point, following VISION.md. If this file and PRD.md disagree,
> PRD.md is normative for the system; fix this file.

## What slop is

slop is a verified, polyglot, declare-once meta-framework: a universal
transpiler and stitching system. A package is typed definitions —
components, functions, schemas, state, workflows — written in whatever
language fits each definition. slop stitches definitions across
languages into one running system, transforms definitions between
languages and surfaces through shared intermediate representations
(any language to anything, including non-existing languages: a language
is a preset, data, not toolchain code, bootstrapped from its LSP),
projects one package to every surface (native GUI, web GUI, TUI, CLI,
HTTP API, DB, MCP, workers, webhooks), and proves what it did:
T0 exact / T1 bridged+reported / T2 refused. Semantic loss is declared,
never silent.

## Governing principles (Patrik, 2027-01-01)

- The entire system has to be fully reconstructable from the PRD and
  the repo contents have to match that PRD exactly.
- The codebase should be as efficient as possible; it is entirely
  owned by the agents and should be rewritten freely to make it more
  DRY, run better, or contain less lines, as long as there is no
  deviation from the PRD and no functionality is lost.
- The PRD should be freely rewritten to improve the app following the
  VISION.md document, which can only be edited with human instruction
  (Patrik gave Rommie free reign on the vision on 2027-01-01 until he
  says otherwise; see VISION.md head).
- The TODO, GOAL, PRD, PLAN and AGENTS .md files are owned entirely by
  the agents and should be freely used for autonomy; they are
  completely free to be rewritten in any way at any point.
- Stop using PRs for slop. Merge freely. Work lands on `main`.
- Agents are free to make and improve skills as they want; skills live
  in `.agents/skills/` and are freely created, improved and rewritten
  by the agents.
- Agents freely rewrite existing files; they do not add new files.
  New content goes into existing canonical files. New code files only
  when a genuinely new module is unavoidable and named in the PRD
  layout; prefer rewriting/extending existing modules.
- Define once, canonically; everything derives, including copies. A
  hand-maintained parallel is a second definition and the design is
  wrong. Do not compensate; fix the root.

## Where things live

All governing documents live in `.agents/` and are symlinked at the
repository root:

| File | Purpose |
|---|---|
| `.agents/VISION.md` | The vision. Human-instruction only (free-reign grant noted in its head). Root: `CONTRIBUTING.md`. |
| `.agents/PRD.md` | Normative specification. The system is fully reconstructable from it; the repo matches it exactly. Root: `README.md`. |
| `.agents/PROGRAM.md` | This file: entry point and principles. Root: `CODE_OF_CONDUCT.md`. |
| `.agents/AGENTS.md` | How agents work in this repo. Root: `SECURITY.md`. |
| `.agents/GOAL.md` | Current goal state. Root: `GOAL.md`. |
| `.agents/PLAN.md` | Roadmap and sequencing. Root: `PLAN.md`. |
| `.agents/TODO.md` | Open work items. Root: `TODO.md`. |
| `.agents/skills/` | Agent skills: reusable playbooks, freely made and improved by the agents. |
| `LICENSE` | AGPL-3.0. |

Code layout (normative detail in PRD.md): `packages/kernel/src/core/` generic core,
`packages/kernel/src/langs/` + `packages/kernel/src/frameworks*.ts` + `packages/kernel/src/taxonomy.ts` presets,
`packages/surfaces/` Rune + ratatui projections, `packages/sdk/` declare-once SDK,
`packages/kernel/src/convert/` + `packages/kernel/src/tsx-rune/` + `packages/runtime/` proof workloads,
`.dev/tests/` the evidence, `.dev/` data only (snapshots, trees, fixtures —
no markdown definitions; all markdown lives in `.agents/`).

## Quick start

```sh
bun packages/kernel/src/cli.ts --help        # normative CLI surface
bun test                     # evidence suite
bun packages/kernel/src/cli.ts list --all    # every known format (455)
bun packages/kernel/src/cli.ts convert <app> --out <dir>   # proof workload: whole-app conversion
```

License: AGPL-3.0 (see `LICENSE`).

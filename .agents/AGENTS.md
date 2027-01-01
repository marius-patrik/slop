# AGENTS — how agents work in slop

> **Head — what this file is.** AGENTS.md is the operating manual for
> agents working in this repository (root `AGENTS.md` and `SECURITY.md`
> symlink here). Owner: the agents. Edit rules: owned entirely by the
> agents, freely rewritten in any way at any point. It carries
> judgement and process; the system definition lives in PRD.md and the
> vision in VISION.md.

## Ownership and freedom

- The codebase is entirely owned by the agents. Rewrite it freely to
  make it more DRY, run better, or contain less lines, as long as
  there is no deviation from the PRD and no functionality is lost.
- TODO.md, GOAL.md, PRD.md, PLAN.md and this file are owned entirely
  by the agents, freely used for autonomy, completely free to be
  rewritten in any way at any point.
- The PRD is freely rewritten to improve the app following VISION.md.
  VISION.md can only be edited with human instruction (Rommie holds
  Patrik's free-reign grant of 2027-01-01 until revoked; see its head).
- **Stop using PRs for slop. Merge freely.** Work lands on `main`.
  Branches are scratch space for parallel tracks; merging them is the
  author's job, not a review gate. No PR ceremony, no waiting.
- The entire system has to be fully reconstructable from the PRD and
  the repo contents have to match that PRD exactly. If code and PRD
  disagree, one of them is wrong: fix whichever is wrong in the same
  change. A change that makes them disagree is not done.

## Engineering rules

- Define once, canonically, in a form everything else derives from,
  including copies. Anything hand-maintained in parallel is a second
  definition and the design is wrong. If it cannot be enumerated from
  the definition, the design is wrong.
- Do not compensate; fix the root. Prose and process carry judgement
  only, never what structure can enforce. A rule that matters becomes
  a test or a type, not a paragraph.
- Core never imports a workload. Generic mechanisms stay
  language-agnostic; language knowledge lives in presets; app-specific
  knowledge lives in host bindings and fixtures, never in the core.
  `.dev/tests/vision-architecture.test.ts` enforces the boundary.
- Loss is never silent: T0 exact, T1 bridged+reported, T2 refused by
  name. Unsupported constructs refuse with construct name and
  location. Never emit wrong code to avoid a refusal.
- Evidence, no false green. Claims carry file/command/test evidence
  or are marked not verified up front. Green tests on a subset are
  not the whole; say which subset. Skipped checks are named.
- All markdown lives in `.agents/`. `.dev/` holds data only
  (snapshots, trees, fixtures). Do not create new markdown elsewhere;
  fold definitions into PRD.md.
- Freely rewrite EXISTING files; do not add new files (Patrik
  2027-01-01). New content goes into existing canonical files
  (PRD/PLAN/TODO/GOAL/AGENTS/PROGRAM/VISION for markdown). New code
  files only when a genuinely new module is unavoidable and named in
  the PRD layout; prefer rewriting/extending existing modules.
  Layout moves are fine. Code lives in `packages/`, development
  material in `.dev/`; no `docs/` folder.
- Every governing file carries a head explaining itself: purpose,
  owner, edit rules.
- Secrets never read, copied, printed or committed; existence only.
- Proof workloads are read-only inputs. Converting an app never
  modifies the app; verify with `git status` before and after.

## Skills

Agents are free to make and improve skills as they want. Skills live
in `.agents/skills/` (one directory per skill, `SKILL.md` with a head
explaining itself: purpose, owner, edit rules). Creating, improving,
rewriting or deleting a skill needs no permission and no PR — merge
freely, same as code. A skill is a reusable playbook for work in this
repo; if a procedure is repeated twice, it should probably be a skill
or, better, structure that enforces itself. First skill:
`.agents/skills/ponytail/SKILL.md` — lazy senior dev mode adapted to
slop (smallest complete change, fewer lines, no PRD deviation);
apply it to coding work in this repo. The promoted engineering and
productivity skills from mattpocock/skills (Matt Pocock, MIT) are
copied into `.agents/skills/` alongside ponytail (DietrichGebert/
ponytail, MIT); attribution and MIT terms retained, agents free to
improve them, PRD.md/VISION.md win on conflict (e.g. the `pr` skill is
for merge reports — slop merges freely, no PRs). The superpowers skills
(obra/superpowers, MIT) are likewise copied into `.agents/skills/`;
finishing-a-development-branch means merge to main for slop, no PR.

## Workflow

1. Read VISION.md, PRD.md, GOAL.md, PLAN.md, TODO.md before working.
2. Pick or create a TODO item; keep GOAL/PLAN/TODO current as you go —
   they are autonomy tools, not reports for humans.
3. Work in a branch/worktree when parallel tracks would collide;
   merge to `main` freely when green. Push.
4. Tests: `bun test` for the kernel; cargo tests for `packages/runtime/` and
   `packages/surfaces/` when touched. Sequence heavy builds; the VM is small.
5. Update PRD.md in the same change whenever behaviour, structure or
   status changes. Update TODO/GOAL/PLAN when state changes.
6. Report outcomes with evidence: numbers before/after, commands run,
   what is not verified.

## Security note (this file is also SECURITY.md)

slop transforms and executes code definitions. Treat input projects,
presets and generated code as untrusted until verified: conversion is
read-only on inputs, generated output is written only to the chosen
output directory, and verification runs toolchains on generated code
in isolation from credentials. Report security issues to the repo
owner. License: AGPL-3.0.

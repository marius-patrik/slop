# VISION — slop

> **Head — what this file is.** VISION.md is the canonical statement of
> what slop is for and what it must become. It is vision, not roadmap
> (roadmap lives in PLAN.md) and not specification (PRD.md is normative
> and is rewritten freely to improve the app *following this document*).
> Edit rules: this document can only be edited with human instruction.
> **Patrik gave Rommie free reign on the vision on 2027-01-01 until he
> says otherwise** — editable by Rommie under that grant; otherwise
> human instruction only. Root symlinks: `VISION.md`, `CONTRIBUTING.md`.

## The vision

Software is definitions. A component, a function, a schema, a workflow,
a style, a query — each is a typed definition with meaning that exists
independent of the language it happens to be written in and the surface
it happens to render on. Today's tooling traps definitions inside one
language, one framework, one runtime, and makes humans re-declare the
same thing for every surface: GUI, TUI, CLI, API, database, agent
tools. Every re-declaration drifts. Every translation between languages
is a hand-written, lossy, unverifiable rewrite.

slop removes the trap. One framework where a package is typed
definitions written in whatever language fits each definition, and the
toolchain owns everything else:

1. **Stitching.** Definitions in different languages compose into one
   running system. Every seam declares its ABI, ownership, error and
   effect contract. The planner chooses how definitions meet; glue is
   generated from the contract, never hand-maintained.

2. **Transformation.** Definitions transform between languages and
   surfaces through shared intermediate representations — never
   language-to-language spaghetti. Any language to anything, including
   non-existing languages. A language is data: a preset declaring its
   syntax, semantics and mappings, bootstrapped from its language
   server (symbols, types, signatures; diagnostics as the verification
   oracle), not hand-written frontend/emitter code in the toolchain.
   Inventing a language and translating to and from it must be the
   same operation as adding a real one.

3. **Projection.** One package projects to every surface: native GUI,
   web GUI, TUI, CLI, HTTP API, DB, MCP, workers, webhooks. Declare
   once. Every surface is a derived projection of one registry; a
   hand-maintained parallel surface list is a defect. A parameter that
   reaches no surface is an error, not dead code to discover later.

4. **Proof.** Every transform states what it did: T0 exact, T1
   bridged and reported, T2 refused by name. Semantic loss is
   declared, never silent. Verification is compile-checking and
   differential execution against the original, with missing toolchains
   named as skipped, never passed. A claim without evidence is not
   done.

5. **Eject.** No lock-in. Any package ejects to a standalone project in
   a chosen language that builds and runs without slop. The framework
   earns its place by being useful, not by being inescapable.

6. **Self-hosting.** slop rewrites itself. The kernel, written in
   whatever is fastest to build, is transformed by slop into the
   languages it targets — Rust, Blood, and beyond — and the transformed
   system must pass the same proof bar as any other workload. A
   transpiler that cannot carry itself carries nothing.

Targets are presets too: Rust and Blood (Anomaly's systems language)
are first-class emission targets alongside every other language, and
native GUI (Rune), terminal (ratatui), CLI (clap), API (axum) and MCP
are first-class surface projections. None of them is the product.

Proof workloads — converting a whole real application in one command,
pixel-diffing the converted UI against the original, measuring
performance against the original, rewriting Rust into Blood — exist to
prove the vision against reality. They are evidence, never the
roadmap. A workload proving the vision must not become the vision.

The end state: you declare what the software is, once, in the language
that fits each part — including languages that did not exist yesterday
— and slop stitches it, transforms it, projects it to every surface,
proves the result, and lets you leave whenever you want.

# SELFHOST — slop rewrites slop into Rust

> **Head — what this file is.** SELFHOST.md is the self-hosting prep:
> inventory of slop's own codebase, the measured result of running
> slop's one-conversion on slop itself, the ranked gap list, and the
> bootstrap fixpoint plan. Owner: the agents. Edit rules: owned
> entirely by the agents, freely rewritten in any way at any point.
> Roadmap position: PLAN.md item 7. Definition: PRD.md. Vision:
> VISION.md.

## Inventory (2027-01-01, main `7aa5c80`)

492 tracked files, ~300k lines total including docs/data.

| Subsystem | Files | LOC | Notes |
|---|---:|---:|---|
| `src/langs` (language presets) | 48 | 135,008 | mostly data tables |
| `src/convert` (one-conversion: frontend, aot, aot-components, driver, server) | 57 | 22,498 | the converter itself |
| `src/*.ts` core (parse, emit, verify, corpus, stitch, cli, …) | ~30 | 26,887 | translator core |
| `sdk` (src+gui+examples+tests+rust) | 111 | ~20,900 | declare-once SDK |
| `runtime` + `surfaces` (Rust) | 23 | 8,089 | already Rust |
| `tests` | ~110 | ~24,000 | bun:test |
| docs/data | ~90 | ~70,000 | not code |

By language: TypeScript 307 files / 222,073 LOC; TSX 11 / 2,477;
Rust 42 / 18,147. Only runtime dependency: `oxc-parser` (TS/TSX
parsing). Host surface used by non-test TS: `node:fs` (30 files),
`node:path` (23), `node:crypto` (6), `node:os` (5),
`node:fs/promises` (3), `node:readline`/`node:child_process` (2
each), `node:events`, `node:url`; Bun APIs: `Bun.spawn` (8),
`Bun.serve` (5), `Bun.stdin`, `Bun.file`, `Bun.which`;
`process.env/argv/stdout/exit/exitCode/stdin`. React only in
sdk/gui + examples.

Self-hosting consequence: the host-binding surface slop itself needs
is small and already mostly provided (fs/path/crypto basics in the
canonical host registry). The hard parts are `Bun.spawn`/`Bun.serve`
(child processes, HTTP server), `oxc-parser` (a Rust crate with a
JS binding — in Rust slop it becomes a direct crate dependency, not
a host binding), and the sheer size of `src/langs` data tables.

## Self-conversion measurement (2027-01-01)

`bun src/cli.ts convert <slop snapshot> --out <dir> --json`, input =
`git archive` of main `7aa5c80`, read-only. Exit 2 (converted with
named losses), 196 s conversion, output 79 MB, 406 `.rs` files.

- 315 files / 224,989 lines in; 321 modules, 3,134 functions
  registered, 18 components, 0 procedures.
- **472 losses: 467 T1, 5 T2.** Bundle sha256
  `edfbdc118c705dc751776c3f1703b321fa285fb1b41d3f64d9b571a94f435f24`.
- Cargo check of converted bins (`CARGO_BUILD_JOBS=1`, offline):
  `converted-docs`, `converted-examples`, `converted-sdk` clean;
  `converted-scripts` and the `src` part bins (which contain the
  `src/langs` data tables, 21 MB of Rust) did not finish within
  240 s/bin under parallel-track VM load — timeout, not errors
  (zero `error` lines in logs before kill). Whole converted slop
  cargo check: **not verified**.

### Gap list, ranked by loss count

| Loss | Count | What it means for self-hosting |
|---|---:|---|
| `aot/regex` | 123 | regexes slop cannot translate to Rust regex (lookahead/backrefs) — mostly in preset parsers |
| `aot/unresolved-name` | 96 | names emitted as undefined — must root-cause by class |
| `convert/class` | 49 | class constructs needing host/runtime semantics |
| `wf2/unknown-classes` + `convert/tailwind-unknown` | 46 + 37 | sdk/gui styling classes |
| `aot/super` | 18 | super calls in class hierarchies |
| `convert/host-import` | 15 | host packages without provided semantics |
| `aot/accessor` | 15 | getters/setters |
| `aot/switch-continue` | 12 | control flow across switch |
| dynamic-import (aot+convert) | 14 | CLI lazy command loading |
| `aot/for-await`, `aot/generator` | 5 + 2 | async iteration in corpus/verify |
| `aot/tagged-template` | 5 | template literals as functions |
| `convert/parse-error` | 4 | files oxc frontend cannot parse — identify |
| `aot/class-statics`, `aot/namespace` | 3 + 2 | |
| T2 total | 5 | refused constructs, named in losses.json |

472 losses on 3,134 functions is the self-hosting gap. It is two
orders of magnitude smaller than the DockFlow proof workload's
starting point, because slop is mostly data tables + pure functions.

## Proof slice

`tests/convert-selfhost.test.ts`: converts the real
`src/schema-hash.ts` subsystem (schema hash + version handshake,
with its type-only deps) to Rust, cargo-runs it, and asserts
`canonicalJson` / `semanticHash` / `artifactHash` outputs are
byte-identical to the TS original. This is the differential pattern
every subsystem must pass before it is replaced.

## Fixpoint plan

Bootstrap stages, classic compiler form:

- **Stage 0** — TS slop (current). Converts slop snapshot to Rust.
- **Stage 1** — converted Rust slop, built and run. Must expose the
  same CLI (`convert`, `translate`, …) with byte-identical outputs
  on the test corpus (loss reports, bundle hashes, emitted trees).
- **Stage 2** — stage 1 converts the same slop snapshot again.
  Fixpoint = stage-2 output byte-identical to stage-1 output
  (or semantic diff empty with every difference named). Only then
  is slop self-hosting; until then it is a proof workload.

What must be true, in order:

1. **Host bindings complete for slop's own surface**: `Bun.spawn`
   (subprocess with pipes/timeout), `Bun.serve` (HTTP), readline,
   stdin/stdout streaming. Each as canonical host-registry data +
   Rust semantics, same as any workload.
2. **oxc-parser as crate**: Rust slop depends on the oxc Rust crates
   directly; the TS frontend's parser adapter is the seam. This is
   a preset-level substitution, not a host stub.
3. **Loss classes closed or named-accepted** per the gap table,
   regex and unresolved-name first (219 of 472).
4. **Data-table emission efficient enough to compile**: `src/langs`
   is 135k LOC of tables; converted bins timed out cargo check
   under load. Emission as static data (not constructor code) is
   the root fix if check time stays the blocker.
5. **CLI parity**: converted `cli.rs` runs `convert` end to end —
   argv, exit codes (0/2/1), JSON summary byte-identical.
6. **Differential corpus gate**: existing bun test suite re-run
   against stage-1 binary outputs; no test deleted to pass.

Then Blood: stage-1 Rust slop is exactly the Rust→Blood workload
(PLAN item 2), so self-hosting in Rust is also the on-ramp to
self-hosting in Blood. No separate mechanism.

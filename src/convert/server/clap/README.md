# Table-driven clap CLI (and axum pattern)

Patrik's verdict on the first generated clap (2027-01-01): "well this
isnt good enough is it". Correct: 26,922 lines / 2.4 MB of per-procedure
builder code, help text `files.copy (mutation, host)`, thin typed flags
with `--json` as escape hatch. This directory fixes the root.

## Design

Procedures are **data**, the builder is **one generic Rust file**:

- `registry-data.ts` projects the canonical registry into
  `cli-registry.json` (schema `slop.convert.cli/1`): command path,
  aliases, about/long-about from doc comments (honest id-derived
  fallback where missing, counted), typed args from input schemas
  (enum values, defaults, constraints in help, nested fields as
  `--field '<json>'`), kind/auth/source.
- `builder.rs` (~700 lines, hand-written once, emitted verbatim by
  `generateClap`) builds the clap tree from that data at startup.
  Startup is lazy: full args only along the invoked path, name+about
  stubs for siblings; full tree only for `completions`.
- Schemas are hash-consed (`buildSchemaGraph`): every unique subschema
  stored once, children as `{"$slopRef": n}`. Whole-schema interning
  got 73 MB → 23 MB; hash-consing gets the schema store to ~0.96 MB
  (10,443 nodes) and interned registry JSON to ~1.89 MB.
- `axum.ts` is the same pattern for the server surface: one wildcard
  `/rpc/{*id}` route + table parsed from the same `cli-registry.json`,
  replacing 836 KB / 6,646 lines of per-procedure routes. It is a new
  export (`generateAxumTableDriven`); deleting old `generateAxum` and
  its test assertions is an integration step.

## Ergonomics

- Typed flags required unless `--json`/`--stdin` supplies the input.
- `--json '<json>'` / `--json -` / `--stdin` for full input;
  `--output table|json` (table renders arrays of objects as columns).
- `--remote <URL>` global; `--idempotency-key` on mutations only.
- `completions bash|zsh|fish|powershell|elvish` via clap_complete.
- Exit codes: clap usage 2, help 0, dispatch errors by kind
  (validation 6, not-found 3, auth 4, conflict 5, gated 8, remote 7,
  internal 1).

## Proof

`proof/` is a small crate running the real builder against real
registry data (12 `files.*` procedures embedded; `gen-data.ts --full`
regenerates the full 3,297-procedure data). See PR for terminal output
and before/after measurements.

## Integration notes

- Driver writes `cli.rs` (from `generateClap`) + `cli-registry.json`
  (from `generateCliRegistryJson`) side by side; builder does
  `include_str!("cli-registry.json")`.
- `tests/convert-server-generate.test.ts` clap assertions describe the
  old per-procedure output and must be replaced by
  `tests/convert-clap.test.ts` at merge.
- Dispatch is a closure `FnMut(&CliProcedure, Value, &CallOptions)`;
  runtime/server tracks supply the real one (local runtime or
  `--remote` HTTP). Auth/idempotency enforcement stays behind dispatch.

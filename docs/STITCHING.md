# Polyglot stitching: many languages, one app

Translation moves code to another language. **Stitching** doesn't: each
module stays home — its language, its framework — and the planner picks
a *seam* for every caller→callee edge, generates the glue that crosses
it, and emits a manifest a runner can deploy from.

```ts
import { planStitch, manifestJson } from "./src/stitch"; // not yet in index/cli
import { T } from "./src/ir";

const plan = planStitch({
  name: "demo",
  modules: [
    { id: "web",  lang: "typescript", framework: "express",
      exports: [{ name: "page", params: [], ret: T.string }] },
    { id: "ml",   lang: "python", framework: "fastapi",
      exports: [{ name: "predict",
                  params: [{ name: "xs", type: T.array(T.float) }],
                  ret: T.float }] },
    { id: "core", lang: "rust", framework: "axum",
      exports: [{ name: "hash",
                  params: [{ name: "data", type: T.string }],
                  ret: T.string }] },
  ],
  // edges default to host (first module) -> every other module
});

plan.seams;        // web->ml sidecar-process, web->core in-process-ffi
plan.glue;         // [{ path: "glue/web__ml.client.ts", code }, ...]
manifestJson(plan) // slop.stitch.manifest/1, see below
plan.report;       // slop.loss/1 — every bridge is a T1 entry
```

A module's boundary surface is its declared `exports`, or the exported
functions of an IR `module` (`exportsFromModule`). Frameworks are
validated against the registry in `src/frameworks.ts`: a framework whose
host language differs from the module's is a refusal, an unknown
framework is a T1 (host language taken as declared).

## The five seams

| seam | transport | typical overhead* | shared memory | isolation | deploy unit |
|---|---|---|---|---|---|
| `in-process-ffi` | native shared library (C ABI) in the caller process | ~1µs | pointers | none | same unit |
| `wasm` | WebAssembly module hosted by the caller | ~5µs | linear-memory buffer | sandbox | same unit |
| `sidecar-process` | child process, JSON-lines on stdin/stdout | ~200µs | none (copies) | process | same host |
| `service-http` | `POST /__slop/<module>/<fn>`, JSON body | ~2ms | none | process | own unit |
| `container` | container image speaking the service-http protocol | ~3ms | none | container | own unit |

\* Order-of-magnitude planning estimates (`latencyUsTypical`), not
benchmarks. They exist so a latency budget can block seams honestly.

The full matrix — per-seam capabilities plus per-language rows
(FFI host/guest, WASM host/guest, process) — is data:
`SEAM_CAPABILITIES`, `LANG_CAPABILITIES`, `capabilityMatrix()`.
A language with no declared row is **never guessed** into FFI/WASM;
only sidecar/service/container seams are planned for it, with a T1
entry saying so.

## How the planner picks

Every seam is evaluated for every edge (`evaluateSeams` returns all
five candidates with `reasons` and `blockers` — the plan is
explainable, not a black box). Hard constraints block seams; among the
feasible ones the tightest seam wins unless `prefer` says otherwise.
`prefer` never overrides a blocker.

Constraints (global on the app, overridable per edge):

| constraint | effect |
|---|---|
| `maxLatencyUs` | blocks seams whose typical overhead exceeds the budget |
| `sharedMemory: true \| "pointers"` | only `in-process-ffi` |
| `sharedMemory: "buffer"` | FFI or WASM |
| `platform: "browser"` | only WASM (guest must compile) and service-http |
| `deployment: "single-binary"` | FFI/WASM only |
| `deployment: "remote"` | service-http/container only |
| `isolation: "process" \| "container" \| ...` | minimum isolation rank |
| `streaming: true` | blocks WASM |
| `allowSeams` / `forbidSeams` | whitelist / blacklist |
| `prefer` | soft preference among feasible seams |

Language capability also blocks: Python cannot be a native-library
guest, TypeScript cannot be a WASM guest, Elixir is planned as a
process/service (BEAM crash-safety), and so on — each blocker names
the capability row's note. Same-language edges are a direct in-process
call: no boundary, T0.

Stateful callees (`stateful: true`) over service/container are T1:
calls must stick to one instance, no load-balancing across replicas.
Async exports over FFI/WASM are T1: the glue bridges the async boundary.

## Boundary types and loss tiers

`mapTypeAcrossBoundary(type, seam, fromLang, toLang)` maps an IR type
to its wire form with the repo's usual tiers (T0 exact, T1 bridged and
reported, T2 refused):

- **T0** — `int`/`float`/`bool`/`string`/`void` and containers of them
  on binary seams; everything on a same-language direct call.
- **T1** — `any` (unchecked JSON), non-string map keys over JSON
  (stringified), `int` through a float53 language (exact only within
  ±2^53), strings over FFI (copied UTF-8 buffer), encoded named types
  (`Decimal`/`DateTime`/`Uuid`/`Bytes`/`BigInt` cross as strings),
  unknown named records (schema must be declared identically on both
  sides), callbacks over FFI/WASM (trampoline + lifetime), live
  handles over FFI/WASM (opaque id, callee-owned).
- **T2** — callbacks and live handles (`Socket`, `Stream`, `File`,
  `Connection`, …) over sidecar/service/container. Refused, never
  approximated: invert a callback into a call back over a second edge,
  or keep that edge in-process.

Cross-language seams also inherit the presets' semantics delta
(overflow, division, truthiness, null, string, async, memory) as T1
entries via `semanticsDelta` — stitching does not make those
differences disappear, it just stops pretending they aren't there.

## Refusal

If no seam satisfies an edge, the plan is refused: `tryPlanStitch`
returns it with `refused: true`, the seam `null`, every candidate's
blockers, and a `stitch/no-seam` T2 entry naming why each of the five
seams failed. `planStitch` throws `Refusal` (mirroring `translate`)
unless `{ allowLossy: true }`. Structural input errors — duplicate
module ids, unknown edge endpoints, self-edges, calls to unexported
names, framework/language mismatch, a callee exporting nothing — are
T2 loss entries, not exceptions.

## Glue stubs

Per planned seam: `glue/<from>__<to>.client.<ext>` in the caller's
language and `glue/<from>__<to>.server.<ext>` in the callee's, with
typed signatures from the boundary types. Generated for TypeScript,
Python, and Rust across all five seams:

- **service/container** — TS `fetch`, Python `urllib` + `http.server`,
  Rust std-only `TcpStream` client; JSON `{"result"}` / `{"error"}`.
- **sidecar** — JSON-lines `{"fn","args"}` → `{"result"|"error"}` on
  stdin/stdout (stdout is the protocol; log to stderr). TS via
  `Bun.spawn`, Python `subprocess`, Rust `Command`.
- **FFI** — JSON-in/JSON-out C ABI stub: TS `bun:ffi` `dlopen`, Python
  `ctypes.CDLL`, Rust `extern "C"` both sides (`#[no_mangle]` server).
- **WASM** — instantiation stub (TS `WebAssembly`, Python/Rust
  wasmtime) with marshal/unmarshal TODOs per export; a typed ABI
  (component model / wit-bindgen) replaces the stub.

Other languages get a protocol stub (`.txt`) naming the transport and
exports, plus a `stitch/glue-unsupported-lang` T1. Glue is a stub on
purpose: transport and signatures are generated, handler bodies and
error policy are the owner's.

Endpoints come from env vars named in the manifest:
`SLOP_<MODULE>_LIB` (FFI), `_WASM`, `_BIN` (sidecar command),
`_URL` (service/container).

## Manifest

`plan.manifest` / `manifestJson(plan)` — `slop.stitch.manifest/1`:

- `modules` — id, language, framework, entry, exports, stateful;
- `seams` — from/to, chosen seam (or `null` when refused), tier,
  transport, env var, calls, glue files;
- `deploymentUnits` — FFI/WASM neighbours merged into one unit,
  sidecars/services/containers as their own;
- `startupOrder` — callee-first for process/service/container modules;
- `env` — every env var the glue reads, with what to put in it.

## Not done / next

- Not wired into `src/index.ts` or the CLI (separate slice): import
  from `src/stitch.ts` directly.
- Glue is stubs, not a runtime: no retries, auth, TLS, schema
  validation, or streaming implementation behind `streaming: true`.
- No container image / compose generation from the manifest yet; the
  manifest carries what such a generator needs.
- Typed WASM ABI (component model) and zero-copy FFI for
  arrays/records are TODOs in the stubs, reported T1 where they bite.

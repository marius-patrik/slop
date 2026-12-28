# slop SDK (spike)

Declare a component once — React/TSX view, Rust functions, parameters,
tests — and get five surfaces from that single definition: **CLI, MCP,
HTTP API, TUI, GUI**. No per-surface re-implementation, no dead settings,
no tests living somewhere else.

This is a spike: it proves the shape end to end on one example
(`examples/counter/`), with zero dependencies. It is not a usable SDK yet.
See [docs/ESTIMATE.md](docs/ESTIMATE.md) for what "done" costs, and
[Honest limits](#honest-limits) below for what this does not do.

## Why

The same capability normally gets written five times: a component for the
GUI, a command for the CLI, a tool for MCP, a route for the API, a screen
for the TUI — each drifting from the others, each with its own settings
that may or may not do anything. The SDK inverts that: the definition is
the only place behaviour is declared, and every surface is a projection
of it. If a parameter exists, every surface can see it; if a test exists,
it sits at the definition it tests; if a setting is set but nothing
consumes it, startup fails instead of silently ignoring it.

## Architecture

```
                        defineComponent (TSX)
                        ┌──────────────────────────────┐
   Counter.tsx ────────►│ state · actions · params     │
                        │ view (TSX) · tests           │
                        └──────────────┬───────────────┘
                                       │
   counter.df ──parseDf──► params ─────┤  checkDeadParams: undeclared
   ([Counter] step=1 …)                │  key in .df = startup error
                                       ▼
                              ┌─────────────────┐        ┌──────────────────┐
                              │    Instance     │───────►│  RustBridge      │
                              │  dispatch(action)│ JSON-  │  counter-server  │
                              │  state snapshot  │ lines  │  (Rust functions)│
                              └────────┬────────┘ stdio  └──────────────────┘
                                       │                 FakeBridge when no
              ┌──────────┬─────────────┼──────────┬──────┐  Rust binary present
              ▼          ▼             ▼          ▼      ▼
            runCli   handleMcp  createApi-  renderTui  renderHtml /
            (CLI)    (MCP stdio)  Handler   +runTuiKey createReact-
                                  (HTTP API)  (TUI)    Component (GUI)

   Registry ──► manifest: every registered definition, its params,
                actions and surfaces, as data (JSON).
   runDefinitionTests ──► runs the tests declared on the definition.
```

Pieces (`sdk/src/`):

| File | Role |
| --- | --- |
| `define.ts` | `defineComponent` — the declaration API |
| `runtime.ts` | `Instance` (state + action dispatch), `Registry` (manifest) |
| `cli.ts` | `runCli` — CLI surface |
| `mcp.ts` | `handleMcp` — MCP surface, one JSON-RPC message at a time |
| `api.ts` | `createApiHandler` — HTTP API surface (a `fetch` handler) |
| `tui.ts` | `renderTui` + `runTuiKey` — terminal surface |
| `gui.ts` | `renderHtml` + `createReactComponent` — GUI surface |
| `df.ts` | `parseDf`, `checkDeadParams`, `dfParamsFor` — `.df` parameters |
| `testing.ts` | `runDefinitionTests` — tests declared at definition |
| `rust-bridge.ts` | `RustBridge` (real subprocess) / `FakeBridge` (stand-in) |

All surfaces talk to the same `Instance` and dispatch the same actions.
There is no second implementation of "increment" for the CLI.

## Counter walkthrough

`examples/counter/Counter.tsx` declares the component once: state
(`count`), actions (`increment`, `decrement`, `reset`), parameters
(`step`, `accent`), the TSX view, and its tests.
`examples/counter/counter.df` supplies parameter values.
`examples/counter/main.ts` wires definition + `.df` + bridge into an
`Instance` and exposes every surface:

```ts
const parsed = parseDf(await Bun.file(new URL("./counter.df", import.meta.url)).text());
checkDeadParams(Counter, parsed); // throws/reports on undeclared keys
const instance = new Instance(
  Counter,
  { label: "Counter" },
  { params: dfParamsFor(Counter, parsed), bridge },
);
```

One definition, five surfaces (plus tests and manifest):

| Surface | Command | What you get |
| --- | --- | --- |
| Tests | `bun sdk/examples/counter/main.ts test` | Tests declared on the definition, run against it |
| Manifest | `bun sdk/examples/counter/main.ts manifest` | Registry manifest as JSON |
| CLI | `bun sdk/examples/counter/main.ts cli <args...>` | Actions as commands/flags |
| API | `bun sdk/examples/counter/main.ts serve` | HTTP API on `PORT` (default `4321`) |
| MCP | `bun sdk/examples/counter/main.ts mcp` | MCP server on stdio, JSON lines in/out |
| TUI | `bun sdk/examples/counter/main.ts tui` | Terminal rendering of the same state |
| GUI | `bun sdk/examples/counter/main.ts html` | HTML rendering; `createReactComponent` for a React host |

No argument runs the definition tests and prints the manifest:

```sh
bun sdk/examples/counter/main.ts
```

## Rust functions

Heavy or systems-level functions live in Rust (`sdk/rust/counter-server`),
exposed to the component through the bridge. The protocol is deliberately
boring: **JSON lines over the child process's stdio** — one request object
per line in, one response object per line out, correlated by id. No FFI,
no native module build, no port to manage; the Rust side is a plain
binary any surface host can spawn.

```jsonc
→ {"id":1,"method":"increment","params":{"count":0,"step":1}}
← {"id":1,"result":{"count":1}}
```

`RustBridge` spawns and speaks to that binary; point the example at a
built one with `SLOP_RUST_BIN=/path/to/counter-server`. Without it,
`FakeBridge` answers in-process so the example and its tests run anywhere.
The fake is a stand-in for development, not evidence the Rust side works —
see limits.

## `.df` parameters and the dead-parameter rule

Parameters are declared on the component and valued in a `.df` file:

```ini
[Counter]
step=1
accent="#a3a3a3"
```

Rules:

- Only declared parameters may appear. `Counter` declares `step` and
  `accent`; anything else in `[Counter]` is a **dead parameter**.
- `checkDeadParams` runs at startup. A dead parameter is an error, never
  silently ignored — a setting that does nothing is a bug, whether the
  typo is in the `.df` file or the declaration was removed.
- `dfParamsFor(Counter, parseDf(text))` extracts exactly the declared
  parameters for the instance; surfaces read parameter values from the
  instance, so CLI/API/MCP/TUI/GUI all see the same `step` and `accent`.

## Tests at definition

Tests are declared on the component definition, next to the actions they
exercise, and run with `runDefinitionTests(Counter)` (or
`main.ts test`). The point: a definition cannot be registered, manifested,
or served without its tests travelling with it, and renaming an action
breaks its test in the same file, immediately — not in a test suite
nobody opens.

## Honest limits

What this spike is **not**:

- **Subset, not general.** One example component, hand-wired. The
  declaration API covers what Counter needs; arbitrary component shapes,
  nested composition, async actions, streaming, and error taxonomy are
  unproven.
- **Rust is uncompiled here.** The build VM has no cargo toolchain, so
  `counter-server` has not been compiled or run against `RustBridge` in
  this environment. `FakeBridge` results prove the TS side only. First
  real compile may surface protocol mismatches.
- **React adapter has no bundler.** `createReactComponent` produces a
  component for a host to render; there is no Vite/bundler shell, no
  hot reload, no packaged GUI app yet. `renderHtml` is a static snapshot,
  not a live interactive page.
- **State is in-memory.** Instance state dies with the process. No
  persistence, no shared state between surfaces in separate processes.
- **No auth.** The API and MCP surfaces trust their caller completely.
  Do not expose `serve` beyond localhost.
- **API not frozen.** Names above are the spike's; registration and
  report shapes may still move before anything external depends on them.

## Repo decision: slop vs darkfactory-new

The SDK lives in **slop**, for now. Reasoning: slop is the
language/framework/tooling repo, and this SDK is exactly that — a way to
declare components and functions once and project them onto surfaces,
which is the same declare-once/project-many idea as the transpiler's IR.
It also already has the Bun/TS toolchain, tests, and CI this spike needs,
so proving the shape costs no new repo plumbing.

darkfactory-new is the factory: PRD/gates, sandboxed execution, fleet
orchestration, self-hosting. The SDK is something the factory would
*use and generate*, not the factory itself; putting it there now would
entangle a small provable spike with the factory's much larger gated
plan. If the SDK grows into the app's component system, it can move (or
be consumed) then — the boundary is the definition/manifest format, not
the repo. This placement does not lift slop's ADR gate for the broader
framework: the spike is evidence for those decisions, not a pre-emption
of them.

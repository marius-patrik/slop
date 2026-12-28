# slop SDK — React/TSX + Rust → CLI/MCP/API/TUI/GUI

Patrik main goal (2026-12-28): declare a React/TSX component + Rust
functions once; project to CLI, MCP, API, TUI, GUI. Tests at definition.
Repo decision: **slop** (declare-once meta-framework), new `sdk/` tree,
translator `src/` untouched. darkfactory-new = factory, consumes this later.

## Architecture

```
Counter.tsx (defineComponent, view -> VNode)
counter.rs  (slop::function registry, JSON-lines server)
        │  one registry / manifest (actions, params, tests, .df params)
        ├─ CLI   runCli(instance, argv)
        ├─ MCP   handleMcp(instance, jsonrpc)  tools = actions
        ├─ API   createApiHandler(instance)    POST /actions/:name
        ├─ TUI   renderTui + key dispatch
        └─ GUI   renderHtml + React adapter (toReact / createReactComponent)
```

State lives in Instance; actions mutate state, return result. Rust bridge
(JSON-lines stdio, `{id,method,params}`→`{id,result|error}`) is the
transport for Rust functions; TS mirror = same semantics for tests/dev,
parity-tested against protocol fake; real Rust parity when cargo present
(absent on this VM — named, not faked).

## Frozen contract v0 (sdk/src/define.ts)

ParamDef/Params, ActionDef{params,run({state,params})}, VNode + h(),
ComponentDef{name,props,initialState,actions,view,tests,params(.df)},
defineComponent, defineRustFunction, Registry+manifest, Instance.dispatch,
validateParams (throws ValidationError.issues), parseDf/checkDeadParams,
runDefinitionTests. Surfaces import only define.ts (+runtime types).

## Tracks (exclusive scopes, worktree each, PR each, integrator merges)

A core: sdk/src/{define,validate,runtime,df,testing}.ts + sdk/tests/core.test.ts
B surfaces: sdk/src/{cli,mcp,api}.ts + sdk/tests/surfaces.test.ts
C gui: sdk/src/{gui,tui,react}.ts, sdk/examples/counter/Counter.tsx + sdk/tests/gui.test.ts
D rust: sdk/rust/** (crate, counter server), sdk/src/rust-bridge.ts + sdk/tests/rust-bridge.test.ts
E docs: sdk/README.md, sdk/docs/ESTIMATE.md, sdk/examples/counter/{counter.df,main.ts}
Integrator: parity test across all 5 surfaces, index.ts, merge order A→B→C→D→E, full sdk tests.

Rules: zero new deps (Bun/TS, Rust std-only), git identity
Annie <annie@muse.invalid>, no union merges, honest subset naming.

## Estimate (refined in ESTIMATE.md)

Spike (this): Counter all 5 surfaces + Rust crate + parity tests — today.
Usable SDK (real React app shell, proc-macro, codegen, auth/persistence,
more component kinds): weeks. Full framework (any component, hot reload,
packaging/eject, multi-lang functions): months.

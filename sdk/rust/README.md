# slop Rust SDK spike

Std-only Rust (no external crates, no network) function registry +
JSON-lines stdio server, plus a TypeScript bridge (`sdk/src/rust-bridge.ts`).

> **Not compiled on the authoring VM:** `cargo`/`rustc` are absent there, so
> the Rust below is carefully written std Rust with unit tests included, but
> it has **not** been compiled or run. The TypeScript bridge is tested
> (`bun test sdk/tests/rust-bridge.test.ts`) against an inline Bun JSON-lines
> server speaking the same protocol. First step on a machine with Rust:
> run the `cargo test` commands below and fix anything the compiler flags.

## Layout

- `slop/` — crate `slop-sdk` (edition 2021, zero dependencies)
  - `src/json.rs` — minimal JSON value (`Null`/`Bool`/`Int(i64)`/`Num(f64)`/
    `Str`/`Arr`/`Obj`), parser + serializer, std-only.
  - `src/lib.rs` — `Registry`, `FunctionDef`, `ParamDef`, the
    `slop_function!` registration macro, `dispatch`, and `serve_stdio`.
- `counter/` — example binary crate `counter-server`, depends on
  `../slop` by path. Stateful counter kept in the handler closure.

## Build / test / run

```sh
# unit tests (json roundtrip, dispatch, counter add/reset/unknown)
cargo test --manifest-path sdk/rust/slop/Cargo.toml
cargo test --manifest-path sdk/rust/counter/Cargo.toml

# build + run the example server (JSON-lines on stdin/stdout)
cargo run --manifest-path sdk/rust/counter/Cargo.toml
# or: cd sdk/rust/counter && cargo run
```

## Protocol

One JSON object per line on stdin, one per line on stdout:

```json
{"id":1,"method":"manifest","params":{}}
{"id":1,"result":[{"name":"counter_get","description":"Return the current count","params":[]}]}
{"id":2,"method":"counter_add","params":{"amount":5}}
{"id":2,"result":{"count":5}}
{"id":3,"method":"nope","params":{}}
{"id":3,"error":"unknown method: nope"}
```

- `id` is echoed verbatim (number, string, or null).
- Built-in method `manifest` returns the registered functions list:
  `[{name, description, params: [{name, kind, required}]}]`.
- Unknown methods and handler errors return `{id, error: "<message>"}`.
- Malformed JSON lines return `{id: null, error: "invalid JSON: ..."}` and
  the loop keeps serving. Blank lines are skipped.

Counter functions: `counter_increment{amount?}` (default 1),
`counter_decrement{amount?}` (default 1), `counter_add{amount}` (required),
`counter_reset`, `counter_get` — all return `{count}`.

## Defining a server

```rust
use slop_sdk::{serve_stdio, slop_function, Handler, Json, Registry};

let mut registry = Registry::new();
slop_function!(registry, "counter_add", "Add amount to the count",
               [("amount", "number", true)]);
slop_function!(registry, "counter_get", "Return the current count");

let mut count: i64 = 0;
let mut handler: Handler = Box::new(move |method, params| match method {
    "counter_add" => {
        let amount = params.get("amount").and_then(Json::as_i64)
            .ok_or_else(|| "missing required param: amount".to_string())?;
        count += amount;
        Ok(Json::obj(vec![("count".to_string(), Json::Int(count))]))
    }
    "counter_get" => Ok(Json::obj(vec![("count".to_string(), Json::Int(count))])),
    other => Err(format!("unknown method: {other}")),
});

serve_stdio(&registry, &mut *handler).expect("serve_stdio");
```

Handler type: `Box<dyn FnMut(&str, &Json) -> Result<Json, String>>` —
state lives in the closure.

## TypeScript bridge

```ts
import { RustBridge, FakeBridge } from "../src/rust-bridge";

// Real subprocess (after `cargo build`):
const bridge = new RustBridge(["sdk/rust/counter/target/debug/counter-server"]);
await bridge.manifest();                       // functions list
await bridge.call("counter_add", { amount: 5 }); // { count: 5 }
bridge.close();

// In-process fake with identical counter semantics (no cargo needed):
const fake = new FakeBridge();
await fake.call("counter_increment");          // { count: 1 }
fake.close();
```

`RustBridge` spawns via `Bun.spawn` with stdin/stdout pipes, correlates
responses by `id`, rejects on `{error}` responses, and rejects with a
`RustBridgeTimeoutError` after 5s (configurable via the optional second
constructor argument `{ timeoutMs }`). Both bridges implement the exported
`FunctionBridge` interface (`call` / `manifest` / `close`).

# slop Rust SDK spike

Declare a Rust function once with `#[slop::function]`; the proc-macro
generates its signature metadata and its JSON dispatch. A registry +
JSON-lines stdio server exposes them, plus a TypeScript bridge
(`sdk/src/rust-bridge.ts`).

> **Compiled + tested 2026-12-28 on the desktop** (cargo/rustc 1.97.1,
> `--offline`, syn 2.0.119 / quote 1.0.47 / proc-macro2 1.0.107 from the
> local cargo cache): `slop-sdk` 7 unit + 5 macro integration tests,
> `counter-server` 3 tests, all passing, and the counter binary smoke-run
> over JSON-lines (manifest / increment / add / unknown / missing param).
> The authoring VM and Mac still have no usable cargo (VM: absent; Mac:
> SSH host-key failure), so this is desktop evidence only. First build on
> a fresh machine needs network (or a warm cargo cache) for
> syn/quote/proc-macro2 — the runtime crates themselves are std-only.

## Layout

- `slop-macros/` — proc-macro crate (syn + quote). `#[slop::function]`
  on a free fn or a method generates:
  - `<NAME>_SLOP_DEF: FunctionDef` — name, description, and per-param
    `{name, kind, required}` read off the signature (`Option<T>` params
    are not required);
  - `<name>_slop_dispatch(params: &Json) -> Result<Json, String>` —
    extracts/validates params (`missing required param: x`,
    `invalid param: x (expected number)`), calls the fn, converts the
    return. On a method both are associated items, state stays in `self`.
- `slop/` — crate `slop-sdk` (edition 2021)
  - `src/json.rs` — minimal JSON value (`Null`/`Bool`/`Int(i64)`/`Num(f64)`/
    `Str`/`Arr`/`Obj`), parser + serializer, std-only.
  - `src/lib.rs` — `Registry`, `FunctionDef`, `ParamDef`, `dispatch`,
    `serve_stdio`, the `FromJson`/`IntoJson` conversion traits, the legacy
    declarative `slop_function!` registration macro, and the re-export
    that makes `#[slop_sdk::function]` (alias `#[slop::function]`) work.
- `counter/` — example binary crate `counter-server`, depends on
  `../slop` by path. Every function is one `#[slop::function]` method.

Supported macro types — params: `i64`, `i32`, `u64`, `u32`, `usize`,
`f64`, `bool`, `String`, `&str`, `Json`, `Option<T>` of those; returns:
`()`, those, `Option<T>`, `Result<T, String>`. Anything else (incl.
async/unsafe/const/generic fns) is a compile error naming the supported
set. Attribute args: `name = "..."` (default: fn name),
`description = "..."` (default: first doc-comment line).

Honest limits: registration + the method-name match are still hand wiring
(no auto-registry; that wants an impl-level macro or inventory), and
generated code refers to `::slop_sdk`, so renaming that dependency breaks
expansion.

## Build / test / run

```sh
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
use slop_sdk as slop;
use slop_sdk::{serve_stdio, Handler, Json, Registry};

#[derive(Default)]
struct Counter { count: i64 }

impl Counter {
    #[slop::function(name = "counter_add", description = "Add amount to the count")]
    fn add(&mut self, amount: i64) -> Json {
        self.count += amount;
        Json::obj(vec![("count".to_string(), Json::Int(self.count))])
    }

    #[slop::function(name = "counter_get", description = "Return the current count")]
    fn get(&self) -> Json {
        Json::obj(vec![("count".to_string(), Json::Int(self.count))])
    }

    fn handle(&mut self, method: &str, params: &Json) -> Result<Json, String> {
        match method {
            "counter_add" => self.add_slop_dispatch(params),
            "counter_get" => self.get_slop_dispatch(params),
            other => Err(format!("unknown method: {other}")),
        }
    }
}

let mut registry = Registry::new();
registry.register(Counter::ADD_SLOP_DEF);
registry.register(Counter::GET_SLOP_DEF);

let mut counter = Counter::default();
let mut handler: Handler =
    Box::new(move |method, params| counter.handle(method, params));
serve_stdio(&registry, &mut *handler).expect("serve_stdio");
```

Handler type: `Box<dyn FnMut(&str, &Json) -> Result<Json, String>>` —
state lives in the closure (here, the `Counter` it owns). The full
example is `counter/src/main.rs`; macro behaviour is pinned by
`slop/tests/function_macro.rs`.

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

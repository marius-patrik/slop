# Blood target (anomalyco/blood)

Blood is a preset, not a bespoke emitter: `src/convert/preset/presets/blood.ts`
is declarative data interpreted by the generic engine
(`src/convert/preset/engine.ts`), exactly like the Rust preset. Language
transformation is bootstrappable: an LSP/language definition derives a
`LanguagePreset` (see `docs/RUST-FRONTEND.md`), and the target toolchain's
diagnostics are the verification oracle.

## Toolchain pin

- Blood **0.0.30** (`#b47e811c`, store vintage `#0a10e4f8`), linux-x86_64.
- Install script inspected before running (hardened: SHA-256 fail-closed,
  archive member inspection). The script's unpack step failed in this VM;
  the release archive was downloaded directly and verified against
  `SHA256SUMS.txt` (`634709a5…cf1ab` for
  `blood-0.0.30-linux-x86_64.tar.gz`) before extraction.
- Syntax taken from the bundled guide/skill (`share/guide`, `share/skill`)
  and verified by probing `blood check`, not assumed.

## Rust → Blood mapping (preset data)

| Rust | Blood |
|---|---|
| `a::b::C` | `a.b.C` |
| `let mut x` | `let x` (mutable by default) |
| `&T` param | `T` (params borrow) |
| `&mut T` param | `mut x: T` |
| `T` param | `move x: T` |
| `&self` / `&mut self` | `self_: T` / `mut self_: T` (`self` is a keyword) |
| inherent `impl T { fn m }` | `pub fn T.m(self_: T, …)` |
| `impl Trait for T` | `impl Trait for T` (verified 0.0.30) |
| `String`, `&str` | `str` |
| `usize` / `isize` / `char` | `u64` / `i64` / `u32` |
| `HashMap` / `HashSet` | `Map` / `Set` |
| `Some(x)` / `None` | `Option.Some(x)` / `Option.None` |
| `#[derive(Clone, Copy, Debug, PartialEq)]` | `@derive(Copy, Show, Eq)` (Clone is builtin) |
| `x as u64` | `x.to_u64()` |
| lifetimes | erased, named loss `rust/lifetime` |
| macros | named loss `preset/macro` (no Blood macros) |
| `dyn Trait` | named loss `preset/dyn-trait` (no dyn in Blood) |
| `use …` | named loss `preset/use` (Blood has no imports; qualify paths) |

Effects: Blood signatures carry `needs { … }` / `fails { … }`. The IR
carries `effects` on functions; deriving them from Rust `Result` returns
and host calls is future work, named here.

## Proof (2027-01-01, blood 0.0.30)

Fixture `tests/fixtures/rust-blood/shapes.rs` (struct, enum with data,
trait, inherent + trait impl, match, borrow, `Option`):
Rust → IR (zero losses) → Blood passes `blood check` and `blood test`
(1 passed), and Rust → IR → Rust compiles and runs with identical
assertions. `tests/convert-rust-blood.test.ts` reproduces both; the Blood
leg skips with a named warning when the toolchain is absent.

A real converted DockFlow module (`.dev/scripts/backoff-seconds.rs`)
lowers with zero frontend losses and emits Blood; it does not yet
`blood check` because the converted code depends on the `Value`/`rt`
runtime support library, which has not been ported to Blood. That port
(or typed emission avoiding `Value`) is the gate for whole-app Blood,
named, not hidden.

## Corpus readiness (converted DockFlow Rust, functions tree)

`bun scripts/corpus-rust.ts <converted>/functions-rust` (excludes
`__slop/` support), 2027-01-01:

- 17,358 files; **83.2% zero T2 losses** (14,442 files)
- 16,599,795 expressions, 89,362 items, 1,252,115 patterns handled
- Unhandled, ranked: `rust/macro` 104,231 occurrences (converted code is
  macro-dense: `vec!`, `format!`, …), `rust/expr` 8,762, `rust/lifetime`
  in 5,738 files
- Loss occurrences total 118,731

Blood-readiness order: macro expansion in the frontend (biggest), the
`Value`/`rt` runtime port or typed emission, effects derivation,
`use`-path qualification, then per-module `blood check` as oracle.

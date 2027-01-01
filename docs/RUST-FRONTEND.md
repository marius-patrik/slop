# Rust frontend + declarative preset engine

Rust is a source language into the one canonical IR (`slop.convert/1`,
`src/convert/ir.ts`), and every target language is a **declarative preset**
interpreted by one generic engine. No bespoke per-language emitters.

```
Rust source ──syn──▶ canonical IR ──preset engine + preset data──▶ Rust / Blood / …
TS/TSX source ──────▶ canonical IR ──preset engine + preset data──▶ …
```

## Pieces

- `crates/slop-rust-frontend` — syn-based Rust parser lowering to IR JSON.
  Parser evidence: syn gives a full-fidelity typed AST in-process with
  spans; tree-sitter-rust needs a C grammar build and yields a CST.
  syn builds offline from the registry cache.
- `src/convert/rust-frontend.ts` — typed TS wrapper (`lowerRustFiles`).
- `src/convert/preset/preset.ts` — the `LanguagePreset` definition: syntax
  parameters, templates, type/name/derive/operator maps, unsupported
  constructs with reasons. This is the shape LSP bootstrap derives into:
  a language definition or LSP model fills these fields; diagnostics from
  the target toolchain are the verification oracle.
- `src/convert/preset/engine.ts` — the one generic emitter. Constructs a
  preset cannot express become named losses.
- `src/convert/preset/presets/{rust,blood}.ts` — pure data. Adding a
  language = adding a preset object to the registry in `preset/index.ts`.

## IR extensions for Rust

Defined once in `ir.ts`: `match`, `ref`, `deref`, `propagate` (`?`),
`tuple`, `structLit`, `range`, `cast`, `block`, `macro` expressions;
`structDecl`, `enumDecl` (data variants), `traitDecl`, `implDecl`,
`typeAlias`, `constDecl` statements; variant/tuple/or/range/literal
patterns; ownership (`borrow`/`mut`/`move`) on params; generics and
effects (`needs`/`fails`) on functions.

## Named losses (never silent)

- `rust/lifetime` — lifetimes erased in IR; targets re-derive (Blood has
  none) or must reconstruct.
- `rust/macro` — macros carried as tokens; preset either emits verbatim
  (Rust) or names the loss (Blood).
- `rust/let-else`, `rust/array-repeat`, `rust/mod-file`, trait/impl items
  beyond methods, unhandled patterns/expressions (`rust/pattern`,
  `rust/expr`, `rust/item`, T2).
- `preset/*` — IR constructs the target preset cannot express.

## Boundary with the existing TS→Rust AOT emitter

`src/convert/aot/` is a semantic lowering (dynamic `Value` runtime) for
untyped TS, not surface-syntax emission. The preset engine covers typed
IR. Unifying them means the AOT emitter becomes the Rust preset plus a
named semantic-lowering layer; that refactor is future work, named here
so the two are not mistaken for one definition.

## Corpus coverage

Measured over the converted DockFlow Rust tree; see `docs/BLOOD.md` for
the numbers and `tests/convert-rust-blood.test.ts` for the proof fixture
(traits, enum data, match, borrow: Rust→IR→Rust runs, Rust→IR→Blood
passes `blood check` + `blood test`, zero losses).

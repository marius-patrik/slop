# Proof languages: Lean4, Coq, Agda, Idris2, Isabelle, F*, Dafny

One shared subset engine (`src/langs/proof.ts`) + per-language syntax tables.
Registering the seven presets makes each translate to/from every other slop
language through the IR. The subset is the **computational** fragment;
everything proof-carrying is native **T2** (refused, never silently dropped
or approximated). `--allow-lossy` emits it as a `slop T2 native …` comment,
still reported.

## Registry

| Language | id | extensions | int | division |
|---|---|---|---|---|
| Lean4 | `lang/lean4` | `lean` | bigint (`Int`) | trunc |
| Coq | `lang/coq` | `v` | bigint (`Z`) | floor (`Z.div`) |
| Agda | `lang/agda` | `agda` | bigint (`Int`) | floor (`div`) |
| Idris2 | `lang/idris2` | `idr`, `idris` | wrap (machine `Int`) | trunc |
| Isabelle | `lang/isabelle` | `thy` | bigint (`int`) | floor (`div`) |
| F* | `lang/fstar` | `fst`, `fstar` | bigint (math `int`) | floor |
| Dafny | `lang/dafny` | `dfy` | bigint (`int`) | floor (Euclidean) |

All: `strict-bool`, `async: none`. Null: `option` except Dafny `null`.
Memory: `gc` except Lean `rc`. String: `utf8` except Coq/Isabelle `bytes`
(char list). Semantics deltas vs other languages are automatic T1 entries.

## Supported subset (lift + emit, IR-hash round-trip tested)

- Literal/wildcard/variable `match`/`case` lowers to an if-chain
  (`match x with | 0 => 1 | _ => 2` → `if x == 0 …`); constructor
  patterns and guards stay T2, non-exhaustive match is
  `…/match-nonexhaustive`.
- Pure functions: typed params/return, `if-then-else`, `let … in`,
  arithmetic/comparison/boolean ops, application calls `f a b`
  (Dafny `f(a, b)`), recursion, literal-pattern equations
  (Agda/Idris/Isabelle/Lean `| 0 => …`) lowered to if-chains.
- Constants, type aliases, imports, nullary enums, single-constructor
  records/structs, `List`/`option`/`Maybe` types, list literals,
  string/bool/int/float literals, lambdas, member access.
- `main` + print: Lean `IO.println` do-block, Idris/Agda `putStrLn` do-block,
  F* `FStar.IO.print_string`, Dafny `method Main` + `print`.
  Coq/Isabelle have no runnable main: emit is a definition + T1.
- Dafny imperative: `var`, assignment, `while`, `for … to`, `if/else`,
  `return`, `break` (methods). Other proof languages refuse imperative
  statements on emit (`<lang>/while` etc. T2) — they are pure.
- Unicode operators (`→ ⇒ ∀ ∃ λ ∧ ∨ ¬ ≠ ≤ ≥ ∷`) normalised on lift;
  Agda/Isabelle emit `∧ ∨`, Isabelle `λ/≠/≤/≥`, Agda `∷` lists.

## Native T2 — never silent

| Construct | Examples | Entry |
|---|---|---|
| Theorems/lemmas + tactic proofs | Lean `theorem … := by`, Coq `Theorem … Proof. Qed.`, Isabelle `lemma … by`, F* `Lemma` type, Dafny `lemma` | `<lang>/theorem`, `…/lemma-type`, plus one named entry per tactic used: `lean/tactic-omega`, `coq/tactic-induction`, `isabelle/tactic-sledgehammer`, … (`TACTICS` in `src/langs/proof.ts`) |
| Proof terms / equality types | Agda `refl : 1 ≡ 1`, Idris `Refl` | `…/proof-term`, `…/proof-type` |
| Unfinished proofs | `sorry`, `admit`/`Admitted`, holes `{?}`/`?x` | `…/hole` |
| Axioms | `axiom`, `postulate`, `assume`, `Parameter` | `…/axiom` etc. |
| Spec clauses | Dafny/F* `requires`/`ensures`/`invariant`/`decreases`/`modifies`, `assert`/`expect` | `…/spec`, `…/invariant`, `…/assert` |
| Dependent types | `(n : Nat) -> Vec Int n`, `Fin (n+1)`, length-indexed `Vector` | `…/dependent-type` |
| Refinement/subset types | F* `x:int{x > 0}`, Dafny subset `type`, Lean subtype | `…/refinement` |
| Implicit/instance binders | Idris `{a : Type}`, Lean `[inst]`/`{a}` | `…/implicit-binder` |
| Quantifiers, ghost, predicates | `forall`/`exists`, Dafny `ghost`/`predicate` | `…/quantifier`, `dafny/predicate` |
| Pattern matching beyond literals | constructor patterns, guards, payload ADTs | `…/match`, `…/match-pattern`, `…/pattern`, `…/inductive` |
| Typeclasses/interfaces, effects, modules-as-values | Lean `class`/`instance`, Idris `interface`, F* `new_effect`, Coq `Ltac`/`Notation` | `…/typeclass`, `…/effect`, … |
| Bodyless declarations | F* `val`, Agda signature without equations | `fstar/val`, `…/signature-only` |
| Map literals, `await`, native blocks from other languages | | `…/map-literal`, `…/await`, `native/<lang>` |

Spec clauses are the one partial case: a Dafny/F* function with
`requires`/`ensures` still lifts its computational body, but the T2
`spec` entry makes the translation refuse unless `--allow-lossy` —
the contract is reported, never dropped quietly.

## T1 bridges (reported)

`nat -> int` (non-negativity unchecked), `real -> float` and back,
`char -> string`, `seq -> array`, tuple -> array, type ascriptions dropped,
module/namespace headers dropped, visibility/`total`/`partial` annotations
dropped, `Tot` effect dropped, map type as named `Map`, indexing as
nth-style call, string interpolation as concatenation, untyped positions
emitted as `int`, Coq notation scopes `%Z` dropped.

## Known gaps (honest)

- No proof checking: emitted code is subset-shaped, not verified by
  Lean/Coq/etc. toolchains in tests (not installed in CI here).
- Agda/Idris equations must be one pattern row per line; `where` clauses T2.
- Isabelle: only quoted-equation `fun`/`definition`, `datatype`, `record`,
  `type_synonym`; locales/ML/sledgehammer T2.
- F*: `let`/`type`/`open` only; effects beyond `Tot` T1/T2 as above.
- Record literals `{ x := 1 }`, sets, quotations, macros: T2.
- Float in Coq/Isabelle/Dafny emits exact `real` (T1); F* float is a named
  placeholder type (T1) — F* has no core float.

Tests: `tests/proof.test.ts` (metadata, per-language round-trip
IR-hash stability, cross-language, every T2 class above, T1 bridges),
`tests/megacook-proof-hw.test.ts` (named tactics, literal match).
Formal neighbours TLA+/Alloy/SMT-LIB/K/Why3/SPARK/Frama-C:
docs/FORMAL-HW-CHAIN.md.

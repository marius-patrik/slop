# slop ADR-03 — Verification tiers V0–V4, differential traces, Quint scope, Postgres/PGlite/ledger, loss algebra

Status: **Proposed — pre-build design only. Nothing built, nothing
authorized by this document.** Slice scope is V0–V2 + PGlite/ledger +
loss reports; V3 (Quint), V4 (proof), Postgres-server mode, brainless
and hybrid sync are specified here so the slice does not foreclose
them, and are explicitly **not** slice deliverables.

Sources: `forge-improved-design-2026-12-27.md` §1.1, §1.3, §6, §7, §9
(items 1, 3, 5), §10 spikes F3/F4/F6/F7;
`framework-universal-transpiler-design-2026-12-27.md` §1.2 (T0/T1/T2),
§7.2 (planner), §11 (tests at definition), §13 (evidence);
`slop-vertical-slice-plan-2026-12-27.md` §1 items 5, 7, 8, §2, §7.
Where this file sharpens those docs it says so; where it would
contradict them, those docs win until Patrik ratifies otherwise.

## 0. How to read this file

Seven ADRs, one file, because they share one claim/evidence grammar:

| ADR | Decision | Slice? |
|---|---|---|
| 03.0 V0 | Static tier: types/effects/guards/loss/preset conformance, refusal as error | yes, always |
| 03.1 V1 | Definition-site examples/properties/contracts, seeded, shrinking | yes, always |
| 03.2 V2 | Differential trace conformance is the translation/parity guarantee | yes, always for transforms |
| 03.3 V3 | Quint only over DSL-declared finite abstractions, protocol invariants only | **no** — spike F4 |
| 03.4 V4 | Proof hooks (SMT/refinement) for named core definitions only | **no** — rare/deferred |
| 03.5 Storage | Postgres canonical, PGlite embedded same-DDL, ledger sync; SQLite export-only | PGlite+ledger yes; server/brainless no |
| 03.6 Loss | Loss reports form a composition algebra; planner optimizes over it | yes (reports); planner lexicographic order yes, path search minimal |

### 0.1 Shared grammar (normative for all seven)

**Claim.** A verification claim is never a property of an app. It is a
tuple, and every field is load-bearing:

```
claim := (definition_id, target, tier, evidence_hash, input_hashes, pins)
target := surface(gui|tui|cli|mcp|api) | backend(ts|python|rust|wasm|…)
        | seam(kind, peer) | store(postgres|pglite|file-ledger) | model(quint)
input_hashes := L1 hash of definition + preset pins + schema hash
pins := toolchain/preset/adapter versions+hashes (fw.lock equivalent)
```

Display form is tier + evidence summary, never a bare ✓:

```
create:      V2 (traces 1000, surfaces gui/cli/tui/mcp agree, seed 42)
slugify:     V2 (traces 10000, python→ts agree, seed 7)
summarize:   V0 (foreign seam, effects declared; body unverified)
selected∈…:  V1 (property 1000 seqs)        ← not V3, and says so
legacy.eval: refused (T2, loss §03.6)       ← refusal is a result, not a failure to report
anything:    unverified                      ← visible state, counts against readiness
```

**Staleness.** A claim is valid only while its `input_hashes` and
`pins` match the current tree. Any definition edit, preset upgrade,
adapter bump, or schema change demotes affected claims to
`unverified (stale: <what changed>)` until re-run. Stale-green is the
exact failure this system exists to prevent (INV-5).

**Tier prerequisites.** V1 requires V0. V2 requires V0 and, for
definitions with definition-site tests, V1 (traces are generated
partly from those tests; a definition whose own tests fail has no
meaningful oracle). V3 requires V0 plus a declared abstraction
(§03.3) and the V2 replay harness for counterexamples — V3 without
replay is not claimable. V4 requires V0 and a named scope (§03.4).
Tiers are not a ladder to climb for prestige: V2 on the real code is
worth more than V3 on an abstraction of it, and the report must not
sort or badge them as if higher number = better.

**Evidence record.** Every tier run appends one record (append-only,
supersede-never-overwrite, hash-bound before any status moves):

```jsonc
{ "kind": "evidence", "schema_version": 1,
  "claim": { /* tuple above */ },
  "run": { "tool": "slop verify", "seed": 42, "started": "…", // timestamps live here, never in IR
           "mode": "live" /* live|mock; mock never satisfies a live gate */ },
  "counts": { "executed": 1000, "skipped": 0, "refused": 1 },
  "result": "pass" /* pass|fail|refused|unverified */,
  "counterexample_ref": null /* content hash, when fail */ }
```

Rules inherited, not re-decided here: 0 executed = fail; skips
enumerated, skip ≠ pass; mock stamped, never live; secrets never in
evidence, traces, or logs (payload hashes, not payloads, where a
value could be sensitive).

**Invariants referenced:** INV-1 no silent semantic loss; INV-3 no
ambient authority; INV-4 no dead parameters; INV-5 no status without
evidence; INV-6 refuse before approximate; INV-7 one canonical store
per data kind; INV-8 human/agent parity. (FORGE §2.)

---

## ADR-03.0 — V0: static verification is the always-on floor

### Context

Every other tier costs time or trust. Something must be true of
*every* definition at load/compile time, cheaply enough to run on
every keystroke-save, or "declare once" degenerates into "declare
once, break everywhere." FORGE §6 assigns types, effects, guards,
loss reports, and preset conformance to V0. The slice (§1.7) requires
V0 at load with refusal fixtures. Open until now: exactly which
checks are V0 (vs V1 runtime), and what a V0 failure looks like.

### Decision

V0 is **purely static**: no definition body executes, no store is
touched, no seam is called. Given L1+L2 (definitions, types,
effects/guards) and preset tables, V0 checks, per definition:

1. **Well-formedness** — L1 schema-valid, canonical hash computable,
   unknown node/construct = error naming it (fail closed, never
   silent skip). DSL⇄L1 round-trip hash-equal (F1) is a V0 property
   of the toolchain, checked by its own fixtures.
2. **Types** — params/returns/fields against the one schema type
   system; annotations (`@len`, `@primary`, …) are schema and are
   checked here once, then projected (validation, DDL constraint,
   form field, CLI flag, MCP schema) — never re-implemented per
   surface.
3. **Effects** — every action/query declares `! { … }` (pure =
   `! {}`, enforced). Inference *checks* the declaration against the
   body/preset effect map; it never invents one. Unmapped/unknown
   call = must-declare error. Effect rows compose across calls and
   seams minus declared attenuation; a callee may not exceed its
   caller's granted row.
4. **Guards / exposure legality** — surface × effects × guard →
   allowed / redacted / refused, with reason, computed in L2.
   Exposure is derived, not assumed (INV-3). (Default exposure
   policy remains Patrik's open tap, FORGE §11.2; V0 computes
   legality under whichever policy is configured and reports it.)
5. **Loss reports** — every transform/projection in the plan carries
   a loss report per §03.6; a missing report is a V0 error, as is a
   `refused` verdict on a path the plan nevertheless selects.
6. **Preset conformance** — preset tables complete (semantics
   section mandatory: overflow, division, truthiness, null, string
   indexing, float, sort stability, timezone — undeclared = preset
   invalid); mapping entries carry tier + loss note; preset pins
   match the lockfile. Planner permissions follow conformance level
   P0–P3 (transpiler §7A.5): V0 refuses a transform the preset's
   level does not permit.
7. **Dead-parameter / dead-surface check (INV-4)** — declared
   parameter, override, keybinding, or exposure entry that cannot
   affect any observable output = error naming it. Unknown override
   path = error. This is V0, not a lint: it runs at load.
8. **Contract well-formedness** — `requires`/`ensures`/invariants
   parse in the contract AST subset and type-check against the
   definition's signature (including `old(…)` only where a prior
   state exists). Whether they *hold* is V1/V3/V4; whether they are
   *meaningful* is V0.

**Failure form.** V0 failure is a refusal, not a warning: load/plan
aborts for the affected definition with `(definition, construct,
span, reason, escape)` where escape is the honest alternative when
one exists ("keep native, stitch via sidecar", "declare effect",
"remove dead override"). Warnings exist only for things that are
explicitly non-semantic (formatting); anything semantic that V0
cannot verify is an error or an `unverified` claim, never a warning
that scrolls past.

**Counter fixtures are V0's test suite.** Invalid programs that must
be refused (dead param, unknown override, undeclared effect,
`eval`-lift, unabstracted V3 request) are fixtures; refusal quality
— right construct named, usable escape offered — is tested like
correctness (F7). A V0 that accepts a counter fixture has failed,
even if all valid programs pass.

### Alternatives considered

- **Runtime-only checking (contracts/effects at call time).**
  Rejected as the *only* line: exposure legality and loss must be
  known before a surface is generated or an MCP tool is advertised.
  Runtime checks remain as V1/defense-in-depth, not as substitute.
- **Full static proof for everything (V4 everywhere).** Rejected:
  undecidable in general (Rice), and pretending otherwise is the
  Gemini claim FORGE §1.1 kills. V0 proves well-formedness and
  authority bounds, not behavior.
- **Warnings for loss/dead params.** Rejected: silent-ish loss and
  dead knobs are Patrik's documented recurring bug classes; a
  warning is how they ship.

### Consequences

- (+) Every surface/backend/seam decision downstream can assume
  typed, effect-bounded, loss-declared input. V1/V2 generators get
  schemas they can trust.
- (+) Refusal is cheap and early; the demo-able moment ("dead knob
  refused live", "eval refused") is a V0 artifact.
- (−) Preset authoring cost rises: semantics section + tier/loss per
  mapping entry are mandatory. Accepted — mapping tables are the
  product (transpiler §7A.1).
- (−) Effect declarations are authoring friction on every action.
  Mitigated by inference-as-check with a suggested row in the error,
  never auto-applied silently.

### Compliance / slice scope

Slice: V0 at load for Counter + SnippetVault; fixtures
`refuse-dead-param.slop`, unknown-override, `refuse-eval.py` (the
last is lift-side V0). Acceptance: `slop verify` shows V0 line per
definition; planted dead knob and eval both refused with reasons.
Kill criterion (F2/F7): any silent default, dead parameter
undetected, or construct silently approximated.

### Open questions

- Effect granularity (`db.write:snippets` vs row-level) — slice uses
  store-level; finer is additive.
- Whether guard *identity* (auth) exists in slice: no (no auth,
  single-operator, slice §2); V0 still computes exposure legality
  with guard = `none` declared, so adding auth later is a policy
  change, not a redesign.

---

## ADR-03.1 — V1: definition-site tests, properties, contracts

### Context

Types say a definition is well-formed; nothing yet says it does what
its author meant. Tests in a separate graveyard drift from
definitions and don't travel across transforms. FORGE §6 / transpiler
§11 put examples, properties, and contracts *at the definition*,
extracted into L1 test IR, so a transform that breaks a definition's
own tests does not ship.

### Decision

V1 executes, per definition, against the **interpreter reference**
(and, where a backend/seam exists, the same tests are re-run there
under V2 — §03.2):

1. **Examples** — `test name { expect … }` authored at the
   definition. Deterministic, exact assertions.
2. **Properties** — `property name { forall x: T => P }` with values
   generated from the schema (types + annotation constraints +
   boundary values: empty, min/max length, zero, negative, unicode
   edge cases per preset semantics). Generator is **seeded**; seed
   is recorded in evidence and printed in the tier line. Slice
   default 1,000 cases per property; count is a parameter, and the
   *executed* count is what gets reported, never the requested one.
3. **Contracts** — `requires` checked on entry, `ensures` on exit,
   entity invariants on every state transition, in dev/CI. Contract
   violation is a definition bug or a caller bug and is reported as
   such (which side), never swallowed into a generic error.
   Release-mode contract sampling/elision is a later, explicit,
   per-definition decision; slice checks always.
4. **Stateful sequences** — properties over action sequences
   (random select/delete/inc/reset…) against a fresh store, with
   invariants asserted after every step. This is V1's answer to
   `selected ∈ list ∨ null` before anyone reaches for Quint.

**Shrinking.** A failing property/sequence is shrunk to a minimal
counterexample (smallest inputs / shortest sequence that still
fails) before reporting. An unshrunk 1,000-step failure is a bug in
the verifier, not a result. The shrunk case is emitted as a
regression fixture (example test) the author can accept into the
definition; once accepted it runs forever as V1 and joins the V2
trace corpus (§03.2).

**Honesty bounds.** V1 proves behavior *on generated + authored
cases*. Generator bias is real: schema-generated values cluster
where the schema is detailed. Mitigations, in order: boundary
values mandatory in the generator; recorded traces (V2 corpus) feed
real shapes back; coverage of definition branches is reported when
measurable and its absence is stated, not implied. V1 never
upgrades a claim's wording beyond "cases executed: N, seed: S."

### Alternatives considered

- **Separate test files per surface/backend.** Rejected: parity
  becomes discipline instead of structure; tests don't travel with
  transforms (transpiler §11).
- **Unseeded / wall-clock-seeded fuzzing.** Rejected: irreproducible
  failure = unactionable failure. Seed in evidence, always.
- **Contracts as documentation only.** Rejected: unchecked
  `ensures` is a comment with better syntax.

### Consequences

- (+) Definition carries its own oracle seed; V2 trace generation
  and lift verification reuse it.
- (+) Bug → shrunk fixture → permanent regression, mechanically.
- (−) Interpreter must be trustworthy enough to be the V1 reference;
  interpreter bugs masquerade as definition bugs. Mitigation: V2
  cross-checks interpreter against backends/original code, and
  interpreter itself is fixture-tested (counter fixtures, round-trip).
- (−) 1k cases × every property can still be slow in aggregate;
  `verify --affected` (definition graph) selects touched definitions
  + dependents. 0 executed = fail, per §0.1.

### Compliance / slice scope

Slice: Counter `test inc`, `property never_negative`; SnippetVault
definition tests + property; contracts runtime-checked on all four
surfaces (invariant violation impossible via any surface — tested,
slice §7). Acceptance line: `inc: V1 (examples 1, property 1000,
seed …)`. Kill criterion: property failure reported without a
shrunk, replayable counterexample.

### Open questions

- Generator quality for recursive/relational schemas (foreign keys,
  uniqueness) — slice schemas are flat; relational generation is a
  named later spike, not assumed.
- Contract language growth (quantifiers over stores) — only as V0
  can type-check and V1 can execute it; no aspirational syntax.

---

## ADR-03.2 — V2: differential trace conformance is the workhorse

### Context

The load-bearing claims of slop are agreement claims: same action,
four surfaces; Python function, TypeScript emission; interpreter,
backend; client, server. FORGE §1.1: translation equivalence is
undecidable in general, Quint checks a model rather than code, and
trace conformance "is the only part that touches reality." Gemini
had trace replay as an afterthought (fuzzing); this ADR promotes it
to the guarantee and specifies it tightly enough to be falsifiable
(spike F3).

### Decision

**A trace** is a schema-typed, replayable record of observable
behavior — nothing internal, nothing unobservable:

```jsonc
{ "trace_version": 1, "definition": "snippet.create", "seed": 42,
  "pre_state": { /* store snapshot or its canonical hash + seed data ref */ },
  "steps": [ { "call": "create", "args": { "title": "…", "lang": "Rust", "code": "…" },
               "expect": { "result": { "ok": "id:1" },        // ids normalized, see below
                           "error_kind": null,
                           "state_delta": [ /* ledger event kinds + entity diffs */ ],
                           "effects_observed": ["db.write:snippets", "log"] } } ],
  "source": "generated" /* generated|recorded|regression|counterexample */ }
```

**Observable** means: result value or typed error kind, state delta
(entity diffs + ledger event kinds/payloads), effects observed, and
— for view definitions — the semantic view tree / a11y tree, not
pixels. Timings, memory addresses, iteration order of unordered
structures, and generated ids/timestamps are **normalized** by
declared rules (ids → positional `id:n` by creation order;
timestamps → monotonic placeholders unless the definition's contract
is about the value; floats → exact bit equality for T0, or a
declared tolerance recorded in the loss report — never an implicit
epsilon). Normalization rules are part of the trace format version;
changing them invalidates prior V2 claims (§0.1 staleness).

**Oracles, in order of authority per claim kind:**

| Claim | Oracle (reference) | Challengers |
|---|---|---|
| Surface parity | interpreter executing L1 directly | GUI action path, CLI, TUI, MCP |
| Backend emission | interpreter | each emitted backend (TS, Python, later Rust/WASM) |
| Lift/translation | **original legacy code**, unmodified | emitted target code |
| Seam stitching | definition-site tests + contract | seam peer across the boundary |
| Store modes | Postgres semantics (canonical, §03.5) | PGlite, file-ledger fallback |
| Model (V3) | real engine via replay | Quint counterexample trace |

Mutual agreement is not correctness: four surfaces can agree on a
wrong answer. That is why V2 requires V1 (definition's own tests
anchor intent) and why lift claims use the original code as oracle,
not the interpreter's opinion of it. The tier line must name the
oracle: `slugify: V2 (traces 10000, oracle python-original, ts agrees)`.

**Trace sources**, all schema-typed, all entering one corpus:

1. **Generated** — from schema + definition tests, seeded, including
   boundary and invalid inputs (error-kind agreement is behavior:
   both sides must refuse the same inputs with the same typed error).
   Stateful generation produces action *sequences*, not just calls.
2. **Recorded** — production/dev traces, redacted (secrets and
   personal payloads replaced by typed placeholders that preserve
   shape), accumulated as an asset (FORGE §9.3). The ledger (§03.5)
   is the raw material; recording is opt-in per app and labelled.
3. **Regression** — every bug, every shrunk V1 failure, every V2
   divergence becomes a permanent corpus fixture automatically.
   Verification improves with use; corpus size is reported.
4. **Counterexample** — planted-divergence fixtures
   (`diverge-planted.ts`) prove the harness can catch disagreement.
   A V2 harness that has never caught a planted divergence is
   unverified itself.

**Execution and verdict.** Same trace, same pre-state, run against
oracle and each challenger in isolation (fresh store per run).
Divergence at any step = fail, reported as the **minimal
counterexample**: shortest step-prefix, shrunk args, first differing
observable field, oracle value vs challenger value. Transform/parity
claim is refused until resolved, or explicitly downgraded with a
loss note (§03.6 waiver) — never silently re-run until green.
Flaky/nondeterministic definitions must declare nondeterminism in
L1 (effect or annotation); undeclared nondeterminism surfacing as
intermittent divergence is a definition bug, and re-running to pass
is prohibited by the evidence rules (all runs recorded, not just
the green one).

**Counts and thresholds.** Slice acceptance: 1,000 traces surface
parity (Counter/SnippetVault, 4 surfaces), 10,000 traces
Python→TS on `legacy.py` pure helpers, planted divergence caught
with minimal counterexample (slice §7, F3). These numbers are
*evidence size*, reported as executed counts — not a proof
threshold. No count, however large, licenses the word "proven" or
"identical"; the licensed wording is "agree observably on N traces,
seed S, oracle O." CI default is minutes-scale; trace count is a
parameter with the executed count in evidence (§0.1).

**What V2 does not cover**, stated so nobody over-claims: inputs
outside the generator's distribution, concurrency interleavings
(that is V3's one job, §03.3), performance equivalence, and
behavior of T2/native bodies beyond their seam contract (their
internals are the peer language's problem; the seam observables
are V2's).

### Alternatives considered

- **Quint/model-checking as the translation guarantee.** Rejected
  (FORGE §1.1): checks an abstraction, not the code; abstraction
  choice is the whole problem and would be hidden.
- **Snapshot/golden-output testing only.** Rejected as sole
  mechanism: goldens encode current behavior including bugs, and
  don't generate the invalid/boundary inputs where surfaces drift.
  Snapshots remain evidence for views, under V2's semantic-tree
  comparison.
- **Property tests per backend independently (no shared traces).**
  Rejected: independent generators can each pass while disagreeing
  with each other. Shared trace = shared question.
- **Formal equivalence for T0 core.** Deferred to V4 for named
  definitions (§03.4); T0-by-construction + V2 is the practical
  guarantee meanwhile.

### Consequences

- (+) Falsifiable, achievable, stronger in practice than a model of
  an abstraction nobody validated (FORGE §6). This is the maturita
  sentence: "differential traces prove observable agreement" —
  with "prove" immediately tier-labelled in defense (slice §8).
- (+) One harness serves parity, translation, store-mode, seam, and
  V3-counterexample replay. Build it once, honestly.
- (−) Corpus and normalization rules become maintained artifacts;
  sloppy normalization (over-normalizing real differences) creates
  false green. Mitigation: normalization changes are versioned and
  invalidate claims; planted-divergence fixture must differ in a
  field normalization could plausibly hide.
- (−) Trace execution cost scales with surfaces × backends; bounded
  by `--affected` selection and count parameters, reported honestly.

### Compliance / slice scope

Slice: `verify/v2-traces.ts`, surfaces-parity test, lift-emit V2
test, planted divergence fixture. Acceptance: tier lines with real
counts; divergence counterexample minimal and replayable by hand.
Kill criterion (F3): divergence missed, or counterexample unusable.

### Open questions

- Recorded-trace redaction rules beyond slice (no production data in
  slice; corpus = generated + regression only, labelled as such).
- View-tree comparison granularity for GUI vs TUI degradation —
  declared degradation (§03.6 loss kind `surface-degradation`) is
  excluded from comparison *by declaration*, listed in the report,
  never silently skipped.

---

## ADR-03.3 — V3: Quint scoped to declared abstractions and protocol invariants

### Context

Quint/TLA+ model-checks finite-state abstractions someone wrote —
not programs with strings, lists, timestamps, and a database.
Auto-abstraction is either unsound (false green) or over-approximate
(false alarms), and model ≡ implementation needs a separate bridge.
FORGE §1.1/§6 demotes Quint from headline to one opt-in tier. This
ADR fixes its scope so it is used where it genuinely wins and
refused where it would lie. **Not in slice** (slice §2); spike F4
gates any adoption.

### Decision

**Scope — V3 is for concurrency/protocol invariants only.** In
scope, when the spike passes: factory job queue (claim/lease/
complete, SKIP LOCKED discipline), ledger append + outbox/inbox
apply (idempotence, no lost action, no double-apply), seam
cancellation/timeout races, brainless offline-outbox sync, and
selection-style invariants under concurrent mutation
(`selected ∈ list ∨ null` with delete-while-selected interleavings).
Out of scope, refused: CRUD field validation (V0/V1), translation
equivalence (V2), arithmetic/string/data correctness (V1/V2/V4),
performance, and any entity whose state cannot be finitely
abstracted without discarding the property being checked.

**Abstraction is declared in the DSL, by a human/agent author, in
the open:**

```forge
abstract SnippetVault for model_check {
  bound list <= 3
  ids in {a, b, c}
  title as enum(A, B, Other)     // data abstracted away, explicitly
  actors <= 2                    // concurrency bound, explicitly
  invariant selected in list or selected == null
}
```

Rules: unbounded or unabstracted entity = **V3 refused** (V0 error,
with the missing bounds named). The Quint module is an L3 artifact:
generated from L1 + abstraction, inspectable, hash-bound to both;
hand-editing it is detected like any generated file. Bounds are
part of the claim: `vault.selection: V3 (quint, list<=3, actors<=2,
states N)` — a V3 claim without its bounds displayed is a lie by
omission.

**Honesty contract (all four required for a V3 claim):**

1. **Vacuity checks.** The model must exhibit a reachable witness
   for each action and a state where the invariant is non-trivially
   engaged; an invariant that holds because nothing can happen is
   reported as vacuous, not verified.
2. **Counterexample replay.** Every Quint counterexample trace is
   replayed against the real engine through the V2 harness.
   Replays-and-fails = code bug. Does-not-replay = model/abstraction
   bug. Decided by replay, not argument (FORGE §6). A counterexample
   that cannot be replayed (abstraction too lossy to concretize)
   downgrades the claim to `unverified (counterexample not
   concretizable)` until the abstraction is refined.
3. **Abstraction soundness is the author's declared responsibility**,
   recorded in the abstraction block (what was abstracted away and
   why the invariant does not depend on it). The toolchain checks
   form (finite, bounded, typed); it does not and cannot check that
   the abstraction is faithful. The tier line's bounds display is
   how a reader audits that judgment.
4. **Liveness/fairness** claims require explicit fairness
   assumptions in the abstraction block; safety-only is the
   default. Unstated fairness = V3 refused for liveness properties.

**Cost discipline.** V3 is opt-in per entity/action, minutes–hours,
never in the edit loop, never blocking V0–V2 claims. State-space
size is estimated/reported before a long run; explosion is a result
("abstraction too big: N states at bound B"), prompting tighter
bounds, not a hang.

### Alternatives considered

- **"Compiles to Quint, proves identical" (Gemini).** Rejected,
  FORGE §1.1 in full.
- **No model checking at all.** Rejected as the end state: protocol
  interleavings are exactly where V1 sequences and V2 traces sample
  sparsely and bugs hide. Kept as the *slice* state, with F4 as the
  gate.
- **TLA+ directly instead of Quint.** Deferred: Quint's
  TypeScript-adjacent tooling and trace format (ITF) fit the
  replay-into-V2 requirement; the ADR is about scope, and swapping
  the checker later does not change the honesty contract.
- **Auto-abstraction from schema.** Rejected: hides the one choice
  that determines whether the result means anything.

### Consequences

- (+) Model checking where it earns its keep; nowhere it lies.
- (+) Counterexamples become V2 regression fixtures, so V3 work
  compounds into the corpus even when the model was wrong.
- (−) Abstraction authoring is skilled, per-protocol work; expect
  few, high-value models (queue, ledger, seam cancel), not coverage.
- (−) Two artifacts (L1 + abstraction) can drift; mitigated by
  hash-binding and staleness demotion (§0.1).

### Compliance / slice scope

Slice: **none** — no Quint, no abstraction syntax in the grammar
(slice §1.1 grammar is frozen; adding `abstract` later is a grammar
extension with its own fixtures). Roadmap spike F4: factory queue
protocol abstraction model-checked, counterexample replays on
engine. Kill criterion: abstraction cost > value, or replay
inconclusive. Open tap for Patrik (FORGE §11.4): V3 in scope for
factory protocol invariants (rec: yes, scoped) vs defer entirely —
this ADR assumes the rec; deferring changes nothing in the slice.

---

## ADR-03.4 — V4: proof hooks for named core definitions only

### Context

Some small, pure, load-bearing definitions (canonicalization,
hash-chain step, loss-algebra composition itself, planner ordering)
could in principle be proven for all inputs in scope via SMT /
refinement types. FORGE §6 lists V4 as expensive/rare. Without a
scope rule, "proof hooks" becomes either vaporware or a sinkhole.

### Decision

V4 is **opt-in per named definition**, never a project-wide goal and
never a release gate. Eligible: T0 pure definitions with a contract
statable in the solver's fragment, small enough that the proof
artifact is reviewable. The claim names solver, version pin, scope
fragment, and proof-artifact hash: `canonicalize: V4 (smt, solver@pin,
fragment: …)`. Solver timeout/unknown = `unverified`, never pass,
never silently retried into a different claim. Trusted base is
stated: solver correctness + encoding of L1 semantics into the
fragment are assumptions, listed in the evidence record; an encoding
bug is indistinguishable from a proof, so encodings are fixture-
tested against V2 traces (proven definition must still pass V2 —
V4 supplements, never replaces, observable agreement).

### Alternatives considered

- **Proof-carrying everything / dependent-type core.** Rejected:
  authoring cost and undecidability; contradicts refuse-before-
  approximate pragmatism.
- **No V4 tier at all.** Rejected: naming the tier now prevents V3
  or V2 claims from being inflated to fill the gap, and gives the
  few core definitions a honest home later.

### Consequences / slice scope

Slice: none. No solver dependency, no syntax. First candidates when
reopened: ledger hash-chain append step, loss composition
associativity (§03.6 — currently a fixture-tested algebraic claim,
labelled V1/V2, not V4, until actually proven).

---

## ADR-03.5 — Storage: Postgres canonical, PGlite embedded, ledger sync

### Context

Patrik decided: Postgres canonical, files for wiki (D3); Dockflow
stack is embedded Postgres; factory design assumes Postgres
17/PGlite, SKIP LOCKED queue, hash-chained ledger. Gemini's
SQLite + CRDT-everything contradicts the decision and buys
multi-writer convergence a single-operator system does not need, at
the cost of query power, constraints, and truthful ordering
(FORGE §1.3). Slice needs a store tomorrow that does not foreclose
server mode.

### Decision

**One data model, three physical modes** (mode is a build/run
parameter, `storage.mode`, resolved explicitly, shown in
`explain` — never ambient):

| Mode | Store | When |
|---|---|---|
| `postgres` | Postgres server, canonical | full/server, factory, multi-process |
| `embedded` | PGlite in-process, same DDL subset | full/offline single binary — **slice default** |
| `brainless` | no DB; versioned RPC to a server | thin TUI/CLI client (deferred, §7.3 FORGE) |
| `hybrid` | embedded + ledger sync to server | offline-capable with server truth (deferred) |

SQLite is **export/interchange and disposable cache only**, labelled
non-canonical in UI/CLI wherever it appears. It is never a mode.
CRDTs are per-field-type opt-ins declared in schema (`counter`,
`lww`) where semantics are truly commutative; never the default
store, never whole-entity merge.

**Schema → DDL.** Entity schema generates Postgres DDL + migrations.
Migrations are reviewed diff files, never hand-edited (hash-detected;
hand-edit = V0 error with regenerate escape). Annotations project
once: `@len` → CHECK, `@primary`/unique → constraint, `@index` →
index, invariant that is row-local → CHECK where expressible,
otherwise kernel-enforced and the loss report says which (§03.6
kind `constraint-not-in-ddl`). Postgres-server mode runs the same
DDL the slice generates; slice does not run a server, and claims
must say so (`store: V2 (pglite; postgres-server not run)`).

**PGlite divergence is a fixture, not a hope (F6).** PGlite runs a
DDL/SQL subset; every construct the generator emits is either in the
tested-common subset or listed as a divergence with a conformance
fixture (same trace against both stores under V2's store-mode
oracle row, §03.2). Known-shape divergences to fixture when server
mode lands: concurrency primitives (SKIP LOCKED is server/queue
territory; embedded is single-writer and must say so), extensions,
collation/ordering, timestamp/timezone handling. Until server mode
runs, divergence list is generated from the DDL actually emitted —
not speculated.

**Ledger.** Every state-changing action appends, **in the same
transaction as the entity write**, one hash-chained event:

```jsonc
{ "seq": 1042, "prev_hash": "…", "hash": "…",        // hash over canonical event bytes incl. prev_hash
  "definition": "snippet.create", "actor": "gui|cli|mcp|…",
  "args_hash": "…", "delta": { /* entity diff / created id */ },
  "supersedes": null,        // seq this event supersedes, or null
  "idempotency_key": "…",    // client-supplied; re-apply is a no-op
  "schema_hash": "…" }       // schema the event was written under
```

Rules: append-only; corrections **supersede**, never overwrite or
delete (never-lose-data). Entity tables are the queryable
materialization; the ledger is the history/sync source of truth.
If they ever disagree, that is a bug to surface with both versions
kept — rebuild-from-ledger is a tested operation (replay events →
materialization hash-equal), which is what makes the claim
checkable rather than aspirational. Chain verification (`prev_hash`
linkage + recomputed hashes) is part of `slop verify` and slice
acceptance. Secrets never enter ledger payloads (hashes/refs only).

**Sync (hybrid/brainless, deferred but specified).** Sync =
ledger replication: outbox (local events awaiting server) / inbox
(server events to apply), idempotent apply by `idempotency_key` +
`seq` ordering per origin, schema-hash handshake on connect
(mismatch = explicit upgrade/refuse, never silent drift).
Conflicts are **competing claims surfaced for resolution**, both
kept — no silent merge, no last-writer-wins except on fields
declared `lww` in schema. Offline actions queue in the outbox with
a per-action declared conflict policy; an action with no declared
policy is refused offline rather than queued hopefully. Brainless
client caches are projections (INV-7), labelled as such, rebuildable
from server/ledger.

**Slice fallback.** If PGlite install/platform fails at the 30-min
smoke gate: JSON-file ledger store behind the same store interface,
labelled non-canonical in UI/CLI, DDL still generated and shown.
The fallback implements the same ledger semantics (hash chain,
supersede, idempotency) so V2 store traces still mean something;
it does not implement SQL, and no claim may imply it does. Fallback
decision, if taken, is written down at the gate (slice §6).

### Alternatives considered

- **SQLite canonical + CRDT sync (Gemini).** Rejected above;
  contradicts D3 and factory design.
- **Files/JSON as canonical store.** Rejected: no constraints, no
  query power, ordering/concurrency reinvented badly. Files remain
  canonical for wiki/text (INV-7), and the slice fallback is
  explicitly non-canonical.
- **Event-sourcing only, no materialized tables.** Rejected:
  queries/search need indexes and constraints; materialization +
  tested rebuild gets both.
- **Hand-written migrations.** Rejected: schema is declared once;
  hand-edited DDL is drift. Reviewed generated diffs keep human
  judgment where it matters.

### Consequences

- (+) Embedded→server is a mode change with same DDL, not a rewrite;
  maturita answer to "why not SQLite" is a decision with a mechanism
  (slice §8).
- (+) Ledger doubles as audit, sync transport, V2 recorded-trace raw
  material, and rebuild source. One mechanism, four jobs — each
  labelled, none conflated.
- (−) PGlite is a dependency with install/platform risk; mitigated
  by smoke gate + honest fallback, not by pretending.
- (−) Ledger grows forever; compaction/snapshotting (checkpoint +
  archived prefix, chain anchored at checkpoint hash) is a named
  later design, not slice scope. Never-delete applies to history,
  not to refusing to design compaction.
- (−) Single-writer embedded mode limits concurrent surfaces to one
  process owning the store; slice surfaces share the kernel process
  or go through it — stated, not discovered.

### Compliance / slice scope

Slice: PGlite store, generated DDL + migration diff shown, ledger
hash-chain verifies, invariant violation impossible via any surface
(tested), rebuild-from-ledger check. Acceptance per slice §7.
Kill criteria: F6 semantic divergence unfixtured (when server mode
lands); F5 silent drift or lost action (brainless, later).

### Open questions

- Postgres version pin for server mode (factory says 17; slice pins
  PGlite version in lockfile and reports it).
- Backup/restore story per mode (server: standard Postgres tooling;
  embedded: data-dir copy + ledger export) — specify before any
  real data lives in it.
- Ledger payload retention vs privacy (redaction/supersede for
  personal data) — supersede-not-delete needs a redaction rule
  before recorded traces or real snippets accumulate.

---

## ADR-03.6 — Loss-report algebra

### Context

INV-1: no silent semantic loss; every transform is exact / bridged
(shims listed) / refused (constructs listed), no fourth state.
FORGE §9.1 claims loss reports *compose* and the planner optimizes
over them. Until the algebra is written down, "compose" is a vibe
and multi-step transforms (Python → L1 → TS; preset upgrade;
surface degradation) have no honest aggregate claim. This ADR is
that algebra. It is a design claim, fixture-tested at V1/V2; it is
not V4-proven until §03.4 is ever exercised on it.

### Decision

**Report shape.** One report per (definition, transform step); an
aggregate report per plan is the composition (§ below), never a
fresh opinion:

```jsonc
{ "definition": "legacy.slugify", "step": "lift:python→L1",
  "verdict": "exact",                  // exact | bridged | refused
  "entries": [
    { "construct": "str.lower", "span": "legacy.py:12:5",
      "kind": "semantic-mapping",      // enumerated vocabulary, below
      "tier": "T0",                    // T0 exact | T1 bridged | T2 native-only
      "shim": null,                    // shim id+version when bridged
      "cost": { "seams": 0, "runtime": "none" },
      "provenance": "preset fw/python@pin node_map:str.lower",
      "escape": null } ],              // honest alternative when refused
  "waiver": null }                     // see Waivers; null unless explicit
```

**Enumerated loss kinds** (extensible only by versioned addition;
unknown kind = V0 error): `semantic-mapping` (construct mapped,
semantics note attached), `semantic-difference` (overflow /
division / truthiness / null / ordering / float / timezone mismatch
between presets, conversion node inserted or refused),
`shim-required`, `seam-required`, `refused-construct`,
`surface-degradation` (view node lowered with declared loss, e.g.
canvas→TUI data view), `constraint-not-in-ddl` (§03.5),
`effect-widening` (target requires broader effect row than source
declared — always at least `bridged`, usually refused),
`precision-loss`, `ordering-loss`, `cancellation-loss` (seam cannot
propagate cancel), `diagnostic-loss` (emitted code not
diagnostic-clean in target LSP, diagnostics listed).

**Verdict lattice.** `exact < bridged < refused`. A step's verdict
is the join (maximum) of its entries' tiers mapped
T0→exact, T1→bridged, T2→refused. `unverified` is **not** a verdict:
it is a claim state (§0.1) meaning no report/evidence exists. A
transform with no loss report is not "exact by default"; it is
unverified and V0 refuses to plan it (§03.0 item 5).

**Composition.** For steps A→B then B→C, report(A→C) :=
compose(report(A→B), report(B→C)) where:

1. **Verdict** = join of step verdicts. Composition is monotonic:
   adding a step can never improve a verdict. `exact ∘ exact =
   exact`; anything ∘ refused = refused.
2. **Entries** = union, provenance preserved per entry (which step,
   which preset entry). Refusal reasons are never dropped, merged
   away, or summarized into vagueness; a refused construct in step 1
   is still named, with its original span, in the aggregate.
3. **Shims** = union deduplicated by (shim id, version); same shim
   required by two steps is listed once with both provenances.
   Different versions of one shim in one plan = V0 error (resolve
   pins first), not a silent pick.
4. **Costs** add: seam count sums; runtime weight sums in its
   declared unit class (never converted across classes by fiat).
   Costs are compared, not totalled into a single magic number.
5. **Identity**: the empty/exact report is the identity element;
   composing with it changes nothing. Composition is associative
   on verdicts and entry sets — fixture-tested with generated
   report triples (V1), since planner path search depends on it.
6. **Per-definition aggregation**: a plan over many definitions
   aggregates per definition first. One refused definition does not
   poison exact siblings (partial transform is real: pure helpers
   lift, `eval` fn refuses, result is a stitched system), but the
   *plan* verdict is the join, and the report lists the split —
   "7 exact, 1 bridged, 1 refused (named)" — never just the join.

**Planner objective** (transpiler §7.2, made lexicographic so
"best path" is a computation): minimize, in order —
(1) refused definition count, (2) worst verdict, (3) shim cost,
(4) seam count, (5) runtime weight. Ties broken deterministically
(same inputs → same plan bytes, Win/Linux; planner determinism is
fuzz-tested). Refusal is a first-class plan outcome with reasons +
alternatives; a plan that routes around a refusal via a seam must
show the seam in its cost, not hide it. Slice planner is minimal
(single known path per demo transform); the objective and report
composition still apply, so slice reports are already in final form.

**Diffing.** Preset/adapter upgrade = gated diff: conformance
re-run, loss reports re-composed across the workspace, and the
*diff of reports* (verdict changes, new/removed entries, shim
version changes) is the review artifact, with rollback pointer.
A verdict worsening on upgrade blocks until accepted explicitly;
improving verdicts still show, because a mapping that suddenly
claims exactness deserves the same scrutiny.

**Waivers.** The only way a refused/bridged result ships against
its verdict: explicit waiver recorded in the report —
`{by, reason, scope: definition+step, expires: condition/date}` —
displayed wherever the claim is displayed
(`slugify: V2, bridged (waiver: …)`), and expiring waivers demote
the claim to unverified. Waivers never edit entries or verdicts;
they annotate acceptance. No waiver exists by default, and none is
inferred from "it worked in the demo."

**Worked examples.**

- `legacy.py` helpers (word count, slugify, clamp): lift exact,
  emit TS exact → composed exact; V2 10k traces is the evidence
  that exactness claim is observable, not just declared.
- `eval`-using fn: lift refused (`refused-construct`, T2, span,
  escape: sidecar seam with declared effects). Any plan containing
  its transform is refused; plan containing it *as a seam* is
  bridged with `seam-required` + effect row — different plan,
  different report, both honest.
- SnippetVault GUI→TUI: view lowering bridged
  (`surface-degradation`: editor → text field), actions exact.
  Aggregate says exactly that; parity traces (§03.2) exclude the
  declared degradation by declaration, listed.
- Python int → TS number: `semantic-difference` (overflow/
  precision) → bridged with conversion/range-check shim, or refused
  if the definition's contract needs unbounded ints. Never exact
  by assumption.

### Alternatives considered

- **Single score / percentage fidelity.** Rejected: collapses
  refusal reasons into a number nobody can act on; invites
  threshold gaming ("94% translated").
- **Free-text loss notes.** Rejected: not composable, not diffable,
  not planner-consumable. Prose lives in `escape`/reason fields,
  structure carries the algebra.
- **Verdict only, no entries.** Rejected: "bridged" without which
  shim, which construct, whose provenance, is marketing.
- **Pair presets bypassing L1 with their own loss claims.**
  Rejected unless L1-path equivalence fixtures prove identical
  composed report (transpiler §7A.4) — algebra must have one
  semantics.

### Consequences

- (+) Multi-step and upgrade claims become mechanical; planner,
  diff, and demo all read the same artifact.
- (+) Refusal backlog aggregates by construct × frequency × tier
  unlock (FORGE §9.6): preset improvement is generated from real
  loss entries, ranked, not vibes.
- (−) Every mapping entry must carry tier/kind/provenance — preset
  authoring cost, again accepted as the product.
- (−) Entry union can grow large on big transforms; report rendering
  groups by kind/construct with counts, full entries always
  available (`explain`), never truncated in the stored report.

### Compliance / slice scope

Slice: `polyglot/loss.ts` report type + composition + rendering;
lift/emit/surface reports in final shape; eval refusal report read
aloud in demo (slice §8). Fixtures: composition monotonicity,
identity, associativity on generated triples; refused-entry
preservation across composition; shim dedup/version-conflict.
Kill criterion (F7): any construct silently approximated — i.e. any
transform whose behavior differs without a corresponding entry.

---

## 8. Cross-cutting consequences and non-goals

- **Claim display is a surface.** `slop verify`, GUI, MCP tool
  descriptions, and README/MATURITA numbers all render from the
  same claim tuples (§0.1). Hand-written tier claims in docs are
  drift; generated or checked against evidence.
- **Nothing here authorizes build order changes.** App/Dockflow
  first, framework later (ratified order) is untouched; slop slice
  is Patrik's maturita-scoped exception, gated by his go.
- **Non-goals restated:** no "proves identical," no Quint in slice,
  no SQLite canonical, no CRDT default, no auth/multi-user claims,
  no performance-equivalence claims from V2, no proof claims from
  V1–V3. Each absence is labelled in output, not just in this doc.

## 9. Decision summary for ratification

| # | Decision | Rec / status |
|---|---|---|
| 03.0 | V0 static floor incl. dead-param + loss-report presence as errors | adopt for slice |
| 03.1 | V1 definition-site, seeded, shrinking, counts reported | adopt for slice |
| 03.2 | V2 differential traces, oracle named, minimal counterexample, no "proven" wording | adopt for slice |
| 03.3 | V3 Quint protocol-only, declared abstraction, replay contract | adopt as scope; build deferred to F4; Patrik tap FORGE §11.4 |
| 03.4 | V4 named-definition proof hooks only | adopt as scope; no build |
| 03.5 | Postgres/PGlite/ledger modes; SQLite export-only; file-ledger fallback labelled | adopt; server/brainless/hybrid deferred |
| 03.6 | Loss algebra: lattice, composition, lexicographic planner, waivers | adopt for slice reports |

Ratifying this file ratifies verification/storage *scope and
grammar* only. It does not ratify name/CLI, exposure default,
grammar extensions (`abstract`), preset catalogue, or any build
beyond the slice Patrik separately authorizes.

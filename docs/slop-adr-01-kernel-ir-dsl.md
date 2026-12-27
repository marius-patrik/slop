# slop ADR-01 — kernel, IR layers/hash, DSL syntax

Status: **proposed, pre-build. Nothing built or authorized by this doc.**
Date: 2026-12-27. Scope: the decisions that must be frozen before the
one-day vertical slice, in a form that survives the later framework.

Sources (only inputs):
- `forge-improved-design-2026-12-27.md` (FORGE improved: L0–L3 IR,
  INV-1..INV-10, V0–V4, F1–F8 spikes)
- `framework-universal-transpiler-design-2026-12-27.md` (universal
  transpiler: T0/T1/T2, presets §7A, seams, Rust toolchain §14)
- `slop-vertical-slice-plan-2026-12-27.md` (slop slice: Bun+TS tomorrow,
  frozen DSL subset, Counter + SnippetVault, cut order)

Standing constraints inherited, not re-decided here: app/Dockflow first,
framework later not dead; Postgres canonical (PGlite embedded), SQLite
export-only; no silent semantic loss (INV-1); no uninspectable IR
(INV-2); no ambient authority (INV-3); no dead parameters (INV-4);
evidence before status, tier-labelled claims (INV-5); stitch before
transform, interpret before compile, refuse before approximate (INV-6);
eject always possible (INV-10); Patrik's live view is UI acceptance.

Three ADRs. Each: context / options / decision / consequences /
alternatives rejected / evidence needed. A decision without its
evidence gate passing is a hypothesis, and must be labelled as such
in README/MATURITA/defense — never as a result.

---

## ADR-01.1 Kernel language: TypeScript now, Rust later

### Context

The two design docs specify a Rust kernel: one binary, deterministic,
no runtime dependency (framework §2, §14: "Bun/Node rejected for core";
forge §2: "FORGE kernel (Rust, one binary)"). The slice plan specifies
the opposite for tomorrow: Bun + TypeScript, because the binding
constraint is one-day reliability and iteration speed, with "kernel-in-
Rust is later phase, IR is language-neutral so no throwaway"
(slop §3). Both cannot be the first build. The question is not
"which language is better" but "which order, and what makes the first
implementation non-throwaway".

Load-bearing facts: Patrik's stack is TS/Bun/React 19; GUI surface is
DOM/React tomorrow and Rune is pre-release/pinned/Windows-unverified,
so a Rust kernel tomorrow buys no GUI; PGlite and the MCP SDK are
JS-native, so a Rust kernel tomorrow means FFI/sidecar friction at
exactly the two riskiest integrations; Rust compile latency fights the
interpret-dev hot loop unless the interpreter is built first anyway
(framework §12, §16). Conversely, TS as the *permanent* kernel
contradicts the single-binary multicall deployment (forge §7.1),
brainless `<2MB` client, and deterministic/offline toolchain goals.

### Options

| # | Option | For | Against |
|---|---|---|---|
| A | Rust kernel from day one | Final architecture immediately; single binary; no migration | One-day slice almost certainly fails; PGlite/MCP/Rune friction; interpreter + parser + surfaces in Rust in one day is scope fantasy; maturita artifact at risk |
| B | **TS kernel now, Rust kernel later, L1 JSON as the contract between them** | Slice buildable tomorrow; fastest iteration; JS-native PGlite/MCP; IR/fixtures/tests carry over; Rust migration is a differential-tested port, not a rewrite of semantics | Two kernels to keep honest during transition; TS semantic leaks (below) can poison L1 if not policed; migration may never happen if not gated |
| C | TS kernel permanently | One codebase forever; Dockflow-adjacent | No single binary; runtime dependency; brainless/offline/determinism goals unmet; contradicts both design docs |
| D | Rust kernel + TS surfaces via sidecar from day one | Rust core early, JS where JS is needed | Seam contract designed under time pressure becomes permanent; two runtimes on day one; debugging split across the seam during the demo build |
| E | Python kernel (lift demo is Python anyway) | `ast` lift is native | Weakest typing for IR work; no GUI story; throwaway guaranteed |

### Decision

**Option B.** Tomorrow's kernel is Bun + TypeScript, single package,
interpreter only (no codegen for app logic). The Rust kernel is a
later phase, entered through a spike gate, not a date. The contract
that makes TS non-throwaway is not the TS code — it is, in order:

1. **L1 canonical JSON** (ADR-01.2) — the only kernel-to-kernel
   interface. Rust kernel consumes/produces byte-identical L1.
2. **Golden fixture corpus** — `.slop` sources, their L1 JSON, hashes,
   expansion diffs, refusal fixtures, V2 trace corpora. Fixtures are
   language-neutral files in the repo; both kernels must pass them.
3. **Interpreter semantics as spec** — guards/effects/contracts/ledger
   behavior defined by definition-site tests + traces, not by "what
   the TS code happens to do". Where TS behavior is unspecified by
   tests, it is unspecified, period; the Rust port may not be blamed
   for diverging from an untested accident, and the TS kernel may not
   claim it as semantics.
4. **CLI surface** — `slop <app> <action> --json`, `verify|ir|explain|
   expand|eject`, stable exit codes. Same commands, same JSON shapes,
   whichever kernel is underneath.

Anti-leak rules for the TS kernel (violating any = L1 contamination,
treated as a bug, not a style issue):

- No TS/JS semantics in L1: no `undefined` distinct from null/absent
  (one absent representation, ADR-01.2), no `number` for schema `int`
  beyond safe-integer range (range-checked, `bigint`/string encoding
  declared), no JS `Date` (datetime is a schema type with explicit
  timezone), no prototype/Map iteration order dependence (canonical
  ordering everywhere), no float formatting leaking into hashes.
- Kernel internals may use TS freely; anything crossing into L1,
  ledger events, seam payloads, or emitted code must be schema-typed.
- No Node/Bun-only behavior in definition semantics (fs, env, cwd are
  effects in `ctx`, never ambient — INV-3).

Migration trigger (Rust kernel work starts when any two hold, and
Patrik reopens framework build): slice thesis proven with evidence;
a deployment need TS cannot meet (single binary, brainless client,
offline toolchain); interpreter performance measured insufficient on a
real app (not speculated); Rune adapter spike (S6/F-adjacent) passes
on Windows + Mac. Migration method: Rust kernel built beside TS,
differential V2 traces TS-reference vs Rust until agreement, TS kernel
retired only after fixture + trace parity — never a flag-day rewrite.
GUI DOM adapter may remain TS permanently; that is a surface adapter,
not the kernel, and adapters are replaceable by design (forge §5.3).

### Consequences

Positive: slice is buildable in a day; demo risk concentrated in
thesis clauses, not toolchain friction; every artifact produced
tomorrow (L1, fixtures, traces, eject output) is an input to the Rust
phase; maturita story is honest ("TS reference kernel, Rust kernel
gated behind parity evidence").

Negative / costs accepted: two-kernel parity burden during transition;
TS kernel must be written with un-TS discipline at the L1 boundary;
single-binary/brainless modes are roadmap, not demo; if the Rust phase
never triggers, slop remains a Bun tool — acceptable for the slice,
not for the framework claim, and must be said so plainly.

Risks: TS convenience quietly becoming semantics (mitigated by
anti-leak rules + fixtures); "later" becoming "never" (mitigated by
written trigger + spike F-list in roadmap); performance claims made
without measurement (forbidden: interpreter speed is a named
limitation, slop §8).

### Alternatives rejected

- **A (Rust day one)** — rejected for the slice, retained as the
  target. Revisit only via the migration trigger above.
- **C (TS permanent)** — rejected as framework end-state; would need
  Patrik to explicitly kill single-binary/brainless goals.
- **D (Rust+TS sidecar day one)** — rejected: designs the hardest seam
  under the worst time pressure. Seam contracts come from the design
  docs (§6.2 framework) when stitching phase starts, not tomorrow.
- **E (Python kernel)** — rejected outright; Python is a lift source
  and sidecar language, not the kernel.
- **Codegen-first TS kernel** (emit TS app code instead of
  interpreting) — rejected for tomorrow: interpret-dev first (INV-6),
  codegen is the eject path and later compile-release path; divergence
  between interpreter and codegen is a CI failure class we do not need
  on day one beyond eject-builds-standalone.

### Evidence needed

Before claiming "TS kernel is non-throwaway / Rust-ready":
- [ ] L1 golden fixtures exist as files, generated once, diff-clean on
      re-generation (deterministic bytes; Win/Linux if available,
      else labelled single-platform).
- [ ] Anti-leak checks: fixture with int > 2^53, absent vs null field,
      datetime with timezone, unordered map input — L1 output shows
      declared encodings, hash stable.
- [ ] Interpreter semantics covered by definition-site tests +
      surface-parity V2 traces (GUI/CLI/TUI/MCP agree); untested
      behavior listed as unspecified in README limitations.
- [ ] Ejected app builds/runs without slop (INV-10/F8 slice) — proves
      kernel is a ratchet, not a lock-in, in either language.
- Later, for the Rust claim itself: Rust kernel passes the same
  fixture corpus + V2 trace agreement vs TS reference; until then
  "Rust kernel" is roadmap language only, tier `unverified`.

---

## ADR-01.2 IR layers and hashing

### Context

Forge §1.2 kills Gemini's "homoiconic, no hidden IR": textual DSL-as-IR
fails schema evolution, performance, and provenance. Forge §3 +
framework §3 converge on layered IR: L0 syntax, L1 semantic, L2
effect/capability/guard, L3 target. The slice needs a subset of this
that still proves the thesis clause "one canonical IR (L1 JSON,
hash-equal to DSL view)" (slop §0) in one day, without painting the
full design into a corner. Two tensions must be resolved explicitly,
because both design docs state them loosely:

1. **Hash-equal vs provenance.** INV-2: DSL view ≡ JSON view,
   hash-equal, provenance on every node. Framework §3.2: `ir_hash`
   over semantic content *excluding source location*. If span/origin
   are inside the hashed bytes, moving a definition one line changes
   its hash and DSL⇄L1 round-trip breaks; if they are outside, "hash-
   equal" needs a precise meaning.
2. **L2 as layer vs field.** Forge models L2 as its own layer;
   its own L1 example embeds `effects`/`guard` in the definition.
   Slice has one interpreter checking effects at runtime — a separate
   L2 artifact tomorrow would be ceremony; no L2 concept at all would
   lose exposure legality (surface × effects × guard).

### Options

| # | Option | For | Against |
|---|---|---|---|
| A | DSL text is the IR (homoiconic) | No second format; "no hidden IR" slogan | Provenance dies on expansion; rename breaks stored IR; reparse cost; ambiguity (forge §1.2) |
| B | **L0/L1/L2/L3 layers; L1 canonical JSON is truth; DSL is one round-tripping authoring syntax** | Inspectable + diffable + hashable; provenance attachable; renderer/language-free core; matches both design docs | More schemas to version; canonicalization must be specified exactly or hashes lie |
| C | Binary IR only (e.g. MessagePack/protobuf) | Fast, compact | Uninspectable — violates INV-2; diff/review impossible; maturita demo loses its best visual |
| D | Single mega-IR (syntax+semantics+effects+target in one schema) | One schema | Leaks language and renderer semantics (framework §3.5); every adapter change churns the core |
| E | L1 only, no L0/L2/L3 concepts even on paper | Smallest tomorrow | Diagnostics/spans, exposure legality, and target degradation become ad-hoc; later layers retrofitted painfully |

### Decision

**Option B, with slice subset:** tomorrow implements L1 fully, L0 as
parser AST with spans (not a stored format), L2 as computed analysis
over L1 (not a stored artifact), L3 as generated-and-discarded
(DDL, MCP schemas, CLI flags, view trees). Layer definitions:

- **L0 — syntax.** Per-language CST/AST, spans, trivia/comments.
  Tomorrow: hand-written parser's AST for the DSL; Python `ast` for
  lift. Never stored as truth, never crosses a seam. Purpose:
  diagnostics, round-trip printing, rename identity later.
- **L1 — semantic (the core, the contract).** Definitions only; files
  are containers. Kinds tomorrow: `entity`, `action`, `query`, `view`,
  `app` (preset application), `foreign` action, `test`, `property`.
  Later kinds (`component`, `function`, `schema`, `store`, `workflow`,
  `plugin`, `prd` per framework §3.2) are added by schema version,
  fail-closed on unknown kinds. Each definition: stable package-
  qualified `def` id (never a path), `kind`, params/returns in schema
  types, `effects`, `guard`, `contracts`, `tests`, body as T0 core-
  calculus tree *or* native/foreign reference with signature+effects+
  contracts (native bodies are first-class, forge §3.2), `origin`
  provenance, per-target `tier` (T0/T1/T2). T0 core tomorrow is the
  narrow subset the slice exercises (records, lists/maps, optionals,
  pattern match/if, arithmetic with declared overflow, string ops,
  typed errors, no exceptions); anything outside is T1 shim or T2
  refusal+seam, never silent approximation (INV-1).
- **L2 — effect/capability/guard analysis.** Derived from L1
  `effects`/`guard` + call graph: effect rows compose across calls
  (minus attenuation), exposure legality computed per surface
  (allowed / redacted / refused, with reason). Tomorrow: computed at
  load, shown by `slop explain`, enforced by interpreter at runtime.
  Not stored; recomputed deterministically. Declared-vs-inferred
  mismatch is an error, not a warning (framework §3.3); tomorrow
  inference is shallow (direct calls + foreign declarations) and
  labelled as such.
- **L3 — target IRs.** Per-backend, disposable, regenerated
  deterministically, hash-checked against L1: Postgres DDL, MCP tool
  JSON Schema, CLI flag schema, DOM/TUI view trees, emitted TS/Python
  ASTs, Quint module (later, V3 opt-in only). L3 disagreeing with L1
  is a backend bug by definition.

**Canonical form + hashing (normative, the part that must not drift):**

- Canonical JSON: UTF-8, sorted keys (code-point order), LF, no
  insignificant whitespace in hashed bytes, no timestamps/host data/
  absolute paths, numbers in one declared encoding per schema type
  (int exact, decimal as string, float only where schema declares
  precision), one absent representation (`null` for optional-absent;
  missing key = schema error, not a second absent).
- `schema_version` on every L1 document; migrations versioned with
  aliases; unknown kind/field = fail closed.
- **Two hashes, named distinctly, never conflated:**
  - `semantic_hash` = sha256 over canonical L1 *excluding* `origin`
    (preset/layer/span) and excluding test *results*/evidence.
    Includes: def id, kind, signature, effects, guard, contracts,
    body, tests, tier. This is definition identity: moving code,
    reformatting, or re-expanding from a different preset layer does
    not change it; changing behavior, effects, or contracts does.
  - `artifact_hash` = sha256 over canonical L1 *including* `origin`
    and expansion provenance. This is build/provenance identity:
    detects hand-edited generated output (INV-7), preset upgrade
    drift, and expansion changes. Schema-hash handshake (forge §9.7)
    uses `artifact_hash` of the exposed schema.
- "DSL view ≡ JSON view, hash-equal" (INV-2) means precisely:
  `parse(print(L1))` yields L1 with equal `semantic_hash`, and
  `slop ir show` (DSL form) / `slop ir json` (canonical form) are both
  generated from the same L1 tree. It does **not** mean DSL text bytes
  hash to the JSON bytes. Printer output is canonical DSL (one
  formatting); author formatting/comments live in L0 and are not
  preserved through L1 — stated limitation, not hidden loss: comments
  attached to definitions may be carried as a `doc` field (included
  in `artifact_hash`, excluded from `semantic_hash`) if the slice
  implements it; if not, listed under limitations.
- Expansion provenance: every preset-generated node carries
  `origin {preset, layer, span}`; expansion is recorded and reversible
  (`expand --diff` tomorrow, `--undo` later); overrides address
  parameter paths, unknown path = error, dead override = INV-4 error.
- Ledger events and evidence records reference definitions by
  `semantic_hash` + def id; evidence binds before status moves
  (INV-5). Binary cache of L1 is allowed later as optimization only,
  hash-verified against canonical JSON, never a source of truth.

### Consequences

Positive: one truth (L1) with two inspectable views; identity stable
under refactoring (semantic) while drift is still detectable
(artifact); Rust kernel, TSX/Rust/Python frontends, Rune/DOM/ratatui
adapters all attach at defined layers without core churn; loss reports
and tiers have a home (per-definition, per-target); demo can show
`ir show`/`ir json`/`ir hash`/`expand --diff` live.

Negative / costs accepted: canonicalization spec is load-bearing and
must be fixtured before features pile on; two-hash distinction must be
explained every time (defense Q&A prep); L2-as-analysis means exposure
decisions are recomputed, so `explain` output must be deterministic
or it becomes a liar; schema evolution needs migration discipline from
version 1, not "later".

Risks: hash instability across platforms (key ordering, number
encoding, line endings) — mitigated by canonical rules + fixtures +
fuzz round-trip; provenance bloat making L1 unreadable — mitigated by
`ir show` defaulting to DSL view, JSON on demand; T0 core creep
(every convenience added to core calculus weakens exactness) —
mitigated by refusal fixtures: outside subset = T2 + loss report.

### Alternatives rejected

- **A (DSL-as-IR)** — rejected per forge §1.2; slogan replaced by
  "no *uninspectable* IR".
- **C (binary-only)** — rejected; binary cache later, JSON truth always.
- **D (mega-IR)** — rejected per framework §3.5.
- **E (L1 only, no layer concepts)** — rejected; slice implements a
  subset but names all four layers so later work extends, not replaces.
- **Single hash including origin** — rejected: breaks identity under
  moves/re-expansion, makes round-trip claim false.
- **Hash excluding effects/contracts** ("body-only identity") —
  rejected: two definitions differing only in authority must not be
  identical (INV-3); exposure and ledger bind to the full semantics.
- **Content-addressed def ids** (id = hash) — rejected for tomorrow:
  human/agent-readable stable ids + hash pair give both; revisit if
  registry scale demands it.

### Evidence needed

- [ ] Round-trip: Counter + SnippetVault DSL→L1→DSL→L1, `semantic_hash`
      equal both hops; printer idempotent (print∘parse∘print = print).
- [ ] Canonical determinism: same L1 built twice (and, if available,
      on a second OS) → byte-identical canonical JSON + hashes;
      fuzz canonical serialization round-trip.
- [ ] Hash semantics fixtures: move definition / reformat / change
      preset layer → `semantic_hash` unchanged, `artifact_hash`
      changes; change effect row or contract → both change;
      hand-edit generated L3/DDL → detected by hash.
- [ ] Provenance completeness: every node in expanded SnippetVault
      has `origin`; `expand --diff` readable; planted dead override
      and unknown override path refused (F2 slice).
- [ ] Fail-closed fixtures: unknown kind, unknown field, missing key
      vs `null`, int out of declared range → refusal with reason,
      never coercion.
- [ ] L2 determinism: `explain` twice → identical effective
      parameters/provenance/dead-parameter report.
- Claim wording until above pass: "L1 canonical JSON with two-hash
  identity, round-trip *designed*, evidence pending" — tier
  `unverified`, not V-anything.

---

## ADR-01.3 DSL syntax: one narrow authoring syntax, preset-defined

### Context

Three authoring stories compete in the sources. Framework: TSX
declarative DSL subset + Rust functions, decided earlier, first
instance not boundary (§4). Forge: a dedicated Forge DSL as *one*
authoring syntax, preset-defined, TSX/Rust equal citizens (§4), open
decision §11.3. Slice: a `.slop` DSL subset, hand-written recursive
descent ~600 lines, grammar frozen, no macro system, TSX explicitly
NOT tomorrow (slop §1.1, §2). Tomorrow needs exactly one syntax that
can express entity/action/query/view/app-preset/foreign/test/property
with effects and contracts, round-trip to L1 (ADR-01.2), and be
defensible as "why own DSL?" at maturita. It must not foreclose
TSX/Rust/Python frontends later: per preset system (§7A), a language
is data mapping to L1, so the DSL is itself a preset (`fw/slop-dsl`
equivalent), not kernel-privileged syntax.

### Options

| # | Option | For | Against |
|---|---|---|---|
| A | **Narrow `.slop` DSL tomorrow; TSX/Rust/Python as equal frontends later via presets** | Grammar frozen to slice needs; effects/contracts/annotations first-class, not encoded in host-language idioms; round-trip printer tractable; demo-readable | New syntax to learn/defend; parser+printer+diagnostics are ours to maintain; risk of growing into a general language by accretion |
| B | TSX DSL subset tomorrow (decided app-phase direction) | No new syntax for components; Patrik fluency; Oxc parser exists | Actions/effects/contracts/entities have no natural TSX spelling; Oxc integration in TS kernel day one; view-only syntax leaves half the slice homeless; subset enforcement = refusal machinery on a big grammar |
| C | JSON/YAML authoring (L1 written by hand) | Zero parser; trivially canonical | Unreadable at demo scale; no spans/diagnostics worth having; annotations/effects become nested-map soup; "declare once" claim dies visually |
| D | Embedded DSL in TS (builder API / decorators) | No parser; TS tooling free | Semantics = TS evaluation order + closures; round-trip to L1 lossy; provenance/dead-parameter checks fight the host language; eject story muddled |
| E | Lisp-like homoiconic syntax | Trivial parse/print; macro power | Rejected with DSL-as-IR (ADR-01.2 A); alien authoring feel for Patrik; macro system is scope creep with a flag on it |
| F | TOML/`.df`-style config syntax for everything | Familiar; `.df` exists as draft | Config syntax cannot express bodies/contracts/tests; `.df` syntax itself undecided (framework §10/§17); conflates parameters with definitions |

### Decision

**Option A.** Tomorrow's authoring syntax is the frozen `.slop` subset
below. It is a preset over L1 semantics: grammar + node_map to L1 +
refusals; kernel knows L1, not `.slop` text. TSX and Rust frontends
remain equal-citizen future presets lowering to the same L1; choosing
`.slop` first is a sequencing decision, not a hierarchy.

Frozen grammar (normative for the slice; anything outside = refusal
fixture, not a feature request during build day):

- Declarations: `entity Name { field: type @annotations…
  invariant expr }`, `action name(params) -> type ! { effects }
  requires expr ensures expr { body }`, `query` (same shape, read-only
  effect subset enforced), `view Name { state … layout split(…) { … }
  keymap { … } }` (semantic list/form/split only, never renderer
  widgets), `app Name = Preset<T> { param.path = value … }`,
  `foreign action name(params) -> type via sidecar("python")
  ! { effects } timeout … cancel …`, `test name { expect … }`,
  `property name { forall x: type => expr }`.
- Types: schema types only (`int`, `string`, `text`, `bool`, `enum(…)`,
  `datetime`, `list<T>`, `T?`, `Result<T, E>`, `Id<T>` tomorrow;
  full schema type system framework §8.1 later). No host-language
  types leak into signatures.
- Annotations are schema, not comments: `@primary @len(a..b)
  @multiline @default(expr) @index` generate validation, DDL
  constraints, form fields, CLI flags, MCP schema — once. Unknown
  annotation = error.
- Effects mandatory: `! { db.write:snippets, log }`; pure is `! {}`
  and enforced. Inference checks declarations, never invents them.
- Contracts: `requires`/`ensures`/`invariant` in a small expression
  subset (comparison, boolean ops, field access, `.len`, `.trim()`,
  `old(…)`, `result`, `exists(…)` as exercised by demos), parsed to
  AST, runtime-checked tomorrow; static/SMT checking is V4 later.
  Contract strings that don't parse in the subset = load error, never
  stored as opaque text.
- Bodies: T0 core subset only (ADR-01.2). No macros, no user-defined
  syntax, no ambient authority: `now()`, store access, logging are
  `ctx` capabilities gated by declared effects.
- Overrides: parameter paths only (`layout.ratio = [35%, 65%]`);
  unknown path = compile error; dead override = INV-4 error;
  every effective parameter explainable with provenance.
- Lexical: `//` line comments (L0 trivia; see doc-field rule in
  ADR-01.2), identifiers `[A-Za-z_][A-Za-z0-9_]*`, string literals
  with declared escapes, no semicolon requirement invented mid-build —
  printer emits one canonical style and that style is the spec for
  generated DSL. Keywords reserved: the declaration/effect/contract
  words above; using one as identifier = parse error with span.
- Diagnostics: every parse/lower error carries span + construct name +
  tier/refusal reason + seam-or-fix suggestion where one exists
  (framework §5.2 frontend contract, applied to our own DSL first).
- Naming: files `*.slop`, CLI `slop`, preset id recorded in `origin`;
  FORGE/`fw` naming remains an open Patrik decision (forge §11.1) and
  must not leak into grammar keywords.

Explicitly not in the grammar tomorrow (roadmap, each behind spike/
preset conformance): TSX authoring, Rust-function authoring, macros,
generics beyond preset application `Preset<T>` and schema `list<T>`/
`Result<T,E>`/`Id<T>`, modules/imports beyond single-file demos +
preset reference, async syntax beyond foreign timeout/cancel,
styling syntax beyond view parameters (Tailwind-subset is framework
phase), `.df` config syntax (undecided, separate ADR when reopened).

### Consequences

Positive: one syntax expresses the whole thesis (declare → IR →
surfaces → verify → eject) readably in a 7-minute demo; effects/
contracts/annotations are grammar, so V0 checks are structural;
parser is ~600 lines hand-written recursive descent with no dependency
risk; refusal quality is testable because the subset is frozen;
future frontends compete on ergonomics against identical L1.

Negative / costs accepted: Patrik (and defense examiners) must learn a
new syntax — mitigated by smallness and by eject (nobody is trapped);
we own parser/printer/diagnostics quality; every future language
feature request pressures the grammar — mitigated by preset rule:
new syntax = preset change + conformance fixtures + ADR amendment,
never kernel special-casing; TSX-first app-phase direction and
`.slop`-first slice direction must be explained as sequencing, or it
reads as contradiction.

Risks: grammar creep during build day (mitigated: frozen list above,
cut order in slop §6, anything else becomes a refusal fixture);
expression subset too weak for SnippetVault/Counter contracts
(mitigated: demos are the spec — grammar covers exactly what they
exercise, checked before surfaces are built); printer/parser asymmetry
breaking round-trip (mitigated: ADR-01.2 evidence gate, F1 slice).

### Alternatives rejected

- **B (TSX tomorrow)** — rejected for slice sequencing, not on merit;
  remains a future preset and the app-phase component direction.
  Revisit when TSX preset spike is scheduled.
- **C (hand-written JSON/YAML)** — rejected: kills readability,
  diagnostics, and the declare-once demo.
- **D (embedded TS DSL)** — rejected: host-language semantics leak
  into L1, round-trip and provenance become unenforceable.
- **E (homoiconic Lisp)** — rejected with ADR-01.2 option A.
- **F (`.df`/TOML for definitions)** — rejected: parameters ≠
  definitions; `.df` syntax undecided and framework-phase.
- **Macro system / user syntax extensions tomorrow** — rejected:
  provenance and dead-parameter guarantees die first in macro systems;
  preset composition (extends/mixins, §7A.4) is the later, data-level
  answer, with conflict = error, no silent last-wins.
- **Effects optional with inference filling gaps** — rejected:
  inference checks, never invents (forge §4); optional effects =
  ambient authority by default (INV-3 violation).

### Evidence needed

- [ ] Parser/printer round-trip on Counter + SnippetVault +
      refusal fixtures (ADR-01.2 gate; F1 slice).
- [ ] Grammar-freeze audit: every construct in demo `.slop` files is
      in the frozen list; every frozen construct is exercised by a
      demo or a fixture (no dead grammar — INV-4 applied to syntax).
- [ ] Refusal fixtures: unknown annotation, unknown override path,
      dead override, missing `! {…}`, contract outside subset, T2
      construct in body, keyword-as-identifier — each refused with
      span + reason, counted in `slop verify` output.
- [ ] Annotation generation proof: one `@len` constraint visible as
      validation error (GUI+CLI+MCP identically), DDL constraint, and
      MCP JSON Schema — same declaration, three projections.
- [ ] Defense readiness: "why own DSL / why not React+API / is
      translation proven" answers in MATURITA.md match this ADR's
      wording (preset over neutral IR; V2 differential, not proof;
      eject always possible).
- Claim wording until above pass: "DSL subset designed and frozen,
  parser/printer evidence pending."

---

## Cross-cutting: what these three decisions jointly forbid

- Claiming Rust-kernel, Rune, Quint/V3, TSX authoring, or brainless
  mode as slice results. They are roadmap with spikes (F1–F8, S1–S9)
  and kill criteria.
- Any transform without exact/bridged/refused loss report (INV-1),
  any status without tier + evidence (INV-5), any surface with
  hand-written glue bypassing the registry (parity is structural or
  it is not claimed).
- Grammar, L1 schema, or canonicalization changes during build day
  without amending this ADR and re-running its evidence gates.
  Amendments are append-only: supersede, never silently overwrite —
  same rule as the ledger.

## Open items for Patrik (do not block slice prep, block claims)

1. Name: `slop` confirmed for slice; FORGE/`fw` framework naming still
   open (forge §11.1).
2. Exposure default: slice demos declare `expose = […]` explicitly;
   framework default (explicit vs expose-all vs dev-open) undecided
   (forge §11.2, framework §17.2).
3. Doc comments in L1 (`doc` field) tomorrow or limitation-listed?
4. Build authorization itself, repo location/publish gate, GUI
   React-vs-DOM fallback threshold, sidecar stub-vs-local-model
   (slop §10) — unchanged by this ADR.

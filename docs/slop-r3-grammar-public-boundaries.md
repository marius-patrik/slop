# slop round 3 — grammar fixes, public-repo rules, boundaries, maturita arc

Date: 2026-12-27. Status: **decisive proposal for Patrik ratification. Nothing
built, no repo created, no other file edited.**
Inputs: `slop-r2-adversarial-audit.md`, `slop-r2-examples.md` (C-EX register),
`slop-r2-contracts-amendments.md`. Where r2 amendments already decided a shape
(daemon, envelope, exit taxonomy, builtin table, expose defaults), this file
adopts it and closes only what C-EX-01..13 left open. On ratification the
integrator patches contracts/PRD/examples from this file + amendments in one
pass; until then no builder implements from the stale examples.

Committed rung throughout: **L2 = GUI + CLI + MCP. No TUI, no API.**
Any source exposing `tui`/`api` at L2 is a load error
(`SLOP-SURFACE-001`, amendments §8.2), not a degraded app.

---

## 1. C-EX fixes — grammar and schema, decided

### C-EX-01 AppDef / exposure — hand variant, ceiling rule

`AppDef` becomes a discriminated union. No third form in v1.

```text
AppDef = PresetApp | HandApp
PresetApp = { kind:"app", variant:"preset", id, preset:PresetRef,
              type_args:[Type], overrides:{path:Value},
              mcp_destructive_opt_in:[DefId], expands_to:[DefId] }
HandApp   = { kind:"app", variant:"hand", id,
              expose:[Surface],            // the only knob a hand app has
              mcp_destructive_opt_in:[DefId], expands_to:[] }
```

Rules:

- HandApp `expose` is a **ceiling and default** for hand-written
  action/query/view defs in the package: a def with no own `expose` clause
  inherits it exactly; a def with its own clause must be a subset, and a
  strict subset requires `exposure_note` (amendments §8.1). Widening past
  the ceiling = `SLOP-SURFACE-001`. Entity, store, guard defs: exposure
  `[]` always, never inherited.
- PresetApp `expose` override is a ceiling over `expands_to` only
  (amendments §8.1 table stands: view gets `expose ∩ {gui,tui}`, omitted
  entirely if empty; store/entity `[]`). Hand defs beside a preset app
  (e.g. `snippet.summarize`) declare their own exposure, subset-checked
  against the effective app expose, note required if strict.
- DSL syntax, frozen: per-def clause is trailing `expose [cli, gui, mcp]`
  on any action/query/view/foreign declaration. No other position.
- Counter at L2: `app counter { expose = [cli, gui, mcp] }`.
  SnippetVault at L2: override `expose = [cli, gui, mcp]`,
  `mcp_destructive_opt_in = [snippet.delete]`. Adding `tui` later is a
  one-token edit + daemon restart — a demo beat, never pre-claimed.
- CrudApp `expose` default `["cli","gui"]` (amendments §8.1) supersedes
  the examples manifest default `[gui,tui,cli,api,mcp]`. An app that
  forgets the override gets a smaller app, never an unbuilt surface.
- Identity spellings, one rule (audit §7): AppDef id / CLI token is
  kebab-case (`counter`, `snippet-vault`); definition namespace is the
  entity short name (`counter.inc`, `snippet.create`); PascalCase is
  display/file name only (`Counter.slop`, `SnippetVault.slop`).
  `snippet_vault` is dead spelling everywhere.

### C-EX-02 Singleton store, seed, store builtins

```text
StoreDef gains: singleton?:bool (default false), seed?:RecordValue
  singleton:true  => seed REQUIRED, seed must satisfy entity invariant +
                     field constraints at load (else SLOP-TYPE-002, exit 2)
  singleton:false => seed FORBIDDEN in v1 (bulk seeding is data, loaded
                     through actions so ledger/invariants apply)
```

- Singleton row id is the constant `"singleton"`. It is created by the
  daemon on first store init, before any call, as genesis state — **not**
  a ledger event (no actor, no action). `seed_hash` is recorded in store
  meta; rebuild applies seed first, then events. If source seed changes
  against an existing store, daemon start refuses `SLOP-STORE-006`
  naming both hashes — seed never silently overwrites live data.
- Builtins: amendments §9.2 table is normative for collection stores
  (`insert`→generated id, `update(store,id,record)` full record,
  `delete`→bool, `get`→optional, `query(predicate)` insertion order).
  Singleton overloads, typed by the store arg, no other overloads exist:

  | Builtin | Singleton form | Errors |
  |---|---|---|
  | `store.get(s)` | `-> record<E>` (never optional; row always exists) | — |
  | `store.update(s, record<E>)` | `-> record<E>` (the saved row) | constraint → `ValidationError` |
  | `store.insert/delete/query` on singleton | load error `SLOP-TYPE-001` | — |

  Arity mismatch against the store's singleton flag is a load error,
  never a runtime surprise. Counter bodies in examples §1 are then
  conforming as written (with `expose` fixed per C-EX-01).
- `update` takes a **full record**; partial patch does not exist in v1.
  Snippet update therefore read-modify-writes inside the action body and
  must carry `id`+`created` through explicitly — visible in `expand`
  output, which is the point. Record literals missing a non-generated
  field = `SLOP-TYPE-001` at load (closes the §11.1 partial-record hole).
- Insertion order = ledger seq of insert; update does not move; delete
  removes; re-insert is new (amendments §9.2). Search order claim is
  exactly this, never "sorted".

### C-EX-03 Typed errors — `fail` statement + `?` propagation

One construct added, nothing else:

```slop
action create(title: string, ...) -> id<Snippet>
  errors { ValidationError { field: string, message: string } }
{
  if string.trim(title) == "" {
    fail ValidationError { field: "title", message: "title must not be blank" }
  }
  ...
}
```

- `Stmt` gains `fail <Variant> { fields }`. Variant must be declared in
  the def's `errors` clause (or be auto-declared `ValidationError`,
  amendments §3.1). Undeclared variant = `SLOP-TYPE-001` at load.
  `fail` is terminal for the call: transaction rolls back, no ledger
  event, envelope is TypedFailure, exit 1.
- Propagation: `let x = fallible_call()?` unwraps success; on typed
  error it re-fails with the same variant, legal only if the caller's
  `errors` declares that variant with identical field shape. Otherwise
  the caller must `match` on the result value. No implicit widening,
  no error-name aliasing.
- Failure-class taxonomy is amendments §3.1, adopted verbatim:
  guard/constraint/declared/`CoreError` = typed, exit 1;
  `requires`/`ensures`/invariant = diagnostic, exit 3;
  type mismatch at surface = diagnostic, exit 2.
  Consequence for the demo: `counter.inc(by:-5)` is a `requires`
  breach (exit 3, programmer contract), empty snippet title is
  `ValidationError` (exit 1, anticipated outcome). The demo shows both
  and names the distinction — that distinction is a feature, scripted.
- `rejects_empty_title` test then passes as written:
  `core.is_err(snippet.create("", Rust, "x"))` is true, exit-1 universe.
  The examples §2 flag on this test is closed.
- Missing-id behaviour, frozen: `store.get` → `none` (value, not
  error); `store.update` missing id → `CoreError{kind:"not_found"}`;
  `store.delete` missing id → `false`. No def declares a `NotFound`
  variant in the slice; adding one later is a source edit, not a flag.

### C-EX-04 View binding + theme — sources and a real accent field

```text
ViewDef = { state:[StateField], layout:LayoutNode, keymap:[KeyBinding],
            theme?:{ accent:string } }        // accent: ^#[0-9a-f]{6}$
StateField = { name, type, source?:{ def:DefId, args:{param:Expr} } }
LayoutNode text gains: bind = state field name (only legal target)
```

- Binding chain is explicit and total: query/action result → state field
  (via `source`) → layout `bind`. `text(bind: value)` with no state
  field named `value` = load error. Counter view becomes:

  ```slop
  view counter.view {
    state { value: int = counter.get() }
    layout text(bind: value)
    keymap { "+": counter.inc, "r": counter.reset }
  }
  ```

  State-field initializer syntax `name: type = <query call>`; args may
  reference other state fields (search box → `snippet.search(q)`).
  Dependency cycles among state fields = `SLOP-TYPE-001`.
- Refresh rule: after any committed mutation on **any** surface, daemon
  pushes invalidation; GUI re-runs state sources. No polling interval
  parameter, no manual refresh knob in v1. A state source that is an
  action (mutating) = load error; sources are queries/pure only.
- `theme.accent`: hex string, default `"#e5e5e5"` (amendments §8.3),
  observable target `{entity}.view.theme.accent`, now a real field.
  The examples manifest enum (`none/blue/green/amber`) is superseded.
  OLED floor: default is grayscale; accent colours text/border only,
  never a filled badge, and there is no badge parameter. Perturb
  fixture: expand with `theme.accent="#ff0000"`, assert view field
  changed — passes by construction once ViewDef carries the field.
- `layout.ratio` / `keymap.profile` / `theme.accent` carry
  `applies_when:{expose_any:["gui","tui"]}` (amendments §8.3):
  CLI-only app loads with them inapplicable; overriding an inapplicable
  parameter = `SLOP-PARAM-002` dead override. `density` is not a
  parameter anywhere; overriding it = `SLOP-PARAM-001` unknown (C-EX-08).

### C-EX-05 Keymap — closed view-intent set

```text
KeyBinding = { chord:string, target: ActionTarget | IntentTarget }
IntentTarget = { intent: "select.next" | "select.prev" | "form.focus"
                        | "form.submit" | "form.cancel"
                        | "search.focus" | "palette.open" }
```

- Intents are adapter-executed view operations, never actions, never
  ledger events. Closed set in v1; new intent = schema bump.
- Action targets: chord supplies no arguments; every param must have a
  default or the binding is a load error (`counter.inc` binds because
  `by = 1` defaults). Form-mediated actions (create/update) bind via
  `form.submit`, not by chord-to-action with missing params. The
  contracts §11.6 `j -> snippet.list` / `e -> snippet.update` bindings
  are wrong and deleted.
- Profiles, frozen tables (expansion emits them; `explain` shows them):

  | Intent/action | vim | emacs | arrows |
  |---|---|---|---|
  | select.next / prev | `j` / `k` | `C-n` / `C-p` | `Down` / `Up` |
  | form.focus (edit selected) | `e` | `C-e` | `Enter` |
  | form.submit | `C-Enter` | `C-Enter` | `C-Enter` |
  | form.cancel | `Esc` | `C-g` | `Esc` |
  | search.focus | `/` | `C-s` | `C-f` |
  | palette.open | `cmd+k` | `cmd+k` | `cmd+k` |
  | delete selected (action, destructive) | `d` | `C-d` | `Delete` |

  Duplicate chord in one keymap = load error. `keymap.profile` perturb
  fixture asserts the emitted binding table changes — navigation is
  therefore parameter-controlled, and the demo may claim it.
- Degradation declared, not silent: `palette.open` is GUI-only; in a
  future TUI it must appear as a declared loss (`kind:"surface"`) or be
  implemented. Keymap as a whole is inapplicable on cli/mcp
  (C-EX-04 `applies_when`), never dead-by-default.

### C-EX-06 Tests — attachment, isolation, sequencing, forall

```slop
test inc {                          // attaches to counter.inc by name
  expect counter.inc(2) == 2
}
test inc_then_read {                // sequencing is just statements
  let _ = counter.inc(2)
  expect counter.get() == 2
}
property never_negative {
  forall by: int where by > 0
  expect counter.inc(by) >= 0
}
```

- Attachment: `test <name>` where `<name>` resolves to a def in the
  package attaches to it; otherwise it is a package-level test and the
  name must not collide with a def. Both forms legal, resolution rule
  is this sentence.
- Isolation: **fresh isolated store per test/property case**, seeded
  (singleton seed applied, harness clock fixed, ids `id-000001…`).
  Tests never touch the live daemon store or ledger. Test order is
  declaration order and must not matter; a test that passes only after
  another is a bug the isolation exposes, by design.
- Body is a statement block; `expect <bool Expr>` is a statement,
  lowers to assertion with span. Multiple `expect`s allowed; first
  failure stops the test, reports span + values. Evaluation order:
  left-to-right, arguments before call, `and`/`or` short-circuit —
  frozen for all bodies, not just tests.
- `forall x: T where <pure bool Expr>`: constraint is mandatory if the
  property would otherwise quantify over refused inputs; generator
  respects it by construction/rejection with recorded seed. Failure
  reports seed + counterexample, exit 5 (`SLOP-VERIFY-003`).
  Property bodies may sequence mutations then read state (block form
  above); single-expression properties remain legal sugar.
- Test/property defs are in the semantic hash (amendments §6.2) and
  exposure `[]`. Counts in verify output are real executed counts.

### C-EX-07 slugify / word_count — claim downgraded, registry NOT grown

Decision: **no new string builtins in the slice.** The honest claim,
used verbatim in README/demo/defense:

> Subset Python lifts with declared bridges; idiomatic Python using
> `re`, `str.lower`, `split`, `join`, `replace` is bridged where a shim
> exists and refused with a loss report where none does. Nothing is
> silently approximated.

- `legacy.py` as authored in examples §4 (explicit recursion, ASCII
  lower table) is the slice artifact. `lower_ascii`'s 26 branches are
  shown, not hidden: that is the visible price of a closed registry.
- slugify semantics frozen as authored: ASCII letters lowercased,
  digits kept, space/underscore → dash, **every other scalar dropped,
  including Czech diacritics**; dashes not collapsed/trimmed. Trace
  corpus must include diacritic + non-BMP cases proving the drop is
  agreed across Python/IR/TS, and the demo says the diacritic sentence
  out loud before an examiner finds it.
- Bridges stay declared: bigint→int64-checked, exceptions→typed
  errors, recursion-depth guard. "T0 exact" applies to `lower_ascii`
  only; the other helpers are T1 bridged. Any text claiming bare
  "lift T0, emit TS, 10k traces agree" for the whole file is wrong.
- Post-slice candidate, not slice scope: `string.lower` (Unicode
  scalar, locale-free), `string.split`, `string.join` by schema bump
  with trap corpus. Recorded here so the deferral is a decision.

### C-EX-08..13 — closed in one pass

- **C-EX-08** Unknown vs dead: overriding undeclared path
  (`layout.density`) = `SLOP-PARAM-001`; declared-but-unobservable or
  inapplicable-override = `SLOP-PARAM-002`. Demo uses two fixtures:
  unknown override on the real manifest (001) and an independently
  authored fixture preset with a read-but-ignored knob (002).
  Contracts §11.7 corrected accordingly.
- **C-EX-09** Amendments applied, not cited: `list.take`, `clock.now`
  in registry with signatures (amendments §9.2); `compute:local` in
  effect grammar (§7.1); `ai:local` removed from summarize/create
  examples; `created` set via `clock.now()` with `clock` effect.
- **C-EX-10** `layout.ratio` validate = length 2 + each 0..100 + sum
  100, short-circuit `and` (examples §3 predicate adopted).
  `expose` uniqueness/non-emptiness enforced by validator, duplicates
  in authored override = `SLOP-PARAM-005`, never silent dedupe.
  `storage.mode` perturb asserted at expansion/IR level; `postgres`/
  `brainless` expand observably then refuse at build
  `SLOP-STORE-002`. One sentence to that effect goes into contracts
  §3.1 at patch time.
- **C-EX-11** Search semantics ratified as defined in examples §5 /
  amendments §10.5: case-sensitive `string.contains` over `title` or
  `code`, empty query matches all, insertion order, `list.take(…,50)`,
  limit is a body literal + property, not a parameter. No `lang`
  search, no case folding in v1 — stated in README, not discovered.
- **C-EX-12** Surface syntax frozen by this file + examples, as one
  table the parser implements and nothing beyond it:
  declarations `entity/store/action/query/view/app/foreign/test/
  property/guard`; effects trailing `! { … }`; errors clause
  `errors { … }`; `fail` statement; `?` propagation; percent literals
  `[35%, 65%]` lower to `[35, 65]`; enum literals bare (`Rust`);
  `id<Snippet>` type; `//` comments; no package declaration (package =
  AppDef id, namespace per C-EX-01); `old(field)` legal in `ensures`
  only, binds the pre-call value of that field on the singleton row /
  the record being updated, load error elsewhere. Anything not in the
  examples or this file does not parse in v1 — refusal, not guessing.
- **C-EX-13** Eject runtime: **PGlite**, declared third-party
  dependency in `README.eject.md`, same DDL executes embedded. JSON
  file store alternative rejected: shipped DDL must not be decorative.
  Eject loss declared: TUI/MCP emission, ledger history
  (`kind:"data"`); sidecar copied with seam contract; data export is a
  separate explicit operation, never bundled silently.

---

## 2. Public repo — rules before first push

Patrik's public-repo order (2026-12-27) supersedes every
local/private/publish-closed statement in the r1/r2 doc set. It opens
exactly two gates: **create the repo, make it public.** Still closed
until Patrik taps each: registry publish (npm/PyPI/crates), merge from
outside contributors, spend, and any change of license after first push.
Issues/PRs from strangers: enabled by GitHub default on public repos —
decide at creation (recommendation: issues on, PRs accepted but no
merge without Patrik tap; lane ownership governs agent work, not
strangers).

### 2.1 Availability — checked before first push, not after

Not yet checked; this file claims no result. Pre-push checklist, in
order, results recorded in the evidence packet:

1. GitHub: `marius-patrik/slop` free? Existing prominent `slop` repos
   that would confuse search/defense?
2. npm: `slop` taken? (Assume yes until shown otherwise.) Fallback
   scoped name `@marius-patrik/slop` — decide before identifiers
   multiply, not under pressure after.
3. PyPI / crates.io: only if a package publish is ever intended;
   otherwise record "not publishing, name unclaimed" explicitly.
4. Trademark sanity: quick search for `slop` as a software product
   name in EU/US. This is a sanity check, not legal advice; a hit
   escalates to Patrik before push.
5. Fallback qualified name if any check fails: `slop-lang` (repo and
   display), language name in docs stays `slop` only if Patrik taps it.

Rename cost is near zero now and grows with every commit, hash, and
screenshot. That asymmetry is the whole argument for checking first.

### 2.2 License — Patrik decision, options priced

No license = all-rights-reserved by default, which contradicts eject,
adoption, and any community-preset story. One tap before first push:

| Option | What it buys | What it costs |
|---|---|---|
| **MIT (recommended)** | Maximal adoption/eject freedom; ejected apps unencumbered; simplest defense sentence | No patent grant; anyone may commercialize, incl. closed forks |
| Apache-2.0 | MIT-like + explicit patent grant/retaliation; corporate-friendly | Longer text; NOTICE discipline; slightly heavier for a school project |
| AGPL-3.0 | Copyleft: network use triggers source offer; deters closed commercial capture | Deters adoption/eject embedding; ejected-app licensing needs a runtime exception or it infects user apps — real complexity |
| No license / ARR | Total control | Public but unusable by others; contradicts stated eject/adoption claims; examiners may read it as not understanding OSS |

Recommendation: **MIT for the slop repo**, plus one sentence in
`README.eject.md`: ejected code is the app author's, slop runtime
snippets inside it remain MIT with notice retained. If Patrik wants
patent protection over adoption, Apache-2.0 is the only other option
that keeps eject clean. AGPL only if deterring closed forks outranks
adoption — and then the eject exception must be drafted before push,
not after.

Also at creation: `SECURITY.md` (private reporting route or explicit
"no security support, school project" — either is honest, absence is
not), contribution stance in README (see gate note above).

### 2.3 Secret scan — pre-push, not CI-after-push

CI scanning runs after the secret is already public and in history.
Order is therefore:

1. `.gitignore` from commit zero: `.slop-data/` (daemon token, store,
   ledger), `*.local.*` seed files, `.env*`, evidence raw captures.
2. Local scan (gitleaks or equivalent) over the full tree **before
   first commit**, and a pre-push hook running it on every push.
   CI scan remains as second line, never the only line.
3. History is permanent: a secret pushed once is rotated, not just
   deleted. Known live-looking keys in old agent transcripts
   (MEMORY.md) must never enter this repo in any form — no transcript
   excerpts, no "example" configs copied from real setups.
4. Daemon token, `daemon.json`, ledger exports, and store files are
   never committed, including in evidence packets and screenshots.

### 2.4 Seed / evidence privacy — synthetic in repo, real stays local

- Seed data in repo: **synthetic snippets only**, authored for the
  demo, labelled synthetic. Patrik's real snippets load from a
  gitignored local seed through `snippet.create` (ledger + invariants
  apply), never committed, never in screenshots without his tap.
- Evidence packets: commands and hashes yes; absolute machine paths,
  usernames, tokens, real snippet content, school identifiers no.
  Redaction rule is a checklist applied before commit, not eyeballing.
- `MATURITA.md` defense Q&A does **not** ship public before the
  defense. Public repo gets README + honest limitations; defense
  script, beat timings, and Q&A stay in hidden_files until after
  maturita, then may be published as-is. Publishing the script early
  hands examiners the rehearsal instead of the result.
- Recorded fallback demo: decide hosting/size before it lands in git
  history (release asset or external link, not a large binary in the
  repo tree).
- CI is rung-aware from first commit (audit §1/§9): rung declared in
  one machine-readable place, CI/verify/AC read it. A public repo
  must not show red-by-design jobs for unbuilt TUI/Python-emit —
  false red is the mirror of false green.

---

## 3. Boundaries — slop / Dockflow / darkfactory-new

One paragraph, to be mirrored in the other plans at ratification:

> **Dockflow** is the app/dashboard Patrik uses (React/Dockview,
> Percy builds). **slop** is a standalone language slice: own repo
> (public), own registry/daemon/ledger, plain-DOM GUI, proof that
> declare-once → surfaces + loss honesty works. **darkfactory-new**
> is the factory successor: own plan, own substrate, GUI+CLI+TUI+MCP+
> API+DB+workers. **Old DarkFactory** survives archived, untouched;
> it is the maturita paper's subject, not a codebase anyone extends.
> Shared substrate today = shared *concepts* (one registry, ledger,
> claim/evidence, dead-knob refusal), **not shared code**. No shared
> package, schema, or versioning seam exists in the slice; slop's
> contracts are slop's, factory schemas are the factory's. Adoption
> of slop by the factory is a P5+ spike (darkfactory-new §4), not a
> dependency in either direction. "DarkFactory absorption" and
> "factory builds itself with slop" wording is deleted from slop
> docs/demo; the honest sentence is the spike sentence.

Consequences, decided:

- Exposure defaults differ on purpose and the difference is stated,
  not reconciled away: slop L2 GUI+CLI+MCP explicit-expose; factory
  broader surface set with gated writes. Same principle (explicit,
  gated), different rung.
- GUI duplication is accepted for the slice: slop plain-DOM proves
  the language, Dockflow React proves the app. Neither blocks the
  other; neither's design system is the other's problem yet.
- **Priority is Patrik's tap, named plainly:** app/Dockflow first is
  ratified; darkfactory-new claims P0; slop slice claims a day.
  Three firsts is zero firsts. Recommendation: slop slice is a
  timeboxed one-day exception with a hard stop, Dockflow continues
  in parallel under Percy, factory P0 starts after the slice day or
  explicitly displaces it — Patrik picks which, before scaffold.
- **Builder roles at real count (one staffing truth, schedule
  §1):** Percy stays on Dockflow (coordinate-only for Annie)
  unless Patrik explicitly reassigns him, in which case Dockflow
  pauses and that pause is recorded. Slop lanes A–F map onto
  Annie + subagents as two named tracks — Track K (A parser/IR →
  B kernel/store/daemon → C presets) and Track S (D surfaces →
  E polyglot → F verify/eject) — exclusive write scopes per lane,
  integrator = Annie (non-feature). No 4-builder assumption
  anywhere; the 11:15 single-day claim is **withdrawn** (schedule
  §1: prep day + 2 build days, ≈18–20 h). Daemon path
  `src/daemon/` owned by Track K; surfaces import client +
  registry types only, never kernel/store. Sealed-fixture author
  is a subagent that authored no lane code; independence wording
  is **"timing-sealed, same-model"**, never "independent".
  Patrik's booked time: 30-min tap block before the prep day
  (schedule §2.1, incl. critical-path slip choice T4), one
  midpoint live-view block (45 min, real duration), final
  rehearsal — scheduled, not assumed.

---

## 4. Maturita — one arc, not two demos

Decision: **one combined arc, led by the DarkFactory thesis.**
The paper is about DarkFactory; slop is not. Two competing demos in
one slot means neither lands.

Timed beats, 7:00 total (format/dates still unconfirmed in any mined
source — beats are built to be cut, see cut order):

| Time | Beat | Proof shown |
|---|---|---|
| 0:00–0:45 | Thesis claim + what the paper lacked | One sentence each; no slides of architecture |
| 0:45–2:00 | Factory caught its own lie | Claim/evidence: a false-green the system refused, ledger/verify output |
| 2:00–3:30 | Declare once, surfaces agree | Counter live: declare, `inc` via MCP visible in GUI, `inc(by:-5)` refused identically (exit 3), empty-title typed refusal (exit 1) — distinction named |
| 3:30–4:45 | Honest translation | legacy.py: subset lifts bridged, `eval` refuses with loss report, diacritic-drop sentence said out loud |
| 4:45–5:45 | Dead knob + eject | Unknown override refused (001), dead-knob fixture refused (002); ejected Counter builds/runs standalone, loss declared |
| 5:45–7:00 | Limits + roadmap | What is not proven (preset engine, TUI, API, sandbox), spike relation to factory, close |

Rules around the arc:

- **Cut order pre-agreed** (rehearsal cuts from the bottom, never the
  honesty beats): eject live-build → recorded; translation 10k traces
  → loss report only; dead-knob 002 → 001 only. Beats 0:45–3:30 are
  never cut; they are the thesis.
- **Language:** recommend Czech narration (defense at a Czech
  gymnázium), English identifiers/code on screen, name gloss in Czech
  once. Patrik/school confirm; decision recorded before rehearsal,
  slides and script written in the chosen language only.
- **Novelty wording bounded:** "one app preset with data manifest +
  hand-written expansion; preset engine designed, not proven";
  "dead-parameter detector = declared-observable + perturb fixture,
  undecidability acknowledged"; no "reversible expansion" claim
  (diff only). PRD novelty list superseded by this wording.
- **Authorship disclosure, one sentence, said unprompted:**
  framework built with AI agents under Patrik's direction in a
  timeboxed slice, public commit/evidence history available, design
  decisions and defense are his. Exact wording Patrik approves at
  rehearsal; absence of the sentence is the risk, not its content.
- **Fallback:** recorded run of the full arc, captured at final
  rehearsal, playable offline. Live beats have measured durations
  from rehearsal; any beat unmeasured does not go live.
- **Re-rehearsal gate:** one full rehearsal + dependency/machine
  check in the weeks before spring-2027 defense (deps pinned, public
  repo state frozen or re-verified). Tomorrow's rehearsals do not
  cover 2027 drift.
- Public repo supports the arc without leaking it (§2.4): README
  states rung, limits, and how to run; defense script stays private
  until after.

---

## 5. Ratification taps for Patrik — SUPERSEDED list

**SUPERSEDED as a tap list (2026-12-28, r5 §3 fix 1): do not tap from here. The one canonical tap list is `slop-alignment-index.md` §2 (20 taps, build gate = tap 14).** Below is provenance only.

Original five map to canonical taps 8 (grammar), 4 (license +
availability), 2 (priority/Percy), 19 (maturita). Provenance only:

1. Grammar freeze §1 (C-EX-01..13 as decided) — or name the item to flip.
2. License: MIT (recommended) / Apache-2.0 / AGPL-3.0 / ARR.
3. Availability checklist §2.1 run before first push; fallback name ok?
4. Priority: slop slice day vs factory P0 vs Dockflow — which is first
   this week; Percy stays on Dockflow, yes/no.
5. Maturita: single arc as §4, narration language, authorship sentence.

(Superseded numbering.) In canonical terms: nothing scaffolds,
pushes, or merges before canonical tap 14; maturita tap 19 gates
rehearsal scripting, not the build.

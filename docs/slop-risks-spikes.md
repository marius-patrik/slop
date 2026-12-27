# slop — pre-build adversarial risks + falsifying spikes (2026-12-27)

Design only. Nothing built, nothing authorized.
Read: `slop-vertical-slice-plan-2026-12-27.md` (slice),
`forge-improved-design-2026-12-27.md` (FORGE),
`framework-universal-transpiler-design-2026-12-27.md` (transpiler),
`decision-log-2026-12-27.md` (decisions).

Verdict: thesis sentence (slice §0) is defensible. One-day plan as
written is not. It stacks ~6 independently failable systems (new DSL +
IR/provenance + preset expansion + interpreter/store + 4 surfaces +
Python lift/emit + eject) into 10h, with the hardest integration
question — who owns state across processes — never asked. Most likely
outcome is not clean failure; it is a demo that *looks* green because
every surface calls the same in-process function, traces are
author-chosen, and refusals are cherry-picked. That is exactly the
false-green class FORGE INV-5 exists to kill, and exactly what Patrik
rejected in Dash Live. Spikes below are ordered to falsify cheaply,
before sunk cost makes honesty expensive.

---

## 1. Kill risks (ranked)

### R1. Multi-process state ownership is unspecified — parity may be impossible as drawn
GUI server, CLI invocation, MCP stdio server, TUI are separate
processes. Store is embedded PGlite (slice §1.5). Embedded DB in each
process = either separate databases (surfaces diverge; MCP increments
a counter the GUI never sees — the §5 opener fails live), or shared
on-disk files with locking/corruption questions, or an unstated daemon
that owns the store and turns CLI/MCP/TUI into RPC clients. None is
specified. Same hole for hash-chained ledger: concurrent appends from
GUI + MCP need a single writer or a merge rule; "supersede, never
overwrite" is not a concurrency protocol.
This is the #1 risk because it is architectural, not polish, and the
schedule discovers it at 5:30–7:30 (surfaces block), after kernel and
preset are built on the wrong assumption.
Mitigation: decide before hour 0 — one long-lived `slop serve` process
owns store+ledger; GUI/CLI/TUI/MCP are clients (this also prefigures
FORGE brainless mode §7.3 honestly). Or Postgres server mode for demo.
Either changes CLI design (`slop <app> <action>` auto-starts/connects
daemon: lifecycle, stale daemon, schema-hash handshake). Price it in.

### R2. Schedule arithmetic does not close
~4–6k lines incl. tests in ~10h = 400–600 finished, tested lines/hour
sustained across 6 subsystems, with gates, commits, rehearsal in
"buffer". Individual estimates are each optimistic; composition is
worse: parser block (2h) must already know IR shape; kernel block
needs store; surfaces need preset; polyglot needs kernel semantics;
eject needs everything stable. Parallelizing surfaces vs polyglot
(slice §6) assumes ≥2 builders with a frozen kernel contract that
won't exist at 5:30. Cut order (TUI → sidecar model → GUI polish →
emit-Python) cuts visible things first, protecting thesis — but TUI is
1 of the 4 surfaces in the thesis sentence, so cutting it falsifies
§0 while the plan calls it a mitigation.
Mitigation: pre-commit a *degraded thesis* ladder (see §5) so cuts
downgrade the claim explicitly instead of silently. Rehearse demo at
midpoint on whatever exists, not in buffer.

### R3. The DSL is a whole language wearing a "subset" label
Grammar (slice §1.1) includes entities, actions, queries, views,
presets, foreign actions, tests, properties, annotations, effects,
contracts — plus, hiding inside `{ … }` in every example, an
*expression/body language*: `snippets.where(s => …).order_by(…).limit(50)`,
`old(value)`, `forall q: string => …`, invariants, keymaps, layout
trees. That body language is where semantics live and where the
600-line parser estimate dies. Examples in slice §5 / FORGE §4 use
ellipses and mutually inconsistent spellings (`value: int @default(0)`
vs `title: string @primary @len(1..200)`; `inc … { … }` body never
shown — how does an action body mutate the store? assignment?
`snippets.insert(...)`? Counter has no store declaration at all).
If bodies are strings interpreted ad hoc per surface, parity is fake.
If bodies are a real T0 calculus, that is the kernel, and it is not
scoped anywhere.
Mitigation: freeze body language to a written mini-spec before build:
expressions, store ops, assignment/return, error values. Anything
outside = refusal fixture. Counter body written out in full in the
plan, no ellipses, as the grammar's existence proof.

### R4. Parity test is tautological as designed
V2 (slice §1.7): traces replayed "GUI-action-path vs CLI vs MCP vs
interpreter reference". If GUI-action-path means calling the same
interpreter entry the CLI calls, agreement proves wiring, not surface
equivalence. Real divergence lives in what traces don't touch: GUI
input handling, form validation, keymap dispatch, MCP schema coercion
(JSON numbers/strings), CLI flag parsing, TUI rendering of state.
A planted-divergence fixture the author planted themselves proves the
harness catches that plant, nothing more.
Mitigation: traces must enter through each surface's real front door
(HTTP request to GUI server, argv to CLI, JSON-RPC to MCP, keystrokes
to TUI) and assert on surface-visible output. Divergence fixture
authored by someone/agent who didn't write the harness, kept sealed
until verify runs.

### R5. Python lift/emit semantics: cherry-picked helpers prove little, edge cases bite
`legacy.py` helpers (word count, slugify, clamp) are chosen to be T0.
The claim examiners hear is "Python→TS, 10k traces agree". Semantic
traps inside even this subset: Python bigint vs JS number (clamp with
huge ints), floor division/modulo sign, string indexing/len
(codepoints vs UTF-16 units — slugify on non-BMP/accents, Czech text
is the local case!), dict ordering, truthiness of `""`/`0`/`[]`,
`str.split()` whitespace semantics vs JS, regex dialect if slugify
uses `re`. 10k schema-generated traces that never generate a
surrogate pair, a negative modulo, or 2^53+1 will pass 10k/10k and
prove the generator's blind spots. FORGE §6/F3 and transpiler §7.4
name this bug farm; slice §1.8 doesn't list a single trap fixture.
Mitigation: trap corpus first (F3 below), generator seeded with edge
values, counts reported per trap class, not as one 10k number.

### R6. Eject is either huge or a smuggled kernel
`slop eject` (slice §1.9, FORGE INV-10/F8): emitted TS app "builds/runs
without slop". Two ways: (a) codegen real app logic from IR — a second
backend, unscoped, scheduled in the last hour; (b) copy interpreter +
IR JSON into the ejected bundle — runs without the `slop` binary but
is the framework wearing a trench coat; an examiner asking "show me
the generated create handler" gets a generic interpreter. (b) may be
acceptable if labelled ("eject = standalone runtime bundle, tier: …")
but slice/FORGE language ("readable TS app", "ratchet, not roach
motel") promises (a). Discovering which one at 9:00 is too late.
Mitigation: decide + spike F8 at hour 1 on Counter skeleton, before
features exist to eject. State eject tier in README/demo script.

### R7. Dead-parameter detector: easy demo, hard claim
Unknown override path = error is trivial. Dead override = error
(INV-4, slice §1.3) requires proving a parameter cannot affect any
observable output — undecidable in general, and surface-relative in
practice: `layout.ratio` is observable in GUI, dead in CLI/MCP;
`expose` minus api is observable only negatively. A detector that
checks "parameter is read somewhere in expansion" will pass planted
dead knobs that are read-but-ignored downstream (the actual Dash Live
density-knob failure). Demo plants a knob the detector was built to
catch: circular.
Mitigation: define observable operationally per surface; detector =
perturb parameter, diff all surface snapshots/traces (dynamic, honest,
bounded). Planted fixture authored independently, read-but-ignored
style.

### R8. Preset-as-data claim vs preset-as-code plan
INV-9/FORGE §5: presets are data. Slice §1.3: CrudApp = "manifest JSON
+ expansion function". The expansion function is where all behavior
lives; manifest is metadata. That's fine engineering and a false
claim. Same for language presets in transpiler §7A (node_map tables)
vs slice, which has no preset tables at all — Python lift is
hand-written `ast` code, TS emit hand-written. Slice therefore proves
nothing about the preset mechanism that is FORGE's core novelty claim
(§9.2/§5), while demo arc (slice §8) implies it does.
Mitigation: either CrudApp expansion is genuinely table/template-driven
for the demo (harder), or demo script says plainly: "preset mechanism
designed, slice hardcodes one preset; spike F2-full pending." Second
is honest and cheap. Pick before build, not during defense.

### R9. Counter via CrudApp is semantically wrong
`app CounterApp = CrudApp<Counter>` (slice §5) expands to
create/update/delete/list/search over a singleton counter: delete the
counter? create a second? Direct `update value=-5` bypasses `inc`'s
`requires by > 0`, leaving only invariant. Custom `CounterView` +
keymap alongside preset-generated view: which wins, what's the
override path? SnippetVault similarly layers custom search +
foreign summarize on CrudApp — the "5 lines" app is preset + overrides
+ custom actions + foreign seam. FORGE §1.5 warned presets move
complexity; slice examples hide it in ellipses.
Mitigation: Counter = hand-declared app (no preset), SnippetVault =
preset proof. Cleaner claims, one less contradiction. Or define
singleton-entity semantics in CrudApp manifest explicitly.

### R10. GUI quality bar vs one-day GUI
Patrik's standing standards (target v2, MEMORY): OLED, adjustable
everything, context menus, tooltips, icons, borders, cmd+k, keyboard,
one responsive tree, commercial polish. Slice GUI: React+Tailwind
scaffolded in a 30-min timebox, fallback plain DOM. Dash Live was
deleted for UX "far below target" with far more than a day invested.
A meh GUI doesn't just look bad; for Patrik it invalidates the
framework claim ("declare once → good surfaces"), because the surface
is the evidence he trusts (his screen = acceptance, slice §7 last box).
Tailwind+Vite+Bun+React19 scaffolding friction alone can eat the
surface block; none of it is verified on his machine yet.
Mitigation: GUI spike in block 0 on the actual demo machine; view-IR
first so fallback is real; midday Patrik live-view checkpoint with
authority to cut scope to save GUI, not only vice versa.

### R11. Stub summarize + `ai:local` effect = mocked-live risk
Slice §1.8/§10.3: sidecar summarize may be "stub-or-local model —
labelled honestly". A stub behind an `ai:local` effect declaration is
honest in README and fake in the room: demo shows a summary appearing;
label is in small print. INV-5: mock stamped, never live. Also
timeout/cancel "cooperative" for a Python sidecar is asserted, not
designed (SIGTERM? JSON-lines cancel frame? what if it ignores?).
Mitigation: make summarize a real deterministic extractive summarizer
in Python (first-N-lines/keyword) — genuinely useful, no model, effect
renamed `compute:local`. Or cut sidecar from demo arc, keep seam as
refusal-offer only. Never demo a stub as a feature.

### R12. MCP exposure of write actions with no auth
No auth/multi-user (slice §2), guards exist in IR (`auth.required` in
FORGE example) but slice defines no identity. MCP tools = exposed
actions incl. delete/reset, driven by any local agent process.
For a local demo this is a feature (agent parity); as a framework
story it's ambient authority, violating INV-3 in spirit. Examiners
may or may not probe; Patrik will, eventually.
Mitigation: demo script names it (single-operator local trust, guard
hook present, identity = roadmap spike), destructive actions require
explicit `expose` opt-in per action, MCP session log shown in ledger.

### R13. Maturita-specific risks
- Authorship/defendability: ~5k lines built in a day, largely by
  agents. If Patrik cannot explain/modify a subsystem live (parser,
  canonicalization, lift), defense collapses regardless of demo.
  Thesis (DarkFactory) is finished; slice is "presentable artifact +
  defense material" (slice §8) — relation slop↔DarkFactory must be
  one sentence he owns, not a retrofit.
- Name: "slop" joke lands with Patrik; with examiners it can read as
  not taking the work seriously, and it poisons searchability of the
  repo/paper. Check name collisions (existing packages/projects)
  before repo creation; decide demo-facing name vs repo name.
- Overclaim surface: every roadmap item named in defense (Rust kernel,
  Rune, Quint, any-language presets, LSP generation) invites "show
  me" — each needs a spike + kill criterion ready (F1–F8 below), or
  it reads as vapor. Tier labels help only if he uses them unprompted.
- Timing: maturita spring 2027; a one-day slice tomorrow competes with
  app-first ratified order, museic, tax, school. Opportunity cost is
  real even if slice succeeds.

### R14. Smaller, still load-bearing
- Hash-equal DSL⇄L1 (slice §0/§7): provenance spans, comments,
  formatting, default expansion all want into the hash or out of it;
  transpiler §3.2 says `ir_hash` excludes source location, slice §1.2
  puts `origin {preset, layer, span}` in L1. Pick one; printer must
  not materialize defaults or round-trip drifts. Windows/Linux line
  endings + path separators in spans threaten determinism (F1).
- Canonical JSON: float formatting, unicode normalization, key sort
  with non-ASCII — unspecified, all hash-relevant.
- PGlite under Bun, MCP SDK under Bun, Vite under Bun: three
  unverified compatibilities in block 0; fallbacks (JSON store,
  hand-rolled JSON-RPC, plain DOM) each silently downgrade a thesis
  clause. Fallback taken = claim downgraded in writing same hour.
- Migrations/DDL: generated DDL shown but migration-as-reviewed-diff
  in one day = probably one initial DDL + no second migration ever
  exercised. Don't claim migrations; claim DDL generation.
- Ledger: hash-chain verifies tamper-evidence of what, if the same
  process writes events and chain? Fine for demo, don't oversell.
- `slop verify` counts: V1 1k property cases + V2 10k traces —
  runtime under interpreter + Python subprocess per trace could be
  minutes; demo needs cached/precomputed evidence with hashes, plus
  a live small-N run. Unspecified.
- Shell completion, stable exit codes, `graph`, `explain`: each is a
  surface with its own bug surface; schedule treats them as free.

---

## 2. Contradictions between docs

| # | Contradiction | Docs |
|---|---|---|
| C1 | Order: app/Dockflow first, framework later, no rebuild yet, dates dead/quality first — vs framework slice built tomorrow in one day | decisions 15:46/15:54/16:39/16:45; FORGE header; transpiler §15 Phase 0; slice title/§6 |
| C2 | Name/CLI: `fw` placeholder vs FORGE codename vs `slop` — three names, repo/publish undecided | transpiler §14/§17.7; FORGE §1.7/§11.1; slice header/§10.1 |
| C3 | Kernel language: Rust one binary, Bun rejected for core — vs Bun+TS slice (justified as throwaway-free via IR, but interpreter semantics then must be re-proven in Rust; V2 reference implementation changes language) | transpiler §14; FORGE §2; slice §3 |
| C4 | Authoring: TSX+Rust first instance, DSL is third syntax (open tap) — vs slice DSL-only, no TSX, no Rust; slice proves the unchosen option | transpiler §4/§17.5; FORGE §4/§11.3; slice §1.1/§2 |
| C5 | Exposure: D4 expose-all/no-gates (Patrik tap, app) vs explicit per-surface (framework rec) vs slice `expose=[gui,tui,cli,mcp]`, api deliberately off — unresolved tap silently resolved by slice | decisions 15:52; transpiler §8.2/§17.2; FORGE §3.3/§11.2; slice §5 |
| C6 | `.df`: TOML tapped, then VOID (no .df, framework not built) — vs presets/`.df` parameters load-bearing in both design docs; slice uses neither `.df` nor preset tables (R8) | decisions 15:53/15:54; transpiler §10/§7A; FORGE §5; slice §1.3 |
| C7 | Store: Postgres canonical, SQLite killed, JSON never canonical — vs slice fallback JSON-file ledger "labelled non-canonical" as acceptable mitigation; fallback taken = thesis clause false | decisions 15:52; FORGE §1.3/INV-7; slice §1.5/§9 |
| C8 | Renderer: Rune adapter #1, ratatui TUI — vs slice DOM GUI + raw-ANSI TUI v0; slice surfaces prove registry idea, not the designed adapters; degradation tables (transpiler §5.4) untested | transpiler §9/§14; FORGE §5.3; slice §1.6 |
| C9 | IR hash: excludes source location — vs origin/span inside L1 definitions that are hashed for DSL⇄L1 equality | transpiler §3.2; FORGE §3.2; slice §1.2 |
| C10 | Effects: inference checks declarations, mismatch = error — vs slice runtime enforcement only, no inference from action bodies (bodies unspecified, R3); foreign `ai:local` declared, never checked | transpiler §8.2; FORGE §4; slice §1.4/§1.8 |
| C11 | Verification: V2 = original vs emitted vs backends; V3 Quint scoped — vs slice V2 across surfaces of same interpreter (R4), V3 absent but named in demo roadmap | FORGE §6; slice §1.7/§8 |
| C12 | Preset params: `explain` lists "all 47 effective parameters" (illustrative) — vs CrudApp manifest example shows 4; slice overrides 2. Nobody knows the real parameter count, so dead-param/explain scope is unestimated | FORGE §1.5/§5.2; slice §5 |
| C13 | Multicall binary `./vault gui/tui/serve/verify` (app is the binary) — vs `slop <app> <action>` (tool hosts apps). Different products: eject story, daemon story (R1), and demo arc differ | FORGE §7.1; slice §4 `cli.ts` |
| C14 | "Stitch before transform" — vs slice's headline is transform (Python→TS) with one stub seam; stitching (the design center, FORGE §3.2) is the least-proven part | transpiler §15; FORGE INV-6; slice §1.8 |
| C15 | Quality-first/no-dates — vs fixed 10h schedule with buffer last; slice §9 redefines quality as thesis-truth, which is right but is a redefinition Patrik hasn't ratified for this build | decisions 15:54; slice §6/§9 |

None is fatal alone. Together they mean slice ≠ first increment of
the designed framework; it is a parallel prototype whose lessons
transfer only if R1/R3/R8 decisions are made to match the design docs
(or the design docs are amended to match slice, explicitly).

---

## 3. What would make Patrik reject it

From standing rules + Dash Live history (MEMORY.md), in his likely
order of noticing:

1. **False green.** Any surface/verify claim that his own click
   contradicts: MCP increments, GUI stale (R1); graph/expand output
   empty or unreadable; tier report counts that don't move when he
   breaks something. One instance poisons the whole demo.
2. **Meh GUI.** Default Tailwind look, purple-ish accent, page titles,
   non-adjustable layout/density, dead settings knob, separate
   mobile/desktop trees, slow/janky list. He deleted a dashboard for
   less. GUI is not polish to him; it's the proof surface.
3. **Mocked-live.** Stub summarize presented as AI, TUI that is a
   printout not interactive, terminal/CLI that doesn't really hit the
   store, seed data pretending to be his data.
4. **Not adjustable.** Any mentioned element hardcoded: layout ratio,
   keybindings, accent, expose set, search limit 50. INV-4 exists
   because he keeps hitting this; slice must demo changing them live.
5. **Overclaim in the room.** "Any language", "proven", "zero
   boilerplate" said without tier/loss qualifier — he wrote the
   honesty rules; hearing them violated in his own defense script
   kills trust in the artifact.
6. **Framework eating app.** Slice day visibly cannibalizing
   Dockflow/museic/tax/school, or colliding with Percy/Dockflow
   patterns instead of harvesting them. Ratified order was app first.
7. **Can't defend it.** He asks "why is it built like this" about a
   subsystem and the answer is agent expediency. Or he can't make a
   small change live (add field, add action) without breaking parity.
8. **Gate violations.** Repo published, frozen repos touched, Dockflow
   modified — without explicit go. Slice §10 lists these as decisions;
   treating any as default-yes is rejection-grade regardless of demo.
9. **Recap/verbosity in reporting.** Progress reports that restate
   plan instead of evidence + one decision last. (Process, but real.)

---

## 4. Falsifying spikes F1–F8 (+F9–F12)

Rules for all: pre-register pass/kill before running; fixture authored
independently of the mechanism where marked †; evidence = command +
output + hash, not screenshot alone; kill = stop/downgrade claim, not
"try harder tomorrow". Order = cheapest falsification first; F9/F8/F1
run in block 0–1, before feature build. F4/F5 are out of slice scope:
their spike result tomorrow is *claim removal* from demo, not a build.

### F9 (new, run first) — Multi-process state ownership
Hypothesis: GUI+CLI+MCP+TUI observe one state.
Falsifier: skeleton only — increment via MCP stdio process, read via
separate CLI process, GUI server already running shows new value
without restart; concurrent inc from CLI+MCP ×100 each, final = 200,
ledger chain verifies, no lost/duplicated events.
Kill: any divergence/loss, or design requires unstated daemon that
isn't then explicitly adopted+priced into schedule. Consequence:
architecture decision (daemon vs Postgres server) before any kernel
code; slice §6 schedule re-estimated or slice postponed.

### F1 — DSL ⇄ L1 round-trip + provenance
Hypothesis: DSL→L1→DSL hash-equal, provenance complete, deterministic.
Falsifier: nasty fixture† — comments, unicode/Czech identifiers+strings,
floats, defaults, preset-expanded defs, CRLF file, renamed field.
Round-trip twice; hash on Windows-path and Linux-path spellings.
Kill: hash drift, provenance loss, printer materializes defaults,
span/path leaks into semantic hash (C9 unresolved). Consequence:
thesis clause 1 downgraded to "IR inspectable, round-trip lossy in
listed ways" or grammar shrinks until true.

### F8 — Eject independence (spike early, not last hour)
Hypothesis: ejected app builds+runs without slop, readable handlers.
Falsifier: eject Counter skeleton at hour ~1; grep ejected tree for
interpreter/IR-JSON/kernel imports; fresh dir, no slop on PATH,
build+run+one action; examiner test: point at generated `inc` handler.
Kill: eject needs hand fixes, or handler = generic interpreter
without that being the declared eject tier (R6). Consequence: choose
codegen scope honestly (probably: eject Counter-class apps only) or
relabel eject claim in thesis/README/demo.

### F3 — V2 differential, semantic traps
Hypothesis: Python T0 → TS emission agrees observably.
Falsifier: trap corpus† before helpers: negative floor-div/mod,
2^53±1, bigint clamp, Czech diacritics + non-BMP string len/index/
split, empty/whitespace strings, dict ordering, truthiness edges,
float formatting. Generator must emit edge values; report agreement
per trap class. Planted divergence† sealed until run.
Kill: any trap class silently disagrees (loss report absent), planted
divergence missed, counterexample not minimal/usable. Consequence:
subset shrinks to what passes (declared), or translation claim drops
to "lift + refusal demo, emission unverified".

### F7 — Lift honesty
Hypothesis: untranslatable = refused with loss report + seam offer,
never approximated (INV-1).
Falsifier: adversarial `legacy.py`† beyond `eval`: `getattr`, dynamic
dict mutation, exception-as-control-flow, mutable default arg, closure
over mutated variable, `__import__`, string `format` tricks, recursion
depth. Each must be T0-correct, T1-bridged-listed, or T2-refused.
Kill: any construct silently approximated/dropped, or refusal message
doesn't name construct+span+seam alternative. Consequence: lift scope
re-declared as whitelist-only (named constructs), demo says so.

### F2 — CrudApp preset + dead-parameter detector
Hypothesis: preset expansion diff readable, manifest complete, dead
knob caught.
Falsifier: planted dead knob† read-but-ignored style (R7); override
`layout.ratio`, verify GUI changes and CLI/MCP behaviour declared
(observable-per-surface definition); unknown path; override then
preset "upgrade" (change a default) → diff shown, override survives.
Count real effective parameters; compare vs manifest.
Kill: silent default not in manifest, dead knob undetected, expansion
diff unreadable (>~200 lines for SnippetVault without folding), param
count unknown. Consequence: preset claim downgraded (R8 wording),
detector labelled syntactic-only.

### F6 — Embedded Postgres truth
Hypothesis: PGlite runs generated DDL, persists, same semantics as
Postgres for used subset.
Falsifier: block-0 smoke on demo machine + Bun: install, DDL with
enum/default-now/index/invariant-as-check, restart persistence,
concurrent access per F9 design, Czech text round-trip.
Kill: install/platform failure, persistence flaky, DDL subset
divergence unfixtured. Consequence: Postgres-server mode or JSON
fallback — either downgrades thesis clause in writing (C7) same hour,
not at demo.

### F4 — V3 Quint scoped (out of slice: claim spike)
Hypothesis (design): declared-abstraction model checking earns keep
on protocol invariants.
Tomorrow's falsifier: none — not built. Kill criterion for the
*claim*: if demo/defense mentions Quint beyond "roadmap, spike F4,
kill = abstraction cost > value or counterexample replay
inconclusive", claim is cut. No Quint logo in architecture diagram
without "not in slice" label.

### F5 — Brainless/offline (out of slice: claim spike)
As F4. Note irony: F9's likely fix (daemon + clients) is brainless
mode's embryo; if adopted, F5 partially enters scope and inherits
schema-hash handshake + offline-outbox questions. Kill: silent drift
between daemon schema and CLI/MCP client, or lost action on daemon
restart. Demo must not claim offline/hybrid sync.

### F10 (new) — Surface front-door parity
Hypothesis: same action, same guard, same ledger via real front doors
(R4).
Falsifier: invariant violation attempted via each surface (GUI form,
CLI flags, MCP JSON-RPC, TUI keys) incl. type-coercion attacks
(`"2"`, `2.5`, `-1`, huge int, unicode title); all refused identically,
error shape comparable, ledger shows refusals or declared non-logging.
Kill: any surface accepts what another refuses, or parity only holds
via in-process calls. Consequence: thesis "identical guards" clause
downgraded per surface until fixed.

### F11 (new) — Patrik live-view + defendability
Hypothesis: Patrik accepts GUI and can defend/modify system.
Falsifier: midday checkpoint (not end): he uses GUI unscripted,
changes one parameter live (ratio/accent/keybind), adds one field or
action with docs only, explains one subsystem back. Timed.
Kill: GUI verdict meh/dead-knob (his call, no arguing with probe
data), change breaks parity, explanation gaps in load-bearing parts.
Consequence: cut scope to fix GUI/teachability; demo script rewritten
around what he can defend. This spike outranks feature completeness.

### F12 (new) — Schedule burn-rate
Hypothesis: gates land on time.
Falsifier: block 0–1 exit evidence vs §6 clock; lines/gate slippage
extrapolated honestly at each gate.
Kill: any gate >50% over, or fallback taken in block 0. Consequence:
pre-committed degraded thesis (§5) invoked immediately, cut order
applied, no buffer-eating denial. Two gates over = slice becomes
two-day or demo scope halves; Patrik decides, same day.

---

## 5. Mitigations / pre-commitments before build

1. **Degraded-thesis ladder, written now.** L-full: slice §0 as-is.
   L-1: drop TUI → "GUI/CLI/MCP". L-2: drop emit-Python + sidecar →
   "Python→TS + refusal". L-3: drop preset generality → "one hardcoded
   preset, mechanism designed". L-4: JSON store → remove Postgres
   clause. Each rung = exact replacement thesis sentence for
   README/demo. Cutting scope without swapping sentence = false green.
2. **Reorder build:** F9 daemon/store skeleton → F8 eject skeleton →
   F1 round-trip → kernel → one surface end-to-end → remaining
   surfaces → polyglot traps (F3/F7) → preset (F2) → polish.
   Walking skeleton with all thesis clauses thin beats subsystems
   thick. Eject/verify not last-hour.
3. **Freeze body language** (R3) + Counter/SnippetVault sources in
   full, no ellipses, reviewed before parser work. Grammar additions
   during build = refusal fixtures instead.
4. **Independent fixtures†** for F2/F3/F7/F10, sealed; author of
   mechanism doesn't see them. Planted-divergence/dead-knob authored
   by builder proves nothing.
5. **Real summarize or none** (R11); destructive MCP actions opt-in
   (R12); eject tier labelled (R6); preset-as-code labelled (R8).
6. **Midday Patrik checkpoint** (F11) with cut authority; demo
   rehearsed twice, second time from cold start on demo machine,
   timed, with daemon/store reset procedure written down.
7. **Decisions before hour 0** (slice §10 + C1–C15): build go/no-go
   vs app-first order; name; daemon vs embedded; exposure default;
   eject tier; publish gate stays closed. One blocking question at a
   time, last — but these block, so they go first, before code.
8. **Evidence discipline:** `slop verify` output + spike results
   committed per gate; counts per trap class/surface, never bare ✓;
   fallback taken = claim downgrade in same commit.

Bottom line: buildable tomorrow only as L-2/L-3-ish slice with F9
solved first and GUI checkpoint midday. As written (L-full, 10h,
eject last, parity tautological, state ownership unasked) the most
probable product is a convincing demo of claims it doesn't prove —
slop, in the bad sense, and Patrik will smell it before the examiners do.

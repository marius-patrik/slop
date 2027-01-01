# slop — minimal vertical slice, buildable tomorrow (2026-12-28)
# maturita-grade plan. Design/plan only, nothing built/authorized.

Patrik: "use this tomorrow at worst, really good, support actual maturita."
Honest frame: one day cannot build the framework. One day CAN build a
slice that proves the load-bearing claims end-to-end, with evidence,
in a form defensible at maturita. Everything below is scoped to that.
Name: **slop** (framework/language/tooling). CLI: `slop`.

## 0. Thesis the slice must prove (maturita claim)

> Declare once in slop DSL → one canonical IR (L1 JSON, hash-equal to
> DSL view) → same actions run in GUI, CLI, TUI, MCP with identical
> guards/effects → a pure function lifts from Python, emits to
> TypeScript, and differential traces prove observable agreement →
> anything untranslatable is refused with a loss report, never
> silently approximated.

If any clause is faked, slice fails. That sentence is the defense.

## 1. Scope — IN (tomorrow, in build order)

1. **DSL parser, subset only.** Grammar: `entity`, `action`, `query`,
   `view` (semantic list/form/split), `app = Preset<…> { overrides }`,
   `foreign action … via sidecar`, `test`, `property`, annotations
   `@primary @len @multiline @default @index`, effects `! { … }`,
   `requires/ensures` (runtime-checked strings → AST subset).
   Hand-written recursive descent, ~600 lines. No macro system.
2. **L1 IR + provenance.** Every definition → canonical JSON
   (sorted keys), sha256 hash, `origin {preset, layer, span}`.
   `slop ir show|json|hash`, `slop expand --diff`, `slop explain`
   (effective parameters + provenance + dead-parameter check INV-4).
3. **One app preset: `CrudApp<T>`** as data (manifest JSON +
   expansion function): expands to store, create/update/delete,
   list/search, list+form view, keymap, exposure. Overrides by
   parameter path; unknown path = error; dead override = error.
4. **Interpreter kernel.** Executes actions/queries against store,
   enforces guards/effects/contracts at runtime, appends hash-chained
   ledger events (supersede, never overwrite). Interpret-dev only;
   no codegen for app logic tomorrow.
5. **Store: PGlite embedded Postgres** (`@electric-sql/pglite`),
   DDL generated from entity schema, migrations as reviewed diff
   files. Fallback if install/platform fails: JSON-file ledger store
   behind same interface, labelled non-canonical in UI/CLI, DDL still
   generated+shown. Postgres-server mode = same DDL, not run tomorrow.
6. **Four surfaces from one registry** (action/query/view definitions):
   - GUI: DOM adapter, Bun-served React, OLED grayscale, split
     list/form, cmd+k palette, keyboard j/k/e, accent parameter.
     One responsive tree, no page titles (standing standards).
   - CLI: `slop <app> <action> --flags --json`, schema-derived flags,
     stable exit codes, shell completion generated.
   - TUI: raw ANSI/alt-screen list+detail, same keymap preset,
     no ratatui/Rust tomorrow (adapter honesty: labelled TUI v0).
   - MCP: stdio server (`@modelcontextprotocol/sdk` or hand-rolled
     JSON-RPC if SDK friction), tools = exposed actions/queries with
     JSON Schema from L1, same guards. Agent parity demonstrable live.
   - `slop verify`, `slop explain|ir|graph|eject` inspect surfaces.
7. **Verification V0–V2:**
   - V0 types/effects/guards/loss reports at load; refusal fixtures.
   - V1 definition-site `test` + `property` (seeded RNG generator
     from schema, 1k cases default), contracts runtime-checked.
   - V2 differential traces: schema-generated + recorded traces
     replayed GUI-action-path vs CLI vs MCP vs interpreter reference;
     divergence = minimal counterexample fixture. Tier-stamped output,
     never bare ✓: `create: V2 (traces 1000, surfaces 4 agree)`.
8. **Polyglot proof, narrow and real:**
   - Lift: Python pure functions (subset: arithmetic, if/match,
     lists/dicts, string ops) via Python `ast` → L1 T0; `eval`,
     imports, I/O → T2 refusal + loss report + sidecar seam offer.
   - Emit: L1 T0 → idiomatic TypeScript + Python (round-trip).
   - V2: 10k generated traces, original Python vs emitted TS agree;
     planted divergence caught (counter fixture in repo).
   - Seam: one `foreign action summarize via sidecar("python")`,
     typed JSON-lines IPC, timeout/cancel, effect `! { ai:local }`
     declared, stub-or-local model — labelled honestly either way.
9. **Eject:** `slop eject` emits readable TS app + schema + DDL +
   README of decisions; ejected app builds/runs without slop
   (checked in slice acceptance, INV-10).
10. **Demo apps:** Counter (below) + SnippetVault (below), both in
    repo, both surfaces-live, seed data included.

## 2. Scope — explicitly NOT tomorrow

Rust kernel/compiler, Rune adapter, TSX authoring syntax, Quint/V3,
WASM/C-ABI seams, containers/factory integration, brainless RPC mode,
hybrid sync, CRDTs, custom-language LSP generation, preset registry/
community, Go/Java/C# presets, full Python lift, auth/multi-user,
mobile/native packaging, Dockflow integration (coordinate via Percy;
slice standalone, patterns harvestable later). Each is roadmap, named
in defense as future work with spike + kill criterion (F1–F8) — that
honesty is a maturita strength, not a gap to hide.

## 3. Stack (exact, chosen for one-day reliability)

- Runtime/language: **Bun + TypeScript** (Patrik stack, Dockflow-adjacent,
  fast iteration; kernel-in-Rust is later phase, IR is language-neutral
  so no throwaway: L1 JSON is the contract).
- GUI: React 19 + Tailwind, Vite or Bun HTML imports (whichever
  scaffolds clean first try; timebox 30 min then fallback plain
  TS+DOM, same view IR — adapter swap proves point).
- DB: `@electric-sql/pglite`; fallback JSON ledger store.
- MCP: `@modelcontextprotocol/sdk` stdio; fallback hand JSON-RPC.
- Tests: `bun test`; property generator hand-rolled seeded.
- Python sidecar/lift: system `python3`, stdlib `ast` only, no pip.
- Repo: new `slop` (local first; publish = Patrik gate). Monorepo,
  Bun workspaces not needed day one — single package, folders below.

## 4. Exact file layout

```
slop/
  package.json  tsconfig.json  README.md  MATURITA.md (demo+defense)
  src/
    cli.ts            # multicall dispatch: gui|tui|serve|verify|ir|explain|eject|<action>
    dsl/lexer.ts parser.ts ast.ts print.ts      # print = DSL view of L1
    ir/types.ts canonical.ts hash.ts provenance.ts
    presets/crud-app.ts manifest.ts explain.ts  # preset as data+expansion
    kernel/interpreter.ts effects.ts contracts.ts ledger.ts
    store/pglite.ts file-ledger.ts ddl.ts migrate.ts
    surfaces/gui-server.ts tui.ts cli-actions.ts mcp.ts verify.ts
    polyglot/lift-python.ts emit-ts.ts emit-python.ts loss.ts seam.ts
    verify/v0.ts v1-property.ts v2-traces.ts report.ts
  examples/
    counter.slop  snippet-vault.slop  summarize.py  legacy.py (lift demo)
  fixtures/
    refuse-eval.py  refuse-dead-param.slop  diverge-planted.ts
  tests/  parser.test.ts ir-roundtrip.test.ts crud-expand.test.ts
          surfaces-parity.test.ts lift-emit-v2.test.ts eject.test.ts
  docs/   architecture.md tiers.md roadmap-spikes.md
```

Target size: ~4–6k lines incl. tests/examples. Bigger = scope leak.

## 5. Demo apps (exact)

### Counter — smallest proof, 60-second opener
```slop
entity Counter { value: int @default(0)
  invariant value >= 0 }
action inc(by: int = 1) -> int ! { db.write:counter }
  requires by > 0  ensures result == old(value) + by { … }
action reset() -> int ! { db.write:counter, log }
query get() -> int ! { db.read:counter }
view CounterView { state … layout split(…) { … } keymap { "+": inc, "r": reset } }
app CounterApp = CrudApp<Counter> { expose = [gui, tui, cli, mcp] }
test inc { expect inc(2) == 2 }  property never_negative { … }
```
Proves: declare-once, invariant enforced on every surface, MCP agent
increments what GUI shows, CLI `--json` same value, ledger event each.

### SnippetVault — real app, main demo (from FORGE design §4)
Entity Snippet (title/lang/code/created), create/search actions+query,
CrudApp expansion with 2 overrides (`layout.ratio`, `expose` minus api),
`foreign summarize via sidecar python`, definition tests+property.
Proves: preset expansion diff readable, parameter provenance, dead
override refused live, search identical GUI/CLI/MCP, sidecar seam with
declared effects, eject produces standalone app.

### legacy.py — translation proof
Pure helpers (word count, slugify, clamp) lift T0 → emit TS →
10k-trace V2 agree; `eval`-using fn refused T2 with loss report +
seam offer. This is the "slop together any code, honestly" moment.

## 6. Tomorrow schedule (one day, gates between blocks)

| Block | Work | Exit gate (evidence, not vibes) |
|---|---|---|
| 0:00–0:30 | Scaffold, stack smoke: Bun, PGlite, MCP SDK, python3 | hello each; fallback decisions made, written down |
| 0:30–2:30 | DSL lexer/parser/printer + L1 canonical/hash/provenance | round-trip test: DSL→L1→DSL hash-equal (F1 slice) |
| 2:30–4:00 | Kernel interpreter, effects/contracts/ledger, store+DDL | Counter actions pass V1, ledger chain verifies |
| 4:00–5:30 | CrudApp preset + explain/dead-param + SnippetVault | expand --diff readable; planted dead knob refused (F2 slice) |
| 5:30–7:30 | Surfaces GUI/CLI/TUI/MCP from registry | parity test: same trace, 4 surfaces agree (V2) |
| 7:30–9:00 | Lift Python subset, emit TS/Py, loss/refusal, sidecar | 10k traces agree; eval refused; planted divergence caught (F3/F7 slice) |
| 9:00–10:00 | Verify report, eject + ejected build, README/MATURITA | eject runs without slop (F8 slice); tier report printed |
| buffer | Polish demo seed, screenshots, rehearsal | demo script run twice clean, timed |

Parallelize: surfaces vs polyglot after kernel gate; Percy/Dockflow
untouched (coordination only, per Patrik). Commit per gate.
**Cut order if behind:** TUI → sidecar model (keep seam+stub) → GUI
polish → emit-Python. Never cut: IR round-trip, refusal/loss, V2,
parity, eject — those are the thesis.

## 7. Acceptance checklist (done = all, evidence attached)

- [ ] `slop verify` prints tier report V0/V1/V2 per definition, counts real
- [ ] Counter+SnippetVault live on GUI, CLI, TUI, MCP from same `.slop`
- [ ] DSL⇄L1 hash-equal; expand diff + explain provenance shown
- [ ] Dead parameter, unknown override, eval-lift: all refused with reasons
- [ ] Python→TS 10k traces agree; planted divergence caught, counterexample minimal
- [ ] Ledger hash-chain verifies; invariant violation impossible via any surface (tested)
- [ ] Ejected SnippetVault builds+runs standalone
- [ ] README: thesis, architecture diagram, honest scope, roadmap spikes
- [ ] MATURITA.md: demo script, defense Q&A, limitations, future work
- [ ] Patrik live-view check (his screen = acceptance, standing rule)

## 8. Maturita demo arc (7 minutes) + defense

Arc: (1) problem — every app rebuilt per surface/language, AI slop
unverifiable; name joke lands here: slop that prevents slop.
(2) Counter declared live, 4 surfaces same state, MCP agent acts.
(3) SnippetVault preset expansion diff, dead-knob refusal.
(4) legacy.py lift→emit→10k traces; eval refused, loss report read aloud.
(5) verify tier report + eject standalone. (6) roadmap: Rust kernel,
Rune, Quint-scoped, presets/LSP any-language, factory/Dockflow/DarkFactory
absorption; spikes with kill criteria.

Defense Q&A prep (short answers in MATURITA.md):
- Why not just React+API? Registry generates surfaces+guards+schemas;
  parity is structural, not discipline.
- Is translation "proven"? No — V2 differential conformance, tier
  labelled; equivalence undecidable in general, refusal over lying.
- Why own DSL? One authoring syntax over neutral IR; TSX/Rust/Python
  are presets later, DSL round-trips, eject always possible.
- Why Postgres/PGlite not SQLite? Canonical store decision, same DDL
  embedded→server; SQLite export-only.
- What's actually novel? Loss-report algebra, reversible preset
  expansion w/ provenance, dead-parameter detector, trace corpus,
  tier-stamped claims. (Prior art named honestly: Quint/TLA+, MCP,
  tree-sitter, WASM components — composition + honesty machinery.)
- Limitations? Interpreter speed, Python subset, TUI v0, no auth,
  single-operator. Each with planned spike.
- Relation to DarkFactory thesis? DarkFactory = autonomous SWE
  platform; slop = language/framework layer it will build with;
  factory seed builds itself (decided), later phase.

Paper support: slice gives quantitative results thesis lacked —
lines authored vs generated, trace counts, parity results, refusal
fixtures, eject check. Screenshot set: GUI, expand diff, loss report,
verify report, MCP session. (Thesis already finished; slice =
presentable artifact + defense material, not paper rewrite unless
Patrik decides.)

## 9. Risks + mitigations

- PGlite/MCP SDK install friction → 30-min smoke gate, named fallbacks.
- Parser scope creep → grammar frozen §1.1; anything else = refusal fixture.
- GUI polish eating day → view IR first, OLED minimal, cut-order above.
- "Really good" vs one day → quality = thesis clauses true + evidence,
  not feature count. No fake surfaces, no mocked-live (INV-5).
- Dockflow collision → standalone repo, coordinate via Percy, harvest later.
- Maturita overclaim → tier labels everywhere; limitations section first-class.

## 10. Decisions needed from Patrik (before/during build)

1. Repo name/location: `slop` local only vs public (publish gate).
2. GUI: React+Vite vs plain DOM fallback threshold (rec: try Vite 30 min).
3. Sidecar summarize: local model vs labelled stub tomorrow.
4. Demo seed snippets content (his real snippets = better defense).
5. Start time tomorrow + who builds (Annie/Percy split) — coordination
   via Percy per current setup; build authorization itself is his go.

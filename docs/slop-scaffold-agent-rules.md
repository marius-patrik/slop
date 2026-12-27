# slop — scaffold + agent rules (pre-build plan, 2026-12-27)

**Plan only. No repo created, nothing built, nothing authorized.**
Build starts only on Patrik's explicit go (slice §10 decisions still open:
repo name/location/public-vs-local, GUI route, sidecar stub-vs-model,
seed snippets, start time + builder split).

Sources: `slop-vertical-slice-plan-2026-12-27.md` (scope/schedule — wins
on tomorrow), `forge-improved-design-2026-12-27.md` (INV-1…10, V0–V4,
presets), `framework-universal-transpiler-design-2026-12-27.md`
(T0/T1/T2, loss reports, registry, evidence). Standing order unchanged:
app first, framework later — slop slice is Patrik's stated exception
("use this tomorrow at worst"), not a framework-phase reopening.

Thesis every rule below protects (slice §0): declare once → canonical
L1 JSON, hash-equal to DSL view → same actions/guards/effects on GUI,
CLI, TUI, MCP → Python pure fn lifts, emits TS, differential traces
prove observable agreement → untranslatable = refused with loss
report, never silently approximated. Any clause faked = slice fails.

---

## 1. Repo scaffold tree (create exactly this, hour 0)

Single package, Bun + TypeScript, no workspaces day one (slice §3).
Folders are the package boundaries (§2) — extraction to real packages
later is a move, not a redesign, because import rules already enforce it.

```
slop/
  package.json            # scripts only: dev/test/verify/typecheck/eject-check
  bun.lock                # committed; pins are evidence, not decoration
  tsconfig.json           # strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes
  .gitignore              # node_modules, .slop-data/, ejected/, *.db, .env*
  .editorconfig
  AGENTS.md               # §3 rules verbatim-short; every agent reads first
  README.md               # thesis, diagram, honest scope, roadmap spikes
  MATURITA.md             # 7-min demo arc, defense Q&A, limitations first-class
  .github/workflows/ci.yml  # §5; inert until repo exists + Patrik pushes
  src/
    cli.ts                # multicall dispatch ONLY: gui|tui|serve|verify|ir|explain|eject|<action>
    dsl/    lexer.ts parser.ts ast.ts print.ts        # print = DSL view of L1
    ir/     types.ts canonical.ts hash.ts provenance.ts
    presets/ crud-app.ts manifest.ts explain.ts       # preset = data + expansion fn
    kernel/ interpreter.ts effects.ts contracts.ts ledger.ts
    store/  interface.ts pglite.ts file-ledger.ts ddl.ts migrate.ts
    surfaces/ registry.ts gui-server.ts gui/ tui.ts cli-actions.ts mcp.ts verify.ts
    polyglot/ lift-python.ts emit-ts.ts emit-python.ts loss.ts seam.ts
    verify/ v0.ts v1-property.ts v2-traces.ts report.ts
    eject/  eject.ts      # emits standalone TS app + schema + DDL + decisions README
  examples/
    counter.slop  snippet-vault.slop  summarize.py  legacy.py
  fixtures/               # counter fixtures: must-refuse, must-catch
    refuse-eval.py  refuse-dead-param.slop  refuse-unknown-override.slop
    diverge-planted.ts    refuse-invariant-bypass.slop
  tests/
    parser.test.ts  ir-roundtrip.test.ts  crud-expand.test.ts
    kernel.test.ts  surfaces-parity.test.ts
    lift-emit-v2.test.ts  eject.test.ts  fixtures.test.ts
  scripts/
    smoke.ts              # hour-0 stack smoke, prints fallback verdicts
    evidence.ts           # collects gate evidence packet (§3.4), fail-closed
  docs/
    architecture.md  tiers.md  roadmap-spikes.md
  evidence/               # gate packets, append-only, committed per gate
    .gitkeep
```

Scaffold rules:

- Target 4–6k lines incl. tests/examples (slice §4). Over = scope leak,
  named in gate report, not silently absorbed.
- No `utils/` junk drawer. Shared code goes in the lowest folder that
  owns the concept, or it doesn't exist yet.
- Generated output never committed except `evidence/` packets and
  lockfile. Ejected app is generated in CI/temp, never hand-edited
  (hash-detected, INV-7).
- Secrets: none in repo, ever. `secret_ref` concept only; sidecar/model
  keys stay machine-local env, never in `.slop`, IR, logs, or evidence.

## 2. Package boundaries (folder = package, enforced by imports)

Dependency DAG — imports flow down only, never sideways-up, no cycles.
CI checks this (§5); a cycle is a build failure, not a style note.

```
cli.ts ──▶ surfaces ──▶ kernel ──▶ store(interface) ──▶ ir
  │           │            │              ▲
  │           ▼            ▼              │
  └────▶ presets ──────▶ dsl ──────────▶ ir ◀── polyglot
              verify ──▶ kernel+surfaces+polyglot (test-side only)
              eject  ──▶ ir+presets+store.ddl (never kernel internals)
```

| Boundary | Owns | May import | Must never import |
|---|---|---|---|
| `ir/` | L1 types, canonical JSON, hash, provenance. **The contract.** | nothing in `src/` | dsl, kernel, surfaces, any renderer/store |
| `dsl/` | L0 lexer/parser/AST, printer (DSL view of L1) | `ir/` | kernel, store, surfaces |
| `presets/` | CrudApp manifest + expansion + explain/dead-param | `ir/`, `dsl/` (types only) | kernel, surfaces |
| `store/` | `Store` interface, PGlite impl, file-ledger fallback, DDL/migrate | `ir/` | kernel, surfaces, presets |
| `kernel/` | interpreter, effects/guards, contracts, hash-chained ledger | `ir/`, `store/interface` | surfaces, dsl parser, polyglot |
| `surfaces/` | registry + GUI/CLI/TUI/MCP/verify adapters | `ir/`, `kernel/`, `presets/` | `store/*` impls (kernel mediates), polyglot |
| `polyglot/` | Python lift, TS/Py emit, loss reports, sidecar seam | `ir/` | kernel, surfaces, store |
| `verify/` | V0/V1/V2 runners, tier report | all (read/execute only) | — but nothing imports `verify/` |
| `eject/` | standalone emission | `ir/`, `presets/`, `store/ddl` | kernel, surfaces |
| `cli.ts` | dispatch + exit codes | surfaces, verify, eject | business logic of any kind |

Frozen contracts (hour 0–0:30, integration owner writes, then locked):

1. `ir/types.ts` — definition kinds (entity/action/query/view/app/
   foreign/test/property), effect rows, `origin{preset,layer,span}`,
   tier fields. Change after lock = §3.3 contract-change protocol.
2. `store/interface.ts` — async CRUD + ledger append + tx; PGlite and
   file-ledger both implement it; fallback labelled non-canonical
   everywhere it surfaces (UI, CLI, evidence).
3. `surfaces/registry.ts` — action/query/view registry shape every
   surface consumes; surfaces render/dispatch, never reimplement guards.
4. `polyglot/loss.ts` — loss report type: `exact | bridged{shims} |
   refused{constructs}`. No fourth state (INV-1).
5. `verify/report.ts` — tier-stamped claim type:
   `name: V2 (traces N, surfaces M agree)`. Bare ✓ unrepresentable.

Invariants as boundary law (FORGE INV-1…10, slice-relevant subset):
no silent loss; no uninspectable IR (DSL≡JSON hash-equal, provenance
every node); no ambient authority (effects declared, exposure derived);
no dead parameters (error, INV-4); no status without evidence (INV-5);
stitch>transform, interpret>compile, refuse>approximate; one canonical
store (Postgres/PGlite, SQLite export-only, not tomorrow); human/agent
parity (same actions/guards/log GUI=CLI=TUI=MCP); presets are data;
eject always possible and CI-tested.

Explicitly out tomorrow (slice §2, do not scaffold for): Rust kernel,
Rune, TSX authoring, Quint/V3, WASM/C-ABI, containers/factory,
brainless RPC, CRDT/sync, custom-language LSP, preset registry,
Go/Java/C# presets, full Python lift, auth/multi-user, mobile/native,
Dockflow integration (coordinate via Percy; standalone repo).

## 3. Agent rules

### 3.1 Exclusive write scopes (one owner per path, no exceptions)

| Lane | Writes only | Reads |
|---|---|---|
| **A — DSL/IR** | `src/dsl/`, `src/ir/`, `tests/parser.test.ts`, `tests/ir-roundtrip.test.ts` | examples |
| **B — Kernel/store** | `src/kernel/`, `src/store/`, `tests/kernel.test.ts` | `ir/types.ts` (locked) |
| **C — Presets/examples** | `src/presets/`, `examples/*.slop`, `tests/crud-expand.test.ts`, `fixtures/refuse-*.slop` | `ir/`, `dsl/` |
| **D — Surfaces** | `src/surfaces/`, `tests/surfaces-parity.test.ts` | registry contract, kernel API |
| **E — Polyglot** | `src/polyglot/`, `examples/legacy.py`, `examples/summarize.py`, `fixtures/refuse-eval.py`, `fixtures/diverge-planted.ts`, `tests/lift-emit-v2.test.ts` | `ir/types.ts`, `loss.ts` contract |
| **F — Verify/eject/docs** | `src/verify/`, `src/eject/`, `tests/eject.test.ts`, `tests/fixtures.test.ts`, `README.md`, `MATURITA.md`, `docs/` | everything |
| **Integrator** (one named agent) | `src/cli.ts`, `package.json`, `tsconfig.json`, `.github/`, `scripts/`, `AGENTS.md`, `evidence/` | everything |

- Nobody edits another lane's files. Need a change there → request to
  owner lane with exact diff intent; owner applies or refuses with reason.
- Shared test files don't exist; each lane owns its tests. Cross-lane
  behavior is tested by F (`fixtures.test.ts`) and D (parity), not by
  reaching into another lane's test file.
- One lane = one agent at a time. Handoff = evidence packet (§3.4) +
  open-items list; incoming agent re-runs the lane's tests before touching.
- Parallelism: A first (contracts), then B+C+E in parallel, D after
  kernel gate, F throughout (verify/eject skeleton early, fill late).
  Max parallel within dependency order; idle lane picks up fixtures/docs
  in its own scope, never poaches.

### 3.2 Evidence, no false green

- **Done = evidence attached.** Every gate claim cites: command run,
  exit code, counts (tests run/skipped, traces, surfaces), commit hash.
  "Works", "should work", screenshots alone = not done.
- **Tier-stamp every claim.** V0 types/effects/loss · V1 definition
  tests/properties/contracts · V2 differential traces. Never bare ✓,
  never "proven" for translation (undecidable in general; V2 is
  conformance). `unverified` is a visible, allowed state — hiding it isn't.
- **Mock/stub stamped, never live.** Sidecar stub, file-ledger fallback,
  TUI v0, planted divergence: labelled in UI/CLI/report exactly as what
  they are (INV-5). A stub passing a gate marked "live" = false green =
  gate void, redo.
- **Skips enumerated, skip ≠ pass. 0 tests executed = fail.** Refusal
  fixtures are tests: a must-refuse input that succeeds is a failure,
  same weight as a crash.
- **UI acceptance = Patrik's screen.** Headless snapshot/parity test is
  evidence, not acceptance (standing rule). GUI gate stays
  "unverified in Patrik's view" until he confirms.
- **No silent approximation anywhere:** unknown override, dead param,
  unmapped Python construct, invariant bypass attempt → refusal with
  reason + span. If refusing feels like it breaks the demo, the demo
  script shows the refusal — that *is* the demo.
- Report format per lane/gate, minimal: result first, evidence lines,
  skipped/unverified named, blocker/decision last. No recaps.

### 3.3 Gates and hard stops

- **Patrik gates (explicit go required, never inherited):** create/publish
  repo, push, merge to main, delete anything, spend, send/publish
  externally, touch frozen repos/Dockflow/Percy scope. Local commits on
  a work branch per gate are pre-authorized *by the build go itself* —
  if Patrik's go doesn't say that, ask once at hour 0.
- **Contract-change protocol:** `ir/types.ts`, store interface, registry,
  loss/report types frozen after hour 0:30. Change = integrator +
  affected lane owners agree in writing in `evidence/`, all lanes re-run
  tests, hash/round-trip fixtures regenerated in same commit. No drive-by
  contract edits inside a feature commit.
- **Block gates (§4):** next block starts only when exit evidence exists
  or cut-order decision is recorded. Behind schedule → cut in order
  TUI → sidecar model (keep seam+labelled stub) → GUI polish →
  emit-Python. **Never cut:** IR round-trip, refusal/loss, V2, parity,
  eject — those are the thesis.
- **Fallback triggers are timeboxed, not debated:** PGlite/MCP-SDK/GUI
  scaffold each get ≤30 min smoke; fail → named fallback (file-ledger /
  hand JSON-RPC / plain TS+DOM), decision written to `evidence/` +
  README honest-scope. Fallback taken ≠ failure; hiding it = failure.
- **Grammar frozen** to slice §1.1 subset. Anything else an agent wants
  to parse becomes a refusal fixture, not a feature.
- Secrets never read/copied/printed; existence only. No credential
  folders, no circumventing.

### 3.4 Evidence packet (per gate, `evidence/gate-<n>-<slug>.md`)

```
gate / commit / lane(s) / date-time
claims: each tier-stamped, counts real
commands: exact, exit codes
skipped + unverified: enumerated, or "none"
fallbacks/stubs active: named, labelled
cut decisions: what, why, who decided
next block unblocked: yes/no + dependency state
```

Append-only; corrections supersede with new packet referencing old,
never edit history (ledger rule applied to ourselves).

## 4. Build order tomorrow (hour blocks, T+0 = Patrik's go)

Refines slice §6 with lanes + parallel tracks. Clock times set once
Patrik picks start; blocks are elapsed, gates between blocks.

| Block | Lanes | Work | Exit gate (evidence) |
|---|---|---|---|
| **0:00–0:30** | Integrator + all read | Scaffold §1 tree; stack smoke (`scripts/smoke.ts`): Bun, PGlite, MCP SDK, python3, GUI route; freeze 5 contracts §2; AGENTS.md in | Smoke output committed; fallback verdicts written; contracts locked |
| **0:30–2:30** | A (lead), C drafts examples, E drafts legacy.py/fixtures, F verify skeleton | DSL lexer/parser/printer; L1 canonical JSON + sha256 + provenance; `slop ir show\|json\|hash`, `expand --diff` stub | Round-trip test: DSL→L1→DSL hash-equal on Counter+SnippetVault (F1 slice); parser refusal fixtures refuse |
| **2:30–4:00** | B (lead), A fixes only | Kernel interpreter: actions/queries, guards/effects/contracts runtime-enforced, hash-chained ledger (supersede, never overwrite); store + DDL from entity schema, migration diff files | Counter actions pass V1; ledger chain verifies; invariant violation refused via direct kernel call |
| **4:00–5:30** | C (lead), B support | `CrudApp<T>` preset as data + expansion; `slop explain` (effective params + provenance + dead-param INV-4); SnippetVault complete with 2 overrides | Expand diff readable; planted dead knob + unknown override refused live (F2 slice) |
| **5:30–7:30** | D (lead) ∥ E starts lift | Four surfaces from one registry: GUI (Bun+React or DOM fallback, OLED grayscale, split list/form, cmd+k, j/k/e, accent param, one responsive tree, no page titles), CLI (`--json`, schema flags, stable exit codes, completion), TUI (raw ANSI, same keymap, labelled v0), MCP stdio (tools = exposed actions/queries, JSON Schema from L1, same guards) | Parity test: same trace, 4 surfaces agree (V2); invariant impossible via any surface, tested per surface |
| **7:30–9:00** | E (lead) ∥ D polish/cut-check | Python lift subset (arith/if/match/lists/dicts/string ops) via `ast` → L1 T0; emit TS (+Py if time); `eval`/imports/IO → T2 refusal + loss report + seam offer; `foreign summarize via sidecar("python")` typed JSON-lines, timeout/cancel, `!{ai:local}` declared | 10k traces original-Py vs emitted-TS agree; eval refused; planted divergence caught, minimal counterexample (F3/F7 slice) |
| **9:00–10:00** | F (lead), integrator | `slop verify` tier report V0–V2 per definition; eject SnippetVault → standalone build+run check; README + MATURITA.md final; evidence packets complete | Eject runs without slop (F8 slice); tier report printed, counts real; acceptance checklist slice §7 all evidenced or named unverified |
| **buffer** | All | Seed data (Patrik's real snippets if provided), screenshots (GUI, expand diff, loss report, verify report, MCP session), demo rehearsal ×2 timed | 7-min arc runs clean twice; Patrik live-view check requested (last message) |

Commit per gate, message = gate + tier claims. If a block overruns
>30 min, integrator invokes cut order (§3.3) and records it — schedule
slip is data, not a reason to fake a gate.

## 5. CI gates (`.github/workflows/ci.yml`, planned — inert until push)

Runs on push/PR once repo exists. Local equivalent: `bun run verify:ci`
same steps, same order — CI must never be the first place a gate runs.
Fail-closed throughout: any step red = merge blocked, no override
without Patrik; skipped job = failed gate, named.

| # | Job | Gate |
|---|---|---|
| 1 | `typecheck` | `tsc --noEmit` strict; zero errors, zero `@ts-ignore` without linked issue+expiry |
| 2 | `boundaries` | Import-DAG check §2 (script or dependency-cruiser); cycle or forbidden import = fail |
| 3 | `unit` | `bun test` all lanes; executed count > 0 asserted; skips enumerated in summary, skip ≠ pass |
| 4 | `fixtures` | Every `fixtures/refuse-*` refused with reason; `diverge-planted` caught; success-on-refusal = fail |
| 5 | `roundtrip` | DSL⇄L1 hash-equal Counter+SnippetVault; canonical JSON deterministic across runs (same bytes, re-run diff empty) |
| 6 | `parity` | V2 surface parity: schema+recorded traces replayed interpreter vs GUI-action-path vs CLI vs MCP (+TUI headless); divergence emits minimal counterexample artifact |
| 7 | `polyglot` | Lift legacy.py → emit TS → 10k seeded traces agree; loss report for eval fn = refused, snapshot-matched |
| 8 | `verify-report` | `slop verify` exits 0 only if V0+V1+V2 claims all evidence-backed; report uploaded as artifact, tier-stamped |
| 9 | `eject` | Eject SnippetVault to temp dir, `bun install && bun run build/start` smoke **without slop on path** (INV-10); hand-edited generated file (hash mismatch) = fail |
| 10 | `hygiene` | Secret scan (gitleaks or equiv.), lockfile committed + frozen install, line-count report vs 4–6k budget (warn >6k, fail >8k), no TODO/FIXME without owner+date |

- Matrix: Linux CI + (if available) Windows runner for determinism
  (hash/canonical bytes identical Win/Linux — F1 kill criterion).
  macOS optional; Patrik's Mac is demo machine, verified live, not by CI.
- Artifacts per run: verify report, parity/polyglot counterexample if
  any, eject tree, evidence packet. Retention default; evidence packets
  in-repo are the durable record, CI artifacts are convenience.
- Branch protection (proposed, Patrik approves at repo creation):
  main requires jobs 1–9 green + integrator review; force-push off;
  merge = Patrik gate regardless of green (green CI ≠ done, standing rule).
- Performance smoke (non-blocking day one, reported): cold start,
  Counter action latency, 10k-trace wall time. Numbers in evidence,
  no thresholds invented before first measurement.

## 6. Open decisions blocking hour 0 (Patrik, slice §10)

1. Repo: `slop` local-only vs public; location/machine. *(publish gate)*
2. GUI: React+Vite attempt 30 min vs plain DOM from start. *(rec: try, fallback named)*
3. Sidecar `summarize`: local model vs labelled stub tomorrow.
4. Demo seed: Patrik's real snippets vs invented seed.
5. Start time + builder split (Annie/Percy lanes §3.1 assignment) —
   and the build go itself.

Until 5 lands: this file is the whole deliverable. Nothing scaffolded.

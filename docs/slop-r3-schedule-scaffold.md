# slop round 3 — corrected schedule, lanes, scaffold, CI, PRD amendments

Date: 2026-12-27. Status: **plan only. Nothing built, no repo created,
no push/merge/publish authorized by this file.**
Inputs: `slop-r2-adversarial-audit.md` (P0 #1–#6, P1 #7–#11),
`slop-r2-adr00-daemon.md` (ADR-00), `slop-r2-verification-spikes.md`.
This file supersedes, for schedule/scaffold/lanes/CI/PRD-status only:
alignment index §5 blocks, scaffold tree/DAG/lanes/CI as previously
written, and every "local/private repo, publish closed" statement
(Patrik ordered a public repo 2026-12-27 — audit #1). It does not
re-decide ADR-00's daemon design or the verification spec's counts.

Committed rung: **L2** — GUI + CLI + MCP, plain-DOM GUI, emit-TS only,
no TUI, no emit-Python, no API surface. TUI is decided **out in the
tap block** (§2), not at midpoint (audit #2: midpoint TUI-in invalidates
verify/README; TUI-out forces dead-exposure edits). Any later TUI is a
new rung decision after the slice, with its own verify/rehearsal.

---

## 1. Staffing truth (adversarial-r4 A1, applied 2026-12-28)

**One staffing truth: Annie + subagents, two tracks.** This matches
r3 grammar §3 and supersedes the previous §1 of this file (4 named
builders + integrator), which described people who do not exist.
No plan in this file assumes 4 builders, human builders, or Percy.
If Patrik instead names 4 real builders at T1, the old 11:15
single-day variant may be reinstated only by that recorded tap
plus a re-priced schedule — never by silently reading old text.

| Role (named) | Who | Lanes (sequential within track) |
|---|---|---|
| Track K — kernel track | 1 Annie-spawned subagent, instance recorded in gate log at build gate | A parser/IR → B kernel/store/ledger/**daemon** → C presets |
| Track S — surfaces track | 1 Annie-spawned subagent, instance recorded in gate log at build gate | D CLI/GUI/MCP clients → E polyglot → F verify/eject (F harness skeleton drafted early, §3) |
| Integrator | Annie (non-feature) | contracts freeze, rung file, CI, evidence, gate log, seal holder; writes no lane feature code |
| Sealed-fixture author | 1 further subagent that authored **no** lane code | F1/F2/F7/F10 sealed fixtures (§2 prep day) |
| Patrik | human | 30-min tap block, midpoint F11 (45 min), rehearsal; not a builder, never sealed-fixture author |
| Percy | **not assigned** | stays Dockflow unless Patrik explicitly reassigns him and records the Dockflow pause |

Subagent lanes are not 4× throughput: tracks share one integrator
merge queue, one context budget, and correlated failure modes
(adversarial-r4 #7). Lane write scopes (§5) stay exclusive per
lane; within a track they are worked sequentially, so cross-lane
integration inside a track is a handoff to self, and cross-track
integration (daemon ↔ surfaces) is the real queue.

Sealed-fixture independence, downgraded to the truth (A1): fixtures
are **timing-sealed, same-model** — authored by a subagent that
wrote no lane code, hashes committed before mechanisms freeze,
integrator holds seals. That proves timing and non-authorship, not
blindness or independence of information. README/`slop verify`
wording must say exactly that; "independent fixtures" is banned
wording at this staffing.

**11:15 claim withdrawn.** The previous elapsed-11:15 single build
day assumed 4 builders. At real staffing the same gates/order run
over **2 build days, ≈18–20 h elapsed work total** (previous
degraded estimate ×1.8 ≈ 20:15, stated as a range, not a promise),
preceded by a separate prep day (§2). Hard stop each build day;
buffer and rehearsal keep their absolute minutes (§4) and are
never the slip absorber. **1 track only = scope cut before start**
(drop SnippetVault to Counter+seam demo, or drop polyglot emit
claim); gates are not compressed. Priority vs Dockflow /
darkfactory-new P0 / museic is a Patrik tap (§2); default until he
says otherwise: slop does not pull Percy.

## 2. Preflight re-priced (adversarial-r4 A2): tap block + prep day

The old "90-min preflight" (P1–P11) was a prep day mislabelled —
audit #2's failure moved earlier. It is deleted. Preflight is now
two separately priced parts, in order. **Build clock starts only
after prep-day exit evidence exists**, not when taps end.

### 2.1 Patrik tap block — 30 min, decisions only

| # | Decision | Default if Patrik defers |
|---|---|---|
| T1 | Priority this week (Dockflow / slop / DF P0; museic ASAP stands) + staffing truth §1 confirmed | slop does not start; no Percy pull |
| T2 | Naming/public: `slop` + `slop-lang` fallback, LICENSE choice, SECURITY/contribution stance, gates that stay closed (merge, registry publish, spend) | no repo creation, no push |
| T3 | Rung L2 + TUI out + PRD amendment annex §7 ratified | no scaffold |
| T4 | **Critical-path slip choice (A3, §3.2): drop-SnippetVault vs add-a-day**, chosen now, not mid-slip | drop-SnippetVault |
| T5 | Maturita lead artifact / language / authorship sentence (or explicit default: standalone slop arc) | standalone arc, no combined claim |
| T6 | Midpoint (45 min) + rehearsal times booked for build days | schedule slides whole, never shrinks |
| T7 | Build gate **last**, after T1–T6 recorded | partial ratification = no scaffold |

Approval order is T1→T7 with build gate last (supersedes every
build-gate-first list; merging the tap lists themselves is
approval-packet item 1, not this section).

### 2.2 Integrator prep day — evidence, no Patrik time except T-block

One working day for integrator + tracks, after the tap block.
Each row exits on evidence, not assertion; unfinished rows block
the build clock or are deferred in writing by Patrik.

| # | Work | Owner | Exit evidence |
|---|---|---|---|
| D1 | Name availability + trademark sanity executed (GitHub/npm), fallback qualified name confirmed if needed | Integrator | availability result recorded |
| D2 | Public-safety rule written: synthetic seed only, real snippets local-only, evidence redaction, secret scan before first push + CI, `MATURITA.md` public-or-local, fallback hosting | Integrator | rule in README/AGENTS draft |
| D3 | Contracts amendment checklist applied + re-frozen (expose defaults, `compute:local`, `artifact_hash`, density diagnostic, scope line, daemon RPC + codes, dead enums refuse, substrate/1 annex C1/C5 ledger genesis seq 1) | Integrator, tracks review own shapes | checklist every line ticked; examples regenerated |
| D4 | Naming sweep `fw/`/`forge`→`slop`, one app-ID rule, one generated dir `.slop-data/`, no env config layer, `.df` marked framework-phase | Track K | grep evidence clean in normative positions |
| D5 | F6 smoke on demo machine: Bun + pinned PGlite, DDL subset, Czech/non-BMP round-trip, rollback | Track K | smoke output recorded; fallback verdict written either way |
| D6 | Sealed fixtures authored + committed (F1/F2/F7/F10), hashes + counts + class lists to integrator | Sealed-fixture author | commitment record before mechanism freeze; wording "timing-sealed, same-model" |
| D7 | Expose sets frozen: Counter + SnippetVault `expose=[gui,cli,mcp]` at L2; `api`/`tui` in expose = dead-surface refusal | Integrator | in rung file (§6) + app sources |
| D8 | Canonical fixture corpus present in scaffold plan (substrate/1 C1, 28 cases) | Integrator | corpus file + CI job named |

Prep day is not build day 0 and its hours are not in §3 elapsed.
Calling it "90 minutes" anywhere is a defect (grep gate).

## 3. Corrected schedule — 2 tracks, 2 build days, walking skeleton

Gate order and gate evidence are unchanged from the 4-builder
plan; staffing, elapsed, and day split are re-priced (§1).
Times are elapsed work targets per day, not promises; §3.2 slip
rule governs lateness. Critical path is sequential and named:

```text
Track K: parser/IR → kernel/store/ledger → daemon ─┐
Track S: CLI client → GUI → MCP proxy ─────────────┴→ F9 real gate
         → SnippetVault completion → verification → freeze
         → buffer → rehearsal ×2 → evidence
```

Track S cannot pass surface gates before Track K's daemon wraps
the real kernel; Track S work before that (shells, harness, trap
corpus, lift corpus) is explicitly labelled fixture/stub until the
gate that makes it real. No gate claims a surface, action, or
parity that does not exist yet.

### Build day 1 — core + surfaces + F9 + midpoint (target ≈9–10 h)

| Block | Work (track) | Exit gate (evidence, not vibes) |
|---|---|---|
| 1. Scaffold | Tree §5 exactly; rung file L2; CI rung-aware skeleton (§6); synthetic seed; pre-push secret scan. Integrator: CI/rung. | Tree matches §5; CI green at L2 with skipped-by-rung neutral; scan clean. No feature code. |
| 2. F9a stub spike | K: daemon lock/token/HMAC/hello/status/stop + hardcoded Counter handler, **labelled `STUB`** in code, log, evidence. S: CLI client + GUI shell against stub; trap/lift corpus drafting; verify harness skeleton. | F9a wording fixed: *"transport + single-owner state proven on a hardcoded stub; proves nothing about DSL, kernel, registry, guards, or MCP."* Stub deletion scheduled in block 3. Kill: transport/lock failure → architecture decision before kernel code. |
| 3. Core (G1) | K sequential: DSL parser + L1 IR (Counter + SnippetVault subset), provenance, round-trip; then kernel + registry + PGlite store/ledger txn **replacing stub handler**; DDL generation; preset manifests + CrudApp skeleton. S: GUI plain-DOM from descriptor fixture (labelled fixture), lift corpus edge lists. | **G1:** Counter parses → expands → kernel `inc`/`get` in-process (oracle, labelled, not a surface) → ledger append (seq from 1, substrate/1 C5) + chain verify + rebuild hash-equal. F1 round-trip ×2 incl. sealed fixture. Stub gone (grep). |
| 4. Daemon + CLI/GUI (G2a) | K: daemon wraps real kernel (exposure re-check, strict args, idempotency, GUI HTTP). S: CLI real, then GUI real (bootstrap/call/poll, palette, j/k/e, live params); eject skeleton on Counter; lift/emit-TS starts. | **G2a:** CLI inc visible in already-open GUI ≤2 s; schema-mismatch refusal names both hashes; ejected Counter builds/runs clean, no slop on PATH (or L6 relabel here). F2 sealed dead knob refused. |
| 5. MCP + F9 real | S: MCP stdio proxy from RegistryDescriptor. K: daemon support, SnippetVault actions + `summarize` seam. | `tools/list` exact; destructive absent without opt-in; MCP call through daemon, ledger actor `mcp:…`. **F9 real gate:** MCP inc visible via fresh CLI + open GUI; concurrent 100+100 exact; chain + rebuild verify; auto-start race; kill -9 recovery. Kill = divergence/loss/second daemon → architecture decision, re-estimate; not "try harder". |
| 6. Midpoint | **45 min, Patrik present, booked (T6).** F11: GUI unscripted, live parameter change, add field/action from docs only, explain subsystem back — timed. Burn-rate + rung confirmation (L2 stands, TUI out). | F11 verdict in Patrik's words; GUI meh/dead-knob = cut scope to GUI/teachability same hour. Day-2 plan re-priced from actuals, in writing. |

Day 1 hard stop after midpoint + gate log. Unfinished block 5
does not eat the night: §3.2 slip rule fires instead.

### Build day 2 — completion, verification, freeze, rehearsal (target ≈8–10 h)

| Block | Work (track) | Exit gate |
|---|---|---|
| 7. Completion | K: SnippetVault complete via CrudApp, daemon hardening. S: GUI floor complete (OLED grayscale, split list/form, cmd+k, one responsive DOM tree, no page titles, adjustable ratio/accent/keybind persisted); lift + emit-TS complete, loss report; parity harness ready. | SnippetVault CRUD via GUI+CLI+MCP on one store; `slop explain` param count = manifest count, 0 dead. |
| 8. Verification | S (F lane) owns, K fixes own lanes: Mode A 1,000 × 3 challengers + Mode B ≥60 steps; gui-dom ≥30 or `unverified` line; trap corpus 10,000 per-class; lift-refusal ≥28, 0 silently approximated; eject final (Counter required). | Verify report per verification grammar; divergences = minimal counterexample + regression fixture, never re-run-until-green. Unverified class/surface = printed line. Fixture wording: "timing-sealed, same-model". |
| 9. Freeze | Full verify; README/`MATURITA.md` numbers generated from evidence; claim grep; public-safe evidence packet; thesis sentence = rung reached. | Numbers match evidence hashes; grep clean; rung/verify/README agree mechanically (§6). No additions after freeze. |
| 10. Buffer | 45 min, fixed position (§4). Gate failures/fixes only. | Spend logged against named gate failures; unspent stays unspent. |
| 11. Rehearsal | 60 min, Patrik present: two arcs, second network-disabled, recorded fallback captured. Start time booked so rehearsal is not run by exhausted builders at hour 10+ of a single day (adversarial #10). | Two clean 7-min arcs at declared rung, beats timed, beat-cut order pre-agreed. |
| 12. Tail | 30 min: evidence/fallback packaging, wording swaps if rehearsal forced a cut, gate log close. No feature work. | Final evidence packet + rung declaration committed (push only under T2 terms). |

### 3.1 Leaf cuts (pre-agreed, in order)

For non-critical-path overrun, cut in order: (1) SnippetVault
eject (→ L6 wording); (2) `summarize` seam (roadmap, out of demo);
(3) gui-dom → `unverified (no runner)` line, claim capped at "GUI
action path"; (4) trap classes reduced with per-class
`unverified (no subject)` lines, never silently; (5) SnippetVault
→ Counter + one CrudApp entity. Never cut: daemon ownership, F9
real gate, front-door parity at declared surfaces, buffer,
rehearsal. These cuts are leaves; they do not fix a critical-path
slip — §3.2 does.

### 3.2 Critical-path slip rule (adversarial-r4 A3)

Critical path = parser → kernel → store/ledger → daemon → CLI →
GUI → MCP → F9. It has no leaf cut. Rule, chosen at T4 before the
build clock starts, invoked mechanically, not renegotiated
mid-slip:

- **Trigger:** G1, G2a, or F9 gate >30 min late against its block
  target, or day-1 hard stop reached before F9 passes.
- **Pre-chosen consequence (T4, default first):** either
  (i) **drop SnippetVault entirely** — demo becomes Counter +
  seam, SnippetVault wording/thesis swapped same commit, day 2
  re-planned around verification/rehearsal; or
  (ii) **add a build day** — day 3 inserted before verification
  block, midpoint/rehearsal re-booked, total elapsed restated.
- Buffer (45 min) and rehearsal (60 min) are immovable under both
  options; they never absorb critical-path overrun.
- Two critical gates late = stop and Patrik decides; continuing
  on hope is not an option the schedule offers.
- G1 first-try-integration risk is priced by the day split itself:
  parser, kernel, store, daemon are sequential on Track K, so G1
  lateness is visible on day 1 while the T4 choice can still be
  executed — not discovered at midpoint.

## 4. Buffer + rehearsal protection (audit #2)

- Buffer (day 2 block 10, 45 min) and rehearsal (block 11,
  60 min) are **fixed-position, never-cut**. Overrun before freeze
  triggers §3.1 leaf cuts or the §3.2 critical-path rule; it does
  not move or shrink buffer/rehearsal.
- Buffer spend rule: named gate failure + fix + re-verify only. No
  features, no polish, no "while we're here". Unspent buffer is not
  converted to scope.
- Rehearsal: two full arcs, timed per beat (surfaces/parity →
  preset/refusal → lift/emit → seam → eject), second network-disabled,
  recorded fallback captured in run 2. Beat-cut order agreed before
  run 1. F11 defendability repeated; second failure cuts demo to what
  Patrik can defend.
- Pre-defense re-rehearsal gate (adversarial-r4): before spring-2027
  defense, re-run rehearsal on pinned deps + current machine/OS/Bun/
  PGlite; drift = finding, not surprise. Date set when maturita
  format/dates are known (currently unknown in mined sources).

## 5. Scaffold tree + import DAG (audit #4)

Plain-DOM GUI, daemon path, manifest-as-data, rung-gated files
**absent** at L2 (not scaffolded-and-inviting): no `emit-python.ts`,
no `tui.ts`, no `store/migrate.ts`, no `file-ledger.ts`. They are
created only by a rung-change commit that also updates §6/§7.

```text
slop/
  LICENSE                    # T2 decision; absent license = no first push
  SECURITY.md                # contribution/security stance (T2)
  README.md                  # numbers generated from evidence (§3 freeze)
  MATURITA.md                # public-or-local per D2
  AGENTS.md                  # lane rules, DAG, rung, public-safety rule
  package.json  tsconfig.json  bun.lock
  slop.rung.json             # machine-readable rung (§6) — single source
  presets/
    crud-app.json            # manifest as DATA (not manifest.ts code)
    python.json              # language preset manifest (real, §3.7)
    typescript.json
  src/
    contracts/               # shapes, diagnostics, canonicalization (integrator-frozen D3)
      shapes.ts  diagnostics.ts  canonical.ts
    ir/                      # A: L1 types, hash, provenance
    parser/                  # A: DSL lexer/parser/printer (round-trip)
    kernel/                  # B: interpreter, registry, guard/effect enforcement
    store/                   # B: PGlite owner-side, DDL gen, ledger, idempotency
    daemon/                  # B (daemon owner): server, lifecycle, lock, tokens,
      server.ts  lifecycle.ts  auth.ts  gui-http.ts   # RPC + GUI HTTP (ADR-00 §3–§5)
    client/                  # D/B-shared: RPC client lib (connect procedure ADR-00 §3.4)
      rpc-client.ts
    presets/                 # C: expansion functions + dead-param detector
      expand.ts  dead-param.ts
    surfaces/                # D: clients only — never execute action bodies
      cli.ts                 # argv → client
      mcp-proxy.ts           # stdio JSON-RPC → client (holds no store)
      gui/
        index.html           # shell, no app data/schema/token baked in
        gui.css              # OLED grayscale, adjustable vars
        gui.ts               # plain DOM, one responsive tree, palette, j/k/e,
                             # bootstrap/call/ping, token from URL fragment
    polyglot/                # E: python lift, emit-ts, loss composition
      lift-python.ts  emit-ts.ts  loss.ts
    verify/                  # F: front-door harness, trap corpus, report
      parity.ts  trap-corpus.ts  report.ts
    eject/                   # F: eject emitter (Counter-class at L2)
    cli-entry.ts             # dispatcher: slop <app> <verb|action>
  apps/
    counter/counter.slop     # hand-declared, expose=[gui,cli,mcp]
    snippet-vault/snippet-vault.slop
    legacy/legacy.py         # lift subject + declared probe helpers
  fixtures/
    crud-expand.slop         # referenced by contracts; now actually in tree
    coercion/  trap-edges/   # authored tables (sealed bundles live outside tree, D6)
  tests/
    daemon-f9-concurrent-inc.test.ts
    daemon-autostart-race.test.ts
    daemon-schema-mismatch.test.ts
    daemon-auth-refusal.test.ts
    daemon-idempotency.test.ts
    daemon-crash-recovery.test.ts
    daemon-exposure-recheck.test.ts
    daemon-no-store-open.test.ts   # structural: surfaces import no PGlite/kernel
    store-f6-ddl-subset.test.ts
    front-door-parity.test.ts      # Mode A/B (verification §1)
    parser-roundtrip.test.ts
  evidence/                  # redacted packets only (D2); hashes + counts
  scripts/
    secret-scan.*  check-dag.*  check-rung.*
  .gitignore                 # .slop-data/, daemon.json, node_modules — never committed
```

Reserved verbs (one normative dispatch table, in contracts):
`serve status stop gui mcp run expand graph ir explain eject verify
completion help version` + action names. `slop <app> serve` = foreground
daemon (GUI + internal RPC only, says so); auto-start on surface verbs;
`status`/`stop` never start; pure inspect verbs never contact daemon.
`completion` is reserved-but-refused at L2 (named refusal, not dead
code). GUI action endpoint is loopback HTTP guarded per ADR-00 §4.4
(token header, Host/Origin checks, no cookies/CORS) and is **not**
the API surface; docs say so plainly (audit #6).

### Import DAG (CI-enforced, audit #4)

```text
contracts  ← everyone (types/shapes only; contracts imports nothing)
ir         ← parser, kernel, presets, polyglot, verify, eject
parser     ← kernel(load), cli-entry(inspect verbs), verify
kernel     ← daemon ONLY (+ verify oracle, labelled oracle)
store      ← daemon ONLY
daemon     ← cli-entry (serve verb) ONLY
client     ← surfaces/*, cli-entry
surfaces/* ← cli-entry ONLY; surfaces import client + contracts types
             NEVER kernel, store, daemon, parser-execution, PGlite
presets    ← kernel(load/expand), verify
polyglot   ← verify, cli-entry(inspect), eject
gui.ts     ← browser only; talks HTTP to daemon; imports no src/ code
             except shared contracts types erased at compile time
```

Violation = CI red (§6 job 2), including transitive imports. This is
the structural form of "no surface executes action bodies".

### Lanes → exclusive write scopes

| Lane | Owns (write) | Never edits |
|---|---|---|
| A parser/IR | `src/parser/`, `src/ir/` | kernel, daemon, surfaces |
| B kernel/store/**daemon** | `src/kernel/`, `src/store/`, `src/daemon/` | surfaces, presets, polyglot |
| C presets | `src/presets/`, `presets/*.json` | parser, kernel |
| D surfaces | `src/surfaces/`, `src/client/` (B reviews RPC changes) | kernel, store, daemon |
| E polyglot | `src/polyglot/`, `apps/legacy/` | kernel, surfaces |
| F verify/eject | `src/verify/`, `src/eject/`, `tests/` | mechanism code under test |
| Integrator | `src/contracts/` (frozen D3; changes = amendment + re-freeze), `slop.rung.json`, CI, `evidence/`, `AGENTS.md`, README/MATURITA numbers | lane feature files |

Cross-lane need = request to owner + gate-log entry, never a drive-by
edit. Contracts changes after D3 require integrator amendment record
and re-run of affected gates (staleness rule, verification §3.1).

## 6. CI — rung-aware from first commit (audit #1, #9)

Single machine-readable rung declaration, read by CI, `slop verify`,
AC generation, and README numbers — never hardcoded counts:

```jsonc
// slop.rung.json
{ "rung": "L2", "surfaces": ["gui", "cli", "mcp"],
  "emit": ["ts"], "store": "pglite-daemon", "eject_target": "counter",
  "api": "off", "tui": "absent" }
```

Job outcomes are three-valued: `pass`, `fail`, `skipped-by-rung`
(neutral, printed, never counted as pass, never red). At L2:

| Job | L2 | Rule |
|---|---|---|
| 1 secret scan + public-safe seed/evidence scan | required | Also pre-push (D2); failure blocks push |
| 2 DAG/import check (§5) + `daemon-no-store-open` | required | Transitive; surfaces→kernel/store/PGlite = fail |
| 3 typecheck + unit tests | required | — |
| 4 parser round-trip + F1 fixture | required | Hash-equal ×2 |
| 5 daemon F9/F6 fixtures (§5 tests) | required | Concurrency, race, mismatch, auth, idempotency, crash |
| 6 front-door parity Mode A/B | required, surfaces from rung file | L2 = gui-http/cli/mcp; gui-dom separate line; TUI job `skipped-by-rung` |
| 7 trap corpus per-class + lift-refusal | required | 12 class rows always printed; emit-Python rerun `skipped-by-rung` |
| 8 eject independence | required, target from rung file | L2 = Counter; SnippetVault eject `skipped-by-rung` unless rung declares it |
| 9 rung/evidence consistency | required | Verify output, README numbers, evidence hashes, surface counts all derive from `slop.rung.json`; mismatch = fail (stale green is a harness bug) |
| 10 line-count report | report-only | NFR-2 demoted to reported metric (§7); no warn/fail threshold fiction |
| — API surface, TUI parity, emit-Python, Postgres-server, brainless/offline | `skipped-by-rung` | Printed with rung reason; claiming any = job 9 fail |

Rung change = one commit updating `slop.rung.json` + thesis sentence
+ §7 statuses + demo script together (same-commit swap), then full
CI + verify + rehearsal re-run. Partial swaps are job-9 failures.

## 7. PRD amendment table — 18 REQs, exact (audit #5)

IDs immutable; each row is a supersession record. Status key:
**amended** = text below replaces PRD text at all rungs;
**rung** = obligation derived from `slop.rung.json`;
**deferred** = not in slice, refusal/roadmap wording only.
Until T3 ratifies this table, "PRD canonical" must not be claimed.

| # | REQ | Status | Amended text (exact) |
|---|---|---|---|
| 1 | REQ-501 (M) | rung | Surfaces generated from one registry = rung-file surface list. L2: GUI+CLI+MCP. TUI joins only by rung change. (JTBD-1/GOAL-1/thesis four-surface wording is rung-derived the same way; GOAL-1 "every clause" = every clause at declared rung.) |
| 2 | REQ-504 (S) + AC-2 + metrics | rung | TUI is stretch/deferred at L2. AC-2 and pass/fail metrics are rung-parameterized: surface count, both-apps requirement, and eject target read from `slop.rung.json`. Priority, AC, and metric may not contradict: cut order cuts the AC in the same commit. |
| 3 | REQ-502 (M) | amended | GUI is plain TS+DOM+CSS, one responsive DOM tree (mobile-first reflow, no separate trees). Adjustable in slice: layout ratio, accent, keybinds — live-applied and persisted (GUI prefs local; app params via manifest). Context menu and full every-element adjustability deferred, named as such. No React in slice. |
| 4 | REQ-503 (M) | amended | CLI verbs = §5 reserved table (`serve status stop gui mcp run expand graph ir explain eject verify completion help version` + actions). Shell completion deferred: reserved verb refuses by name at L2. |
| 5 | REQ-507 (S→M at L2) | amended | Cmd+k palette is committed GUI floor at L2 (priority raised explicitly; no silent inversion vs REQ-501). Palette lists gui-exposed actions from daemon descriptor. |
| 6 | REQ-301 (M) + INV-9 | amended | Honest claim: preset = manifest (data, `presets/*.json`) + hand-written expansion function. "Presets are data" / "`CrudApp<T>` is data" / general preset engine: unproven, roadmap wording only. |
| 7 | REQ-203 (M) + INV-2 | amended | Expansion is inspectable via diff (`expand`/`explain`). Reversible expansion/undo deferred; no reversibility claim in demo, README, or defense answers. |
| 8 | REQ-103 (M) | amended | Effects: declared rows + static composition check over core calls/builtins + runtime `ctx` enforcement; foreign/seam effects declared-only. "Inference checks declarations" is full-shape wording, absent at L2. |
| 9 | REQ-106 (S) + REQ-706 (M) | amended | One seam, one priority (M): `summarize` is extractive, effect `compute:local`. No `ai:local`, no model, no stub. Seam body unverified, declared; V2 seam traces only. |
| 10 | REQ-404 (M) | amended | Slice: DDL generation + initial schema creation only; `ddl_hash` mismatch refuses start (`SLOP-STORE-005`) with named options. Reviewed migration diffs deferred. L4 JSON fallback, if invoked, fails this REQ openly and downgrades thesis same hour. |
| 11 | REQ-603 (M) + REQ-604 | rung | Traces enter through real front doors of rung surfaces (L2: GUI-HTTP, CLI argv, MCP JSON-RPC; gui-dom subset separate). Interpreter is oracle, never a surface. Claim example counts derive from rung file; "surfaces 4 agree" only at a 4-surface rung. |
| 12 | REQ-704 (M/S split) | rung | Emit-TS (M) in slice. Emit-Python (S) is first cut, deferred at L2, `skipped-by-rung` in CI/verify. One ID, rung-derived halves, never both claimed at L2. |
| 13 | REQ-707 (M) | amended | No sort builtin in slice; datetime is UTC-only RFC 3339. Sort-stability/timezone fixtures deferred with the semantics; fixtures exist only for semantics that exist. |
| 14 | REQ-801/802 (M) + AC-7 | rung | Eject target from rung file. L2: Counter-class eject required (readable TS handlers, GUI+CLI, schema, DDL, tests; TUI/MCP/ledger-history declared loss). SnippetVault eject only if declared; otherwise L6 wording, exactly one wording at a time. |
| 15 | REQ-902 (M) | amended | Layout follows §5 tree of this file (daemon, client, plain-DOM GUI assets, preset JSON, rung file), superseding slice §4 tree. |
| 16 | REQ-903 (M) | amended | Commit per gate follows §3 gates of this file (G1, G2a, F9, midpoint, freeze, rehearsal), superseding slice §8.2 blocks. Push/merge only under T2 gate terms. |
| 17 | NFR-2 | amended | 4–6k line budget deleted as a requirement (daemon ≈530 prod + ≈500 test/spike lines, plain-DOM GUI, front-door harness, language manifests were never in it). Line count is a reported metric in CI job 10 and evidence. |
| 18 | NFR-4/5 | amended | Offline except declared seams; there is no sidecar model and no stub, so no stub-labelling obligation exists in slice. Any future model/stub re-enters via rung change with labelling requirements restored. |

Also fixed by this annex: INV-8 surface list is rung-derived (it
already omitted TUI); REQ-101's nonexistent "§5.1.1" citation is
corrected to the contracts section it meant, in D3.

## 8. What this file does not decide

License choice, repo name if availability fails, Percy/priority
order, maturita lead artifact/language, critical-path slip choice
(T1–T7 tap block, §2.1); daemon design (ADR-00, ratification tap);
verification counts (verification spec stands); any build/push/
merge authorization. Staffing §1 is the plan unless Patrik names
4 real builders at T1 and the schedule is re-priced in writing.
If a tap fails or prep-day evidence (§2.2) is missing, the build
clock does not start — that is the schedule working, not slipping.

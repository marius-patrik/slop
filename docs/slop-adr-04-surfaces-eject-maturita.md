# slop ADR-04 — Surfaces, multicall, eject, maturita demo, naming

Date: 2026-12-27
Status: **Proposed, pre-build.** Nothing in this file authorizes a build,
a repo creation, or a publish. Each ADR below becomes Accepted only when
Patrik ratifies it; until then it is the recommended decision, recorded
so the build (if/when authorized) does not re-litigate it mid-flight.
Scope: GUI / CLI / TUI / MCP / API surfaces, the multicall entry point,
`eject`, the maturita demo, and the name **slop**. IR, presets, tiers,
and transpilation mechanics belong to the sibling ADR files and are
assumed here, not re-decided.

Sources (read for this file, all in this directory):

- `slop-vertical-slice-plan-2026-12-27.md` — the one-day slice: thesis,
  scope, stack, demo apps, cut order, acceptance checklist.
- `forge-improved-design-2026-12-27.md` — invariants INV-1…INV-10,
  verification tiers V0–V4, multicall + modes, eject, spikes F1–F8.
- `framework-universal-transpiler-design-2026-12-27.md` — projections
  table (§9), exposure legality from effects/guards (§8.2), surface
  registry + declared degradation (§5.4), eject as source emission (§7.3).

Where slice and long-term design differ (DOM before Rune, raw-ANSI TUI
before ratatui, API specified but off), this file records both and names
the phase boundary instead of pretending they are the same decision.

## Decision index

| ADR | Decision in one line |
|---|---|
| 04.1 | One action/query/view registry; every surface is a projection, none is hand-written per app |
| 04.2 | GUI: semantic view IR → DOM adapter in the slice; Rune is a later adapter, never load-bearing |
| 04.3 | CLI: schema-derived subcommands/flags, `--json` envelope, stable exit codes |
| 04.4 | TUI: raw-ANSI v0 in the slice, labelled as such; same keymap preset as GUI |
| 04.5 | MCP: stdio server, exposed actions/queries as tools, identical guards; agent parity is structural |
| 04.6 | API: first-class surface in the registry, **off by default**, not in slice acceptance |
| 04.7 | Multicall: one entry point, reserved verbs + action dispatch; mode orthogonal to surface |
| 04.8 | Eject: readable standalone source, tested without slop; one-way, loss declared |
| 04.9 | Maturita demo: 7-minute live arc + recorded fallback; tier-labelled claims, limitations first-class |
| 04.10 | Name is **slop** locally (CLI, extension, repo); publish is a separate gate |

Cross-cutting rules every ADR below inherits (not repeated per ADR):
INV-1 no silent semantic loss; INV-3 no ambient authority, exposure
derived from effects + guard; INV-4 no dead parameters (including dead
exposure entries and dead keybindings); INV-5 no status without
evidence, mock stamped never live; INV-8 human/agent parity — same
actions, guards, and ledger on every surface; INV-10 eject always
possible. A surface that cannot express a definition degrades by a
declared rule in its adapter manifest and says so in the loss report;
silent omission is a bug, not a degradation.

---

## ADR-04.1 — One registry, surfaces are projections

- Status: Proposed
- Date: 2026-12-27
- Deciders: Patrik (ratification pending)

### Context

The slice thesis is: declare once → one canonical L1 IR → the same
actions run in GUI, CLI, TUI, and MCP with identical guards/effects.
That clause is only true if there is exactly one place where an action's
signature, effects, guard, contracts, and tests live, and every surface
is generated from it. The historical failure mode (per-app hand-written
CLI flags, a GUI button that bypasses a guard the API enforces, an MCP
tool with wider authority than the human surface) is precisely what
Patrik's app standards and INV-8 exist to prevent. Forge §5.3 and the
transpiler design §5.4/§9 already specify surface adapters with declared
capabilities and degradation; the slice needs the smallest honest
version of that, not a shortcut around it.

### Decision

1. The **registry** — the set of L1 definitions (entity, action, query,
   view) with signatures, effect rows, guards, contracts, provenance,
   and tier stamps — is the only source any surface may read. No surface
   adapter may define its own action, flag, route, tool, or validation
   rule. If it is not in L1, it does not exist on any surface.
2. **Exposure is data**: `expose = [gui, tui, cli, mcp]` on the app
   definition (a preset parameter with provenance, per ADR-04.6 for the
   API default). Exposure legality is computed from effects × guard ×
   surface (L2); an illegal exposure (e.g. a `secrets` effect projected
   to MCP without guard + redaction) is a load-time refusal naming the
   definition, surface, and effect — not a runtime surprise.
3. Every surface executes through the **same kernel path**: guard check
   → contract `requires` → effect enforcement → action body → contract
   `ensures` → hash-chained ledger append. Surfaces differ only in
   input encoding and output rendering. There is no surface-private
   fast path, including for the GUI.
4. **Parity is tested, not asserted**: the V2 differential trace harness
   replays schema-generated and recorded traces through each exposed
   surface's action path and the interpreter reference; divergence
   produces a minimal counterexample fixture and blocks the tier claim
   (slice §1.7). The claim reads `create: V2 (traces 1000, surfaces 4
   agree)`, never a bare ✓.
5. Inspect surfaces (`verify`, `explain`, `ir`, `graph`, `expand`,
   `eject`) are surfaces too: generated from the same registry, subject
   to the same no-dead-parameter rule, and listed in `slop --help`
   alongside app actions so the tool describes itself truthfully.

### Alternatives considered

- **Hand-written surface per app, shared library underneath.** Rejected:
  parity becomes discipline instead of structure; the maturita claim
  ("parity is structural, not discipline") would be false.
- **GUI-first, other surfaces generated from the GUI.** Rejected: inverts
  the dependency; CLI/MCP inherit GUI-shaped compromises and the view IR
  becomes the de-facto semantic IR.
- **Expose-all by default (dashboard D4 precedent).** Not adopted for
  slop: D4 was Patrik's call for his own single-operator dashboard;
  a framework that projects authority to agents/networks by default
  violates INV-3. The reconciliation is recorded in ADR-04.6 rather
  than silently resolved here.

### Consequences

- Positive: adding a surface is writing one adapter against the
  registry contract; adding an action lights it up everywhere it is
  exposed, with guards, schemas, and tests already attached. The
  counter-fixture "invariant violation impossible via any surface"
  (slice §7) is testable as stated.
- Negative: the registry contract must be designed before any surface
  feels finished; early GUI work cannot cut corners the registry does
  not yet express — it must extend the IR or declare a degradation.
- Neutral: surface-specific polish (GUI layout parameters, TUI density,
  CLI help text) lives in adapter/preset parameters with provenance,
  adjustable per standing UI rule, never as forked logic.

### Compliance / verification

- Parity test in slice acceptance: same trace, four surfaces agree (V2).
- Refusal fixture: an action with an unguarded `secrets` effect exposed
  to MCP must refuse at load with a named reason.
- Dead-surface check: an `expose` entry for a surface with no adapter,
  or a keybinding for an unexposed action, is an INV-4 error.

### Revisit when

A surface needs semantics the registry cannot express (streaming,
canvas/GPU components, collaborative presence). The fix is an IR
extension with conformance fixtures, not a surface-private escape —
escape hatches must still declare input events, an agent-readable
snapshot, and a TUI/CLI fallback (transpiler design §4.2).

---

## ADR-04.2 — GUI surface: semantic view IR, DOM adapter first

- Status: Proposed
- Date: 2026-12-27
- Deciders: Patrik (ratification pending)

### Context

Views in the DSL are semantic (`list`, `form`, `split`, `keymap`), never
renderer widgets (forge §4). The long-term design names Rune (Anomaly,
native GPU, pre-release, pinned, Windows unverified) as GUI adapter #1
with DOM/WASM as #2; the slice plan inverts the order for one-day
reliability: Bun-served React 19 + Tailwind DOM adapter, OLED grayscale,
split list/form, cmd+k palette, j/k/e keys, accent parameter, one
responsive tree, no page titles. Both are consistent with the same
decision — renderer is an adapter — at different phases. Patrik's
standing rules apply: every UI element mentioned becomes adjustable
(parameter, persistence, context menu), mobile-first means one
component tree reflowing up, and UI acceptance is his live view, not a
screenshot or probe count.

### Decision

1. The GUI consumes **view IR only**. Layout is slop's own constraint
   vocabulary (`split(ratio)`, `list`, `form`, `field`); no React, DOM,
   or Rune type may appear in L1 or in a `.slop` file. Renderer swap =
   adapter swap, demonstrated in the slice by the timeboxed fallback
   (Vite/React 30 min → plain TS+DOM, same view IR) if scaffolding
   friction appears; the fallback decision is written down, not improvised.
2. Slice GUI parameters (all in the preset manifest, all observable,
   INV-4): `layout.ratio`, `theme.accent`, density, keymap profile.
   Defaults: OLED grayscale, no purple, accent badge off, icons visible
   in icon+text mode, no page titles. A parameter that changes nothing
   observable is a compile error, not a settings-page decoration.
3. The command palette (cmd+k) lists **exposed actions, permission-
   filtered** — the same list an agent sees via MCP (ADR-04.5). The
   palette is the shared human/agent surface rendered for humans; it is
   generated, never curated per app.
4. GUI state that matters (selection, form values bound to entities) is
   store state or declared view state with an agent-readable snapshot;
   purely ephemeral trivia may stay component-local. Headless snapshot
   (tree + a11y) is evidence for tests; it is **not** acceptance.
   Acceptance = Patrik exercising it live (slice §7, last item).
5. Degradation is declared per view node in the adapter manifest (e.g.
   editor field → textarea in DOM v0, → `$EDITOR` handoff in TUI).
   Undeclared degradation discovered in testing is a defect against
   INV-1, filed as a counter fixture.

### Alternatives considered

- **Rune first, even in the slice.** Rejected for the slice only:
  pre-release pin + unverified Windows path is exactly the friction a
  one-day build cannot absorb; spike F/S6 (Rune pin reality) gates it
  later. The IR does not change when Rune lands.
- **Server-rendered HTML strings, no client framework.** Viable fallback
  (decision 1), rejected as primary: keyboard-first dense operator
  surface with palette and split views wants a real component tree;
  but it remains the named fallback, not a failure mode.
- **Separate mobile component tree.** Rejected outright: standing rule,
  one tree reflowing up.

### Consequences

- Positive: the slice GUI proves the view-IR claim precisely because it
  is the *least* exotic adapter; if DOM and (later) Rune render the
  same view IR, the abstraction is real.
- Negative: DOM-first means native-feel polish (GPU rendering, native
  menus) is explicitly out of slice scope and must be said so in the
  demo, not papered over.
- Neutral: Tailwind-subset styling compiles to style tokens resolved by
  the adapter; the DSL never contains raw CSS.

### Compliance / verification

- Same `SnippetVault` view definition renders list+form with the
  `layout.ratio` override applied; changing the parameter changes the
  render (dead-parameter detector would flag it otherwise).
- Keyboard-only completion of create/search/select in the GUI, same
  keymap preset as TUI (ADR-04.4), conflict = load error naming both
  bindings.
- Patrik live-view check recorded before any "GUI done" claim.

### Revisit when

Spike S6 passes (Rune builds on Patrik's Windows + Mac at a pinned rev,
headless snapshot deterministic) — then Rune becomes an additional
adapter behind the same view IR, and this ADR is amended, not replaced.

---

## ADR-04.3 — CLI surface: schema-derived, scriptable, stable

- Status: Proposed
- Date: 2026-12-27
- Deciders: Patrik (ratification pending)

### Context

The CLI is both a human surface and the scripting/agent fallback when
MCP is unavailable. Slice form: `slop <app> <action> --flags --json`,
schema-derived flags, stable exit codes, generated shell completion.
Forge §7.1 adds the multicall form `./vault <action> …` for a built app
binary (ADR-04.7). The CLI must not become a second, sloppier API:
validation, guards, and error shapes are the registry's (ADR-04.1),
rendered for a terminal.

### Decision

1. **Flags are generated from the action schema**: parameter name →
   `--kebab-case`, schema constraints (`@len`, range, enum) → validation
   with the same error text the GUI form shows, `@default` → flag
   default shown in `--help`. No hand-written flag parsing per action.
   Unknown flag, missing required parameter, and constraint violation
   are usage errors (exit 2) that name the parameter and constraint.
2. **`--json` on every action/query**, one envelope shape everywhere:
   `{ "ok": true, "result": …, "meta": { "ir_hash": …, "ledger_event": … } }`
   or `{ "ok": false, "error": { "code": …, "message": …, "definition": … } }`.
   Human output is the same data rendered; there is no information in
   human mode that `--json` lacks, and no secret in either (secret refs
   render as refs, never values).
3. **Stable exit codes**, part of the public contract, documented in
   `--help` and the README: `0` success; `2` usage/validation; `3`
   guard refused; `4` contract/invariant/conflict; `5` seam/foreign
   failure (timeout, sidecar crash); `6` store unavailable; `70`
   internal error (a bug, with definition id + trace id printed).
   Codes are never reused for a different meaning; new failure classes
   get new codes.
4. **Idempotency**: mutating actions accept `--idempotency-key`; replay
   with the same key returns the original result and ledger event
   instead of double-applying. (Required by the API/MCP surfaces too;
   defined once here because CLI is where it is easiest to test.)
5. **Completion is generated** (bash/zsh/fish) from the registry at
   build/`slop completion` time, including app and action names from
   the loaded definitions — never a hand-maintained list that drifts.
6. Queries are read-only by effect row, enforced: a query whose effects
   include a write does not load, so `slop vault search` can never
   mutate, whatever the body claims.

### Alternatives considered

- **Interactive prompts as the primary input mode** (forms → prompts).
  Rejected as primary: unscriptable, untestable in traces. Prompts may
  fill missing required parameters on a TTY, but flags/`--json` are the
  contract and what V2 traces exercise.
- **Free-form JSON argument only** (`slop vault create '{…}'`). Rejected
  as sole mode: hostile to humans and shell completion; accepted as an
  additional `--input-json` path validated against the same schema.
- **Exit code 1 for everything.** Rejected: agents and scripts need to
  distinguish "fix your input" (2) from "guard said no" (3) from
  "retry later" (5/6) without parsing prose.

### Consequences

- Positive: CLI traces are the cheapest V2 surface to generate and
  replay; the parity harness leans on it. Shell scripts and agents get
  a contract stable enough to depend on.
- Negative: schema changes are CLI breaking changes; renaming a
  parameter renames a flag. Mitigated by definition-id stability,
  aliases declared in the schema (with deprecation), and `slop explain`
  showing the flag mapping — not by freezing schemas.
- Neutral: help text comes from definition docs in L1; undocumented
  actions show signature + effects, which is honest rather than blank.

### Compliance / verification

- Counter fixtures: unknown flag, constraint violation, guard refusal,
  and invariant violation each produce the documented exit code and
  envelope, on the CLI exactly as the equivalent GUI/MCP attempt fails.
- `slop counter inc --by 2 --json` and the GUI increment produce the
  same ledger event shape and the same resulting value (V2 trace).

### Revisit when

Streaming/job actions need progress + cancellation on the CLI
(`--watch`, Ctrl-C → cooperative cancel token); the envelope gains a
streaming variant then, versioned, without breaking the single-result
shape above.

---

## ADR-04.4 — TUI surface: honest v0, same keymap, first in cut order

- Status: Proposed
- Date: 2026-12-27
- Deciders: Patrik (ratification pending)

### Context

Long-term: ratatui/crossterm adapter rendering the same layout IR with
declared degradation (transpiler design §9). Slice: raw ANSI/alt-screen
list+detail, same keymap preset, explicitly **no ratatui/Rust tomorrow**
and labelled TUI v0 (slice §1.6). The TUI is also first in the slice cut
order if the day runs behind — which creates a honesty obligation: the
thesis sentence claims four surfaces, so cutting the TUI downgrades the
claim, it does not quietly redefine it.

### Decision

1. Slice TUI is a **raw-ANSI adapter over view IR**: alt-screen,
   list+detail split honoring `layout.ratio` as column proportions,
   j/k move, `e` edit, cmd+k equivalent (`:` or ctrl+k, declared in the
   keymap preset — terminal reality, recorded as degradation), `q` quit
   with terminal state restored on every exit path including errors.
2. **Same keymap preset as GUI**, conflict-detected at load (two
   bindings, same chord = error naming both; no silent last-wins).
   A binding whose action is not exposed to TUI is an INV-4 dead-
   parameter error, not a key that does nothing.
3. **Labelled v0 in the product**: TUI header/footer or `slop explain`
   states `tui: v0 (raw ANSI adapter)` and lists declared degradations
   (no mouse, editor field → `$EDITOR` handoff or inline single-line,
   no color beyond grayscale+accent). The label is generated from the
   adapter manifest, so it disappears only when the adapter actually
   changes.
4. **Cut-order honesty**: if the TUI is cut from the slice build, the
   demo and README claim three surfaces + TUI as roadmap with its spike,
   and the V2 report reads `surfaces 3 agree`. Shipping a fake or
   screenshot-only TUI to preserve the number four violates INV-5 and
   is worse than cutting it.
5. Brainless/SSH TUI (forge §7.3: versioned protocol, schema-hash
   handshake, offline outbox) is **not** slice scope. Slice TUI runs
   against the local kernel like every other surface. The protocol is
   designed in the forge doc; this ADR only reserves the surface name
   so local and remote TUI are one adapter with two transports later.

### Alternatives considered

- **ratatui via a Rust sidecar in the slice.** Rejected: imports the
  Rust toolchain into a Bun/TS slice day for one surface; the adapter
  boundary is what is being proven, not the widget library.
- **A JS TUI framework (Ink/blessed-class).** Rejected for the slice:
  dependency + abstraction weight disproportionate to list+detail;
  raw ANSI keeps the adapter visibly thin, which is the point. Revisit
  if v0 interaction needs outgrow it before ratatui lands.
- **Drop TUI from the design entirely.** Rejected: keyboard-first dense
  operator surface is a standing Patrik standard, and TUI-over-SSH is
  the brainless-mode payoff in the long-term design.

### Consequences

- Positive: TUI proves view-IR portability to the most constrained
  renderer; if list/form/keymap survive ANSI, the abstraction is not
  secretly DOM-shaped.
- Negative: raw ANSI means hand-rolled resize, redraw, and input
  parsing — real bug surface (flicker, broken restore) for a demo.
  Mitigated by narrow scope (list+detail only) and the cut-order rule.
- Neutral: color is grayscale + accent parameter, same tokens as GUI;
  terminals without color degrade by declared rule.

### Compliance / verification

- Create/search/select completed keyboard-only in TUI against the same
  store the GUI shows; ledger events indistinguishable by origin surface
  except the recorded surface field.
- Terminal restored after normal quit, guard refusal, and forced error.
- If cut: README/demo/V2 numbers say three surfaces (decision 4) —
  checked in slice acceptance, not left to memory.

### Revisit when

The Rust kernel phase starts: ratatui adapter replaces raw ANSI behind
the same view IR, v0 label drops via manifest change, and brainless
transport (spike F5) is evaluated on its kill criterion.

---

## ADR-04.5 — MCP surface: agent parity with identical guards

- Status: Proposed
- Date: 2026-12-27
- Deciders: Patrik (ratification pending)

### Context

MCP is where INV-8 (human/agent parity) becomes demonstrable: an agent
increments the counter the GUI shows, through the same guard, writing
the same ledger. Slice: stdio server (`@modelcontextprotocol/sdk`, or
hand-rolled JSON-RPC if SDK friction — 30-minute smoke gate), tools =
exposed actions/queries with JSON Schema from L1. Forge/transpiler
designs add: exposure legality from effects (a `secrets` effect blocks
MCP projection without guard + redaction), capability attenuation, and
rmcp in the Rust phase. The risk this ADR guards against is MCP as a
privileged backdoor: wider authority, weaker validation, or unlogged
effects because "it's just the agent".

### Decision

1. **Tools are generated from exposure, nothing else**: every action or
   query with `mcp` in its effective `expose` set becomes one MCP tool
   named `<app>.<definition>` (e.g. `snippet-vault.create`), input
   schema = the L1 parameter schema rendered as JSON Schema, description
   = definition docs + effect row + tier stamp. Unexposed definitions
   do not appear in `tools/list`; there is no MCP-only tool and no
   generic "run anything" tool.
2. **Same kernel path, same guard, same ledger** (ADR-04.1 decision 3).
   The MCP caller identity is a guard principal like any other;
   destructive or irreversible actions rely on the guard + contract,
   never on the MCP client's confirmation UI, which slop does not
   control and must not assume.
3. **Errors are typed and identical**: a validation/guard/invariant
   failure returns the same error code + definition id the CLI envelope
   carries (ADR-04.3), as an MCP tool error — not a stack trace, not a
   prose apology, and never a silent empty result.
4. **Transport**: stdio in the slice (local agent, no network listener,
   no auth surface to get wrong on day one). The SDK-vs-hand-rolled
   choice is made at the slice smoke gate and recorded; the tool
   contract above is identical either way, which is the point of
   generating it. Network MCP (HTTP, auth, capability negotiation)
   arrives with the API surface rules (ADR-04.6), not before.
5. **Queries as tools in the slice; resources later.** Slice exposes
   queries as read-only tools (simplest parity story). MCP resources
   (subscribable store snapshots) are a later adapter feature; when
   added they are projections of the same queries, not a second read
   path with its own semantics.
6. Foreign/sidecar actions exposed to MCP carry their declared effects
   (e.g. `summarize ! { ai:local }`) in the tool description, and seam
   timeout/cancel behavior is the seam contract's, surfaced as typed
   errors (exit-code class 5 equivalent), not hangs.

### Alternatives considered

- **Hand-written MCP server per app.** Rejected: same argument as
  ADR-04.1; parity by discipline, drift by default.
- **Expose-all to MCP in dev, restrict in release.** Rejected as a
  default: dev is where agents actually run with real data; the guard
  model must be exercised there or it is fiction. Patrik can explicitly
  widen `expose` per app — as data, with provenance, visible in
  `slop explain`.
- **Agent-only superuser tool for convenience.** Rejected outright:
  violates INV-3/INV-8 and would invalidate the maturita parity claim.

### Consequences

- Positive: the demo moment — agent acts via MCP, GUI updates, ledger
  shows it — is structural, repeatable, and trace-verified (V2 includes
  the MCP path). Any MCP client becomes a slop surface for free.
- Negative: tool descriptions/schemas are only as good as definition
  docs; undocumented actions make poor tools. Mitigated by generating
  description from signature + effects + contracts even when prose docs
  are absent, and by definition-site tests doubling as examples.
- Neutral: MCP protocol evolution is absorbed in the adapter; L1 does
  not know MCP exists.

### Compliance / verification

- `tools/list` output equals the exposed set from `slop explain`
  (diffed in test); removing `mcp` from `expose` removes the tools.
- Guard-refusal and invariant-violation traces produce identical error
  codes via MCP, CLI, and GUI paths (V2).
- Planted fixture: unguarded `secrets`-effect action with `mcp` exposed
  refuses at load (shared with ADR-04.1).

### Revisit when

Network MCP or multi-principal agents arrive: then capability
attenuation per principal, audit identity in the ledger, and the
schema-hash handshake (forge §9.7) become requirements, gated by the
same spike discipline as brainless mode (F5).

---

## ADR-04.6 — API surface: first-class in the registry, off by default

- Status: Proposed
- Date: 2026-12-27
- Deciders: Patrik (ratification pending)

### Context

The transpiler design projects one package to HTTP API with generated
OpenAPI and guard-based auth (§9); forge's CrudApp manifest defaults
`expose` to `[gui, tui, cli, api, mcp]` while its worked example
deliberately turns api off, and the slice does the same
(`SnippetVault` exposes gui/tui/cli/mcp; API is absent from slice
acceptance). The open decision carried in both docs: explicit
per-surface exposure (framework recommendation) vs expose-all
(dashboard D4 precedent) vs dev-open/release-explicit. The API is the
surface where this matters most, because it is the first one that
implies a network listener, authentication, and other people's clients.

### Decision

1. **API is a registry surface from day one, an adapter later.** The
   `expose` vocabulary includes `api`; L2 legality computation covers
   it; `slop explain` reports it. But the slice ships **no HTTP API
   adapter** and claims none: slice acceptance is four surfaces
   (GUI/CLI/TUI/MCP), and `expose` containing `api` in the slice is an
   INV-4 dead-surface error (no adapter), not a silent no-op.
2. **Exposure default is explicit, API off.** New apps expose nothing
   until declared; the CrudApp preset default is amended from forge's
   `[gui, tui, cli, api, mcp]` to `[gui, tui, cli, mcp]` with `api`
   opt-in per app. This resolves the carried open decision for slop:
   explicit per-surface, no dev/release split. (Dashboard D4 expose-all
   remains Patrik's call for that app; it does not transfer to a
   framework other people — and agents — build on.)
3. When the adapter lands (post-slice), its contract is fixed now so
   definitions written today do not paint it into a corner:
   queries → `GET`, actions → `POST` (mutating, idempotency-key header
   required, ADR-04.3 decision 4), schema → OpenAPI generated from L1,
   errors → the same typed codes as CLI/MCP mapped to HTTP status by a
   declared table, schema hash in a response header, versioned path
   prefix derived from the app definition version.
4. **No unauthenticated network serve, ever, by default.** The API
   adapter refuses to bind a non-loopback interface unless a guard
   principal scheme is configured; loopback-only dev serve is labelled
   as such in CLI output. `slop serve` (ADR-04.7) inherits this rule
   for API + network MCP + webhooks together.
5. Workers/webhooks/DB-server projections (transpiler design §9) follow
   the same pattern: named in the registry vocabulary, off by default,
   adapters gated by spikes, dead-surface error until then. Postgres
   itself is the store (PGlite embedded in the slice), not a generated
   "DB surface" claim.

### Alternatives considered

- **Ship a minimal REST adapter in the slice** (it is, mechanically,
  the easiest surface). Rejected: easy to build, expensive to claim —
  auth, CORS, versioning, and abuse surface would enter the demo
  without the guard story being finished, and the slice day is already
  full. The registry-first decision keeps the option cheap later.
- **Expose-all including API, dashboard-style.** Rejected above
  (decision 2): network authority by default violates INV-3.
- **Leave API out of the vocabulary until built.** Rejected: definitions
  and `expose` sets written now would need migration later, and
  `slop explain` could not report the deliberate absence — which is
  itself demo material ("api deliberately off", forge §4).

### Consequences

- Positive: the security posture is defensible at maturita and in real
  use; the demo can show exposure as a deliberate, inspectable choice.
  Adding the adapter later is additive — no definition changes.
- Negative: "one package, every surface" is, in the slice, four
  surfaces + a specified fifth; the README/demo must say exactly that
  (ADR-04.9), or the claim overreaches the evidence.
- Neutral: OpenAPI generation is an L3 projection like MCP schemas;
  no hand-maintained API docs to drift.

### Compliance / verification

- Slice test: `expose = [gui, tui, cli, mcp, api]` refuses at load
  naming the missing adapter (dead-surface fixture).
- `slop explain snippet-vault` shows api as available-but-off with
  provenance (preset default vs explicit override).
- Post-slice adapter gate: parity traces extended to the API path and
  the loopback/auth refusal fixture pass before `api` leaves the
  dead-surface list.

### Revisit when

A real consumer needs HTTP (Dockflow integration, mobile companion,
webhook receiver). Then the adapter is built to decision 3's contract
behind its own spike, and this ADR's status for the adapter (not the
default) is amended.

---

## ADR-04.7 — Multicall entry point; mode orthogonal to surface

- Status: Proposed
- Date: 2026-12-27
- Deciders: Patrik (ratification pending)

### Context

Forge §7.1 keeps Gemini's multicall idea and specifies it: one binary,
`./vault` (GUI), `./vault tui`, `./vault serve`, `./vault <action>`,
`./vault verify`, `./vault explain|ir|graph|eject`; mode
(`full|embedded|brainless|hybrid`) orthogonal to surface. The slice is
Bun+TS, not a compiled binary: `src/cli.ts` is the multicall dispatch
(`gui|tui|serve|verify|ir|explain|eject|<action>`), invoked as
`slop <app> <action>`. Two invocation shapes (tool-with-app vs
app-as-binary) and two axes (surface × mode) need one dispatch contract
or they will collide — starting with an action literally named `verify`.

### Decision

1. **One dispatch implementation, two invocation shapes.** Slice shape:
   `slop <app> <verb-or-action> …`. Built-app shape (later, compiled or
   shimmed): `./<app> <verb-or-action> …`, where the app is implied by
   argv[0]/shim. Both resolve through the same dispatcher against the
   same registry; behavior, exit codes, and envelopes are identical.
   The slice may ship the app shape as a generated shim script; it must
   not fork logic to do so.
2. **Reserved verbs**, owned by slop, never available as action names:
   `gui`, `tui`, `serve`, `verify`, `explain`, `ir`, `expand`, `graph`,
   `eject`, `completion`, `help`, `version`. An app defining an action
   with a reserved name is a load-time error naming the collision, with
   the escape hatch spelled out: rename, or invoke via the explicit
   `run <action>` form which the dispatcher always accepts for any
   action. No silent shadowing in either direction.
3. **Bare invocation defaults are declared, not guessed.** `slop <app>`
   with no verb starts the GUI if `gui` is exposed, else prints help
   with the exposed surfaces listed (exit 2). `./<app>` follows the same
   rule. In a non-TTY context bare invocation never starts a GUI/TUI;
   it prints help — scripts get determinism, humans get the app.
4. **Mode is orthogonal and explicit**: `--mode full|embedded|brainless|hybrid`
   or build-time profile, resolved before surface dispatch, reported by
   `slop explain` and in `verify` output. Slice implements `embedded`
   (PGlite; JSON-file ledger fallback labelled non-canonical if the
   smoke gate fails) and treats `full` as same-DDL-not-run; `brainless`
   and `hybrid` are dead-mode errors in the slice (INV-4 applied to
   modes), specified in forge §7.3, gated by spike F5. Mode never
   changes action semantics — only where the store/kernel lives.
5. **`serve` is the network verb** (API + network MCP + workers/
   webhooks when those adapters exist) and inherits ADR-04.6 decision 4:
   loopback by default, refusal to bind externally without a guard
   scheme, schema-hash handshake for connecting clients. In the slice,
   `serve` runs only what exists (GUI server) and says so; it does not
   pretend to serve an API that ADR-04.6 defers.

### Alternatives considered

- **Separate binaries per surface** (`vault-gui`, `vault-cli`, …).
  Rejected: multiplies version-skew and install surface; multicall with
  shims gives the same ergonomics with one artifact and one version.
- **Action names win over reserved verbs** (app can shadow `verify`).
  Rejected: breaks the inspectability guarantee — `verify` must always
  mean verify, especially when debugging a hostile or broken app.
- **Mode inferred from environment** (DB reachable → full, else
  embedded). Rejected: silent mode drift is the brainless-protocol
  failure forge §7.3 exists to prevent; mode is declared and reported.

### Consequences

- Positive: one artifact to version, sign, and eject-check; the demo
  can show GUI/TUI/CLI/MCP/verify/eject as one program, which is the
  multicall claim made visible. Reserved-verb rule keeps the tool
  self-describing under any app.
- Negative: argv[0] dispatch and shim generation are platform-sensitive
  (Windows especially); the slice's shim is best-effort and labelled,
  the compiled binary is the real fix in the Rust phase.
- Neutral: `slop` the tool and `<app>` the built artifact share the
  dispatcher; `slop verify` (tool self-check) vs `slop <app> verify`
  (app verification) are distinguished in help text to avoid confusion.

### Compliance / verification

- Fixture app with an action named `verify` refuses at load; the same
  action renamed, or invoked via `run`, works.
- `slop counter inc`, `./counter inc` (shim), and MCP `counter.inc`
  produce identical results and ledger events in the parity trace.
- `--mode brainless` in the slice exits with the dead-mode error naming
  spike F5, not a connection attempt.

### Revisit when

Compiled single-binary distribution lands (Rust kernel phase): argv[0]
multicall becomes native, brainless/hybrid modes are evaluated under
F5's kill criterion (silent drift or lost action = kill), and this ADR
is amended with the protocol versioning details from forge §7.3.

---

## ADR-04.8 — Eject: readable standalone source, one-way, loss declared

- Status: Proposed
- Date: 2026-12-27
- Deciders: Patrik (ratification pending)

### Context

INV-10: eject always possible; the framework is a ratchet, not a roach
motel. Slice: `slop eject` emits readable TS app + schema + DDL +
README of decisions; the ejected app builds and runs without slop,
checked in slice acceptance (spike F8 slice). Transpiler design §7.3:
source emission must be idiomatic (formatters run, target naming/error
idioms), distinct from artifact emission nobody reads; eject is
generated→owned, recorded, IR link severed explicitly. Forge §9.8:
every release ejects the reference app and builds it without the
framework; lock-in measured, kept at zero.

### Decision

1. **Eject output is a standalone project**, for the slice:
   TypeScript source for entities/actions/queries/views (DOM GUI +
   CLI entry; TUI/MCP included only if their adapters can emit readable
   source — otherwise listed as not-ejected in the README, see
   decision 3), the entity schema, generated Postgres DDL + migrations,
   pinned `package.json`, and `README.eject.md`. It must build and run
   with **no slop import, no slop runtime, no network fetch of slop
   artifacts** — verified by building in a clean directory with the
   slop package absent, in slice acceptance and thereafter in CI.
2. **Readable means idiomatic**: emitted code passes the target
   formatter, uses target naming/error idioms, carries comments where
   the definition carried docs/contracts, and preserves definition-site
   tests as ordinary tests in the ejected project. Ugly-but-correct is
   acceptable for L3 artifacts; eject is source mode and is held to the
   higher bar, because a human is expected to own it next.
3. **Loss is declared, in the output**: `README.eject.md` records the
   source IR hash, eject date/tool version, and exactly what does not
   come along — preset provenance graph beyond the recorded decisions,
   verification tier machinery (tests come; the V2 harness does not),
   surfaces not emitted, foreign/sidecar definitions (copied as-is with
   their seam contract documented, or flagged as manual-port items),
   and ledger history (data export is a separate, explicit operation;
   eject moves code, never silently moves or drops data). Secrets are
   never emitted; secret refs become documented environment/config
   requirements.
4. **Eject is one-way and recorded.** The ejected tree is owned source;
   slop does not track, sync, or re-import it automatically. Re-entry
   is the ordinary lift path (T0/T1/T2 with loss report) if ever wanted.
   The original `.slop` definitions are untouched by ejecting — eject
   is a projection, not a move — so ejecting twice, or ejecting to
   evaluate and discarding, is always safe.
5. **Eject refuses rather than approximates** (INV-1): a definition
   that cannot be emitted honestly (T2 native body with no source
   available, undeclared degradation) blocks eject of that app with a
   named list, unless the author explicitly accepts the itemized loss
   (`--accept-loss <ids>`), which is then recorded in
   `README.eject.md`. There is no `--force` that skips the list.

### Alternatives considered

- **Eject = zip of generated artifacts + runtime.** Rejected: that is
  distribution, not eject; lock-in with extra steps, fails INV-10's
  intent and spike F8's kill criterion (eject needs hand fixes — or
  the framework — to run).
- **Round-trippable eject** (edit ejected source, sync back to IR).
  Rejected: bidirectional sync between two sources of truth is the
  conflict generator Patrik's one-canonical-everything rule exists to
  prevent. Lift-back as a fresh transform is the honest path.
- **Eject later, after the framework matures.** Rejected: eject is the
  load-bearing trust claim and a maturita demo beat; retrofitting it
  onto a framework that assumed lock-in is how it never ships. Slice
  scope keeps it small (one app, TS target) but real.

### Consequences

- Positive: adoption risk collapses — trying slop cannot strand an app.
  The eject test is also a continuous audit of emission quality: if
  ejected code rots, CI says so.
- Negative: emission quality is a permanent tax on every IR/preset
  feature (each must answer "how does this eject?"), and some features
  will eject as documented loss rather than code. That tax is the
  price of INV-10 and is accepted explicitly.
- Neutral: ejected apps diverge from then on; bug fixes in slop do not
  flow into ejected trees. Stated in `README.eject.md`, not discovered.

### Compliance / verification

- Slice acceptance: ejected `SnippetVault` builds + runs standalone in
  a clean directory; grep finds no slop import; seed data loads via
  the emitted DDL; create/search work in the ejected GUI/CLI.
- Fixture: app with an unemittable definition refuses eject with the
  named list; `--accept-loss` path records the acceptance in the README.
- Release gate (post-slice): reference-app eject + standalone build in
  CI on every release (forge §9.8).

### Revisit when

A second eject target exists (Rust, Python): then per-target idiom
fixtures and a target-selection parameter join this ADR; the one-way,
declared-loss, refuse-over-approximate rules do not change.

---

## ADR-04.9 — Maturita demo: live arc, recorded fallback, honest claims

- Status: Proposed
- Date: 2026-12-27
- Deciders: Patrik (ratification pending)

### Context

Patrik: the slice must be usable "tomorrow at worst, really good,
support actual maturita." The DarkFactory thesis paper is finished
(Typst, supervisor Michal Dočekal); slop is the presentable artifact +
defense material, not a paper rewrite unless Patrik decides otherwise.
Maturita is spring 2027 per current records; exact exam/defense dates
are **not** in any mined source and are not invented here. Slice §8
fixes a 7-minute arc and defense Q&A; the maturita plan adds: recorded
fallback + live run, never demo from agent prose, quantitative results
where the thesis lacked them. This ADR turns those into decisions with
failure contingencies, because a demo that only works when everything
works is not a demo plan.

### Decision

1. **The 7-minute live arc** (slice §8, adopted as-is):
   (1) problem — every app rebuilt per surface/language, AI-generated
   code unverifiable; the name lands here (ADR-04.10).
   (2) Counter declared, four surfaces same state, MCP agent acts,
   GUI reflects it, ledger shows it.
   (3) SnippetVault preset expansion diff; dead-knob override refused
   live.
   (4) `legacy.py` lift → emit TS → 10k-trace V2 agreement; `eval`
   function refused T2, loss report read aloud.
   (5) `slop verify` tier report; eject SnippetVault, run it standalone.
   (6) roadmap — Rust kernel, Rune adapter, Quint scoped to declared
   abstractions, presets/LSP for any language, DarkFactory absorption —
   each with its spike and kill criterion, named as future work.
2. **Every claim on screen is tier-labelled.** The demo never says
   "proven identical"; it says V2 differential conformance with trace
   counts, and says why equivalence in general is undecidable and
   refusal beats approximation. Limitations (interpreter speed, Python
   subset, TUI v0, no auth, single-operator, API specified-but-off per
   ADR-04.6) are a first-class slide/section, presented before Q&A
   forces them. If the TUI was cut (ADR-04.4 decision 4), the arc says
   three surfaces — the script is amended to match reality, never the
   reverse.
3. **Fallback ladder, prepared before the day**: (a) live run on
   Patrik's machine, offline-capable (pinned deps, seed data local, no
   network dependency in the arc — sidecar summarize is local model or
   labelled stub, decided before rehearsal, labelled either way);
   (b) recorded run of the identical arc, captured from a real passing
   run, not staged; (c) screenshot set (GUI, expand diff, loss report,
   verify report, MCP session) + printed tier report. Dropping a rung
   is announced plainly ("live run failed on X, here is the recording
   of the same build") — a faked-live demo violates INV-5 and, if
   noticed, costs more than any bug.
4. **Quantitative evidence pack** in `MATURITA.md` + README: lines
   authored vs generated per demo app, trace counts and surface-parity
   results, refusal fixtures and their messages, eject standalone-build
   result, parameter counts (inherited vs overridden vs dead-refused).
   Numbers come from tool output captured at rehearsal, with the IR
   hash they were measured against — not from memory or prose.
5. **Rehearsal is an acceptance gate**: full arc run twice clean,
   timed, on the presentation machine, once with network disabled.
   Patrik's live-view check (slice §7) covers the GUI; the rehearsal
   covers the arc. Defense Q&A answers (React+API comparison, DSL
   justification, Postgres/PGlite vs SQLite, novelty vs prior art —
   Quint/TLA+, MCP, tree-sitter, WASM components named honestly,
   DarkFactory relation: factory = autonomous SWE platform, slop =
   language/framework layer it will build with) live in `MATURITA.md`,
   short answers first.
6. **Scope guard**: the demo shows the slice that exists. Roadmap items
   are presented as spikes with kill criteria (F1–F8), not as features.
   No slide, screenshot, or sentence may imply Rust kernel, Rune,
   Quint verification, auth, or API serving exists in the slice build.

### Alternatives considered

- **Slides-only defense with screenshots.** Rejected: the thesis claim
  is a working system; a live multi-surface run with a refusal and an
  eject is the evidence. Screenshots are rung (c), not the plan.
- **Demo the full vision via mockups/fake surfaces.** Rejected outright:
  INV-5, and the exact false-green failure the project exists to
  prevent. A smaller true demo beats a larger staged one at a defense
  whose topic is verification honesty.
- **Rewrite/extend the thesis paper around slop.** Deferred to Patrik's
  explicit decision; default is artifact + `MATURITA.md` defense
  material supporting the finished paper, quantitative results filling
  its known hole without reopening the text.

### Consequences

- Positive: the defense story and the engineering story are the same
  story — declare once, verify by tiers, refuse honestly, eject freely —
  which is why the slice scope was chosen as it was. Failure modes are
  rehearsed, not feared.
- Negative: rehearsal + fallback capture is real work on top of the
  build day (slice buffer block); skipping it to polish features trades
  demo reliability for surface area and is explicitly the wrong trade.
- Neutral: exact maturita/defense dates remain unknown in current
  records; this ADR is date-independent and the arc is reusable for
  any earlier showing (school, supervisor) without change.

### Compliance / verification

- Two clean timed rehearsals recorded in `MATURITA.md` with date,
  machine, IR hash, and rung reached (live/recorded).
- Claim audit: every number and capability sentence in README/
  `MATURITA.md`/slides traced to tool output or labelled roadmap;
  audited before presentation, not after.
- Offline rehearsal passes (network disabled) or the network dependency
  is named and removed.

### Revisit when

Defense date/format is confirmed from school sources, or Patrik decides
the paper is reopened — then timing, slide count, and paper/demo split
are amended here with the confirmed constraints.

---

## ADR-04.10 — Naming: slop

- Status: Proposed (local use); publish naming is a separate gate
- Date: 2026-12-27
- Deciders: Patrik (ratification pending)

### Context

Prior names: FORGE (Gemini blueprint codename; collides with
DarkFactory/factory vocabulary — forge §1.7) and `fw` (placeholder CLI
in the transpiler design). The slice plan names the framework/language/
tooling **slop**, CLI `slop`, files `*.slop`, repo `slop` (local first;
publish = Patrik gate). The joke is load-bearing in the demo: AI slop is
the problem statement (unverifiable generated code, rebuilt per surface);
slop-the-framework is the answer — declare once, verify by tiers, refuse
what cannot be translated honestly. "Slop that prevents slop" is the
one-line thesis a maturita committee remembers.

### Decision

1. **Name: slop.** Lowercase everywhere: CLI `slop`, extension `.slop`,
   repo/package `slop`, docs title case only where grammar requires.
   No backronym is invented; the name means what it says and the README
   explains the joke in the first paragraph, next to the thesis
   sentence, so the irony is framed before a reader frames it for us.
2. **FORGE and `fw` are retired** as names for this system. Forge
   remains the name of the design document that improved the blueprint
   (historical), `fw` remains a placeholder in older docs; new docs,
   code, and CLI help say `slop`. No rename sweep of historical docs —
   provenance over tidiness — but no new material uses the old names.
3. **Local-first, publish-gated.** The name is adopted for local repo,
   CLI, and demo immediately upon ratification. Public use (GitHub
   repo visibility, package registry, domain) is a separate explicit
   Patrik decision, preceded by an availability check (GitHub, npm/
   crates.io as relevant, trademark sanity) whose results are recorded
   — availability is **not** asserted in this ADR because it has not
   been checked. If a blocking collision exists, the fallback is a
   qualified name (`slop-lang`, `slopfw`) chosen then, with CLI name
   kept as `slop` if at all possible.
4. **Tone rule**: the name is playful, the claims are not. Docs, error
   messages, and the demo keep the joke to the name and the opening
   framing; everything else is precise, tier-labelled, and boring where
   boring is correct. Error messages never joke about the user's code.
   In formal contexts (thesis, defense) the name is introduced once
   with its rationale and then used plainly, like any other tool name.
5. **Identifiers derived from the name** follow one pattern so they are
   guessable: `slop.toml`/app definition in `.slop` files, `slop.lock`
   (pins), `.slop/` (generated/cache, hash-checked, never hand-edited),
   `README.eject.md` (ADR-04.8), env prefix `SLOP_`. New derived names
   extend the pattern or justify deviating in their own ADR.

### Alternatives considered

- **Keep FORGE.** Rejected: collides with DarkFactory/factory naming in
  the same system, sounds like every other dev tool, and carries the
  inflated Gemini claims this design explicitly replaced.
- **Keep `fw`.** Rejected: unsearchable, unpronounceable, placeholder
  energy; a maturita committee cannot remember or repeat it.
- **Neutral coined name** (invented word, clean trademark path).
  Rejected for now: loses the thesis-in-the-name, which is doing real
  explanatory work in the demo; revisit only if the publish-time
  availability check (decision 3) forces it.
- **Serious descriptive name** ("verified polyglot framework" class).
  Rejected: describes the category, not the point; the honesty machinery
  is the differentiator and `slop` names the enemy it defeats.

### Consequences

- Positive: memorable, demo-friendly, self-explaining problem framing;
  short CLI name; extension and repo name match the tool. The name
  itself enforces humility — a framework called slop cannot credibly
  overclaim, which aligns with INV-5.
- Negative: pejorative first impression in formal/professional contexts;
  search results for "slop" are noisy (qualified queries needed);
  possible existing projects with the name (unchecked — decision 3).
  Mitigated by framing (decision 1), tone rule (decision 4), and the
  publish gate.
- Neutral: Czech audience needs the English slang explained once
  ("slop" = nekvalitní AI-generovaný obsah); the demo script includes
  that sentence rather than assuming it.

### Compliance / verification

- Slice repo, CLI `--help`, README, and `MATURITA.md` consistently use
  `slop`/`.slop`; no `fw`/`forge` in new material except historical
  references.
- Before any publish: availability check recorded (GitHub, registries,
  trademark sanity) and Patrik's explicit go obtained. Until then the
  repo stays local/private per slice plan decision 1.

### Revisit when

Publish decision, or a blocking name collision is found, or Patrik
simply wants a different name — naming is his call and this ADR records
the recommendation, not a lock-in. Renaming pre-publish is cheap
precisely because decision 3 keeps it local until gated.

---

## Open questions for Patrik (ratification taps)

1. Ratify ADR-04.1…04.10 as Accepted, or amend individually? (Each is
   separable; 04.6's explicit-exposure default and 04.10's name are the
   two with real alternatives.)
2. API default: confirm `api` opt-in/off (04.6), overriding forge's
   CrudApp manifest default that included it?
3. Name publish path: keep `slop` local-only through maturita, or run
   the availability check + public repo decision before the demo?
4. Demo sidecar: local model vs labelled stub for `summarize`
   (slice §10.3) — affects rehearsal rung (a) in 04.9.
5. TUI cut threshold: if the build day slips, confirm TUI cuts first
   and the demo claim drops to three surfaces (04.4), rather than
   cutting eject or V2.

Nothing above is built or authorized by this file. Build authorization,
repo creation, and publish remain Patrik's explicit gates.

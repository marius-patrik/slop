# slop SDK — estimate to done

Three tiers. Each tier is a stopping point with its own definition of
done; later tiers assume the earlier ones actually landed and were
verified, not just merged.

## Assumptions (all tiers)

- **Max-parallel agents.** Work is fanned out across parallel agent
  tracks with exclusive write scopes and one integrator, as in the spike.
  Estimates are wall-clock under that model, not single-developer time.
  If parallelism drops, multiply accordingly — the work does not shrink.
- **Patrik review gates.** Direction-changing decisions (API shape, ADR
  approvals, GUI acceptance) wait for Patrik. Estimates assume gates are
  answered within a day or two; a parked gate parks its tier.
- **Live GUI verify = Patrik's screen.** A surface is "done" when it
  works in Patrik's actual view, not when a probe or screenshot says so.
  Every tier carries at least one such verification round, including
  fixes for what he sees.
- **No false green.** Uncompiled, unrun, or fake-bridged parts are named
  as such. A tier is not done while its headline claim rests on a stand-in.

## Tier 0 — Spike (done today, pending integrator merge + Patrik's eyes)

What's in:

- `defineComponent` declaration API; Counter declared once in TSX
  (state, actions, params, view, tests).
- Five surface projections of one `Instance`: `runCli`, `handleMcp`
  (stdio), `createApiHandler` (HTTP), `renderTui`/`runTuiKey`,
  `renderHtml`/`createReactComponent`.
- `Registry` manifest as data; `runDefinitionTests` for tests declared
  at definition.
- `.df` parameters (`parseDf`, `dfParamsFor`) with the dead-parameter
  rule enforced by `checkDeadParams`.
- Rust `counter-server` speaking JSON-lines over stdio; `RustBridge`
  client, `FakeBridge` stand-in; Counter example wiring all of it
  (`examples/counter/main.ts`), zero dependencies.

Not proven by the spike: Rust compiled/running (no cargo on the build
VM), interactive GUI in a real host, persistence, auth, any component
more complex than Counter.

## Tier 1 — Usable SDK

Goal: Patrik can build a real multi-component app with it, daily, without
fighting the SDK. Roughly **3–6 weeks** wall-clock under the assumptions
above; the wide range is mostly the Rust/codegen unknowns below.

| Work | Estimate | Notes |
| --- | --- | --- |
| Cargo toolchain + Rust side real | 2–5 days | Install/CI for cargo, compile `counter-server`, run bridge protocol tests against the real binary, fix mismatches the fake hid. Blocker for everything Rust. |
| `#[slop::function]` proc-macro | 1–2 weeks | Declare a Rust function once; macro generates bridge dispatch + signature metadata. Error messages from proc-macros are the long tail. |
| TS type codegen from Rust | 1 week | Generated `.d.ts`/client stubs from macro metadata, checked in CI so drift fails the build. Depends on proc-macro metadata shape. |
| Real React/Vite shell | 1–2 weeks | Bundled GUI host rendering `createReactComponent` output live, dev server, production build. Includes Patrik-screen verification rounds. |
| Hot reload | 3–7 days | Definition/state-preserving reload across GUI + TUI; CLI/API/MCP restart semantics. Rides on the Vite shell. |
| Persistence | 1 week | Instance state + `.df` params survive restarts (embedded store), migrations/versioning of stored state, backup/export. |
| Auth | 3–7 days | Token/session auth on API + MCP, per-surface policy, secrets never in `.df`. Minimum to expose beyond localhost. |
| Component library kinds | 1–2 weeks | Beyond Counter: list/table, form/input, async/data-loading, nested composition, layout kinds — each with definition tests and all five surfaces, or an explicit refusal where a surface can't project it. |
| API freeze + docs | 3–5 days | Freeze declaration/manifest formats, migration notes, examples per kind. Gate: Patrik approves the frozen shape. |

Dependencies: proc-macro → codegen; Vite shell → hot reload; cargo →
both Rust items. Parallel tracks can overlap the rest.

Exit criteria: a non-trivial app (several component kinds, at least one
real Rust function through the compiled bridge) running on all five
surfaces, state surviving restart, auth on, verified in Patrik's live
view. Anything less is still a spike with more code.

## Tier 2 — Full framework

Goal: the general thing — any component, functions in any language,
packaged and multi-user. Roughly **3–6 months** wall-clock, and only
meaningful after Tier 1 is in daily use; building this on spike evidence
alone would repeat the false-green pattern at framework scale.

- **Any component / any-language functions.** Generalise the definition
  format beyond TSX+Rust: function bridges for other languages via the
  same JSON-lines protocol (or generated bindings where justified),
  component kinds beyond the Tier 1 library, composition rules,
  versioning of definitions.
- **Eject / packaging.** Generate a standalone project from definitions
  (no SDK runtime dependency), package GUI/TUI/CLI as installable
  binaries/apps, signing/notarisation where the platform demands it,
  update channel.
- **Multi-user.** Accounts, roles/permissions per component/action,
  shared state with conflict handling, audit log, hosted deployment
  story. This is a product, not a library feature; it dominates the
  tier's risk.
- **Ecosystem.** Plugin/component distribution, registry hosting,
  compatibility policy, migration tooling between format versions.

Exit criteria: someone other than Patrik can install it, build with it,
and deploy multi-user — without Patrik or an agent in the loop.

## Risks / blockers

- **Cargo toolchain.** Absent on the build VM today; Rust is uncompiled
  and the bridge protocol is unproven against the real binary. Until
  Tier 1's first item lands, every Rust claim is provisional. If cargo
  can't be installed in the agent environment, Rust work moves to
  Patrik's machines and parallelism drops.
- **ADR gate for broader slop.** The full-framework tier overlaps slop's
  gated framework decisions. Tier 2 (and parts of Tier 1's API freeze)
  need Patrik's explicit ADR approvals, one by one — the spike is
  evidence for those decisions, not approval. Estimate assumes the gate
  opens when Tier 1 evidence is in; if it stays closed, Tier 2 does not
  start, by design.
- **Live GUI verify.** GUI/TUI acceptance is Patrik's screen. Each round
  can reveal work no probe caught (layout, density, dead controls).
  Budgeted as rounds inside the estimates; an unbounded number of
  "ugly/not real" rounds is the main schedule risk on the GUI side.
- **Protocol/API churn.** Manifest and definition formats will want to
  change once real components hit them. Freezing too early (Tier 1)
  or never (Tier 2) both cost; migration tooling is the hedge.
- **Scope gravity.** "Any component, any language" expands without
  bound. Tier boundaries above are the control: a capability enters a
  tier only with its surfaces, tests, and refusal behaviour, or it
  waits.

## Update 2026-12-28 (sdk3, main 83eda4f)

Landed since Tier 0/1 estimate: v2 schema-first core (actions as data,
Rust logic once, WASM+native hosts), registry surfaces CLI/MCP/API/TUI,
React+Vite GUI with component registry/multi-instance/persisted settings,
event-log persistence, enum/shape-canonical codegen, Todo/Notes/Timer
components, effects/capabilities with named refusal, bearer auth
(scopes = effects), raw-terminal TUI, hot-reload definition replace.
152 sdk tests + 10 GUI tests pass; GUI vite build ok. NOT verified in
Patrik's live view. Rust for Todo/Notes/Timer + proc-macro uncompiled
(no cargo on agent VM); only Counter wasm is a real Rust artifact.

Revised: usable SDK (Tier 1 exit) ~1-3 weeks wall-clock max-parallel —
remaining: cargo CI + compile all Rust crates/wasm for new components,
consolidate duplicate Todo/Timer examples (examples/components vs
examples/todo-v2) and duplicate auth PR #98 vs merged #99, async/streaming
actions, nested composition, API freeze + Patrik live-view rounds.
Full framework (Tier 2): still 3-6 months, ADR-gated.

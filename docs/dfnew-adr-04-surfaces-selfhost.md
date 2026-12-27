# darkfactory-new — ADR-04: surfaces, Dockflow, slop seams, fleet, self-hosting, maturita, migration

Status: **proposed alignment, 2026-12-27. No build authorized by this file.**
Decisions already locked by Patrik (cited as locked) are recorded, not
re-decided. Everything else is a recommendation awaiting ratification,
one ADR at a time: approve / amend / reject. Stop at the first
reject/amend that invalidates a downstream ADR.

Sources: `darkfactory-new-plan-2026-12-27.md` (phases P0–P5, risks,
locked decisions), `darkfactory-factory-design-2026-12-27.md` (schema,
INV-F1..F12, migration §11), `slop-alignment-index.md` (slop ADRs
**pending Patrik approval** — every slop-dependent clause below is
conditional on that approval and on the seam's phase gate).

Scope: DF-301 surfaces/parity · DF-302 Dockflow contract · DF-303 slop
seams and their order · DF-304 fleet isolation (#2727) · DF-305
self-hosting definition/gates (P4) · DF-306 maturita evidence (#2718)
· DF-307 migration from old DarkFactory.

Non-goals: no Dockflow build work (Percy builds Dockflow; Annie
coordinates only until Patrik says otherwise), no framework/harness/
model work, no repo changes to old `DarkFactory`, no `.df` syntax in
the app phase.

Authority order once ratified: Patrik live decision > plan (phases/
locked decisions) > factory design (schema/INV-F) > this file
(surface/self-hosting decisions) > slop index (only for slop-internal
shapes, only after its own ratification).


> **PROVISIONAL-UNTIL-P0-EVIDENCE (ADR rot freeze, 2026-12-28, paper
> fix 7): DF-302, DF-304, DF-305, DF-306, DF-307.** These are P3/P4
> (fleet/Dockflow/self-host/migration) and maturita-evidence designs
> specified before P0 truth-kernel evidence exists (adversarial-r4
> §3.13/P1). Provisional means: no build, no schedule commitment, no
> public claim, no downstream ADR may treat their shapes as settled.
> Unfreeze gate, per ADR: P0 negative tests green (mock/local
> evidence cannot issue a live claim, ledger replay hash-equal) +
> Patrik re-tap of that ADR against P0 as-built; until both, edits
> are allowed but ratification is not. DF-301/DF-303 are not frozen
> by this banner (301 is P0-adjacent foundation; 303 already
> conditional on slop approval). DF-306 exception: its honesty
> rules (claim ladder, recorded-reality, scope declaration) are
> adopted as maturita discipline in `maturita-arc-unified-r4.md` /
> `slop-only-fallback-arc-r6-2026-12-28.md` regardless of freeze;
> only DF-306 implementation claims are provisional. **Repo-copy
> warning:** this banner is in hidden_files only; the public
> darkfactory-new repo copy is unmarked until a sync push Patrik
> approves — do not cite the repo copy as frozen.

---

## DF-301 — Surfaces and human/agent parity: one registry, seven projections, default-deny writes

### Context

Locked (2026-12-27 20:54): GUI + CLI + TUI + MCP + API + DB server +
workers/webhooks, one registry, human/agent parity. Locked exposure
split: dashboard functions expose-all (D4); **factory writes still
gated** — D4 does not transfer to authority projection (plan §1,
factory design §7; same reasoning as slop index §3.4). The failure
mode to design against is R1: a new surface/projection eliding claim
scope and resurrecting false green (#2718 in a new costume). Slop's
alignment adds two transferable lessons: parity must be proven
through real front doors, not in-process calls (slop §3.8), and a
declared-but-unimplemented surface is a dead knob, not a roadmap
footnote (slop §3.4 dead-exposure rule).

### Decision

1. **One function registry is the only definition site.** Every
   factory capability is a registry entry: name, kind
   (query/action/pure), input/output schema (Zod → TS + JSON Schema +
   DB checks), capability requirement, exposure set, idempotency
   semantics. Surfaces are generated projections of registry entries.
   Hand-written per-surface handlers, hand-written MCP tools, and
   per-surface validation are defects, not shortcuts.
2. **Exposure is data, default-deny for writes.** A function is
   reachable on a surface only if its registry entry declares that
   surface. Factory write/action functions default to no exposure;
   each widening is an explicit registry change, ledgered. Read/query
   functions may default to the local surfaces (GUI/CLI/TUI) but never
   silently to MCP/API/webhooks. Destructive or authority-bearing
   actions (claim issue/revoke, capability grant, plan approve, run
   start/cancel, fleet mutation) require per-function opt-in for
   MCP/API exposure on top of any app-level setting.
3. **Parity means same guard, same evidence, same scope — not same
   pixels.** For any function exposed on ≥2 surfaces: identical
   capability check, identical input validation (including
   type-coercion attacks: `"2"`, `2.5`, negative, oversized int,
   unicode), identical typed error kinds, identical ledger event
   shape, and claim scope rendered un-elided on every projection
   (INV-F3). Actor identity differs (human vs agent vs app) and is
   recorded on every event (INV-F4); parity never means an agent
   inherits a human's authority — capability grants are per-actor.
4. **Surface-specific shape, registry-owned semantics:**
   - **GUI** = Dockflow panel (DF-302). No separate factory app.
   - **CLI** = `df <fn>` generated from registry; machine-readable
     envelope on every command (success carries value + ledger event
     ref; failure carries typed diagnostics), exit codes from one
     table owned by the registry spec, never per-command invention.
   - **TUI** = same registry, keyboard-first, same keymap discipline
     as GUI where applicable. P3, after CLI/API/MCP (plan §2.16);
     first surface cut under time pressure (plan §6 cut order) — if
     cut, it leaves the exposure vocabulary in the same commit
     (dead-surface rule, item 6).
   - **MCP** = tools generated from registry via official SDK; stdio
     proxy to the daemon, never a direct DB opener; destructive
     tools opt-in per function (item 2).
   - **API** = HTTP projection (`POST /v1/functions/:name` + GET
     read projections, factory design §7) with idempotency keys on
     actions, schema-hash header, typed-error mapping. No
     unauthenticated non-loopback bind, ever, by default.
   - **DB server** = read projections over Postgres only (views/
     read models for claim, ledger, fleet, diff state). **Never raw
     write access, never base-table access for surfaces.** A DB
     projection that can mutate is a second, unaudited write path
     and is refused by design.
   - **Workers/webhooks** = event projections, not interactive
     surfaces, and parity applies differently: outbound webhooks are
     generated from ledger events (signed, idempotency-keyed,
     replayable from ledger, payload = event projection with scope
     intact); inbound webhooks (e.g. GitHub) enter only as adapter
     inputs that invoke registry functions under a bound actor
     identity — a webhook is never a privileged side door around
     capability checks. Workers claim jobs from the Postgres
     `SKIP LOCKED` queue and execute registry actions; a worker that
     mutates state outside a registry function is a defect.
5. **State ownership: one daemon, surfaces are clients** (plan §3,
   slop ADR-00 lesson applied identically). One daemon owns
   Postgres/PGlite + ledger single-writer. No surface — GUI, CLI,
   TUI, MCP, API, worker — opens the DB directly. Schema-hash
   handshake on connect; mismatch = refusal naming both hashes,
   never silent drift or silent restart under a running GUI. The
   daemon's internal loopback RPC is **not** the API surface and is
   never counted or demoed as one (slop §3.5).
6. **Dead-surface / dead-parameter refusal.** Exposure naming a
   surface with no shipped adapter = load-time error, not a no-op.
   A parameter observable only on unexposed surfaces = dead override
   error. Cutting a surface (e.g. TUI under time pressure) removes
   it from exposure sets, docs, and claim wording in the same commit.
7. **Phasing follows the plan, not the surface list.** P0: registry +
   CLI/API/MCP projections of kernel functions only
   (`claim.issue/verify`, `evidence.record`, `ledger.replay`,
   `capability.grant`). P3: Dockflow panel, then TUI + webhooks +
   workers + DB read projections. A surface exists in claim wording
   only from the phase whose gate evidence covers it.

### Alternatives considered

- **Expose-all everywhere (extend D4 to factory).** Rejected:
  dashboard D4 is a single-operator convenience; factory surfaces
  project authority to agents and external callers. Expose-all kills
  the capability story and the maturita defense of it (slop §3.4).
- **Hand-written surfaces, parity by discipline/tests only.**
  Rejected: drift is the documented failure mode (factory design §2:
  hand-written MCP tools = drift). Tests catch some drift; generation
  prevents the class.
- **Surfaces open Postgres directly (DB as the API).** Rejected:
  bypasses capability checks, ledger single-writer, and scope
  rendering; makes INV-F3/F4/F6 unenforceable per surface.
- **Separate factory web app instead of Dockflow panel.** Rejected by
  locked decision (20:52, inside dashboard); see DF-302.
- **API-first, CLI/TUI as API clients with bespoke logic.** Rejected:
  registry is the definition site; API is one projection among
  seven, not the canonical one.

### Consequences

- Adding a capability = one registry entry + exposure decision;
  surfaces update by generation. Adding a surface = one projection
  adapter + parity traces; no function changes.
- Registry schema becomes a versioned contract: breaking changes are
  schema bumps with handshake refusal for stale clients, not silent
  incompatibility.
- Parity test burden is real: front-door traces per exposed surface
  (argv, HTTP, JSON-RPC, keystrokes, webhook delivery) with
  coercion/error cases, authored independently of the projection
  code where feasible (slop §3.8 sealed-fixture discipline).
- Headless operation is guaranteed: factory is fully usable via
  CLI/API/MCP with no GUI (mitigates R4 Dockflow dependency).

### Acceptance (evidence, not prose)

- P0 gate (plan §2): a `packaging-only` claim renders with scope on
  CLI JSON, API, and MCP projections; drift test in CI fails if any
  projection elides scope.
- Negative tests per surface: mock/local evidence cannot satisfy a
  live category via any surface; unexposed function is unreachable
  (not merely hidden) on each surface; capability-denied call
  produces identical typed error + ledger event shape on every
  exposed surface.
- P3 gate (plan §2): parity trace — same action via TUI/CLI/MCP/API,
  same guard outcome, same ledger event shape, executed through real
  front doors; DB projection write attempt refused; webhook payload
  for a claim event carries scope and verifies against ledger replay.
- Dead-surface fixture: registry entry exposing an unshipped surface
  fails load with a named diagnostic.

### Open

- Exact CLI exit-code table + envelope shape: adopt slop contracts
  table (slop §3.10) or factory-owned table? Recommendation: one
  shared table across `df` and `slop` CLIs if slop ratifies; factory
  does not block on it.
- API authentication mechanism for non-loopback use (token vs mTLS
  vs tailnet-only). Recommendation: tailnet/loopback only until a
  real external consumer exists; no public bind in P0–P3.
- Webhook signing scheme + retry/ordering semantics: decide at P3
  with the first real consumer; until then outbound webhooks are
  ledger-replayable and at-least-once, stated as such.

---

## DF-302 — Dockflow contract: panel as client, contract before code, coordinate-only

> **Status: PROVISIONAL-UNTIL-P0-EVIDENCE** (rot freeze 2026-12-28; see banner at top of file for unfreeze gate).

### Context

Locked: factory UI lives inside the dashboard as a Dockflow panel,
not a separate app (20:52). Percy is building Dockflow; Annie's role
is coordinate-only until Patrik says help with work (plan §5). Known
Dockflow issues (2026-12-27: WysiwygEditor merge conflict,
ToolbarRow update loop, auth 504s, pinnedTabs enterprise, menu/modal/
chip polish, location-selector icon) are Percy-side. Open identity
question: is Dockflow the ratified ultimate-app target or parallel
to it (plan §5, §9.5)? The factory plan must work either way. R4:
panel blocked on Percy-side stability; mitigation is CLI/API/MCP
first, panel last in P3, factory usable headless (DF-301).

### Decision

1. **The contract is the registry, not the panel.** The panel's API
   is exactly: registry function schemas (DF-301), claim/evidence/
   ledger event schemas (factory design §3–4), and the daemon
   handshake. No panel-private endpoints, no panel-private state
   shapes, no direct DB access from the panel. If the panel needs
   data no registry function exposes, the fix is a registry entry
   (with exposure decision), never a side channel.
2. **Transport: API primary, MCP for agents.** Panel consumes the
   HTTP API projection (queries + actions with idempotency keys).
   MCP remains the agent surface for the same functions; the panel
   does not speak MCP. Both projections are generated from the same
   registry, so this is a transport choice, not a semantic fork.
3. **No fork, no factory-owned shell.** Factory ships a Dockflow
   panel type (PRD view, gate reports, question dialogs with
   tap-answerable choice/score/noul options, task/run board,
   claim/evidence inspector with scope always visible, ledger
   timeline — plan §2.15). Dockflow owns shell, layout, auth,
   design system. Factory panel inherits whatever design system
   emerges; factory-side UI rules still bind inside the panel:
   every element adjustable (settings/drag/context-menu/
   persistence), OLED grayscale, one responsive tree, no page
   titles, scope never elided (INV-F3).
4. **Fixture honesty.** Panel work may start against the P0 registry
   with fixture data, labelled as fixture in the UI itself — never
   mocked-live, never screenshot-presented as real state. A fixture
   banner that can be styled away is a dead knob; the label is part
   of the panel's data contract (`source: fixture|live` in every
   response the panel renders, scope-style: projections never elide
   it).
5. **Versioning handshake.** Panel declares the registry schema hash
   it was built against; daemon refuses mismatched action calls
   naming both hashes (DF-301 item 5) and the panel renders that
   refusal as a first-class state, not a spinner or silent retry.
   Read projections degrade to a labelled stale view only if the
   staleness is rendered; otherwise refuse.
6. **Coordination boundary.** Annie coordinates: contract questions,
   schema changes, issue reports with evidence. Annie does not build
   Dockflow, does not patch Percy-side issues, and does not fork
   around them, until Patrik explicitly changes the boundary.
   Contract changes are proposed as registry/schema diffs Percy can
   review, not as panel code drops.
7. **Sequencing.** Panel is last in P3 (plan §2.15, R4 mitigation).
   No factory phase gate before P3 depends on the panel. If Dockflow
   stalls, factory ships headless and the panel claim simply does
   not exist yet — wording follows evidence (DF-301 item 7).

### Alternatives considered

- **Standalone factory app, Dockflow later.** Rejected by locked
  decision; also duplicates shell/auth/design-system work Percy is
  already doing.
- **Panel talks MCP.** Rejected: MCP is the agent tool surface;
  using it as UI transport conflates actor identity (human in panel
  vs agent via MCP) and weakens INV-F4 accounting.
- **Panel reads Postgres read projections directly.** Rejected:
  DF-301 item 4 — DB projections are for read models under daemon
  control; a browser-side direct DB path is an unaudited surface.
  (Server-side panel backend consuming DB projections through the
  daemon/API is the same contract, not an exception.)
- **Wait for Dockflow stability before defining contract.** Rejected:
  contract-first is what lets Percy build against something stable
  and lets factory proceed headless; instability is exactly why the
  contract must not live in panel code.

### Consequences

- Percy can build/iterate the panel against P0 registry + labelled
  fixtures without factory internals; factory can change internals
  behind the registry without panel breakage beyond handshake
  refusal.
- Any Dockflow-vs-target merger decision (open question) changes
  only the panel's host, not the contract: panel type ports to
  whichever shell wins.
- Panel UX quality is bounded by Dockflow's design system maturity;
  factory acceptance (Patrik live view) may fail on shell polish
  outside factory control — reported as such, not absorbed as
  factory green or factory failure.

### Acceptance (evidence, not prose)

- Contract test: panel action calls replayed against daemon produce
  identical ledger events to the same calls via CLI (parity trace,
  DF-301 P3 gate, GUI leg via HTTP front door).
- Fixture-labelled panel build demonstrably renders `source: fixture`
  on every data view; switching to live daemon removes it only via
  real responses.
- Schema-hash mismatch demo: stale panel build refused with both
  hashes named, rendered in-panel.
- P3 gate (plan §2): Patrik uses the panel live to approve a plan
  and inspect a claim, scope visible throughout. Probes/screenshots
  do not close this item; Patrik's screen is acceptance.

### Open

- Dockflow = ratified ultimate-app target or parallel? (Patrik,
  plan §9.5.) Affects P3 panel host only, per item 3 consequence.
- Panel state persistence ownership: Dockflow layout persistence vs
  factory-side per-user panel params (adjustable-everything rule).
  Recommendation: layout = Dockflow, factory params = registry data
  via API, so params survive shell changes and are agent-visible
  under parity.
- Real-time updates: polling vs SSE/websocket from daemon event
  stream. Decide at P3 against Dockflow's existing realtime story;
  contract must state ordering/staleness semantics either way.

---

## DF-303 — slop seams: sibling layers, shared substrate discipline, seams in fixed order

### Context

darkfactory-new (factory layer: PRD → plan → sandboxed agents →
evidence/claims) and slop (framework/language layer: declare once →
IR → surfaces, presets, lift/lower, loss reports) are siblings, not
competitors (plan §4). Order locked: app/dashboard first;
framework/harness/model later, not dead. Slop's 28 ADRs + ADR-00 are
**pending Patrik approval** (slop index §2); slop build is gated on
that approval, and darkfactory-new P0 does not depend on slop
existing. Shared substrate candidates (plan §4): canonical IR
discipline (semantic vs artifact hash), one-registry surfaces,
ledger, claim/evidence vs verification tiers (slop V0–V4),
refusal-over-silent-loss, dead-parameter/dead-surface detectors.

### Decision

1. **Shared discipline, separate systems.** The siblings share
   *discipline and vocabulary*, not a merged codebase, IR, or ledger:
   - IR discipline: both distinguish semantic identity (meaning;
     origin excluded) from artifact identity (provenance; origin
     included) — slop `semantic_hash`/`artifact_hash` (slop §3.6)
     and factory PRD-IR node identity/supersession (INV-F9/F12)
     follow the same rule with system-local schemas. Factory PRD IR
     and slop L1 IR are different IRs; neither is a subset of the
     other, and no translation between them is claimed.
   - Ledger: both append-only, hash-chained, single-writer,
     replay-reconstructs (INV-F6; slop §3.1/§3.10 merged event
     shape). Separate ledgers, separate daemons. Cross-system
     references are by digest (evidence records citing a slop tier
     report digest), never by shared tables.
   - One-registry surfaces: DF-301 adopts the same pattern slop
     ADR-04.1 defines; registry schemas are system-local, exposure/
     dead-surface rules are shared wording (DF-301 items 2, 6).
   - Refusal over silent loss: factory gates/reconciler refuse or
     report `unverifiable` where slop refuses with loss reports;
     neither system approximates silently to keep a demo green.
2. **V-tiers map onto evidence kinds; tiers are not claims.** Slop
   verification tiers V0 (static floor/refusal), V1 (definition-site
   tests/properties), V2 (differential front-door traces), V3
   (model checking, deferred), V4 (proof, deferred) describe *how
   evidence was produced*. Factory claim categories
   (packaging/fleet/governed-e2e/web-ux, proposed) describe *what
   scope is claimed* and which evidence kinds may satisfy it
   (INV-F2). A V2 trace report is an evidence producer whose output
   may satisfy a category only if the category table lists that
   evidence kind. Tier wording never upgrades claim scope: "V2
   verified" is not a scope, and "proven/identical" stays banned
   (slop §3.8).
3. **Seams in this order, each independently gated** (plan §4):
   - **Seam 1 — verification as evidence.** Factory task verification
     may call `slop verify` and record its tier report (digest,
     tier, executed counts, oracle named, trap-class breakdown) as
     an evidence record. Gate: slop slice exists at its declared
     rung; evidence kind added to category table by explicit
     registry/schema change, with negative test (tier report with
     zero executed cases in a required class = `unverified`, cannot
     satisfy).
   - **Seam 2 — derivers emit slop definitions.** Once slop L2
     (preset expansion) exists, factory derivers may emit slop
     definitions for generated apps instead of raw skeleton files.
     Gate: slop preset claim at whatever rung slop actually reached
     (slop §3.7 honest wording binds factory docs too — factory may
     not claim preset-as-data proven beyond slop's own claim).
   - **Seam 3 — slop presets as skeleton templates.** Slop presets
     become factory skeleton templates. Gate: seam 2 in production
     use on a real project; template provenance (preset identity +
     artifact hash) recorded in receipts.
   - **Seam 4 — kernel re-expression spike.** Factory kernel
     re-expressed in slop and ejected. P5+ spike with kill criteria
     written before it starts; **not a plan dependency** at any
     phase. Failure of seam 4 changes nothing in P0–P4 claims.
4. **No mutual blocking.** If slop stalls at approval or build,
   factory proceeds P0–P4 with seams unbuilt and unclaimed. If
   factory stalls, slop's slice still proves its own thesis. Neither
   system's phase gate lists the other as a prerequisite; seams are
   additive evidence/template sources, never load-bearing.
5. **Naming and config boundaries.** `df` CLI prefix reserved for
   factory; `slop` CLI separate. No `.df` config in app phase
   (voided 2026-12-27); factory parameters are registry data until
   framework phase decides `.df` syntax. Slop parameters live in
   `.slop` overrides + manifest (slop §3.7); factory does not read
   or write `.slop` files except through seam 2/3 generators.

### Alternatives considered

- **Merge into one system now (factory as slop app, or slop as
  factory subsystem).** Rejected: violates locked order (app first,
  framework later), couples two unproven kernels, and makes both
  maturita stories indefensible (R7). Seam 4 revisits this as a
  spike, with evidence, later.
- **Shared ledger/IR implementation from day one.** Rejected:
  premature coupling; the discipline is the shared asset, and
  digest references give auditability without a joint schema
  migration problem. Revisit only if seam 1/2 usage proves a real
  joint-query need.
- **Factory ignores slop entirely.** Rejected: duplicates
  verification machinery, loses V2 trace evidence for generated
  apps, and contradicts the big-system briefing where both are
  layers of one stack.
- **Seams in reverse (templates first).** Rejected: templates without
  verification evidence produce skeletons whose correctness is
  prose — the #2718 pattern at generation time.

### Consequences

- Factory docs/claims must track slop's declared rung wording
  exactly when citing seam capabilities; slop rung downgrade (slop
  §4 ladder) automatically narrows factory seam claims in the same
  commit.
- Evidence schema gains an external-report kind (seam 1) whose
  trust model is digest + producer identity + executed counts —
  same identity-binding rules as any evidence (INV-F4/F5).
- Two daemons, two ledgers, two CLIs to keep coherent in vocabulary;
  accepted cost of sibling separation.

### Acceptance (evidence, not prose)

- Seam 1: a factory task whose verification block calls `slop verify`
  completes with tier report recorded as evidence (digest resolvable,
  counts executed not declared); planted empty/tampered tier report
  rejected by claim verifier.
- Seam 2/3: generated app skeleton carries preset provenance;
  reconciler diff against it is truthful (hand-edit = drift, INV-F10).
- No-blocking proof: factory P0/P1 gates pass with slop absent from
  the machine (CI job without slop installed).
- Wording audit: no factory doc claims a seam capability beyond
  slop's current declared rung; checked at each phase gate.

### Open

- Slop ADR approval itself (28 ADRs + ADR-00, slop index §2 order) —
  Patrik. Until then seams 1–4 are design-only.
- Evidence kind name for slop tier reports and which claim
  categories may accept it. Recommendation: new kind
  `verification-report`, acceptable for packaging/governed-e2e
  sub-checks, never sufficient alone for a live category.
- Whether factory gate findings and slop diagnostics share a
  diagnostic-code vocabulary (`SLOP-*` exists; factory codes
  undefined). Recommendation: parallel prefixes, shared shape.

---

## DF-304 — Fleet isolation: per-repo fail-closed, honest n/N, no batch poisoning (#2727)

> **Status: PROVISIONAL-UNTIL-P0-EVIDENCE** (rot freeze 2026-12-28; see banner at top of file for unfreeze gate).

### Context

#2727 lesson: empty/archived/no-ref repos and per-repo conflicts
poisoned fleet batches — one bad repo crashed or falsified the whole
run. Factory design §3/§5 already sketches `fleet_repos` eligibility
states; plan P3.14 requires per-repo isolation, `ineligible-*`
classification with reason, conflicts fail-closed per repo,
convergence reported as `n/N` never binary green, fleet logic in the
engine with invariant tests (not standalone scripts — an old
DarkFactory defect, factory design §11). Fleet claim category is one
of the proposed v1 categories; its evidence producer is consumer
readback with receipt digests (plan P2.13).

### Decision

1. **Classification before mutation.** Every fleet repo is classified
   first, read-only, into exactly one state: `eligible`,
   `ineligible-empty`, `ineligible-archived`, `ineligible-no-ref`
   (no resolvable default branch/ref), `conflict` (receipt ownership/
   branch/digest mismatch), `pending-current`, `converged`. Every
   non-eligible state carries a typed reason. Classification itself
   never mutates and never throws across repos: a classification
   failure for repo A is repo A's state (`unverifiable` diff +
   reason), not a batch failure.
2. **Per-repo lanes.** Mutation (install/update candidate into a
   consumer repo) runs in a per-repo lane: own worktree/container
   sandbox, own `allow_write`, own budget cap, own ledger events,
   own failure domain. No shared mutable state between lanes except
   the append-only ledger (single-writer daemon serializes events;
   lane failure cannot corrupt another lane's events). A lane that
   fails, times out, or hits its cap stops that repo only.
3. **Fail-closed per repo, partial honesty per batch** (INV-F8).
   Conflict (receipt mismatch, dirty consumer state, protection
   refusal) = that repo does not converge and is reported as
   conflict with evidence; the batch neither forces it nor hides it.
   There is no `--force` fleet flag; resolving a conflict is a
   per-repo human decision, ledgered.
4. **Convergence arithmetic is fixed and un-elidable.** Every fleet
   report states all of: `converged / eligible` (the headline
   `n/N`), plus counts of `ineligible-*` by reason, `conflict`,
   `pending-current`, `unverifiable`, and total fleet size.
   Ineligible repos are excluded from `N` **and** listed — exclusion
   is visible, never silent denominator-shrinking. Binary
   green/red fleet status does not exist in any projection
   (INV-F3 applied to fleet scope).
5. **Receipts verified by readback.** Convergence requires receipt
   {owner, source_branch, tag, sha, digest, file_hashes} verified by
   reading back the consumer repo state (factory design §6), not by
   trusting the install step's exit code. Ownership/branch mismatch
   = conflict, fail-closed. Receipt digests are the fleet evidence
   kind (`consumer-readback`); a lane's local success without
   readback is `pending-current` at best.
6. **Engine-resident, invariant-tested.** Fleet classification,
   lane execution, and convergence arithmetic live in the factory
   engine behind registry functions (`fleet.check`, reconcile
   family), exposed per DF-301. Standalone fleet scripts outside
   the engine are prohibited (they are how #2727 shipped).
   Invariant tests include the #2727 regression set: empty repo,
   archived repo, no-ref repo, conflict repo, and one crashing lane
   in a multi-repo batch — batch completes, counts exact.
7. **Dry-run is the default posture.** `fleet.check` is read-only
   (classification + diff). Mutation requires an approved plan
   naming the exact repo set; repos discovered mid-run are
   classified and reported, never silently added to the mutation
   set. Zero mutations outside approved lanes is a gate property,
   verified by before/after repo state digests.

### Alternatives considered

- **Batch transaction (all-or-nothing fleet update).** Rejected:
  one ineligible/conflict repo blocks all convergence forever;
  exactly the #2727 failure inverted. Partial convergence honestly
  reported is the thesis.
- **Skip-and-hide ineligible repos (report only eligible).**
  Rejected: silent denominator shrink is scope elision (INV-F3);
  maturita examiners will ask "20 repos, 14 converged, where are
  the other 6?" and the report must already answer.
- **Best-effort scripts + manual cleanup.** Rejected: old
  DarkFactory pattern; untestable, unledgered, identity-unbound.
- **Auto-resolve conflicts (overwrite consumer state).** Rejected:
  violates fail-closed and human merge/authority gates; consumer
  repos may contain human work the factory has no right to destroy.

### Consequences

- Fleet runs are slower than a script sweep (per-lane sandbox +
  readback); accepted — correctness of counts is the product.
- Fleet size/eligibility becomes a maintained registry, not a
  glob: adding a repo to the fleet is an explicit, ledgered act.
- `n/N` with full breakdown becomes the only fleet status language
  across GUI/CLI/TUI/MCP/API/webhooks (DF-301 parity).

### Acceptance (evidence, not prose)

- #2727 regression suite green: planted empty/archived/no-ref/
  conflict repos + crashing lane in one batch; batch completes,
  per-repo states and counts exact, no cross-repo contamination.
- P3 gate (plan §2): fleet run over the then-current fleet reports
  exact counts with zero mutations outside approved lanes
  (before/after digests as evidence).
- Fleet claim issued only from `consumer-readback` evidence with
  receipt digests; mock/local evidence substitution rejected
  (negative test, INV-F2).
- Report rendering test: every projection shows `n/N` + breakdown;
  no projection renders binary fleet green.

### Open

- Fleet membership source of truth at P3 (explicit list vs GitHub
  org query + allowlist). Recommendation: explicit registry list;
  discovery proposes, human approves membership.
- Lane parallelism cap (concurrent sandboxes) vs local hardware
  (R2). Decide with P2 hardware decision; default conservative.
- Archived-repo handling if a repo is unarchived mid-fleet-life:
  reclassification is automatic on next check; mutation still needs
  plan approval naming it.

---

## DF-305 — Self-hosting: definition, claim ladder, P4 gates

> **Status: PROVISIONAL-UNTIL-P0-EVIDENCE** (rot freeze 2026-12-28; see banner at top of file for unfreeze gate).

### Context

Locked: seed project is the factory building itself (20:55); plan P4
defines the gate — a merged commit to darkfactory-new whose task,
run, evidence, and claim were all produced by darkfactory-new
itself, human merge the only human step, claim scope stating exactly
that; anything less labelled partial by the system itself. Risks:
theatre (a trivial self-change marketed as self-hosting), bootstrap
dishonesty (hand-built kernel + hand-written seed PRD quietly
forgotten), PRD rot (R6), and invariant gaming (weakening the
checker to pass). P4 sits after P0–P3; first self-hosted change must
be small, real, boring (plan §2.18).

### Decision

1. **Self-hosting is a claim category with a ladder, not a vibe.**
   Proposed rungs, each a distinct claim scope, never upgraded in
   place (INV-F9; scope upgrade = new claim superseding):
   - `assisted`: factory produced plan/tasks/evidence for a change;
     human or external agent executed the code change.
   - `loop-closed`: factory executed the change in sandbox and
     produced draft PR + evidence + claim; human edited or
     substantially reworked before merge. Human edits enumerated.
   - `self-hosted-change`: task, run, evidence, and claim all
     produced by darkfactory-new; draft PR merged by human with no
     code edits; human merge is the only human step **in that
     change's chain**. This is the P4 gate claim.
   - `recurring-self-hosting`: ≥N consecutive merged changes at
     `self-hosted-change` scope over a stated window with no
     out-of-band factory code changes in between (N and window
     stated in claim; proposed N=5, Patrik confirms). Only this
     rung supports present-tense "the factory builds itself"
     wording, and only with its window attached.
2. **Bootstrap honesty is part of the claim.** Every self-hosting
   claim's scope states what was *not* self-produced: hand-built
   P0 kernel, hand-written seed PRD (P1 scope per plan §9.4
   recommendation: P0–P1 exact, later stages as STAGE nodes),
   human-approved plans/gates where they occurred, human merge.
   "Self-hosting" never means "bootstrapped from nothing" in any
   projection; the excluded set renders with the claim (INV-F3).
3. **The chain must be ledger-complete.** For `self-hosted-change`:
   PRD node(s) → derived task (`allow_write`, verification block,
   budget) → sandbox run (base/head SHA, exit code, log digest) →
   evidence records (kinds satisfying the category) → claim issued
   by an issuer independent of the run's actor where the category
   requires it (INV-F5) → draft PR → human merge commit SHA.
   Replay from ledger alone reconstructs the chain (INV-F6); any
   gap downgrades the rung automatically — the system labels
   partial, the human does not negotiate it up.
4. **First change criteria.** Small, real, boring, and
   verification-rich (plan example: a new gate finding type).
   Explicitly not: a docs-only change, a version bump, a generated-
   file regeneration, or anything whose verification is trivially
   green. The change must touch factory code, pass its own gates
   G0–G3 traceability, and include/extend a test that would fail
   without it.
5. **Invariant mutation test is a P4 gate, not a demo extra**
   (plan §2.19). In a branch, deliberately weaken an invariant
   (e.g. allow mock evidence toward a live category, or elide scope
   in a projection); factory must catch it as drift/claim failure
   through its own reconciler/verifier, with the catch recorded as
   evidence. A factory that cannot catch its own planted lie has
   not earned the self-hosting claim regardless of rung.
6. **PRD v2 as work queue.** Factory PRD v2 (own PRD format,
   covering P0–P3 as-built) reconciled against the running system;
   the diff is the self-hosting work queue (plan §2.17). Diff age
   escalation applies (R6): stale diff = escalating finding, not
   background noise. Self-hosting work items enter through the same
   gates/questions/plan-approval as any project — no self-privilege,
   no capability the factory grants itself (capability grants are
   human-issued, ledgered; factory actor capabilities are scoped
   per task like any agent).
7. **Merge stays human.** Self-hosting never includes self-merge.
   Hard gate stands (merge/publish/spend/send need explicit human
   go) at every rung; a future self-merge proposal is a new ADR,
   not a rung extension.

### Alternatives considered

- **Binary self-hosting (yes/no).** Rejected: invites theatre and
  scope elision; ladder makes partial states first-class and
  honest, same pattern as fleet `n/N` and slop rungs.
- **Self-hosting = factory regenerates its own skeleton.** Rejected:
  regeneration without task/run/evidence/claim chain proves the
  deriver, not the loop.
- **Full bootstrap claim (factory rewrites kernel from PRD).**
  Rejected as P4 scope: kernel is the trust root; re-deriving it
  is seam-4/P5 territory (DF-303) with its own kill criteria.
- **Human plan approval excluded from "only human step" silently.**
  Rejected: if plan approval occurred, scope says so (item 2);
  strict `self-hosted-change` wording requires the chain as
  defined in item 3, approvals enumerated either way.

### Consequences

- Marketing/demo wording is constrained by rung + window + excluded
  set; this is intentional and is the maturita defense (DF-306).
- Self-hosting becomes a recurring evidence obligation, not a
  one-time milestone: rung decays if out-of-band changes accumulate
  (claim freshness in category table).
- Factory's own PRD quality becomes load-bearing; PRD rot (R6) is
  now visible as its own queue rather than hidden.

### Acceptance (evidence, not prose)

- P4 gate (plan §2): merged commit with complete ledger chain
  (item 3), claim at `self-hosted-change` scope with excluded set
  rendered on CLI/API/MCP/GUI projections.
- Mutation test evidence: planted invariant weakening caught by
  factory's own machinery, catch recorded, branch never merged.
- Downgrade test: chain with a planted gap (missing evidence kind,
  human code edit) is labelled `loop-closed`/`assisted` by the
  system without human relabelling.
- Replay test: fresh DB, ledger replay reconstructs the full
  self-hosting chain and claim scope.

### Open

- `recurring-self-hosting` parameters (N, window, out-of-band
  tolerance). Proposed N=5 consecutive; Patrik confirms at P4 entry.
- Whether plan approval by Patrik is required for every self-hosted
  task or standing approval for a scoped queue. Recommendation:
  per-plan approval until `recurring-self-hosting`, then revisit.
- Claim category registration: self-hosting as its own category vs
  scope values under `governed-e2e`. Recommendation: own category —
  its evidence shape and independence requirements differ.

---

## DF-306 — Maturita evidence: demo arc, evidence packet, fallback honesty (#2718)

> **Status: PROVISIONAL-UNTIL-P0-EVIDENCE** (rot freeze 2026-12-28; see banner at top of file for unfreeze gate).

### Context

Old DarkFactory paper is finished and stays pinned as maturita
evidence; darkfactory-new strengthens the defense, does not replace
the paper (plan §6). #2718 is the centerpiece lesson:
acceptance-by-name let a packaging-only result wear a live claim.
Maturita spring 2027 assumed; exact dates/subjects unverified
(CERMAT PDF unread) — no date-driven scope cuts that falsify claims
(plan §6). R7: Patrik must be able to explain every subsystem;
scope cuts go to teachability over feature count. Demo scope lock
date is an open Patrik decision (plan §9.6).

### Decision

1. **Demo arc is fixed to the evidence chain** (plan §6):
   (a) the lie — #2718 acceptance-by-name, shown from records, not
   retold from memory; (b) the lie made unrepresentable — claim/
   evidence binding with a **live negative test**: attempt to issue
   a live claim from mock/local evidence, system refuses, refusal
   on screen with typed reason; (c) fleet honesty — #2727
   regression / `n/N` report with ineligible breakdown (DF-304);
   (d) live loop — issue → interpretation → gates/questions → plan
   approval → sandbox run → draft PR → evidence record → claim with
   scope, every green shown with its evidence ref; (e) bridge —
   slop sibling + big system, labelled by actual rung/phase reached.
   Self-hosting appears only at its earned rung (DF-305) with
   excluded set stated.
2. **Every demo claim carries its evidence ref and scope on
   screen.** No slide, script line, or spoken claim asserts a scope
   broader than the claim record it cites. Quantitative results
   shown are tool outputs captured at rehearsal: negative-test
   count, claim categories with evidence shapes, fleet convergence
   counts, trace/evidence digests, ledger replay result. Numbers
   are regenerated, never hand-typed into slides (hand-typed number
   = unverified number).
3. **Evidence packet, frozen before defense.** A packet directory
   (in-repo or private-agents, Patrik decides) containing: claim
   records + evidence digests for every demo assertion, negative-
   test suite output, fleet report, ledger replay transcript,
   rehearsal recordings, and a limitations page (what is partial,
   deferred, or unverified — local-model hardware R2, Dockflow
   dependency R4, slop rung, self-hosting rung). Limitations are
   first-class demo content, presented before examiners find them.
4. **Fallback is recorded reality, never simulation.** If the P2
   live loop is not defense-ready: recorded fallback from a real
   run + the failure record shown truthfully (plan §6). Fallback
   capture happens at demo-scope lock (open decision), from an
   actual run on the actual system, labelled with date/SHA/scope.
   A mocked or re-enacted "live" demo is prohibited — it would
   re-commit #2718 in front of the examiners.
5. **Cut order protects the thesis.** Under time pressure cut in
   plan §6 order: P3 TUI/webhooks → P2 web-ux producer → P1 deriver
   breadth. Never cut: claim verifier, negative tests, ledger
   replay, scope labelling. Any cut narrows demo wording in the
   same commit (dead-surface rule, DF-301 item 6).
6. **Defendability gate.** Before defense: Patrik rehearses the arc
   twice timed (once network-disabled if the demo claims offline
   capability), changes one parameter live, answers one planted
   "where's the evidence for that green?" per subsystem, and
   explains one subsystem back unaided (slop F11 pattern). Failure
   cuts demo scope to teachability; it does not add rehearsal
   theatre. Rehearsal outcomes are recorded in the evidence packet.
7. **Paper relationship stated plainly.** Defense wording: paper =
   old DarkFactory as built and its failure analysis; darkfactory-
   new = successor implementing the fix, at phase/rung X with
   evidence packet. No retroactive claim that the paper's system
   had claim/evidence binding it did not have.

### Alternatives considered

- **Feature-tour demo (surfaces, panel, breadth).** Rejected:
  breadth without evidence chain is the old failure mode; examiners
  probing one green collapse the whole demo.
- **Demo from slides/recordings only.** Rejected as primary:
  live negative test is the strongest evidence the thesis holds;
  recordings are fallback, labelled as such.
- **Hide limitations, present roadmap as capability.** Rejected:
  #2718 redux; limitations page is both honesty and defense
  strategy.
- **Replace paper with darkfactory-new write-up.** Rejected: paper
  is finished/pinned; successor strengthens, not replaces (plan §6).

### Consequences

- Demo scope is evidence-bound: phase slippage automatically
  narrows the arc instead of creating a credibility gap.
- Evidence packet maintenance becomes a phase-gate habit, not a
  pre-defense scramble.
- Quantitative claims in any future paper/slides must cite packet
  digests; stale numbers are detectable.

### Acceptance (evidence, not prose)

- Rehearsal ×2 timed at declared scope, recordings + tool outputs
  in evidence packet; live negative test refusal demonstrated in
  both rehearsals.
- Packet completeness check: every demo assertion maps to a claim
  record/evidence digest in the packet; unmapped assertion removed
  or downgraded.
- Fallback recording exists, labelled date/SHA/scope, captured from
  a real run — or live loop proven defense-ready in rehearsal,
  making fallback unnecessary (either state evidenced, not assumed).
- Limitations page reviewed against current phase/rung state at
  scope lock; no limitation known to the team is absent from it.

### Open

- Demo scope lock date (Patrik, plan §9.6): when P2 must be
  demoable or fallback capture triggers.
- Maturita exact dates/subjects/format (CERMAT PDF unread) — verify
  before locking arc length or format assumptions.
- Evidence packet location + public/private split (darkfactory-new
  is public; packet may contain fleet/repo details). Recommendation:
  public packet with digests, private annex for anything sensitive,
  secret-pattern scan before publish (R8).

---

## DF-307 — Migration from old DarkFactory: keep / adapt / drop, no fork-and-patch

> **Status: PROVISIONAL-UNTIL-P0-EVIDENCE** (rot freeze 2026-12-28; see banner at top of file for unfreeze gate).

### Context

darkfactory-new is a clean successor absorbing old DarkFactory's
lessons, not a fork-and-patch (plan header). Old `DarkFactory`
survives untouched; `DarkFactory-paper` stays pinned as maturita
evidence. Factory design §11 gives the keep/adapt/drop inventory and
sequence; frozen-repo rules apply — nothing in the old repo is
touched without Patrik's explicit approval, and migration execution
itself needs that approval. P1 reconciler run against the old repo
(read-only) is already the planned truthful-diff exercise, including
#2718/#2727 as known drift (plan P1 gate).

### Decision

1. **Keep (mechanisms proven in old system, re-implemented in
   kernel, not copied as code by default):**
   - Result-capture discipline: completion from captured exit
     codes/artifacts, never agent prose.
   - Exit-0-empty-diff = run failure.
   - `not_applicable` fail-closed semantics (explicit typed state,
     never silent skip).
   - Hash receipts + readback verification (→ DF-304 item 5).
   - Browser-verification pattern (→ `web-ux` evidence producer,
     P2; authenticated session, screenshots + log digest).
2. **Adapt (concept retained, substrate replaced):**
   - Zero-backend GitHub-only state → Postgres canonical + GitHub
     adapter (issues/PRs/Projects/Actions as projections/inputs,
     never the state store).
   - Cordis/LiteLLM plugin/model plumbing → function registry
     (DF-301) + provider-agnostic local-only model gateway (plan
     P2.11; local-only locked, hardware risk R2).
   - LangGraph YAML flows → task/gate/run state machines in kernel
     (factory design §5), illegal transitions unrepresentable.
   - Wrkbench UX ideas → Dockflow panel surfaces (DF-302); ideas
     port, code does not.
   - `.df` configuration → framework phase; app phase parameters
     are registry data (DF-303 item 5).
   - Invariant-test habit → INV-F1..F12 with negative-test suite as
     P0 acceptance (plan P0.1).
3. **Drop (defects, named so they cannot return unnamed):**
   - Name-based `verifiedJobs` / acceptance-by-name (#2718) →
     claim/evidence category binding (INV-F1/F2).
   - Silent token/identity fallback → identity binding, degraded
     identity = degraded scope or failure (INV-F4).
   - Fleet scripts outside the engine (#2727) → engine-resident
     fleet with per-repo isolation (DF-304).
   - Hard-coded candidate branch → plan/task-derived branches with
     receipt verification.
   - `gh` subprocess mutation → GitHub adapter with bound identity,
     no silent fallback; merge stays human-gated.
   - Any status surface that renders binary green for partial
     convergence → `n/N` + breakdown (DF-304 item 4).
4. **Sequence** (factory design §11, aligned to plan phases):
   relabel DF-22-era packaging-only claims in docs → claim/evidence
   types + negative tests (P0) → identity binding (P0) → fleet
   isolation (P3, regression suite earlier) → live evidence
   producers (P2) → exact-head candidate discipline → Stage-B-style
   release authority only with independent human + branch-
   protection evidence bound, and only when a real consumer exists
   (P5). Old repo remains untouched throughout; read-only
   reconciler diff (P1) is the only operation against it, and it
   mutates nothing.
5. **No code or secret carry-over by default.** Lessons and
   mechanisms transfer; code transfers only by explicit per-module
   decision with review. Nothing is copied from private-agents
   harnesses; secret-pattern scan in CI from first commit (R8,
   INV-F11: secrets are refs only). Public-repo hygiene is a
   migration gate, not a cleanup task.
6. **Old repo end-state is Patrik's call, later.** Archive/keep/
   redirect decisions for old `DarkFactory` happen only after
   darkfactory-new reaches a phase where the successor claim is
   evidenced (proposed: P2 gate), and only with explicit approval.
   Until then: untouched, paper pinned, links from new repo docs
   state the relationship plainly (successor, lessons absorbed,
   failures #2718/#2727 cited).

### Alternatives considered

- **Fork-and-patch old DarkFactory.** Rejected: inherits name-based
  acceptance, silent fallback, and script-fleet defects in load-
  bearing positions; clean kernel is smaller than the patch set.
- **Rewrite ignoring old system.** Rejected: discards proven
  mechanisms (item 1) and the failure evidence that is the
  maturita thesis (DF-306).
- **Big-bang migration of projects/fleet onto new factory.**
  Rejected: per-repo, plan-approved adoption (DF-304 item 7);
  throwaway consumer first (plan P2.13).
- **Delete/archive old repo at successor creation.** Rejected:
  destroys maturita evidence chain and violates no-deletion
  without explicit go.

### Consequences

- Two systems coexist during P0–P3; docs must never blur which
  system a claim belongs to (claim subject includes system/repo +
  SHA, always).
- Keep-list mechanisms need fresh tests in the new kernel; "it
  worked in old DarkFactory" is not evidence in the new claim
  system.
- Migration debt is bounded by the drop list: anything old-system
  not in keep/adapt is dropped by default, re-adoption needs an ADR.

### Acceptance (evidence, not prose)

- P1 gate: reconciler read-only diff against old DarkFactory
  produced and reviewed, #2718/#2727 present as known drift,
  zero mutations to old repo (before/after digest).
- Drop-list regression tests: name-based acceptance impossible
  (negative tests), silent identity fallback refused, fleet script
  path absent from repo tree/CI.
- Secret-pattern scan green in CI from first commit; no
  private-agents content in public tree (scan evidence, not
  assertion).
- Keep-list mechanisms each covered by a named test in new kernel
  (exit-0-empty-diff, not_applicable, receipt readback).

### Open

- Per-module code carry-over decisions, if any module is proposed
  for transfer (default: none). Each needs review + Patrik approval.
- Old repo end-state timing/criteria (item 6 proposal: after P2
  gate). Patrik decides; nothing moves before that.
- Whether old DarkFactory issues (#2718/#2727 threads) get closing
  comments pointing at successor evidence, and when. Recommendation:
  only after the corresponding negative test / regression suite is
  green in darkfactory-new, comment cites claim/evidence digests —
  closing the loop with evidence, not prose.

---

## Cross-ADR dependencies and approval order

Present to Patrik in this order (approve / amend / reject each;
stop at first invalidating amend/reject):

1. **DF-301** surfaces/parity — foundation for 302/304 wording.
2. **DF-302** Dockflow contract — depends on 301 registry/exposure.
3. **DF-304** fleet isolation — independent of 302; depends on 301
   report parity. (Before 303: fleet is P3-committed, slop seams
   are conditional.)
4. **DF-305** self-hosting ladder — depends on claim categories
   (plan §9.1, still open) for category registration.
5. **DF-306** maturita evidence — depends on 304/305 wording for
   demo arc; scope-lock date still Patrik's.
6. **DF-307** migration — independent; ratify before any old-repo
   operation beyond read-only reconciler diff.
7. **DF-303** slop seams — ratify only alongside/after slop ADR
   approval (slop index §2); until then design-only, seams unbuilt
   and unclaimed.

Still open at plan level and not decided here: claim categories v1,
cap default numbers, local-model hardware (R2), seed PRD scope,
Dockflow target-vs-parallel, maturita demo scope lock (plan §9).
No ADR above silently resolves any of them.

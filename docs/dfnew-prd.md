# darkfactory-new — PRD (pre-build)

Status: **PRD only. Nothing built, nothing authorized to build.**
Date: 2026-12-27. Owner: Patrik Marius.
Repo: `marius-patrik/darkfactory-new` (public, created 2026-12-27).
CLI / product name: **darkfactory-new**, CLI prefix `df`.
Old `DarkFactory` survives untouched; this is a clean successor
absorbing its lessons, not a fork-and-patch. `DarkFactory-paper`
stays pinned as maturita evidence. Companion: `dfnew-contracts.md`
(exact schemas; where this PRD and contracts disagree on shape,
contracts win; where they disagree on scope, this PRD wins).

Sources (authority, in order):

1. `darkfactory-new-plan-2026-12-27.md` — phases P0–P5, locked
   decisions, phase gates, risks R1–R8, open decisions.
2. `darkfactory-factory-design-2026-12-27.md` — architecture,
   Postgres schema v1, state machines, INV-F1…F12.
3. `darkfactory-fix.md` — #2718/#2727 evidence, claim/evidence
   model, negative tests 1–12 / positive 13–20, demo arc.
4. `slop-prd.md` / `slop-contracts.md` — format only; slop is the
   framework layer, darkfactory-new the factory layer (plan §4).
5. Standing orders: app/dashboard first, framework/harness/model
   later not dead; dates dead, quality first; done = Patrik's
   screen on real data; frozen repos untouched; hard gates
   merge/delete/publish/spend/send need explicit go.

---

## 1. Problem

Agent systems report completion from prose and names, not evidence.
Proven twice in Patrik's own fleet, opposite directions:

- **#2718, false green.** A candidate record bound job *name* + SHA +
  attempt + `success`. Three live-sounding acceptance jobs
  (`fleet`, `governed-e2e`, `web-ux`) ran only local/mocked suites.
  Packaging evidence was real (19 assets, readbacks); the scope
  inference was false. Schema-valid record, not proof. Root cause:
  acceptance-by-name — the general failure mode of agent systems.
- **#2727, honest but brittle.** Fleet reconcile correctly refused
  to lie (7 receipt conflicts preserved fail-closed) but two empty
  repos crashed the whole batch (HTTP 409), 11 repos sat
  pending-current, and partial convergence had no honest `n/N`
  representation. Fail-closed ≠ converged; neither was stated as a
  typed record.
- **Feeding defects:** silent identity downgrade (App token
  `continue-on-error`, fallback `app || project || GITHUB_TOKEN` —
  evidence bound to the wrong actor), fleet scripts outside the
  engine with no invariant harness, invariants in prose only,
  hard-coded candidate branch, `gh` subprocess mutation.

darkfactory-new's answer, one sentence (the thesis every phase
must keep true):

> A typed PRD compiles to IR; IR derives skeleton, contracts, task
> plan and reconciliation diff; agents fill bodies inside declared
> structure, in container sandboxes, under `allow_write`; and
> completion exists only as a claim record bound to evidence
> (exit codes, SHAs, digests, readbacks, invariant results) whose
> scope every projection renders verbatim — never from prose,
> never from a name.

Seed: **the factory builds itself.** Its own PRD is the first
project it proves itself on, after a hand-built kernel small
enough to trust. Ordering principle: **truth machinery before
autonomy** — #2718 proved the failure mode is false green, not
slow agents, so evidence binding is P0 and code-writing agents
are P2.

## 2. Users

| ID | User | Who | Primary need |
|---|---|---|---|
| U-1 | **Patrik (author/operator)** | Solo developer, final-year student; ADHD — dense text, dead settings, false green are real costs | State a PRD once; approve plans/questions by tap; trust every status because scope+evidence are on the record; merge stays his |
| U-2 | **Executor agent (local model)** | Local-only model in a container sandbox, one task per run | A bounded task: declared structure, `allow_write`, verification block, budget caps — fill bodies, cannot widen scope |
| U-3 | **Agent operator (Annie / any MCP client)** | AI agent acting for Patrik via MCP/CLI/API | Same functions, same guards, same ledger as the human GUI — parity by construction |
| U-4 | **Maturita examiner** | Gymnázium J. K. Tyla defense, spring 2027 (dates/subjects unverified); DarkFactory paper finished | Demonstrable artifact: system caught its own lie, made it unrepresentable, live loop with digests on screen, limitations owned |
| U-5 | **Consumer repo / fleet member** | A repo receiving factory output (throwaway first, then real fleet) | Receipts that verify by readback; conflicts fail-closed per repo, never force-retired |
| U-6 | **Independent issuer / reviewer** *(live claims)* | Human or external system ≠ claim issuer | Issue review/readback evidence the factory cannot self-mint |

Non-users for P0–P4: multi-user/team deployments, paying
customers, external plugin authors, cloud-model executors
(local-only is locked, plan §1). No public SaaS surface.

## 3. Jobs to be done

- **JTBD-1 (U-1):** "When something reads green, show me the claim:
  category, scope, subject SHA/tree, evidence refs with digests —
  or it isn't green."
- **JTBD-2 (U-1):** "When I write a PRD, compile it, gate it, and
  ask me only the ambiguities that matter, as tap-answerable
  choice/score/noul questions."
- **JTBD-3 (U-1, U-2):** "When an agent works, cage it: worktree +
  container, `allow_write` enforced by the sandbox, budget caps
  with hard stop, checkpoints, draft PR out — merge is mine."
- **JTBD-4 (U-1, U-3):** "Whatever I can do in the panel, my agent
  can do via CLI/API/MCP with identical guards and ledger events;
  whatever is gated for me is gated for it."
- **JTBD-5 (U-1, U-5):** "When the fleet is partially converged,
  say `n/N` with per-repo reasons; one empty repo must not poison
  the batch, one conflict must not be silently skipped."
- **JTBD-6 (U-1):** "When PRD and code drift, show the diff
  (`missing|drift|extra|stale|unverifiable`) before repairing
  anything; the reconciler earns trust read-only first."
- **JTBD-7 (U-4):** "Defend it live: negative test rejects mock
  substitution on screen; every green carries its evidence ref."
- **JTBD-8 (U-1):** "Eventually: the factory proposes, executes and
  evidences a change to itself; my only step is the merge."

## 4. Goals and success definition

- **GOAL-1 — Lies unrepresentable.** Mock/local evidence cannot
  satisfy a live category (type-level), scope cannot be upgraded
  by renaming or elided by a projection, identity cannot silently
  downgrade. Success = negative tests 1–12 green (fix.md §3).
- **GOAL-2 — PRD is a program.** Deterministic compile to IR,
  gates G0–G3, derived skeleton/contracts/task plan, read-only
  reconciliation. Success = factory's own PRD compiles, gates,
  derives an approved plan; reconciler diff on old DarkFactory
  is truthful incl. #2718/#2727 as known drift.
- **GOAL-3 — Caged autonomy.** Sandboxed local-model execution to
  draft PR with evidence; caps and escape attempts fail closed
  and are ledgered. Success = throwaway issue end-to-end +
  planted mock substitution rejected live.
- **GOAL-4 — Honest fleet + surfaces.** Per-repo isolation, `n/N`
  convergence, Dockflow panel + CLI/TUI/API/MCP parity from one
  registry. Success = Patrik approves a plan and inspects a claim
  live in the panel; parity trace identical across surfaces.
- **GOAL-5 — Self-hosting.** A merged commit to darkfactory-new
  whose task, run, evidence and claim were produced by
  darkfactory-new, human merge the only human step, scope stated
  by the system itself. Anything less is labelled partial, in
  the record, by the system.
- **GOAL-6 — Maturita-grade.** Demo arc, quantitative results
  (negative-test count, category/evidence shapes, fleet counts,
  digests), limitations first-class. Strengthens the finished
  paper; does not replace it.

A goal is met only from observed evidence (exit codes, SHAs,
digests, readbacks, Patrik's screen), never builder assertion.
Each phase gate (§8.2) produces a claim record; the record's
scope is the status.

## 5. Scope

### 5.1 In scope, by phase (each phase useful alone)

- **P0 Kernel of truth** — claim/evidence types + category table +
  verifier; append-only hash-chained ledger + replay; identity
  binding; state machines (PRD/node/task/run/claim/gate/fleet);
  function registry (kernel functions only) → CLI/API/MCP.
  No agents.
- **P1 PRD compiler + gates** — PRD schema, deterministic compile
  to IR in Postgres, gates G0–G3 with typed findings + tap
  questions, derivers (skeleton/contracts/task plan), read-only
  reconciler. Still no code-writing agents.
- **P2 Sandboxed execution** — worktree+container executor,
  `allow_write` sandbox-enforced, local-only model gateway,
  budget caps, GitHub adapter issue→draft PR, live evidence
  producers per category (throwaway consumer first).
- **P3 Fleet + dashboard surface** — fleet reconcile with per-repo
  isolation and `n/N` reporting; Dockflow panel; TUI, webhooks,
  workers, DB read projections — all from the same registry.
- **P4 Self-hosting** — factory PRD v2 in its own format covering
  P0–P3 as-built; self-build loop; invariant mutation testing.

Stack (locked, plan §3): TypeScript/Bun; Postgres 17 canonical
(PGlite embedded local, same SQL); Postgres `SKIP LOCKED` jobs;
Zod from one registry → TS + JSON Schema + DB checks;
Docker/Podman sandbox; local-only models behind a gateway;
GitHub adapter reusing existing identity; MCP official SDK,
tools generated from registry; Dockflow panel (React/Dockview);
markdown wiki files. One daemon owns Postgres + ledger
single-writer; every surface is a client; schema-hash handshake
on connect, mismatch = refusal naming both hashes.

### 5.2 Non-goals — explicitly not in P0–P4

- **NG-1** Framework/harness/model building (slop layer, `.df`
  syntax, TSX/Rune codegen, context-frame harness, custom model
  as executor) — later, not dead; seams only (plan §4).
- **NG-2** Cloud/API executor models, and any silent fallback to
  them. Local-only; revisiting needs Patrik's explicit call.
- **NG-3** Autonomous merge/publish/spend/send. Draft PR is the
  ceiling; merge is a human hard gate, always.
- **NG-4** New GitHub App identity (reuse existing; Stage-B-style
  release authority only when a real consumer exists, P5).
- **NG-5** Separate factory app/shell. UI is a Dockflow panel;
  factory usable headless if Dockflow stalls.
- **NG-6** Dashboard expose-all (D4) transferring to factory
  writes. Factory writes default-deny, exposure declared per
  function.
- **NG-7** Touching frozen repos, old `DarkFactory`, or
  `DarkFactory-paper`; copying anything from private-agents
  harnesses (public repo, secret-pattern scan from first commit).
- **NG-8** Knowledge graph, multi-repo fan-out planning, cost
  accounting beyond caps (P5, each needs own ADR + kill criteria).
- **NG-9** Multi-user auth, billing, plugin marketplace, public
  hosting. Single operator + his agents.
- **NG-10** Raw DB write surface. DB server surface = read
  projections over Postgres only.
- **NG-11** Date-driven scope. No deadline may falsify a claim;
  cut order (§8.3) is the only squeeze valve.

### 5.3 Later (P5, context not requirements)

Knowledge graph over PRD/code; multi-repo fan-out; cost
accounting; harness context-frame integration; custom model
executor; `.df`/TSX/Rune via slop; kernel port to Rust / kernel
re-expressed in slop and ejected (spike with kill criteria);
Stage-B release authority. Each enters only via its own ADR.

## 6. Invariants (INV-F1…F12; violating any = bug)

From factory design §9. Each is enforced in code and tested by a
counter fixture (contracts §11 maps enforcement + fixture).

- **INV-F1** Truthful status only from evidence; prose never state.
- **INV-F2** Mock/local evidence cannot satisfy a live category —
  type-level, not discouraged.
- **INV-F3** Scope lives in the claim; projections never elide it.
- **INV-F4** Identity binding, no silent token/model fallback;
  degraded identity ⇒ degraded scope or failure, never same claim.
- **INV-F5** Independent issuer for live claims (≥1 evidence ref
  whose issuer ≠ claim issuer).
- **INV-F6** Append-only hash-chained ledger; replay reconstructs
  state; unknown event kind = replay error, never skipped.
- **INV-F7** `allow_write` enforced by sandbox; write outside =
  run failure + ledger event.
- **INV-F8** Per-unit fail-closed; batch partial convergence
  reported honestly (`n/N`, never binary green).
- **INV-F9** IDs immutable; supersede, don't overwrite; scope
  never upgrades in place.
- **INV-F10** Generated files regenerable; human edit = three-way
  conflict, never silent overwrite.
- **INV-F11** Secrets are refs only; no secret values in records,
  logs, PRD, or repo.
- **INV-F12** Deterministic compile/derive: same input →
  byte-identical IR/output.


## 7. Requirements

Priority: phase **P0–P4** is the order; within a phase **M** =
must (phase gate fails without it), **S** = should (cut order
§8.3), **C** = could. Each requirement is one testable claim;
shapes are `dfnew-contracts.md`; acceptance is §8. Requirement
IDs are immutable once issued (INV-F9); a changed requirement is
a new ID superseding the old.

### 7.1 P0 — Kernel of truth (no agents)

- **REQ-P0-01 (M)** Claim, evidence, category-table and verifier
  types exist exactly as contracts §4–§5; a claim with zero
  evidence refs, or a category absent from the table, cannot be
  issued (negative test 12).
- **REQ-P0-02 (M)** Category table v1 is data, versioned and
  reviewed: `packaging` (scope `packaging-only`), `fleet`,
  `governed-e2e`, `web-ux` (scope `live`) — pending Patrik
  confirmation (§12.1). Adding a category or weakening a row is a
  governed change carrying its own claim; ungoverned weakening
  is rejected (negative test 12).
- **REQ-P0-03 (M)** Evidence kind `local-suite` satisfies only
  `packaging-only`/internal categories; offering it for any live
  category is rejected by the verifier, unrepresentable in the
  typed API (INV-F2, negative test 1).
- **REQ-P0-04 (M)** Verifier checks, all fail-closed: evidence
  kind ∈ category's required kinds; evidence subject SHA/tree =
  claim subject; artifact digest = readback digest where required
  (missing readback rejects); actor/app/permissions = declared
  authority; run conclusion `success` (skipped/cancelled/neutral
  ≠ pass); event/ref allowed for scope (PR ≠ main ≠ release);
  freshness window; final attempt only. (Negative tests 2–6, 8.)
- **REQ-P0-05 (M)** Live claims require ≥1 evidence ref from an
  issuer independent of the claim issuer (INV-F5); self-approval
  (agent approving own gate) rejects (negative test 5).
- **REQ-P0-06 (M)** Scope is part of the claim record; every
  projection (CLI JSON + human, API, MCP, panel, release notes)
  renders scope + gaps verbatim from the record, generated never
  hand-written; a `packaging-only` record presented as live
  anywhere fails the projection drift test in CI (INV-F3,
  negative test 7, positive test 20).
- **REQ-P0-07 (M)** Packaging claims include the SBOM/license
  gate: unresolved licenses or open ≥moderate advisory ⇒ claim
  incomplete, gaps listed beside the claim (negative test 9).
- **REQ-P0-08 (M)** Identity binding: every event and evidence
  record carries actor/app/permissions; there is no token
  fallback path in code; degraded identity yields a
  degraded-scope claim or failure, never the same claim, and an
  `identity.degraded` ledger event (INV-F4, positive test 18).
- **REQ-P0-09 (M)** Append-only hash-chained event ledger in
  Postgres 17 (PGlite embedded local, identical SQL/schema);
  app role has UPDATE/DELETE revoked on append-only tables;
  digest = sha256(prev_digest ‖ canonical payload) per
  contracts §0/§6 (INV-F6).
- **REQ-P0-10 (M)** `ledger.replay` reconstructs full state from
  the ledger alone on a fresh DB and verifies the hash chain;
  unknown event kind or chain break = replay error naming seq,
  never silent skip.
- **REQ-P0-11 (M)** State machines for PRD, node, task, run,
  claim, gate, fleet repo exactly as contracts §10; illegal
  transitions are unrepresentable/rejected with a coded error,
  not warned. Claim scope never upgrades in place; supersession
  preserves the old record (positive test 17).
- **REQ-P0-12 (M)** One function registry (contracts §9) is the
  single source for CLI/API/MCP projections; P0 functions:
  `claim.issue`, `claim.verify`, `evidence.record`,
  `ledger.replay`, `capability.grant` (+ read projections).
  Exposure declared per function; factory writes default-deny;
  every call capability-checked and ledgered with actor.
- **REQ-P0-13 (M)** Human/agent parity from day one: same
  function, guard, error code and ledger event shape via CLI,
  API and MCP (parity trace test in CI).
- **REQ-P0-14 (M)** One daemon owns Postgres/PGlite + ledger
  single-writer; no surface opens the DB directly; schema-hash
  handshake on connect, mismatch refuses naming both hashes.
- **REQ-P0-15 (M)** Negative tests 1–12 (fix.md §3) are written
  first and are the P0 acceptance suite; positive tests 13, 17,
  18, 20 pass. Test counts are real; zero-run reads `unverified`.
- **REQ-P0-16 (M)** Secret-pattern scan in CI from first commit;
  secrets are refs only in every record (INV-F11).
- **REQ-P0-17 (S)** DF-22-style historical record can be
  re-issued as `packaging-only` with hashes preserved and
  verifies as such (positive test 13) — fixture, not migration
  of the old repo.

### 7.2 P1 — PRD compiler + gates (still no code-writing agents)

- **REQ-P1-01 (M)** PRD documents are markdown + typed blocks
  with immutable node IDs; node kinds closed set
  `GOAL ACT PERM REQ SCR CMP FN API DATA EVT FLOW PLG CFG INV
  NFR STAGE DEC RISK` (contracts §7). Unknown kind/field = refusal.
- **REQ-P1-02 (M)** Compiler is a pure deterministic function:
  same PRD input → byte-identical IR (nodes/edges in Postgres,
  canonical JSON form), no clock/host/network in compile
  (INV-F12); IR carries source digest + schema version.
- **REQ-P1-03 (M)** Gates G0–G3 (well-formedness, traceability,
  ambiguity, contract completeness) each produce a typed gate
  report: verdict `pass|fail|blocked`, findings
  `{node_id, severity, code, message, loc}`, and clarification
  questions. Gate verdict ≠ approval; approval is a separate
  human event.
- **REQ-P1-04 (M)** Clarification questions are typed
  `choice|score|noul`, tap-answerable, each with recommendation
  + consequence; answers/deferrals are ledgered with actor;
  deferred questions carry a revisit trigger. Ambiguity is
  asked, never silently guessed.
- **REQ-P1-05 (M)** Derivers emit, deterministically from IR:
  skeleton, contracts at definition sites, task plan. Each task
  carries `node_id`, `allow_write` globs, `depends_on`,
  verification block `{invariants[], commands[],
  evidence_kinds[]}`, budget (contracts §8).
- **REQ-P1-06 (M)** Generated files are regenerable and carry
  generator + IR hash; a human edit to a generated file is
  detected and surfaces as a three-way conflict, never silent
  overwrite (INV-F10).
- **REQ-P1-07 (M)** Reconciler is read-only in P1: IR vs actual
  repo state → diffs `missing|drift|extra|stale|unverifiable`
  with node/path/detail; it cannot mutate the repo. Diff age is
  tracked and escalates (PRD-rot mitigation).
- **REQ-P1-08 (M)** Model-proposed structure the PRD didn't
  declare is rejected; changing structure requires a PRD edit
  (new version, supersession), not executor improvisation.
- **REQ-P1-09 (M)** Factory's own seed PRD (scope §12.4) compiles,
  passes G0–G3 with questions answered, and derives a task plan
  a human reviews and approves (`plan.approve` human-gated).
- **REQ-P1-10 (M)** Reconciler run against old `DarkFactory`
  (read-only) produces a truthful diff including #2718/#2727
  conditions as known drift; zero mutations to that repo.
- **REQ-P1-11 (S)** Traceability projection: every REQ node →
  tasks → verification → claim/evidence, queryable via registry;
  orphan REQ or task without node fails G1.
- **REQ-P1-12 (S)** Gates G4–G7 shapes reserved in contracts;
  implementing them is not P1 scope and their absence is stated,
  not implied-pass.

### 7.3 P2 — Sandboxed execution (agents enter, caged)

- **REQ-P2-01 (M)** Each run executes in a git worktree +
  Docker/Podman container; network policy per capability;
  `allow_write` enforced by the sandbox — write outside =
  run failure + ledger event (INV-F7). Checkpoints recorded
  per run.
- **REQ-P2-02 (M)** Run completion is from observed exit code,
  changed files within `allow_write`, verification results and
  head SHA — never agent prose. Exit-0 with empty diff =
  `failed` (kept from old DarkFactory).
- **REQ-P2-03 (M)** Model gateway is provider-agnostic in
  interface, **local-only** in backends (Ollama/llama.cpp/vLLM
  class); triage decisions are typed (Jev-style
  choice/score/noul), prose is never parsed for state. No API
  fallback path exists (INV-F4 in spirit and letter).
- **REQ-P2-04 (M)** Budget caps per task/run (wall-clock, tokens,
  retries; defaults §12.2) are enforced with hard stop,
  adjustable per task by a human, and every cap hit is ledgered.
  Wall-clock caps are mandatory (local models bound spend, not
  time).
- **REQ-P2-05 (M)** GitHub adapter flow: issue → interpretation →
  human gate → plan → gate → branch → run → **draft PR** →
  evidence record (run IDs, head SHA, digests). Existing identity
  reused; no silent token fallback; no `gh` subprocess mutation.
- **REQ-P2-06 (M)** Merge, publish, spend, send remain human hard
  gates; the factory has no function that merges its own PR.
- **REQ-P2-07 (M)** Live evidence producers, one per category,
  throwaway consumer first: `fleet` = install candidate into
  consumer repo, read back receipt digests + consumer CI green
  on exact head (positive test 14); `governed-e2e` = full ID
  chain incl. independent human (test 15); `web-ux` = deployed,
  browser-authenticated session, screenshots + log digest bound
  to candidate digest (test 16); `packaging` incl. SBOM gate
  (REQ-P0-07).
- **REQ-P2-08 (M)** Receipt verification by readback:
  `{owner, source_branch, tag, sha, digest, file_hashes}`;
  ownership/branch mismatch = conflict, fail-closed per repo.
- **REQ-P2-09 (M)** Task verification may call `slop verify` when
  it exists and record its tier report as evidence (seam 1,
  plan §4); P2 must not depend on slop existing.
- **REQ-P2-10 (M)** Hardware entry gate: local-model capacity
  (s002 RTX 3090 no-POST since Oct 2026; desktop/Mac unverified)
  is checked and recorded before P2 build; insufficient capacity
  is a Patrik decision (§12.3), never a silent API switch.
- **REQ-P2-11 (S)** Repair loop: failed verification → bounded
  retry as a *new run* on the same task (retry count capped);
  task `done` is terminal, reopen = new task.
- **REQ-P2-12 (S)** Candidate workflow parameterized by reviewed
  integration ref; `pull_request` semantics (no secrets,
  packaging-only max) vs `main`/release (live categories
  allowed); required-check names generated from the category
  table — renaming a job cannot create a claim.

### 7.4 P3 — Fleet + dashboard surface

> **PROVISIONAL-UNTIL-P0-EVIDENCE** (rot freeze 2026-12-28, paper fix 7): requirements below are design intent, not commitments, until P0 evidence + Patrik re-tap (gate in `dfnew-adr-04-surfaces-selfhost.md` banner).

- **REQ-P3-01 (M)** Fleet reconcile isolates per repo: empty /
  archived / no-ref repos classified `ineligible-empty` /
  `ineligible-archived` with reason, never crash the batch;
  conflicts fail-closed per repo, never silently skipped or
  force-retired (negative test 10).
- **REQ-P3-02 (M)** Convergence reported as exact `n/N` with
  per-class counts (`converged/conflict/pending-current/
  ineligible-*`); partial convergence never renders as success;
  auto-issue closes only on full convergence or explicit scoped
  acceptance (negative test 11, positive test 19).
- **REQ-P3-03 (M)** Fleet logic lives in the engine under the
  invariant test harness; no standalone fleet scripts outside it.
- **REQ-P3-04 (M)** Pending-current PRs are aged and escalated in
  the report; receipt conflicts resolve only by re-issue under
  correct ownership/branch or human-approved retirement.
- **REQ-P3-05 (M)** Dockflow panel (inside dashboard, not a
  separate app): PRD view, gate reports, tap question dialogs,
  task/run board, claim/evidence inspector with scope always
  visible, ledger timeline. Consumes factory API/MCP only; no
  Dockflow fork, no factory-owned shell.
- **REQ-P3-06 (M)** Every panel element Patrik mentions is fully
  adjustable (settings/drag/context-menu/persistence), never
  hardcoded; OLED grayscale, one responsive component tree
  mobile-first, no page titles, production polish. Fixture data
  is labelled fixture, never mocked-live.
- **REQ-P3-07 (M)** Remaining surfaces from the same registry:
  TUI, webhooks, workers; DB surface = read projections only
  (NG-10). Parity trace: same action via panel/CLI/TUI/MCP/API
  → same guard, same error code, same ledger event shape.
- **REQ-P3-08 (M)** UI acceptance is Patrik's live view on real
  data; builder probes/screenshots/counts never close a UI item.
- **REQ-P3-09 (S)** Panel work may start against the P0 registry
  with labelled fixtures; panel is last in P3 so Dockflow
  instability cannot block the factory (risk R4).

### 7.5 P4 — Self-hosting (the seed closes)

> **PROVISIONAL-UNTIL-P0-EVIDENCE** (rot freeze 2026-12-28, paper fix 7): requirements below are design intent, not commitments, until P0 evidence + Patrik re-tap (gate in `dfnew-adr-04-surfaces-selfhost.md` banner).

- **REQ-P4-01 (M)** Factory PRD v2, written in its own PRD
  format, covers P0–P3 as-built; reconciler diff vs the running
  system is the work queue (rot becomes visible work).
- **REQ-P4-02 (M)** Self-build loop: factory proposes tasks
  against its own PRD, executes in sandboxes, opens draft PRs
  with evidence; Patrik merges. First self-hosted change is
  small, real, boring (e.g. a new gate finding type).
- **REQ-P4-03 (M)** Invariant mutation testing: deliberately
  weakening an invariant in a branch is caught by the factory
  as drift/claim failure in CI — the system catching its own
  lie, on purpose.
- **REQ-P4-04 (M)** Self-hosting claim scope states exactly what
  was self-produced (task/run/evidence/claim) and that merge was
  human; anything less is labelled partial by the system itself.

### 7.6 Non-functional (all phases)

- **REQ-NFR-01 (M)** Determinism: compile/derive/verify are pure
  functions of their inputs; same inputs → byte-identical outputs
  and diagnostics on any OS (INV-F12).
- **REQ-NFR-02 (M)** Durability claims match code: fsync
  file+dir on state/receipt writes, or the claim is dropped from
  docs — claim matches code either way. Ledger backups + restore
  drill before any durability claim.
- **REQ-NFR-03 (M)** Every error is a coded diagnostic
  (contracts §12) naming the construct/path/record; no bare
  "invalid", no stack-only crash, exit codes stable.
- **REQ-NFR-04 (M)** Public-repo hygiene: secret scan CI,
  nothing copied from private-agents, live-looking keys from old
  transcripts never enter this repo (risk R8).
- **REQ-NFR-05 (S)** Teachability: Patrik can explain every
  subsystem at maturita; ADR per phase; scope cuts prefer
  teachability over feature count (risk R7).
- **REQ-NFR-06 (S)** Performance is not a P0–P4 gate except:
  ledger replay and reconciler complete on fleet-scale inputs
  (current ~20-repo fleet, full ledger) without manual sharding;
  measured numbers recorded, not asserted.


## 8. Acceptance

### 8.1 Acceptance checklist (done = all per phase, evidence attached)

- [ ] **AC-P0-1** Negative tests 1–12 green; positive 13/17/18/20
  green; counts real (REQ-P0-15).
- [ ] **AC-P0-2** Ledger replay on fresh DB reconstructs state;
  chain verifies; planted chain break / unknown kind rejects
  (REQ-P0-09/10).
- [ ] **AC-P0-3** A `packaging-only` claim renders scope+gaps on
  CLI (JSON+human), API, MCP; projection drift test in CI
  (REQ-P0-06).
- [ ] **AC-P0-4** Parity trace: same kernel call via CLI/API/MCP →
  same guard outcome, error code, ledger event shape (REQ-P0-13).
- [ ] **AC-P1-1** Seed PRD compiles byte-identically twice;
  G0–G3 reports + answered questions on record; derived plan
  human-approved (REQ-P1-02/03/09).
- [ ] **AC-P1-2** Reconciler vs old DarkFactory: truthful diff,
  #2718/#2727 conditions present as drift, zero mutations
  (REQ-P1-07/10).
- [ ] **AC-P1-3** Hand-edit of a generated file → three-way
  conflict surfaced, no silent overwrite (REQ-P1-06).
- [ ] **AC-P2-1** Throwaway-repo issue → draft PR + evidence
  record (run IDs, SHA, digests) end-to-end (REQ-P2-05).
- [ ] **AC-P2-2** Planted mock-evidence substitution rejected
  live; budget-cap kill-switch demonstrated; sandbox escape
  (write outside `allow_write`, network egress) fails closed
  and is ledgered (REQ-P2-01/04, INV-F2/F7).
- [ ] **AC-P2-3** Each live category verified only by its real
  producer evidence (positive tests 14–16) (REQ-P2-07).
- [ ] **AC-P3-1** Fleet run over current fleet: exact `n/N` +
  per-class counts, zero mutations outside lanes, empty/conflict
  repos contained (REQ-P3-01/02, positive test 19).
- [ ] **AC-P3-2** Patrik approves a plan and inspects a claim in
  the Dockflow panel live; his screen is acceptance (REQ-P3-05/08).
- [ ] **AC-P3-3** Surface parity trace across panel/CLI/TUI/MCP/API
  (REQ-P3-07).
- [ ] **AC-P4-1** Merged self-produced commit with full
  task/run/evidence/claim chain, scope stated by the system
  (REQ-P4-04).
- [ ] **AC-P4-2** Weakened-invariant branch caught as drift/claim
  failure in CI (REQ-P4-03).
- [ ] **AC-X-1** README + maturita material: thesis, honest scope,
  limitations, demo script, quantitative results (§11).
- [ ] **AC-X-2** No phase claimed done by agent assertion; each
  gate's claim record exists and its scope is the status (§4).

### 8.2 Phase gates (evidence, not vibes)

| Gate | Exit evidence |
|---|---|
| P0→P1 | Negative suite green; replay on fresh DB; scope on all projections, drift test CI |
| P1→P2 | Own PRD compiles + G0–G3 + approved plan; truthful reconciler diff on old DarkFactory |
| P2→P3 | Throwaway issue → draft PR + evidence; mock substitution rejected live; cap + sandbox-escape fail-closed demos; hardware gate recorded |
| P3→P4 | Fleet `n/N` exact, zero out-of-lane mutation; Patrik live panel approval + claim inspection; parity trace |
| P4 done | Merged self-produced commit, full chain, scope stated by system |
| P5 entry | Own ADR + spike kill criteria per item, before build |

No phase starts on the previous phase's prose. A gate that
cannot produce its evidence leaves the phase `blocked` with the
reason on the record.

### 8.3 Cut order if squeezed

Cut in this order, recording each cut in README/maturita
limitations (never silently dropped):

1. P3 TUI/webhooks/workers (keep panel + CLI/API/MCP).
2. P2 `web-ux` producer (category stays in table, claim simply
   never issued; scope honesty intact).
3. P1 deriver breadth (skeleton/contracts minimal; task plan kept).
4. P3 panel polish beyond claim inspector + question dialogs.
5. P2 repair loop (REQ-P2-11); single-attempt runs, human retry.

**Never cut:** claim verifier, category table, negative tests,
ledger + replay, scope labelling on projections, identity
binding, sandbox `allow_write`, budget hard stop. Those are the
thesis. Quality first, dates dead: squeeze changes scope via
this list, never claim scope.

## 9. Demos (exact)

### 9.1 The lie, rejected — 60-second opener (P0)

Issue a `fleet` claim backed by a `local-suite` evidence record
named `fleet`, green, correct SHA. Verifier rejects:
`DF-CLAIM-002` (evidence kind cannot satisfy category). Re-issue
as `packaging`/`packaging-only` with SBOM evidence: verifies,
and every surface renders `packaging-only` + gaps. That is
#2718 made unrepresentable.

### 9.2 Fleet honesty (P3)

Run fleet reconcile over a mixed fixture (converged / conflict /
empty / archived / pending-current): output exact counts,
`converged: n/N`, exit non-zero, no repo mutated outside its
lane, empty repo classified not crashed. #2727's opposite
failure, stated plainly.

### 9.3 Live loop (P2, maturita main demo)

Small issue on throwaway repo → interpretation → human gate
(Patrik taps) → plan → gate → branch → sandboxed run → verify →
draft PR → evidence record with run IDs/SHA/digests on screen.
Recorded fallback from a real run + failure record if live
fails; never demo from prose.

### 9.4 Self-hosting (P4)

Show the merged commit whose task/run/evidence/claim the factory
produced, claim scope read aloud exactly as recorded, human
merge named as the human step. Then the mutation test: weaken
an invariant in a branch, factory catches it.

## 10. Metrics

### 10.1 Thesis metrics (phase pass/fail)

- Negative tests 1–12 passing / total; positive 13–20 as phases land.
- Claims issued by category+scope; live claims with independent
  issuer = 100% (INV-F5), scope-elision drift failures = 0.
- Ledger replay: events replayed, chain verified, state hash equal.
- Fleet: `converged n/N` + per-class counts per run; batch
  crashes from single-repo conditions = 0.
- Sandbox: escape attempts blocked / attempted (planted + real);
  cap hits ledgered = 100%.

### 10.2 Leverage metrics (reported, not pass/fail)

- PRD nodes → tasks derived; questions asked/answered/deferred;
  gate findings by severity.
- Runs per task, retry rate, wall-clock/token use vs caps,
  draft-PR acceptance rate (merged / opened, human decision).
- Reconciler diff count + median diff age (PRD-rot gauge).

### 10.3 Honesty metrics (ongoing)

- Any status rendered without claim ref = defect count, target 0.
- Identity-degraded events; degraded-scope claims vs failures.
- Cuts taken from §8.3, each recorded; unrecorded cut = defect.

### 10.4 Maturita metrics

Negative-test count, category/evidence-shape table, fleet
convergence counts, trace/evidence digests shown, demo timings
rehearsed twice clean. Every number traceable to a record.

## 11. Maturita

Old DarkFactory paper is finished; darkfactory-new strengthens
the defense, does not replace the paper. Dates/subjects
unverified (CERMAT extract unread); plan assumes spring 2027,
quality first, no date-driven scope cuts that falsify claims.

### 11.1 Demo arc (fix.md §4, ~15 min)

1. Claim (1m): completion from exit codes/SHAs/evidence, never
   prose. Show result-capture.
2. Defect (2m): #2718 live — packaging real, three live jobs were
   local mocks, verifier bound names. "Schema-valid, not proof."
3. Why it matters (1m): acceptance-by-name as the general agent
   failure class.
4. Fix (3m): claim/evidence binding, scope in the type, mock
   cannot satisfy live, independent issuer, identity binding;
   negative test rejecting mock substitution live (§9.1).
5. Fleet honesty (2m): #2727 — refuses to lie, conflicts
   preserved, empty repos crashed batch; `n/N` + isolation (§9.2).
6. Live loop (5m): §9.3, exact SHAs/digests on screen, recorded
   fallback ready.
7. Bridge (2m): paper pin → darkfactory-new → slop/big system;
   limitations owned.

### 11.2 Defense Q&A (prepared, short answers in maturita material)

Why not just more tests (tests ≠ evidence binding) · harness/
model boundary · local-only models and hardware limits · what
Stage B would require (independent human + protection evidence)
· "is it production-ready" — answered with the scope record,
packaging-only vs live, exactly as the system would · sandbox
escape surface · ledger durability (fsync claim matches code) ·
what self-hosting does and does not prove.

### 11.3 Maturita risks

P2 live loop not ready → recorded real run + failure record
shown truthfully, on-thesis either way. Overclaim → tier/scope
labels everywhere, limitations first-class. Unteachable scope →
cut to teachability (§8.3, REQ-NFR-05). Demo-scope lock date is
an open decision (§12.6).

## 12. Open decisions (Patrik; recommendation where one exists)

1. **Claim categories v1** = `packaging/fleet/governed-e2e/
   web-ux`? (P0; contracts §4 assumes yes, marked there.)
2. **Cap defaults**: per-run wall-clock / tokens / retries
   numbers. (P2; contracts carries fields, no numbers.)
3. **Local-model hardware**: fix s002 (RTX 3090, no POST since
   Oct 2026), use desktop/Mac, or revisit local-only with eyes
   open? (P2 entry gate, REQ-P2-10.)
4. **Seed PRD scope**: P0–P1 exact with later phases as `STAGE`
   nodes (recommended), or P0–P3 aspirational? (P1.)
5. **Dockflow = ratified ultimate-app target or parallel?**
   (Already open; affects P3 panel target only, factory works
   either way.)
6. **Maturita demo scope lock**: when P2 must be demoable or the
   fallback recording is captured. (Dates/subjects still
   unverified — CERMAT PDF unread.)
7. Carried, non-blocking: sandbox Docker vs Podman default;
   GitHub App identity timing (NG-4 defers); gates G4–G7 scope;
   freshness windows per category (contracts §4 defaults marked
   `[v1-decision]`, Patrik may override before P0 build).

Undetermined choices become decisions recorded here with
rationale — never invisible defaults in code. `[v1-decision]`
marks in contracts are builder defaults awaiting Patrik, not
ratified decisions.

## 13. Risks

| # | Risk | Mitigation |
|---|---|---|
| R1 | False green returns via a new surface eliding scope | Projections generated from claim record; drift test CI; negative test per surface (REQ-P0-06) |
| R2 | Local-only models + hardware (s002 dead, desktop/Mac unverified); P2 quality model-bound | Gateway swappable; P0/P1 need no model; hardware entry gate REQ-P2-10; revisiting local-only = Patrik's explicit call |
| R3 | Scope creep into framework/harness/model | NG-1 + P5 list explicit; slop seams only (plan §4) |
| R4 | Dockflow dependency (build/504/loop issues, Percy-side) | CLI/API/MCP first, panel last in P3; headless usable; coordinate-only until Patrik says help |
| R5 | Agent cost/runaway | Default caps adjustable, hard stop, ledgered; wall-clock mandatory |
| R6 | PRD rot (PRD diverges from code, diff ages) | Diff-age escalation; P4 self-hosting makes rot its own queue |
| R7 | Solo-operator defendability at maturita | ADR per phase, rehearsal gates, teachability cuts |
| R8 | Public repo + secrets (live-looking keys in old transcripts) | Secret scan from first commit; refs only; nothing copied from private-agents |
| R9 | Invariant gaming (weakening contracts to pass) | Contracts originate in PRD; weakening = drift; mutation testing P4; category-table changes governed |
| R10 | Ledger corruption / durability overclaim | Hash chain + backups + restore drill; fsync-or-drop-claim (REQ-NFR-02) |

## 14. Traceability

GOAL-1 → REQ-P0-01…08/15, AC-P0-1/3, §9.1 ·
GOAL-2 → REQ-P1-01…10, AC-P1-1…3 ·
GOAL-3 → REQ-P2-01…08, AC-P2-1…3, §9.3 ·
GOAL-4 → REQ-P3-01…08, AC-P3-1…3, §9.2 ·
GOAL-5 → REQ-P4-01…04, AC-P4-1/2, §9.4 ·
GOAL-6 → §11, AC-X-1.
JTBD-1 → REQ-P0-06 · JTBD-2 → REQ-P1-03/04 · JTBD-3 →
REQ-P2-01/04/05 · JTBD-4 → REQ-P0-12/13, REQ-P3-07 · JTBD-5 →
REQ-P3-01/02 · JTBD-6 → REQ-P1-07 · JTBD-7 → §9, §11 ·
JTBD-8 → REQ-P4-02.
INV-F1…F12 → contracts §11 (enforcement + counter fixture each).
Negative/positive tests 1–20 (fix.md §3) → REQ-P0-15, AC-P0-1,
phase gates §8.2. Schemas for every record named here →
`dfnew-contracts.md`.

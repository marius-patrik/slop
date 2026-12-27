# slop + darkfactory-new — adversarial harmonization r4 (2026-12-27)

Status: **proposed, no build, no repo push.** Parent handles push.
Read: `slop-r2-synthesis.md`, `slop-alignment-index.md`,
`dfnew-alignment-index.md`, `darkfactory-new-plan-2026-12-27.md`;
checked against `slop-contracts.md`, `slop-r2-contracts-amendments.md`,
`slop-r3-grammar-public-boundaries.md`, `slop-r3-schedule-scaffold.md`,
`dfnew-contracts.md`, DF-303 in `dfnew-adr-04-surfaces-selfhost.md`,
scope/category sections of `dfnew-adr-01-truth-kernel.md`.
Not re-read line-by-line: all 50 DF ADRs, all slop ADRs. Claims below
cite the sections actually checked; anything else is labelled open.

## 0. Verdict — three false harmonies

Both tracks say "shared substrate, separate systems, no mutual
blocking." The boundary is right. The substrate is **not yet shared**;
it is two similar designs that have already diverged in the exact
places where divergence becomes false green:

1. **Hash.** `dfnew-contracts.md` §0.3 claims canonical hashing is
   "[shared with slop]" — but it specifies the pre-r2 slop rule:
   generic removal of every `*_hash` field, `semantic_hash` removing
   only `span`, `content_hash` naming. Slop r2 amendments §6 replaced
   all three (explicit preimage table, semantic removes whole
   `origin`, L1 `artifact_hash`), precisely because generic removal
   strips `origin.preset.hash` and defeats provenance. DF adopted a
   snapshot slop then corrected. Today the same document hashed by
   both systems can produce different digests under the same field
   names. That is worse than different names.
2. **Truth scope.** DF ADR-01 defines five scope labels
   (`packaging-only | local-verified | fleet-live | governed-live |
   web-live`), structured `ClaimScope{label,environment,coverage,
   exclusions}`, a 7-variant `ClaimSubject` union, `kernel` at 7d
   freshness. `dfnew-contracts.md` defines binary
   `Scope = "packaging-only" | "live"`, a single repo-SHA `Subject`,
   `kernel-internal` at 30d. The dfnew alignment index flags only the
   `kernel`/`kernel-internal` name and cap numbers as cross-doc
   harmonization items. It understates its own divergence: scope
   model, subject model, and freshness also conflict, and binary
   scope is the exact thing ADR-01 says caused #2718. One of the two
   DF documents is wrong; until Patrik picks, "DF truth kernel" is
   not one design.
3. **Evidence seam.** DF contracts already include `"slop-verify"` in
   the closed `EvidenceKind` enum, but no category row requires or
   accepts it — it is dead evidence: recordable, satisfying nothing.
   DF-303 meanwhile says the kind is to be *added later* by explicit
   change and recommends a different name, `verification-report`.
   Both cannot be the plan. And slop's verify evidence record
   (r2-verification §3.3) binds to `input_hashes{l1,preset_pins,
   schema}` + pins + rung, while DF evidence binds to repo
   `head_sha/tree_sha` + identity + freshness. Neither shape can
   carry the other without a mapping contract that does not exist yet.

Conclusion: harmonize on paper tomorrow (one substrate annex, §2),
build **one** track (§5), keep code separate. Shared code now would
couple two unproven kernels; shared *words* with divergent meanings
is the current failure mode and must die first.

## 1. Boundary (ratify as-is; it is the strongest part)

| | slop | darkfactory-new | Dockflow |
|---|---|---|---|
| Layer | framework/language slice | factory/app-layer | app/dashboard Patrik uses |
| Proves | declare-once → IR → GUI/CLI/MCP parity, loss refusal, eject | PRD → plan → sandboxed agents → claim/evidence | ultimate-app target (or parallel — open) |
| Repo/state | own public repo, own daemon/ledger/PGlite | own public repo, own daemon/ledger/Postgres | Percy builds; coordinate-only |
| Surfaces committed | L2: gui+cli+mcp, api off, tui out | P0: registry CLI/API/MCP core; gui/tui/panel/webhook P3 | React/Dockview |
| Writes | explicit expose, MCP destructive opt-in | default-deny, human_gate, no merge/publish/spend function exists | expose-all D4 (dashboard only, transfers nowhere) |
| Old DarkFactory | demo ancestor only | successor, not fork; old repo archived untouched | — |

Rules that survive adversarial reading:

- No shared package, schema file, ledger, daemon, or IR. Cross-system
  references by digest only (DF-303.1). Adoption of slop by factory
  is seam 4 / P5+ spike, never a dependency.
- Neither phase gate lists the other. DF P0 passes with slop absent
  (CI job without slop installed — DF-303 acceptance, keep).
- Slop rung wording binds factory docs: factory may not claim a seam
  capability beyond slop's declared rung; rung downgrade narrows
  factory claims same commit.
- `.df` exists in neither. `df` CLI = factory, `slop` CLI = slice.
  Factory does not read/write `.slop` except seam-2/3 generators.
- Maturita: one arc, DarkFactory thesis leads, slop honesty beats
  (r3 boundaries §4). Two demos = neither lands.

Boundary leak to close: both plans quietly claim Patrik's same hours
(slop midpoint 45min + rehearsal; DF plan approvals + Dockflow live
acceptance) and the same integrator. "No mutual blocking" is true of
code and false of calendar. §5 prices that.

## 2. Shared substrate contracts (proposed canonical annex)

Form: one annex mirrored into both repos at ratification, versioned
`substrate/1`. It defines **common core + named local extensions**.
Anything not in the core is system-local and must not reuse a core
field name with different meaning. Changing core = both systems bump.

### C1. Canonical JSON + hash (adopt slop r2 §6 wholesale; DF §0.3 rewritten)

- Canonical bytes: slop r2 §6.3 rules verbatim — key sort by Unicode
  code point (not UTF-16), no Unicode normalization, ECMAScript
  `Number::toString` float form, int64 never through JS `number`,
  duplicate keys and lone surrogates refused, `decimal` as scaled
  string, datetime RFC 3339 UTC millisecond form, absent-not-null
  except explicitly typed `| null`, per-field array-order table
  (set-like sorted, order-semantic never sorted).
- **Explicit preimage table replaces generic `*_hash` removal**
  everywhere. Every hash field in both systems gets a row: hash name,
  document, fields removed, fields kept. A hash without a row is a
  validation error, not a convention.
- Names: `semantic_hash` = meaning identity (origin/span excluded);
  `artifact_hash` = provenance identity (origin included);
  `content_hash` = plain document digest where no semantic/artifact
  split exists. DF PRD-IR currently has `semantic_hash` (span-only
  exclusion) + `content_hash`; under the annex it becomes
  `semantic_hash` (span **and** any origin/provenance excluded) +
  `artifact_hash`. If DF wants span-only semantics, it must rename
  the field — same name, different preimage is banned.
- Hash format `sha256:<64 hex>` both; DB `bytea` is the same 32
  bytes (DF §0.3, keep). Hashes never trusted on read; recompute or
  refuse (`SLOP-IR-002` / `DF-SCHEMA-002`).
- Shared fixture: one canonicalization corpus (Czech diacritics
  NFC/NFD, non-BMP, 2^53±1, `-0`, `1.0`, CRLF, duplicate keys, lone
  surrogate) with expected digests, run by both CIs. This is the
  only shared *artifact*; it is test data, not code. Divergence =
  both builds red. This single fixture would have caught false
  harmony #1.

### C2. IR discipline (two IRs, one identity law)

- Slop L1 (`slop.ir/1`, definitions) and DF PRD-IR (`df.prd-ir/1`,
  nodes/edges) stay different IRs; neither is a subset; no
  translation claimed (DF-303.1).
- Common law: closed kind enums (unknown kind = refusal naming
  roadmap phase, never partial acceptance); IDs immutable, rename =
  new ID + supersession record; deterministic compile (same input →
  byte-identical canonical IR, no timestamps/host/map-order);
  provenance on every generated node (`origin` slop-side; DF
  derivers record generated-file content hash + header, INV-F10);
  status is a projection of ledger/evidence, never hand-set
  (DF node `implemented/verified` evidence-gated; slop tier/exposure
  inside semantic hash — r2 §6.2 consequence stated, not hidden).
- Span shape already identical (`{file,start{line,col,offset},end}`,
  repo/package-relative, byte offsets). Keep; note slop artifact
  hash is CRLF-sensitive by design, DF semantic hash must state its
  CRLF behaviour in the preimage table.

### C3. Registry + exposure (one pattern, two schemas, shared legality)

Core entry both systems must carry, same names/semantics:
`name/id`, `kind: query|action|pure`, input/output schema,
`exposure` (declared, default-deny), guard/human-gate marker,
destructive marker, ledger-event-on-success (actions only),
since-phase/rung. Local extensions: slop `effects[]`, `errors[]`,
`contracts`, `tier`, `tests`; DF `capabilities_required[]`,
`description`.

- Exposure representation diverges (slop sorted list `[gui,cli,mcp]`;
  DF boolean record incl. `panel,webhook`). Harmonize semantics, not
  syntax: exposed set is explicit; **dead-exposure is a load error**
  in both (exposing a surface with no adapter at current rung/phase
  refuses — slop INV-4 rule, DF-301 adopts). DF registry must
  therefore know current phase surface availability, or `tui:true`
  in P0 is a dead knob wearing a boolean.
- Authority: explicit per-surface, nothing exposed until declared;
  D4 expose-all transfers to neither. Destructive/write projection
  to MCP needs per-function opt-in on top of exposure (slop r2 §7.4;
  DF: `human_gate` + capabilities — state that DF MCP write exposure
  is opt-in per function, currently implied, not written).
- No merge/publish/spend/send function exists in DF registry; slop
  equivalent: `secrets:*` effects block MCP/API projection without
  guard+redaction. Same principle: dangerous authority is
  unrepresentable, not merely guarded.
- Registry identity: DF `Registry.content_hash` = handshake hash;
  slop `exposed_schema_hash` (r2 §6.5, exposed defs only). Annex:
  handshake compares semantic identity (refuse) + artifact/registry
  hash (warn or refuse per system, stated); clients cache tool lists
  against exposed-schema hash. DF should adopt exposed-only hashing
  for MCP tool-list caching or state why full-registry hash is safe
  (it leaks unexposed function names to MCP clients — check).

### C4. Envelope, diagnostics, exit codes (nearly converged; finish it)

- Exit codes already agree in outline 0–6 (success / typed-or-domain
  refusal / validation / contract-invariant / transport / verify
  divergence / internal). Two mismatches to fix in annex:
  idempotency-conflict exit (slop r2: 1, caller-state conflict;
  DF `DF-SURFACE-003`: 2) — pick 1, same reasoning both sides;
  ledger-chain failure (slop: 3 corruption; DF `DF-LEDGER-001/002`:
  5 divergence) — pick one; recommendation 5 when replay/verify
  discovers it, 3 when a live mutation path hits it, stated per code.
- Envelope: slop r2 §2 three-case envelope
  (`Success|TypedFailure|DiagnosticFailure`, all with `meta`) is
  strictly more precise than DF `CallResult` (ok/value/ledger_seq |
  diagnostics). DF adopts: typed domain refusals (gate fail, claim
  verify fail, fleet partial) are **values with exit 1**, not
  diagnostics — DF §12 already says this in prose; its envelope
  cannot express it. `meta` carries trace id + ledger ref
  (`{seq,hash}|null`) + identity/scope where relevant. One parser
  for agents across both CLIs is the payoff.
- Diagnostics: parallel prefixes (`SLOP-*`, `DF-*`), shared shape
  `{schema,code,severity,message,span?,hint?}`, codes stable forever,
  meaning never reused, warnings never substitute for refusal, no
  warning-severity entries inside a failure. DF-303 open item closed
  by this annex.

### C5. Ledger (same discipline, different payloads, one genesis law)

Current divergence, all load-bearing:

| Aspect | slop r2 §5 | DF contracts §6 |
|---|---|---|
| seq | starts 0, gapless | starts ≥1, gapless |
| genesis prev | `sha256:` + 64 zeros | `prev_digest: null` only seq=1 |
| digest | `sha256(canonical(event − hash))`, prev inside | `sha256(prev_bytes ‖ canonical(event − digest))` |
| appends on | committed actions only; queries/failures/replays never | `function.called` "every registry call" + domain event |
| payload | delta ops (full before/after), args/result hashes, effects observed | per-kind `payload` + `payload_schema_version` |
| actor | `{kind:human\|agent\|system, id}` + surface | `actor_id` + full `Identity` |
| truncation | undetectable alone; anchors + `--expect-head`, claim bounded | not addressed |

Annex decisions (proposed):

- Genesis: seq starts **1**, `prev_hash` = zeros-hash (never null —
  one type, no special case in verifiers). Slop changes; pre-build,
  free.
- Digest: `sha256(canonical(event minus hash))` with `prev_hash`
  inside the preimage (slop form). DF's concatenation form is a
  second construction to audit for zero benefit.
- Append law: **committed actions and domain state transitions
  append; queries never; failures append only where the failure is
  itself domain state** (DF `gate.failed`, `run.escape_blocked`,
  claim rejection recorded as evidence — yes; a validation refusal
  or guard refusal — no, slop rule). DF `function.called` on every
  call contradicts its own registry table (queries show ledger event
  `—`) and would ledger reads; restrict `function.called` to
  actions, or drop it where a domain event already records the call
  (double-append per call = replay must dedupe forever). Pick:
  domain event is the record; `function.called` only for actions
  with no domain kind.
- Idempotency: scope `(system, function/def, key)`, key regex and
  conflict semantics from slop r2 §5.3; DF required-for-actions
  stance kept for factory writes, slop optional-key stance kept for
  app actions — difference stated, conflict exit unified (C4).
  Replay re-checks exposure/capability, never re-executes.
- Replay: fold in seq order; unknown kind / gap / digest mismatch =
  error naming seq, never skipped; state hash equality is the gate;
  historical payload versions replayable forever. Schema-transition
  refusal (slop `SLOP-STORE-006`: old deltas under new semantic hash
  without migration loss report) adopted by DF for PRD-IR version
  transitions.
- Truncation honesty both sides: chain proves modification/reorder,
  not tail deletion; external anchor (head in envelope/status,
  `--expect-head`) required before any tamper-evidence claim. DF
  docs currently silent — silence will become a claim at maturita.
- Sensitivity: slop delta contains app data plaintext (ledger =
  store sensitivity). DF payloads must state the same for
  evidence/claim records; secrets refs only, by typing not scrubbing.

### C6. Evidence + claims (the seam contract, written before either builds it)

- Tiers ≠ claims (DF-303.2, ratify): slop V0–V2 describe how
  evidence was produced; DF categories describe what scope is
  claimed. "V2 verified" is never a scope. `proven/identical/
  equivalent` banned in both.
- Resolve false harmony #3 now: evidence kind name **`slop-verify`**
  (already in DF enum; renaming to `verification-report` is churn),
  but it stays **unacceptable to every category** until seam 1 gate:
  category-table governed change adding it to named rows
  (recommendation: may support `kernel`/`packaging` sub-checks,
  never sufficient alone for any live label), with negative tests.
  Until then DF docs must say "enum reserved, satisfies nothing" —
  a reserved kind that looks usable is a dead knob.
- Mapping `slop verify` report → `df.evidence/1` (seam 1 shape,
  frozen on paper now):
  `kind:"slop-verify"`; subject = artifact subject
  `{name: app, digest: artifact_hash}` **plus** repo commit when the
  app lives in a repo — this requires DF ADR-01's subject union;
  contracts' repo-only `Subject` cannot represent a slop app that
  has not been committed, which is the normal slice state.
  `log_digest` = verify evidence hash; `gaps[]` = every
  `unverified`/`refused` line + trap classes with 0 executed
  (0 executed = gap, never absent); executed counts, seed, oracle,
  rung, surfaces, pins carried in a typed `producer` block, not
  prose `note`; verdict `pass` only if summary fail/diverge = 0
  **and** no required class unverified. Freshness: any input-hash
  change stales the evidence immediately (slop staleness rule),
  stricter than DF time-window freshness — verifier checks both.
  Independence: slop verify run by the same agent that wrote the
  code is not independent evidence for live labels (INV-F5);
  sealed-fixture protocol is how slop earns partial independence,
  and the evidence record must say which fixtures were sealed.
- Scope model: adopt ADR-01 five labels + structured scope over
  contracts binary (see §3, P0-2). Slop rung (L0–L6/abort) is the
  same idea in slice form: cutting scope without swapping the
  sentence is false green. Annex states the shared law once:
  **every green carries its scope, coverage, and exclusions,
  generated from the record, on every surface; hand-written status
  text is a drift-test failure.**
- Negative-test primacy both sides: DF negative tests 1–12 and slop
  sealed planted fixtures (dead knob, divergence, mock substitution)
  are acceptance, written before/without mechanism authors. Mock/
  local evidence satisfying live scope is unrepresentable by
  category-table validation + verifier re-check (defence in depth).

### C7. Identity, capability, effects (three vocabularies, one law)

- Slop: declared `effects[]` + guard def + actor `{kind,id}` +
  surface. DF: `Identity{actor_id,app_id,auth,permissions,degraded}`
  + `CapabilityGrant` + `human_gate`. Annex law: identity bound in
  every ledger/evidence record; degraded identity ⇒ degraded scope
  or failure, never same claim; no silent fallback code path exists
  (INV-F4 = slop guard/exposure re-check on replay). Slop actor must
  grow an identity binding before MCP writes are anything but
  local-trust (r2 daemon token authenticates the client process, not
  the human/agent behind MCP — state that boundary in demo wording).
- Effects vs capabilities are not synonyms and must not merge:
  effect = what a definition may do to the world (static, in IR,
  semantic hash); capability = what an actor may invoke (grant,
  revocable, ledgered). Factory task `allow_write` is a third thing:
  sandbox-enforced write scope. Annex names all three; any doc using
  one word for another is a defect.
- Secrets: refs only in every document/ledger/evidence/trace, both
  systems, by typing. Public repos + old transcript keys: secret
  scan before first push and in CI, synthetic seed only (slop r3 P2/
  P3; DF R8). Nothing copied from private-agents harnesses.

### C8. Daemon + storage (same embryo, different bodies)

- One daemon owns store + ledger single-writer; surfaces are clients;
  no surface opens the DB; schema-hash handshake on connect,
  mismatch = refusal naming both hashes, never silent restart.
  Loopback-only internal RPC is not the API surface and is never
  demoed/counted as one (slop §3.5; DF-301 same).
- Storage divergence is real and acceptable: slop PGlite-embedded
  canonical (Postgres DDL generated), DF Postgres 17 canonical with
  PGlite local-dev. Shared law: Postgres dialect/schema discipline,
  SQLite never canonical (export only), JSON file-ledger = degraded
  rung with thesis swap, never equivalent mitigation. DF must state
  which mode P0 actually runs on the demo machine; "PGlite or server
  day one" is still open in dfnew index and it changes the daemon
  design, so it blocks P0 scaffold, not just P3.
- Two daemons on one machine (slop app daemon + factory daemon):
  port/token/data-dir namespaces already disjoint (`.slop-data/`,
  factory data dir); annex adds: neither daemon may proxy the other
  except through seam-1 CLI/API call with its own identity. No
  shared process "to save time" — that is the merge DF-303 rejected,
  arriving through operations instead of architecture.

## 3. Contradictions — ranked, with owner of the fix

P0 = blocks scaffold of the affected track. "Paper" = fixable in docs
before build; "Patrik" = values/approval tap; "Spike" = evidence only.

| # | Contradiction | Resolution | Owner |
|---|---|---|---|
| P0-1 | Hash preimages: DF §0.3 "shared with slop" vs slop r2 §6 (false harmony #1) | Annex C1; DF §0.3 + PRD-IR hash fields rewritten; shared canonical fixture | Paper |
| P0-2 | DF scope/subject/freshness: ADR-01 five labels + subject union + `kernel` 7d vs contracts binary + repo-only subject + `kernel-internal` 30d | Recommend ADR-01 model wins, contracts regenerated from it; index harmonization list corrected to name all four divergences | Patrik tap, then paper |
| P0-3 | `slop-verify` kind: in DF enum satisfying nothing vs DF-303 "add later as `verification-report`" | C6: keep name, reserved-until-seam-1, stated in contracts | Paper |
| P0-4 | Ledger genesis/digest/append law diverge (C5 table); DF `function.called` every-call vs own registry table | Annex C5 decisions; both contracts amended | Paper |
| P0-5 | Three "firsts": app/Dockflow ratified first, DF claims P0, slop claims a day; both gated on Patrik approvals + same integrator | §5 sequencing tap; one build track tomorrow | Patrik |
| P0-6 | Slop approval order self-contradicts: synthesis §4 build-gate first; r3 preflight P1 build-gate **last** (naming→daemon→L2→gate); index §2 gate first | §6 combined order supersedes; gate decision recorded once, scaffold after all preflight taps | Paper + Patrik |
| P0-7 | DF P0 storage mode open (PGlite vs server Postgres day one) while daemon design assumes an answer | Decide in DF-001..021 bundle (§6); spike F6-equivalent on demo machine | Patrik + spike |
| P1-1 | Envelope: DF `CallResult` cannot express typed domain refusal its own §12 describes | Adopt slop three-case envelope + meta (C4) | Paper |
| P1-2 | Exit-code mismatches: idempotency conflict 1 vs 2; ledger chain 3 vs 5 | C4 picks | Paper |
| P1-3 | Exposure syntax list vs booleans; DF dead-surface rule implied not mechanized (phase availability) | C3 semantics; DF registry gains phase-surface check | Paper |
| P1-4 | Cap defaults: DF ADR-01 vs ADR-03 token numbers (index harmonization #2); slop has no caps (slice) but seam timeouts exist | Harmonized DF default 1800s/200k/2/2/net-none pending Patrik numbers; blocks P2 not P0 | Patrik (numbers) |
| P1-5 | `governed-e2e` unissuable under reused GitHub identity (independence) — stated in index, but plan demo arc still shows live loop as maturita main demo | Demo wording caps at scope actually issuable; GitHub App trigger named (DF-202/DF-007) | Paper wording; Patrik for App timing |
| P1-6 | Slop L2 expose `[gui,cli,mcp]` vs DF all-surfaces-one-registry locked decision — looks contradictory, is not | Stated difference (r3 boundaries): same principle, different rung/phase; demo script says so before examiner asks | Paper |
| P1-7 | Public repo: slop r2/r3 public+license+scan in preflight; DF repo already public, license/scan status not stated in plan | Same preflight checklist applied to darkfactory-new before further pushes | Paper + Patrik license tap |
| P1-8 | Staffing: slop schedule assumes 4 builders + integrator; r3 boundaries map lanes to Annie+subagents as 2 tracks; DF P0 assumes lanes too; Percy on Dockflow | Real count tap (§5); 2 builders = 2 days slop; no plan may assume Percy | Patrik |
| P1-9 | Maturita dates/subjects unverified (CERMAT PDF unread) while both demo arcs are timed to the minute | Arcs built to be cut (already); date lock is a tap, not a schedule input | Patrik/school |

Not contradictions, despite surface tension: TS/Bun now + Rust later
(both, same trigger discipline); plain-DOM slop GUI vs Dockflow React
(accepted duplication); extractive summarize `compute:local` vs DF
local-only models (different claims, both anti-mocked-live).

## 4. Boundary enforcement (cheap, mechanical)

- Cross-repo grep gates in both CIs: banned claim words
  (`proven|identical|equivalent` near V2; "every surface" unqualified;
  "factory builds itself with slop"), rung/phase wording vs declared
  rung file, scope labels rendered from records (drift test).
- Canonicalization fixture (C1) in both CIs — the one shared artifact.
- DF CI job with slop absent; slop CI with no factory/Dockflow
  dependency. No-blocking proven, not asserted.
- Wording audit at each phase/rung gate: factory seam claims ≤ slop
  declared rung; slop demo claims ≤ rung reached.

## 5. Sequencing tomorrow (2026-12-28)

Adversarial constraint: slop slice = 90-min preflight + 11:15 elapsed
at 4 builders (or hard-10:00 with pre-agreed cuts); DF P0 = truth
kernel with negative tests first; Dockflow continues under Percy;
museic/tax/school exist. **Building slop slice and DF P0 in parallel
tomorrow is the one option that falsifies both**: same integrator,
same Patrik checkpoints, same daemon/ledger/registry problem solved
twice under time pressure — divergence C1/C5 would be baked into code
before the annex exists. Parallelism that is real: Percy/Dockflow,
sealed-fixture authorship, spikes on separate machines.

Recommended tomorrow = **decision + annex + spikes day; one build
track starts after, chosen by tap**:

1. **Taps block (Patrik, first, ~60–90 min):** §6 bundles 0–3 only
   (priority, naming/public/license, substrate annex C1–C8,
   truth-kernel scope model). Stop at first reject that breaks
   downstream. No scaffold before this block ends.
2. **Annex application (paper, parallel lanes, exclusive files):**
   DF contracts §0.3/§5/§6/§9 amended to C1/C4/C5/C6; slop contracts
   ledger genesis amended to C5; canonical fixture corpus written
   with expected digests; diagnostic/exit table frozen. Exit:
   grep-clean, fixture digests computed by a throwaway script
   (labelled throwaway, not a kernel).
3. **Spikes (evidence, not features):** F6 PGlite/Bun/MCP smoke on
   demo machine; F9a daemon transport stub labelled STUB; DF P0
   storage-mode smoke (same machine, decides P0-7). Kill criteria
   pre-written; failure = architecture decision same day.
4. **Sealed fixtures committed** for whichever track builds next
   (slop F1/F2/F7/F10 or DF negative tests 1–12), authors ≠ mechanism
   authors, hashes to integrator.
5. **Build-track choice tap (last):** slop slice day (next day, L2,
   hard stop, midpoint booked) **or** DF P0 start. Default
   recommendation: **slop slice first** — it is timeboxed with a
   hard stop and a degraded ladder, it de-risks the daemon/registry/
   ledger pattern DF P0 then reuses as discipline, and DF P0 has no
   date pressure that survives "dates dead, quality first." Counter-
   case stated honestly: DF is the maturita thesis subject and
   app-layer (closer to ratified app-first order); if Patrik weights
   thesis over framework proof, DF P0 first and slop parks as design
   with no penalty. Either is defensible; both-at-once is not.
6. Explicitly not tomorrow: seam 1–4 code, preset engine, TUI,
   DF P1+ derivers, Dockflow panel, any push beyond parent-handled
   docs, Percy reassignment without recorded Dockflow pause.

If Patrik orders a build tomorrow anyway: hard-10:00 slop variant
with r3 §3.1 cuts pre-agreed, preflight compressed into the tap block
above, DF limited to paper annex. Record that quality floor moved;
do not pretend the 11:15 plan fit.

## 6. Combined ADR approval order — SUPERSEDED as tap list

**SUPERSEDED as a tap list (2026-12-28, r5 §3 fix 1): do not tap from here. The one canonical tap list is `slop-alignment-index.md` §2 (20 taps, build gate = tap 14).** Below is provenance only.

Bundles 0–15 below were merged into canonical taps 1–20 (bundle
order preserved inside taps; build gate added as tap 14). Bundle
table kept as the dependency rationale, not an approval sequence:

80 decisions exist (slop: build gate + ADR-00 + 28 ADRs; DF: 50 ADRs
DF-001..021/101..113/201..209/301..307). One-by-one tapping all 80 is
approval theatre; batch by dependency bundle, approve/amend/reject
per bundle, stop at first bundle whose rejection invalidates later
ones. Scope-only deferrals batch into one tap. Internal order of each
track preserved inside bundles.

| Bundle | Contents | Blocks |
|---|---|---|
| 0. Priority | App-first exception: slop slice day vs DF P0 vs Dockflow order (§5.5); builder count; Percy stays; hard stop + midpoint booked | everything |
| 1. Naming/public | slop name + public repo + license; DF public-repo license/scan checklist; availability checks before further pushes | any push |
| 2. Substrate annex | C1–C8 above as `substrate/1`; supersedes DF §0.3, slop ledger genesis, envelope/exit picks | both scaffolds |
| 3. Truth kernel | DF-001..021 esp. five scope labels vs binary (P0-2), categories incl. `kernel`, freshness, subject union, storage mode P0 | DF P0 |
| 4. State ownership | Slop ADR-00 daemon + ADR-03.5 storage; DF daemon/registry DF-301 core | slop scaffold, DF P0 |
| 5. Slop kernel/DSL | ADR-01.1 TS-now, 01.3 DSL + r3 grammar C-EX freeze, 01.2 IR/hash as amended by annex | parser block |
| 6. Exposure/registry | Slop ADR-04.6/04.1/04.7; DF exposure/human-gate/capability rules; MCP destructive opt-in | surfaces |
| 7. Verification/evidence | Slop ADR-03.0/03.1/03.2/03.6 + honesty rules; DF claim verifier + `slop-verify` reserved-kind rule (C6) | verify/claim code |
| 8. Presets/adapters/seams (slop-internal) | ADR-02.1/02.2 narrowed claim, 02.6, 02.7; contracts amendments A1–A14 freeze | SnippetVault/lift |
| 9. DF PRD/gates | DF-101..113 esp. seed PRD scope P0–P1 exact + STAGE | DF P1 |
| 10. Surfaces/eject | Slop ADR-04.2 GUI floor, 04.3 CLI, 04.5 MCP, 04.4 TUI-out-at-L2, 04.8 eject; DF-302 Dockflow contract | surface blocks |
| 11. DF execution | DF-201..209 esp. local-model hardware (s002 no-POST), cap numbers | DF P2 entry, not P0 |
| 12. Fleet/self-host/migration | DF-304/305/306/307 | DF P3/P4 |
| 13. Seams | DF-303 seam order/gates — last, only with slop rung known | seam code (not tomorrow) |
| 14. Scope-only deferrals (one tap) | Slop ADR-02.3/02.4/02.5, 03.3 Quint, 03.4 proof; DF P5 list; framework/harness/model later-not-dead restated | nothing; prevents scope creep |
| 15. Maturita | One arc, DarkFactory leads, Czech narration, authorship sentence, demo lock date | rehearsal scripting |

Rules: partial ratification = no scaffold for the unratified track;
amend inside a bundle re-opens only dependent bundles; every tap
recorded with date in the track index (supersession, not edit).

## 7. Kill risks (combined, ranked)

| # | Risk | Trigger / evidence | Kill / degrade action |
|---|---|---|---|
| K1 | False green via divergent substrate words (hash/scope/ledger) — #2718 pattern at design level | C1 fixture digests differ; scope label elided on any surface | Stop build, annex fix first; claim wording downgraded same commit |
| K2 | Calendar fiction: two build tracks + Dockflow + Patrik checkpoints in one day | §5 tap not taken; midpoint unbooked | One track parks; slop 2 builders = 2 days, 1 = pre-cut |
| K3 | State ownership fails live (PGlite multi-process, daemon race) | F9/F9a or DF daemon smoke divergence/loss | Architecture decision (Postgres server / single-process claim downgrade); abort rung if parity unprovable |
| K4 | Approval theatre: 80 ADRs tapped without reading, divergence P0-2 ratified unseen | Bundles approved with open P0 items | Bundle 2/3 require the contradiction table read; amend = stop |
| K5 | Preset-as-data / self-hosting overclaim | Demo wording beyond rung/phase; seam claimed before gate | Rung/phase sentence swap same commit; seam claims capped at slop rung |
| K6 | Local-only models + dead hardware (s002 no POST) blocks DF P2; silent API fallback temptation | Hardware check fails at P2 entry | Patrik explicit revisit or P2 scope cut; fallback = INV-F4 violation, never silent |
| K7 | Public repo secret leak (old transcript keys, real seed data) | Scan hit; non-synthetic seed | Push stops, rotate/expunge decision by Patrik; synthetic-only rule |
| K8 | MCP authority projection (destructive/write tools, unexposed-name leak via registry hash) | tools/list ⊋ exposed set; destructive without opt-in | MCP surface cut to read-only until fixed; claim downgraded |
| K9 | GUI acceptance: Patrik live view rejects polish (Dash Live pattern) | Midpoint F11 / Dockflow panel review | Scope cuts to GUI/teachability same hour; probes never close UI items |
| K10 | Ledger oversell: truncation/tamper claims beyond chain proof | Any doc claiming tamper-evidence without anchor | Wording kill; `--expect-head` anchor or claim removed |
| K11 | Maturita defendability: agent-built subsystems Patrik cannot explain; dates/subjects unverified | F11 explain-back fails; CERMAT still unread | Cut to teachability; recorded fallback from real run; re-rehearsal spring 2027 |
| K12 | Scope creep: factory eats framework / slop eats app / Dockflow panel fork | Work item outside boundary table §1 | Hard stop, P5/deferral bundle is the only door |

## 8. Impasse / taps needed from Patrik — SUPERSEDED list

**SUPERSEDED as a tap list (2026-12-28, r5 §3 fix 1): do not tap from here. The one canonical tap list is `slop-alignment-index.md` §2 (20 taps, build gate = tap 14).** Below is provenance only.

Original six, provenance only (all covered by canonical taps
1/6/5/4/15/19 respectively):

1. Build order tomorrow: annex+spikes then slop-first (recommended)
   vs DF-P0-first vs build-tomorrow hard-10 — and builder count.
2. DF scope model: ADR-01 five labels + subject union (recommended)
   vs contracts binary — P0-2, blocks DF scaffold.
3. Substrate annex C1–C8 as canonical, incl. ledger genesis/digest
   and envelope picks.
4. Naming/license/public checklist for both repos.
5. DF P0 storage mode + cap numbers + local-model hardware path
   (caps/hardware block P2, storage blocks P0).
6. Maturita arc + Czech narration + authorship sentence.

Nothing above is build authorization. Until bundles 0–4 land, both
tracks stay paper; that is the honest state, stated plainly.

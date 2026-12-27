# darkfactory-new contracts — exact schemas (pre-build, 2026-12-27)

Status: **contract only. Nothing built, nothing authorized.**
Substrate annex `substrate/1` applied on paper 2026-12-28
(`substrate-annex-substrate1-2026-12-28.md`, proposed, tap 5):
§0.3 hash/canonical, §5 `slop-verify` reserved + producer mapping,
§6 ledger genesis/digest/append law, §9 registry/envelope, §12
exit picks. Scope/subject/freshness model (binary here vs ADR-01
five labels) is **open, tap 6** — not decided by the annex pass.
Companion: `dfnew-prd.md` (scope/requirements; REQ/AC IDs cited
here). Sources: `darkfactory-factory-design-2026-12-27.md` §3–§7
(Postgres schema, events, state machines, registry),
`darkfactory-fix.md` §2 (claim/evidence model, tests 1–20),
`darkfactory-new-plan-2026-12-27.md` (phases, locked decisions),
`slop-contracts.md` (format/conventions only).
Scope = P0–P4 records. Anything outside a closed enum here is
refused, never approximated. Where sources left a choice open,
this file decides for v1 and marks it **[v1-decision]**; changing
it later = schema version bump (§0.4). `[v1-decision]` ≠ Patrik
ratification — open decisions are PRD §12.

Notation: TypeScript-flavoured schema text. `?` = optional field,
absent never `null` unless typed `| null`. Every object is
`additionalProperties: false`. Zod is the implementation source:
one registry → TS types + JSON Schema + DB checks (PRD §5.1);
this file is the normative shape that registry must generate.
Postgres mapping: factory design §3 tables; JSONB columns carry
exactly these shapes with a `schema_version int` sibling.

## 0. Conventions (normative for every schema)

### 0.1 Documents and versions

| Document | `schema` value | § |
|---|---|---|
| Claim category table | `df.categories/1` | 4 |
| Evidence record | `df.evidence/1` | 5.1 |
| Claim record | `df.claim/1` | 5.2 |
| Ledger event | `df.event/1` | 6 |
| PRD IR | `df.prd-ir/1` | 7 |
| Gate report (+ question) | `df.gate/1` | 7.4 |
| Plan / task | `df.plan/1` / `df.task/1` | 8 |
| Run (+ run event, checkpoint) | `df.run/1` | 8.3 |
| Receipt | `df.receipt/1` | 8.4 |
| Diff / fleet report | `df.diff/1` / `df.fleet/1` | 8.5 |
| Function registry entry | `df.function/1` | 9 |
| Call envelope (API/MCP/CLI) | `df.call/1` | 9.3 |
| Diagnostic | `df.diagnostic/1` | 12 |

- Every document is one JSON object with `schema` as above.
  Unknown `schema`, unknown field, unknown enum value = refusal
  (`DF-SCHEMA-001`). No silent ignoring, anywhere.
- Field order in files is irrelevant; canonical form (§0.3)
  sorts keys. Arrays whose order is semantic say so; all other
  arrays are sorted by their stated key before hashing, and a
  validator rejects unsorted input in canonical files but
  accepts and normalizes hand-authored input.
- No secret values in any document (INV-F11): secrets appear
  only as `SecretRef` (§1). No absolute host paths, usernames,
  or hostnames in hashed content; repo-relative `/`-normalized
  paths only. Timestamps appear only where a field is typed
  `Timestamp` (observed/issued/ledger time) and are excluded
  from compile/derive determinism (INV-F12) — IR and derived
  artifacts contain no timestamps.

### 0.2 Primitive formats

| Name | Format |
|---|---|
| `Uuid` | RFC 4122, lowercase, e.g. Postgres `gen_random_uuid()` |
| `Hash` | `^sha256:[0-9a-f]{64}$` |
| `GitSha` | `^[0-9a-f]{40}$` (full SHA; short SHAs refused in records) |
| `NodeId` | `^(GOAL\|ACT\|PERM\|REQ\|SCR\|CMP\|FN\|API\|DATA\|EVT\|FLOW\|PLG\|CFG\|INV\|NFR\|STAGE\|DEC\|RISK)-[A-Z0-9]+(-[A-Z0-9]+)*$`, immutable, never reused |
| `FnName` | `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$` e.g. `claim.issue` |
| `Capability` | `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$` e.g. `git.push`, `net.fetch` |
| `CategoryId` | `^[a-z][a-z0-9-]*$` e.g. `governed-e2e` |
| `Glob` | repo-relative POSIX glob, no `..`, no leading `/` |
| `Timestamp` | RFC 3339 UTC, millisecond precision, `Z` suffix |
| `DurationMs` / `DurationSec` | integer ≥ 0 |
| `SemVer` | `^\d+\.\d+\.\d+$` (no pre-release in v1) |
| `Span` | `{file, start:{line,col,offset}, end:{line,col,offset}}`, 1-based line/col, 0-based byte offset, `file` repo-relative |
| `RepoRef` | `{owner:string, repo:string}` — GitHub owner/name, exact case as read back |
| `SecretRef` | `{ref:string}` — opaque vault/env reference name; never a value |

IDs are stable across file moves. Renaming a node/function =
new ID + supersession record, never silent identity change
(INV-F9).

### 0.3 Canonical JSON + hashing **[substrate/1 C1, applied 2026-12-28]**

Canonical form is annex C1 (`substrate-annex-substrate1-2026-12-28.md`),
identical to slop r2 amendments §6.3. The pre-annex text here
(generic `*_hash` removal, span-only `semantic_hash`) was the pre-r2
slop rule and is **deleted**: same field names, different digests
was false harmony #1 (harmonization-r4 §0).

Canonical bytes: UTF-8, no insignificant whitespace, one trailing
`\n` in files (excluded from hash); object keys sorted by Unicode
code point (= UTF-8 byte order, not UTF-16 code-unit order); strings
with **no Unicode normalization** (NFC ≠ NFD), escaping only `"`,
`\`, C0 controls (`\b \f \n \r \t`, else `\u00xx` lowercase),
DEL/non-BMP literal; integers plain decimal, int64 never through JS
`number`; float64 = ECMAScript `Number::toString`, `-0` → `0`,
`1.0` → `1`, `NaN`/`Infinity` forbidden; duplicate keys and lone
surrogates refused (`DF-SCHEMA-001`); `decimal` = scaled string
canonicalized by schema layer before hashing; datetime RFC 3339 UTC
millisecond form; absent ≠ null except fields typed `| null`.
Set-like arrays sorted by stated key (validator rejects unsorted in
canonical files, normalizes hand-authored input); order-semantic
arrays (checkpoints, question options, run events) never sorted.
Span byte offsets are into the file as authored: CRLF vs LF =
different `artifact_hash`, same `semantic_hash`.

**Explicit preimage table; generic `*_hash` removal is banned**
(it strips nested provenance hashes). A hash field without a row
is a validation error.

| Hash | Preimage |
|---|---|
| PRD-IR `semantic_hash` | canonical doc minus `semantic_hash`, `artifact_hash`, every `span`/`origin` recursively |
| PRD-IR `artifact_hash` (renamed from `content_hash`, §7.1) | canonical doc minus the two hash fields, span kept |
| `content_hash` (claim/evidence/category/gate/plan/task/run/receipt/fleet/registry) | canonical doc minus `content_hash` only; nested digests kept |
| ledger `hash` | canonical event minus `hash`, `prev_hash` inside (§6) |
| `exposed_schema_hash` | canonical exposed-only projection per surface (§9.1) |
| `registry_hash` | = registry `content_hash` |
| `prd_semantic_hash` | copy of referenced PRD-IR `semantic_hash`, not recomputed from carrier |
| `source_digest`/`log_digest`/`artifact_digest`/`readback_digest`/`image_digest`/`model_digest`/`file_hashes.*` | digest of external bytes, recomputed from those bytes, never from the carrying document |

- Hash format `sha256:<64 hex>`; DB `bytea` = same 32 bytes.
  Hashes never trusted on read: recompute, mismatch =
  `DF-SCHEMA-002`, document rejected.
- Shared fixture corpus `substrate-canonical-fixture-corpus-2026-12-28.json`
  (28 cases, expected canonical bytes + digests) is run by both
  CIs when built; divergence = both red. Digests were computed by
  a labelled throwaway script, not a kernel.

### 0.4 Versioning rules

- `schema` value carries the major version (`df.claim/1`).
  Breaking change (removed/renamed field, narrowed enum, changed
  meaning) = new major; old documents remain readable forever
  (ledger replay must never break, INV-F6/F9).
- Additive optional field or new enum value = still breaking for
  strict readers (`additionalProperties:false`, closed enums),
  so it also bumps major **[v1-decision]** — no minor versions,
  no "tolerate unknown". Migration = explicit converter +
  supersession record, never in-place rewrite of issued records.
- Category table, registry and gate definitions are versioned
  data (`version:int`, monotonic); every claim/gate report/call
  records the version it was judged under. Weakening a category
  row or exposure is a governed change (PRD REQ-P0-02).
- Schema-hash handshake (annex C3): daemon and clients exchange
  `registry_hash` (= registry `content_hash`, §9.1) on connect;
  mismatch = refusal naming both hashes (`DF-SURFACE-004`, PRD
  REQ-P0-14). Clients cache tool lists against per-surface
  `exposed_schema_hash` (§9.1), never the full-registry hash
  (which would leak unexposed function names).

### 0.5 Cross-reference rule

JSON Schema cannot express reference integrity; §13 lists the
checks a validator runs after schema validation. A document
passing schema but failing §13 is invalid, with the §12 code
named there.

## 1. Shared types

```text
Actor = {
  id: Uuid,
  kind: "human" | "agent" | "app" | "system",
  display_name: string,
  external_ref?: string        // e.g. GitHub login; unique per kind
}

Identity = {                   // bound to every event/evidence (INV-F4)
  actor_id: Uuid,
  app_id?: string,             // GitHub App id when app-issued
  auth: "github-app" | "github-user" | "local" | "system",
  permissions: string[],       // sorted, exact as granted; [] = none
  degraded: boolean,           // true => scope degraded or failure (REQ-P0-08)
  degraded_reason?: string     // required iff degraded=true
}

CapabilityGrant = {
  actor_id: Uuid,
  capability: Capability,
  scope: Json,                 // capability-specific, schema per capability
  granted_by: Uuid,            // actor id; self-grant refused (DF-CAP-002)
  granted_at: Timestamp,
  revoked_at?: Timestamp
}

Subject = {                    // what a claim/evidence is about
  repo: RepoRef,
  head_sha: GitSha,
  tree_sha: GitSha,
  artifact_digests: Hash[]     // sorted; may be [] only for packaging-only
}                              //   internal categories [v1-decision]

Budget = {                     // caps; numbers are PRD §12.2, fields fixed here
  wall_clock_sec: DurationSec, // mandatory, >0 (PRD REQ-P2-04)
  max_tokens?: int,            // >0 when present
  max_retries: int,            // >=0; retry = new run
  max_cost_cents?: int         // local-only: normally absent; present
}                              //   only if Patrik reopens spend (NG-2/3)

Verification = {
  invariants: string[],        // INV-F* or PRD INV node ids, sorted
  commands: string[],          // exact argv joined; run in sandbox
  evidence_kinds: EvidenceKind[]  // kinds that must be produced, sorted
}
```

## 2. Evidence kinds and scopes (closed vocabularies)

```text
EvidenceKind =
  "local-suite"          // mock/local tests; packaging-only/internal ONLY
| "actions-run"          // GitHub Actions run, identity-bound
| "consumer-readback"    // candidate installed in consumer, receipt read back
| "human-review"         // independent human review/gate actor
| "browser-session"      // deployed, browser-authenticated session
| "registry-install"     // installed from public registry, verified
| "invariant-run"        // invariant harness result
| "sbom"                 // SBOM + license/advisory scan
| "slop-verify"          // RESERVED (annex C6): enum only, satisfies
                         //   NO category until seam-1 governed change
| "ledger-replay"        // replay verification result
| "fleet-reconcile"      // fleet report (§8.5) as evidence

Scope = "packaging-only" | "live"
```

`slop-verify` is reserved-until-seam-1 (annex C6): recordable in
the enum, acceptable to **no** category row, verifier rejects it
for every category (`DF-CLAIM-002`) until a governed category-table
change adds it to named rows with negative tests. It is never
sufficient alone for any live label. The name
`verification-report` (DF-303 draft) is deleted; one name only.

Scope model open (tap 6): `Scope` below is the contracts binary
model; DF ADR-01 defines five labels + structured scope + subject
union + `kernel` 7d. Annex C6 recommends ADR-01 wins. Until Patrik
taps, this file's binary model is **not** silently canonical and
seam-1 evidence cannot issue (subject union required, §5.1).

`local-suite` satisfying a `live` category is unrepresentable:
the category table (§4) is validated so no `live` row lists
`local-suite` in `required_kinds`, and the verifier re-checks
at issue time (INV-F2, defence in depth).

## 3. (reserved)

Gate IDs `G0`–`G7` are defined in §7.4; `G4`–`G7` shapes are
reserved, implementing them is not P1 scope (PRD REQ-P1-12).

## 4. Claim category table — `df.categories/1`

Versioned data, reviewed; the table is code-reviewed config,
not user input. Adding a category or weakening a row requires
a governed change record carrying its own claim (REQ-P0-02).

```text
CategoryTable = {
  schema: "df.categories/1",
  version: int,                       // monotonic, starts 1
  supersedes_version?: int,
  governed_change_ref?: string,       // required when version > 1
  categories: Category[],             // sorted by id, unique
  content_hash: Hash
}

Category = {
  id: CategoryId,
  scope: Scope,
  required_kinds: EvidenceKind[],     // ALL must be present, sorted
  any_of_kinds?: EvidenceKind[][],    // each inner list: >=1 present [v1-decision]
  min_independent: int,               // evidence refs with issuer != claim
                                      //   issuer; >=1 iff scope="live" (INV-F5)
  allowed_events: string[],           // e.g. ["push:main","release"];
                                      //   "pull_request" only if scope=
                                      //   "packaging-only" [v1-decision]
  freshness_sec: DurationSec,         // evidence observed_at within window
  requires_readback: boolean,         // artifact_digest == readback_digest
  requires_sbom_clean: boolean        // packaging gate (REQ-P0-07)
}
```

Table v1 **[pending Patrik, PRD §12.1]** — builder default:

| id | scope | required_kinds | min_indep | readback | sbom | freshness |
|---|---|---|---|---|---|---|
| `packaging` | packaging-only | `actions-run`, `sbom` (+ any_of `registry-install`/`consumer-readback`) | 0 | true | true | 7d **[v1-decision]** |
| `fleet` | live | `consumer-readback`, `fleet-reconcile` | 1 | true | false | 7d |
| `governed-e2e` | live | `actions-run`, `human-review` | 1 | true | false | 7d |
| `web-ux` | live | `browser-session` (+ any_of `registry-install`/`consumer-readback`) | 1 | true | false | 7d |
| `kernel-internal` | packaging-only | `local-suite`, `invariant-run`, `ledger-replay` | 0 | false | false | 30d |

`kernel-internal` exists so P0's own gate claim is honest about
being local evidence **[v1-decision]**; it can never render as
live. Freshness numbers are defaults Patrik may override before
P0 build (PRD §12.7); changing them after claims exist = new
table version, old claims judged under their recorded version.


## 5. Evidence and claims

### 5.1 Evidence record — `df.evidence/1`

Immutable once recorded; correction = new record superseding
the old (INV-F9). Prose fields (`note`) are display only and
never parsed for state (INV-F1).

```text
Evidence = {
  schema: "df.evidence/1",
  id: Uuid,
  kind: EvidenceKind,
  subject: Subject,
  identity: Identity,               // actual issuer identity, no fallback
  issuer_id: Uuid,                  // actor; == identity.actor_id
  verdict: "pass" | "fail",         // skipped/cancelled/neutral are NOT
                                    //   verdicts: they record no evidence
                                    //   or verdict=fail (neg. test 6)
  observed_at: Timestamp,
  log_digest: Hash,                 // digest of raw log/output bundle
  artifact_digest?: Hash,
  readback_digest?: Hash,           // REQUIRED iff kind="consumer-readback"
                                    //   or "registry-install" (DB CHECK too)
  run_ref?: {                       // present for actions-run / run-produced
    run_id: string,                 //   GitHub run id or factory run Uuid
    workflow_path?: string,         //   repo-relative; name alone never binds
    event: string,                  //   e.g. "push", "pull_request", "release"
    ref: string,                    //   full ref, e.g. "refs/heads/main"
    attempt: int,                   //   final attempt only counts (neg. 8)
    conclusion: "success" | "failure" | "cancelled" | "skipped" | "neutral"
  },
  gaps: string[],                   // sorted; e.g. unresolved licenses.
                                    //   Non-empty gaps block categories
                                    //   with requires_sbom_clean (neg. 9)
  producer?: ProducerBlock,         // REQUIRED iff kind="slop-verify"
  artifact_subject?: {              // seam-1 subject (annex C6); usable
    name: string, digest: Hash },   //   only once subject union tapped
  supersedes?: Uuid,                // evidence id
  note?: string,                    // display only; producer facts never
                                    //   live in note
  content_hash: Hash
}

ProducerBlock = {                   // slop verify mapping, annex C6
  rung: string,                     // declared slop rung, e.g. "L2"
  surfaces: string[],               // sorted, surfaces actually run
  oracle: string, seed: string,
  executed: { [class_id: string]: int },  // per class; 0 = gap
  input_hashes: { l1: Hash, preset_pins: Hash[], schema: Hash },
  pins: { [name: string]: string },
  sealed_fixtures: string[],        // fixture ids sealed, sorted;
                                    //   [] stated, never omitted
  sealing: string                   // e.g. "timing-sealed, same-model"
}
```

Conditional rules (validator, §13): `kind="consumer-readback"`
⇒ `readback_digest` present; `kind="actions-run"` ⇒ `run_ref`
with `workflow_path` present; `verdict="pass"` ⇒
`run_ref.conclusion` absent or `"success"`;
`identity.degraded=true` ⇒ `degraded_reason` present and the
record can support only degraded-scope claims (§5.2).

`slop-verify` mapping (annex C6, seam-1 shape frozen on paper;
issuable only after seam-1 category change + subject-union tap):
`log_digest` = slop verify evidence hash; `gaps[]` = every
`unverified`/`refused` line + every trap class with 0 executed
(0 executed = gap, never absent); `verdict="pass"` only if
fail/diverge = 0 and no required class unverified; subject =
`artifact_subject {name, digest: artifact_hash}` plus repo
`Subject` when the app lives in a repo; any `producer.input_hashes`
change stales the evidence immediately (verifier checks input-hash
staleness **and** time-window freshness); author-run verify is not
independent evidence for live labels (`producer.sealing` states
the sealing actually achieved). Until seam 1, verifier rejects
`slop-verify` for every category (§2).

### 5.2 Claim record — `df.claim/1`

```text
Claim = {
  schema: "df.claim/1",
  id: Uuid,
  category: CategoryId,             // must exist in table version below
  category_table_version: int,
  scope: Scope,                     // == category.scope at issue; never
                                    //   upgrades in place (INV-F3/F9)
  subject: Subject,
  evidence_ids: Uuid[],             // >=1, sorted; all verdict=pass
  gaps: string[],                   // union of evidence gaps, sorted;
                                    //   rendered beside claim everywhere
  issuer_id: Uuid,
  identity: Identity,
  status: "issued" | "superseded" | "revoked",
  supersedes?: Uuid,                // claim id; old record preserved
  issued_at: Timestamp,
  content_hash: Hash
}
```

Verifier (`claim.verify`, pure function of claim + evidence +
table version) rejects with §12 codes when: category unknown;
evidence empty; any required kind missing; `local-suite` offered
for live scope; subject SHA/tree mismatch on any evidence;
`artifact_digest != readback_digest` or readback missing where
required; identity/permissions ≠ declared authority or degraded
identity claiming non-degraded scope; conclusion ≠ success;
event/ref not in `allowed_events`; evidence older than
`freshness_sec`, `slop-verify` input-hash stale, or
non-final attempt; `slop-verify` offered before seam 1; independent-issuer count
< `min_independent`; SBOM gaps present under
`requires_sbom_clean`. Passing verification is necessary for
`claim.issue`; `claim.verify` on an issued claim re-derives the
same verdict from records alone (no trust in stored status).

Projection rule (INV-F3): every surface renders
`{category, scope, subject.head_sha, gaps, evidence_ids}` from
this record, generated; hand-written status text naming a
category is a drift-test failure (PRD REQ-P0-06).

## 6. Ledger event — `df.event/1`

Append-only, hash-chained, single-writer daemon (INV-F6,
REQ-P0-09/10/14; annex C5/C8). Postgres `events` table (factory
design §3); `seq` is DB identity, part of the hashed payload once
assigned **[v1-decision: writer assigns seq, then hashes, then
inserts in one transaction]**.

Genesis/digest/append law (annex C5, applied): `seq` starts **1**,
gapless; genesis `prev_hash` = `"sha256:" + 64 zeros`, **never
null**; `hash = sha256(canonical(event minus hash))` with
`prev_hash` inside the preimage (concatenation form deleted;
fields renamed `prev_digest`/`digest` → `prev_hash`/`hash` to
match slop). Committed actions and domain state transitions
append; queries never; failures append only where the failure is
itself domain state (`gate.failed`, `run.escape_blocked`,
`claim.rejected`). `function.called` appends **only** for actions
with no domain event kind — never every call, never double-append
beside a domain event. Idempotency scope `(system, function, key)`,
key `^[A-Za-z0-9_-]{1,128}$`, conflict exit 1 (§12); replay
re-checks exposure/capability, never re-executes. Truncation:
chain proves modification/reorder, not tail deletion; head anchor
(status/envelope + `df ledger.replay --expect-head <seq>:<hash>`)
required before any tamper-evidence claim. Payloads may contain
evidence/claim data in plaintext (ledger = store sensitivity);
secrets refs only, by typing.

```text
LedgerEvent = {
  schema: "df.event/1",
  seq: int,                         // >=1, gapless in a valid chain
  kind: EventKind,                  // closed, below
  actor_id: Uuid,
  identity: Identity,
  entity: string,                   // e.g. "claim", "task", "run", "prd"
  entity_id: Uuid,
  payload: Json,                    // shape per kind, schema_version sibling
  payload_schema_version: int,
  prev_hash: Hash,                  // genesis: sha256: + 64 zeros, never null
  hash: Hash,                       // sha256(canonical(event minus hash))
  created_at: Timestamp
}

EventKind =
  "prd.compiled" | "prd.approved" | "prd.superseded"
| "gate.passed" | "gate.failed" | "gate.blocked"
| "question.asked" | "question.answered" | "question.deferred"
| "plan.proposed" | "plan.approved" | "plan.superseded"
| "task.queued" | "task.ready" | "task.blocked" | "task.done" | "task.failed"
| "run.started" | "run.checkpoint" | "run.succeeded" | "run.failed"
| "run.cancelled" | "run.timed_out" | "run.cap_hit" | "run.escape_blocked"
| "evidence.recorded"
| "claim.issued" | "claim.superseded" | "claim.revoked" | "claim.rejected"
| "receipt.verified" | "receipt.conflict"
| "diff.opened" | "diff.repaired" | "diff.accepted"
| "fleet.checked" | "fleet.converged" | "fleet.conflict"
| "capability.granted" | "capability.revoked"
| "identity.degraded"
| "function.called"                 // actions with NO domain kind only (C5)
```

Replay: fold events in `seq` order through the state machines
(§10); unknown `kind`, gap in `seq`, or hash mismatch =
replay error naming `seq` (`DF-LEDGER-001/002`, exit 5), never
skipped. Live mutation path hitting chain corruption =
`DF-LEDGER-004`, exit 3 (annex C4). PRD-IR version transition in
replay without migration loss report refuses (annex C5, slop
`SLOP-STORE-006` adopted).
Replay output includes a state hash; equality with live state
hash is AC-P0-2. Payloads are versioned per kind; a payload
shape change bumps `payload_schema_version` and replay handles
every historical version forever.

## 7. PRD IR — `df.prd-ir/1`

### 7.1 Document

```text
PrdIr = {
  schema: "df.prd-ir/1",
  project: { slug: string, repo: RepoRef, default_branch: string },
  version: int,                     // per project, monotonic
  status: "draft" | "approved" | "superseded",
  source_digest: Hash,              // canonical bytes of source markdown set
  nodes: PrdNode[],                 // sorted by id, unique
  edges: PrdEdge[],                 // sorted by (from,to,rel)
  supersedes_version?: int,
  semantic_hash: Hash,              // §0.3, span/origin excluded
  artifact_hash: Hash               // §0.3, span kept (was content_hash)
}
```

Compile is pure/deterministic (INV-F12): no timestamps, host
data, or map-iteration order in IR. Same source → byte-identical
canonical IR.

### 7.2 Node and edge

```text
NodeKind = "GOAL"|"ACT"|"PERM"|"REQ"|"SCR"|"CMP"|"FN"|"API"|"DATA"
         | "EVT"|"FLOW"|"PLG"|"CFG"|"INV"|"NFR"|"STAGE"|"DEC"|"RISK"

PrdNode = {
  id: NodeId,                       // prefix == kind; immutable, never reused
  kind: NodeKind,
  status: "draft" | "approved" | "implemented" | "verified" | "dropped",
  title: string,                    // one testable claim for REQ nodes
  body: Json,                       // kind-specific typed block; schema per
                                    //   kind in registry, versioned with IR
  owner?: string,
  span?: Span,                      // source location; excluded from
                                    //   semantic_hash, kept in artifact_hash
  supersedes?: NodeId,              // dropped/changed node successor
  drop_reason?: string              // required iff status="dropped"
}

PrdEdge = {
  from: NodeId,
  to: NodeId,
  rel: "traces" | "acceptance" | "depends" | "exposes"
     | "constrains" | "supersedes"
}
```

Node status transitions are evidence-gated (§10): `implemented`
requires a succeeded run touching the node's tasks' `allow_write`;
`verified` requires an issued claim. Status in IR is a
projection of ledger state, never hand-set (INV-F1).

### 7.3 Derived artifacts (shapes, P1)

Skeleton files, definition-site contracts and the task plan
(§8) are derived deterministically from IR; each generated file
carries a header `{generator, prd_version, semantic_hash}` and
its content hash is recorded, so human edit = hash mismatch =
three-way conflict (INV-F10, `DF-DERIVE-002`).

### 7.4 Gate report + question — `df.gate/1`

```text
GateId = "G0" | "G1" | "G2" | "G3" | "G4" | "G5" | "G6" | "G7"
  // G0 well-formedness, G1 traceability, G2 ambiguity,
  // G3 contract completeness; G4-G7 reserved (REQ-P1-12)

GateReport = {
  schema: "df.gate/1",
  id: Uuid,
  prd_version: int,
  prd_semantic_hash: Hash,
  gate: GateId,
  verdict: "pass" | "fail" | "blocked",
  findings: Finding[],              // sorted by (node_id, code)
  question_ids: Uuid[],             // questions raised by this run
  actor_id: Uuid,
  created_at: Timestamp,
  content_hash: Hash
}

Finding = {
  node_id?: NodeId,                 // absent = document-level finding
  severity: "error" | "warning",    // warning never substitutes for refusal
  code: string,                     // DF-GATE-* (§12)
  message: string,                  // names node/construct, no bare "invalid"
  span?: Span
}

Question = {
  id: Uuid,
  prd_version: int,
  node_id?: NodeId,
  kind: "choice" | "score" | "noul",
  prompt: string,
  options?: string[],               // required iff kind="choice", >=2;
                                    //   order is semantic (tap order)
  recommendation: string,
  consequence: string,
  status: "open" | "answered" | "deferred",
  answer?: Json,                    // choice: option string; score: int;
                                    //   noul: boolean [v1-decision]
  answered_by?: Uuid,
  answered_at?: Timestamp,
  revisit_trigger?: string          // required iff status="deferred"
}
```

Gate verdict ≠ approval: `prd.approve` / `plan.approve` are
separate human-gated functions (§9) emitting their own events.


## 8. Plan, task, run, receipt, diff, fleet

### 8.1 Plan — `df.plan/1`

```text
Plan = {
  schema: "df.plan/1",
  id: Uuid,
  prd_version: int,
  prd_semantic_hash: Hash,
  version: int,                     // per PRD version, monotonic
  status: "proposed" | "approved" | "superseded",
  task_ids: Uuid[],                 // sorted; DAG via task.depends_on
  approved_by?: Uuid,               // human actor; required iff approved
  approved_at?: Timestamp,
  content_hash: Hash
}
```

### 8.2 Task — `df.task/1`

```text
Task = {
  schema: "df.task/1",
  id: Uuid,
  plan_id: Uuid,
  node_id: NodeId,                  // every task traces to a PRD node
  title: string,
  allow_write: Glob[],              // non-empty, sorted; sandbox-enforced
  depends_on: Uuid[],               // task ids, sorted; acyclic (G1/§13)
  verification: Verification,
  budget: Budget,
  capabilities: Capability[],        // granted to the run, sorted;
                                    //   default [] = no net, no push
  priority: int,                    // default 0; order semantic within ready
  status: "queued" | "ready" | "running" | "blocked"
        | "done" | "failed" | "dropped",
  drop_reason?: string,             // required iff dropped
  content_hash: Hash
}
```

`done` is terminal and evidence-gated: verification evidence
recorded + claim or invariant result per `verification`
(§10). Reopen = new task superseding, never status flip back.

### 8.3 Run — `df.run/1`

```text
Run = {
  schema: "df.run/1",
  id: Uuid,
  task_id: Uuid,
  actor_id: Uuid,                   // executor agent identity
  identity: Identity,
  sandbox: {
    runtime: "docker" | "podman",   // default per PRD §12.7
    image_digest: Hash,             // pinned image, never floating tag
    worktree: string,               // repo-relative id, not host path
    network: "none" | "allowlist",  // allowlist entries = capabilities
    allow_write: Glob[]             // copy of task's; enforced (INV-F7)
  },
  model: {                          // local-only (NG-2)
    backend: "ollama" | "llama.cpp" | "vllm" | "none",
    model_id: string,               // exact local model identifier
    model_digest?: Hash
  },
  base_sha: GitSha,
  head_sha?: GitSha,                // present once commits exist
  status: "queued" | "running" | "succeeded" | "failed"
        | "cancelled" | "timed_out",
  exit_code?: int,                  // recorded always on finish
  changed_files: string[],          // sorted, repo-relative, observed
  budget: Budget,                   // snapshot enforced for this run
  usage: { wall_clock_sec: DurationSec, tokens?: int, retries: int },
  checkpoints: Checkpoint[],        // order semantic (append order)
  log_digest?: Hash,
  failure?: { code: string, message: string },  // DF-RUN-* (§12)
  started_at?: Timestamp,
  finished_at?: Timestamp,
  content_hash: Hash
}

Checkpoint = {
  seq: int,                         // per run, gapless from 1
  head_sha: GitSha,
  note?: string,                    // display only
  created_at: Timestamp
}

RunEvent = {                        // run-scoped stream; ledger keeps
  run_id: Uuid,                     //   only state transitions (§6)
  seq: int,
  kind: string,                     // closed per-run vocabulary in registry
  payload: Json,
  created_at: Timestamp
}
```

Run rules: exit-0 + empty `changed_files` ⇒ `failed`
(`DF-RUN-003`); changed file outside `allow_write` ⇒ `failed`
+ `run.escape_blocked` ledger event; budget exceeded ⇒ hard
stop, `timed_out` or `failed` with `run.cap_hit` event; model
prose never sets status (INV-F1). Draft PR creation is a
GitHub-adapter action recorded as evidence, not a run status.

### 8.4 Receipt — `df.receipt/1`

```text
Receipt = {
  schema: "df.receipt/1",
  id: Uuid,
  project_slug: string,
  kind: string,                     // e.g. "fleet-install"
  owner: string,                    // must match readback owner
  source_branch: string,            // must match readback branch
  tag: string,
  sha: GitSha,
  digest: Hash,
  file_hashes: { [path: string]: Hash },  // repo-relative paths
  verified_at: Timestamp,
  content_hash: Hash
}
```

Ownership/branch/digest mismatch on readback = conflict,
fail-closed per repo (`DF-RECEIPT-001`, `receipt.conflict`
event); never force-retired (PRD REQ-P3-04).

### 8.5 Diff + fleet report — `df.diff/1`, `df.fleet/1`

```text
Diff = {
  schema: "df.diff/1",
  id: Uuid,
  project_slug: string,
  prd_version: int,
  kind: "missing" | "drift" | "extra" | "stale" | "unverifiable",
  node_id?: NodeId,
  path?: string,                    // repo-relative
  detail: Json,
  status: "open" | "accepted" | "repaired" | "ignored",
  opened_at: Timestamp,
  resolved_at?: Timestamp,
  age_sec: DurationSec              // derived at read; escalation input
}

FleetRepo = {
  repo: RepoRef,
  eligibility: "eligible" | "ineligible-empty" | "ineligible-archived"
             | "conflict" | "pending-current" | "converged",
  reason: string,                   // always present, human-readable
  receipt_id?: Uuid,
  pending_since?: Timestamp,        // pending-current aging (REQ-P3-04)
  last_checked_at: Timestamp
}

FleetReport = {
  schema: "df.fleet/1",
  id: Uuid,
  release_tag: string,
  repos: FleetRepo[],               // sorted by owner/repo
  counts: { [eligibility: string]: int },  // exact, sums to total
  converged: int,
  total: int,                       // rendered "converged: n/N" verbatim
  mutations_outside_lanes: int,     // must be 0; >0 = defect, report fails
  created_at: Timestamp,
  content_hash: Hash
}
```

Partial convergence is the report, never a boolean (INV-F8):
no `success` field exists on `FleetReport` **[v1-decision]**;
consumers render `converged/total` + counts.

## 9. Function registry + API/MCP/CLI parity

### 9.1 Registry entry — `df.function/1`

One registry is the single source for every surface (REQ-P0-12).
Hand-written per-surface tools/handlers are drift and refused
by the parity test.

```text
FunctionDef = {
  schema: "df.function/1",
  name: FnName,
  kind: "query" | "action" | "pure",
  description: string,
  input_schema: Json,               // JSON Schema generated from Zod
  output_schema: Json,
  capabilities_required: Capability[],  // sorted; checked every call
  exposure: {                       // declared per function; default-deny
    cli: boolean, api: boolean, mcp: boolean,
    tui: boolean, panel: boolean, webhook: boolean
  },
  human_gate: boolean,              // true => human actor required;
                                    //   agent call refused DF-CAP-003
  destructive: boolean,             // annex C3 core marker
  mcp_write_opt_in?: boolean,       // REQUIRED true for action exposed
                                    //   on mcp; exposure alone never
                                    //   projects a write to MCP (C3)
  ledger_event?: EventKind,         // emitted on success; actions only;
                                    //   absent => function.called (C5)
  since_phase: "P0" | "P1" | "P2" | "P3" | "P4"
}

Registry = {
  functions: FunctionDef[],         // sorted by name, unique
  version: int,
  content_hash: Hash                // = registry_hash in handshake §0.4
}
```

Exposure rule: a write/action function with any surface `true`
must declare capabilities; `human_gate=true` functions
(`prd.approve`, `plan.approve`, `claim.issue` for live scope
**[v1-decision]**, `capability.grant`) refuse non-human actors
on every surface identically. Dashboard expose-all (D4) never
sets factory exposure (NG-6).

Annex C3 rules (applied): **dead-exposure is a load error** —
exposing a surface with no adapter at the current phase refuses
at registry load (e.g. `tui:true` in P0), checked against a
phase-surface availability table, never a dead boolean knob.
MCP write projection requires `mcp_write_opt_in=true` per
function on top of `exposure.mcp`. `exposed_schema_hash` is
computed per surface over the exposed-only projection
`{schema:"df.exposed-schema/1", surface, functions:[{name, kind,
input_schema, output_schema, human_gate, destructive,
capabilities_required}]}` sorted by name; MCP clients cache
tool lists against it. Full-registry `content_hash` is the
handshake hash (§0.4) and is never sent as a tool-list cache key.

### 9.2 Function catalogue (v1; phase = earliest availability)

| Function | Kind | Phase | Human gate | Ledger event |
|---|---|---|---|---|
| `claim.issue` | action | P0 | live scope only | `claim.issued` |
| `claim.verify` | pure | P0 | no | — |
| `claim.get` / `claim.list` | query | P0 | no | — |
| `evidence.record` | action | P0 | no | `evidence.recorded` |
| `evidence.get` / `evidence.list` | query | P0 | no | — |
| `ledger.replay` | query | P0 | no | — |
| `ledger.tail` | query | P0 | no | — |
| `capability.grant` / `capability.revoke` | action | P0 | yes | `capability.granted/revoked` |
| `categories.get` | query | P0 | no | — |
| `prd.compile` | pure→action* | P1 | no | `prd.compiled` |
| `prd.approve` | action | P1 | yes | `prd.approved` |
| `gate.run` | action | P1 | no | `gate.passed/failed/blocked` |
| `question.list` / `question.answer` | query/action | P1 | answer: yes | `question.answered/deferred` |
| `plan.propose` / `plan.approve` | action | P1 | approve: yes | `plan.proposed/approved` |
| `task.list` / `task.get` | query | P1 | no | — |
| `reconcile.run` | action (read-only) | P1 | no | `diff.opened` |
| `diff.list` | query | P1 | no | — |
| `run.start` / `run.cancel` / `run.get` | action/action/query | P2 | no | `run.started/cancelled` |
| `receipt.verify` | action | P2 | no | `receipt.verified/conflict` |
| `fleet.check` | action | P3 | no | `fleet.checked/converged/conflict` |
| `fleet.report` | query | P3 | no | — |

\* `prd.compile` computation is pure; persisting IR is the
ledgered action. There is deliberately **no** `pr.merge`,
`release.publish`, or `spend.*` function (NG-3).

### 9.3 Call envelope + surface projections — `df.call/1`

```text
CallRequest = {
  schema: "df.call/1",
  function: FnName,
  input: Json,                      // validated vs input_schema
  actor_id: Uuid,
  identity: Identity,
  idempotency_key?: string          // required for actions [v1-decision];
}                                   //   replay of same key = same result,
                                    //   no second ledger event
CallResult = Success | TypedFailure | DiagnosticFailure
             // annex C4 three-case envelope, additionalProperties:false
Success           = { ok: true,  value: Json, meta: Meta }
TypedFailure      = { ok: false, error: { name: string, fields: Json },
                      meta: Meta }   // domain refusal as value, exit 1
DiagnosticFailure = { ok: false, diagnostics: Diagnostic[], meta: Meta }
Meta = { trace_id: string,
         ledger_event: { seq: int, hash: Hash } | null,
         registry_hash: Hash, exposed_schema_hash: Hash,
         idempotent_replay?: true, warnings?: Diagnostic[] }
```

Typed failures are anticipated domain outcomes, exit 1, identical
on every surface: claim verification failure
(`ClaimVerificationFailed{category, codes[]}`), gate fail/blocked
when forced (`GateNotPassed{gate, verdict, finding_codes[]}`),
fleet partial (`FleetPartial{converged, total}`), capability/human-gate
domain refusal where §12 assigns exit 1. A function whose declared
output **is** a report (e.g. `gate.run`, `claim.verify`,
`fleet.report`) returns that report as `Success.value`; CLI exit
is 1 when the report verdict is fail/blocked/partial, 0 otherwise
— envelope case and exit are both stated here, never inferred.
Diagnostics (validation, invariant, transport, internal) are
never typed failures and vice versa. Warnings ride in
`meta.warnings` on success only; failure diagnostics are all
`severity:"error"`. `meta.ledger_event` is `null` for queries,
pure functions, typed failures, and replays carry the original
`{seq,hash}` + `idempotent_replay:true`.

- **HTTP API:** `POST /v1/functions/:name` with `CallRequest`
  body → `CallResult`; `GET /v1/projections/:name` for read
  projections (claims, fleet, ledger timeline) generated from
  records, scope included verbatim. No other write routes.
- **MCP:** one tool per registry function with `exposure.mcp`,
  tool name = function name, input schema = `input_schema`
  verbatim, result = `CallResult` JSON. Generated, never
  hand-written. Write tools appear only with `mcp_write_opt_in`
  (§9.1); `tools/list` ≡ mcp-exposed set, cached against
  `exposed_schema_hash`.
- **CLI:** `df <function> [--json] [flags…]`; flags generated
  from `input_schema`; `--json` prints exactly one `CallResult`
  object on stdout; human mode renders the same value with
  scope/gaps always shown for claims/fleet. Exit codes §12.
- **TUI/panel/webhooks/workers (P3):** same `CallRequest`
  through the daemon; webhooks are outbound notifications of
  ledger events, never inbound write authority **[v1-decision]**.
- **Parity invariant:** same function + input + actor ⇒ same
  guard outcome, same envelope case, same error code, same
  ledger event shape on every exposed surface; tested by parity
  trace (AC-P0-4/P3-3).
  A surface that cannot express a function sets its exposure
  `false` in the registry — declared, never silent omission.


## 10. State machines (normative transitions)

Any transition not listed = `DF-STATE-001`, rejected; ledgered
only where the failure is domain state (annex C5, e.g.
`gate.failed`, `claim.rejected`), never as a generic failed
`function.called`. Transitions are
performed only by registry functions; direct DB writes by
surfaces do not exist (REQ-P0-14).

```text
PRD:    draft -> approved -> superseded
        (new version supersedes; nodes tombstoned, IDs never reused)
Node:   draft -> approved -> implemented -> verified
        any -> dropped (drop_reason required)
        implemented: evidence = succeeded run touching allow_write
        verified:    evidence = issued claim covering the node
Task:   queued -> ready (all depends_on done) -> running
        running -> done (verification evidence recorded)
                |  failed (retry = new run, budget-capped)
                |  blocked (open question / failed gate)
        blocked -> ready | dropped (reason required)
        done: terminal; reopen = new task
Run:    queued -> running -> succeeded | failed | cancelled | timed_out
        (exit_code recorded; exit-0-empty-diff = failed)
Claim:  issued -> superseded | revoked
        (scope never upgrades in place; upgrade = new claim)
Gate:   per run: pass | fail | blocked (immutable report;
        re-run = new report; approval is a separate human event)
Fleet:  eligible -> pending-current -> converged | conflict
        any -> ineligible-empty | ineligible-archived (reason required)
        conflict -> eligible only via receipt re-issue or
                    human-approved retirement (REQ-P3-04)
Question: open -> answered | deferred (revisit_trigger required)
Plan:   proposed -> approved -> superseded
```

## 11. Invariants INV-F1…F12 (enforcement + counter fixture)

Fixture names normative; repo must contain them under
`fixtures/` when built. Negative/positive numbers = fix.md §3.

| ID | Enforced at | Counter fixture |
|---|---|---|
| F1 status only from evidence | state machines §10 evidence gates; prose fields display-only | task `done` via prose note, no evidence → `DF-STATE-002` |
| F2 mock ≠ live | category table validation + verifier (§2/§4/§5.2) | neg. 1: `local-suite` for `fleet` → `DF-CLAIM-002` |
| F3 scope never elided | generated projections; drift test CI | neg. 7: packaging-only rendered live → drift test fails build |
| F4 identity binding | `Identity` required; no fallback code path | neg. 5 / pos. 18: fallback actor → degraded scope or `DF-IDENT-001` |
| F5 independent issuer | verifier `min_independent` | self-approved live claim → `DF-CLAIM-007` |
| F6 ledger replay | hash chain §6; replay verifier | planted chain break / unknown kind → `DF-LEDGER-001/002` at seq |
| F7 allow_write sandbox | container mount/policy; changed-files check | write outside glob → run failed + `run.escape_blocked` |
| F8 per-unit fail-closed, `n/N` | fleet report §8.5 (no success field) | neg. 10/11: empty repo crashes batch / partial = success → fixture fails |
| F9 IDs immutable, supersede | registry/DB uniqueness; supersession records | reused NodeId / in-place scope upgrade → `DF-STATE-003` |
| F10 generated = regenerable | header + recorded content hash §7.3 | hand-edited generated file → `DF-DERIVE-002` conflict |
| F11 secrets are refs | `SecretRef` type; CI secret scan | literal secret in record → `DF-SCHEMA-003` / scan failure |
| F12 deterministic compile/derive | pure compiler; canonical JSON §0.3 | compile twice, diff bytes → must be identical; host/clock leak fails |

## 12. Error codes + diagnostics — `df.diagnostic/1`

Toolchain refusals/failures are coded, stable forever (a code's
meaning never changes; new failures get new codes). Domain
outcomes (gate fail, fleet conflict, claim gaps) are data in
reports, not diagnostics, unless a caller tries to force them.

```text
Diagnostic = {
  schema: "df.diagnostic/1",
  code: string,                     // DF-<AREA>-<NNN> from table below
  severity: "error" | "warning",    // warnings never substitute for refusal
  message: string,                  // names record/node/path; no bare "invalid"
  entity?: string, entity_id?: Uuid,
  node_id?: NodeId, span?: Span,
  hint?: string                     // honest alternative, when one exists
}
```

Exit codes (CLI; API/MCP carry the same codes in `CallResult`;
annex C4): `0` success · `1` typed/domain refusal returned as
value (gate fail, claim verification fail, fleet partial,
idempotency conflict) · `2` validation/refusal (schema, compile,
gate-input, capability) · `3` invariant/state violation incl.
live-path ledger corruption (`DF-LEDGER-004`) · `4`
transport/daemon/sandbox failure · `5` verification divergence
(replay/verify-found chain failure, drift, readback mismatch) ·
`6` internal error (always with diagnostic, never stack-only).

| Code | Meaning | Exit |
|---|---|---|
| `DF-SCHEMA-001` | unknown schema/field/enum/kind (fail closed) | 2 |
| `DF-SCHEMA-002` | hash mismatch on read (content/semantic/registry) | 2 |
| `DF-SCHEMA-003` | secret value where `SecretRef` required (INV-F11) | 2 |
| `DF-SCHEMA-004` | dangling reference (node/task/evidence/claim/fn) | 2 |
| `DF-SCHEMA-005` | duplicate id/name/path | 2 |
| `DF-IDENT-001` | identity degraded/mismatched for claimed scope | 2 |
| `DF-IDENT-002` | silent-fallback identity detected (actor ≠ declared) | 3 |
| `DF-CAP-001` | actor lacks required capability | 2 |
| `DF-CAP-002` | self-grant / grant beyond grantor's scope | 2 |
| `DF-CAP-003` | human-gate function called by non-human | 2 |
| `DF-CLAIM-001` | unknown category / table version | 2 |
| `DF-CLAIM-002` | evidence kind cannot satisfy category (incl. local→live) | 1 |
| `DF-CLAIM-003` | subject SHA/tree mismatch (stale evidence) | 1 |
| `DF-CLAIM-004` | readback missing or digest mismatch | 1 |
| `DF-CLAIM-005` | event/ref not allowed for scope; non-final attempt | 1 |
| `DF-CLAIM-006` | evidence outside freshness window | 1 |
| `DF-CLAIM-007` | independent-issuer minimum unmet | 1 |
| `DF-CLAIM-008` | SBOM/license/advisory gaps block packaging claim | 1 |
| `DF-CLAIM-009` | zero evidence / non-pass verdict offered | 1 |
| `DF-CLAIM-010` | category table weakened without governed change | 3 |
| `DF-LEDGER-001` | hash-chain verification failure at seq | 5 |
| `DF-LEDGER-002` | unknown event kind / seq gap on replay | 5 |
| `DF-LEDGER-003` | append attempted by non-daemon writer | 3 |
| `DF-LEDGER-004` | chain corruption hit on live mutation path (annex C4) | 3 |
| `DF-PRD-001` | PRD parse error at span | 2 |
| `DF-PRD-002` | construct/node kind outside closed set | 2 |
| `DF-GATE-001` | gate finding: well-formedness (G0) | 1 |
| `DF-GATE-002` | gate finding: traceability (G1) | 1 |
| `DF-GATE-003` | gate finding: ambiguity, question raised (G2) | 1 |
| `DF-GATE-004` | gate finding: contract incompleteness (G3) | 1 |
| `DF-DERIVE-001` | derive input not approved/gated PRD | 2 |
| `DF-DERIVE-002` | generated file hand-edited (three-way conflict) | 5 |
| `DF-STATE-001` | illegal state transition | 3 |
| `DF-STATE-002` | evidence-gated transition without evidence | 3 |
| `DF-STATE-003` | ID reuse / in-place upgrade or overwrite | 3 |
| `DF-RUN-001` | sandbox setup failure (image/worktree/policy) | 4 |
| `DF-RUN-002` | write outside `allow_write` / egress blocked | 3 |
| `DF-RUN-003` | exit-0 empty diff | 1 |
| `DF-RUN-004` | budget cap hit (wall-clock/tokens/retries) | 1 |
| `DF-RUN-005` | model backend unavailable (local-only; no fallback) | 4 |
| `DF-RUN-006` | undeclared structure proposed by executor | 2 |
| `DF-RECEIPT-001` | receipt ownership/branch/digest conflict | 1 |
| `DF-FLEET-001` | repo ineligible (empty/archived/no-ref), reason given | 1 |
| `DF-FLEET-002` | mutation outside lane detected | 3 |
| `DF-SURFACE-001` | function not exposed on this surface | 2 |
| `DF-SURFACE-002` | input fails function input_schema | 2 |
| `DF-SURFACE-003` | idempotency key reused with different input (annex C4: caller-state conflict) | 1 |
| `DF-SURFACE-004` | schema/registry hash handshake mismatch | 4 |
| `DF-INTERNAL-001` | toolchain bug; diagnostic + reproduction input | 6 |

## 13. Validation order (what a builder implements, in order)

1. Parse JSON; check `schema` known. (`DF-SCHEMA-001`)
2. Schema-validate: required fields, closed enums, formats
   §0.2, `additionalProperties:false`, conditional rules
   (§5.1 evidence, §7.4 question, §8.2/8.3 task/run).
3. Recompute hashes (§0.3); compare stored. (`DF-SCHEMA-002`)
4. Reference integrity: node/task/evidence/claim/function IDs
   resolve; IDs unique; task DAG acyclic; edge endpoints exist.
   (`DF-SCHEMA-004/005`)
5. Identity + capability: actor exists, identity not silently
   downgraded, capabilities cover the call, human gate honoured.
   (`DF-IDENT-*`, `DF-CAP-*`)
6. Category/claim verification (§5.2) for claim paths.
   (`DF-CLAIM-*`)
7. State-machine legality + evidence gates (§10).
   (`DF-STATE-*`)
8. Ledger append (daemon only, annex C5 append law): domain
   event, or `function.called` only for actions with no domain
   kind; queries/failures append nothing unless domain state.
   (`DF-LEDGER-*`)
9. Projections regenerated from records; scope/gaps/`n/N`
   verbatim; drift check. (INV-F3/F8)

Steps 1–7 are pure functions of documents + ledger state: no
clock except recorded `observed_at`/`issued_at` inputs, no
network. Same inputs → same diagnostics, byte-identical.

## 14. JSON examples (abbreviated hashes; shapes normative)

### 14.1 Packaging claim + evidence (DF-22 shape, honest scope)

```json
{
  "schema": "df.claim/1",
  "id": "3f6b0f62-1c4a-4d2e-9a01-000000000001",
  "category": "packaging",
  "category_table_version": 1,
  "scope": "packaging-only",
  "subject": {
    "repo": {"owner": "marius-patrik", "repo": "darkfactory-new"},
    "head_sha": "7473f253819a129933983984d8f624d90caae658",
    "tree_sha": "1111111111111111111111111111111111111111",
    "artifact_digests": ["sha256:27e2e37c000000000000000000000000000000000000000000000000000d2012"]
  },
  "evidence_ids": ["3f6b0f62-1c4a-4d2e-9a01-000000000002"],
  "gaps": [],
  "issuer_id": "3f6b0f62-1c4a-4d2e-9a01-000000000003",
  "identity": {"actor_id": "3f6b0f62-1c4a-4d2e-9a01-000000000003",
               "auth": "github-user", "permissions": ["actions:read"],
               "degraded": false},
  "status": "issued",
  "issued_at": "2026-12-27T21:00:00.000Z",
  "content_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
}
```

The same subject with `"category": "fleet", "scope": "live"`
and a `local-suite` evidence record is the §9.1 PRD demo:
verifier returns `DF-CLAIM-002`, no claim is issued, and the
rejection is ledgered as `claim.rejected` (domain state, C5).

### 14.2 Ledger event

```json
{
  "schema": "df.event/1", "seq": 42, "kind": "claim.issued",
  "actor_id": "3f6b0f62-1c4a-4d2e-9a01-000000000003",
  "identity": {"actor_id": "3f6b0f62-1c4a-4d2e-9a01-000000000003",
               "auth": "github-user", "permissions": ["actions:read"],
               "degraded": false},
  "entity": "claim",
  "entity_id": "3f6b0f62-1c4a-4d2e-9a01-000000000001",
  "payload": {"category": "packaging", "scope": "packaging-only"},
  "payload_schema_version": 1,
  "prev_hash": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "hash": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "created_at": "2026-12-27T21:00:00.000Z"
}
```

### 14.3 Task (derived, P1) + call envelope (any surface)

```json
{
  "schema": "df.task/1",
  "id": "3f6b0f62-1c4a-4d2e-9a01-000000000010",
  "plan_id": "3f6b0f62-1c4a-4d2e-9a01-000000000011",
  "node_id": "REQ-P0-03",
  "title": "local-suite cannot satisfy live category",
  "allow_write": ["packages/kernel/src/claim/**", "packages/kernel/test/**"],
  "depends_on": [],
  "verification": {"invariants": ["INV-F2"],
                   "commands": ["bun test claim-verifier"],
                   "evidence_kinds": ["invariant-run", "local-suite"]},
  "budget": {"wall_clock_sec": 1800, "max_retries": 2},
  "capabilities": [], "priority": 0, "status": "ready",
  "content_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
}
```

```json
{"schema": "df.call/1", "function": "claim.verify",
 "input": {"claim_id": "3f6b0f62-1c4a-4d2e-9a01-000000000001"},
 "actor_id": "3f6b0f62-1c4a-4d2e-9a01-000000000003",
 "identity": {"actor_id": "3f6b0f62-1c4a-4d2e-9a01-000000000003",
              "auth": "local", "permissions": [], "degraded": false}}
```
→ `{"ok": true, "value": {"verdict": "pass", "scope": "packaging-only", "gaps": []}, "meta": {"trace_id": "tr-…", "ledger_event": null, "registry_hash": "sha256:…", "exposed_schema_hash": "sha256:…"}}`
identically via `df claim.verify --json`, `POST
/v1/functions/claim.verify`, and MCP tool `claim.verify`.

## 15. Non-goals of this contract

No wire format for model-gateway internals (typed decisions
only, PRD REQ-P2-03); no Dockflow panel component contract
(panel consumes §9 only); no slop IR shapes (reserved seam evidence kind
`slop-verify`, §2/§5.1, carries slop's report by digest +
typed producer block once seam 1 opens); no `.df`
syntax; no multi-user auth model; no merge/publish/spend
functions exist to contract. Postgres DDL is factory design §3;
this file contracts the JSON shapes those tables carry.

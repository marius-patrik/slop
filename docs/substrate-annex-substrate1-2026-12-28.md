# substrate annex `substrate/1` — applied on paper (2026-12-28)

Status: **proposed canonical, paper only. No build, no push, not
ratified.** Ratification = approval-packet-r5 tap 5 (annex C1–C8).
This file is the one annex harmonization-r4 §2 proposed, now written
as the canonical text and applied in place to the documents in the
table below (approval-packet-r5 §3 item 4). Where a clause needs a
Patrik decision that is a different tap (DF scope model, tap 6;
storage mode), this annex states the recommendation and marks the
decision open — it does not silently decide it.

Form: common core + named local extensions. Anything not in the core
is system-local and must not reuse a core field name with a different
meaning. Changing the core = both systems bump to `substrate/2`.
No shared code, package, schema file, ledger, daemon, or IR; the one
shared artifact is the canonicalization fixture corpus (test data):
`substrate-canonical-fixture-corpus-2026-12-28.json`, digests computed
by `substrate-fixture-digests-throwaway-2026-12-28.py`
(**throwaway, labelled, not a kernel** — real implementations
re-derive from C1 and must reproduce the corpus byte-for-byte).

Applied in place (this pass):

| Clause | slop | darkfactory-new |
|---|---|---|
| C1 hash/canonical | r2 amendments §6 (already canonical; fixture corpus added) | `dfnew-contracts.md` §0.3 rewritten; PRD-IR `content_hash`→`artifact_hash` §7.1 |
| C2 IR identity law | r2 §6.2/§6.4 | §0.3 preimage table + §7.1/§7.2 span rule |
| C3 registry/exposure | r2 §6.5, §7.4, §8 | §9.1 dead-exposure, destructive, MCP write opt-in, exposed-schema hash |
| C4 envelope/exit | r2 §2/§3 (already canonical) | §9.3 three-case envelope; §12 idempotency exit 1, ledger-chain exits 3/5 split |
| C5 ledger | r2 amendments §5.1 genesis amended seq 0→1; `slop-contracts.md` §6.1 seq | §6 genesis/digest/append law; `prev_digest`/`digest`→`prev_hash`/`hash` |
| C6 evidence/claims | verification spec (unchanged) | §5 `slop-verify` reserved-until-seam-1 + producer block + mapping |
| C7 identity/effects | r2 §7 | §9.1/§5 identity binding stated; vocabulary law below |
| C8 daemon/storage | ADR-00 (unchanged) | §6/§9 single-writer + handshake; storage mode still open (tap 6) |

---

## C1. Canonical JSON + hash

Canonical bytes (slop r2 amendments §6.3, adopted wholesale by both):

- UTF-8, no insignificant whitespace, one trailing `\n` in files
  (excluded from hash). Object keys sorted by Unicode **code point**
  (= UTF-8 byte order; explicitly not UTF-16 code-unit order, which
  differs for non-BMP keys).
- Strings: **no Unicode normalization** (NFC ≠ NFD Czech text hashes
  differently). Escaping only `"`, `\`, C0 controls (`\b \f \n \r \t`,
  else `\u00xx` lowercase hex); DEL and non-BMP literal UTF-8.
- Numbers: integers plain decimal; int64 never through JS `number`
  at any point (parse, canonicalize, hash, RPC, ledger). Float64
  canonical = ECMAScript `Number::toString` shortest round-trip;
  `-0` → `0`; integer-valued float `1.0` → `1` (int/float distinction
  lives in the schema type, never the token). `NaN`/`Infinity`
  forbidden. Duplicate object keys refused; lone surrogates refused
  (`SLOP-IR-001` / `DF-SCHEMA-001`).
- `decimal` values are scaled strings (`^-?\d+(\.\d+)?$`, exactly
  `scale` fractional digits, `-0.00` → `0.00`), canonicalized by the
  schema layer before hashing. Datetime canonical: RFC 3339 UTC,
  exactly millisecond precision `YYYY-MM-DDTHH:MM:SS.mmmZ`.
- Absent ≠ null: optional fields absent, never `null`, except fields
  explicitly typed `| null`.
- Per-field array order: set-like arrays sorted by their stated key
  (validator rejects unsorted in canonical files, normalizes
  hand-authored input); order-semantic arrays never sorted. Slop
  table: r2 §6.3. DF sorted fields are named per schema in
  `dfnew-contracts.md` (e.g. `exposure` is a boolean record, DF-side;
  `permissions`, `artifact_digests`, `evidence_ids`, `gaps`,
  `capabilities*`, `required_kinds`, `allowed_events`, `invariants`,
  `evidence_kinds`, `changed_files`, `allow_write`, `depends_on`,
  `task_ids` sorted; `definitions`/`nodes`/`functions`/`categories`
  by id/name; `edges` by `(from,to,rel)`; delta ops, trace
  cases/steps, checkpoints, question options order-semantic).

**Explicit preimage table replaces generic `*_hash` removal
everywhere.** Every hash field in both systems has a row; a hash
without a row is a validation error, not a convention. Generic
removal is banned: it strips `origin.preset.hash` and defeats
provenance (fixture `slop-artifact-origin-kept` pins this).

| Hash | Document | Preimage |
|---|---|---|
| `semantic_hash` | slop L1 | canonical doc minus `semantic_hash`, `artifact_hash`, every `origin` recursively |
| `artifact_hash` | slop L1 | canonical doc minus the two hash fields (origin incl. preset hash + span kept) |
| `semantic_hash` | DF PRD-IR | canonical doc minus `semantic_hash`, `artifact_hash`, every `span` and `origin` recursively |
| `artifact_hash` | DF PRD-IR | canonical doc minus the two hash fields (span kept). Renamed from `content_hash`: same name, different preimage is banned |
| `content_hash` | plain documents (DF claim/evidence/category/plan/task/run/receipt/fleet/gate/registry; slop preset/loss/trace/params/seam) | canonical doc minus `content_hash` only (loss/trace also minus `id`; seam `schema_hash` kept). Nested digests kept |
| seam `schema_hash` | slop seam | canonical `{def, signature, effects_granted}` only |
| ledger `hash` | both ledgers | canonical event minus `hash`; `prev_hash` inside preimage (C5) |
| `args_hash` / `result_hash` / `state_hash` | slop | r2 amendments §5.4 |
| `exposed_schema_hash` | both | sha256 of canonical exposed-only projection (C3) |
| `source_digest`, `log_digest`, `artifact_digest`, `readback_digest`, `image_digest`, `model_digest`, `file_hashes.*` | DF | digest of external bytes (source set / log bundle / artifact / image / model / file), not a document preimage; recomputed from those bytes, never from the carrying document |
| `registry_hash` | DF | = registry document `content_hash` (§9.1) |
| `prd_semantic_hash` | DF | copy of the referenced PRD-IR `semantic_hash`; not recomputed from the carrying document |
| `ddl_hash`, `schema_hash` (handshake) | slop / DF | r2 §6.5 / DF §0.4; handshake compares semantic identity (refuse) + artifact/registry hash (per-system, stated) |

Hash format `sha256:<64 hex>` both; DB `bytea` is the same 32 bytes.
Hashes never trusted on read: recompute or refuse (`SLOP-IR-002` /
`DF-SCHEMA-002`).

Span: `{file, start{line,col,offset}, end{...}}`, repo/package-relative
`/`-normalized file, byte offsets into the file **as authored**.
CRLF file vs LF file of the same text = different `artifact_hash`,
same `semantic_hash`, both systems (fixture `crlf-string` pins the
string-level rule; the span rule follows from byte offsets).

Fixture corpus: 28 cases (Czech NFC/NFD, non-BMP key sort, 2^53±1,
int64 bounds, `-0`, `1.0`, ECMAScript float forms, CRLF, control
escapes, decimal/datetime canonical strings, sorted vs
order-semantic arrays, absent vs null, semantic/artifact/content/
ledger/exposed preimages, chained ledger seq 2, duplicate-key and
lone-surrogate refusals), each with `input_raw`, expected canonical
bytes (text + hex), expected `sha256:`. Both CIs run it when built;
divergence = both builds red.

## C2. IR discipline (two IRs, one identity law)

Slop L1 (`slop.ir/1`) and DF PRD-IR (`df.prd-ir/1`) stay different
IRs; neither is a subset; no translation claimed. Common law: closed
kind enums (unknown kind = refusal naming roadmap phase, never
partial acceptance); IDs immutable, rename = new ID + supersession
record; deterministic compile (same input → byte-identical canonical
IR, no timestamps/host/map-order); provenance on every generated
node (slop `origin`; DF derivers record generated-file content hash
+ header); status is a projection of ledger/evidence, never
hand-set. Slop tier/exposure sit inside `semantic_hash` (r2 §6.2
consequence, stated not hidden).

## C3. Registry + exposure (one pattern, two schemas)

Core entry, same names/semantics: `name`/`id`, `kind:
query|action|pure`, input/output schema, `exposure` (declared,
default-deny), guard/human-gate marker, `destructive` marker,
ledger-event-on-success (actions only), since-phase/rung. Local
extensions: slop `effects[]`, `errors[]`, `contracts`, `tier`,
`tests`; DF `capabilities_required[]`, `description`.

- Exposure syntax may differ (slop sorted list; DF boolean record);
  semantics may not: exposed set explicit, **dead-exposure is a load
  error** in both (exposing a surface with no adapter at current
  rung/phase refuses). DF registry therefore checks exposure against
  current-phase surface availability (§9.1).
- Destructive/write projection to MCP needs per-function opt-in on
  top of exposure (slop r2 §7.4; DF `mcp_write_opt_in`, §9.1).
- Dangerous authority unrepresentable, not merely guarded: no
  merge/publish/spend/send function exists in DF registry; slop
  `secrets:*` effects block MCP/API projection without
  guard+redaction.
- Handshake: semantic identity mismatch = refusal naming both
  hashes; artifact/registry hash mismatch = refuse (DF) / warn
  (slop daemon hello, r2 §1.3) — stated per system. Clients cache
  tool lists against `exposed_schema_hash` (exposed definitions only,
  per surface DF-side), never the full-registry hash: the full hash
  would leak unexposed function names to MCP clients.

## C4. Envelope, diagnostics, exit codes

- Three-case envelope both systems: `Success | TypedFailure |
  DiagnosticFailure`, all with `meta` (trace id, `ledger_event:
  {seq,hash}|null`, identity/scope and registry/exposed hashes where
  relevant, `idempotent_replay` when applicable). Typed domain
  refusals (gate fail, claim-verify fail, fleet partial, guard/
  constraint/declared errors) are **values, exit 1**, never
  diagnostics; diagnostics are never dressed as typed errors.
  Warnings ride in `meta.warnings` on success; no warning-severity
  entries inside a failure. One parser for agents across both CLIs.
- Exit codes 0–6 agree: 0 success · 1 typed/domain refusal ·
  2 validation/refusal · 3 contract/invariant/live-ledger-corruption ·
  4 transport/daemon · 5 verification divergence (incl. ledger chain
  found by replay/verify) · 6 internal. Picks applied: idempotency
  conflict = **1** both (DF `DF-SURFACE-003` amended 2→1; slop
  `SLOP-STORE-005` already 1). Ledger-chain failure = **5** when
  replay/verify discovers it (`DF-LEDGER-001/002`,
  `SLOP-STORE-001` verify path), **3** when a live mutation path
  hits it (new `DF-LEDGER-004`; slop rebuild/live path
  `SLOP-STORE-001` exit 3) — stated per code, never context-guessed.
- Diagnostics: parallel prefixes (`SLOP-*`, `DF-*`), shared shape
  `{schema,code,severity,message,span?,hint?}` (DF §12 shape; slop
  equivalent), codes stable forever, meaning never reused.

## C5. Ledger (same discipline, different payloads, one genesis law)

- Genesis: `seq` starts **1**, gapless; genesis `prev_hash` =
  `"sha256:" + 64 zeros`, **never null** (one type, no special case
  in verifiers). Slop amended (was seq 0); DF amended (was
  `prev_digest: null` at seq 1, field renamed `prev_hash`).
- Digest: `hash = sha256(canonical(event minus hash))` with
  `prev_hash` inside the preimage, both systems. DF concatenation
  form (`sha256(prev_bytes ‖ canonical(...))`) deleted — a second
  construction to audit for zero benefit.
- Append law: **committed actions and domain state transitions
  append; queries never; failures append only where the failure is
  itself domain state** (DF `gate.failed`, `run.escape_blocked`,
  `claim.rejected`; slop: committed actions only, typed/guard/
  constraint/transport failures never). DF `function.called` is
  **not** every call: it appends only for actions with no domain
  event kind; where a domain event records the call, that event is
  the record (double-append = replay dedupes forever). Registry
  table and append law now agree (queries: no event).
- Idempotency: scope `(system, function/def, key)`, key
  `^[A-Za-z0-9_-]{1,128}$`, conflict = exit 1 (C4). DF
  required-for-actions and slop optional-key stances both kept;
  difference stated. Replay re-checks exposure/capability, never
  re-executes.
- Replay: fold in `seq` order; unknown kind / gap / digest mismatch
  = error naming `seq`, never skipped; state-hash equality is the
  gate; historical payload versions replayable forever.
  Schema-transition refusal (slop `SLOP-STORE-006`) adopted by DF
  for PRD-IR version transitions.
- Truncation honesty both sides: chain proves modification/reorder,
  not tail deletion. External anchor required before any
  tamper-evidence claim: head in envelope/status +
  `--expect-head <seq>:<hash>`. Silence about truncation becomes a
  claim at maturita; both docs now state the limitation.
- Sensitivity: ledger payloads/deltas contain app/evidence data in
  plaintext (ledger = store sensitivity); secrets refs only, by
  typing not scrubbing.

## C6. Evidence + claims (seam contract, written before either builds it)

- Tiers ≠ claims: slop V0–V2 describe how evidence was produced; DF
  categories describe what scope is claimed. "V2 verified" is never
  a scope. `proven`/`identical`/`equivalent` banned in both.
- Evidence kind name is **`slop-verify`** (already in DF enum;
  renaming churn rejected), **reserved: unacceptable to every
  category until seam 1** — a governed category-table change adding
  it to named rows (recommendation: may support `kernel`/`packaging`
  sub-checks, never sufficient alone for any live label), with
  negative tests. Until then DF docs say "enum reserved, satisfies
  nothing" (§2/§5). A reserved kind that looks usable is a dead knob.
- Mapping `slop verify` report → `df.evidence/1` (seam-1 shape,
  frozen on paper now, §5.1): `kind:"slop-verify"`;
  `log_digest` = verify evidence hash; `gaps[]` = every
  `unverified`/`refused` line + trap classes with 0 executed
  (0 executed = gap, never absent); executed counts, seed, oracle,
  rung, surfaces, pins, input hashes, sealed-fixture declaration in
  typed `producer` block, not prose `note`; verdict `pass` only if
  fail/diverge = 0 **and** no required class unverified. Subject =
  artifact subject `{name, digest: artifact_hash}` plus repo commit
  when the app lives in a repo — this needs DF ADR-01's subject
  union; contracts' repo-only `Subject` cannot represent an
  uncommitted slop app (the normal slice state). **Open, tap 6:**
  subject union + five scope labels vs binary + freshness. Annex
  recommendation: ADR-01 model wins. Until tapped, seam 1 cannot
  issue evidence; the mapping above is the shape it will issue in.
- Freshness: any input-hash change stales `slop-verify` evidence
  immediately (slop staleness rule), stricter than DF time-window
  freshness; verifier checks both.
- Independence: verify run by the code's author is not independent
  evidence for live labels; sealed-fixture protocol earns partial
  independence and the record must say which fixtures were sealed
  and under what staffing (timing-sealed, same-model at real
  staffing — schedule §1).
- Shared law: **every green carries its scope, coverage, and
  exclusions, generated from the record, on every surface;
  hand-written status text is a drift-test failure.** Negative-test
  primacy both sides; mock/local evidence satisfying live scope is
  unrepresentable by category-table validation + verifier re-check.

## C7. Identity, capability, effects (three vocabularies, one law)

Identity bound in every ledger/evidence record; degraded identity ⇒
degraded scope or failure, never the same claim; no silent fallback
code path exists. Effects (what a definition may do, static, in IR,
semantic hash) ≠ capabilities (what an actor may invoke, grant,
revocable, ledgered) ≠ sandbox write scope (`allow_write`). Any doc
using one word for another is a defect. Slop actor identity binding
boundary stated: daemon token authenticates the client process, not
the human/agent behind MCP — demo wording must say local-trust.
Secrets: refs only in every document/ledger/evidence/trace, both
systems, by typing; secret scan before first push and in CI,
synthetic seed only.

## C8. Daemon + storage (same embryo, different bodies)

One daemon owns store + ledger single-writer; surfaces are clients;
no surface opens the DB; schema-hash handshake on connect, mismatch
= refusal naming both hashes, never silent restart. Loopback-only
internal RPC is not the API surface and is never demoed/counted as
one. Storage divergence is real and acceptable: slop PGlite-embedded
canonical (Postgres DDL generated), DF Postgres 17 canonical with
PGlite local-dev; shared law = Postgres dialect/schema discipline,
SQLite never canonical (export only), JSON file-ledger = degraded
rung with thesis swap, never equivalent mitigation. **Open, tap 6:**
which mode DF P0 actually runs on the demo machine — blocks DF P0
scaffold. Two daemons on one machine: disjoint port/token/data-dir
namespaces; neither proxies the other except through a seam-1
CLI/API call with its own identity. No shared process "to save
time".

---

## Grep-clean checks (this pass)

Run after application; results recorded in the applying report, not
asserted here: no generic `*_hash` removal rule, no `prev_digest`,
no null genesis, no seq-0 genesis, no every-call `function.called`,
no `verification-report` kind name, DF PRD-IR has `artifact_hash`
not `content_hash`, fixture corpus verifies 28/28 via the throwaway
script. Scope/subject/freshness divergence (C6 open item) is
**not** grep-clean by design until tap 6 — it is labelled open in
`dfnew-contracts.md` §2/§5 and here, not hidden.

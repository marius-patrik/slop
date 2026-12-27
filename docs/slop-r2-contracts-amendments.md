# slop — round-2 contracts amendments (adversarial, 2026-12-27)

Status: **proposed normative amendments. Nothing built, nothing authorized.**
Inputs read for this track: `slop-alignment-index.md` §3 (all of it; §3.1/3.4/
3.6/3.9/3.10 are the load-bearing parts) and `slop-contracts.md` in full.
This file does not re-litigate §3 decisions. It attacks what §3 + contracts
still leave undefined, contradictory, or unimplementable, in the eight areas
assigned: daemon RPC, envelope, exit codes, loss `kind`/cost, ledger merge,
hash, `compute` effects, expose defaults, builtins `list.take`/`clock.now`.
Every finding gets an exact amendment: schema snippet, code, exit, example,
fixture. `MUST`/`MUST NOT` below is normative once Patrik ratifies the index;
until then it is a recommendation with the same status as the index.
Decisions this file makes where §3 was silent are marked **[r2-decision]**;
changing one after build starts is a schema/protocol bump, not an edit.

How to apply: integrator patches `slop-contracts.md` sections named in each
amendment heading, in block 0, then freezes. This file is the patch list;
contracts remain the single normative home (no second brain). §11 examples in
contracts MUST be regenerated to match §10 of this file — several current
examples are invalid under §3 already (listed in §10.6).

Severity key: **B** = blocks build/demo if unresolved · **C** = contradiction
between two ratified texts · **G** = gap an implementer would fill by guessing
(two lanes would guess differently).

---

## 0. Findings index

| # | Sev | Finding (one line) | § |
|---|---|---|---|
| A1 | B | Daemon RPC has no wire schema, no `daemon.json` schema, no app-selector resolution, no auto-start race protocol — the R1 fix can reintroduce R1 via two daemons on one PGlite dir | 1 |
| A2 | B | Surface/actor on RPC are client-asserted; token is shared across surfaces, so MCP destructive opt-in and INV-8 are unenforceable as drawn unless the trust boundary is stated and hello binds surface | 1.4 |
| A3 | B | GUI-over-HTTP on loopback has no CSRF/DNS-rebinding/Origin rule; any local web page can POST actions to a guessed port | 1.6 |
| A4 | C | Envelope: typed errors (exit 1) have no envelope shape; §8 failure shape is diagnostics-only, §3.10 success shape adds `meta` with undefined `ir_hash`/`ledger_event` types | 2 |
| A5 | C | Guard refusal = typed error exit 1 (§3.10) vs `SLOP-CONTRACT-001` requires-violation exit 3 (contracts §8/§11.7) vs `SLOP-TYPE-002` 1-or-2 — three runtime-refusal exits, no taxonomy | 3 |
| A6 | B | Loss `kind` enum is referenced (§3.10 "ADR-03.6 vocabulary") but enumerated nowhere in index or contracts; `seam_count` in cost has no derivation source | 4 |
| A7 | B | Loss/trace `id` = prefix of `content_hash`, but `content_hash` preimage includes `id` → fixed point, uncomputable as written | 4.4, 6.4 |
| A8 | B | Ledger merge adds `delta`/`idempotency_key`/`schema_hash` with no schemas; rebuild-from-ledger, replay result, key scope/conflict, and which calls append events are all undefined | 5 |
| A9 | C | Hash rename scope ambiguous (`content_hash`→`artifact_hash` "everywhere" vs preset/seam/loss docs); semantic-hash claim "hand-authoring what a preset generated keeps it" is false while `AppDef.preset/overrides` stay in the preimage | 6 |
| A10 | B | Canonical JSON under-specified where it matters: int64 > 2^53 through JS `JSON.parse`, float formatting, duplicate keys, lone surrogates, decimal encoding, per-field array-sort rules | 6 |
| A11 | B | `compute:<scope>` added with no scope grammar, no query-legality, no builtin effect table; `guard: DefId` points at a definition kind that does not exist; destructive/MCP-opt-in has no field anywhere | 7 |
| A12 | C | Expose: L2 committed rung drops TUI, but SnippetVault override exposes `tui` → dead-surface load error at the committed rung; conditional params (`layout.ratio` etc.) make every CLI-only app dead-by-default under contracts §7 | 8 |
| A13 | B | `list.take`/`clock.now` named (§3.9) with no signatures; the type system has no generics for `list.*`, no store-reference type for `store.*` args, no id-generation builtin, and `snippet.create` example body omits `id`+`created` fields it must produce | 9 |
| A14 | G | Validation order (contracts §10) predates daemon, available-surfaces context, loss `kind`, ledger replay, envelope — steps 1–9 "pure functions of documents" is false once expose legality depends on build rung | 11 |

---

## 1. Daemon RPC (amends contracts: new §4.2; §2.2; §8; §10)

§3.1 decides: one daemon per app, loopback TCP ephemeral port, JSON-lines,
hello + schema-hash handshake, token in `.slop-data/<app>/daemon.json` (0600),
auto-start, `status`/`stop`. None of that is implementable yet: no message
shapes, no file schema, no definition of `<app>`, no race protocol, no error
codes, no statement of which verbs need the daemon. Amendments:

### 1.1 App selector + data dir **[r2-decision]**

```text
slop <app> <verb|action> …
<app> resolution, in order, first match wins, ambiguity = SLOP-CLI-001:
  1. path ending .slop            → that source file
  2. directory containing exactly one *.slop → that file
  3. bare name N                  → ./N.slop, else the unique ./*.slop whose
                                    AppDef id == N or package == N
  no match / >1 match             → SLOP-CLI-001 (exit 2), candidates listed
data dir = <source-dir>/.slop-data/<package>/     // package from L1, not argv
```

- Two checkouts of the same package have different data dirs (source-dir
  relative) — no cross-checkout collision. Two apps in one directory with the
  same `package` collide: second daemon start MUST refuse
  `SLOP-DAEMON-004` naming the existing `source_hash` (below).
- `<app>` is never a `DefId` path into another app; cross-app calls do not
  exist in v1.

### 1.2 `daemon.json` + lock (runtime files, not contract documents)

```text
.slop-data/<package>/daemon.json   mode 0600 (POSIX); Windows: ACL current-user-only,
                                   failure to restrict = refuse auto-start, SLOP-STORE-003
{ schema:"slop.daemon/1", package:string, app:DefId, pid:int, nonce:string,
  port:int, token:string, protocol:1,
  semantic_hash:Hash, artifact_hash:Hash, exposed_schema_hash:Hash,   // §6.5
  source_hash:Hash,            // sha256 of canonical source-file bytes as loaded
  available_surfaces:[Surface], started_at:datetime }
.slop-data/<package>/daemon.lock   created O_EXCL by the starting daemon,
                                   contents {pid, nonce}; deleted only by its owner
                                   on clean stop, or by a starter that proves staleness
```

- `token`: 32 random bytes, base64url, generated per daemon start, rotated
  every start, compared constant-time, never in argv/env/logs/`status`
  output/envelope `meta`. §0.2 "no secret values in contract documents" does
  not cover this runtime file; this section is its exception, stated.
- Auto-start race (the A1 falsifier): starter MUST `O_EXCL`-create
  `daemon.lock` before opening PGlite. Loser of the race MUST NOT open the
  store; it polls `daemon.json` + hello for ≤ 5 s, then connects as client.
  Two simultaneous `slop snippet_vault inc`-style invocations therefore yield
  exactly one daemon. Fixture `daemon-autostart-race` (§12).
- Stale lock/daemon.json (crash): starter may take over only if **both**
  pid is dead **and** connect to `port` fails or hello `nonce` ≠ lock nonce
  (pid reuse). Otherwise `SLOP-DAEMON-004` (exit 4) naming pid/port and the
  `stop` command. Never silently kill, never silently restart (§3.1 stands).
- `daemon.json` written atomically (tmp + rename) after listen succeeds;
  clients that read a half-written file get JSON parse failure → retry once
  after 100 ms → `SLOP-STORE-003`. This retry is the only client retry in v1.

### 1.3 Wire protocol `slop-daemon/1` (JSON-lines, loopback only)

Same framing discipline as seam §4.1, separate protocol; MUST NOT reuse seam
message types (a seam peer and a daemon peer must never be confusable).

```text
line ≤ 16 MiB, UTF-8, \n-terminated; oversize/bad JSON/unknown type/unknown
field (additionalProperties:false) = SLOP-DAEMON-003, connection closed.
id: int, strictly increasing per connection, chosen by caller; duplicate or
regressing id = SLOP-DAEMON-003. At most one in-flight `call` per connection
in v1 (cancel/status/stop bypass); a second concurrent call = SLOP-DAEMON-003.

→ {v:1, type:"hello", client:"gui"|"cli"|"tui"|"mcp", token:string,
   semantic_hash:Hash, artifact_hash:Hash, trace_id:string}
← {v:1, type:"hello_ack", nonce:string, protocol:1,
   semantic_hash:Hash, artifact_hash:Hash, exposed_schema_hash:Hash,
   available_surfaces:[Surface], warnings:[Diagnostic]}
   // semantic_hash mismatch → error SLOP-DAEMON-001 naming both hashes +
   // `slop <app> stop` hint; no calls accepted on this connection.
   // artifact-only mismatch (span/comment move) → hello_ack with warning
   // SLOP-DAEMON-005; calls accepted. Meaning identical, provenance drifted.
   // token mismatch → SLOP-DAEMON-002, connection closed, nothing else sent.
→ {v:1, type:"call", id:int, trace_id:string, def:DefId,
   actor:{kind:"human"|"agent"|"system", id:string},
   args:{[string]:Value}, idempotency_key?:string}
← {v:1, type:"result", id:int, value:Value,
   meta:{ledger_event:{seq:int, hash:Hash}|null, idempotent_replay?:bool}}
← {v:1, type:"typed_error", id:int, error:{name:TypeName, fields:{[string]:Value}},
   meta:{ledger_event:null}}
← {v:1, type:"diagnostic", id:int, diagnostics:[Diagnostic]}   // exit per §3
→ {v:1, type:"cancel", id:int}
← exactly one terminal per call id: result | typed_error | diagnostic | cancelled
→ {v:1, type:"status"}  ← {v:1, type:"status_ack", running:true, pid, port,
                             semantic_hash, artifact_hash, ledger_head:{seq,hash}|null,
                             available_surfaces}        // never token
→ {v:1, type:"stop"}    ← {v:1, type:"stop_ack", drained:bool} then daemon exits 0
```

- `surface` is **not** a call field. It is bound at hello from `client` and
  fixed for the connection. A `call` carrying a `surface` field is an unknown
  field → `SLOP-DAEMON-003`. This kills the cheapest spoof (per-call surface
  flipping) and makes ledger `surface` = hello-bound value.
- `trace_id`: caller-generated, `^[A-Za-z0-9_-]{1,64}$`; daemon echoes it in
  diagnostics and ledger (§5); never generated daemon-side (a daemon-generated
  id cannot be correlated with the client's log). CLI generates `tr-<ulid-ish>`;
  MCP proxy passes through its JSON-RPC id stringified; GUI generates per submit.
- Deadlines: client-side call deadline default = seam `timeout_ms` + 5 s for
  foreign defs, 30 s otherwise; expiry → client sends `cancel`, waits 1 s,
  then reports `SLOP-DAEMON-006` (exit 4) **without** claiming the mutation
  did or did not commit. With an `idempotency_key`, retry is safe (§5.3);
  without one, the diagnostic hint MUST say outcome unknown, check `status`/
  ledger head. Disconnect mid-call is the same case.

### 1.4 Trust boundary — stated, not implied (A2)

The token holder is the local operator. Any local process that can read
`daemon.json` can hello as any `client` kind, including `cli`, and thereby
bypass MCP destructive opt-in. Therefore, normatively:

- Exposure + destructive opt-in + guards are **parity/accident controls**,
  not an authorization boundary against local code. Docs/demo MUST say this
  sentence or equivalent; claiming INV-3 as security against a local agent
  process is false green (the agent can read the token file or just run the CLI).
- What the daemon MUST still enforce, for every connection, against the
  hello-bound surface: def exists, def exposed on that surface
  (`SLOP-SURFACE-002`, exit 2), destructive-on-mcp opt-in (§7.4), guard,
  contracts, effects. An MCP proxy MUST hardcode `client:"mcp"`; a config
  option to change it MUST NOT exist in v1.
- `actor` is audit labelling, not authentication: CLI defaults
  `{kind:"human", id:"local"}`; MCP proxy uses `{kind:"agent", id:<clientInfo.name
  or "mcp">}`; GUI `{kind:"human", id:"local"}`. `--actor` CLI flag may set
  `id` only, never `kind:"system"` (reserved for daemon-internal/verify).
  Ledger consumers MUST NOT treat actor as proof of who acted.

### 1.5 Execution + lifecycle semantics

- **Serialization [r2-decision]:** daemon executes `call`s FIFO, one at a
  time, across all connections. `cancel`/`status`/`stop` bypass the queue.
  Consequence stated honestly: a 30 s summarize blocks `inc` for 30 s.
  Slice accepts this; interleaving foreign calls with mutations is a schema/
  protocol bump with a read-set story, not a flag. F9 concurrent-inc test
  passes by construction; the demo MUST NOT claim concurrent throughput.
- **Commit point:** a core action's store writes + ledger event +
  idempotency record commit in one PGlite transaction. `cancel` before the
  commit point → rollback, terminal `cancelled`, no ledger event. `cancel`
  after → terminal is the `result`; cancel is acknowledged by that result,
  never by `cancelled` for a committed mutation. Foreign (seam) bodies hold
  no store transaction (their `effects_granted` MUST NOT contain `db.write:*`
  in v1 — new validation rule, `SLOP-EFFECT-003`); cancel propagates to the
  seam per contracts §4.1.
- **Which verbs need the daemon [r2-decision]:**

  | Verb | Daemon? | Why |
  |---|---|---|
  | action/query invocation, `gui`, `tui` | yes, auto-start | store owner |
  | `status`, `stop` | connect if present; absent = success `{running:false}`, exit 0 | scripts must be able to probe |
  | `serve` | is the daemon; already-running (same semantic hash) = `SLOP-DAEMON-004` exit 4, never a second daemon | §1.2 |
  | `ir`, `explain`, `expand`, `eject`, `verify` | **no**, MUST NOT auto-start | pure/offline; auto-start would be an ambient side effect and `verify` must run against an isolated store, never the live one |
  | `graph`, `completion` | no; roadmap diagnostic (§3.10) | unimplemented |

  `verify` runs V1/V2 against a throwaway store in a temp data dir with
  `surface:"interpreter"`; it MUST NOT read or append the live ledger.
  Reading the live ledger for display (`status` head) is the only live-store
  read outside a call.
- **`stop`:** drains the in-flight call (bounded by its seam timeout),
  refuses new calls with `SLOP-DAEMON-006`, checkpoints PGlite, deletes
  `daemon.json`+`daemon.lock` (owner only), exits 0. `stop_ack.drained:false`
  iff drain timed out and the in-flight call was cancelled pre-commit.
  `stop` when absent: exit 0, `{running:false}` (idempotent).
- **`serve` foreground:** logs to stderr only; stdout is never used by the
  daemon (auto-started daemon stdout/stderr → `.slop-data/<package>/daemon.log`,
  append, no token/args values logged — def id, trace_id, outcome, seq only).
  Auto-start notices from CLI go to stderr, never stdout (envelope purity, §2).

### 1.6 GUI HTTP (daemon-served, not the API surface)

- Routes, closed set: `GET /` (app shell), `GET /assets/*` (static, generated),
  `POST /rpc` (body = one `call` object minus `v`/`id`; response = envelope §2).
  No other routes; unknown route = 404 diagnostic JSON. This is not §3.5's
  API and MUST NOT be counted/demoed as one.
- `POST /rpc` MUST reject: `Host` not `127.0.0.1:<port>` (DNS rebinding),
  `Origin` present and not `http://127.0.0.1:<port>` (CSRF), missing/wrong
  `X-Slop-Session` header. Session value: daemon-generated per start, set as
  `HttpOnly; SameSite=Strict` cookie by `GET /` and echoed by the shell JS
  into the header; cross-origin pages can neither read it (SOP) nor send the
  cookie (SameSite) nor forge the header without a CORS preflight the daemon
  never approves (no `Access-Control-Allow-*` headers, ever).
- Surface for `/rpc` is fixed server-side to `gui`; a `surface`/`client`
  field in the body = 400 `SLOP-DAEMON-003`. HTTP status mapping: result 200,
  typed_error 200 (it is a value), diagnostic 400 (exit-2 class) / 409
  (contract, exit-3 class) / 502 (seam/daemon, exit-4 class) / 500 (internal).
  Envelope body is identical to CLI `--json` (§2) in all cases.

### 1.7 New daemon/CLI codes (add to contracts §8 table)

| Code | Meaning | Exit |
|---|---|---|
| `SLOP-CLI-001` | app selector unresolved/ambiguous; usage/unknown verb/flag | 2 |
| `SLOP-DAEMON-001` | semantic-hash mismatch on hello (both hashes + stop hint) | 4 |
| `SLOP-DAEMON-002` | token/auth failure | 4 |
| `SLOP-DAEMON-003` | RPC protocol violation (unknown type/field, oversize, id regression, second in-flight) | 4 |
| `SLOP-DAEMON-004` | daemon already running / stale lock not provably stale / package collision | 4 |
| `SLOP-DAEMON-005` | artifact-only hash drift (warning; hello still succeeds) | — |
| `SLOP-DAEMON-006` | call deadline/cancel-unknown-outcome; daemon stopping | 4 |
| `SLOP-STORE-003` | daemon/store unavailable, auto-start failure (per §3.10) | 4 |
| `SLOP-SURFACE-002` | def not exposed on this surface / unknown def at runtime | 2 |

---

## 2. Envelope (amends contracts §8; §3.10 shape completed)

§3.10 fixes success `{ok:true, value, meta:{ir_hash, ledger_event}}` and
failure `{ok:false, diagnostics}`. Missing: typed-error shape, `meta` field
types, document-command shape, warnings, unit, stdout purity. Normative:

```text
Envelope = Success | TypedFailure | DiagnosticFailure     // additionalProperties:false
Success          = { ok:true,  value:Value, meta:Meta }
TypedFailure     = { ok:false, error:{name:TypeName, fields:{[string]:Value}}, meta:Meta }
DiagnosticFailure= { ok:false, diagnostics:[Diagnostic]+, meta:Meta }
Meta = { semantic_hash:Hash, artifact_hash:Hash, trace_id:string,
         ledger_event:{seq:int, hash:Hash}|null,
         idempotent_replay?:true, warnings?:[Diagnostic] }
```

- `ir_hash` (§3.10) is renamed/split: `semantic_hash` + `artifact_hash`,
  because §6 gives them different meanings and a single ambiguous field will
  be filled with whichever the lane had handy. If Patrik prefers one field,
  it MUST be `semantic_hash` and be named that.
- `ledger_event` is `null` (explicit, the one allowed null in the envelope)
  for queries, pure defs, typed failures, and all document commands;
  `{seq,hash}` of the appended event for committed actions (§5.2).
- `value` for unit-returning defs is `null`. Absent `value` is invalid.
- Typed errors are **never** diagnostics and diagnostics are **never**
  dressed as typed errors. `error.name` ∈ def's declared `errors` plus the
  two reserved names `GuardRefused` (§3) and `CoreError` (§9.3); a validator
  rejects a def declaring either name itself (`SLOP-IR-005`).
- Document commands (`ir`/`explain`/`expand`/`verify`/`eject`/loss-emitting
  transforms): `value` = the document (or, for `verify`, the tier report
  object; for refused transforms see §4.5). No bare-document stdout in
  `--json` mode — one envelope, always, so agents have exactly one parser.
- Warnings ride in `meta.warnings` on success (e.g. `SLOP-DAEMON-005`);
  `severity:"warning"` diagnostics MUST NOT appear in `diagnostics` of a
  `DiagnosticFailure` (failure diagnostics are all `error`).
- `--json`: stdout = exactly one envelope + `\n`, nothing else, ever
  (auto-start notices, logs, progress → stderr). Human mode: same information
  as text, codes always shown; human mode is not a stable interface and
  MUST NOT be parsed by the parity harness (front doors assert on envelope /
  MCP result / GUI `/rpc` body, which are byte-comparable modulo `trace_id`).
- MCP mapping: `result` → tool result with `value` as structured content and
  `meta` in `_meta`; `typed_error` → tool result `isError:true` with the
  error object (not a JSON-RPC protocol error); `diagnostic` → JSON-RPC
  error with `data.diagnostics`. GUI mapping: §1.6. TUI renders the same
  three cases; no surface invents a fourth.
- Multiple diagnostics: collected only within one validation phase (§11);
  ordering = phase order, then `def`, then span offset, then code — byte-
  identical across runs/OS. Exit code is that phase's code (§3.2); there is
  no "max exit wins" rule because mixed-phase batches cannot occur.

Worked examples in §10.1–10.3.

---

## 3. Exit codes + runtime-refusal taxonomy (amends contracts §8)

### 3.1 The contradiction

Three texts, three answers for "user did something the def refuses":
contracts §8 `SLOP-CONTRACT-001` exit 3 + §11.7 example; §3.10 "runtime guard
refusal = typed error, exit 1"; contracts `SLOP-TYPE-002` exit "1 or 2*".
An implementer cannot satisfy all three for `counter.inc(by:-1)`. Resolution
**[r2-decision]** — distinguish by *whose* refusal it is:

| Refusal | Kind | Envelope | Exit | Ledger |
|---|---|---|---|---|
| Guard def returns false (policy: may this actor/surface do this now) | typed `GuardRefused{def, reason}` | TypedFailure | 1 | none |
| Arg constraint violation at runtime (len/range/pattern on supplied value) | typed `ValidationError{field, message}` — auto-declared, see below | TypedFailure | 1 | none |
| Declared typed error returned by body/seam mapping | typed, as declared | TypedFailure | 1 | none |
| Builtin domain error (div/0, overflow, index, `list.take` n<0) | typed `CoreError{kind, message}` | TypedFailure | 1 | none |
| `requires` violated | diagnostic `SLOP-CONTRACT-001` | DiagnosticFailure | 3 | none |
| `ensures`/entity invariant violated | diagnostic `SLOP-CONTRACT-002`, txn rolled back | DiagnosticFailure | 3 | none |
| Arg type mismatch at surface (`"2"`/`2.5` for int via MCP/GUI JSON; unparseable CLI flag value) | diagnostic `SLOP-TYPE-001` | DiagnosticFailure | 2 | none |
| Def not exposed on surface / unknown def | `SLOP-SURFACE-002` | DiagnosticFailure | 2 | none |

Rationale, stated for the defense: guard/constraint/declared errors are
*anticipated outcomes of a correct program* → values, exit 1, identical on
every surface. `requires`/`ensures`/invariant violations are *programmer
contract breaches* → diagnostics, exit 3; if `inc(-1)` should be a friendly
refusal, the def declares a guard or a constraint, and the demo should show
exactly that distinction. §11.7's example stands as the `requires` case.
`SLOP-TYPE-002` footnote is replaced: load/expansion-time constraint failure
(defaults, overrides) = diagnostic exit 2; runtime supplied-value failure =
typed `ValidationError` exit 1, no diagnostic code emitted. To make that
typecheck, expansion MUST auto-add `ValidationError` to `errors` of any def
with constrained params/fields it writes, unless already declared with that
exact shape (`{field:string, message:string}`); a differently-shaped
`ValidationError` declaration = `SLOP-IR-005`.

### 3.2 Full exit table (contracts §8 + additions; precedence = phase)

`0` success (incl. `status`/`stop` when absent, bridged/exact transform) ·
`1` typed error (table above; idempotency conflict §5.3) ·
`2` validation/refusal/usage (parse, IR, type, effect, param, preset, loss
refusal, surface, CLI usage) ·
`3` contract/invariant/ledger-chain corruption ·
`4` seam/daemon/store transport (incl. hash mismatch, auth, deadline) ·
`5` verification divergence/test failure/eject standalone failure ·
`6` internal bug (always diagnostic `SLOP-INTERNAL-001` + reproduction input;
a bare stack trace on stdout is itself a bug).
Signals: SIGINT during a CLI call → CLI sends `cancel`, exits 130 after the
terminal message or 1 s; the daemon is never killed by a client signal.
Broken pipe on stdout → exit 6 is wrong; exit 0 if the envelope was fully
written to the pipe buffer, else 141-equivalent is platform noise — slice
rule: ignore EPIPE after envelope write, exit with the envelope's code.

Per-command notes: `verify` with a refused loss entry but agreeing traces =
exit 2 (refusal dominates; divergence, if also present, = 5 — the only
cross-phase precedence rule, because verify aggregates phases by design).
Refused transform: exit 2, report file written, envelope §4.5. Seam timeout
mapped to a declared error (§7.5) = exit 1; unmapped = `SLOP-SEAM-006` exit 4.
Hello mismatch = 4 even though it is "validation-like": the store/daemon is
the unavailable thing, scripts retry after `stop`, not after editing source.

---

## 4. Loss `kind` + cost (amends contracts §5)

### 4.1 `kind` enum **[r2-decision]** (index references a vocabulary it does not enumerate)

```text
LossEntry.kind : "construct" | "semantics" | "type" | "effect"
               | "surface" | "data" | "provenance" | "runtime"     // required
  construct   no target construct exists            eval, goto, metaclass
  semantics   construct exists, meaning differs     floor-div, truthiness, dict order
  type        value domain narrows/widens           bigint→int64, float32, nullability
  effect      authority cannot be carried/declared  secrets on mcp, ambient fs
  surface     surface cannot express it             view.canvas on tui, keymap on cli
  data       stored/history data not carried        eject drops ledger history
  provenance  origin/span/blame not carried         emitted code loses preset origin
  runtime     needs a live peer to be faithful      seam instead of emission, timeouts
```

- `kind` is the category of gap; `disposition` (exact/bridged/refused) is
  orthogonal and remains derived per definition. Unknown `kind` =
  `SLOP-LOSS-003` at report validation (V0), exit 2 — not `SLOP-IR-001`,
  so loss tooling can distinguish "report from newer schema" from garbage.
- Code↔kind compatibility, validator-enforced: `SLOP-LOSS-001` (refused)
  any kind; `SLOP-LOSS-002` (bridged, shim missing) any kind with
  `disposition:"bridged"`. `code` MUST NOT contradict `disposition`:
  refused entry with a non-`SLOP-LOSS-001` code, or bridged entry carrying
  `SLOP-LOSS-001`, = `SLOP-LOSS-003`. (Redundancy is kept for grep-ability;
  the validator is what stops the two fields drifting.)
- Entries exist **only** for bridged/refused gaps. An `exact` entry is
  invalid (`SLOP-LOSS-003`); exact definitions are proven by absence +
  evidence, not by listing every construct that worked. This also fixes
  entry-count ambiguity in cost.
- `shim` required iff `disposition:"bridged"`, forbidden otherwise.
  `alternative` required iff `disposition:"refused"`, forbidden otherwise.
  `alternative.kind:"drop"` is **invalid in slice v1** (`SLOP-LOSS-004`,
  exit 2): §3.10 says no waivers, and a recorded-approval field does not
  exist, so `drop` would be a waiver wearing an alternative's clothes.
  Remove it from the v1 enum; re-add with the waiver schema bump.

### 4.2 Cost derivation, completed

Contracts cost `[refused_count, tier_rank_sum, shim_count, seam_count]` is
normative (§3.10) but `seam_count` has no source and the other three are
ambiguous between entries and definitions. Normative derivation:

```text
definitions[] gains: seam?:DefId        // present iff target plan stitches this def via seam
refused_count  = |{d in definitions : d.status == "refused"}|        // definitions, not entries
tier_rank_sum  = Σ tier_rank(d.tier) over definitions               // T0=0,T1=1,T2=2
shim_count     = |{distinct shim ids over bridged entries}|          // distinct, not entries
seam_count     = |{distinct d.seam over definitions}|                // distinct seams in plan
```

- Planner comparability guard: cost comparison is valid only between reports
  with identical `transform.source.hash` and identical definition-id sets.
  Comparing across different coverage is `SLOP-LOSS-003` in the planner —
  otherwise dropping a definition (or transforming nothing: `definitions:[]`
  is now invalid, `SLOP-LOSS-003`) wins on cost, and INV-6's determinism
  becomes deterministically wrong.
- Every entry's `def` MUST appear in `definitions`; every definition with
  status bridged/refused MUST have ≥1 entry; exact definition MUST have 0.
  Violations = `SLOP-LOSS-003`. Entry sort key: `(def, span.offset or -1,
  kind, construct)` — absent span sorts first, stated because contracts'
  "(def, span offset, construct)" is undefined for spanless entries.
- Composition A→B→C: requires `A.transform.target.hash ==
  B.transform.source.hash` and equal definition sets, else `SLOP-LOSS-003`
  (no composing reports about different artifacts). Merge per def: status =
  lattice join, tier = max tier_rank, `seam` = B's if present else A's.
  Entries concatenate verbatim (reasons preserved, duplicates kept — two
  hops bridging floor-div is two facts), but cost is **recomputed** from the
  merged report by the rules above, never summed: distinct-shim/seam counting
  is exactly what makes recomputation differ from summation, and summation
  double-counts a shim reused across hops. `composed_from` = `[A.id, B.id]`
  in hop order.
- Runtime weight stays out (§3.10); a plan that seams everything can still
  beat a bridged plan on tuple order only if refused/tier tie — that is the
  stitch-before-transform rule (INV-6) working as intended, stated so nobody
  "fixes" it during the build.

### 4.3 Worked derivation (extends contracts §11.4)

§11.4 report with amendments: `legacy.run_expr` entry gains
`"kind":"construct"`; definitions unchanged; cost recomputed:
refused 1, tier sum 0+2=2, distinct shims 0, distinct seams 0 →
`[1,2,0,0]` (unchanged — the example was already consistent under these
rules, which is evidence the rules match intent). A bridged floor-div lift
of `legacy.divmod` (T1, shim `py.floor-div->trunc`, entry
`kind:"semantics"`, disposition bridged) costs `[0,1,1,0]`; the seam
alternative for the same def (T2, `seam:"legacy.divmod.seam"`, entry
`kind:"runtime"`) costs `[0,2,0,1]`; bridged wins lexicographically at
tier sum — planner emits, does not stitch, and the loss report says why.

### 4.4 `id` circularity (A7) — applies to loss and trace

`id:"loss-"+first16(content_hash)` with `content_hash` over the document
including `id` has no solution. Fix, both documents: hash preimage excludes
top-level `content_hash` **and** top-level `id`; validator recomputes hash,
then checks `id` prefix against it. Same for `trace-…`. §6.4 states the
general rule. Fixture `loss-id-recompute`.

### 4.5 Refused transform envelope

```json
{"ok":false,
 "diagnostics":[{"schema":"slop.diagnostic/1","code":"SLOP-LOSS-001",
   "severity":"error","def":"legacy.run_expr",
   "message":"lift refused: eval (construct) has no T0 equivalent",
   "hint":"keep in Python behind sidecar seam with declared effects",
   "loss_report":"loss-0123456789abcdef"}],
 "meta":{"semantic_hash":"sha256:…","artifact_hash":"sha256:…",
         "trace_id":"tr-…","ledger_event":null}}
```
Exit 2. Report file still written (path on stderr in human mode;
`meta` gains no path field — paths are not portable contract data).
No partial target artifact left behind (contracts §5.1 stands; fixture
asserts target dir unchanged).

New code: `SLOP-LOSS-004` waiver/`drop` alternative not in slice, exit 2.

---

## 5. Ledger merge (amends contracts §6.1; new schema `slop.ledger-event/1`)

§3.10 merges ADR-03.5's `delta`/`idempotency_key`/`schema_hash` into the
contracts event. Unmerged questions: delta shape, which calls append,
idempotency scope/replay/conflict, hash preimages, rebuild semantics,
supersede semantics, truncation detection, secret/data sensitivity.

### 5.1 Event schema

```text
LedgerEvent = {
  schema:"slop.ledger-event/1",
  seq:int>=1, prev_hash:Hash, hash:Hash,
  def:DefId, surface:Surface|"interpreter",
  actor:{kind:"human"|"agent"|"system", id:string},     // was string; object now
  trace_id:string,
  idempotency_key?:string,                              // §5.3; absent = not deduped
  semantic_hash:Hash, artifact_hash:Hash,               // L1 the daemon was running
  args_hash:Hash, result_hash:Hash,                     // §5.4 preimages
  effects:[Effect],                                     // observed, sorted, ⊆ declared
  delta:[DeltaOp],                                      // execution order, may be []
  supersedes?:int }
DeltaOp = { store:DefId, entity:DefId,
            op:"insert"|"update"|"delete", id:Value,    // primary-key value
            before?:RecordValue, after?:RecordValue }   // insert: after only;
                                                        // delete: before only;
                                                        // update: both, full records
hash = sha256(canonical(event minus hash))              // prev_hash included
genesis prev_hash = "sha256:" + 64 zeros, never null; seq starts 1,
gapless. **[substrate/1 C5 amendment 2026-12-28: was seq starts 0;
one genesis law with darkfactory-new, pre-build so free. Annex:
`substrate-annex-substrate1-2026-12-28.md` C5; fixture
`ledger-genesis`/`ledger-seq2-chained` in the canonical corpus.]**
```

- `schema_hash` (§3.10 wording) is split into `semantic_hash`+`artifact_hash`
  for the same reason as envelope `meta` (§2): rebuild cares about meaning
  (semantic), audit cares about exact provenance (artifact). One field named
  `schema_hash` would be filled inconsistently by different lanes.
- Full-record `before`/`after`, not field diffs: rebuild is then apply-
  after-image, no diff algebra to get wrong in a day; field diff is a
  projection anyone can compute. Delta order is execution order and is
  semantic (insert-then-update of one id in one action replays correctly);
  delta MUST NOT be sorted by canonicalization (§6.3 table).
- Sensitivity, stated: delta contains app data in plaintext (snippet `code`
  included) — the ledger is exactly as sensitive as the store, exports carry
  the same handling, and `args_hash` being a hash does not make the event
  redacted. `secret_ref` values appear only as `{name}` everywhere (§7.6);
  a secret *value* in delta/args is impossible by typing, not by scrubbing.

### 5.2 Which calls append

| Call outcome | Event? |
|---|---|
| Action commits (core or foreign, delta possibly `[]`, e.g. summarize) | yes, exactly one |
| Query (any outcome) | never |
| Typed error / guard refusal / constraint failure | never |
| Contract/invariant violation (rolled back) | never |
| Seam/daemon transport failure | never |
| Idempotent replay (§5.3) | never (original event stands) |
| Verify/V1/V2 isolated-store calls | in the isolated ledger only |

One action = at most one event, however many stores it writes; multi-store
atomicity is the single PGlite transaction (§1.5). If a future body writes
two stores, delta carries both ops — no schema change needed.

### 5.3 Idempotency

```text
key: ^[A-Za-z0-9_-]{1,128}$  scope: (app, def, key)  retention: life of store
record, same txn as event: {def, key, args_hash, result:Value, seq}
```

- Sources: CLI `--idempotency-key`, GUI per-submit-intent generated key
  (double-click/refresh-retry reuses it; new intent = new key), MCP reserved
  tool argument `_idempotency_key` (stripped before arg validation, never
  reaches the def; a def param literally named `_idempotency_key` is
  `SLOP-IR-005` at load). Daemon MUST NOT invent a key: no key = no dedupe,
  stated, because silent dedupe of a deliberate second `inc` is data loss.
- Replay: same scope + same `args_hash` → original `result`, envelope
  `meta.ledger_event` = original `{seq,hash}`, `meta.idempotent_replay:true`,
  exit 0, body not re-executed, guard/contracts not re-evaluated (the
  recorded outcome is the outcome; surface exposure **is** re-checked —
  replaying through a surface the def left is `SLOP-SURFACE-002`).
- Conflict: same scope + different `args_hash` → typed failure is wrong
  (no def declared it), diagnostic `SLOP-STORE-005`, exit 1 **[r2-decision]**
  (it is a caller-state conflict, retry-with-same-args class, not a
  validation failure of the document). No event, no execution.
- `idempotent:true` on a def (contracts §2.3) means "safe to retry without
  a key" (e.g. delete-by-id); it neither requires nor forbids a key. A key
  on a non-idempotent def is precisely the `inc` case and MUST work.
- Concurrent duplicate (same key, first still in flight): FIFO serialization
  (§1.5) makes the second a replay by construction. No in-flight table.

### 5.4 Hash preimages + rebuild + supersede + truncation

- `args_hash` = hash of canonical args object **after** default-filling,
  absent optionals omitted, `secret_ref` as `{name}`. Two calls differing
  only in explicitly-passed-default vs omitted therefore hash equal and
  replay-match — intended.
- `result_hash` = hash of canonical `{status:"ok", value}`. (Error results
  append no event; the shape is still fixed now so trace observations §6
  and ledger agree on one encoding.)
- `state_hash` (trace observations, contracts §6 — previously undefined) =
  hash of canonical `{stores:{<storeId>:[records sorted by canonical
  primary-key bytes]}}`, excluding ledger/idempotency tables. Cross-surface
  trace agreement compares `state_hash` + ledger **length**; ledger hashes
  themselves differ across surfaces because `surface`/`actor`/`trace_id`
  are in the preimage — contracts §6 already says length-only, now the
  reason is explicit and nobody "fixes" it into false divergence.
- **Rebuild-from-ledger** (now a real operation, §3.10): start empty store,
  apply events in seq order (verify chain first: seq gapless, `prev_hash`
  links, `hash` recomputes; failure = `SLOP-STORE-001` — exit 5 when
  replay/verify discovers it, exit 3 when a live mutation/rebuild path
  hits it (annex C4) — store never silently reset). Apply = upsert `after` / remove on delete. Entity
  invariants checked per event under that event's `semantic_hash` schema;
  if consecutive events carry different `semantic_hash` and no migration
  loss report covers the transition, rebuild refuses `SLOP-STORE-006`
  exit 2 naming both hashes — replaying old deltas under a new schema
  silently is exactly the corruption INV-7 exists to prevent. Initial
  DDL generation + first migration only (§3.10) means slice rebuild is
  single-schema; the refusal is the honest boundary.
- **Supersede:** a correcting action appends a normal event with
  `supersedes:<seq>` and compensating delta ops. Rebuild applies both
  events; supersede never erases, reverses, or rewrites the original.
  `supersedes` pointing at a non-existent/future seq = `SLOP-STORE-001`.
- **Truncation:** tail deletion is undetectable from the chain alone.
  Anchors: `status` ledger head, envelope `meta.ledger_event`, and
  `slop <app> verify --expect-head <seq>:<hash>` **[r2-decision]**.
  Without an external anchor, docs MUST NOT claim tamper-evidence against
  truncation — only against modification/reordering. Stated limitation.

New codes: `SLOP-STORE-005` idempotency conflict exit 1;
`SLOP-STORE-006` rebuild schema-transition uncovered exit 2.
(`SLOP-STORE-003` §1.7; `SLOP-STORE-004` reserved for data-dir/package
collision if §1.1's `SLOP-DAEMON-004` is split later — do not reuse.)

Worked event: §10.4.

---

## 6. Hash + canonical form (amends contracts §0.3, §2, §4, §5, §6, §7)

### 6.1 Rename scope (A9)

`content_hash` → `artifact_hash` applies to **L1 IR only**. Preset, seam,
loss, trace, params documents keep `content_hash` (they have no semantic/
artifact distinction; renaming them buys churn, not clarity). `PresetRef.hash`
= preset manifest `content_hash`. Seam `schema_hash` and daemon
`exposed_schema_hash` are defined in §6.5, not by the generic `*_hash`
removal rule — contracts §0.3 "every `*_hash` field removed" is replaced by
the explicit preimage table §6.4, because recursive removal would strip
`origin.preset.hash` from the artifact preimage and defeat provenance.

### 6.2 Semantic-hash claim, corrected

Semantic preimage removes `origin` recursively — and nothing else except
hash fields. Consequences that MUST be stated wherever §3.6's claim is made:
`AppDef.preset` + `overrides` remain, so a hand-authored app equivalent to
a preset expansion is **not** semantic-hash-equal at the document level;
equality holds for the expanded definitions modulo the `AppDef` itself.
`tier`, `exposure`, `tests` remain: adding a planned target or a test
changes identity of meaning — defensible, but it means "semantic" includes
claims and evidence hooks, and the F1 fixture must pin each. No `doc` field
in v1 (§3.6) — a `doc` field appearing in input is unknown-field
`SLOP-IR-001`, not silently hashed or dropped.

### 6.3 Canonical JSON, completed (A10)

- Parser MUST preserve number tokens / use bigint: int64 values beyond
  2^53 MUST NOT pass through JS `number` at any point (parse, canonicalize,
  hash, RPC, ledger). Range-check int32/int64 at the schema boundary;
  out-of-range = `SLOP-TYPE-001`. Duplicate object keys in input =
  `SLOP-IR-001` (JSON.parse last-wins is silent data loss). Lone surrogates
  (`\ud800` unpaired) = `SLOP-IR-001`.
- Numbers: integers plain decimal. Float64 canonical = ECMAScript
  `Number::toString` shortest round-trip (named algorithm, so Python emit
  and TS kernel agree byte-for-byte; Python `repr` differs in exponent
  formatting and MUST NOT be used for canonical bytes). `-0` → `0`.
  Integer-valued float `1.0` canonicalizes to `1`; the int/float distinction
  lives in the schema type / `lit.type`, never in the number token.
  `NaN`/`Infinity` forbidden (contracts stands).
- `decimal` values are **strings** in `Value` **[r2-decision]** (contracts
  §1.2 silent): `^-?\d+(\.\d+)?$`, canonical form has exactly `scale`
  fractional digits, no leading zeros except `0.x`, `-0.00` → `0.00`.
  Precision/scale checked against the field type.
- Strings: no Unicode normalization (NFC≠NFD Czech text hashes differently;
  normalization would be silent semantic change). Key sort by Unicode code
  point (= UTF-8 byte order; explicitly not UTF-16 code-unit order, which
  differs for non-BMP keys). Escaping: only `"`, `\`, and C0 controls
  (`\b \f \n \r \t`, else `\u00xx` lowercase hex); DEL and non-BMP literal UTF-8.
- Datetime canonical: RFC 3339 UTC, exactly millisecond precision
  `YYYY-MM-DDTHH:MM:SS.mmmZ`; offsets/`+00:00`/missing millis on input are
  accepted at surfaces and normalized before hashing/storage, or rejected
  in canonical files. Date/duration as contracts.
- Per-field array order (validator rejects unsorted in canonical files,
  normalizes hand-authored input — contracts §0.1, now with the table):

  | Sorted (set-like) | Order-semantic (never sorted) |
  |---|---|
  | `definitions` by id, `exposure`, `effects`, `errors` by name, `params` (preset) by path, `extends`/`mixins` by id, `expands_to` ids, `observable` by (def,field), loss `entries` §4.2, `composed_from` is hop order (semantic) | entity `fields`, `enum.values`, record `fields`, call `args`, `layout.ratio`, delta ops, trace `cases`/`steps`, keymap bindings (chord lookup; duplicate = error) |

  `overrides.expose` is set-like: sorted + deduplicated in effective value;
  duplicates in authored override = `SLOP-PARAM-005`, not silent dedupe.
  `tier` is an object; keys are target ids matching `^[a-z][a-z0-9-]*$`
  (`"typescript"`, not `"slop/typescript"` — contracts examples already do
  this; the rule is now stated so a lane doesn't "fix" it to preset ids).

### 6.4 Preimage table (replaces generic `*_hash` removal)

| Hash | Preimage |
|---|---|
| L1 `semantic_hash` | canonical L1 minus `semantic_hash`, `artifact_hash`, and every `origin` recursively |
| L1 `artifact_hash` | canonical L1 minus the two hash fields (origin incl. preset hash + span kept) |
| preset/loss/trace/params `content_hash` | canonical doc minus `content_hash`; loss/trace also minus `id` (§4.4) |
| seam `content_hash` | canonical seam doc minus `content_hash` (`schema_hash` kept) |
| seam `schema_hash` | canonical `{def, signature, effects_granted}` only |
| ledger event `hash` | canonical event minus `hash` |
| `args_hash`/`result_hash`/`state_hash` | §5.4 |
| `exposed_schema_hash` | §6.5 |

Span in artifact preimage: `file` package-relative `/`-normalized (contracts),
offsets are byte offsets into the file **as authored**; CRLF file vs LF file
of same text = different artifact hash, same semantic hash. F1 fixture pins
this instead of discovering it in defense.

### 6.5 Exposed-schema hash (daemon hello, MCP tool list)

```text
exposed_schema = { schema:"slop.exposed-schema/1", app:DefId,
  definitions:[{id, kind, params, returns, errors, effects, exposure,
                destructive, mcp_opt_in}] }   // exposed defs only, sorted by id
exposed_schema_hash = sha256(canonical(exposed_schema))
```

Daemon hello compares `semantic_hash` (refuse) + `artifact_hash` (warn)
per §1.3; `exposed_schema_hash` is what MCP/GUI clients cache tool/route
lists against. §3.6's "schema-hash handshake uses artifact_hash of the
exposed schema" is superseded by this definition: artifact hash of a
subset document was never defined, and full-document semantic hash is the
thing that must match for the daemon to be running the client's program.

---

## 7. Effects: `compute`, guards, destructive, legality (amends contracts §1.3, §2.3, §4)

### 7.1 Effect grammar + `compute` scope

```text
Effect = "clock" | "random" | "log" | "env.read" | "process.spawn" | "ui"
       | "time.sleep"
       | "db.read:" DefId | "db.write:" DefId
       | "fs.read:" Scope | "fs.write:" Scope        // Scope: package-relative path prefix, no "..", no absolute
       | "net:" HostScope                             // hostname or "*.domain", no port/path
       | "ai:" Provider                               // ^[a-z][a-z0-9-]*$  e.g. ai:local, ai:anthropic
       | "secrets:" NameScope                         // ^[a-z][a-z0-9_-]*$
       | "compute:" ("local")                         // v1: local only
```

- `compute:local` = deterministic local computation beyond core evaluation
  (the extractive summarizer). It is **not** pure (`effects:[]` is pure),
  not `ai:*` (no model), and carries no authority by itself. `compute:remote`
  / `compute:gpu` do not exist in v1: encountering one = `SLOP-IR-001`
  (unknown enum), not a roadmap diagnostic — effect vocabulary extends only
  by schema bump (contracts §1.3 stands).
- Subsumption: none. `db.write:x` does not imply `db.read:x`; a def that
  reads and writes declares both. Exact-string composition across calls
  (contracts) with the builtin table §9.2 supplying callee effects.
  Prefix matching (`db.write:*`) does not exist in declarations.
- Query legality, completed: query effects ⊆ {`db.read:*`, `clock`, `log`,
  `compute:local`}. A foreign query (seam) is allowed only with
  `compute:local`/`log` grants; seam query with `db.write` grant =
  `SLOP-EFFECT-002`. Pure def with any effect incl. `compute:local` in a
  contract/invariant position: contracts/invariants MUST be effect-free
  except `core.old` (§9.4); a `clock.now` call inside `ensures` =
  `SLOP-EFFECT-001` at load, not a runtime surprise.
- Foreign enforcement honesty: the Python sidecar is **unsandboxed** in the
  slice; it can open files/sockets regardless of `effects_granted`.
  Mitigations that MUST hold: exec without shell, environment allowlist
  (`PATH`, `LANG`, `PYTHONHASHSEED=0`; never daemon token, never `SLOP_*`
  secrets), cwd = app data dir, timeout/kill per contracts §4.1, payload
  caps. `explain`/`verify` output for foreign defs MUST label effects
  `declared-only (sidecar unsandboxed)`. Claiming ctx enforcement over the
  seam is false green R11 in a new costume.

### 7.2 Summarize, corrected

`snippet.summarize`: `effects:["compute:local","log"]` — but `log` requires
the `core.log` builtin call in a body that can log; a foreign body cannot
call core builtins. Rule: `log` in a foreign def means the **daemon** logs
call start/outcome (trace_id, def, seq) — that is the observed `log`
effect. Core defs observe `log` only via `core.log(...)` (§9.2). Contracts
§11.1 `snippet.create` declares `log` with no log call: either add
`core.log` stmt or drop `log` — §10.5 drops it (create's ledger event is
already the audit record; a second log line is noise). Seam
`effects_granted:["compute:local"]` (daemon-side `log` is never granted
to the callee). `ai:local` remains in vocabulary for a future real model,
same-commit relabel rule (§3.9) stands.

### 7.3 Guard definitions (kind that didn't exist)

Contracts `guard?:DefId` references a definition kind absent from the
closed `Definition` union — every guarded def currently dangles.
Amendment **[r2-decision]**:

```text
GuardDef = { kind:"guard", params:[Param],          // subset of guarded def's params, by name+type
             effects:[Effect],                        // ⊆ {db.read:*, clock, log}
             body:Body }                              // returns bool; core only in v1
common fields as all defs; exposure MUST be [] (SLOP-EFFECT-004 otherwise);
tier/tests as usual. Reserved-kinds list unchanged; "guard" joins v1 kinds.
```

Guard false → typed `GuardRefused{def, reason:string}` exit 1 (§3.1);
reason from guard body's optional `core.log`-adjacent string is over-design
for v1: reason = guard def id + guarded def id, deterministic. Guard body
error (CoreError) → diagnostic `SLOP-CONTRACT-001` exit 3 (policy code
crashing is a programmer breach, not a refusal). Guard evaluation order:
after exposure + arg validation + idempotency replay check, before
`requires` (§11 runtime order).

### 7.4 Destructive + MCP opt-in (field that didn't exist)

§3.4/R12 require per-action MCP opt-in for destructive actions; no schema
field carries it, and CrudApp expansion would generate `snippet.delete`
exposed to MCP by the app override alone. Amendment:

```text
ActionDef gains: destructive?:bool        // default false; generated delete/reset = true
                 mcp_opt_in?:bool         // default false
Rule (SLOP-EFFECT-004): destructive && "mcp" ∈ exposure && mcp_opt_in != true
AppDef gains:    mcp_destructive_opt_in:[DefId]   // sorted; expansion sets
                 mcp_opt_in:true on exactly these generated defs; naming a
                 non-destructive or non-generated def = SLOP-PARAM-001
Hand-authored defs set mcp_opt_in on themselves. No CLI flag can set it.
```

SnippetVault therefore declares
`"mcp_destructive_opt_in":["snippet.delete"]` explicitly — the demo shows
the opt-in as data, which is the INV-3 story, instead of the expansion
silently granting it. Exposure legality matrix (validator, `SLOP-EFFECT-004`
unless noted), completing contracts INV-3 fixture:

| Effect / property | gui | tui | cli | mcp | api (reserved) |
|---|---|---|---|---|---|
| `secrets:*` | guard required | guard required | guard required | **refused** (no redaction story v1) | refused |
| `process.spawn`, `fs.write:*` outside data dir | guard required | guard required | allowed | refused | refused |
| `net:*`, `ai:*` (non-local) | allowed | allowed | allowed | guard required | guard required |
| destructive | allowed | allowed | allowed | opt-in (§7.4) | opt-in + guard |
| `compute:local`, `db.*`, `clock`, `log`, `random` | allowed | allowed | allowed | allowed | allowed |

"Guard required" = `guard` field present; guard quality is the author's
problem, presence is the validator's. `env.read` on mcp/api = refused
(ambient authority, INV-3). `ui` effect only on gui/tui-exposed defs;
`ui` + cli-only exposure = `SLOP-EFFECT-004` (dead effect, INV-4 cousin).

### 7.5 Seam transport-error mapping

Foreign def may map transport failure to a declared error:

```text
SeamContract gains: on_transport_error?:TypeName   // ∈ signature.errors, fields ⊆ {message:string}
timeout/crash/protocol failure → if mapped: typed error {name, fields:{message:"seam timeout after 30000ms"}}
                                exit 1; else diagnostic SLOP-SEAM-006/007/003 exit 4.
hello/schema-hash mismatch is never mappable (SLOP-SEAM-004 exit 4):
the callee is not the program the contract describes.
```

`summarize` seam sets `on_transport_error:"SummarizeUnavailable"` — the
declared error in contracts §11.1 finally has a producer. Message strings
are deterministic templates (no OS error text, no paths) so parity traces
compare equal across surfaces.

### 7.6 Secrets across seams/RPC (unchanged rule, completed)

`secret_ref` crosses daemon RPC and seams as `{name}` only; resolution, if
ever, is callee-side from its own environment — slice has no resolver, so a
def requiring a resolved secret value is refused at plan time
(`SLOP-EFFECT-004` hint names this). Secret-typed params still don't exist
(contracts §7 stands).

---

## 8. Expose defaults + conditional parameters (amends contracts §2, §3.1, §7, §11.2/11.6)

### 8.1 Defaults and per-def exposure, exact

- CrudApp `expose` default `["cli","gui"]` (canonical sorted; display order
  gui,cli in prose). Conformance `P1` (§3.7). Manifest params exactly five,
  sorted by path: `expose`, `keymap.profile`, `layout.ratio`,
  `storage.mode`, `theme.accent` (new, §8.3). No `density`.
- Expansion exposure assignment (previously unstated — which defs does the
  `expose` param even touch?):

  | Generated def | exposure |
  |---|---|
  | `{entity}.create/update/list/search` | effective `expose` |
  | `{entity}.delete` | effective `expose`, `destructive:true`, `mcp_opt_in` per §7.4 |
  | `{entity}.view` | effective `expose ∩ {gui,tui}`; **omitted from expansion entirely** if that intersection is empty (not generated-dead) |
  | `{entity}.store`, entity | `[]` always |

- App `expose` is a ceiling over `expands_to` only. Hand-authored defs in
  the package (`snippet.summarize`, all of Counter) declare their own
  exposure; they are not silently capped or widened by the app override.
  `snippet.summarize` exposure at L2 = `["cli","gui","mcp"]`, at L0 adds
  `"tui"` — equal to SnippetVault's effective expose at each rung, so no
  narrowing reason needed. General rule completing §3.4: any def in an app
  package whose exposure is a strict subset of effective app expose MUST
  carry `exposure_note:string` (new optional common field) stating why;
  missing note = `SLOP-SURFACE-001`. Generated narrowing (view, delete-mcp)
  is explained by origin + this table, no note required.
- `explain` output gains per-def exposure (params manifest alone cannot
  show the ceiling story):

```text
ParamManifest gains: exposure:[{def:DefId, surfaces:[Surface],
                                source:"preset"|"hand", note?:string}]  // sorted by def
```

### 8.2 Available surfaces + the L2/TUI contradiction (A12)

Expose legality depends on which adapters the build has — a build context,
not a document property. Contracts §10 "steps 1–9 pure functions of
documents" is therefore false as written. Amendment:

```text
ValidationContext = { available_surfaces:[Surface] }   // from build manifest;
  // L2: [cli,gui,mcp]   L0: [cli,gui,mcp,tui]   api: never in slice
Rule: any def exposure ⊄ available_surfaces → SLOP-SURFACE-001 (exit 2)
      naming def, surface, rung. Same for effective expose param value.
```

Consequence, stated plainly: SnippetVault source with
`expose:["cli","gui","mcp","tui"]` **does not load at L2**. The demo source
at the committed rung overrides `["cli","gui","mcp"]`; adding `"tui"` live
(if TUI lands) is a one-token edit + daemon restart, which is actually a
good demo beat — but the script must not promise the four-surface override
at L2. `api` in expose = same refusal (§3.5 stands). Validation remains
deterministic: pure function of (documents, ValidationContext), and the
context is recorded in verify output so evidence names its rung.

### 8.3 Conditional parameters (dead-by-default fix)

Contracts §7: `dead:true` anywhere refuses expansion. With CrudApp default
`expose:["cli","gui"]` gui exists, but a CLI-only app (`expose:["cli"]`)
omits the view (§8.1), so `layout.ratio`/`keymap.profile`/`theme.accent`
observable targets vanish and every CLI-only app is refused for parameters
it never touched. §3.4's rule was about *overrides*; contracts §7 refuses
*defaults* too. Amendment:

```text
ParamDecl gains: applies_when?:{expose_any:[Surface]}   // crud-app:
  layout.ratio, keymap.profile, theme.accent → {expose_any:["gui","tui"]}
  expose, storage.mode → absent (always apply)
EffectiveParam gains: applicability:"applies"|"inapplicable"
Rules:
  inapplicable + source preset-default → dead:false, observable:[], no refusal
  inapplicable + source app-override|cli → SLOP-PARAM-002 (dead override, §3.4)
  applies + observable target missing/unresolved → dead:true → SLOP-PARAM-002
  perturb-and-observe fixture (§3.1) runs in a context where the param applies
```

`theme.accent`: type string, pattern `^#[0-9a-f]{6}$`, default `"#e5e5e5"`
(OLED grayscale floor, §3.10 GUI), observable
`{def_template:"{entity}.view", field:"theme.accent"}`; `ViewDef` gains
`theme?:{accent:string}` to be that observable target (previously the
parameter §3.7 froze had nowhere to land). `layout.ratio` type tightened:
list of int with `validate` sum=100 **and** length 2 — contracts example
validate checks sum only, so `[100]`/`[50,50,0]` pass; add length check to
the validate Expr (indexing out of range in validate = `SLOP-PARAM-005`,
not CoreError — validate evaluation failure is a parameter failure).
Empty `expose:[]` is legal (all generated defs internal, view omitted,
layout/keymap/theme inapplicable); `gui`/`tui` verbs then refuse
`SLOP-SURFACE-001` at invocation, daemon still serves cli/mcp if exposed —
with `expose:[]` nothing is exposed and action invocation is
`SLOP-SURFACE-002`; the app loads, which is the correct distinction between
"valid program" and "reachable program".

---

## 9. Builtins: `list.take`, `clock.now`, and the registry they join (amends contracts §1.5)

§3.9 adds two builtins by name. The registry they join has no signatures,
no generics, no store-reference type, and the §11.1 `create` body cannot
typecheck (record missing `id`/`created`). Full registry, normative:

### 9.1 Types needed first

```text
SchemaType gains: {kind:"store", of:DefId}        // value = store reference; only as
                                                  // builtin arg / var resolving to a StoreDef
                  {kind:"fn", params:[SchemaType], returns:SchemaType}  // lambda values
Annotation gains: "generated"                     // field produced by store.insert (id)
Type variables: builtin signatures use T; inference from arg types only,
  no user-written generics in v1. Lambda param types inferred from the
  list element type at map/filter call sites; uninferable = SLOP-TYPE-001.
```

### 9.2 Registry (closed; unknown `call.def` not a def = `SLOP-IR-004`)

| Builtin | Signature | Effect | Domain error |
|---|---|---|---|
| `core.old` | `(field) -> T` ensures-only (§9.4) | — | load error elsewhere |
| `core.is_ok` / `core.is_err` | `(result<T,E> \| fallible call) -> bool` | — | type error on non-result |
| `core.log` | `(string) -> unit` | `log` | — |
| `string.trim` | `(string) -> string` (Unicode whitespace) | — | — |
| `string.len` | `(string) -> int` Unicode scalar count | — | — |
| `string.contains` | `(string, string) -> bool`; `contains(s,"")==true` | — | — |
| `list.len` | `(list<T>) -> int` | — | — |
| `list.take` | `(list<T>, int) -> list<T>` | — | n<0 → CoreError{kind:"range"}; n≥len → whole list |
| `list.map` | `(list<T>, fn(T)->U) -> list<U>` | lambda's effects | propagates |
| `list.filter` | `(list<T>, fn(T)->bool) -> list<T>` | lambda's effects | propagates |
| `list.contains` | `(list<T>, T) -> bool` structural eq | — | — |
| `clock.now` | `() -> datetime` | `clock` | — |
| `store.insert` | `(store<E>, record<E minus generated>) -> id<E>` | `db.write:<store>` | constraint → ValidationError |
| `store.update` | `(store<E>, id<E>, record<E>) -> unit` | `db.write:<store>` | missing id → CoreError{kind:"not_found"} |
| `store.delete` | `(store<E>, id<E>) -> bool` (false = was absent) | `db.write:<store>` | — |
| `store.get` | `(store<E>, id<E>) -> optional<record<E>>` | `db.read:<store>` | — |
| `store.query` | `(store<E>, fn(record<E>)->bool) -> list<record<E>>` | `db.read:<store>` + lambda's | propagates |

- `binop contains` restricted to `(string,string)`; list membership is
  `list.contains`. Contracts §1.5 left operand types open — two lanes would
  split on this. `index` on list out of range / map missing key =
  CoreError{kind:"index"}; on string = scalar indexing (§1.5 stands).
- `store.query` order: **insertion order** (ledger seq of insert; update
  does not move; delete removes; re-insert is new). No sort builtin in v1
  (§3.9); search = `list.take(store.query(...), 50)` and the QueryDef
  contract states `list.len(result) <= 50`. Claiming sorted/relevance
  search without a sort builtin + stability semantics = loss entry
  `kind:"semantics"` or silence; silence is the bug.
- `clock.now`: UTC, millisecond precision (§6.3 format). Real daemon:
  system clock, no monotonicity guarantee — ledger `seq` is the ordering
  authority, `created` ties are expected and break by insertion order.
  Trace harness: `harness` gains `clock_value:datetime` (fixed instant,
  recorded in the trace); every `clock.now` in a case returns it. Seeded
  ids: harness insert ids are `id-000001…` per entity in execution order;
  real daemon ids are UUIDv4 strings. `id<E>` value = string (contracts).
- Builtin effect composition: `store.*` effect names the store def id from
  the arg's type (`store<snippet>` arg var `snippet.store` → effect
  `db.write:snippet.store`); caller missing it = `SLOP-EFFECT-001`.
  This is the static composition check §3.8 claims — now it has a table
  to check against. Effects with no builtin producer (`random`, `env.read`,
  `process.spawn`, `net:*`, `fs:*`, `ai:*`, `secrets:*`, `ui`, `time.sleep`)
  are foreign/native-declared only in v1; a core body declaring `random`
  with no call producing it = observed⊂declared still passes, but
  `explain` SHOULD flag declared-but-unproducible effects — dead effects
  are INV-4's cousin and the demo should not ship one.

### 9.3 CoreError

```text
CoreError = {name:"CoreError", fields:{kind:string, message:string}}
kind ∈ "range"|"index"|"not_found"|"div_zero"|"overflow"   // closed v1
```

Reserved name (§2); auto-allowed on every def, never declared. Division/
modulo by zero and int overflow (contracts §1.5 "typed error") are
CoreError — previously the typed error had no name, so parity traces could
not compare it. Exit 1, no ledger event, txn rolled back if mid-action.

### 9.4 Contracts/tests purity + call-result typing

- `requires`/`ensures`/`invariant` Expr: pure builtins + `core.old`
  (ensures only, arg = field var of the entity/param) only. `core.old`
  anywhere else = `SLOP-TYPE-001` at load.
- Calling a fallible def in Expr yields internal `result<T,E>`; using it
  where `T` is expected without `match`/`is_ok` narrowing =
  `SLOP-TYPE-001`. §11.1 test body (`core.is_err(snippet.create(...))`)
  typechecks under exactly this rule. Tests run each in a fresh isolated
  store (seeded ids/clock), effects of called defs do not join the tested
  def's row, test failure = `SLOP-VERIFY-003` exit 5 with seed+case.
- Recursion: call-graph cycle requires `contracts.terminates:string`
  (new optional Contract field, human argument) on every def in the cycle;
  missing = `SLOP-TYPE-001`. No termination proof claimed — declared,
  like foreign effects.
- Lambda captures: immutable vars only (contracts); capturing a store
  reference in a lambda passed to `store.query` = `SLOP-TYPE-001`
  (predicate must be row-local; otherwise query order/effects are lies).

---

## 10. Worked examples (normative shapes; hashes are placeholders)

### 10.1 CLI success — `slop snippet_vault snippet.create --json …`

```json
{"ok":true,"value":"3f9c…-uuid",
 "meta":{"semantic_hash":"sha256:2222…","artifact_hash":"sha256:0000…",
         "trace_id":"tr-01J…","ledger_event":{"seq":41,"hash":"sha256:9ab1…"}}}
```
Exit 0. Query (`snippet.search`): same shape, `ledger_event:null`,
`value` = list of records, length ≤ 50, insertion order.

### 10.2 Typed failure — empty title (constraint, §3.1)

```json
{"ok":false,"error":{"name":"ValidationError",
  "fields":{"field":"title","message":"len 1..200 violated"}},
 "meta":{"semantic_hash":"sha256:2222…","artifact_hash":"sha256:0000…",
         "trace_id":"tr-01J…","ledger_event":null}}
```
Exit 1, identical body via GUI `/rpc` (HTTP 200) and MCP (`isError:true`).
Guard refusal: `error.name:"GuardRefused"`. Summarize seam timeout:
`error.name:"SummarizeUnavailable"` (§7.5). None of these is a diagnostic.

### 10.3 Diagnostic failure — `counter.inc by=-1` with `requires by>0`

```json
{"ok":false,"diagnostics":[{"schema":"slop.diagnostic/1",
  "code":"SLOP-CONTRACT-001","severity":"error","def":"counter.inc",
  "message":"counter.inc requires by > 0, got by = -1",
  "hint":"declare a guard or constraint for a typed refusal (exit 1)"}],
 "meta":{"semantic_hash":"sha256:…","artifact_hash":"sha256:…",
         "trace_id":"tr-…","ledger_event":null}}
```
Exit 3. Daemon hash mismatch: `SLOP-DAEMON-001`, exit 4, message names
client semantic hash, daemon semantic hash, and `slop counter stop`.

### 10.4 Ledger event — `snippet.create` (delta + idempotency + hashes)

```json
{"schema":"slop.ledger-event/1","seq":41,"prev_hash":"sha256:77aa…",
 "hash":"sha256:9ab1…","def":"snippet.create","surface":"cli",
 "actor":{"kind":"human","id":"local"},"trace_id":"tr-01J…",
 "idempotency_key":"gui-submit-8f3","semantic_hash":"sha256:2222…",
 "artifact_hash":"sha256:0000…","args_hash":"sha256:c41d…",
 "result_hash":"sha256:5e02…","effects":["clock","db.write:snippet.store"],
 "delta":[{"store":"snippet.store","entity":"snippet","op":"insert",
   "id":"3f9c…-uuid",
   "after":{"id":"3f9c…-uuid","title":"slugify","lang":"Python",
            "code":"def slugify(s): …","created":"2026-12-27T22:14:03.120Z"}}]}
```
Retry with same key+args → §10.1 envelope with `idempotent_replay:true`,
same seq 41, no seq 42. Same key, different title → `SLOP-STORE-005` exit 1.

### 10.5 Corrected `snippet.create` (contracts §11.1 patch)

`effects:["clock","db.write:snippet.store"]` (no `log`, §7.2; `clock`
added per §3.9). Body record gains `created`:
`{"name":"created","value":{"kind":"call","def":"clock.now","args":[]}}`;
`id` field annotation `["primary","generated"]`, omitted from insert
record (§9.2). `snippet.search` body:
`return list.take(store.query(snippet.store, λs. string.contains(s.title,q)
|| string.contains(s.code,q)), 50)` — case-sensitive, empty `q` matches
all, insertion order; contract `ensures list.len(result) <= 50`.
`snippet.summarize`: effects `["compute:local","log"]`, exposure L2
`["cli","gui","mcp"]`; seam `effects_granted:["compute:local"]`,
`on_transport_error:"SummarizeUnavailable"`. AppDef overrides L2:
`{"expose":["cli","gui","mcp"],"layout.ratio":[35,65]}`,
`mcp_destructive_opt_in:["snippet.delete"]`.

### 10.6 Contracts §11 examples invalid under §3 + this file (patch list)

§11.1: `content_hash`→`artifact_hash`; create effects/body per §10.5;
summarize `ai:local`→`compute:local`, exposure per rung; AppDef per §10.5.
§11.2: conformance P2→P1; expose default `["cli","gui"]`; add
`theme.accent` param + `applies_when` on layout/keymap/theme; layout
validate length check. §11.3: `effects_granted:["compute:local"]`, add
`on_transport_error`. §11.4: entry gains `"kind":"construct"`.
§11.5: harness gains `clock_value`; verdict derivation unchanged.
§11.6: expose default/effective per §8; add `theme.accent` row +
`applicability` per row + top-level `exposure` list. §11.7: stands
(requires case), envelope gains `meta` per §10.3.

---

## 11. Validation order (replaces contracts §10)

Pure phases are pure functions of (documents, ValidationContext §8.2).
First failing phase stops; diagnostics collected within a phase only (§2).

```text
 0. Resolve app selector (§1.1) + ValidationContext from build manifest.
 1. Parse JSON (duplicate keys / lone surrogates / number-token preserving,
    §6.3); check schema values.                        SLOP-IR-001/CLI-001
 2. Schema-validate: required, closed enums (incl. loss kind, effect
    grammar §7.1, compute scope), formats, additionalProperties:false,
    conditional rules (§3/§4 contracts + §7.4/§8.3 here).
 3. Recompute hashes per preimage table §6.4; check derived ids §4.4.
                                                        SLOP-IR-002/LOSS-003
 4. Reference integrity: defs/types/fields/state/seam/guard/source/
    builtin registry §9.2; uniqueness (ids, paths, chords, fields,
    reserved error names, _idempotency_key param).     SLOP-IR-004/005
 5. Typecheck: params/defaults/overrides/body/contracts/tests, builtin
    signatures + generics inference, fallible-call narrowing, recursion
    terminates, lambda capture rules, decimal/datetime/int64 ranges.
                                                        SLOP-TYPE-*
 6. Effects: builtin-table composition, query subset, contract purity,
    seam grants ⊆ def, foreign no-db.write, exposure legality matrix
    §7.4, destructive/mcp opt-in, guard shape.         SLOP-EFFECT-*
 7. Parameters: override paths, values+validate, expansion deterministic,
    conditional applicability §8.3, manifest completeness, dead params,
    expose ⊆ available_surfaces, exposure notes §8.1.  SLOP-PARAM-*/SURFACE-001
 8. Presets: conformance gate, mapping provenance, conflicts.
                                                        SLOP-PRESET-*
 9. Transform: planner cost comparability §4.2, loss derivation incl.
    kind/shim/alternative rules, refusal leaves no partial artifact.
                                                        SLOP-LOSS-*
10. Daemon runtime, per call, in order: hello auth → semantic-hash check
    → exposure (hello-bound surface) → arg type validation (strict JSON
    types; CLI flag parsing per schema, no coercion of "2"/2.5) →
    constraint validation (typed) → idempotency replay/conflict →
    guard (typed) → requires (diagnostic) → body/seam (timeout, cancel,
    transport mapping §7.5) → ensures/invariants → observed-effects ⊆
    declared → single txn {store writes + ledger event + idempotency
    record} → envelope.                                §3 taxonomy
11. Ledger verify/rebuild: chain, gapless seq, supersede targets,
    schema-transition coverage, optional head anchor.  SLOP-STORE-001/006
12. Verify: V0 = phases 1–9; V1 = isolated-store tests (seeded, counts
    real); V2 = front-door traces (envelope/MCP/GUI bodies compared,
    error kind + exit class asserted, §3.8). Tier-stamped output only.
```

Runtime arg-validation order note for the parity harness: type mismatch
(exit 2) is checked before constraint (exit 1) before guard (exit 1)
before requires (exit 3) on **every** surface, so a call violating two
rules refuses identically everywhere — otherwise front-door traces diverge
on error kind while each surface is locally "correct".

---

## 12. Tests / fixtures (normative names; add to contracts §9 fixture set)

| Fixture | Setup | Expected |
|---|---|---|
| `daemon-autostart-race` | two CLI calls, no daemon, same instant | one daemon, both calls succeed, one `daemon.lock` owner, ledger gapless |
| `daemon-stale-lock` | kill -9 daemon, leave lock+json | next call takes over (pid dead + connect fails); pid-alive variant → `SLOP-DAEMON-004` |
| `daemon-hash-mismatch` | edit body, call without stop | `SLOP-DAEMON-001` exit 4, both hashes named; comment-only edit → warning `SLOP-DAEMON-005`, call succeeds |
| `daemon-surface-spoof` | hello as mcp, call with `surface:"cli"` field; call delete without opt-in | `SLOP-DAEMON-003`; `SLOP-EFFECT-004` at load / `SLOP-SURFACE-002` if unexposed |
| `gui-csrf` | POST /rpc cross-Origin; wrong Host; no session header | 400 diagnostic each; same-origin with header succeeds |
| `envelope-typed-vs-diagnostic` | empty title; inc(-1) requires; guard false | exit 1 typed / exit 3 diagnostic / exit 1 GuardRefused; bodies per §10.2–10.3 on cli+gui+mcp |
| `envelope-stdout-purity` | `--json` call that auto-starts daemon | stdout is exactly one envelope line; notices on stderr |
| `loss-kind-unknown` | entry kind `"vibes"` | `SLOP-LOSS-003` exit 2 |
| `loss-cost-derivation` | §4.3 bridged vs seam reports; composed A→B→C reusing one shim | costs `[0,1,1,0]`, `[0,2,0,1]`; composed shim_count counts distinct once |
| `loss-coverage-guard` | planner compares reports with different def sets; `definitions:[]` | `SLOP-LOSS-003` both |
| `loss-id-recompute` | §11.4 report with real hashes | id prefix matches recomputed hash (preimage excludes id) |
| `loss-drop-refused` | refused entry, alternative kind drop | `SLOP-LOSS-004` exit 2 |
| `ledger-rebuild` | create/update/delete/summarize sequence, wipe store, rebuild | state_hash equal; summarize event delta `[]`; query appended nothing |
| `ledger-idempotent-replay` | same key+args twice; same key diff args; replay via unexposed surface | one event, replay flag; `SLOP-STORE-005` exit 1; `SLOP-SURFACE-002` |
| `ledger-truncation-anchor` | delete tail event, verify with/without `--expect-head` | with anchor: `SLOP-STORE-001`; without: passes, limitation documented |
| `ledger-schema-transition` | events under two semantic hashes, no migration report | rebuild `SLOP-STORE-006` exit 2 |
| `hash-int64-boundary` | lit 9007199254740993 (2^53+1), int64 max, max+1 | exact round-trip + hash stable; max+1 `SLOP-TYPE-001` |
| `hash-canonical-traps` | duplicate keys, lone surrogate, NFD vs NFC Czech, non-BMP key sort, `1.0` float lit, decimal `"1.5"` scale 2 | IR-001, IR-001, hashes differ, codepoint order, canonical `1`, canonical `"1.50"` |
| `hash-semantic-scope` | span-only edit; preset-layer re-expansion; AppDef vs hand-authored equivalent; test added | semantic stable/artifact changes; semantic stable; document semantic differs (AppDef), expanded defs equal; semantic changes |
| `effects-compute` | summarize `compute:local`; `compute:remote`; query with compute; clock in ensures | loads; `SLOP-IR-001`; loads; `SLOP-EFFECT-001` |
| `effects-legality-matrix` | secrets→mcp; spawn→mcp; delete→mcp without opt-in; with AppDef opt-in | `SLOP-EFFECT-004` ×3; loads, explain shows opt-in |
| `guard-def` | guard false; guard crashes; guard exposed | GuardRefused exit 1; `SLOP-CONTRACT-001` exit 3; `SLOP-EFFECT-004` |
| `seam-transport-mapping` | sidecar sleeps past timeout, with/without `on_transport_error` | SummarizeUnavailable exit 1; `SLOP-SEAM-006` exit 4 |
| `expose-l2-tui` | SnippetVault override incl. tui, context L2 vs L0 | L2 `SLOP-SURFACE-001`; L0 loads |
| `expose-cli-only-params` | CrudApp `expose:["cli"]`, no layout override; then with layout override | loads, layout inapplicable, view omitted; override → `SLOP-PARAM-002` |
| `expose-default-observable` | default CrudApp vs SnippetVault override | default `[cli,gui]`, override widening visible in explain `exposure` list |
| `builtin-list-take` | take 50 of 51 insertion-ordered; take -1; take 0; take >len | first 50 in order; CoreError range exit 1; `[]`; whole list |
| `builtin-clock-now` | create under fixed harness clock; two creates same ms | `created` = clock_value; order by seq/insertion, search stable |
| `builtin-store-typing` | insert record with generated id present; update missing id; query lambda capturing store | `SLOP-TYPE-001`; CoreError not_found; `SLOP-TYPE-001` |
| `search-semantics` | empty q; case-differing q; 51 matches | all (≤50); no match (case-sensitive); exactly 50, oldest first |

Existing contracts §9 fixtures stand, with two updates: INV-2 fixture
`expand --undo` removed from slice acceptance (§3.10; diff only), INV-8
fixture asserts exit class + error kind per surface, not just refusal.

---

## 13. What this file does not decide (Patrik / later schema bump)

- Actor authentication beyond local-token trust (§1.4): multi-user/auth is
  out of slice; if the demo claims more, that claim needs its own ADR.
- Concurrent (non-FIFO) daemon execution, offline outbox, sync: brainless
  phase, protocol bump.
- Waivers / `drop` alternative / runtime cost weight: schema bump (§4).
- `compute:remote|gpu`, resolved secrets, sandboxed sidecars: vocabulary
  bump with enforcement story, not a flag.
- Whether `meta` keeps both hashes or collapses to `semantic_hash` (§2):
  cosmetic, decide at ratification, freeze before scaffold.

Bottom line: §3's resolutions are directionally complete but were not yet
implementable contracts — daemon wire/lifecycle, typed-error envelope,
refusal taxonomy, loss kind/cost derivation, ledger delta/idempotency,
hash preimages/canonicalization, guard/destructive fields, conditional
expose liveness, and builtin signatures were each a place where two lanes
would have built two different systems and discovered it at integration.
With §§1–12 applied to contracts in block 0, the remaining unknowns are
the spike-shaped ones (PGlite/MCP/Bun behavior, F1/F9 evidence), not
spec-shaped ones.

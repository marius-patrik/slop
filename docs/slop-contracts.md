# slop contracts — exact schemas (pre-build, 2026-12-27)

Status: **contract only. Nothing built, nothing authorized.**
Sources: `slop-vertical-slice-plan-2026-12-27.md` (scope),
`forge-improved-design-2026-12-27.md` (INV-1..10, tiers, presets),
`framework-universal-transpiler-design-2026-12-27.md` (T0/T1/T2, §7A presets,
seams, loss reports), `ir-evidence-schema-spec-2026-12-27-1446.md`
(canonical IR, hash, evidence).
Scope = vertical slice only: DSL subset, `CrudApp<T>`, GUI/CLI/TUI/MCP,
Python lift → TS/Python emit, one Python sidecar seam, eject.
Anything outside this file's closed enums is refused, never approximated.
Where sources left a choice open, this file decides it for slice v1 and
marks it **[v1-decision]**; changing it later = schema version bump.

## 0. Conventions (normative for every schema below)

### 0.1 Documents and versions

| Document | `schema` value | § |
|---|---|---|
| L1 IR | `slop.ir/1` | 2 |
| Preset manifest | `slop.preset/1` | 3 |
| Seam contract (+ wire messages) | `slop.seam/1` | 4 |
| Loss report | `slop.loss/1` | 5 |
| Differential trace | `slop.trace/1` | 6 |
| Effective parameter manifest | `slop.params/1` | 7 |
| Diagnostic | `slop.diagnostic/1` | 8 |

- Every document is one JSON object with `schema` as above. Unknown
  `schema` value, unknown field, unknown enum value = refusal
  (`SLOP-IR-001` / area equivalent). No silent ignoring, anywhere.
- `additionalProperties: false` on every object in every schema.
  Optional fields are **absent**, never `null`, except where a field is
  explicitly typed `… | null` below.
- Field order in files is irrelevant; canonical form (§0.3) sorts keys.
- Arrays whose order is semantic say so; all other arrays are sorted by
  their stated key before hashing, and a validator rejects unsorted
  input in canonical files (`slop ir json` output) but accepts and
  normalizes in hand-authored input.

### 0.2 Primitive formats

| Name | Format |
|---|---|
| `DefId` | `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$` — package-qualified, never a path |
| `TypeName` | `^[A-Z][A-Za-z0-9]*$` |
| `ParamPath` | `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$` |
| `PresetId` | `^[a-z][a-z0-9_-]*/[a-z][a-z0-9_-]*$` e.g. `slop/crud-app` |
| `SemVer` | `^\d+\.\d+\.\d+$` (no pre-release in v1) |
| `Hash` | `^sha256:[0-9a-f]{64}$` |
| `Effect` | §1.3 |
| `Span` | `{file, start:{line,col,offset}, end:{line,col,offset}}`, 1-based line/col, 0-based byte offset, `file` package-relative `/`-normalized |
| `DurationMs` | integer ≥ 0 |
| `Percent` | integer 0..100 |

- IDs are stable across file moves/renames of files. Renaming a
  definition = new `DefId` + migration, never silent identity change.
- No timestamps, hostnames, absolute paths, usernames, or secret values
  in any contract document. Time enters only via declared `clock`
  effect at runtime and is recorded in ledger/trace, not in L1.

### 0.3 Canonical JSON + hashing **[superseded — substrate/1 C1]**

> Superseded 2026-12-28 by r2 amendments §6 as adopted into
> substrate annex C1 (`substrate-annex-substrate1-2026-12-28.md`):
> explicit preimage table (generic `*_hash` removal below is
> **deleted**, it strips `origin.preset.hash`), `semantic_hash`
> removes whole `origin`, L1 `content_hash` renamed
> `artifact_hash`, canonical rules completed (code-point key sort,
> no normalization, ECMAScript float form, int64 exact, duplicate
> keys/lone surrogates refused). Text below is historical only;
> fixture corpus `substrate-canonical-fixture-corpus-2026-12-28.json`
> pins the current rules.

Canonical bytes of a value: UTF-8, object keys sorted by Unicode code
point, no insignificant whitespace, strings JSON-escaped minimally
(`"`, `\`, control chars as `\u00XX` except `\n \r \t`), integers in
plain decimal, non-integer numbers in shortest round-trip decimal,
`-0` → `0`, `NaN`/`Infinity` forbidden everywhere, arrays in stated
order, one trailing `\n` when written to a file (excluded from hash).

- `content_hash` = `sha256:` + hex(sha256(canonical bytes of document
  with every `*_hash` field removed)).
- `semantic_hash` (L1 only) = same, additionally removing every
  `origin.span`. Moving code without changing meaning keeps
  `semantic_hash`; any semantic edit changes it. DSL view ≡ JSON view
  means: parse(print(L1)) has equal `semantic_hash` (INV-2).
- Hash fields are never self-referential and never trusted on read:
  recompute and compare; mismatch = `SLOP-IR-002`, document rejected.

### 0.4 Cross-reference rule

JSON Schema cannot express reference integrity; §10 lists the checks a
validator must run after schema validation. A document passing schema
but failing §10 is invalid, with the §8 code named there.

## 1. Shared types

### 1.1 `SchemaType` (discriminated by `kind`, closed)

```text
{kind:"unit"} {kind:"bool"} {kind:"int", bits?:32|64}        // default 64, checked overflow
{kind:"float", bits?:32|64}                                   // default 64, IEEE-754
{kind:"decimal", precision:int>0, scale:int>=0}
{kind:"string"} {kind:"text"}                                 // text = multiline string
{kind:"date"} {kind:"datetime"} {kind:"duration"} {kind:"bytes"}
{kind:"enum", name:TypeName, values:[string]+}                // values unique, order semantic
{kind:"list", of:SchemaType}
{kind:"map", key:SchemaType, value:SchemaType}                // key: string|int|enum only
{kind:"optional", of:SchemaType}
{kind:"result", ok:SchemaType, err:SchemaType}
{kind:"record", fields:[Field]}                               // §1.2, order semantic
{kind:"ref", name:TypeName}                                   // entity or named schema
{kind:"id", of:DefId}                                         // identity of an entity def
{kind:"secret_ref"}                                           // name only, value never in IR
{kind:"blob_ref"}                                             // content-addressed, Hash inside value
```

Constraints attach to a field/param, not inside `SchemaType` (§1.2),
except enum values. Type equality is structural after resolving `ref`.

### 1.2 `Field` / `Param`

```text
Field = { name:string, type:SchemaType,
          constraints?: Constraints, annotations?: [Annotation] }
Param = Field + { default?: Value }        // default must typecheck + satisfy constraints
Constraints = { len?:[int,int], range?:[number,number], pattern?:string,
                unique?:bool, index?:bool }   // len/range inclusive, min<=max
Annotation  = "primary"|"multiline"|"index"   // @len/@default lower into constraints/default
```

`Value` = JSON value conforming to the declared `SchemaType`:
`datetime` = RFC 3339 UTC string, `date` = `YYYY-MM-DD`,
`duration` = integer milliseconds, `bytes`/`blob_ref` =
`{hash:Hash, bytes:int}`, `secret_ref` = `{name:string}` (name only),
`id` = string, `enum` = one of `values`, `optional` absent-field or
value (never `null` inside records; `null` only as a whole argument
value for an `optional` param). **[v1-decision]**

### 1.3 `Effect` (closed vocabulary, extensible only by schema bump)

```text
"db.read:<store-def-id>"  "db.write:<store-def-id>"
"fs.read:<path-scope>"    "fs.write:<path-scope>"
"net:<host-scope>"        "ai:<provider-scope>"   "secrets:<name-scope>"
"clock" "random" "log" "env.read" "process.spawn" "ui" "time.sleep"
```

Pure = `effects: []`. Query effects ⊆ {`db.read:*`, `clock`, `log`}.
Effect rows compose across calls; a caller missing a callee's effect
(after seam attenuation, §4) = `SLOP-EFFECT-001`.

### 1.4 `Origin` (provenance, on every definition and generated node)

```text
Origin = { preset?: PresetRef, layer: int>=0, span?: Span,
           parameter?: ParamPath }
PresetRef = { id:PresetId, version:SemVer, hash:Hash }
```

`layer 0` = hand-authored. `layer > 0` requires `preset`. `parameter`
names the preset parameter that caused this node, when one did —
this is what makes expansion reversible and blame-able (INV-2/4).

### 1.5 `Expr` — T0 core calculus (discriminated by `kind`, closed)

```text
{kind:"lit", value:Value, type:SchemaType}
{kind:"var", name:string}
{kind:"field", of:Expr, name:string}
{kind:"index", of:Expr, at:Expr}
{kind:"call", def:DefId, args:[Expr]}              // order semantic
{kind:"binop", op:BinOp, left:Expr, right:Expr}
{kind:"unop", op:"neg"|"not", of:Expr}
{kind:"if", cond:Expr, then:Expr, else:Expr}
{kind:"match", of:Expr, arms:[{pattern:Pattern, body:Expr}]}
{kind:"list", items:[Expr]}
{kind:"record", type?:TypeName, fields:[{name, value:Expr}]}
{kind:"lambda", params:[Param], body:Expr}         // immutable captures only
{kind:"let", name:string, value:Expr, body:Expr}
Pattern = {kind:"lit",value} | {kind:"var",name} | {kind:"wildcard"}
        | {kind:"variant", name:string, bind?:string}
BinOp = "add"|"sub"|"mul"|"div"|"mod"|"eq"|"ne"|"lt"|"le"|"gt"|"ge"
      | "and"|"or"|"concat"|"contains"
```

Semantics fixed by IR, not by source language: `div`/`mod` on ints =
truncating toward zero, division by zero = typed error, int overflow
= typed error (never wrap, never bigint-promote), string `contains`/
indexing = Unicode scalar values, `eq` structural, `and`/`or`
short-circuit. A source language differing here (e.g. Python floor
division) must lower with explicit conversion nodes or be refused —
that decision is recorded in the loss report (§5), never assumed.

Builtin call targets (closed v1 registry, not definitions; reference
check §10 resolves against this list): `core.old`, `core.is_err`,
`core.is_ok`, `string.trim`, `string.len`, `string.contains`,
`list.map`, `list.filter`, `list.len`, `store.insert`, `store.update`,
`store.delete`, `store.get`, `store.query`. Any other `call.def`
must resolve to a definition in the document set.

`Stmt` (action/query bodies): `{kind:"let",name,value:Expr}` |
`{kind:"expr",value:Expr}` | `{kind:"return",value:Expr}` |
`{kind:"if",cond,then:[Stmt],else:[Stmt]}`. No loops in v1 core:
iteration = `call` to a builtin (`list.map`, `list.filter`,
`store.query`, …) or recursion with a `terminates` contract note.

### 1.6 `Contract`, `TestDef`

```text
Contract = { requires?: Expr, ensures?: Expr, invariant?: Expr }
  // ensures may reference var "result" and call old(<field>) as
  // {kind:"call", def:"core.old", args:[{kind:"var",name:"<field>"}]}
TestDef  = { name:string, kind:"example"|"property",
             body:Expr,                              // example: must eval true
             forall?:[Param], seed?:int, cases?:int } // property only; cases default 1000
```

Contracts are `Expr`, never strings, in L1. DSL strings are sugar the
parser lowers; unparseable contract = `SLOP-PARSE-003`, not stored raw.

## 2. L1 IR — `slop.ir/1`

```text
IrDocument = {
  schema:"slop.ir/1",
  package: string,                       // ^[a-z][a-z0-9_-]*$
  definitions: [Definition],             // sorted by id, ids unique
  content_hash: Hash, semantic_hash: Hash
}
Definition = EntityDef | StoreDef | ActionDef | QueryDef | ViewDef | AppDef
```

Common fields on every definition (all required unless `?`):

```text
{ id:DefId, kind:string, name:string, origin:Origin,
  tier: { [target:string]: "T0"|"T1"|"T2" },   // per backend/preset id; absent target = unplanned
  exposure: [Surface],                          // sorted, unique; [] = internal only
  tests: [TestDef] }                            // may be []
Surface = "gui"|"tui"|"cli"|"mcp"|"api"        // slice builds gui/tui/cli/mcp; api reserved
```

### 2.1 `EntityDef`

```text
{ kind:"entity", fields:[Field], invariants:[Expr] }   // field order semantic
```
Exactly one field carries annotation `"primary"` or the entity gets a
generated `id: id<self>` field at expansion (recorded in origin).
Invariants must be pure `Expr` over field names; enforced on every
write path on every surface (INV-8).

### 2.2 `StoreDef`

```text
{ kind:"store", entity:DefId, mode:"postgres"|"embedded"|"brainless",
  fallback?: "file-ledger" }   // fallback labelled non-canonical wherever shown
```
Slice: `embedded` (PGlite) canonical, `file-ledger` fallback only.
`postgres`/`brainless` parse but refuse at build (`SLOP-STORE-002`)
until their phase. SQLite is never a `mode` (export only, INV-7).

### 2.3 `ActionDef` / `QueryDef`

```text
{ kind:"action"|"query",
  params:[Param], returns:SchemaType,
  errors:[{name:TypeName, fields:[Field]}],     // typed errors; [] = infallible
  effects:[Effect],                              // sorted, unique; required, [] = pure
  guard?: DefId,                                 // guard def; absent = no guard (explicit)
  contracts:Contract,                            // required, may be {}
  idempotent?: bool,                             // action only; default false
  body: Body }
Body = {kind:"core", stmts:[Stmt]}
     | {kind:"native", preset:PresetRef, ref:string}        // T2, stays home
     | {kind:"foreign", seam:DefId}                          // §4 seam contract id
```

`returns` of a fallible def is the success type; failure is one of
`errors`. (DSL `Result<T,E>` lowers to `returns:T, errors:[E]`.)
Query with a write effect = `SLOP-EFFECT-002`. Action/query with
`exposure` containing a surface but undeclared effects = impossible:
`effects` is required, inference only checks it.

### 2.4 `ViewDef` (semantic, renderer-free)

```text
{ kind:"view", state:[Field], layout:ViewNode, keymap:[KeyBinding] }
ViewNode = {kind:"split", ratio:[Percent,Percent], children:[ViewNode,ViewNode]}
         | {kind:"list", source:DefId, row:[string], on_select?:string}
         | {kind:"form", of:DefId, fields:[string]}
         | {kind:"text", bind:string} | {kind:"field", name:string, editor?:bool}
KeyBinding = { chord:string, action:DefId }   // duplicate chord = SLOP-PARAM-004
```
`row`/`fields` name entity fields; `source` must be a query;
`on_select` names a `state` field. Degradation per surface is declared
by the surface adapter and reported via loss report, never silent.

### 2.5 `AppDef`

```text
{ kind:"app", preset:PresetRef, type_args:{[string]:DefId},
  overrides:{[ParamPath]:Value}, expands_to:[DefId] }
```
`expands_to` is the full, sorted list of definition ids the preset
expansion produced; every one carries `origin.preset` = this preset.
Unknown override path = `SLOP-PARAM-001`; dead override =
`SLOP-PARAM-002` (INV-4). Expansion is a pure function of
(preset manifest, type_args, overrides): same inputs → byte-identical
definitions (modulo `origin.span`).

Reserved kinds (`primitive|adapter|job|event|workflow|component`) are
**not** in v1: encountering one = `SLOP-IR-003`, with the roadmap phase
named in the diagnostic. No partial acceptance.

## 3. Preset manifest — `slop.preset/1`

One schema for app presets (`slop/crud-app`), language presets
(`slop/python`, `slop/typescript`, `slop/slop-dsl`), and later
surface/keymap/theme presets. A preset is data; the kernel knows only
this schema + mapping engine + seams + evidence (INV-9).

```text
PresetManifest = {
  schema:"slop.preset/1",
  id:PresetId, version:SemVer,
  kind:"app"|"language"|"surface"|"keymap"|"theme",
  conformance:"P0"|"P1"|"P2"|"P3",
  extends:[PresetRef], mixins:[PresetRef],        // sorted by id
  identity?: { extensions:[string], shebang:[string],
               lsp?:{command:string, pin:string} },        // language only
  params:[ParamDecl],                              // sorted by path; §3.1
  expands_to:[ExpandRule],                         // app only; §3.2
  node_map:[NodeMapEntry],                         // language only; §3.3
  semantics?: Semantics,                           // language: required
  type_map:[{source:string, target:SchemaType|"ref", tier:Tier, note?:string}],
  effect_map:[{pattern:string, effect:Effect|"declared-only"}],
  idioms?: { naming:"snake_case"|"camelCase"|"PascalCase",
             error_style:"result"|"exceptions"|"typed",
             templates:{[string]:string} },        // language only
  seams:["c-abi"|"wasm-component"|"sidecar"|"service"|"container"],
  invariants:[string],                             // human-readable, each backed by a TestDef or fixture
  corpus:{ fixtures:[string], counter_fixtures:[string] },  // package-relative paths
  hooks?:[{name:string, wasm:Hash, inputs:[string], outputs:[string]}],
  content_hash:Hash
}
Tier = "T0"|"T1"|"T2"
```

Conditional rules (validator-enforced, `SLOP-PRESET-001`):
`kind:"language"` ⇒ `semantics` present, `node_map` non-empty,
`expands_to` absent-or-empty. `kind:"app"` ⇒ `expands_to` non-empty,
`semantics`/`identity` absent, `node_map`/`type_map`/`effect_map`
empty. `conformance:"P0"` ⇒ planner
may parse + stitch T2 only; `P1` ⇒ lower T0 + loss reports; `P2` ⇒
emit source; `P3` ⇒ migration/eject. Claiming a level without corpus
fixtures passing = preset invalid, not downgraded silently.

### 3.1 `ParamDecl` (declared parameter — the preset's knobs)

```text
ParamDecl = { path:ParamPath, type:SchemaType, default:Value,
              validate?:Expr,                        // pure predicate over var "value"
              observable:[Observable],               // non-empty, else SLOP-PARAM-002 at preset load
              doc:string }
Observable = { def_template:string, field:string }  // e.g. {def_template:"{entity}.view", field:"layout.ratio"}
```

Every declared parameter names where its effect is observable. A
parameter with empty `observable`, or whose observable targets do not
exist after expansion, is a dead parameter = error (INV-4), caught at
preset load and again per-app in §7. Declaration alone is not proof:
preset conformance must include, per parameter, a
perturb-and-observe fixture — expand with a non-default value, assert
at least one observable target's value changed. A parameter passing
declaration but failing perturbation is dead (`SLOP-PARAM-002`).

### 3.2 `ExpandRule` (app presets)

```text
ExpandRule = { def_kind:"entity"|"store"|"action"|"query"|"view",
               id_template:string,                   // "{entity}.create"
               when?: ParamPath }                    // expand only if param truthy
```

### 3.3 `NodeMapEntry` + `Semantics` (language presets)

```text
NodeMapEntry = { source_node:string,                 // grammar node kind
                 to: string|null,                    // "L1.fn","L1.if",…; null = refuse
                 fields?:{[string]:string}, tier:Tier,
                 refuse?:string,                     // required iff to:null
                 provenance:"authored"|"lsp-harvest", confirmed:bool }
Semantics = { evaluation:"strict"|"lazy",
  truthiness:string,                                 // named rule, e.g. "python","c","none"
  integer:{overflow:"checked"|"wrap"|"bigint", division:"trunc"|"floor"},
  float:{precision:"ieee754"|"decimal"},
  string:{encoding:"unicode-scalar"|"utf16"|"bytes", indexing:"codepoint"|"utf16-unit"|"byte"},
  null:{name:string, distinct_from:[string]},
  errors:{model:"exceptions"|"result"|"codes", map_to:"L1.result"},
  async:{model:string, cancellation:"cooperative"|"forced"|"none"},
  memory:{model:"gc"|"rc"|"manual", finalizers:"T0"|"T1"|"T2"},
  sort_stable:bool, timezone:"explicit"|"ambient" }
```

Unmapped source node = refuse (`unmapped_default` is always `"refuse"`
in v1; the field does not exist). `provenance:"lsp-harvest"` with
`confirmed:false` entries may not be used by the planner — proposals,
never auto-trusted. Mixin/`extends` conflict (same `source_node` or
param `path`, different mapping) = `SLOP-PRESET-002` naming both
layers; no silent last-wins. Override tightening tier (T2→T0) requires
new corpus fixtures; loosening is recorded in the manifest diff.

## 4. Seam contract — `slop.seam/1`

A seam is the only way a `foreign`/`native` body is called. Slice
implements `sidecar` only; other kinds parse and refuse at plan time
(`SLOP-SEAM-001`) until their phase — declared, not faked.

```text
SeamContract = {
  schema:"slop.seam/1",
  id:DefId, def:DefId,                       // the foreign action/query it serves
  kind:"sidecar"|"c-abi"|"wasm-component"|"service"|"container",
  runtime:{ preset:PresetRef,
            argv:[string],                   // exec directly, never via shell; sidecar/container
            entry:string },                  // e.g. "summarize.py:summarize"
  encoding:"json-lines/1",                   // v1: only value
  signature:{ params:[Param], returns:SchemaType,
              errors:[{name:TypeName, fields:[Field]}] },
  effects_granted:[Effect],                  // ⊆ def.effects; attenuation is explicit
  capabilities:[string],                     // opaque capability names handed to callee; [] = none
  ownership:"copy"|"handle",                 // "borrow" does not exist in v1
  timeout_ms:DurationMs,                     // required, >0; no unbounded seam call
  cancel:"cooperative"|"kill"|"none",        // "none" requires timeout_ms and is loss-reported
  max_payload_bytes:int>0,
  schema_hash:Hash,                          // hash of signature+effects_granted; handshake-checked
  content_hash:Hash
}
```

Rules: signature must equal the served definition's signature
(`SLOP-SEAM-002`). `effects_granted` ⊄ def effects =
`SLOP-EFFECT-003`. Secret values never cross a seam in v1; a
`secret_ref` param crosses as `{name}` only, resolved callee-side or
not at all. No shared mutable state across a seam: snapshots/commands
only. Every call carries a `trace_id`; payloads are logged by hash,
never by value.

### 4.1 Wire protocol `json-lines/1` (sidecar)

One JSON object per line, UTF-8, `\n`-terminated, ≤ `max_payload_bytes`
per line. `id` = monotonically increasing integer per connection,
chosen by caller. Unknown `type` = protocol error, connection closed,
`SLOP-SEAM-003`.

```text
→ {v:1, type:"hello", seam:DefId, schema_hash:Hash, trace_id:string}
← {v:1, type:"hello_ack", schema_hash:Hash, preset:PresetRef}
   // hash mismatch either side = refuse to serve, SLOP-SEAM-004, no calls accepted
→ {v:1, type:"call", id:int, trace_id:string, def:DefId, args:{[string]:Value}}
← {v:1, type:"result", id:int, value:Value}
← {v:1, type:"error", id:int, error:{name:TypeName, fields:{[string]:Value}}}
   // error.name must be one of signature.errors, else SLOP-SEAM-005 (seam bug, surfaced)
→ {v:1, type:"cancel", id:int}
← {v:1, type:"cancelled", id:int}        // or result/error if it finished first; exactly one terminal per id
← {v:1, type:"log", trace_id:string, level:"info"|"warn"|"error", message:string}
```

Timeout: caller sends `cancel`, waits `min(1000, timeout_ms/10)` ms,
then kills the sidecar (`cancel:"kill"`/cooperative-failed) and
reports `SLOP-SEAM-006` as a typed error to the calling definition.
Crash/EOF mid-call = `SLOP-SEAM-007`; restart is lazy on next call,
never silent retry of a non-idempotent action.

## 5. Loss report — `slop.loss/1`

Every transform (lift, emit, expand, project, migrate, eject) emits
exactly one loss report. Three dispositions exist; there is no fourth
(INV-1). `unverified` is an evidence state (§6/§10), never a loss
disposition.

```text
LossReport = {
  schema:"slop.loss/1",
  id:string,                                  // "loss-" + first 16 hex of content_hash
  transform:{ kind:"lift"|"emit"|"expand"|"project"|"migrate"|"eject",
              source:{preset:PresetRef, hash:Hash},
              target:{preset:PresetRef, hash?:Hash} },   // hash absent iff refused
  status:"exact"|"bridged"|"refused",         // derived, §5.1
  definitions:[{def:DefId, tier:Tier, status:"exact"|"bridged"|"refused"}],
  entries:[LossEntry],                        // sorted by (def, span offset, construct)
  summary:{exact:int, bridged:int, refused:int},         // counts of definitions
  cost:[int,int,int,int],                     // planner tuple, §5.1
  composed_from:[string],                     // loss report ids; [] for primitive transforms
  evidence:[Hash],                            // trace/evidence hashes; may be [] pre-verification
  content_hash:Hash
}
LossEntry = {
  code:string,                                // §8 code, e.g. "SLOP-LOSS-001"
  def:DefId, construct:string,                // e.g. "eval", "lambda", "view.canvas"
  tier:Tier, disposition:"exact"|"bridged"|"refused",
  span?:Span,
  mapping?:string,                            // node_map source_node / param path used
  shim?:string,                               // required iff bridged: shim id, e.g. "py.exceptions->result"
  reason:string,                              // human-readable, names the semantic gap
  alternative?:{kind:"seam"|"rewrite"|"declare-effect"|"drop",
                detail:string}                // "drop" only with explicit author approval recorded
}
```

### 5.1 Derivation, composition, planner cost

- Per-definition status: any `refused` entry → `refused`; else any
  `bridged` → `bridged`; else `exact`. Report status = worst
  definition status under `exact < bridged < refused`.
- `summary`/`status`/`cost` are derived; a validator recomputes and
  rejects mismatch (`SLOP-LOSS-003`). They are stored so reports are
  readable without tooling, never trusted.
- Composition A→B→C: entries concatenate (reasons preserved verbatim),
  status = lattice join, `composed_from` = both ids, shims union.
  A refused hop refuses the composition; planner may not route around
  a refusal by relabelling it.
- `cost` = `[refused_count, tier_rank_sum, shim_count, seam_count]`,
  compared lexicographically (lower wins). `tier_rank`: T0=0,T1=1,T2=2
  summed over definitions. Deterministic: same inputs → same plan
  bytes on any OS (INV-6).
- Refusal is a successful, first-class outcome: exit code 2 (§8),
  report written, no partial output artifact left behind.

## 6. Differential trace — `slop.trace/1` (V2)

The translation/parity guarantee. One trace file = one subject
definition (or app surface set) compared across ≥2 implementations.

```text
Trace = {
  schema:"slop.trace/1",
  id:string,                                  // "trace-" + first 16 hex of content_hash
  subject:DefId,
  implementations:[{ id:string,               // "original:python","emitted:typescript","surface:cli",…
                     kind:"original"|"emitted"|"interpreter"|"surface",
                     preset?:PresetRef, hash:Hash }],
  generator:{ kind:"schema"|"recorded"|"authored", seed:int, cases_requested:int },
  harness:{ clock:"fixed", ids:"seeded", float_compare:"exact" },
  cases:[TraceCase],
  verdict:{ status:"agree"|"diverge", cases_run:int,
            first_divergence?:Divergence },
  content_hash:Hash
}
TraceCase = { id:string,                      // "case-000001", sequential
              steps:[{ def:DefId, args:{[string]:Value},
                       observations:{[impl_id:string]:Observation} }] }
Observation = { status:"ok"|"error",
                value?:Value,                 // iff ok
                error?:{name:TypeName, fields:{[string]:Value}},  // iff error
                effects:[Effect],             // observed, sorted; must ⊆ declared
                state_hash:Hash,              // store state after step
                ledger:[Hash] }               // ledger event hashes appended by this step
Divergence = { case_id:string, step:int, path:string,   // JSON-pointer-ish: "value.title", "error.name", "state_hash"
               values:{[impl_id:string]:Value}, minimal:bool }
```

Rules:
- Determinism: harness fixes clock and id generation from `seed`;
  timestamps/generated ids in observations are therefore comparable
  values, not noise to normalize away. `float_compare:"exact"` is the
  only v1 mode; tolerance, if ever needed, is a schema bump, not a
  flag. `NaN` in any observation = divergence by definition.
- Agreement = for every case/step, all observations equal on
  `status`, `value`/`error`, `effects`, `state_hash`, `ledger` length
  (hashes compared only within same-store implementations).
- `verdict` is derived and recomputed by validators
  (`SLOP-VERIFY-001` on mismatch). `diverge` ⇒ the transform/surface
  claim is refused until resolved or tier-downgraded with a loss entry;
  `first_divergence.minimal:true` only after the shrinker ran.
- Claim display is tier-stamped from this file, e.g.
  `slugify: V2 (traces 10000, implementations 2 agree)` — never a bare
  ✓, and `cases_run` is the real count (INV-5).
- Recorded production traces enter with `generator.kind:"recorded"`,
  args redacted to schema-typed values; secret values are never
  recorded (hash only, in `args` as `{name}` for `secret_ref`).

### 6.1 Ledger event (kernel, referenced by traces)

```text
LedgerEvent = { seq:int>=1, prev_hash:Hash, hash:Hash,
  def:DefId, surface:Surface|"interpreter", actor:string,
  args_hash:Hash, effects:[Effect], result_hash:Hash,
  supersedes?:int }        // seq of event this corrects; events are never edited/deleted
```
`hash` = sha256 of canonical event minus `hash`. Genesis
`prev_hash` = `sha256:` + 64 zeros, never null; `seq` starts 1,
gapless (substrate/1 C5, 2026-12-28; full event shape = r2
amendments §5.1, which supersedes the shape above). Chain verification failure =
`SLOP-STORE-001`; corrupt store is never silently reset (INV-7).

## 7. Effective parameter manifest — `slop.params/1`

Output of `slop explain <app>`: every effective parameter, where it
came from, and proof it is observable. This is the anti-dead-knob
document (INV-4).

```text
ParamManifest = {
  schema:"slop.params/1",
  app:DefId, preset:PresetRef,
  parameters:[EffectiveParam],                // sorted by path; complete vs preset ParamDecls
  content_hash:Hash
}
EffectiveParam = {
  path:ParamPath, type:SchemaType,
  default:Value, effective:Value,
  source:{ layer:"preset-default"|"app-override"|"cli", origin:Origin },
  observable:[{def:DefId, field:string, value:Value}],  // resolved targets + value found there
  dead:bool                                     // derived: observable empty or any target unresolved
}
```

Rules:
- Completeness: `parameters[].path` set ≡ preset `params[].path` set.
  Missing/extra = `SLOP-PARAM-003`.
- `effective` must typecheck against `type` and satisfy the
  `ParamDecl.validate` predicate when present; failure =
  `SLOP-PARAM-005` at expansion, before any definition is generated.
  Observable `value` is the resolved projection at that target (e.g.
  `keymap.profile:"vim"` → the generated bindings), not necessarily
  `effective` itself; liveness is proven by the §3.1 perturbation
  fixture, not by value equality here.
- `dead:true` anywhere ⇒ expansion refused (`SLOP-PARAM-002` naming
  the path and its declared observable targets). `dead` is derived
  and recomputed by validators; storing `false` over a dead parameter
  is itself `SLOP-PARAM-002`.
- Layers in v1 are exactly the three above, precedence
  `preset-default < app-override < cli`. Env/file layers do not exist
  in v1 (no ambient config); adding one is a schema bump.
- Secret-typed parameters do not exist: secrets are `secret_ref`
  values in definitions, never parameter values.

## 8. Error codes + diagnostics — `slop.diagnostic/1`

Two error universes, never conflated:
**typed errors** are user-defined (`errors:[{name,fields}]` in L1),
returned as values, identical on every surface;
**diagnostics** are toolchain refusals/failures, coded below, stable
forever (a code's meaning never changes; new failures get new codes).

```text
Diagnostic = {
  schema:"slop.diagnostic/1",
  code:string,                                // SLOP-<AREA>-<NNN> from table below
  severity:"error"|"warning",                 // warnings never substitute for a refusal
  message:string,                             // names construct/path/def, no bare "invalid"
  def?:DefId, span?:Span, param?:ParamPath,
  hint?:string,                               // the honest alternative, when one exists
  loss_report?:string                         // loss id, when refusal came from a transform
}
```

CLI `--json` failure envelope (stdout, exactly one object):
`{ok:false, diagnostics:[Diagnostic]}`. Success: `{ok:true, value:…}`
or the command's document. Human mode prints the same diagnostics as
text; codes always shown.

Exit codes (stable): `0` success · `1` typed error returned by the
invoked definition · `2` validation/refusal (parse, IR, type, effect,
param, preset, loss) · `3` contract/invariant violation at runtime ·
`4` seam/transport failure · `5` verification divergence ·
`6` internal error (bug; always with a diagnostic, never a stack-only
crash). Which code maps where is fixed per row below.

| Code | Meaning | Exit |
|---|---|---|
| `SLOP-PARSE-001` | DSL lex/parse error at span | 2 |
| `SLOP-PARSE-002` | construct outside DSL subset (grammar frozen) | 2 |
| `SLOP-PARSE-003` | contract/annotation unparseable into `Expr` | 2 |
| `SLOP-IR-001` | unknown schema/kind/enum/field (fail closed) | 2 |
| `SLOP-IR-002` | hash mismatch on read (content/semantic/schema) | 2 |
| `SLOP-IR-003` | reserved definition kind not in v1 | 2 |
| `SLOP-IR-004` | dangling reference (def/type/field/state/seam) | 2 |
| `SLOP-IR-005` | duplicate id/path/chord/field name | 2 |
| `SLOP-TYPE-001` | type mismatch (arg, return, default, override) | 2 |
| `SLOP-TYPE-002` | constraint violation (len/range/pattern/unique) | 1 or 2* |
| `SLOP-EFFECT-001` | caller missing callee effect | 2 |
| `SLOP-EFFECT-002` | query/pure definition declares write effect | 2 |
| `SLOP-EFFECT-003` | seam grants effect the definition lacks | 2 |
| `SLOP-EFFECT-004` | exposure illegal for effects+guard on that surface | 2 |
| `SLOP-PARAM-001` | unknown override path | 2 |
| `SLOP-PARAM-002` | dead parameter / dead override (INV-4) | 2 |
| `SLOP-PARAM-003` | parameter manifest incomplete vs preset | 2 |
| `SLOP-PARAM-004` | keymap chord conflict (both bindings named) | 2 |
| `SLOP-PARAM-005` | parameter value fails type/constraints | 2 |
| `SLOP-PRESET-001` | preset manifest invalid (conditional rules, semantics missing) | 2 |
| `SLOP-PRESET-002` | extends/mixin conflict (both layers named) | 2 |
| `SLOP-PRESET-003` | conformance level insufficient for requested transform | 2 |
| `SLOP-PRESET-004` | unconfirmed LSP-harvest mapping used | 2 |
| `SLOP-LOSS-001` | untranslatable construct refused (entry in loss report) | 2 |
| `SLOP-LOSS-002` | bridged transform missing shim declaration | 2 |
| `SLOP-LOSS-003` | loss report derived fields inconsistent | 2 |
| `SLOP-SEAM-001` | seam kind not implemented in this phase | 2 |
| `SLOP-SEAM-002` | seam signature ≠ definition signature | 2 |
| `SLOP-SEAM-003` | wire protocol violation (unknown type/oversize/bad JSON) | 4 |
| `SLOP-SEAM-004` | schema-hash handshake mismatch | 4 |
| `SLOP-SEAM-005` | callee returned undeclared error / ill-typed value | 4 |
| `SLOP-SEAM-006` | seam call timeout (after cancel attempt) | 4 |
| `SLOP-SEAM-007` | sidecar crash/EOF mid-call | 4 |
| `SLOP-CONTRACT-001` | `requires` violated | 3 |
| `SLOP-CONTRACT-002` | `ensures`/entity invariant violated | 3 |
| `SLOP-STORE-001` | ledger hash-chain verification failure | 3 |
| `SLOP-STORE-002` | store mode unavailable in this phase / fallback mislabelled | 2 |
| `SLOP-SURFACE-001` | surface cannot express definition (degradation undeclared) | 2 |
| `SLOP-VERIFY-001` | trace/evidence derived fields inconsistent | 5 |
| `SLOP-VERIFY-002` | differential divergence (counterexample in trace) | 5 |
| `SLOP-VERIFY-003` | property/example test failure (seed + case recorded) | 5 |
| `SLOP-EJECT-001` | ejected app fails standalone build/run (INV-10) | 5 |
| `SLOP-INTERNAL-001` | toolchain bug; diagnostic + reproduction input required | 6 |

\* `SLOP-TYPE-002`: 2 at load/expansion (defaults, overrides), 1 at
runtime when it surfaces as the definition's declared typed error;
the diagnostic code is the same either way, exit differs by phase.

## 9. Invariants INV-1..10 (enforcement + counter fixture)

Violating any = bug. Each names where it is enforced and the fixture
that must fail if enforcement regresses. Fixture names are normative;
slice repo must contain them under `fixtures/`.

| ID | Invariant | Enforced at | Counter fixture |
|---|---|---|---|
| INV-1 | No silent semantic loss: every transform exact / bridged (shims listed) / refused (constructs listed) | planner + loss derivation §5.1 | `refuse-eval.py` → `SLOP-LOSS-001`, status `refused`, no TS emitted |
| INV-2 | No uninspectable IR: DSL view ≡ JSON view, `semantic_hash` equal, provenance on every generated node, expansion reversible | parser/printer, §0.3, `origin` required | `ir-roundtrip` test: span-only edit keeps hash, semantic edit changes it; `expand --undo` restores pre-expansion ids |
| INV-3 | No ambient authority: effects declared, capabilities in ctx/seam grant only, attenuable/revocable/logged; exposure derived | L2 check §1.3/2.3, seam §4 | action with `secrets:*` exposed to `mcp` without guard → `SLOP-EFFECT-004` |
| INV-4 | No dead parameters: declared-but-unobservable = error (params, keybindings, exposure entries) | preset load §3.1, explain §7 | `refuse-dead-param.slop` → `SLOP-PARAM-002` naming path |
| INV-5 | No status without evidence: claim carries tier + evidence hash; mock stamped, never live; counts real | verify report, trace §6 | verify output with zero cases run reads `unverified`, never ✓ |
| INV-6 | Stitch before transform, interpret before compile, refuse before approximate; planner deterministic | planner cost §5.1 | same plan inputs on Win/Linux → identical plan bytes; T2 def offered seam, not emission |
| INV-7 | One canonical store per data kind (Postgres/PGlite data, files wiki, ledger events); projections generated, hand-edit hash-detected; SQLite export-only labelled | store §2.2, ledger §6.1 | hand-edited DDL → hash mismatch `SLOP-IR-002`; file-ledger fallback labelled non-canonical in CLI+GUI |
| INV-8 | Human/agent parity: same actions, guards, log via GUI/CLI/TUI/MCP | surface registry from one L1; V2 surface traces §6 | invariant-violating `inc(-1)` refused identically on 4 surfaces; trace `agree` |
| INV-9 | Presets are data: kernel knows IR + preset schema + mapping engine + seams + evidence; languages/surfaces/renderers are pinned presets graded P0–P3 | preset schema §3, planner gates | P0 preset asked to emit source → `SLOP-PRESET-003` |
| INV-10 | Eject always possible: readable source + schema + DDL + decisions README; ejected app builds/runs without slop | eject transform + loss report | `eject.test`: SnippetVault ejected, built, smoke-run in CI; failure = `SLOP-EJECT-001` |

## 10. Validation order (what a builder implements, in order)

1. Parse JSON; check `schema` value known. (`SLOP-IR-001`)
2. Schema-validate: required fields, closed enums, formats §0.2,
   `additionalProperties:false`, conditional rules §3/§4.
3. Recompute hashes (§0.3); compare stored. (`SLOP-IR-002`)
4. Reference integrity: every `DefId`/`ref`/`field`/`state`/`seam`/
   `guard`/`source` resolves; ids/paths/chords unique.
   (`SLOP-IR-004/005`)
5. Typecheck: params/defaults/overrides/body `Expr`/contracts/tests
   against `SchemaType`s; constraints satisfiable. (`SLOP-TYPE-*`)
6. Effects: composition, query/pure subsets, exposure legality,
   seam grants ⊆ definition effects. (`SLOP-EFFECT-*`)
7. Parameters: override paths exist, values valid, expansion
   deterministic, manifest complete, no dead parameter.
   (`SLOP-PARAM-*`)
8. Presets: conformance gate for requested transform, mapping
   provenance confirmed, conflicts resolved. (`SLOP-PRESET-*`)
9. Transform: planner cost, loss report derivation, refusal leaves
   no partial artifact. (`SLOP-LOSS-*`)
10. Runtime: contracts/invariants per call, ledger append + chain,
    seam handshake/timeout/cancel. (`SLOP-CONTRACT/STORE/SEAM-*`)
11. Verify: V0 = steps 1–9; V1 = definition tests (seeded, counts
    real); V2 = traces agree. Tier-stamped output only (INV-5).

Steps 1–9 are pure functions of documents: no clock, no network, no
filesystem beyond reading the documents. Same inputs → same
diagnostics, byte-identical, any OS.

## 11. JSON examples

Complete-document examples are valid against §§1–8 except hash
values, which are
format-valid placeholders (`sha256:` + 64 zeros, or repeated-digit
variants to tell documents apart) — real hashes are computed per
§0.3 and a validator must reject these placeholders on read
(`SLOP-IR-002`), which is itself the INV-2/7 check working.
Cross-references between examples are consistent: one SnippetVault,
one Counter action, one refused lift, one seam.

### 11.1 L1 IR (excerpt: Snippet entity + create + summarize + app)

```json
{
  "schema": "slop.ir/1",
  "package": "snippet-vault",
  "definitions": [
    {
      "id": "snippet",
      "kind": "entity",
      "name": "Snippet",
      "origin": {"layer": 0, "span": {"file": "snippet-vault.slop",
        "start": {"line": 1, "col": 1, "offset": 0},
        "end": {"line": 7, "col": 2, "offset": 210}}},
      "tier": {"typescript": "T0", "python": "T0"},
      "exposure": [],
      "tests": [],
      "fields": [
        {"name": "id", "type": {"kind": "id", "of": "snippet"},
         "annotations": ["primary"]},
        {"name": "title", "type": {"kind": "string"},
         "constraints": {"len": [1, 200]}},
        {"name": "lang", "type": {"kind": "enum", "name": "Lang",
         "values": ["Rust", "Python", "Bash"]}},
        {"name": "code", "type": {"kind": "text"}, "annotations": ["multiline"]},
        {"name": "created", "type": {"kind": "datetime"},
         "constraints": {"index": true}}
      ],
      "invariants": [
        {"kind": "binop", "op": "ne",
         "left": {"kind": "call", "def": "string.trim",
                  "args": [{"kind": "var", "name": "title"}]},
         "right": {"kind": "lit", "value": "", "type": {"kind": "string"}}}
      ]
    },
    {
      "id": "snippet.create",
      "kind": "action",
      "name": "create",
      "origin": {"preset": {"id": "slop/crud-app", "version": "1.0.0",
                 "hash": "sha256:1111111111111111111111111111111111111111111111111111111111111111"},
                 "layer": 1, "parameter": "expose"},
      "tier": {"typescript": "T0"},
      "exposure": ["cli", "gui", "mcp", "tui"],
      "tests": [
        {"name": "rejects_empty_title", "kind": "example",
         "body": {"kind": "call", "def": "core.is_err", "args": [
           {"kind": "call", "def": "snippet.create", "args": [
             {"kind": "lit", "value": "", "type": {"kind": "string"}},
             {"kind": "lit", "value": "Rust",
              "type": {"kind": "enum", "name": "Lang", "values": ["Rust", "Python", "Bash"]}},
             {"kind": "lit", "value": "x", "type": {"kind": "text"}}]}]}}
      ],
      "params": [
        {"name": "title", "type": {"kind": "string"}, "constraints": {"len": [1, 200]}},
        {"name": "lang", "type": {"kind": "enum", "name": "Lang",
         "values": ["Rust", "Python", "Bash"]}},
        {"name": "code", "type": {"kind": "text"}}
      ],
      "returns": {"kind": "id", "of": "snippet"},
      "errors": [{"name": "ValidationError", "fields": [
        {"name": "field", "type": {"kind": "string"}},
        {"name": "message", "type": {"kind": "string"}}]}],
      "effects": ["db.write:snippet.store", "log"],
      "contracts": {
        "requires": {"kind": "binop", "op": "gt",
          "left": {"kind": "call", "def": "string.len", "args": [
            {"kind": "call", "def": "string.trim",
             "args": [{"kind": "var", "name": "title"}]}]},
          "right": {"kind": "lit", "value": 0, "type": {"kind": "int"}}}
      },
      "idempotent": false,
      "body": {"kind": "core", "stmts": [
        {"kind": "return", "value": {"kind": "call", "def": "store.insert", "args": [
          {"kind": "var", "name": "snippet.store"},
          {"kind": "record", "type": "Snippet", "fields": [
            {"name": "title", "value": {"kind": "var", "name": "title"}},
            {"name": "lang", "value": {"kind": "var", "name": "lang"}},
            {"name": "code", "value": {"kind": "var", "name": "code"}}]}]}}
      ]}
    },
    {
      "id": "snippet.summarize",
      "kind": "action",
      "name": "summarize",
      "origin": {"layer": 0},
      "tier": {"python": "T2"},
      "exposure": ["cli", "gui", "mcp"],
      "tests": [],
      "params": [{"name": "code", "type": {"kind": "text"}}],
      "returns": {"kind": "text"},
      "errors": [{"name": "SummarizeUnavailable", "fields": [
        {"name": "message", "type": {"kind": "string"}}]}],
      "effects": ["ai:local", "log"],
      "contracts": {},
      "body": {"kind": "foreign", "seam": "snippet.summarize.seam"}
    },
    {
      "id": "snippet_vault",
      "kind": "app",
      "name": "SnippetVault",
      "origin": {"layer": 0},
      "tier": {},
      "exposure": [],
      "tests": [],
      "preset": {"id": "slop/crud-app", "version": "1.0.0",
        "hash": "sha256:1111111111111111111111111111111111111111111111111111111111111111"},
      "type_args": {"T": "snippet"},
      "overrides": {"layout.ratio": [35, 65], "expose": ["gui", "tui", "cli", "mcp"]},
      "expands_to": ["snippet.create", "snippet.delete", "snippet.list",
                     "snippet.search", "snippet.store", "snippet.update",
                     "snippet.view"]
    }
  ],
  "content_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "semantic_hash": "sha256:2222222222222222222222222222222222222222222222222222222222222222"
}
```

Excerpt: `snippet.store/delete/list/search/update/view` are named in
`expands_to` but not shown; a validator run on this excerpt alone
must report them dangling (`SLOP-IR-004`). The complete document
contains all seven expanded definitions plus `snippet.summarize`.

### 11.2 Preset manifest (`slop/crud-app`, abridged params)

```json
{
  "schema": "slop.preset/1",
  "id": "slop/crud-app",
  "version": "1.0.0",
  "kind": "app",
  "conformance": "P2",
  "extends": [],
  "mixins": [],
  "params": [
    {"path": "expose",
     "type": {"kind": "list", "of": {"kind": "enum", "name": "Surface",
              "values": ["gui", "tui", "cli", "mcp", "api"]}},
     "default": ["gui", "tui", "cli", "api", "mcp"],
     "observable": [{"def_template": "{entity}.create", "field": "exposure"}],
     "doc": "Surfaces the expanded actions/queries are exposed on."},
    {"path": "keymap.profile",
     "type": {"kind": "enum", "name": "KeymapProfile",
              "values": ["vim", "emacs", "arrows"]},
     "default": "vim",
     "observable": [{"def_template": "{entity}.view", "field": "keymap"}],
     "doc": "Keybinding profile for the list/form view."},
    {"path": "layout.ratio",
     "type": {"kind": "list", "of": {"kind": "int"}},
     "default": [30, 70],
     "validate": {"kind": "binop", "op": "eq",
       "left": {"kind": "binop", "op": "add",
         "left": {"kind": "index", "of": {"kind": "var", "name": "value"},
                  "at": {"kind": "lit", "value": 0, "type": {"kind": "int"}}},
         "right": {"kind": "index", "of": {"kind": "var", "name": "value"},
                  "at": {"kind": "lit", "value": 1, "type": {"kind": "int"}}}},
       "right": {"kind": "lit", "value": 100, "type": {"kind": "int"}}},
     "observable": [{"def_template": "{entity}.view", "field": "layout.ratio"}],
     "doc": "List/form split percentages; validate enforces sum 100."},
    {"path": "storage.mode",
     "type": {"kind": "enum", "name": "StorageMode",
              "values": ["postgres", "embedded", "brainless"]},
     "default": "embedded",
     "observable": [{"def_template": "{entity}.store", "field": "mode"}],
     "doc": "Physical store mode; slice builds embedded only."}
  ],
  "expands_to": [
    {"def_kind": "store", "id_template": "{entity}.store"},
    {"def_kind": "action", "id_template": "{entity}.create"},
    {"def_kind": "action", "id_template": "{entity}.update"},
    {"def_kind": "action", "id_template": "{entity}.delete"},
    {"def_kind": "query", "id_template": "{entity}.list"},
    {"def_kind": "query", "id_template": "{entity}.search"},
    {"def_kind": "view", "id_template": "{entity}.view"}
  ],
  "node_map": [],
  "type_map": [],
  "effect_map": [],
  "seams": ["sidecar"],
  "invariants": ["selected is in list or null"],
  "corpus": {"fixtures": ["fixtures/crud-expand.slop"],
             "counter_fixtures": ["fixtures/refuse-dead-param.slop"]},
  "content_hash": "sha256:1111111111111111111111111111111111111111111111111111111111111111"
}
```

Language preset delta (same schema, `kind:"language"`): `semantics`
required, e.g. Python: `integer:{overflow:"bigint",division:"floor"}`
vs IR truncating division — lift inserts conversion or refuses, and
the loss entry names it. `node_map` contains e.g.
`{"source_node":"call","to":"L1.call","tier":"T0","provenance":"authored","confirmed":true}`
and `{"source_node":"eval_call","to":null,"tier":"T2","refuse":"dynamic eval; stitch as native","provenance":"authored","confirmed":true}`.

### 11.3 Seam contract + wire exchange (`snippet.summarize`)

```json
{
  "schema": "slop.seam/1",
  "id": "snippet.summarize.seam",
  "def": "snippet.summarize",
  "kind": "sidecar",
  "runtime": {
    "preset": {"id": "slop/python", "version": "1.0.0",
      "hash": "sha256:3333333333333333333333333333333333333333333333333333333333333333"},
    "argv": ["python3", "summarize.py"],
    "entry": "summarize.py:summarize"
  },
  "encoding": "json-lines/1",
  "signature": {
    "params": [{"name": "code", "type": {"kind": "text"}}],
    "returns": {"kind": "text"},
    "errors": [{"name": "SummarizeUnavailable", "fields": [
      {"name": "message", "type": {"kind": "string"}}]}]
  },
  "effects_granted": ["ai:local"],
  "capabilities": [],
  "ownership": "copy",
  "timeout_ms": 30000,
  "cancel": "cooperative",
  "max_payload_bytes": 1048576,
  "schema_hash": "sha256:4444444444444444444444444444444444444444444444444444444444444444",
  "content_hash": "sha256:5555555555555555555555555555555555555555555555555555555555555555"
}
```

```jsonl
{"v": 1, "type": "hello", "seam": "snippet.summarize.seam", "schema_hash": "sha256:4444444444444444444444444444444444444444444444444444444444444444", "trace_id": "tr-0001"}
{"v": 1, "type": "hello_ack", "schema_hash": "sha256:4444444444444444444444444444444444444444444444444444444444444444", "preset": {"id": "slop/python", "version": "1.0.0", "hash": "sha256:3333333333333333333333333333333333333333333333333333333333333333"}}
{"v": 1, "type": "call", "id": 1, "trace_id": "tr-0001", "def": "snippet.summarize", "args": {"code": "def slugify(s): ..."}}
{"v": 1, "type": "result", "id": 1, "value": "slugifies a string"}
```

### 11.4 Loss report (Python lift: one exact, one refused)

```json
{
  "schema": "slop.loss/1",
  "id": "loss-0123456789abcdef",
  "transform": {
    "kind": "lift",
    "source": {"preset": {"id": "slop/python", "version": "1.0.0",
      "hash": "sha256:3333333333333333333333333333333333333333333333333333333333333333"},
      "hash": "sha256:6666666666666666666666666666666666666666666666666666666666666666"},
    "target": {"preset": {"id": "slop/typescript", "version": "1.0.0",
      "hash": "sha256:7777777777777777777777777777777777777777777777777777777777777777"}}
  },
  "status": "refused",
  "definitions": [
    {"def": "legacy.slugify", "tier": "T0", "status": "exact"},
    {"def": "legacy.run_expr", "tier": "T2", "status": "refused"}
  ],
  "entries": [
    {"code": "SLOP-LOSS-001", "def": "legacy.run_expr", "construct": "eval",
     "tier": "T2", "disposition": "refused",
     "span": {"file": "legacy.py",
       "start": {"line": 14, "col": 12, "offset": 320},
       "end": {"line": 14, "col": 24, "offset": 332}},
     "mapping": "eval_call",
     "reason": "dynamic eval has no T0 equivalent; semantics depend on runtime string",
     "alternative": {"kind": "seam",
       "detail": "keep in Python behind sidecar seam with declared effects"}}
  ],
  "summary": {"exact": 1, "bridged": 0, "refused": 1},
  "cost": [1, 2, 0, 0],
  "composed_from": [],
  "evidence": [],
  "content_hash": "sha256:8888888888888888888888888888888888888888888888888888888888888888"
}
```

### 11.5 Differential trace (excerpt, 2 of 10000 cases shown)

```json
{
  "schema": "slop.trace/1",
  "id": "trace-0123456789abcdef",
  "subject": "legacy.slugify",
  "implementations": [
    {"id": "original:python", "kind": "original",
     "preset": {"id": "slop/python", "version": "1.0.0",
       "hash": "sha256:3333333333333333333333333333333333333333333333333333333333333333"},
     "hash": "sha256:6666666666666666666666666666666666666666666666666666666666666666"},
    {"id": "emitted:typescript", "kind": "emitted",
     "preset": {"id": "slop/typescript", "version": "1.0.0",
       "hash": "sha256:7777777777777777777777777777777777777777777777777777777777777777"},
     "hash": "sha256:9999999999999999999999999999999999999999999999999999999999999999"}
  ],
  "generator": {"kind": "schema", "seed": 42, "cases_requested": 10000},
  "harness": {"clock": "fixed", "ids": "seeded", "float_compare": "exact"},
  "cases": [
    {"id": "case-000001", "steps": [
      {"def": "legacy.slugify", "args": {"s": "Hello World!"},
       "observations": {
         "original:python": {"status": "ok", "value": "hello-world",
           "effects": [], "state_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000", "ledger": []},
         "emitted:typescript": {"status": "ok", "value": "hello-world",
           "effects": [], "state_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000", "ledger": []}}}]},
    {"id": "case-000002", "steps": [
      {"def": "legacy.slugify", "args": {"s": ""},
       "observations": {
         "original:python": {"status": "ok", "value": "",
           "effects": [], "state_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000", "ledger": []},
         "emitted:typescript": {"status": "ok", "value": "",
           "effects": [], "state_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000", "ledger": []}}}]}
  ],
  "verdict": {"status": "agree", "cases_run": 10000},
  "content_hash": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

Excerpt rule: a stored trace contains **all** cases; an excerpt like
the above is documentation only and fails `cases_run` derivation if
fed to a validator — by design (§6).

### 11.6 Effective parameter manifest (`slop explain snippet_vault`)

```json
{
  "schema": "slop.params/1",
  "app": "snippet_vault",
  "preset": {"id": "slop/crud-app", "version": "1.0.0",
    "hash": "sha256:1111111111111111111111111111111111111111111111111111111111111111"},
  "parameters": [
    {"path": "expose",
     "type": {"kind": "list", "of": {"kind": "enum", "name": "Surface",
              "values": ["gui", "tui", "cli", "mcp", "api"]}},
     "default": ["gui", "tui", "cli", "api", "mcp"],
     "effective": ["gui", "tui", "cli", "mcp"],
     "source": {"layer": "app-override", "origin": {"layer": 0}},
     "observable": [{"def": "snippet.create", "field": "exposure",
                     "value": ["cli", "gui", "mcp", "tui"]}],
     "dead": false},
    {"path": "keymap.profile",
     "type": {"kind": "enum", "name": "KeymapProfile",
              "values": ["vim", "emacs", "arrows"]},
     "default": "vim", "effective": "vim",
     "source": {"layer": "preset-default",
       "origin": {"preset": {"id": "slop/crud-app", "version": "1.0.0",
         "hash": "sha256:1111111111111111111111111111111111111111111111111111111111111111"},
         "layer": 1, "parameter": "keymap.profile"}},
     "observable": [{"def": "snippet.view", "field": "keymap",
                     "value": [{"chord": "j", "action": "snippet.list"},
                               {"chord": "e", "action": "snippet.update"}]}],
     "dead": false},
    {"path": "layout.ratio",
     "type": {"kind": "list", "of": {"kind": "int"}},
     "default": [30, 70], "effective": [35, 65],
     "source": {"layer": "app-override", "origin": {"layer": 0}},
     "observable": [{"def": "snippet.view", "field": "layout.ratio",
                     "value": [35, 65]}],
     "dead": false},
    {"path": "storage.mode",
     "type": {"kind": "enum", "name": "StorageMode",
              "values": ["postgres", "embedded", "brainless"]},
     "default": "embedded", "effective": "embedded",
     "source": {"layer": "preset-default",
       "origin": {"preset": {"id": "slop/crud-app", "version": "1.0.0",
         "hash": "sha256:1111111111111111111111111111111111111111111111111111111111111111"},
         "layer": 1, "parameter": "storage.mode"}},
     "observable": [{"def": "snippet.store", "field": "mode",
                     "value": "embedded"}],
     "dead": false}
  ],
  "content_hash": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}
```

### 11.7 Diagnostics (dead override + contract refusal)

```json
{"ok": false, "diagnostics": [
  {"schema": "slop.diagnostic/1", "code": "SLOP-PARAM-002",
   "severity": "error",
   "message": "parameter layout.density is dead: no expanded definition observes it",
   "def": "snippet_vault", "param": "layout.density",
   "hint": "remove the override, or add an observable target to the preset ParamDecl"}
]}
```

```json
{"ok": false, "diagnostics": [
  {"schema": "slop.diagnostic/1", "code": "SLOP-CONTRACT-001",
   "severity": "error",
   "message": "counter.inc requires by > 0, got by = -1",
   "def": "counter.inc",
   "hint": "same refusal on gui/tui/cli/mcp (INV-8); no ledger event appended"}
]}
```

## 12. Non-goals of this contract

No Rust kernel, Rune, TSX authoring, Quint/V3, WASM/C-ABI seams,
auth/multi-user, preset registry, or `.df` syntax is specified here —
each enters by schema-version bump with fixtures, per slice plan §2.
This file also does not authorize building: build go, repo
name/location, and publish remain Patrik's gates.

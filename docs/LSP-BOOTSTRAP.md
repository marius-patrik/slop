# LSP bootstrap — adding a language without hand-writing a frontend

This implements the original design, not a new invention:
`docs/framework-universal-transpiler-design-2026-12-27.md` §7A
(preset system), §7A.1 (language preset schema), §7A.3 (LSP
bootstrap), §7A.5 (conformance), §7A.6 spike S8 measurement.
Patrik, 2027-01-01: language transformation capabilities should be
bootstrappable by LSPs; too much handwork per language.

## The mechanism

A language is **data** — one declarative definition
(`src/preset-definition.ts`, schema `slop.language-definition/1`,
§7A.1 shape: identity / syntax.nodeMap / semantics / types /
effects / idioms.templates / seams / hooks). Everything else derives:

```
definition ──▶ PresetPackage      registry pin/compose/gate/explain
           ──▶ mapping entries    node_map+types+effects+templates flattened
           ──▶ template emission  idioms.templates over IR constructs
           ──▶ coverage report    observed constructs vs definition (gap backlog)
           ──▶ harvest plan       identity.lsp command+pin, signature files

LSP server ──▶ harvest proposals  symbols/tokens/completion/hover/
                                  signature/diagnostics/identity,
                                  unconfirmed, provenance-tagged
           ──▶ diagnostics oracle emitted code opened in target server;
                                  clean or diagnostics in the loss report
```

Modules:

- `src/preset-definition.ts` — definition format, validation
  (`SLOP-DEF-*`), `packageFromDefinition`, `emitTemplate`
  (missing template/slot = named refusal), `definitionCoverage`,
  `definitionSize`.
- `src/preset-definitions.ts` — Rust, Blood, TypeScript definitions.
  Data only: 159 lines for three languages.
- `src/lsp-client.ts` — real LSP client: Content-Length JSON-RPC
  over stdio, `spawnLspServer`, publishDiagnostics collection,
  `checkWithLsp` oracle, per-request timeouts, server→client
  requests answered with defaults and recorded.
- `src/lsp-bootstrap.ts` — harvest → proposals → P0 draft package
  (existing, ADR-02.5), now also hover / signatureHelp /
  diagnostics vocabulary / definition+references identity, and
  `harvestViaTransport` opens the document and probes positions.
- `scripts/lsp-bootstrap-proof.ts` — live proof against real servers.

## Adding a language, in steps

1. Write the definition (~50 lines of data): identity incl. LSP
   command + pin, nodeMap for constructs you claim, **semantics
   block (all seven, authored — LSP cannot supply it)**, types,
   effects, idiom templates. Refusals carry reasons; T1 carries notes.
2. Harvest: `spawnLspServer(def.identity.lsp…)` +
   `harvestViaTransport(...)` over representative fixtures.
   Proposals are unconfirmed evidence, never auto-trusted.
3. Adjudicate proposals into the definition (confirm gate:
   `confirmProposals`), or leave gaps — coverage report ranks them.
4. Conformance fixtures per mapping entry raise P0→P1→P2
   (planner gate enforces declared level; see PRESETS-LSP.md).
5. Emission verification: emitted code through `checkWithLsp`
   against the target server; diagnostics go in the loss report.

A non-existing language skips step 2 (no server yet) and starts at
P0 with grammar + nodeMap + inherited semantics (§7A.2); the reverse
direction (preset → generated LSP server) is not built yet.

## Live proof (2027-01-01, this VM)

`bun scripts/lsp-bootstrap-proof.ts all` — same fixture shape both
languages (struct/enum/match fn), hand input = definition only.

| | Rust (rust-analyzer 1.101.0) | Blood (`blood lsp`, 0.0.30) |
|---|---|---|
| Capabilities harvested | 10 (symbols, tokens, completion, hover, definition, references, rename, formatting, diagnostics, signatureHelp) | 3 (documentSymbol, hover, definition) |
| Proposals | 29 (10 capability, 5 symbol, 13 syntax, 1 type) | 7 (3 capability, 3 symbol, 1 type) |
| Diagnostics oracle, clean | 0 errors | 0 errors |
| Diagnostics oracle, broken | `syntax-error` ×2 (pull-model `textDocument/diagnostic`; publish stayed empty) | `unbound_name: undefined_name` |
| Hand definition | 10 nodeMap + 9 types + 4 effects + 4 templates + 2 hooks | 8 + 8 + 4 + 4 + 2 |

Blood's LSP is minimal today: no completion, semantic tokens,
signature help, or references (method-not-found, recorded as
`SLOP-LSP-007` warnings, harvest continues). Its signature files
(`share/skill/std.sig`, `pkg.sig`) and `blood guide` are the richer
harvest source until the server grows — definition records them
under `identity.signatures`; parsing them is the Blood track's
interface, not done here.

## Hand-work measurement (§7A.6 spike S8)

- Hand definitions: **159 lines, 3 languages, data only.**
- Hand presets they replace as the starting point:
  `src/langs/rust.ts` 2,168 lines, `src/langs/typescript.ts` 1,228.
- Convert hand code (DockFlow proof workload, not per-language
  preset): frontend lowering 1,188 + AOT emission 1,601 lines.
- Generic machinery written once: client 266 + definition 234 lines,
  on top of existing harvest/registry (~1,170 lines).

Honest reading: harvest auto-proposes the symbol/token/capability
surface (29 proposals for Rust from one fixture file) and the oracle
is real on both servers. It does **not** propose semantics, nodeMap
field wiring, idiom templates, or stdlib effect mapping — those stay
authored, now as ~50 lines of data instead of a frontend. Whether
that clears the S8 kill criterion (<50% authoring saved) depends on
fixture/conformance cost, not yet measured.

## Retrofit boundary (existing hand code)

- TS convert frontend (`src/convert/frontend`, oxc lowering) and Rust
  AOT emitter (`src/convert/aot`) stay hand code: JSX/hooks lowering
  and ownership-aware emission are procedural, named as `hooks` in
  the definitions. Their *tables* (node kinds, type names, call
  renames, semantics) are now also expressed as definitions; the
  definition is the declarative projection, not yet the source the
  hand code reads. Making hand code derive from the definition is
  the next retrofit step, per-table, with fixture evidence.
- `src/langs/*` hand presets: same boundary. Spec presets
  (`presetFromSpec`) are the existing data-only path; definitions
  supersede spec shape (nodeMap/types/effects/templates vs keyword
  fields) but materializing a definition into an executable preset
  still goes through spec/harvest bridge today.

## Deviations from §7A.1, with reasons

- Semantics = shipped 7-field block (machine-checked by
  `semanticsDelta`), not the design's open object. Extra declared
  semantics ride in `semanticsExtra` as uninterpreted data.
- `extends` is one ref + mixins (registry's shipped shape), not a
  list; multi-inheritance conflict rules are undefined.
- Templates are `{slot}` strings, not a template language;
  procedural parts are named `hooks`, never hidden in templates.
- Definition file is TypeScript data, not `.df`; format home was an
  open §17 decision and TS data is what the registry consumes today.

## Not verified / not done

- TypeScript live harvest (no typescript-language-server installed;
  definition written, harvest unproven).
- Blood signature-file parsing; Blood completion/tokens absent upstream.
- Reverse direction: preset → generated LSP server (§7A.3).
- Definition → executable preset without the spec bridge;
  hand code deriving tables from definitions.
- Conformance levels are declared, not fixture-derived (existing limit).
- Confidence numbers are deterministic heuristics, not calibrated.

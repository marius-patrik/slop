# Preset registry + LSP bootstrap

Implements ADR-02.3 (language = preset), ADR-02.4 (composition +
conformance), ADR-02.5 (LSP harvest) as two new modules. Nothing here
is wired into `src/index.ts` or the CLI yet — import directly:

```ts
import { PresetRegistry, packageFromLanguagePreset, presetGapReport }
  from "./src/preset-registry";
import { bootstrapFromLsp, confirmProposals, buildLanguageSpec,
         materializeSpecPreset, harvestViaTransport }
  from "./src/lsp-bootstrap";
```

`src/preset.ts` stays the runtime registry of executable presets
(lift/emit). `src/preset-registry.ts` is the declarative layer above
it: versioned preset *packages* (data) that register, pin, compose,
explain, and gate planner use. `packageFromLanguagePreset()` adapts a
runtime preset into a package.

## Registry

```ts
const registry = new PresetRegistry();      // or shared `presetRegistry`
registry.register({
  schema: "slop.preset-package/1",
  id: "lang/toy", name: "Toy", version: "1.0.0", kind: "language",
  extensions: ["toy"], conformance: "P1",
  semantics: { intOverflow: "panic", division: "trunc",
    truthiness: "strict-bool", null: "option", string: "utf8",
    async: "future", memory: "rc" },          // all 7 required
  mappings: [{ key: "decl/fn", target: "ir:fn", tier: "T0" }],
});
registry.get("lang/toy@^1.0.0");   // highest satisfying; @1.0.0 = pin
registry.get("toy");               // bare name/extension if unambiguous
registry.pin("lang/toy");          // { pin: "lang/toy@1.0.0", hash }
registry.list({ kind: "mixin", minConformance: "P2" });
```

Rules, all compile-error style (`PresetCompileError`, `SLOP-REG-*`):

- Re-registering identical content is idempotent; same `id@version`
  with different content is refused — bump the version, never rewrite
  a pin. Extension claimed by another id is refused naming both
  (`allowSharedExtension` only if the ambiguity is intended).
- Undeclared semantics = invalid language preset. The explicit escape
  hatch is `registerDraft()` (LSP harvests); drafts compose only with
  `allowIncomplete` / via `explain`, never into a usable preset.
- Ranges: exact, `^`, `~`, `>=`/`>`/`<=`/`<`, `*`, `1.x`, space = AND.

## Composition

`extends` = ordered override by key; `mixins` = orthogonal fragments.

```ts
const resolved = registry.compose({
  ...pkg, id: "lang/dialect", extends: "lang/toy@^1.0.0",
  mixins: ["mixin/jsx"],
  mappings: [{ key: "decl/fn", target: "ir:fn-dialect", tier: "T1" }],
});
registry.formatExplain(resolved.id);  // resolved tables + provenance
```

- Mixin vs anything, same key, different mapping (or different
  semantics value, or different lift/emit call rename) =
  `SLOP-REG-007` naming both sides. No silent last-wins; identical
  entries dedupe with a note. Resolve deliberately with
  `compose(pkg, { overrides: [...] })`.
- Tier tightening (`T2->T1`, `T1->T0`) on override requires a fixture
  on the overriding entry (`SLOP-REG-008`); loosening is allowed and
  recorded in `resolved.notes`, as are semantics/call overrides.
- Cycles refused with the full path. Conformance of a composition is
  the **minimum** over constituents — a child cannot inflate maturity.
- Every resolved mapping carries `origin` (contributing pin),
  `provenance`, and `overriddenFrom` when it replaced an entry.

Planner gate (ADR-02.4): `registry.canUse(resolved, use)` /
`assertCanUse` for `parse|stitch` (P0), `lower-t0` (P1),
`transform|emit-source` (P2), `migration|eject` (P3). Beyond
parse/stitch, unconfirmed entries and undeclared semantics also block.

`presetGapReport(resolved, observed)` ranks constructs seen in real
code with no mapping (count desc) + coverage — the preset-gap backlog.

## LSP bootstrap

Input is plain JSON fixtures — no network, no server spawn required:

```ts
const result = bootstrapFromLsp({
  language: { name: "ToyLang", extensions: ["toy"] },
  server: { command: "toy-ls --stdio" },
  initializeResult,     // { capabilities, serverInfo }
  documentSymbols,      // DocumentSymbol[] | SymbolInformation[]
  semanticTokens,       // { data: number[] } (legend from capabilities)
  completion,           // CompletionItem[] | { items: [...] }
  fixtures: [{ name: "add.toy", source: "fun add(...) ..." }],
});
// or: bootstrapFromLsp(parseLspHarvestJson(fileText))
```

Output (`slop.lsp-bootstrap/1`): capability matrix, mapping
**proposals** (symbol kinds -> IR decls, semantic token types -> syntax
targets, completion keywords/types/print call -> spec hints), a partial
`LanguageSpec` draft + `specMissing`, a P0 draft `packageDraft`,
fixture stubs, and warnings (`SLOP-LSP-*`). Malformed pieces (unknown
symbol kinds, label-less completion items, out-of-legend token types,
truncated token data) warn and skip; they never crash the harvest.
Conflicting proposals for one key keep the higher-confidence one and
name the dropped one.

### Honesty contract

- **Syntax, not semantics.** LSP cannot tell you overflow, division,
  truthiness, null, string, async, or memory behaviour. Nothing here
  infers them: `specMissing` always contains `"semantics"`,
  `packageDraft.semantics` is `{}`, and composing the draft refuses
  until an author declares semantics. `result.honesty` states this in
  the data, not just in prose.
- **Never auto-trusted.** Every proposal is `tier: "T1"`,
  `confidence < 1`, `provenance: { source: "lsp-harvest" |
  "lsp-harvest+keyword-heuristic", confirmed: false, ref: "<server> <version>" }`.
  Keyword/type/print hints are prior-knowledge heuristics over
  completion labels and are labelled as such at lower confidence.
- **Fixtures are stubs.** Generated fixtures have `expected: null`,
  `status: "unconfirmed"` — they are authoring prompts, not evidence,
  and deliberately do not populate `mapping.fixture` (so they cannot
  satisfy tier-tightening).
- `confirmProposals(pkg, { keys?, confirmer })` is the explicit trust
  gate. It does not raise conformance: confirmation ≠ fixture evidence.

### From draft to executable preset

```ts
registerHarvestDraft(registry, result);          // P0 draft, gated
const spec = buildLanguageSpec(result, { semantics: { /* authored */ } });
const preset = materializeSpecPreset(result, { semantics });
```

`buildLanguageSpec` throws listing every field the author still owes.
`materializeSpecPreset` goes through the existing `presetFromSpec`
(`src/spec.ts`); note its documented side effect: global registration
in `src/preset.ts` under `lang/<name>`.

### Live servers (injected only)

This module never spawns a process. Callers inject a transport or a
spawner:

```ts
const result = await harvestViaTransport(transport, {
  language, uri: "file:///add.toy", source,
});
const result2 = await harvestViaSpawner(spawnFn, "toy-ls", { language, uri });
```

`harvestViaTransport` runs `initialize` -> `initialized` ->
`documentSymbol` / `semanticTokens/full` / `completion`.
Initialize failure is fatal; per-feature failures become
`SLOP-LSP-007` warnings. Caller owns the transport (not disposed);
`harvestViaSpawner` always disposes what its spawner created.

## Limits / not done

- Not exported from `src/index.ts`, no CLI surface (`slop preset
  explain` etc. is a follow-up slice; `formatExplain` is ready for it).
- No real LSP client/framing (Content-Length JSON-RPC) — transport is
  injected; harvest correctness against a real server is unverified.
- No hover/signature-help/diagnostics harvest yet (capabilities are
  recorded; proposals come from symbols/tokens/completion only).
- Confidence numbers are a deterministic heuristic, not calibrated
  probabilities. Conformance levels are declared, not yet derived from
  fixture runs — the gate enforces the declared level, nothing more.
- Typecheck: repo has no installed `tsc`/`bunx` in this environment;
  verified by `bun test tests/presets-lsp.test.ts` + `bun build`.

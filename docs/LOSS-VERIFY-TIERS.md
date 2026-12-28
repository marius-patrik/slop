# slop loss algebra + verification tiers

Two modules on top of the existing atoms (`src/loss.ts`: tiers
T0 exact < T1 bridged < T2 refused, `LossEntry`, `LossReport`;
`src/verify.ts`: real-toolchain `compileCheck` / `runCode` /
`verifyTranslation`, missing tool = skipped, never a pass):

- `src/loss-algebra.ts` — compose / merge / dedupe / subsumption / budget /
  explain / diff over loss reports.
- `src/verify-tiers.ts` — V0..V4 verification tiers with stamped evidence.

Neither edits existing files; import them directly (they are not yet
re-exported from `src/index.ts`):

```ts
import { composeChain, checkBudget, explainReport } from "./src/loss-algebra";
import { runVerifyTiers, checkTierClaim } from "./src/verify-tiers";
```

## Loss algebra

### Tier lattice

`tierRank`, `tierJoin` (least upper bound = worse tier), `tierMeet`,
`tierLeq`, `compareTier`, `worstTier(entries)`, `countsByTier(entries)`.
Join is the only way tiers combine, so combining reports can never make
the result look cleaner than its dirtiest input.

### Dedupe + subsumption

- `entryKey(e, {ignoreSpan, ignoreMessage})` — stable entry identity.
- `dedupeEntries` / `dedupeWithCounts` — exact duplicates collapse,
  first occurrence kept, counts preserved.
- `constructCovers(a, b)` — exact match, namespace prefix (`python/`
  covers `python/eval`), or trailing wildcard (`python/*`). Nothing
  fuzzier: `python/eval` does not cover `python/eval2`.
- `subsumes(a, b)` — reporting `a` makes `b` redundant: a's construct
  covers b's, a's span covers b's (unscoped covers scoped, never the
  reverse), and a is strictly stronger — or equally strong with the
  identical message. Equal-tier entries with different messages are
  distinct losses; both survive.
- `pruneSubsumed` / `normalizeEntries` / `normalizeReport` — dedupe +
  prune. Tier-preserving (the strongest entry per construct always
  survives), idempotent, greedy keep-first so mutually-subsuming pairs
  (differing only by code) keep exactly one entry instead of dropping both.

### Merge (parallel) vs compose (chain)

- `mergeReports(reports, {source, target, raw})` — several passes/files
  over the same hop → one report. Tier = join, `refused` is sticky,
  entries normalized unless `raw`. A T2 report built with `allowLossy`
  (`refused: false`) merged with clean reports stays unrefused but T2 —
  the tier never hides.
- `composeReports(a, b)` / `composeChain([a, b, c])` — A→B→C loss
  accumulation. Adjacent hops must meet (`a.target == b.source`, modulo
  the `lang/` prefix) or `ChainMismatchError` is thrown
  (`allowMismatch` to override). The composed tier is the join of every
  hop: **an exact later hop never downgrades an earlier bridged/refused
  one.** Entries are annotated with `step`/`from`/`to` provenance; the
  same loss on two hops is kept twice (it happened twice), dedupe and
  subsumption prune only within a hop. `steps` and cumulative
  `prefixTiers` (non-decreasing by construction) are on the result.
- `accumulateTier(prev, next)` / `assertNeverDowngrades(tiers)` — the
  same rule as a guard for hand-built accumulations.

### Budget

`checkBudget(report | entries, budget)` → `{ok, tier, counts, violations}`
with **every** violation listed; `assertBudget` throws
`BudgetExceededError` for gate use. Budget fields: `maxTier`,
`maxEntries`, `maxT1`, `maxT2`, `allowedConstructs`,
`forbiddenConstructs` (prefix/wildcard patterns), `maxPerConstruct`.
Entries are normalized before counting, so duplicate spam can neither
trip nor dodge a cap.

### Explain / diff

- `explainReport(report)` — header (route, tier, REFUSED, counts),
  entries worst-first, plus the chain line for composed reports.
- `diffReports(before, after)` — multiset diff over normalized entries:
  `added` / `removed` / `unchanged`, `tierFrom`/`tierTo`,
  `tierDelta: worse|better|same`, refused flip, one-line `summary`.
  `explainDiff` renders it with `+`/`-` lines. A `better` delta between
  two versions of one translation is progress; inside a chain it is
  impossible by construction.

## Verification tiers

`runVerifyTiers(source, from, to, opts)` orchestrates `verify.ts` and
stamps every requested tier with a `TierEvidence` object
(`slop.verify-evidence/1`): tier, name, status
(`pass|fail|skipped|stub|refused`), `passed` (true iff `pass`), an honest
one-line `label`, `detail` naming what actually ran, duration, optional
counterexample and payload. A tier is only `pass` when its check actually
ran and succeeded.

| Tier | Check | Earns `pass` when |
|---|---|---|
| V0 parse | `compileCheck` both sides (shared with V1) | both checkers ran ok, any mode |
| V1 type/lint | same compile results, judged strictly | both sides pass a **typecheck/compile-mode** checker. Syntax/transpile proves parsing (that's V0) → V1 `skipped`. No linter is wired in `verify.ts`; evidence says "lint: not run", never implies it |
| V2 differential trace | `verifyTranslation`, one stdin | stdout byte-identical (`verified`) |
| V3 property/fuzz | explicit `inputs` + seeded generated inputs (`generateFuzzInputs`, mulberry32; edge values 0/1/-1 first), each run via `runCode` on both sides; optional `property(input, srcOut, tgtOut)` predicate | every input ran ok on the source and matched on the target. Source-not-ok inputs are inconclusive → overall `skipped`, not pass on partial evidence |
| V4 model-check | **stub** | never. `modelCheckStub(scope)` records the scoped abstraction (state vars, bounds, properties) and stamps `stub` — no model checker is wired and the label says so |

Rules that keep the stamps honest:

- Every requested tier gets a stamp, including tiers not run because an
  earlier tier failed/refused (`skipped`, blocking tier named), unless
  `continueOnFail`. V4's stub is stamped regardless — recording scope
  costs nothing and claims nothing.
- Missing toolchain → `skipped` with the tool named (inherited from
  `verify.ts`), never a pass.
- `highestContiguousPassed(evidence)` counts only an unbroken pass run
  from V0: a V2 pass behind a skipped V1 reports V0, not V2.
- `checkTierClaim(evidence, "V2")` validates a "verified up to Vx" claim
  against the stamps; a V4 claim is always refused today.
- Counterexamples (`slop.counterexample/1`) record tier, route, full
  source, stdin, both stdouts/statuses, reason, and a replay spec.
  `replayCounterexample(ce)` re-runs `verifyTranslation` on the recorded
  stdin and reports whether it still reproduces.

Options: `upTo` (default `V4`), `stdin` (V2), `inputs`, `fuzzCount`
(default 4, capped at 64 inputs total), `fuzzSeed`, `generate`,
`property`, `modelScope`, `continueOnFail`, plus `timeoutMs` /
`allowLossy` / `tools` passed through to `verify.ts`.

Result: `{evidence, highestContiguousPassed, passedTiers, failedTiers,
skippedTiers, counterexamples, code, lossReport, verdict, summary}` where
verdict is `refused | failed | incomplete | passed-requested`
(`passed-requested` allows the V4 stub alongside passes — read the
summary, which prints every stamp, before quoting a tier).

## Observed (dev VM, 2026-12-28)

`bun test tests/loss-verify.test.ts` — 25 tests pass, including real
python3+bun runs: python→python stdin echo earns V0..V3 with V4 stub;
python→typescript with `tsc` forced missing stamps V1 `skipped`
(transpile only) while V2 passes, so contiguous-passed stays V0;
`input()` python→typescript fails V2 with a counterexample that replays
as reproduced; unparseable source stamps V0 `refused` and the rest
skipped/stub. No `tsc` on this VM, so `bun run typecheck` was not run —
the new files are exercised by bun test only. Not verified: any
toolchain beyond python3/bun/node on this machine.

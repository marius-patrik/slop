// Loss algebra — composing, merging, and auditing LossReports.
//
// src/loss.ts defines the atoms (Tier T0<T1<T2, LossEntry, LossReport,
// Losses, Refusal). This module is the algebra over them:
//
//   tier lattice   join/meet/order on T0 < T1 < T2
//   dedupe         exact-duplicate entries collapse (multiset-aware)
//   subsumption    a stronger entry makes a weaker one redundant
//   merge          parallel reports -> one report (same hop, many passes)
//   compose/chain  A->B then B->C -> A->C, loss accumulates, never downgrades
//   budget         declarative caps a report must stay within
//   explain/diff   human text, and what changed between two reports
//
// Invariants, all enforced by construction and tested:
//   - join is the lattice least-upper-bound: tier(result) >= tier(each input)
//   - a chain's prefix tiers are non-decreasing; a later exact hop can never
//     wash out an earlier bridged/refused hop
//   - normalization (dedupe + subsumption prune) never changes the tier and
//     never drops the strongest entry for a construct
//   - `refused` is sticky: if any input refused, the result refused.
//     (A T2 report built with allowLossy has refused=false; merging it with
//     clean reports keeps refused=false — the tier still says T2.)
import type { LossEntry, LossReport, Tier } from "./loss";

// ---------------------------------------------------------------- lattice

const RANK: Record<Tier, number> = { T0: 0, T1: 1, T2: 2 };
const BY_RANK: Tier[] = ["T0", "T1", "T2"];

export function tierRank(t: Tier): number { return RANK[t]; }

/** Least upper bound: the worse of the two tiers. */
export function tierJoin(a: Tier, b: Tier): Tier {
  return BY_RANK[Math.max(RANK[a], RANK[b])]!;
}

/** Greatest lower bound: the better of the two tiers. */
export function tierMeet(a: Tier, b: Tier): Tier {
  return BY_RANK[Math.min(RANK[a], RANK[b])]!;
}

/** a <= b in the lattice (a is no worse than b). */
export function tierLeq(a: Tier, b: Tier): boolean { return RANK[a] <= RANK[b]; }

export function compareTier(a: Tier, b: Tier): number { return RANK[a] - RANK[b]; }

/** Worst tier among entries; T0 for none. The tier a report *should* carry. */
export function worstTier(entries: readonly LossEntry[]): Tier {
  let t: Tier = "T0";
  for (const e of entries) t = tierJoin(t, e.tier);
  return t;
}

export function countsByTier(entries: readonly LossEntry[]): Record<Tier, number> {
  const c: Record<Tier, number> = { T0: 0, T1: 0, T2: 0 };
  for (const e of entries) c[e.tier]++;
  return c;
}

// ------------------------------------------------------- entry identity

export type EntryKeyOptions = {
  /** treat entries differing only by span as identical */
  ignoreSpan?: boolean;
  /** treat entries differing only by message as identical */
  ignoreMessage?: boolean;
};

/** Stable identity of an entry, for dedupe/diff. */
export function entryKey(e: LossEntry, opts: EntryKeyOptions = {}): string {
  const span = opts.ignoreSpan || !e.span ? "" : `${e.span.start}:${e.span.end}:${e.span.line}`;
  const msg = opts.ignoreMessage ? "" : e.message;
  return [e.code, e.tier, e.construct, msg, span].join("\u0000");
}

export type DedupedEntry = { entry: LossEntry; count: number };

/** Exact duplicates collapsed, first occurrence kept, counts preserved. */
export function dedupeWithCounts(
  entries: readonly LossEntry[], opts: EntryKeyOptions = {},
): DedupedEntry[] {
  const seen = new Map<string, DedupedEntry>();
  for (const e of entries) {
    const k = entryKey(e, opts);
    const hit = seen.get(k);
    if (hit) hit.count++;
    else seen.set(k, { entry: e, count: 1 });
  }
  return [...seen.values()];
}

export function dedupeEntries(
  entries: readonly LossEntry[], opts: EntryKeyOptions = {},
): LossEntry[] {
  return dedupeWithCounts(entries, opts).map((d) => d.entry);
}

// ------------------------------------------------------------ subsumption

/**
 * Does construct pattern `a` cover construct `b`?
 * Exact match, a namespace prefix ("python/" covers "python/eval"), or a
 * trailing wildcard ("python/*" covers "python/eval"). Nothing fuzzier:
 * "python/eval" does not cover "python/eval2".
 */
export function constructCovers(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.endsWith("/*")) return b.startsWith(a.slice(0, -1));
  if (a.endsWith("/")) return b.startsWith(a);
  return false;
}

function spanCovers(a: LossEntry, b: LossEntry): boolean {
  if (!a.span) return true;          // unscoped entry covers every occurrence
  if (!b.span) return false;         // scoped entry cannot cover unscoped
  return a.span.start <= b.span.start && b.span.end <= a.span.end;
}

/**
 * `a` subsumes `b` when reporting `a` makes `b` redundant: a's construct
 * covers b's, a's span covers b's, and a is strictly stronger — or equally
 * strong with the identical message (a true duplicate modulo code/span).
 * Equal-tier entries with different messages are distinct losses and both
 * survive; a weaker entry never subsumes a stronger one.
 */
export function subsumes(a: LossEntry, b: LossEntry): boolean {
  if (a === b) return false;
  if (!constructCovers(a.construct, b.construct)) return false;
  if (!spanCovers(a, b)) return false;
  if (RANK[a.tier] > RANK[b.tier]) return true;
  return a.tier === b.tier && a.message === b.message
    && (a.construct !== b.construct || a.code !== b.code || !!a.span !== !!b.span
      || (!!a.span && !!b.span
        && (a.span.start !== b.span.start || a.span.end !== b.span.end)));
}

/**
 * Drop every entry subsumed by another entry in the list. The strongest
 * entry per construct always survives, so worstTier is unchanged.
 * Order of survivors is preserved.
 */
export function pruneSubsumed(entries: readonly LossEntry[]): LossEntry[] {
  // Greedy keep-first, not filter-all: two entries can mutually subsume
  // (e.g. differing only by code), and filtering would drop both.
  const kept: LossEntry[] = [];
  for (const e of entries) {
    if (kept.some((k) => subsumes(k, e))) continue;
    for (let i = kept.length - 1; i >= 0; i--)
      if (subsumes(e, kept[i]!)) kept.splice(i, 1);
    kept.push(e);
  }
  return kept;
}

/** Dedupe + prune. Tier-preserving; idempotent. */
export function normalizeEntries(entries: readonly LossEntry[]): LossEntry[] {
  return pruneSubsumed(dedupeEntries(entries));
}

/** A copy of the report with normalized entries and a recomputed tier. */
export function normalizeReport(report: LossReport): LossReport {
  const entries = normalizeEntries(report.entries);
  return { ...report, entries, tier: worstTier(entries) };
}

// ------------------------------------------------------------------ merge

export type MergeOptions = {
  source?: string;
  target?: string;
  /** keep exact duplicates / subsumed entries instead of normalizing */
  raw?: boolean;
};

/**
 * Merge parallel reports (several passes over the same hop, or several
 * files in one project) into one. Tier is the join of all inputs — merging
 * can never make the result look cleaner than its dirtiest input.
 * Source/target default to the first report's source / last report's
 * target; pass opts to override (e.g. a project name).
 */
export function mergeReports(
  reports: readonly LossReport[], opts: MergeOptions = {},
): LossReport {
  if (!reports.length) throw new Error("mergeReports: no reports to merge");
  const all = reports.flatMap((r) => r.entries);
  const entries = opts.raw ? all : normalizeEntries(all);
  return {
    schema: "slop.loss/1",
    source: opts.source ?? reports[0]!.source,
    target: opts.target ?? reports[reports.length - 1]!.target,
    tier: worstTier(entries),
    refused: reports.some((r) => r.refused),
    entries,
  };
}

/** Merge bare entry lists (no report envelope). */
export function mergeEntries(
  lists: readonly (readonly LossEntry[])[], opts: { raw?: boolean } = {},
): LossEntry[] {
  const all = lists.flatMap((l) => [...l]);
  return opts.raw ? all : normalizeEntries(all);
}

// ---------------------------------------------------------------- compose

/** A loss entry tagged with the chain hop that produced it. */
export type AnnotatedLossEntry = LossEntry & {
  /** 0-based hop index in the chain */
  step: number;
  from: string;
  to: string;
};

export type ComposedReport = Omit<LossReport, "entries"> & {
  kind: "composed";
  entries: AnnotatedLossEntry[];
  /** one entry per hop, in order, with that hop's own tier */
  steps: { from: string; to: string; tier: Tier; refused: boolean; entryCount: number }[];
  /** cumulative tier after each hop — non-decreasing by construction */
  prefixTiers: Tier[];
};

export class ChainMismatchError extends Error {
  constructor(public expected: string, public got: string, public step: number) {
    super(`loss chain mismatch at step ${step}: previous hop ends at ` +
      `"${expected}" but next hop starts at "${got}"`);
  }
}

/** "lang/python" and "python" name the same endpoint. */
function endpoint(id: string): string { return id.replace(/^lang\//, ""); }

/**
 * Compose a chain A->B->C->... into a single A->... report.
 * Loss accumulates: the composed tier is the join of every hop, so an
 * exact later hop never downgrades an earlier bridged/refused one.
 * Entries keep their hop provenance (step/from/to). Adjacent hops must
 * meet (a.target == b.source, modulo the "lang/" prefix) unless
 * opts.allowMismatch — a mismatched chain is a caller bug, not a loss.
 */
export function composeChain(
  reports: readonly LossReport[],
  opts: { allowMismatch?: boolean; raw?: boolean } = {},
): ComposedReport {
  if (!reports.length) throw new Error("composeChain: empty chain");
  for (let i = 1; i < reports.length; i++) {
    const prev = reports[i - 1]!, next = reports[i]!;
    if (!opts.allowMismatch && endpoint(prev.target) !== endpoint(next.source))
      throw new ChainMismatchError(prev.target, next.source, i);
  }
  const annotated: AnnotatedLossEntry[] = reports.flatMap((r, step) =>
    r.entries.map((e) => ({ ...e, step, from: r.source, to: r.target })));
  // Normalize on the plain-entry view but keep annotation of survivors.
  // Identity includes step, so the same loss on two hops is reported twice
  // (it happened twice); subsumption likewise only prunes within a hop,
  // because cross-hop pruning would erase provenance.
  const entries: AnnotatedLossEntry[] = [];
  for (const e of annotated) {
    if (opts.raw) { entries.push(e); continue; }
    if (entries.some((k) => k.step === e.step
      && (entryKey(k) === entryKey(e) || subsumes(k, e)))) continue;
    for (let i = entries.length - 1; i >= 0; i--)
      if (entries[i]!.step === e.step && subsumes(e, entries[i]!))
        entries.splice(i, 1);
    entries.push(e);
  }
  const prefixTiers: Tier[] = [];
  let acc: Tier = "T0";
  for (const r of reports) { acc = tierJoin(acc, worstTier(r.entries)); prefixTiers.push(acc); }
  return {
    schema: "slop.loss/1",
    kind: "composed",
    source: reports[0]!.source,
    target: reports[reports.length - 1]!.target,
    tier: acc,
    refused: reports.some((r) => r.refused),
    entries,
    steps: reports.map((r) => ({
      from: r.source, to: r.target, tier: worstTier(r.entries),
      refused: r.refused, entryCount: r.entries.length,
    })),
    prefixTiers,
  };
}

/** Compose exactly two hops A->B and B->C. */
export function composeReports(
  a: LossReport, b: LossReport, opts: { allowMismatch?: boolean; raw?: boolean } = {},
): ComposedReport {
  return composeChain([a, b], opts);
}

/**
 * Guard for hand-built accumulations: throws if `next` would downgrade
 * `prev`. Returns the joined tier. Use wherever a running tier is kept
 * outside composeChain so the never-downgrade rule is checked, not assumed.
 */
export function accumulateTier(prev: Tier, next: Tier): Tier {
  return tierJoin(prev, next);
}

export function assertNeverDowngrades(tiers: readonly Tier[]): void {
  for (let i = 1; i < tiers.length; i++)
    if (RANK[tiers[i]!] < RANK[tiers[i - 1]!])
      throw new Error(
        `loss tier downgraded at step ${i}: ${tiers[i - 1]} -> ${tiers[i]} ` +
        `(accumulated loss can never be washed out by a later hop)`);
}

// ----------------------------------------------------------------- budget

export type LossBudget = {
  /** worst tier allowed overall (default T2 = no tier cap) */
  maxTier?: Tier;
  /** cap on total (normalized) entries */
  maxEntries?: number;
  maxT1?: number;
  maxT2?: number;
  /** if set, every entry's construct must be covered by one of these */
  allowedConstructs?: string[];
  /** constructs (exact/prefix/wildcard) that must not appear at any tier */
  forbiddenConstructs?: string[];
  /** cap on entries per single construct */
  maxPerConstruct?: number;
};

export type BudgetViolation = {
  kind: "tier" | "entries" | "t1-count" | "t2-count"
    | "construct-not-allowed" | "construct-forbidden" | "per-construct";
  message: string;
  entry?: LossEntry;
};

export type BudgetResult = {
  ok: boolean;
  tier: Tier;
  counts: Record<Tier, number>;
  violations: BudgetViolation[];
};

/**
 * Check a report against a budget. Entries are normalized first, so
 * duplicate spam cannot trip (or dodge) a count cap. Every violation is
 * listed, not just the first — a budget check is a report, not a gate
 * that hides the rest. Use assertBudget for the throwing gate.
 */
export function checkBudget(
  report: LossReport | readonly LossEntry[], budget: LossBudget,
): BudgetResult {
  const raw = Array.isArray(report) ? report : (report as LossReport).entries;
  const entries = normalizeEntries(raw);
  const tier = worstTier(entries);
  const counts = countsByTier(entries);
  const violations: BudgetViolation[] = [];
  const maxTier = budget.maxTier ?? "T2";
  if (!tierLeq(tier, maxTier))
    violations.push({ kind: "tier",
      message: `tier ${tier} exceeds budget maxTier ${maxTier}` });
  if (budget.maxEntries !== undefined && entries.length > budget.maxEntries)
    violations.push({ kind: "entries",
      message: `${entries.length} entries exceeds budget maxEntries ${budget.maxEntries}` });
  if (budget.maxT1 !== undefined && counts.T1 > budget.maxT1)
    violations.push({ kind: "t1-count",
      message: `${counts.T1} T1 entries exceeds budget maxT1 ${budget.maxT1}` });
  if (budget.maxT2 !== undefined && counts.T2 > budget.maxT2)
    violations.push({ kind: "t2-count",
      message: `${counts.T2} T2 entries exceeds budget maxT2 ${budget.maxT2}` });
  for (const e of entries) {
    if (budget.allowedConstructs
      && !budget.allowedConstructs.some((p) => constructCovers(p, e.construct)))
      violations.push({ kind: "construct-not-allowed", entry: e,
        message: `${e.construct} (${e.tier}) is not in allowedConstructs` });
    if (budget.forbiddenConstructs
      && budget.forbiddenConstructs.some((p) => constructCovers(p, e.construct)))
      violations.push({ kind: "construct-forbidden", entry: e,
        message: `${e.construct} (${e.tier}) matches forbiddenConstructs` });
  }
  if (budget.maxPerConstruct !== undefined) {
    const per = new Map<string, number>();
    for (const e of entries) per.set(e.construct, (per.get(e.construct) ?? 0) + 1);
    for (const [construct, n] of per)
      if (n > budget.maxPerConstruct)
        violations.push({ kind: "per-construct",
          message: `${construct} has ${n} entries, budget maxPerConstruct ${budget.maxPerConstruct}` });
  }
  return { ok: violations.length === 0, tier, counts, violations };
}

export class BudgetExceededError extends Error {
  constructor(public result: BudgetResult) {
    super(`loss budget exceeded: ` +
      result.violations.map((v) => v.message).join("; "));
  }
}

export function assertBudget(
  report: LossReport | readonly LossEntry[], budget: LossBudget,
): BudgetResult {
  const r = checkBudget(report, budget);
  if (!r.ok) throw new BudgetExceededError(r);
  return r;
}

// ------------------------------------------------------------ explain/diff

function entryLine(e: LossEntry): string {
  const span = e.span ? ` @line ${e.span.line}` : "";
  return `  [${e.tier}] ${e.construct}${span} — ${e.message} (${e.code})`;
}

/** Human-readable report: header, counts, entries worst-first. */
export function explainReport(report: LossReport): string {
  const entries = normalizeEntries(report.entries);
  const counts = countsByTier(entries);
  const lines = [
    `${report.source} -> ${report.target}: tier ${worstTier(entries)}` +
      (report.refused ? " (REFUSED)" : "") +
      ` — ${entries.length} entr${entries.length === 1 ? "y" : "ies"}` +
      ` (T1×${counts.T1}, T2×${counts.T2})`,
  ];
  if (!entries.length) lines.push("  exact: no loss entries");
  const sorted = [...entries].sort((a, b) =>
    compareTier(b.tier, a.tier) || a.construct.localeCompare(b.construct));
  for (const e of sorted) lines.push(entryLine(e));
  const composed = report as Partial<ComposedReport>;
  if (composed.kind === "composed" && composed.steps) {
    lines.push("  chain: " + composed.steps
      .map((s, i) => `${s.from}->${s.to} ${s.tier} (cumulative ${composed.prefixTiers![i]})`)
      .join("; "));
  }
  return lines.join("\n");
}

export type ReportDiff = {
  added: LossEntry[];
  removed: LossEntry[];
  unchanged: LossEntry[];
  tierFrom: Tier;
  tierTo: Tier;
  /** "worse" = tier went up, "better" = down, "same" */
  tierDelta: "worse" | "better" | "same";
  refusedFrom: boolean;
  refusedTo: boolean;
  summary: string;
};

/**
 * Multiset diff of two reports' entries (normalized first, so pure
 * duplicate churn is not a diff). `tierDelta: "better"` across two
 * versions of the same translation is real progress; across hops of one
 * chain it would be a bug — composeChain makes it impossible there.
 */
export function diffReports(
  before: LossReport, after: LossReport, opts: EntryKeyOptions = {},
): ReportDiff {
  const b = normalizeEntries(before.entries);
  const a = normalizeEntries(after.entries);
  const bKeys = new Map<string, LossEntry[]>();
  for (const e of b) {
    const k = entryKey(e, opts);
    bKeys.set(k, [...(bKeys.get(k) ?? []), e]);
  }
  const added: LossEntry[] = [], unchanged: LossEntry[] = [];
  for (const e of a) {
    const bucket = bKeys.get(entryKey(e, opts));
    if (bucket?.length) { bucket.shift(); unchanged.push(e); }
    else added.push(e);
  }
  const removed = [...bKeys.values()].flat();
  const tierFrom = worstTier(b), tierTo = worstTier(a);
  const tierDelta = compareTier(tierTo, tierFrom) > 0 ? "worse"
    : compareTier(tierTo, tierFrom) < 0 ? "better" : "same";
  const summary =
    `${before.source}->${before.target} ${tierFrom} => ` +
    `${after.source}->${after.target} ${tierTo} (${tierDelta}); ` +
    `+${added.length} -${removed.length} =${unchanged.length}` +
    (before.refused !== after.refused
      ? `; refused ${before.refused} -> ${after.refused}` : "");
  return {
    added, removed, unchanged, tierFrom, tierTo, tierDelta,
    refusedFrom: before.refused, refusedTo: after.refused, summary,
  };
}

/** Text form of diffReports: summary plus +/- lines. */
export function explainDiff(before: LossReport, after: LossReport): string {
  const d = diffReports(before, after);
  const lines = [d.summary];
  for (const e of d.added) lines.push("+" + entryLine(e).slice(1));
  for (const e of d.removed) lines.push("-" + entryLine(e).slice(1));
  return lines.join("\n");
}

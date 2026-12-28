// Verification tiers V0..V4 — stamped evidence, honest labels.
//
// src/verify.ts does the real work (compileCheck / runCode /
// verifyTranslation with real toolchains, missing tool = skipped, never a
// pass). This module organizes that work into tiers and stamps each tier
// with an evidence object saying exactly what ran and what it proved:
//
//   V0 parse            both sides parse (checker ran, any mode)
//   V1 type/lint        both sides pass a typecheck/compile-mode checker.
//                       A syntax/transpile check does NOT earn V1, and no
//                       linter is wired yet — the evidence says so.
//   V2 differential     one trace: same stdin, stdout byte-identical
//                       (verifyTranslation)
//   V3 property/fuzz    many inputs (explicit + seeded generated) run
//                       differentially; first counterexample is recorded
//                       as a replayable record
//   V4 model-check      STUB. Scoped abstraction is recorded, no model
//                       checker is wired, status is "stub", never "pass".
//                       A V4 claim can never be earned by this runner.
//
// A tier is only ever "pass" when its check actually ran and succeeded.
// Skipped/stub/refused/fail are distinct stamps, and highestContiguousPassed
// only counts an unbroken run of passes from V0 — a V2 pass behind a
// skipped V1 is reported as exactly that, not rounded up.
import type { LossReport } from "./loss";
import { tryTranslate } from "./translate";
import {
  compileCheck, runCode, verifyTranslation,
  type CompileResult, type VerifyOptions, type VerifyResult,
} from "./verify";

export type VerifyTier = "V0" | "V1" | "V2" | "V3" | "V4";
export const VERIFY_TIERS: VerifyTier[] = ["V0", "V1", "V2", "V3", "V4"];

const TIER_RANK: Record<VerifyTier, number> = { V0: 0, V1: 1, V2: 2, V3: 3, V4: 4 };
export function verifyTierRank(t: VerifyTier): number { return TIER_RANK[t]; }

export const TIER_NAMES: Record<VerifyTier, string> = {
  V0: "parse",
  V1: "type/lint",
  V2: "differential trace",
  V3: "property/fuzz",
  V4: "model-check (scoped abstraction)",
};

export type EvidenceStatus = "pass" | "fail" | "skipped" | "stub" | "refused";

export type Counterexample = {
  schema: "slop.counterexample/1";
  tier: VerifyTier;
  from: string;
  to: string;
  /** full source program — replay needs it; treat as user code */
  source: string;
  stdin: string;
  sourceStdout: string | null;
  targetStdout: string | null;
  sourceStatus: string | null;
  targetStatus: string | null;
  reason: string;
  /** how to replay: feed `stdin` to both sides again */
  replay: { kind: "verifyTranslation"; from: string; to: string; stdin: string };
};

export type TierEvidence = {
  schema: "slop.verify-evidence/1";
  tier: VerifyTier;
  name: string;
  status: EvidenceStatus;
  /** true iff status === "pass" — the only stamp that earns the tier */
  passed: boolean;
  /** honest one-liner, e.g. "V1 type/lint — SKIPPED: only transpile check available" */
  label: string;
  /** what actually ran (tool/mode/inputs), or why nothing did */
  detail: string;
  durationMs: number;
  counterexample?: Counterexample;
  /** tier-specific payload (compile results, input counts, model scope...) */
  data?: Record<string, unknown>;
};

export function stampEvidence(
  tier: VerifyTier, status: EvidenceStatus, detail: string,
  extra: Partial<Pick<TierEvidence, "durationMs" | "counterexample" | "data">> = {},
): TierEvidence {
  const stamp = status === "pass" ? "pass"
    : status === "stub" ? "STUB — not run, not a pass"
    : status.toUpperCase();
  return {
    schema: "slop.verify-evidence/1",
    tier, name: TIER_NAMES[tier], status,
    passed: status === "pass",
    label: `${tier} ${TIER_NAMES[tier]} — ${stamp}: ${detail}`,
    detail,
    durationMs: extra.durationMs ?? 0,
    ...(extra.counterexample ? { counterexample: extra.counterexample } : {}),
    ...(extra.data ? { data: extra.data } : {}),
  };
}

/** Highest tier T such that V0..T all passed; null if even V0 didn't. */
export function highestContiguousPassed(
  evidence: readonly TierEvidence[],
): VerifyTier | null {
  const byTier = new Map(evidence.map((e) => [e.tier, e]));
  let highest: VerifyTier | null = null;
  for (const t of VERIFY_TIERS) {
    if (!byTier.get(t)?.passed) break;
    highest = t;
  }
  return highest;
}

export type TierClaimCheck = { ok: boolean; reason: string };

/**
 * Can this evidence honestly support "verified up to tier X"?
 * Requires an unbroken pass run V0..X. V4 always fails the claim today:
 * the model-check tier is a stub, so no evidence can earn it.
 */
export function checkTierClaim(
  evidence: readonly TierEvidence[], claimed: VerifyTier,
): TierClaimCheck {
  if (claimed === "V4")
    return { ok: false, reason: "V4 model-check is a stub — no model checker is wired, so a V4 claim can never be earned yet" };
  const byTier = new Map(evidence.map((e) => [e.tier, e]));
  for (const t of VERIFY_TIERS) {
    if (TIER_RANK[t] > TIER_RANK[claimed]) break;
    const e = byTier.get(t);
    if (!e) return { ok: false, reason: `no evidence stamped for ${t}` };
    if (!e.passed)
      return { ok: false, reason: `${t} is "${e.status}", not pass (${e.detail})` };
  }
  return { ok: true, reason: `V0..${claimed} all passed` };
}

export function summarizeEvidence(evidence: readonly TierEvidence[]): string {
  const highest = highestContiguousPassed(evidence);
  const lines = evidence.map((e) => e.label);
  lines.push(highest
    ? `highest contiguous passed tier: ${highest}`
    : "highest contiguous passed tier: none (V0 did not pass)");
  return lines.join("\n");
}

// ------------------------------------------------------------- fuzz inputs

/** Deterministic PRNG (mulberry32) — same seed, same fuzz inputs, always. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic stdin fuzz inputs: 1-3 lines of small integers (plus the
 * classic edge values 0, 1, -1 first). Suitable for numeric-stdin programs;
 * pass explicit `inputs` or a `generate` fn for anything else.
 */
export function generateFuzzInputs(seed = 1, count = 8): string[] {
  const rand = seededRandom(seed);
  const edges = ["0\n", "1\n", "-1\n", "0\n0\n"];
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    if (i < edges.length) { out.push(edges[i]!); continue; }
    const lines = 1 + Math.floor(rand() * 3);
    const nums = Array.from({ length: lines },
      () => String(Math.floor(rand() * 201) - 100));
    out.push(nums.join("\n") + "\n");
  }
  return out;
}

// ------------------------------------------------------------------- V4

export type ModelScope = {
  /** state variables in the abstraction */
  stateVars?: string[];
  /** bounds, e.g. { n: [0, 10] } */
  bounds?: Record<string, [number, number]>;
  /** properties that WOULD be checked */
  properties?: string[];
  /** free-text description of the abstraction */
  abstraction?: string;
};

/**
 * V4 model-check: scoped-abstraction STUB. Records the scope that would be
 * checked and stamps "stub". There is no model checker behind this — the
 * evidence says so in its label, and checkTierClaim refuses V4 claims.
 * Do not upgrade this stamp without wiring a real checker.
 */
export function modelCheckStub(scope?: ModelScope): TierEvidence {
  const scoped = scope && (scope.stateVars?.length || scope.properties?.length
    || scope.abstraction);
  return stampEvidence("V4", "stub",
    scoped
      ? `scoped abstraction recorded (${scope!.properties?.length ?? 0} properties, ` +
        `${scope!.stateVars?.length ?? 0} state vars) but NO model checker is wired — nothing was checked`
      : "no model scope supplied and no model checker is wired — nothing was checked",
    { data: { stub: true, scope: scope ?? null } });
}

// ----------------------------------------------------------------- runner

export type VerifyTiersOptions = {
  /** highest tier to attempt (default V4, whose stamp is the honest stub) */
  upTo?: VerifyTier;
  /** stdin for the V2 differential trace (default "") */
  stdin?: string;
  /** explicit V3 inputs; combined with generated fuzz inputs */
  inputs?: string[];
  /** generated V3 inputs count (default 4; 0 = explicit inputs only) */
  fuzzCount?: number;
  fuzzSeed?: number;
  /** custom V3 input generator, overrides generateFuzzInputs */
  generate?: (seed: number, count: number) => string[];
  /**
   * V3 property: return false / an error string to fail that input even if
   * stdout matched. Receives the input and both stdouts.
   */
  property?: (input: string, sourceStdout: string, targetStdout: string) =>
    boolean | string;
  /** V4 scoped abstraction to record in the stub evidence */
  modelScope?: ModelScope;
  /** keep going after a fail/refused instead of stamping the rest skipped */
  continueOnFail?: boolean;
  timeoutMs?: number;
  allowLossy?: boolean;
  /** binary overrides, passed through to verify.ts (tests/CI) */
  tools?: VerifyOptions["tools"];
};

export type VerifyTiersResult = {
  schema: "slop.verify-tiers/1";
  from: string;
  to: string;
  evidence: TierEvidence[];
  highestContiguousPassed: VerifyTier | null;
  passedTiers: VerifyTier[];
  failedTiers: VerifyTier[];
  skippedTiers: VerifyTier[];
  counterexamples: Counterexample[];
  /** emitted target code, "" when translation was refused */
  code: string;
  lossReport?: LossReport;
  verdict: "refused" | "failed" | "incomplete" | "passed-requested";
  summary: string;
};

function counterexample(
  tier: VerifyTier, source: string, from: string, to: string, stdin: string,
  r: { sourceStdout: string | null; targetStdout: string | null;
       sourceStatus: string | null; targetStatus: string | null; reason: string },
): Counterexample {
  return {
    schema: "slop.counterexample/1", tier, from, to, source, stdin,
    sourceStdout: r.sourceStdout, targetStdout: r.targetStdout,
    sourceStatus: r.sourceStatus, targetStatus: r.targetStatus,
    reason: r.reason,
    replay: { kind: "verifyTranslation", from, to, stdin },
  };
}

/**
 * Replay a recorded counterexample through verifyTranslation.
 * `reproduced` is true when the same stdin still fails to verify
 * (mismatch / run-failed / compile-failed) — a counterexample that no
 * longer reproduces means the bug is fixed or the record is stale,
 * and the result says which status it got instead.
 */
export async function replayCounterexample(
  ce: Counterexample, opts: VerifyOptions = {},
): Promise<{ reproduced: boolean; result: VerifyResult }> {
  const result = await verifyTranslation(ce.source, ce.from, ce.to,
    { ...opts, stdin: ce.stdin });
  return {
    reproduced: result.status === "mismatch"
      || result.status === "run-failed" || result.status === "compile-failed",
    result,
  };
}

const STRONG_MODES = new Set(["typecheck", "compile"]);

function compileSummary(c: CompileResult): string {
  // An executing checker (jq/esoteric interpreters) failing may be a
  // runtime crash during the check, not a parse failure — V0 evidence
  // must not read as "does not parse" when the checker ran the code.
  // (expect left this class: its checker no longer executes, so an
  // expect V0 failure is structural and its runtime crashes land in V2.)
  const caveat = c.executesCode && c.status === "failed"
    ? " [executing checker — may be a runtime failure, not parse]"
    : c.executesCode && c.status === "ok"
      ? " [executing checker — code ran during the check]"
      : "";
  return `${c.lang}: ${c.status}${c.mode ? ` (${c.mode} via ${c.tool})` : ""} — ${c.reason}${caveat}`;
}

/**
 * Run tiers V0..upTo for one translation, orchestrating verify.ts.
 * Every requested tier gets a stamp, including tiers not run because an
 * earlier tier failed/refused (stamped skipped, reason named) — unless
 * continueOnFail, in which case each tier is attempted on its own merits.
 */
export async function runVerifyTiers(
  source: string, from: string, to: string, opts: VerifyTiersOptions = {},
): Promise<VerifyTiersResult> {
  const upTo = opts.upTo ?? "V4";
  const wanted = VERIFY_TIERS.filter((t) => TIER_RANK[t] <= TIER_RANK[upTo]);
  const vopts: VerifyOptions = {
    timeoutMs: opts.timeoutMs, allowLossy: opts.allowLossy, tools: opts.tools,
  };
  const evidence: TierEvidence[] = [];
  let blockedBy: TierEvidence | null = null;
  const stampBlocked = (tier: VerifyTier) => stampEvidence(tier, "skipped",
    `not run: ${blockedBy!.tier} ${blockedBy!.status} (${blockedBy!.detail})`);

  // Translate once; V0/V1 share its code + compile results, V3 reuses code.
  const t0 = performance.now();
  const translated = tryTranslate(source, from, to, { allowLossy: opts.allowLossy });
  const refused = "refused" in translated && translated.refused;
  const code = refused ? "" : (translated as { code: string }).code;
  const lossReport = translated.report;

  let sourceCompile: CompileResult | null = null;
  let targetCompile: CompileResult | null = null;
  if (!refused && wanted.some((t) => t === "V0" || t === "V1")) {
    sourceCompile = await compileCheck(source, from, vopts);
    targetCompile = await compileCheck(code, to, vopts);
  }

  for (const tier of wanted) {
    if (blockedBy && !opts.continueOnFail && tier !== "V4") {
      evidence.push(stampBlocked(tier));
      continue;
    }
    const start = performance.now();
    const done = (e: TierEvidence) => {
      evidence.push(e);
      if ((e.status === "fail" || e.status === "refused") && !blockedBy)
        blockedBy = e;
    };

    if (tier === "V0" || tier === "V1") {
      if (refused) {
        done(stampEvidence(tier, "refused",
          `translation refused (loss tier ${lossReport.tier}): ` +
          lossReport.entries.filter((e) => e.tier === "T2")
            .map((e) => e.construct).join(", ") || "T2",
          { durationMs: Math.round(performance.now() - t0),
            data: { lossReport } }));
        continue;
      }
      const sc = sourceCompile!, tc = targetCompile!;
      const data = { sourceCompile: sc, targetCompile: tc, lossTier: lossReport.tier };
      const ms = Math.round(performance.now() - start);
      if (tier === "V0") {
        if (sc.status === "failed" || tc.status === "failed")
          done(stampEvidence(tier, "fail",
            [sc, tc].filter((c) => c.status === "failed").map(compileSummary).join("; "),
            { durationMs: ms, data }));
        else if (sc.status === "skipped" || tc.status === "skipped")
          done(stampEvidence(tier, "skipped",
            [sc, tc].filter((c) => c.status === "skipped").map(compileSummary).join("; "),
            { durationMs: ms, data }));
        else
          done(stampEvidence(tier, "pass",
            `both sides parse — ${compileSummary(sc)}; ${compileSummary(tc)}`,
            { durationMs: ms, data }));
      } else {
        // V1: only a typecheck/compile-mode check earns it. Syntax or
        // transpile proves parsing (that's V0), not types. No linter is
        // wired in verify.ts, so lint is named as not run, never implied.
        const weak = [sc, tc].filter((c) => c.status === "ok" && !STRONG_MODES.has(c.mode ?? ""));
        if (sc.status === "failed" || tc.status === "failed")
          done(stampEvidence(tier, "fail",
            [sc, tc].filter((c) => c.status === "failed").map(compileSummary).join("; "),
            { durationMs: ms, data }));
        else if (sc.status === "skipped" || tc.status === "skipped")
          done(stampEvidence(tier, "skipped",
            [sc, tc].filter((c) => c.status === "skipped").map(compileSummary).join("; "),
            { durationMs: ms, data }));
        else if (weak.length)
          done(stampEvidence(tier, "skipped",
            `only ${weak.map((c) => `${c.lang} ${c.mode}`).join(", ")} check available — ` +
            `that proves parsing, not types; V1 not earned (lint: not run, no linter wired)`,
            { durationMs: ms, data }));
        else
          done(stampEvidence(tier, "pass",
            `both sides pass strong check — ${compileSummary(sc)}; ${compileSummary(tc)} ` +
            `(lint: not run, no linter wired)`,
            { durationMs: ms, data }));
      }
      continue;
    }

    if (tier === "V2") {
      const stdin = opts.stdin ?? "";
      const r = await verifyTranslation(source, from, to, { ...vopts, stdin });
      const ms = Math.round(performance.now() - start);
      if (r.status === "verified")
        done(stampEvidence(tier, "pass",
          `differential trace identical on stdin ${JSON.stringify(stdin)} — ${r.reason}`,
          { durationMs: ms, data: { verifyStatus: r.status, stdin } }));
      else if (r.status === "skipped")
        done(stampEvidence(tier, "skipped", r.reason,
          { durationMs: ms, data: { verifyStatus: r.status, stdin } }));
      else if (r.status === "refused")
        done(stampEvidence(tier, "refused", r.reason,
          { durationMs: ms, data: { verifyStatus: r.status, stdin } }));
      else
        done(stampEvidence(tier, "fail", r.reason, {
          durationMs: ms,
          data: { verifyStatus: r.status, stdin },
          counterexample: counterexample(tier, source, from, to, stdin, {
            sourceStdout: r.sourceOut ?? r.sourceRun?.stdout ?? null,
            targetStdout: r.targetOut ?? r.targetRun?.stdout ?? null,
            sourceStatus: r.sourceRun?.status ?? null,
            targetStatus: r.targetRun?.status ?? null,
            reason: r.reason,
          }),
        }));
      continue;
    }

    if (tier === "V3") {
      if (refused) {
        done(stampEvidence(tier, "refused",
          "translation refused — no emitted code to fuzz",
          { data: { lossReport } }));
        continue;
      }
      const fuzzCount = opts.fuzzCount ?? 4;
      const seed = opts.fuzzSeed ?? 1;
      const generated = fuzzCount > 0
        ? (opts.generate ?? generateFuzzInputs)(seed, fuzzCount) : [];
      const inputs = [...(opts.inputs ?? []), ...generated].slice(0, 64);
      if (!inputs.length) {
        done(stampEvidence(tier, "skipped",
          "no V3 inputs (inputs empty and fuzzCount 0) — nothing was fuzzed"));
        continue;
      }
      let passed = 0, inconclusive = 0;
      let ce: Counterexample | undefined;
      let failReason = "";
      for (const input of inputs) {
        const sRun = await runCode(source, from, { ...vopts, stdin: input });
        if (sRun.status !== "ok") { inconclusive++; continue; }
        const tRun = await runCode(code, to, { ...vopts, stdin: input });
        // Target could not run at all (missing toolchain / no entry
        // point): inconclusive, never a counterexample — a skipped run
        // is absence of evidence, not evidence of divergence. The
        // reason is kept so the V3 stamp names the missing tool.
        if (tRun.status === "skipped") {
          inconclusive++;
          if (!failReason) failReason = `target not run: ${tRun.reason}`;
          continue;
        }
        const prop = opts.property?.(input, sRun.stdout, tRun.stdout);
        const propFail = prop === false || typeof prop === "string";
        if (tRun.status !== "ok" || tRun.stdout !== sRun.stdout || propFail) {
          failReason = propFail
            ? `property failed on stdin ${JSON.stringify(input)}` +
              (typeof prop === "string" ? `: ${prop}` : "")
            : tRun.status !== "ok"
              ? `target run ${tRun.status} on stdin ${JSON.stringify(input)}: ${tRun.reason}`
              : `stdout differs on stdin ${JSON.stringify(input)}: ` +
                `source ${JSON.stringify(sRun.stdout)} vs target ${JSON.stringify(tRun.stdout)}`;
          ce = counterexample(tier, source, from, to, input, {
            sourceStdout: sRun.stdout, targetStdout: tRun.stdout,
            sourceStatus: sRun.status, targetStatus: tRun.status,
            reason: failReason,
          });
          break;
        }
        passed++;
      }
      const ms = Math.round(performance.now() - start);
      const data = { inputs: inputs.length, passed, inconclusive, seed };
      if (ce)
        done(stampEvidence(tier, "fail",
          `${failReason} (${passed} passed before it, seed ${seed})`,
          { durationMs: ms, data, counterexample: ce }));
      else if (inconclusive > 0)
        done(stampEvidence(tier, "skipped",
          `${passed}/${inputs.length} inputs matched but ${inconclusive} were ` +
          `inconclusive (${failReason || "source did not run ok"}) — V3 not earned on partial evidence`,
          { durationMs: ms, data }));
      else
        done(stampEvidence(tier, "pass",
          `${passed}/${inputs.length} inputs differential-identical ` +
          `(${(opts.inputs ?? []).length} explicit + ${generated.length} generated, seed ${seed})`,
          { durationMs: ms, data }));
      continue;
    }

    // V4 — always the honest stub, even when earlier tiers blocked:
    // recording the scope costs nothing and the stamp claims nothing.
    done(modelCheckStub(opts.modelScope));
  }

  const highest = highestContiguousPassed(evidence);
  const counterexamples = evidence
    .map((e) => e.counterexample).filter((c): c is Counterexample => !!c);
  const verdict: VerifyTiersResult["verdict"] =
    evidence.some((e) => e.status === "refused") ? "refused"
    : evidence.some((e) => e.status === "fail") ? "failed"
    : evidence.every((e) => e.passed || e.status === "stub")
      && evidence.some((e) => e.passed) ? "passed-requested"
    : "incomplete";
  return {
    schema: "slop.verify-tiers/1",
    from, to, evidence,
    highestContiguousPassed: highest,
    passedTiers: evidence.filter((e) => e.passed).map((e) => e.tier),
    failedTiers: evidence.filter((e) => e.status === "fail").map((e) => e.tier),
    skippedTiers: evidence.filter((e) => e.status === "skipped").map((e) => e.tier),
    counterexamples,
    code, lossReport, verdict,
    summary: summarizeEvidence(evidence),
  };
}

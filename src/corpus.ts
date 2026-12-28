// Differential corpus: fixed programs translated to every target language,
// compile-checked and run against the source's stdout. A case that fails on
// a machine WITH the toolchain is a real emitter bug; a case on a machine
// without it reports "skipped" and names the missing tool — never green.
import { listPresets } from "./preset";
import {
  VERIFIABLE_LANGS, canonicalLang, toolchainInventory, verifyTranslation,
  type ToolchainInfo, type VerifyOptions, type VerifyResult, type VerifyStatus,
} from "./verify";

export type CorpusCase = {
  name: string;
  from: string;
  source: string;
  /** targets to try; default: every registered language except `from` */
  to?: string[];
  stdin?: string;
  /** if set, source stdout must equal this too (guards corpus rot) */
  expectedStdout?: string;
};

export type CorpusEntry = {
  case: string;
  from: string;
  to: string;
  status: VerifyStatus;
  reason: string;
  /** target compile mode/tool actually used, when it ran */
  checkMode: string | null;
  checkTool: string | null;
  /** wall time for this entry (shared/cached source work counts once,
   *  on whichever entry triggered it) */
  durationMs: number;
  result: VerifyResult;
};

export type CorpusReport = {
  entries: CorpusEntry[];
  summary: Record<VerifyStatus, number> & { total: number };
  toolchains: ToolchainInfo[];
  durationMs: number;
  /** jobs before sharding; entries.length is this shard's slice */
  totalJobs: number;
  shard: { index: number; count: number } | null;
};

export type CorpusOptions = VerifyOptions & {
  /** restrict every case to these targets (overrides case.to) */
  targets?: string[];
  /** max entries in flight; compilers are heavy, default 4 (measured: 8 gave no
   *  wall win on a loaded 1.5-CPU VM and stretches per-compile latency
   *  toward the timeout; raise it on many-core CI) */
  concurrency?: number;
  /** run only shard `index` of `count` (0-based). Jobs are dealt
   *  round-robin so shards balance slow targets instead of one shard
   *  getting a whole case. Union of all shards = full corpus, disjoint.
   *  For CI matrices / staying under a wall-clock budget per process. */
  shard?: { index: number; count: number };
  /** called as entries finish (done, total in this shard) */
  onProgress?: (done: number, total: number) => void;
};

/** Presets that can execute a program (not markup/data/schema/proof/HDL).
 *  Derived from the verify specs so the two never drift. */
// Derived from the verify SPECS, not listPresets(): spec-driven presets
// (kotlin/swift) register lazily depending on import order, which made
// this list 51 or 53 depending on the entry point. Specs are static.
export const EXECUTABLE_TARGETS: string[] = toolchainInventory(VERIFIABLE_LANGS)
  .filter((t) => t.executable).map((t) => t.lang);

/** Built-in corpus. Sources are Python/TypeScript/JavaScript so they run
 *  anywhere bun + python3 exist; the first cases target the full language
 *  matrix, the construct cases (classes/async/errors/collections/strings)
 *  target executable languages only — embedding them in a document proves
 *  nothing. A case the parser/emitter cannot do yet reports refused /
 *  mismatch per target: that is the corpus doing its job, not rot (each
 *  case pins expectedStdout for the source itself). */
export const CORPUS: CorpusCase[] = [
  {
    name: "add-clamp-sum",
    from: "python",
    expectedStdout: "5\n10\n55\n",
    source: `def add(a: int, b: int) -> int:
    return a + b

def clamp(value: int, lo: int, hi: int) -> int:
    if value < lo:
        return lo
    elif value > hi:
        return hi
    return value

def sum_to(n: int) -> int:
    total = 0
    for i in range(1, n + 1):
        total += i
    return total

print(add(2, 3))
print(clamp(15, 0, 10))
print(sum_to(10))
`,
  },
  {
    name: "fib-classify-interp",
    from: "python",
    expectedStdout: "120\n55\nfizzbuzz\nsum=120 fib=55\n",
    source: `def fib(n: int) -> int:
    if n < 2:
        return n
    return fib(n - 1) + fib(n - 2)

def classify(n: int) -> str:
    if n % 15 == 0:
        return "fizzbuzz"
    elif n % 3 == 0:
        return "fizz"
    elif n % 5 == 0:
        return "buzz"
    return "plain"

total = 0
for i in range(1, 16):
    total += i
print(total)
print(fib(10))
print(classify(15))
print(f"sum={total} fib={fib(10)}")
`,
  },
  {
    name: "arrays-while",
    from: "python",
    expectedStdout: "3\n32\n45\n",
    source: `def count_even(xs: list[int]) -> int:
    n = 0
    for x in xs:
        if x % 2 == 0:
            n += 1
    return n

nums = [3, 8, 15, 16, 23, 42]
print(count_even(nums))
i = 0
acc = 1
while i < 5:
    acc *= 2
    i += 1
print(acc)
print(nums[0] + nums[5])
`,
  },
  {
    // TS `number` is IR float: typed targets diverge (float formatting) / fail on `const`
    // in a loop (go), so this case only claims the JS pair. The float
    // divergence is asserted as a mismatch in tests/verify.test.ts.
    name: "ts-gcd-strings",
    from: "typescript",
    to: ["javascript"],
    expectedStdout: "12\nhello slop\n",
    source: `export function gcd(a: number, b: number): number {
  let x = a;
  let y = b;
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x;
}
export function greet(name: string): string {
  return \`hello \${name}\`;
}
console.log(gcd(48, 36));
console.log(greet("slop"));
`,
  },
  {
    name: "strings-concat",
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "slop!\nabcd\nhello-slop\n",
    source: `def shout(s: str) -> str:
    return s + "!"

name = "slop"
print(shout(name))
print("ab" + "cd")
print("hello" + "-" + name)
`,
  },
  {
    // dict + list index/for. append()/len() are deliberately not used:
    // they currently emit untranslated (nums.append / len(nums)) and
    // run-fail on TS/JS — see docs/VERIFY.md. This case pins what works.
    name: "collections-dict-list",
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "3\n26\n6\n",
    source: `counts = {"a": 1, "b": 2}
print(counts["a"] + counts["b"])
nums = [5, 3, 8, 1, 9]
total = 0
for n in nums:
    total += n
print(total)
print(nums[0] + nums[3])
`,
  },
  {
    // Classes: Python parser currently refuses class definitions (T2
    // Python/parse) on every target — entries report refused until the
    // parser grows classes, then this case starts verifying/mismatching
    // for real. Source stdout pinned so the case itself cannot rot.
    name: "classes-counter",
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "15\n16\n",
    source: `class Counter:
    def __init__(self, start: int):
        self.value = start
    def bump(self, by: int) -> int:
        self.value += by
        return self.value

c = Counter(10)
print(c.bump(5))
print(c.bump(1))
`,
  },
  {
    // Errors: try/except likewise refused by the Python parser today
    // (T2 Python/parse); same contract as classes-counter.
    name: "errors-try-except",
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "5\n-1\n",
    source: `def safe_div(a: int, b: int) -> int:
    try:
        return a // b
    except ZeroDivisionError:
        return -1

print(safe_div(10, 2))
print(safe_div(10, 0))
`,
  },
  {
    // Async: JS source (Python asyncio.run emission does not survive
    // translation today). Targets executable languages; targets without
    // async refuse or mismatch honestly.
    name: "async-fetch",
    from: "javascript",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "42\n",
    source: `async function fetchDouble(n) {
  return n * 2;
}
async function main() {
  console.log(await fetchDouble(21));
}
main();
`,
  },
];

const STATUSES: VerifyStatus[] = [
  "verified", "compile-ok", "mismatch", "compile-failed",
  "run-failed", "skipped", "refused",
];

/**
 * Run cases × targets through verifyTranslation. Entries are returned in
 * deterministic (case, target) order regardless of completion order.
 */
export async function runCorpus(
  cases: CorpusCase[] = CORPUS, opts: CorpusOptions = {},
): Promise<CorpusReport> {
  if (opts.shard && (!Number.isInteger(opts.shard.count) || opts.shard.count < 1
      || !Number.isInteger(opts.shard.index)
      || opts.shard.index < 0 || opts.shard.index >= opts.shard.count))
    throw new Error(`invalid shard ${JSON.stringify(opts.shard)} (need 0 <= index < count)`);
  const t0 = performance.now();
  const allLangs = listPresets().map((p) => canonicalLang(p.id));
  // Keep the preset REF alongside the label: bare "v" is a verilog alias
  // in the preset registry, so Vlang is only reachable as "lang/v" —
  // canonicalizing first would silently turn the v entry into a second
  // verilog entry. Same for EXECUTABLE_TARGETS' "v".
  const jobs: { c: CorpusCase; to: string; ref: string }[] = [];
  for (const c of cases) {
    const refs = opts.targets ?? c.to ?? listPresets().map((p) => p.id);
    const seen = new Set<string>();
    const targets = refs
      .map((r) => ({ ref: r === "v" ? "lang/v" : r, to: canonicalLang(r === "v" ? "lang/v" : r) }))
      .filter(({ to }) => to !== canonicalLang(c.from) && !seen.has(to) && seen.add(to))
      .sort((a, b) => a.to.localeCompare(b.to));
    for (const t of targets) jobs.push({ c, ...t });
  }
  const totalJobs = jobs.length;
  const shardJobs = opts.shard
    ? jobs.filter((_, i) => i % opts.shard!.count === opts.shard!.index)
    : jobs;
  // One source cache for the whole run: each case's source compiles/runs
  // once, not once per target (was ~90% of wall time; full corpus blew
  // a 60s budget at concurrency 4 despite most entries never spawning).
  const sourceCache = opts.sourceCache ?? new Map();

  const entries: CorpusEntry[] = new Array(shardJobs.length);
  let next = 0, done = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(opts.concurrency ?? 4, shardJobs.length || 1)) },
    async () => {
      while (next < shardJobs.length) {
        const i = next++;
        const { c, to, ref } = shardJobs[i]!;
        const entryT0 = performance.now();
        let result = await verifyTranslation(c.source, c.from, ref,
          { ...opts, sourceCache, stdin: c.stdin ?? opts.stdin });
        // Corpus rot guard: source itself must print what the case claims.
        if (c.expectedStdout !== undefined && result.sourceOut !== undefined
            && result.sourceOut !== c.expectedStdout
            && result.status === "verified") {
          result = { ...result, verified: false, status: "mismatch",
            reason: `corpus case "${c.name}" source stdout ${JSON.stringify(result.sourceOut)} ` +
              `!= expectedStdout ${JSON.stringify(c.expectedStdout)}` };
        }
        entries[i] = {
          case: c.name, from: canonicalLang(c.from), to,
          status: result.status, reason: result.reason,
          checkMode: result.targetCompile?.mode ?? null,
          checkTool: result.targetCompile?.tool ?? null,
          durationMs: Math.round(performance.now() - entryT0),
          result,
        };
        opts.onProgress?.(++done, shardJobs.length);
      }
    });
  await Promise.all(workers);

  const summary = { total: entries.length } as CorpusReport["summary"];
  for (const s of STATUSES) summary[s] = entries.filter((e) => e.status === s).length;
  return {
    entries, summary,
    // Union, not presets-only: spec-only languages (kotlin/swift) must
    // show in the inventory or coverage counts silently exclude them.
    toolchains: toolchainInventory([...new Set([...allLangs, ...VERIFIABLE_LANGS])], opts),
    durationMs: Math.round(performance.now() - t0),
    totalJobs, shard: opts.shard ?? null,
  };
}

export type RefusalGroup = {
  construct: string;
  /** entries carrying this T2 construct (an entry can carry several) */
  entries: number;
  cases: string[];
  /** distinct targets blocked — the leverage number: one shared-construct
   *  fix (template/fn: 21 targets) beats 21 single-target subsets */
  targets: number;
  /** parse = source-side construct, emit = target-side, shared = neither
   *  (cross-target construct), crash/no-preset = not a T2 at all */
  side: "parse" | "emit" | "shared" | "crash" | "no-preset";
  example: string;
};

export type CorpusAnalytics = {
  byCase: Record<string, Record<string, number>>;
  byTarget: Record<string, Record<string, number>>;
  /** T2 constructs ranked by entries desc, then targets desc */
  refusals: RefusalGroup[];
  /** targets refused on every case they were tried on (subset emitters) */
  fullyRefusedTargets: string[];
  /** missing tool -> entries it blocked + targets it would unlock.
   *  Parsed from skip reasons; "install X" is the actionable unit. */
  skippedByTool: { tool: string; entries: number; targets: number }[];
  /** every skipped entry classified, so skippedByTool never looks like
   *  the whole skip story: check-only targets skip by design */
  skippedByKind: { "check-only": number; "missing-tool": number; other: number };
  failures: { case: string; from: string; to: string; status: VerifyStatus; reason: string }[];
  slowest: { case: string; to: string; status: VerifyStatus; durationMs: number }[];
  toolchains: {
    specs: number; presetRegistered: number; specOnly: string[];
    executable: number; checkOnly: number;
    /** executable + preset + checker present + runner present: the only
     *  languages a differential verdict is even possible for here */
    differentialPossible: number;
    checkableByMode: Record<string, number>;
    /** checkable only via a python3 stdlib parser (syntax, not the
     *  language's own toolchain) — present-count inflation to name */
    pythonParserOnly: number;
  };
};

/** Actionable breakdown of a corpus report: what to fix first (shared
 *  refusal constructs), what to install (skipped-by-tool), what is
 *  actually proven here (toolchain honesty), what broke (failures). */
export function analyzeCorpus(report: CorpusReport): CorpusAnalytics {
  const byCase: CorpusAnalytics["byCase"] = {};
  const byTarget: CorpusAnalytics["byTarget"] = {};
  const groups = new Map<string, RefusalGroup & { caseSet: Set<string>; targetSet: Set<string> }>();
  const skipTools = new Map<string, { entries: number; targetSet: Set<string> }>();
  const failures: CorpusAnalytics["failures"] = [];
  const skippedByKind: CorpusAnalytics["skippedByKind"] =
    { "check-only": 0, "missing-tool": 0, other: 0 };
  const targetTried = new Map<string, number>();
  const targetRefused = new Map<string, number>();

  for (const e of report.entries) {
    (byCase[e.case] ??= {})[e.status] = ((byCase[e.case] ?? {})[e.status] ?? 0) + 1;
    (byTarget[e.to] ??= {})[e.status] = ((byTarget[e.to] ?? {})[e.status] ?? 0) + 1;
    targetTried.set(e.to, (targetTried.get(e.to) ?? 0) + 1);
    if (e.status === "mismatch" || e.status === "compile-failed" || e.status === "run-failed")
      failures.push({ case: e.case, from: e.from, to: e.to, status: e.status, reason: e.reason });
    if (e.status === "skipped") {
      if (e.reason.includes("is check-only")) skippedByKind["check-only"]++;
      else if (/\bno [\w.+-]+ on PATH/.test(e.reason)) skippedByKind["missing-tool"]++;
      else skippedByKind.other++;
      // "no rustc on PATH — rust not checked" / "no nu on PATH" etc.
      for (const m of e.reason.matchAll(/\bno ([\w.+-]+) on PATH/g)) {
        const g = skipTools.get(m[1]!) ?? { entries: 0, targetSet: new Set<string>() };
        g.entries++; g.targetSet.add(e.to); skipTools.set(m[1]!, g);
      }
    }
    if (e.status !== "refused") continue;
    targetRefused.set(e.to, (targetRefused.get(e.to) ?? 0) + 1);
    const t2 = e.result.report?.entries.filter((x) => x.tier === "T2") ?? [];
    if (!t2.length) {
      const side = e.reason.startsWith("no preset registered") ? "no-preset" : "crash";
      const key = `${side}:${e.to}`;
      const g = groups.get(key) ?? { construct: key, entries: 0, cases: [], targets: 0,
        side, example: e.reason, caseSet: new Set<string>(), targetSet: new Set<string>() };
      g.entries++; g.caseSet.add(e.case); g.targetSet.add(e.to); groups.set(key, g);
      continue;
    }
    for (const construct of new Set(t2.map((x) => x.construct))) {
      const prefix = construct.split("/")[0]!;
      const side = prefix === e.from ? "parse" : prefix === e.to ? "emit" : "shared";
      const g = groups.get(construct) ?? { construct, entries: 0, cases: [], targets: 0,
        side, example: t2.find((x) => x.construct === construct)!.message,
        caseSet: new Set<string>(), targetSet: new Set<string>() };
      // A construct seen from both sides keeps the wider label.
      if (g.side !== side && g.side !== "shared") g.side = "shared";
      g.entries++; g.caseSet.add(e.case); g.targetSet.add(e.to); groups.set(construct, g);
    }
  }

  const refusals = [...groups.values()]
    .map(({ caseSet, targetSet, ...g }) => ({ ...g, cases: [...caseSet].sort(), targets: targetSet.size }))
    .sort((a, b) => b.entries - a.entries || b.targets - a.targets
      || a.construct.localeCompare(b.construct));

  const tc = report.toolchains;
  const checkableByMode: Record<string, number> = {};
  for (const t of tc) if (t.checkMode)
    checkableByMode[`${t.executable ? "exec" : "check-only"}/${t.checkMode}`] =
      (checkableByMode[`${t.executable ? "exec" : "check-only"}/${t.checkMode}`] ?? 0) + 1;

  return {
    byCase, byTarget, refusals, failures, skippedByKind,
    fullyRefusedTargets: [...targetTried.keys()]
      .filter((t) => targetRefused.get(t) === targetTried.get(t)).sort(),
    skippedByTool: [...skipTools.entries()]
      .map(([tool, g]) => ({ tool, entries: g.entries, targets: g.targetSet.size }))
      .sort((a, b) => b.entries - a.entries || a.tool.localeCompare(b.tool)),
    slowest: [...report.entries]
      .sort((a, b) => b.durationMs - a.durationMs).slice(0, 10)
      .map((e) => ({ case: e.case, to: e.to, status: e.status, durationMs: e.durationMs })),
    toolchains: {
      specs: tc.length,
      presetRegistered: tc.filter((t) => t.presetRegistered).length,
      specOnly: tc.filter((t) => !t.presetRegistered).map((t) => t.lang).sort(),
      executable: tc.filter((t) => t.executable).length,
      checkOnly: tc.filter((t) => !t.executable).length,
      differentialPossible: tc.filter((t) =>
        t.executable && t.presetRegistered && t.checkMode !== null && t.runnable === true).length,
      checkableByMode,
      pythonParserOnly: tc.filter((t) => t.checkTool === "python3").length,
    },
  };
}

/** Human table: one line per entry + summary. Skips name the missing tool. */
export function formatCorpusReport(report: CorpusReport): string {
  const lines: string[] = [];
  const tools = report.toolchains
    .map((t) => `${t.lang}:${t.checkTool ? `${t.checkTool}/${t.checkMode}` : "none"}`)
    .join("  ");
  lines.push(`toolchains  ${tools}`);
  for (const e of report.entries) {
    const check = e.checkTool ? ` [${e.checkMode} via ${e.checkTool}]` : "";
    lines.push(`${e.status.padEnd(14)} ${e.case}  ${e.from} -> ${e.to}${check}  ${e.reason}`);
  }
  const s = report.summary;
  lines.push(`total ${s.total}  verified ${s.verified}  compile-ok ${s["compile-ok"]}  ` +
    `mismatch ${s.mismatch}  compile-failed ${s["compile-failed"]}  ` +
    `run-failed ${s["run-failed"]}  refused ${s.refused}  skipped ${s.skipped}  ` +
    `(${report.durationMs}ms)`);
  const a = analyzeCorpus(report);
  if (a.refusals.length) {
    lines.push("top refusals (entries / targets / side / construct):");
    for (const r of a.refusals.slice(0, 10))
      lines.push(`  ${r.entries}  ${r.targets} targets  ${r.side}  ${r.construct} — ${r.example.slice(0, 100)}`);
  }
  if (a.skippedByTool.length)
    lines.push("skipped by missing tool: " +
      a.skippedByTool.slice(0, 10).map((t) => `${t.tool} (${t.entries} entries)`).join(", "));
  return lines.join("\n");
}

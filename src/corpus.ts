// Differential corpus: fixed programs translated to every target language,
// compile-checked and run against the source's stdout. A case that fails on
// a machine WITH the toolchain is a real emitter bug; a case on a machine
// without it reports "skipped" and names the missing tool — never green.
import { listPresets } from "./preset";
import {
  canonicalLang, toolchainInventory, verifyTranslation,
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
  result: VerifyResult;
};

export type CorpusReport = {
  entries: CorpusEntry[];
  summary: Record<VerifyStatus, number> & { total: number };
  toolchains: ToolchainInfo[];
  durationMs: number;
};

export type CorpusOptions = VerifyOptions & {
  /** restrict every case to these targets (overrides case.to) */
  targets?: string[];
  /** max cases in flight; compilers are heavy, default 4 */
  concurrency?: number;
};

/** Built-in corpus. Sources are Python/TypeScript so they run anywhere bun
 *  + python3 exist; targets default to the full language matrix. */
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
  const t0 = performance.now();
  const allLangs = listPresets().map((p) => canonicalLang(p.id));
  const jobs: { c: CorpusCase; to: string }[] = [];
  for (const c of cases) {
    const targets = (opts.targets ?? c.to ?? allLangs)
      .map(canonicalLang)
      .filter((to) => to !== canonicalLang(c.from));
    for (const to of [...new Set(targets)].sort()) jobs.push({ c, to });
  }

  const entries: CorpusEntry[] = new Array(jobs.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(opts.concurrency ?? 4, jobs.length || 1)) },
    async () => {
      while (next < jobs.length) {
        const i = next++;
        const { c, to } = jobs[i]!;
        let result = await verifyTranslation(c.source, c.from, to,
          { ...opts, stdin: c.stdin ?? opts.stdin });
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
          result,
        };
      }
    });
  await Promise.all(workers);

  const summary = { total: entries.length } as CorpusReport["summary"];
  for (const s of STATUSES) summary[s] = entries.filter((e) => e.status === s).length;
  return {
    entries, summary,
    toolchains: toolchainInventory(allLangs, opts),
    durationMs: Math.round(performance.now() - t0),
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
  return lines.join("\n");
}

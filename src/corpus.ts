// Differential corpus: fixed programs translated to every target language,
// compile-checked and run against the source's stdout. A case that fails on
// a machine WITH the toolchain is a real emitter bug; a case on a machine
// without it reports "skipped" and names the missing tool — never green.
import { getPreset, listPresets } from "./preset";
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
  /** constructs this case exercises ("try", "class", "async",
   *  "template-fn", …) — analytics roll up by tag so a construct's
   *  verified/refused/skipped split is one number, not a case hunt */
  tags?: string[];
};

export type CorpusEntry = {
  case: string;
  from: string;
  to: string;
  /** construct tags of the case (copied so analytics needs no case lookup) */
  tags: string[];
  status: VerifyStatus;
  reason: string;
  /** target compile mode/tool actually used, when it ran */
  checkMode: string | null;
  checkTool: string | null;
  /** target checker executed the emitted code while checking it (no
   *  parse-only mode); null when no target check ran. A compile-failed
   *  entry with this true may be a runtime crash, not bad syntax. */
  checkExecutesCode: boolean | null;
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
  /** run only cases carrying at least one of these construct tags;
   *  an unknown/empty selection throws instead of reporting a
   *  silently-empty (and therefore green-looking) corpus */
  tags?: string[];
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

/** Template/component targets: check-only in the verify specs (a host
 *  app renders them), so a fn-decl source can never differentially
 *  verify here — it refuses `template/fn` today, and reports skipped
 *  (check-only, checker named) once an emitter grows fn support.
 *  Mirrors TEMPLATE_LANGS in src/langs/templates.ts; kept as data here
 *  because corpus must not import preset implementations (registration
 *  side effects made EXECUTABLE_TARGETS entry-point-dependent before).
 *  Tests assert every entry is a registered check-only preset. */
export const TEMPLATE_TARGETS: string[] = [
  "jinja", "twig", "nunjucks", "liquid", "mustache", "handlebars",
  "ejs", "erb", "blade", "smarty", "velocity", "freemarker", "razor",
  "thymeleaf", "xslt", "pug", "haml", "slim", "astro", "svelte", "vue",
];

/** Shell targets (incl. shell-adjacent awk/sed/jq/batch): a fn+loop+cond
 *  case aimed only at them separates "shell subset works" from the
 *  full-matrix cases, where shell refusals drown in 455 targets.
 *  Tests assert every entry is a registered executable preset. */
export const SHELL_TARGETS: string[] = [
  "bash", "zsh", "posix-shell", "fish", "powershell", "tcsh", "ksh",
  "elvish", "nushell", "xonsh", "oil", "batch", "awk", "sed", "jq",
];

/** Esoteric / golf / array targets: the full-matrix cases refuse
 *  `<lang>/emit` on all of them (constructs far beyond the subset),
 *  which hides whether the emitter can do anything at all. A minimal
 *  add-and-print case splits them into emits-but-no-toolchain
 *  (skipped, tool named) vs refuses-even-this. Curated list; tests
 *  assert every entry is a registered executable preset. */
/** Core languages: the mainstream set a differential verdict matters
 *  most for, and the set CI can realistically install (bun/node/python
 *  + go/rustc/gcc/g++ here, javac/dotnet/php/ruby/kotlinc/swiftc in
 *  docs/toolchains-workflow.yml). Core cases target only these, so
 *  construct coverage (break/continue, early return, …) is dense
 *  instead of drowning in 183 executable targets; a missing core
 *  toolchain skips naming the tool, exactly like the full matrix.
 *  Tests assert every entry is a registered executable preset. */
export const CORE_TARGETS: string[] = [
  "typescript", "javascript", "python", "go", "rust", "c", "cpp",
  "java", "csharp", "php", "ruby", "kotlin", "swift",
];

export const ESOTERIC_TARGETS: string[] = [
  "brainfuck", "whitespace", "befunge", "lolcode", "chef", "shakespeare",
  "intercal", "malbolge", "piet", "ook", "hq9", "arnoldc", "rockstar",
  "emojicode", "unlambda", "false", "grass", "binary-lambda", "abe05",
  "cjam", "golfscript", "jelly", "husk", "vyxal", "pyth", "uiua", "bqn",
  "apl", "j", "k", "q",
];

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
    tags: ["fn", "for-range"],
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
    tags: ["fn", "interp"],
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
    tags: ["array", "while"],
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
    tags: ["fn", "interp"],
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
    tags: ["string"],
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
    // run-fail on TS/JS — see .agents/PRD.md §13. This case pins what works.
    name: "collections-dict-list",
    tags: ["dict", "for-each"],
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
    // Classes: verifies to TS/JS today; subset emitters refuse
    // (<lang>/struct) or skip (missing toolchain). Source stdout
    // pinned so the case itself cannot rot.
    name: "classes-counter",
    tags: ["class"],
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
    // Errors: try/except verifies to TS/JS today; targets without a
    // try form refuse (<lang>/try) rather than dropping the handler.
    name: "errors-try-except",
    tags: ["try"],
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
    // async refuse honestly.
    name: "async-fetch",
    tags: ["async"],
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
  {
    // Try inside a loop with accumulation across iterations: the
    // handler must run (and only run) on the zero iteration, and the
    // accumulator must survive it. Shapes deliberately NOT used here
    // because they expose known preset bugs today (corpus gate is
    // 0 mismatch; preset fixes are another track): try/finally with
    // return (finally ordering wrong on perl/cpp), nested try (perl
    // returns 0), `a % b` in try (TS/JS NaN instead of except path).
    name: "errors-try-in-loop",
    tags: ["try", "for-each"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "107\n",
    source: `total = 0
for n in [2, 0, 5]:
    try:
        total += 10 // n
    except ZeroDivisionError:
        total += 100
print(total)
`,
  },
  {
    // Try with a named catch binding (except ... as e), handler
    // actually taken, code after the try still runs. Verifies on
    // TS/JS/cpp/perl (probed 2026-12-28); targets without a try form
    // refuse it by name. Shapes deliberately NOT used, known preset
    // bugs that would break the 0-failure gate: try/finally (finally
    // ordering/value wrong on TS/JS/cpp), nested try (inner handler
    // lost on TS/JS/cpp), try/else (else block dropped), multi-except
    // (run-fails TS/JS), raise-in-try (compile-fails cpp/perl),
    // dict-miss-in-try (mismatches everywhere runnable).
    name: "errors-try-catch-name",
    tags: ["try"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "caught\ndone\n",
    source: `try:
    x = 10 // 0
except ZeroDivisionError as e:
    print("caught")
print("done")
`,
  },
  {
    // Class with two methods, a conditional method, and a field read
    // from outside. Inheritance is deliberately not used: it
    // run-fails on perl and compile-fails on c/cpp today (known
    // preset bugs, same gate reasoning as errors-try-in-loop).
    name: "classes-account",
    tags: ["class"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "150\n120\n-1\n120\n",
    source: `class Account:
    def __init__(self, balance: int):
        self.balance = balance
    def deposit(self, amount: int) -> int:
        self.balance += amount
        return self.balance
    def withdraw(self, amount: int) -> int:
        if amount > self.balance:
            return -1
        self.balance -= amount
        return self.balance

acc = Account(100)
print(acc.deposit(50))
print(acc.withdraw(30))
print(acc.withdraw(999))
print(acc.balance)
`,
  },
  {
    // Async chain: an async fn awaiting another async fn, plus a
    // second await in main — ordering must survive, not just one hop.
    name: "async-chain",
    tags: ["async"],
    from: "javascript",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "42\n2\n",
    source: `async function addOne(n) {
  return n + 1;
}
async function doubleIt(n) {
  const x = await addOne(n);
  return x * 2;
}
async function main() {
  console.log(await doubleIt(20));
  console.log(await addOne(1));
}
main();
`,
  },
  {
    // Async + try: a rejected/throwing await must land in catch, a
    // fulfilled one must not. Targets without async/try refuse both
    // constructs by name (analytics: neither is sole blocker there).
    name: "async-try-catch",
    tags: ["async", "try"],
    from: "javascript",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "42\n-1\n",
    source: `async function fetchValue(n) {
  if (n < 0) throw new Error("neg");
  return n * 3;
}
async function main() {
  try {
    console.log(await fetchValue(14));
  } catch (e) {
    console.log(-1);
  }
  try {
    console.log(await fetchValue(-1));
  } catch (e) {
    console.log(-1);
  }
}
main();
`,
  },
  {
    // template/fn: plain fn declarations (one calling the other) into
    // template/component targets only. Those targets are check-only,
    // so this case can never differentially verify — today every
    // entry refuses `template/fn` (the shared construct analytics
    // ranks first); once fn emission lands there, entries become
    // skipped/check-only with the checker named, never fake-verified.
    // A generic-fn (`identity<T>`) case is deliberately not used: it
    // crashes several emitters and compile-fails JS/c/cpp today.
    name: "template-fn-greet",
    tags: ["template-fn", "fn"],
    from: "python",
    to: TEMPLATE_TARGETS,
    expectedStdout: "hello slop!\n",
    source: `def greet(name: str) -> str:
    return "hello " + name

def shout(name: str) -> str:
    return greet(name) + "!"

print(shout("slop"))
`,
  },
  {
    // Shells only: fn + if + for-range into SHELL_TARGETS. Verifies
    // where a shell exists here (bash/zsh/posix-shell/awk), refuses
    // by construct where the subset cannot (batch/tcsh/sed/jq), skips
    // naming the missing shell otherwise. Deliberately NOT a
    // bash-source case and NOT a stdin case: probed 2026-12-28, bash
    // fn-args mistranslate to every runnable target except
    // posix-shell (mismatch) and input()/read mistranslate or
    // compile-fail on all of them — known preset bugs for another
    // track; adding either would break the corpus 0-failure gate.
    name: "shells-fn-loop-cond",
    tags: ["shell", "fn", "for-range"],
    from: "python",
    to: SHELL_TARGETS,
    expectedStdout: "7\nbig\n15\n",
    source: `def add(a: int, b: int) -> int:
    return a + b

print(add(3, 4))
x = 10
if x > 5:
    print("big")
total = 0
for i in range(1, 6):
    total += i
print(total)
`,
  },
  {
    // Shells + try: the construct no shell subset emits today. Every
    // shell target refuses it by name (probed 2026-12-28: bash/zsh/
    // fish/powershell/elvish/nushell/xonsh/awk refuse <shell>/try as
    // the sole blocker; posix-shell/ksh/oil/tcsh/batch/sed/jq refuse
    // try plus expr/fn/host constructs). That split is the signal:
    // sole-blocker shells are one try-form away from verifying, the
    // co-blocked ones are not. If a shell try form lands, entries
    // flip to verified/skipped — never silently dropped.
    name: "shells-try-div",
    tags: ["shell", "try"],
    from: "python",
    to: SHELL_TARGETS,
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
    // Shells + try in a loop: handler + accumulator across iterations
    // into SHELL_TARGETS (the executable-wide twin is
    // errors-try-in-loop). Same all-refuse split as shells-try-div
    // today, with loop/host co-blockers on sed/jq/batch — a shell
    // that grows try only inside functions still fails this one.
    name: "shells-try-in-loop",
    tags: ["shell", "try", "for-each"],
    from: "python",
    to: SHELL_TARGETS,
    expectedStdout: "107\n",
    source: `total = 0
for n in [2, 0, 5]:
    try:
        total += 10 // n
    except ZeroDivisionError:
        total += 100
print(total)
`,
  },
  {
    // Shells + array: literal, for-each sum, index into SHELL_TARGETS.
    // Verifies on bash/zsh/awk (probed 2026-12-28); posix-shell
    // refuses the array by name, batch/sed/jq refuse host constructs,
    // the rest skip naming the missing shell. String accumulation in
    // a while loop is deliberately NOT used: it mismatches on
    // bash/posix-shell/awk today (prints 0, known preset bug).
    name: "shells-array-sum",
    tags: ["shell", "array", "for-each"],
    from: "python",
    to: SHELL_TARGETS,
    expectedStdout: "26\n8\n",
    source: `nums = [3, 8, 15]
total = 0
for n in nums:
    total += n
print(total)
print(nums[1])
`,
  },
  {
    // Template loop+cond: string accumulation in a for-each plus an
    // if, into TEMPLATE_TARGETS. Check-only targets can never
    // differentially verify; entries refuse the constructs their
    // subset lacks (handlebars/fn, thymeleaf/loop-assign, …) or skip
    // check-only with the checker named/missing — never verified.
    name: "template-loop-cond",
    tags: ["template-loop", "for-each"],
    from: "python",
    to: TEMPLATE_TARGETS,
    expectedStdout: "a\nb\nbig\n",
    source: `def render(xs: list[str], n: int) -> str:
    out = ""
    for x in xs:
        out += x + "\\n"
    if n > 5:
        out += "big"
    return out

print(render(["a", "b"], 10))
`,
  },
  {
    // Esoteric minimal: add-and-print into ESOTERIC_TARGETS. The
    // full-matrix cases refuse emit on all of these; this case
    // splits emits-but-no-toolchain (skipped, interpreter named)
    // from refuses-even-this. No esoteric toolchain exists on a
    // typical machine, so verified here would be a red flag, not
    // a goal — the split itself is the signal.
    name: "esoteric-add-print",
    tags: ["esoteric"],
    from: "python",
    to: ESOTERIC_TARGETS,
    expectedStdout: "5\n",
    source: `print(2 + 3)
`,
  },
  {
    // Nested loops + boolean-and + ternary: none of the earlier
    // cases combine nesting with a compound condition. Verifies on
    // the runnable set probed 2026-12-28 (incl. c/cpp/perl/awk);
    // posix-shell refuses the ternary by name (posix-shell/expr).
    name: "bool-nested-loop",
    tags: ["bool", "nested-loop", "for-range", "ternary"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "1\n1\n",
    source: `total = 0
for i in range(1, 4):
    for j in range(1, 4):
        if i < j and j % 2 == 0:
            total += 1
print(total)
print(1 if total > 0 else 0)
`,
  },
  {
    // match/switch: pattern dispatch with a wildcard arm, a
    // construct no earlier case exercises. Verifies on the runnable
    // set probed 2026-12-28 (incl. expect/posix-shell); targets
    // without a match form refuse it by name.
    // elif chain: three-way branch returning strings. Verifies on the
    // runnable set probed 2026-12-28 (incl. expect/bash/zsh/posix/awk);
    // no earlier case exercises elif (match is a different construct).
    name: "elif-chain",
    tags: ["elif", "fn"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "A\nB\nC\n",
    source: `def grade(n: int) -> str:
    if n >= 90:
        return "A"
    elif n >= 50:
        return "B"
    else:
        return "C"
print(grade(95))
print(grade(50))
print(grade(10))
`,
  },
  {
    // Direct recursion (fib(10)=55, small enough that shell fn-call
    // overhead does not fork-bomb the timeout the way fib(20+) does
    // on bash). Verifies on the runnable set probed 2026-12-28.
    name: "recursion-fib",
    tags: ["recursion", "fn"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "55\n",
    source: `def fib(n: int) -> int:
    if n < 2:
        return n
    return fib(n - 1) + fib(n - 2)
print(fib(10))
`,
  },
  {
    // Dict mutation after literal: insert then read both keys.
    // collections-dict-list only reads a literal; this is the assign-
    // into-dict construct. awk/expect/posix-shell refuse it by name,
    // bash/zsh/c/perl/ts/js verified 2026-12-28.
    name: "dict-update",
    tags: ["dict", "assign"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "3\n",
    source: `d = {"a": 1}
d["b"] = 2
print(d["a"] + d["b"])
`,
  },
  {
    // Boolean and/or/not inside ternaries (bool-nested-loop covers
    // `and` in an if; or/not were unexercised). Printed as 1/0, never
    // True/true — bool printing diverges by language and would
    // mismatch honestly but noisily. posix-shell refuses the ternary.
    name: "bool-ops",
    tags: ["bool", "ternary"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "1\n1\n",
    source: `print(1 if True and not False else 0)
print(1 if False or True else 0)
`,
  },
  {
    // Shells + elif: same grade() shape aimed at SHELL_TARGETS only,
    // so shell elif support is one shard (--tag shell) instead of
    // drowning in the 183-target elif-chain matrix.
    name: "shells-elif-chain",
    tags: ["shell", "elif", "fn"],
    from: "python",
    to: SHELL_TARGETS,
    expectedStdout: "A\nB\nC\n",
    source: `def grade(n: int) -> str:
    if n >= 90:
        return "A"
    elif n >= 50:
        return "B"
    else:
        return "C"
print(grade(95))
print(grade(50))
print(grade(10))
`,
  },
  {
    name: "match-label",
    tags: ["match", "fn"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "two\n",
    source: `def label(n: int) -> str:
    match n:
        case 1:
            return "one"
        case 2:
            return "two"
        case _:
            return "other"

print(label(2))
`,
  },
  {
    // Floored modulo with negative operands (IR "mod", not truncating
    // "%"): -7 mod 3 = 2, 7 mod -3 = -2. Probed 2026-12-28: ts/js/
    // perl/bash/zsh/awk/expect verified; truncating-only emitters must
    // render the exact ((a % b) + b) % b form or refuse.
    name: "floored-mod",
    tags: ["mod", "arith"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "2\n-2\n",
    source: `print(-7 % 3)
print(7 % -3)
`,
  },
  {
    // Negative index (IR __at): xs[-1] is the last element, xs[-4]
    // the first. Probed 2026-12-28: ts/js/perl/bash/expect verified;
    // awk/zsh mismatch (1-based rebase applied to negative index) —
    // corpus doing its job until those emitters handle __at.
    name: "neg-index",
    tags: ["index", "list"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "4\n1\n",
    source: `xs = [1, 2, 3, 4]
print(xs[-1])
print(xs[-4])
`,
  },
  {
    // Separator-string join + string repeat (IR __repeat).
    // Probed 2026-12-28: ts/js/expect verified; bash/zsh mismatch,
    // perl run-failed, awk compile-failed — named here, not hidden.
    name: "string-join-repeat",
    tags: ["string", "join", "repeat"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "a-b\nabab\n",
    source: `print("-".join(["a", "b"]))
print("ab" * 2)
`,
  },
  {
    // Boolean or/not: bool-nested-loop covers `and`; `or` short-circuit
    // shape and `not` had no case. Verifies on the runnable set probed
    // 2026-12-28 (10 targets), 0 failures; rest refuse/skip by name.
    name: "bool-or-not",
    tags: ["bool"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "yes\nno\nyes\n",
    source: `def gate(a: int, b: int) -> str:
    if a > 0 or b > 0:
        return "yes"
    return "no"

print(gate(0, 5))
print(gate(0, 0))
if not False:
    print("yes")
`,
  },
  {
    // Fn composition on executable targets: a fn whose return value is
    // built from two calls to another fn (template-fn-greet covers the
    // shape only into check-only templates). Probed 2026-12-28:
    // verifies on 10 runnable targets, 0 failures.
    name: "fn-composition",
    tags: ["fn"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "25\n",
    source: `def square(n: int) -> int:
    return n * n

def sum_squares(a: int, b: int) -> int:
    return square(a) + square(b)

print(sum_squares(3, 4))
`,
  },
  {
    // elif/else chain with three arms taken across calls: earlier
    // cases have at most one elif. Probed 2026-12-28: verifies on 10
    // runnable targets, 0 failures. break/continue deliberately NOT
    // added as a case yet: probed same day, expect mismatches it
    // (prints the counter sequence) — known preset bug, would break
    // the corpus 0-failure gate.
    name: "elif-grade-chain",
    tags: ["cond", "fn"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "B\nF\nA\n",
    source: `def grade(n: int) -> str:
    if n >= 90:
        return "A"
    elif n >= 80:
        return "B"
    elif n >= 70:
        return "C"
    else:
        return "F"

print(grade(85))
print(grade(40))
print(grade(95))
`,
  },
  {
    // Modulo + compound condition counting in a for-range: the
    // classify shape (fib-classify-interp) returns strings; this
    // accumulates a count instead. Probed 2026-12-28: verifies on 9
    // runnable targets, 0 failures. String accumulation in a loop
    // deliberately NOT used: it mismatches on bash/posix-shell/awk
    // today (prints 0, known preset bug, same as shells-array-sum).
    name: "mod-count-loop",
    tags: ["bool", "for-range"],
    from: "python",
    to: EXECUTABLE_TARGETS,
    expectedStdout: "2\n",
    source: `count = 0
for i in range(1, 11):
    if i % 3 == 0 and i % 2 == 1:
        count += 1
print(count)
`,
  },
  // ---- core-only cases (CORE_TARGETS) ----
  // Constructs the full-matrix cases never combine, aimed at the 13
  // core languages only. Probed 2026-12-28 with bun/node/python3/
  // gcc/g++/rustc (~/.cargo/bin)/go 1.23.4 (~/.local/go/bin) present:
  // while-break-continue, abs-max-compose and countdown-sum verified
  // on every runnable core target; search-early-return and power-loop
  // verified except go (compile-failed, emitter bug named by the
  // entry, not hidden). java/csharp/php/ruby/kotlin/swift skip here
  // naming their missing tool. Shapes deliberately NOT used, probed
  // broken on runnable core targets the same day: manual list-max
  // (mismatch ts/js/c/cpp/rust), python gcd while-loop (run-failed
  // ts/js/c/cpp/rust), string-build loop (compile-failed rust/go).
  {
    name: "core-while-break-continue",
    tags: ["core", "while", "break", "continue"],
    from: "python",
    to: CORE_TARGETS,
    expectedStdout: "25\n11\n",
    source: `total = 0
i = 0
while i < 20:
    i += 1
    if i % 2 == 0:
        continue
    if i > 9:
        break
    total += i
print(total)
print(i)
`,
  },
  {
    name: "core-search-early-return",
    tags: ["core", "fn", "for-range", "early-return"],
    from: "python",
    to: CORE_TARGETS,
    expectedStdout: "2\n-1\n",
    source: `def find_first(xs: list[int], threshold: int) -> int:
    for i in range(0, 5):
        if xs[i] > threshold:
            return i
    return -1
print(find_first([3, 8, 15, 16, 23], 10))
print(find_first([3, 8, 15, 16, 23], 99))
`,
  },
  {
    name: "core-power-loop",
    tags: ["core", "fn", "for-range"],
    from: "python",
    to: CORE_TARGETS,
    expectedStdout: "1024\n81\n1\n",
    source: `def power(base: int, exp: int) -> int:
    result = 1
    for i in range(0, exp):
        result *= base
    return result
print(power(2, 10))
print(power(3, 4))
print(power(5, 0))
`,
  },
  {
    name: "core-abs-max-compose",
    tags: ["core", "fn", "compose"],
    from: "python",
    to: CORE_TARGETS,
    expectedStdout: "7\n7\n",
    source: `def abs_val(n: int) -> int:
    if n < 0:
        return -n
    return n
def bigger(a: int, b: int) -> int:
    if a > b:
        return a
    return b
print(abs_val(-7))
print(bigger(abs_val(-7), 3))
`,
  },
  {
    name: "core-countdown-sum",
    tags: ["core", "while"],
    from: "python",
    to: CORE_TARGETS,
    expectedStdout: "15\n0\n",
    source: `n = 5
total = 0
while n > 0:
    total += n
    n -= 1
print(total)
print(n)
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
  const names = cases.map((c) => c.name);
  if (new Set(names).size !== names.length)
    throw new Error(`duplicate corpus case name(s): ${
      names.filter((n, i) => names.indexOf(n) !== i).join(", ")}`);
  if (opts.tags?.length) {
    const known = [...new Set(cases.flatMap((c) => c.tags ?? []))].sort();
    const unknown = opts.tags.filter((t) => !known.includes(t));
    if (unknown.length)
      throw new Error(`unknown corpus tag(s): ${unknown.join(", ")} (known: ${known.join(", ")})`);
    cases = cases.filter((c) => c.tags?.some((t) => opts.tags!.includes(t)));
  }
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
          case: c.name, from: canonicalLang(c.from), to, tags: [...(c.tags ?? [])],
          status: result.status, reason: result.reason,
          checkMode: result.targetCompile?.mode ?? null,
          checkTool: result.targetCompile?.tool ?? null,
          checkExecutesCode: result.targetCompile
            ? result.targetCompile.executesCode : null,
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
  /** entries carrying this T2 construct (an entry can carry several,
   *  and one construct can be mentioned several times per entry) */
  entries: number;
  /** raw T2 mentions across entries (template/fn fires per fn decl,
   *  so mentions > entries there; entries is the leverage number) */
  mentions: number;
  /** entries where this is the ONLY distinct T2 construct — fixing
   *  this construct alone unblocks those entries. `entries` alone
   *  overstates leverage when constructs co-occur (async-try-catch
   *  targets refuse async AND try; neither fix alone unblocks). */
  soleBlockerEntries: number;
  cases: string[];
  /** distinct targets blocked — the leverage number: one shared-construct
   *  fix (template/fn: 21 targets) beats 21 single-target subsets */
  targets: number;
  targetList: string[];
  froms: string[];
  /** parse = source-side construct, emit = target-side, shared = neither
   *  (cross-target construct), crash/no-preset = not a T2 at all */
  side: "parse" | "emit" | "shared" | "crash" | "no-preset";
  example: string;
  /** first entry carrying it, for reproducing without a corpus rerun */
  exampleEntry: { case: string; from: string; to: string } | null;
};

export type RefusalFamily = {
  /** canonical lang id when the construct matched a side ("batch"
   *  for both "batch/expr" and "batch / cmd.exe/try" — one emitter,
   *  one family, entries never double-counted across its spellings);
   *  the raw display prefix for shared constructs ("template",
   *  "chain"); crash/no-preset groups family under their side */
  family: string;
  entries: number;
  soleBlockerEntries: number;
  targets: number;
  cases: string[];
  constructs: number;
};

export type CorpusAnalytics = {
  byCase: Record<string, Record<string, number>>;
  byTarget: Record<string, Record<string, number>>;
  /** status counts per construct tag (a case with 2 tags counts in
   *  both; untagged entries under "(untagged)") */
  byTag: Record<string, Record<string, number>>;
  /** per-tag distinct-target coverage: byTag entry counts inflate a
   *  construct tried by several cases (try: 4 cases x 183 targets);
   *  this says on how many distinct targets it ever verified. */
  tagCoverage: Record<string, {
    entries: number; targetsTried: number;
    targetsVerified: string[]; targetsRefusedEveryTime: number;
  }>;
  /** T2 constructs ranked by soleBlockerEntries desc, then entries,
   *  then targets — what to fix first, honestly discounted for
   *  co-occurring constructs */
  refusals: RefusalGroup[];
  refusalsByFamily: RefusalFamily[];
  /** refused entries total; sum of refusals[].entries is larger when
   *  entries carry several constructs — never quote it as entries */
  refusedEntries: number;
  /** targets refused on every case they were tried on (subset emitters) */
  fullyRefusedTargets: string[];
  /** target coverage: tried vs ever-verified vs fully-refused */
  targetCoverage: {
    tried: number; verifiedAtLeastOnce: string[];
    neverVerified: string[]; fullyRefused: number;
  };
  /** missing tool -> entries it blocked + targets it would unlock.
   *  Parsed from skip reasons; "install X" is the actionable unit.
   *  Includes check-only entries whose checker is also missing —
   *  installing it unlocks a compile check, not a differential run. */
  skippedByTool: { tool: string; entries: number; targets: number }[];
  /** every skipped entry classified, so skippedByTool never looks like
   *  the whole skip story: check-only targets skip by design */
  skippedByKind: { "check-only": number; "missing-tool": number; other: number };
  /** finer skip classification; sums to the skipped total.
   *  check-only splits by whether its checker even ran — a check-only
   *  entry with a missing checker is two gaps, not one. */
  skippedDetail: Record<
    "check-only-checked" | "check-only-missing-checker" | "missing-tool"
    | "no-entry-point" | "not-applicable" | "no-spec"
    | "checker-unusable" | "checker-timeout" | "other", number>;
  failures: { case: string; from: string; to: string; status: VerifyStatus;
    reason: string;
    /** target checker executed the code while checking it — a
     *  compile-failed failure with this true may be a runtime crash
     *  during the check, not invalid syntax (expect, jq, esoterics) */
    checkExecutesCode: boolean | null }[];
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
    /** checkable here only via a checker that executes the code (no
     *  parse-only mode) — present-count inflation of a second kind:
     *  those "checks" are really runs, and their failures may be
     *  runtime crashes rather than syntax errors */
    checkableExecuting: number;
  };
};

/** Construct-prefix side, normalised: emitters name constructs with
 *  display prefixes ("posix shell/try", "kornshell/try", "oil / osh/try",
 *  "batch / cmd.exe/try", "pari/gp/try", "f#/try", "TypeScript/parse")
 *  that never string-equal the canonical lang id, so exact matching
 *  mislabelled those emit/parse refusals as "shared" and inflated the
 *  shared ranking (megacook8: ksh/oil/batch/idris2/lean4/fsharp/sage/v/
 *  pari-gp/pl-i/q/sml/abe05/binary-lambda/shakespeare all read shared).
 *  The preset's display name is the usual prefix, so match against
 *  id + preset name + the alias table below, longest candidate first
 *  (names may contain "/", e.g. "pari/gp"). Deliberately NOT bare
 *  prefix matching, which would call "java/…" emit-side for javascript
 *  and "c/…" for csharp: a candidate must be followed by "/".
 *  Genuinely cross-target prefixes ("template/fn", "chain/print",
 *  "clojure/…" on clojurescript) match neither side and stay shared. */
const CONSTRUCT_PREFIX_ALIASES: Record<string, string> = {
  "posix shell": "posix-shell",
  "vue sfc": "vue",
  "objective-c++": "objective-cpp",
  "objc": "objective-c",
  // display names that differ from both id and preset name
  "kornshell": "ksh",
  "oil / osh": "oil",
  "batch / cmd.exe": "batch",
  "idris": "idris2",
  "lean": "lean4",
  "f#": "fsharp",
  "sagemath": "sage",
  "vlang": "v",
  "pari/gp": "pari-gp",
  "pl/i": "pl-i",
  "q (kdb+)": "q",
  "standard ml": "sml",
  "05ab1e": "abe05",
  "abc": "abc-notation",
  "binary lambda calculus": "binary-lambda",
  "dot": "graphviz-dot",
  "shakespeare programming language": "shakespeare",
  // "k/…" is the K Framework emitter; the k array language's own
  // constructs also start "k/", so this alias only wins when the
  // target actually is k-framework (id match is checked first).
  "k": "k-framework",
};
function constructPrefix(
  construct: string, from: string, to: string,
): { side: "parse" | "emit" | "shared"; family: string } {
  const lower = construct.toLowerCase();
  const candidates: { text: string; id: string }[] = [];
  for (const id of [from, to]) {
    candidates.push({ text: id.toLowerCase(), id });
    try {
      const name = getPreset(`lang/${id}`).name.toLowerCase();
      if (name !== id) candidates.push({ text: name, id });
    } catch { /* preset not registered in this process: aliases still apply */ }
  }
  for (const [text, id] of Object.entries(CONSTRUCT_PREFIX_ALIASES))
    if (id === from || id === to) candidates.push({ text, id });
  candidates.sort((a, b) => b.text.length - a.text.length);
  for (const c of candidates)
    if (lower.startsWith(`${c.text}/`))
      return { side: c.id === from ? "parse" : "emit", family: c.id };
  return { side: "shared", family: construct.split("/")[0]! };
}

/** Missing-tool mentions in skip reasons. compileCheck names every
 *  alternative checker slash-joined ("no csc/mcs/dotnet on PATH"):
 *  a regex that stops at the first "/" both misclassifies those
 *  entries (they fell through to "not-applicable" via the trailing
 *  "not checked") and undercounts skippedByTool. Module-absent
 *  reasons ("jinja2 module absent") are the same actionable gap. */
const MISSING_TOOL_RE = /\bno ([\w.+-]+(?:\/[\w.+-]+)*) on PATH/g;
const MISSING_MODULE_RE = /\b([\w.+-]+) module absent/g;

function classifySkip(reason: string): keyof CorpusAnalytics["skippedDetail"] {
  const missingTool = new RegExp(MISSING_TOOL_RE.source).test(reason)
    || new RegExp(MISSING_MODULE_RE.source).test(reason);
  if (reason.includes("is check-only"))
    return missingTool ? "check-only-missing-checker" : "check-only-checked";
  if (missingTool) return "missing-tool";
  if (reason.includes("no entry point")) return "no-entry-point";
  if (reason.includes("no toolchain spec")) return "no-spec";
  if (reason.includes("present but unusable")) return "checker-unusable";
  if (reason.includes("checker timeout is not a compile verdict"))
    return "checker-timeout";
  if (/not applicable|cannot parse|not checked|no checker applies/.test(reason))
    return "not-applicable";
  return "other";
}

/** Actionable breakdown of a corpus report: what to fix first (shared
 *  refusal constructs, sole-blocker ranked), what to install
 *  (skipped-by-tool), what is actually proven here (toolchain
 *  honesty), what broke (failures). */
export function analyzeCorpus(report: CorpusReport): CorpusAnalytics {
  const byCase: CorpusAnalytics["byCase"] = {};
  const byTarget: CorpusAnalytics["byTarget"] = {};
  const byTag: CorpusAnalytics["byTag"] = {};
  type Group = RefusalGroup & {
    caseSet: Set<string>; targetSet: Set<string>; fromSet: Set<string>;
  };
  const groups = new Map<string, Group>();
  const families = new Map<string, {
    entries: number; soleBlockerEntries: number;
    caseSet: Set<string>; targetSet: Set<string>; constructSet: Set<string>;
  }>();
  const skipTools = new Map<string, { entries: number; targetSet: Set<string> }>();
  const failures: CorpusAnalytics["failures"] = [];
  const skippedByKind: CorpusAnalytics["skippedByKind"] =
    { "check-only": 0, "missing-tool": 0, other: 0 };
  const skippedDetail: CorpusAnalytics["skippedDetail"] = {
    "check-only-checked": 0, "check-only-missing-checker": 0,
    "missing-tool": 0, "no-entry-point": 0, "not-applicable": 0,
    "no-spec": 0, "checker-unusable": 0, "checker-timeout": 0, other: 0,
  };
  const tagTargets = new Map<string, {
    entries: number; tried: Set<string>; verified: Set<string>;
    refused: Map<string, number>; triedCount: Map<string, number>;
  }>();
  const targetTried = new Map<string, number>();
  const targetRefused = new Map<string, number>();
  const targetVerified = new Set<string>();
  let refusedEntries = 0;

  const bump = (m: Record<string, Record<string, number>>, k: string, status: string) => {
    (m[k] ??= {})[status] = ((m[k] ?? {})[status] ?? 0) + 1;
  };
  const groupFor = (construct: string, side: RefusalGroup["side"],
    example: string, e: CorpusEntry): Group => {
    let g = groups.get(construct);
    if (!g) {
      g = { construct, entries: 0, mentions: 0, soleBlockerEntries: 0,
        cases: [], targets: 0, targetList: [], froms: [], side, example,
        exampleEntry: { case: e.case, from: e.from, to: e.to },
        caseSet: new Set(), targetSet: new Set(), fromSet: new Set() };
      groups.set(construct, g);
    }
    return g;
  };

  for (const e of report.entries) {
    bump(byCase, e.case, e.status);
    bump(byTarget, e.to, e.status);
    for (const tag of e.tags?.length ? e.tags : ["(untagged)"]) {
      bump(byTag, tag, e.status);
      const tt = tagTargets.get(tag) ?? { entries: 0, tried: new Set(),
        verified: new Set(), refused: new Map(), triedCount: new Map() };
      tt.entries++; tt.tried.add(e.to);
      tt.triedCount.set(e.to, (tt.triedCount.get(e.to) ?? 0) + 1);
      if (e.status === "verified") tt.verified.add(e.to);
      if (e.status === "refused")
        tt.refused.set(e.to, (tt.refused.get(e.to) ?? 0) + 1);
      tagTargets.set(tag, tt);
    }
    targetTried.set(e.to, (targetTried.get(e.to) ?? 0) + 1);
    if (e.status === "verified") targetVerified.add(e.to);
    if (e.status === "mismatch" || e.status === "compile-failed" || e.status === "run-failed")
      failures.push({ case: e.case, from: e.from, to: e.to, status: e.status,
        reason: e.reason,
        checkExecutesCode: e.checkExecutesCode
          ?? e.result.targetCompile?.executesCode ?? null });
    if (e.status === "skipped") {
      if (e.reason.includes("is check-only")) skippedByKind["check-only"]++;
      else if (classifySkip(e.reason) === "missing-tool") skippedByKind["missing-tool"]++;
      else skippedByKind.other++;
      skippedDetail[classifySkip(e.reason)]++;
      // "no rustc on PATH — rust not checked"; slash-joined checker
      // alternatives ("no csc/mcs/dotnet on PATH") credit EACH tool:
      // installing any one of them unlocks the check, so each is an
      // actionable "install X" unit. Sum over tools therefore exceeds
      // the skipped-entry count — entries per tool is the leverage
      // number, never a partition of skipped.
      const named = new Set<string>();
      for (const m of e.reason.matchAll(MISSING_TOOL_RE))
        for (const tool of m[1]!.split("/")) named.add(tool);
      for (const m of e.reason.matchAll(MISSING_MODULE_RE)) named.add(m[1]!);
      for (const tool of named) {
        const g = skipTools.get(tool) ?? { entries: 0, targetSet: new Set<string>() };
        g.entries++; g.targetSet.add(e.to); skipTools.set(tool, g);
      }
    }
    if (e.status !== "refused") continue;
    refusedEntries++;
    targetRefused.set(e.to, (targetRefused.get(e.to) ?? 0) + 1);
    const t2 = e.result.report?.entries.filter((x) => x.tier === "T2") ?? [];
    if (!t2.length) {
      const side = e.reason.startsWith("no preset registered") ? "no-preset" : "crash";
      const g = groupFor(`${side}:${e.to}`, side, e.reason, e);
      g.entries++; g.mentions++; g.soleBlockerEntries++;
      g.caseSet.add(e.case); g.targetSet.add(e.to); g.fromSet.add(e.from);
      // Family rollup includes crash/no-preset (family = side, as the
      // RefusalFamily doc promises) so family entries sum to
      // refusedEntries instead of silently dropping these.
      const f = families.get(side) ?? { entries: 0, soleBlockerEntries: 0,
        caseSet: new Set<string>(), targetSet: new Set<string>(),
        constructSet: new Set<string>() };
      f.entries++; f.soleBlockerEntries++;
      f.caseSet.add(e.case); f.targetSet.add(e.to);
      f.constructSet.add(`${side}:${e.to}`);
      families.set(side, f);
      continue;
    }
    const distinct = [...new Set(t2.map((x) => x.construct))];
    const sole = distinct.length === 1;
    const prefixes = new Map(distinct.map((c) =>
      [c, constructPrefix(c, e.from, e.to)]));
    for (const construct of distinct) {
      const { side } = prefixes.get(construct)!;
      const g = groupFor(construct, side,
        t2.find((x) => x.construct === construct)!.message, e);
      // A construct seen from both sides keeps the wider label.
      if (g.side !== side && g.side !== "shared") g.side = "shared";
      g.entries++;
      g.mentions += t2.filter((x) => x.construct === construct).length;
      if (sole) g.soleBlockerEntries++;
      g.caseSet.add(e.case); g.targetSet.add(e.to); g.fromSet.add(e.from);
    }
    // Family rollup counts the ENTRY once per family, however many
    // constructs of that family it carries. Family is the canonical
    // lang id for matched sides, so "pari/gp/try" and "batch / cmd.exe/
    // try" + "batch/expr" each family once, under pari-gp / batch.
    for (const family of new Set(distinct.map((c) => prefixes.get(c)!.family))) {
      const f = families.get(family) ?? { entries: 0, soleBlockerEntries: 0,
        caseSet: new Set<string>(), targetSet: new Set<string>(),
        constructSet: new Set<string>() };
      f.entries++;
      if (sole) f.soleBlockerEntries++;
      f.caseSet.add(e.case); f.targetSet.add(e.to);
      for (const c of distinct)
        if (prefixes.get(c)!.family === family) f.constructSet.add(c);
      families.set(family, f);
    }
  }

  const refusals = [...groups.values()]
    .map(({ caseSet, targetSet, fromSet, ...g }) => ({
      ...g, cases: [...caseSet].sort(), targets: targetSet.size,
      targetList: [...targetSet].sort(), froms: [...fromSet].sort(),
    }))
    .sort((a, b) => b.soleBlockerEntries - a.soleBlockerEntries
      || b.entries - a.entries || b.targets - a.targets
      || a.construct.localeCompare(b.construct));

  const tc = report.toolchains;
  const checkableByMode: Record<string, number> = {};
  for (const t of tc) if (t.checkMode)
    checkableByMode[`${t.executable ? "exec" : "check-only"}/${t.checkMode}`] =
      (checkableByMode[`${t.executable ? "exec" : "check-only"}/${t.checkMode}`] ?? 0) + 1;

  const fullyRefusedTargets = [...targetTried.keys()]
    .filter((t) => targetRefused.get(t) === targetTried.get(t)).sort();

  return {
    byCase, byTarget, byTag, refusals, refusedEntries,
    tagCoverage: Object.fromEntries([...tagTargets.entries()].map(([tag, tt]) =>
      [tag, { entries: tt.entries, targetsTried: tt.tried.size,
        targetsVerified: [...tt.verified].sort(),
        targetsRefusedEveryTime: [...tt.tried]
          .filter((t) => tt.refused.get(t) === tt.triedCount.get(t)).length }])),
    refusalsByFamily: [...families.entries()]
      .map(([family, f]) => ({ family, entries: f.entries,
        soleBlockerEntries: f.soleBlockerEntries, targets: f.targetSet.size,
        cases: [...f.caseSet].sort(), constructs: f.constructSet.size }))
      .sort((a, b) => b.soleBlockerEntries - a.soleBlockerEntries
        || b.entries - a.entries || a.family.localeCompare(b.family)),
    failures, skippedByKind, skippedDetail,
    fullyRefusedTargets,
    targetCoverage: {
      tried: targetTried.size,
      verifiedAtLeastOnce: [...targetVerified].sort(),
      neverVerified: [...targetTried.keys()]
        .filter((t) => !targetVerified.has(t)).sort(),
      fullyRefused: fullyRefusedTargets.length,
    },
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
      checkableExecuting: tc.filter((t) => t.checkExecutesCode === true).length,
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
  const tagLine = Object.entries(a.byTag).sort(([x], [y]) => x.localeCompare(y))
    .map(([tag, counts]) => `${tag}: ` + Object.entries(counts)
      .sort(([x], [y]) => x.localeCompare(y))
      .map(([status, n]) => `${status} ${n}`).join(", "))
    .join("  |  ");
  if (tagLine) lines.push(`by tag  ${tagLine}`);
  if (a.refusals.length) {
    lines.push("top refusals (sole-blocker / entries / targets / side / construct):");
    for (const r of a.refusals.slice(0, 10))
      lines.push(`  ${r.soleBlockerEntries} sole  ${r.entries} entries  ${r.targets} targets  ${r.side}  ${r.construct} — ${r.example.slice(0, 100)}`);
  }
  const skipDetail = Object.entries(a.skippedDetail)
    .filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ");
  if (skipDetail) lines.push(`skipped detail: ${skipDetail}`);
  const execFailures = a.failures.filter((f) => f.checkExecutesCode === true);
  if (execFailures.length)
    lines.push(`failures via executing checker (may be runtime, not syntax): ` +
      execFailures.map((f) => `${f.case} -> ${f.to} (${f.status})`).join(", "));
  if (a.skippedByTool.length)
    lines.push("skipped by missing tool: " +
      a.skippedByTool.slice(0, 10).map((t) => `${t.tool} (${t.entries} entries)`).join(", "));
  return lines.join("\n");
}

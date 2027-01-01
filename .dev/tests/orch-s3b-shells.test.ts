// S3b shells: expect foreach over a variable list (was braced
// `foreach x {$xs}`, iterating the literal "$xs"), expect numeric
// += (was append, digits concatenated), and string accumulation in
// bash/posix-shell/awk (was arithmetic, printed 0). Emitted code is
// executed where the interpreter exists on this machine.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translate } from "../../packages/kernel/src/index";
import { CORPUS } from "../../packages/kernel/src/corpus";

const dir = mkdtempSync(join(tmpdir(), "slop-s3b-"));
let seq = 0;
function run(to: string, code: string): string | null {
  const cmd = { expect: "expect", bash: "bash",
    "posix-shell": "sh", awk: "awk" }[to]!;
  if (!Bun.which(cmd)) return null; // interpreter absent: shape asserts only
  const file = join(dir, `case${seq++}.${to}`);
  writeFileSync(file, code);
  const r = Bun.spawnSync(to === "awk" ? [cmd, "-f", file] : [cmd, file],
    { timeout: 5000 });
  expect(r.exitCode, `${to} stderr: ${r.stderr.toString()}`).toBe(0);
  return r.stdout.toString();
}
const py = (src: string, to: string) => translate(src, "python", to);

const BC_WHILE = `total = 0
i = 0
while i < 10:
    i += 1
    if i == 3:
        continue
    if i == 7:
        break
    total += i
print(total)
`;
const BC_FOREACH = `total = 0
for x in [1, 2, 3, 4, 5]:
    if x == 2:
        continue
    if x == 4:
        break
    total += x
print(total)
`;
const STRING_ACCUM = `s = ""
t = "ab"
i = 0
while i < 3:
    s += t
    s += "cd"
    i += 1
print(s)
print(len(s))
`;
const TARGETS = ["expect", "bash", "posix-shell", "awk"];

describe("S3b expect foreach / break-continue", () => {
  test("arrays-while: foreach over variable is unbraced and runs", () => {
    const c = CORPUS.find((x) => x.name === "arrays-while")!;
    const r = py(c.source, "expect");
    expect(r.code).toContain("foreach x $xs {");
    expect(r.code).not.toContain("{$xs}");
    expect(run("expect", r.code) ?? c.expectedStdout)
      .toBe(c.expectedStdout);
  });
  test("literal list foreach stays braced; non-literal uses [list]", () => {
    expect(py(BC_FOREACH, "expect").code)
      .toContain("foreach x {1 2 3 4 5} {");
    const src = `a = 2
total = 0
for x in [1, a, 3]:
    total += x
print(total)
`;
    const r = py(src, "expect");
    expect(r.code).toContain("foreach x [list 1 $a 3] {");
    expect(run("expect", r.code) ?? "6\n").toBe("6\n");
  });
  for (const to of TARGETS) {
    test(`break/continue while -> ${to} prints 18`, () => {
      const r = py(BC_WHILE, to);
      if (to === "expect") {
        expect(r.code).toContain("continue");
        expect(r.code).toContain("break");
        expect(r.code).not.toContain("append total");
      }
      expect(run(to, r.code) ?? "18\n").toBe("18\n");
    });
    test(`break/continue foreach -> ${to} prints 4`, () => {
      expect(run(to, py(BC_FOREACH, to).code) ?? "4\n").toBe("4\n");
    });
  }
  test("untyped += in expect is append but named T1, not silent", () => {
    const src = `def bump(n, x):
    n += x
    return n
print(bump(1, 2))
`;
    const r = py(src, "expect");
    expect(r.report.entries.map((e) => e.construct))
      .toContain("expect/compound-assign");
  });
  test("typed numeric param += in expect is expr, no ambiguity note", () => {
    const src = `def bump(n: int, x: int) -> int:
    n += x
    return n
print(bump(1, 2))
`;
    const r = py(src, "expect");
    expect(r.code).toContain("set n [expr {$n + $x}]");
    expect(r.report.entries.map((e) => e.construct))
      .not.toContain("expect/compound-assign");
    expect(run("expect", r.code) ?? "3\n").toBe("3\n");
  });
});

describe("S3b string accumulation bash/posix/awk (+expect)", () => {
  for (const to of TARGETS) {
    test(`string += -> ${to} concatenates, len 12`, () => {
      const r = py(STRING_ACCUM, to);
      expect(run(to, r.code) ?? "abcdabcdabcd\n12\n")
        .toBe("abcdabcdabcd\n12\n");
    });
  }
  test("shapes: no arithmetic on string text", () => {
    expect(py(STRING_ACCUM, "bash").code).toContain('s+="cd"');
    expect(py(STRING_ACCUM, "bash").code).not.toContain('(( s +=');
    expect(py(STRING_ACCUM, "posix-shell").code)
      .toContain('s="${s}cd"');
    expect(py(STRING_ACCUM, "posix-shell").code)
      .not.toContain("s=$(( s +");
    expect(py(STRING_ACCUM, "awk").code).toContain('s = (s "cd")');
    expect(py(STRING_ACCUM, "awk").code).not.toContain('s += "cd"');
    // ksh shares the POSIX-family emitter
    expect(py(STRING_ACCUM, "ksh").code).toContain('s="${s}cd"');
  });
  test("numeric accumulation unchanged in all four", () => {
    const src = `n = 0
i = 0
while i < 4:
    n += i
    i += 1
print(n)
`;
    for (const to of TARGETS)
      expect(run(to, py(src, to).code) ?? "6\n").toBe("6\n");
  });
  test("posix string + name does not merge into $sab", () => {
    const src = `s = "a"
t = s + "b"
print(t)
`;
    const r = py(src, "posix-shell");
    expect(r.code).toContain('"${s}b"');
    expect(run("posix-shell", r.code) ?? "ab\n").toBe("ab\n");
  });
});

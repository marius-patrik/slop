import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translate } from "../../packages/kernel/src/index";

// Track C known-broken list: awk/zsh neg-index, bash/zsh/perl/awk/lua
// join+repeat, perl sorted-reverse, expect-dict -> TS, plus the
// break/continue + string-accumulation corpus blockers. Differential:
// emitted code is executed where the toolchain exists.
function run(code: string, file: string, cmd: string[]): string | null {
  const dir = mkdtempSync(join(tmpdir(), "slop-trackc-"));
  const path = join(dir, file);
  writeFileSync(path, code);
  const r = spawnSync(cmd[0]!, [...cmd.slice(1), path],
    { encoding: "utf8", timeout: 10_000 });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT")
    return null; // toolchain absent: shape assertions still ran
  expect(r.status, `${cmd[0]} stderr: ${r.stderr}`).toBe(0);
  return r.stdout;
}

const NEG = "xs = [1, 2, 3, 4]\nprint(xs[-1])\nprint(xs[-4])\n";
const JOIN = "print(\"-\".join([\"a\", \"b\"]))\nprint(\"ab\" * 2)\n";

describe("neg-index / join-repeat differential", () => {
  const targets: [string, string, string[]][] = [
    ["awk", "t.awk", ["awk", "-f"]],
    ["bash", "t.sh", ["bash"]],
    ["zsh", "t.zsh", ["zsh"]],
    ["perl", "t.pl", ["perl"]],
    ["lua", "t.lua", ["lua"]],
  ];
  for (const [lang, file, cmd] of targets) {
    test(`${lang}: xs[-1]/xs[-4] count from the end`, () => {
      const out = run(translate(NEG, "python", lang).code, file, cmd);
      if (out !== null) expect(out).toBe("4\n1\n");
    });
    test(`${lang}: sep.join + string repeat`, () => {
      const out = run(translate(JOIN, "python", lang).code, file, cmd);
      if (out !== null) expect(out).toBe("a-b\nabab\n");
    });
  }
  test("perl: sorted(xs, reverse=True) is a real reverse sort", () => {
    const code = translate(
      "xs = [3, 1, 2]\nprint(\",\".join([str(x) for x in sorted(xs, reverse=True)]))\n",
      "python", "perl").code;
    expect(code).toContain("sort { $a <=> $b }");
    expect(code).toContain("reverse");
    const plain = translate("xs = [3, 1, 2]\nys = sorted(xs)\nprint(ys[0])\n",
      "python", "perl").code;
    const out = run(plain, "t.pl", ["perl"]);
    if (out !== null) expect(out).toBe("1\n");
  });
});

describe("expect dict -> typescript declares the dict", () => {
  test("dict set on a new var declares it (was undeclared d)", () => {
    const code = translate(
      "dict set d a 1\ndict set d b 2\nputs [dict get $d a]\n",
      "expect", "typescript").code;
    expect(code).toContain("let d = { a: 1 }");
    const out = run(code, "t.ts", ["bun"]);
    if (out !== null) expect(out).toBe("1\n");
  });
  test("set d(a) 1 declares a map first; nested dict set builds literal", () => {
    const a = translate("set d(a) 1\nputs $d(a)\n", "expect", "typescript").code;
    expect(a).toContain("let d = {}");
    const n = translate("dict set d a b 3\nputs [dict get $d a b]\n",
      "expect", "typescript").code;
    expect(n).toContain("let d = { a: { b: 3 } }");
    const out = run(n, "t.ts", ["bun"]);
    if (out !== null) expect(out).toBe("3\n");
  });
});

describe("break/continue + string accumulation blockers", () => {
  const BC = "for i in range(1, 8):\n    if i == 2:\n        continue\n" +
    "    if i == 5:\n        break\n    print(i)\n";
  for (const [lang, file, cmd] of [
    ["posix-shell", "t.sh", ["sh"]],
    ["zsh", "t.zsh", ["zsh"]],
  ] as [string, string, string[]][]) {
    test(`${lang}: continue in range loop increments (no infinite loop)`, () => {
      const out = run(translate(BC, "python", lang).code, file, cmd);
      if (out !== null) expect(out).toBe("1\n3\n4\n");
    });
  }
  const SA = "s = \"\"\nfor c in [\"a\", \"b\", \"c\", \"d\"]:\n    s += c\n" +
    "print(s)\nprint(len(s))\n";
  for (const [lang, file, cmd] of [
    ["lua", "t.lua", ["lua"]],
    ["perl", "t.pl", ["perl"]],
    ["php", "t.php", ["php"]],
  ] as [string, string, string[]][]) {
    test(`${lang}: string += concatenates, len(string) is length`, () => {
      const out = run(translate(SA, "python", lang).code, file, cmd);
      if (out !== null) expect(out).toBe("abcd\n4\n");
    });
  }
});

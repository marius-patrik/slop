// Verify/corpus deepen 2026-12-28: floored-mod / neg-index /
// string-join-repeat corpus cases + expect emitter exact forms for
// IR mod (floored), % (truncating), >>>, __at, __repeat, sep-join.
import { describe, expect, test } from "bun:test";
import "../../packages/kernel/src/index";
import { CORPUS, runCode, runCorpus, translate } from "../../packages/kernel/src/index";

const corpusCase = (name: string) => CORPUS.find((c) => c.name === name)!;
const NEW = ["floored-mod", "neg-index", "string-join-repeat"];

describe("corpus deepen cases", () => {
  test("present, tagged, source stdout pinned and true", async () => {
    expect(CORPUS.length).toBe(40); // orch-s3 +4 and trans-verify +5 core cases 2026-12-28
    for (const name of NEW) {
      const c = corpusCase(name);
      expect(c, name).toBeTruthy();
      expect(c.tags?.length, name).toBeGreaterThan(0);
      const r = await runCode(c.source, c.from);
      if (r.status === "skipped") continue;
      expect(r.status, name).toBe("ok");
      expect(r.stdout, name).toBe(c.expectedStdout);
    }
  }, 60_000);

  test("no failures on the probed runnable slice", async () => {
    const slice: Record<string, string[]> = {
      "floored-mod": ["typescript", "javascript", "perl", "bash", "zsh", "awk", "expect"],
      "neg-index": ["typescript", "javascript", "perl", "bash", "expect"],
      "string-join-repeat": ["typescript", "javascript", "expect"],
    };
    for (const name of NEW) {
      const report = await runCorpus([corpusCase(name)], {
        targets: slice[name], concurrency: 4,
      });
      for (const e of report.entries)
        expect(["verified", "refused", "skipped"], `${name} ${e.to}: ${e.reason}`)
          .toContain(e.status);
      const ts = report.entries.find((e) => e.to === "typescript")!;
      expect(ts.status, `${name}: ${ts.reason}`).toBe("verified");
    }
  }, 120_000);
});

describe("expect exact forms", () => {
  test("floored mod is Tcl %, truncating % and >>> are exact forms", () => {
    const floored = translate("print(-7 % 3)\n", "python", "expect").code;
    expect(floored).toContain("%");
    expect(floored).not.toContain(" mod ");
    const trunc = translate("console.log(-7 % 3);\n", "typescript", "expect").code;
    expect(trunc).toContain("int(double(");
    const ushr = translate("console.log(-1 >>> 0);\n", "typescript", "expect").code;
    expect(ushr).toContain("% 4294967296");
    expect(ushr).toContain("% 32");
  });

  test("__at/__repeat/sep-join lower, never leak canonical names", () => {
    const at = translate("xs = [1, 2, 3]\nprint(xs[-1])\n", "python", "expect").code;
    expect(at).toContain("lindex");
    expect(at).not.toContain("__at");
    const rep = translate('print("ab" * 2)\n', "python", "expect").code;
    expect(rep).toContain("string repeat");
    expect(rep).not.toContain("__repeat");
    const join = translate('print("-".join(["a", "b"]))\n', "python", "expect").code;
    expect(join).toContain('[join [list "a" "b"] "-"]');
  });
});

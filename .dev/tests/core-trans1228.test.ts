// Track B core-langs deepen 2026-12-28: known-broken awk/zsh neg-index,
// bash/zsh/perl join-repeat, perl sorted-reverse, expect-dict -> TS,
// plus silent-mistranslation fixes in Python/TS/Rust/Go/Java core
// subset (match guard order, kwargs binding, len/in on dicts,
// any/all/divmod/isinstance, split maxsplit, int() strictness).
// Exact executed output where a toolchain exists; named T2 otherwise.
import { describe, expect, test } from "bun:test";
import "../../packages/kernel/src/index";
import { runCode, translate, tryTranslate } from "../../packages/kernel/src/index";

const code = (src: string, from: string, to: string) =>
  translate(src, from, to, { allowLossy: true, quietSemantics: true }).code;
const constructs = (src: string, from: string, to: string) =>
  translate(src, from, to, { allowLossy: true, quietSemantics: true })
    .report.entries.map((e) => `${e.tier}:${e.construct}`);

/** Translate and execute; returns null when the toolchain is absent. */
async function runTranslated(
  src: string, from: string, to: string,
): Promise<string | null> {
  const r = await runCode(code(src, from, to), to);
  if (r.status === "skipped") return null;
  expect(r.status, `${from}->${to}: ${r.stderr ?? ""}`).toBe("ok");
  return r.stdout;
}

const NEG_INDEX = "xs = [1, 2, 3, 4]\nprint(xs[-1])\nprint(xs[-4])\n";
const JOIN_REPEAT =
  'print("-".join(["a", "b"]))\nprint("ab" * 2)\n';

describe("known broken: neg-index / join-repeat (executed)", () => {
  for (const to of ["bash", "zsh", "awk", "perl"]) {
    test(`neg-index python -> ${to} prints 4, 1`, async () => {
      const out = await runTranslated(NEG_INDEX, "python", to);
      if (out !== null) expect(out).toBe("4\n1\n");
      expect(code(NEG_INDEX, "python", to)).not.toContain("__at");
    }, 30_000);
    test(`join-repeat python -> ${to} prints a-b, abab`, async () => {
      const out = await runTranslated(JOIN_REPEAT, "python", to);
      if (out !== null) expect(out).toBe("a-b\nabab\n");
      const c = code(JOIN_REPEAT, "python", to);
      expect(c).not.toContain("__repeat");
      expect(c).not.toContain(".join(");
    }, 30_000);
  }

  test("join with multi-char separator and name receiver (bash/zsh/awk/perl)", async () => {
    const src = 'xs = ["a", "b", "c"]\nprint("--".join(xs))\n';
    for (const to of ["bash", "zsh", "awk", "perl"]) {
      const out = await runTranslated(src, "python", to);
      if (out !== null) expect(out, to).toBe("a--b--c\n");
    }
  }, 60_000);

  test("sorted/any/all are named T2 in bash/zsh/awk, never undefined commands", () => {
    for (const to of ["bash", "zsh", "awk"]) {
      const r = tryTranslate("ys = sorted([3, 1, 2])\nprint(ys[0])\n", "python", to,
        { quietSemantics: true });
      expect("refused" in r && r.refused, to).toBe(true);
      expect(constructs("ys = sorted([3, 1, 2])\nprint(ys[0])\n", "python", to))
        .toContain(`T2:${to}/sorted`);
    }
  });
});

describe("perl sorted / join / dict", () => {
  test("sorted reverse + numeric vs string order, executed", async () => {
    const src = "xs = [10, 2, 1]\nys = sorted(xs, reverse=True)\n" +
      "print(ys[0])\nprint(ys[2])\n" +
      "ws = sorted(['b', 'a'])\nprint(ws[0])\n" +
      "print(sorted([3, 1, 2])[0])\n";
    const out = await runTranslated(src, "python", "perl");
    if (out !== null) expect(out).toBe("10\n1\na\n1\n");
    expect(code(src, "python", "perl")).not.toContain("$sorted");
  }, 30_000);

  test("sorted key=len, executed", async () => {
    const src = "ys = sorted(['bb', 'a', 'ccc'], key=len)\nprint(ys[0])\n";
    const out = await runTranslated(src, "python", "perl");
    if (out !== null) expect(out).toBe("a\n");
  }, 30_000);

  test("len/in/keys/values/getOrDefault on dict, executed", async () => {
    const src = "d = {'a': 1, 'b': 2}\nprint(len(d))\n" +
      "print('a' in d)\nprint(d.get('z', 9))\n";
    const out = await runTranslated(src, "python", "perl");
    if (out !== null) expect(out).toBe("2\ntrue\n9\n");
  }, 30_000);
});

describe("expect dict -> typescript (executed)", () => {
  const cases: Record<string, [string, string]> = {
    size: ["set d [dict create a 1 b 2]\nputs [dict size $d]\n", "2\n"],
    keysValues: [
      "set d [dict create a 1 b 2]\nputs [llength [dict keys $d]]\n" +
      "puts [llength [dict values $d]]\n", "2\n2\n"],
    existsEmpty: [
      "set d [dict create a \"\"]\nputs [dict exists $d a]\n" +
      "puts [dict exists $d z]\n", "true\nfalse\n"],
    merge: [
      "set d [dict merge [dict create a 1] [dict create a 9 b 2]]\n" +
      "puts [dict get $d a]\nputs [dict get $d b]\n", "9\n2\n"],
    getdef: ["set d [dict create a 1]\nputs [dict getdef $d z 9]\n", "9\n"],
    unset: [
      "set d [dict create a 1 b 2]\ndict unset d a\n" +
      "puts [dict size $d]\n", "1\n"],
    incr: [
      "set d [dict create a 1]\ndict incr d a\ndict incr d z 5\n" +
      "puts [dict get $d a]\nputs [dict get $d z]\n", "2\n5\n"],
    append: [
      "set d [dict create a x]\ndict append d a y\n" +
      "puts [dict get $d a]\n", "xy\n"],
    for: [
      "set d [dict create a 1]\ndict for {k v} $d { puts \"$k=$v\" }\n",
      "a=1\n"],
  };
  for (const [name, [src, expected]] of Object.entries(cases)) {
    test(`dict ${name}`, async () => {
      const out = await runTranslated(src, "expect", "typescript");
      if (out !== null) expect(out).toBe(expected);
      expect(code(src, "expect", "typescript")).not.toContain("__del");
      expect(code(src, "expect", "typescript")).not.toContain("__spread");
    }, 30_000);
  }

  test("dict size is not .length; odd dict create refuses", () => {
    const c = code("set d [dict create a 1]\nputs [dict size $d]\n",
      "expect", "typescript");
    expect(c).toContain("Object.keys(d).length");
    const r = tryTranslate("set d [dict create a]\n", "expect", "typescript",
      { quietSemantics: true });
    expect("refused" in r && r.refused).toBe(true);
  });

  test("expect round-trip keeps dict forms", () => {
    const src = "set d [dict create a 1 b 2]\ndict unset d a\n" +
      "puts [dict size $d]\nputs [dict exists $d b]\n";
    const back = code(src, "expect", "expect");
    expect(back).toContain("dict unset d");
    expect(back).toContain("[dict exists $d");
    expect(back).not.toContain("__del");
    expect(back).not.toContain("__has");
  });
});

describe("python core silent fixes -> typescript (executed)", () => {
  test("match capture+guard order and wildcard", async () => {
    const src = "def f(n):\n    match n:\n" +
      "        case x if x > 10:\n            return 'big'\n" +
      "        case 1 | 2:\n            return 'small'\n" +
      "        case _:\n            return 'other'\n" +
      "print(f(20))\nprint(f(2))\nprint(f(5))\n";
    const out = await runTranslated(src, "python", "typescript");
    if (out !== null) expect(out).toBe("big\nsmall\nother\n");
    const py = await runTranslated(src, "python", "python");
    if (py !== null) expect(py).toBe("big\nsmall\nother\n");
  }, 30_000);

  test("kwargs bind to declared fn params", async () => {
    const src = "def f(a, b=2, c=3):\n    return a + b + c\n" +
      "print(f(1, c=10))\n";
    for (const to of ["typescript", "perl", "python"]) {
      const out = await runTranslated(src, "python", to);
      if (out !== null) expect(out, to).toBe("13\n");
    }
    expect(code(src, "python", "rust")).toContain("f(1, 2, 10)");
    expect(code(src, "python", "go")).toContain("f(1, 2, 10)");
    expect(code(src, "python", "java")).toContain("f(1, 2, 10)");
  }, 60_000);

  test("len/in on dict, any/all, divmod, isinstance, split maxsplit", async () => {
    const src = "d = {'a': 1, 'b': 2}\nprint(len(d))\n" +
      "print('a' in d)\nprint('z' in d)\n" +
      "print(any([False, True]))\nprint(all([True, False]))\n" +
      "print(divmod(17, 5)[0])\nprint(divmod(-17, 5)[1])\n" +
      "print(isinstance(5, int))\nprint(isinstance('a', int))\n" +
      "print('a,b,c'.split(',', 1)[1])\n" +
      "print('a,b,c'.rsplit(',', 1)[0])\n";
    const out = await runTranslated(src, "python", "typescript");
    if (out !== null)
      expect(out).toBe(
        "2\ntrue\nfalse\ntrue\nfalse\n3\n3\ntrue\nfalse\nb,c\na,b\n");
  }, 30_000);

  test("int('zz') raises instead of NaN; int(' 42 ') parses", async () => {
    const ok = await runTranslated("print(int(' 42 '))\n", "python",
      "typescript");
    if (ok !== null) expect(ok).toBe("42\n");
    const c = code(
      "try:\n    x = int('zz')\n    print('no')\nexcept ValueError:\n    print('ve')\n",
      "python", "typescript");
    const r = await runCode(c, "typescript");
    if (r.status !== "skipped") {
      expect(r.status).toBe("ok");
      expect(r.stdout).toBe("ve\n");
    }
  }, 30_000);
});

describe("rust/go/java sorted/any/all/in (text; no toolchain here)", () => {
  const src = "xs = [3, 1, 2]\nys = sorted(xs, reverse=True)\n" +
    "print(ys[0])\nprint(any([False, True]))\n" +
    "d = {'a': 1}\nprint('a' in d)\n" +
    "print('a,b,c'.split(',', 1)[1])\n";
  test("rust", () => {
    const c = code(src, "python", "rust");
    expect(c).toContain("sort_by(|__a, __b| __b.cmp(__a))");
    expect(c).toContain(".iter().any(");
    expect(c).toContain("contains_key");
    expect(c).toContain("splitn(");
    expect(c).not.toContain("sorted(");
    expect(c).not.toContain("any(vec!");
  });
  test("go", () => {
    const c = code(src, "python", "go");
    expect(c).toContain("sort.Slice(__v");
    expect(c).toContain("__v[__j] < __v[__i]");
    expect(c).toContain("strings.SplitN");
    expect(c).not.toContain("sorted(");
    expect(c).not.toContain("strings.Contains(d");
  });
  test("java", () => {
    const c = code(src, "python", "java");
    expect(c).toContain("Comparator.reverseOrder()");
    expect(c).toContain("anyMatch");
    expect(c).toContain("containsKey");
    expect(c).toContain("Pattern.quote");
    expect(c).not.toContain("sorted(xs");
  });
});

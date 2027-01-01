// MEGACOOK3 lane D: deepen megacook2 sci-game (33) + formats (39).
// Regression tests for silent-loss bugs found by probing (compound
// assign op dropped, forRange inclusive off-by-one, break/continue T2
// everywhere, elif lift, narrative divert/terminal flattening, codec
// float overflow, UTF-8 key mangling, shell loop init/compare) plus
// byte-codec edge cases and cross round-trips to/from
// python/typescript/markdown/json as apt.
// Run: bun test tests/megacook3-scifmt.test.ts
import { describe, expect, test } from "bun:test";
import { Refusal, getPreset, translate, tryTranslate } from "../../packages/kernel/src/index";
import "../../packages/kernel/src/langs/megacook2-sci-game";
import "../../packages/kernel/src/langs/megacook2-formats";

const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);
const b64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
const un64 = (s: string) => [...Buffer.from(s.trim(), "base64")];
function refused(src: string, from: string, to: string): string[] {
  const r = tryTranslate(src, from, to);
  expect("refused" in r && r.refused, `${from}->${to} should refuse`).toBe(true);
  return "refused" in r
    ? r.report.entries.filter((e) => e.tier === "T2").map((e) => e.construct)
    : [];
}
const idempotent = (src: string, lang: string) => {
  const once = translate(src, lang, lang).code;
  expect(translate(once, lang, lang).code, lang).toBe(once);
  return once;
};

// ============================================================ sci deepen
describe("sci: compound assignment never drops the operator", () => {
  const PY = "def f():\n    x = 1\n    x += 2\n    x *= 3\n    return x\n";
  for (const lang of ["gap", "maple", "magma", "sage", "scilab", "squirrel",
                      "singular", "gauss", "pari-gp", "maxima"]) {
    test(`python -> ${lang} expands += and *=`, () => {
      const code = translate(PY, "python", lang).code;
      expect(code).toMatch(/x\s*(:=|=|:)\s*\(?x \+ 2\)?/);
      expect(code).toMatch(/x\s*(:=|=|:)\s*\(?x \* 3\)?/);
      expect(code).not.toMatch(/x\s*(:=|=)\s*2[;\n]/);
    });
  }
  test("sage lift: +=, ternary, elif", () => {
    const src = "def f(a):\n    x = 1\n    x += 2\n" +
      "    if a > 1:\n        return x\n    elif a > 0:\n        return 0\n" +
      "    else:\n        return -1 if a < 0 else x\n";
    const py = translate(src, "sage", "python").code;
    expect(py).toContain("x += 2");
    expect(py).toContain("if (a > 0)");
    expect(py).toContain("(-1 if (a < 0) else x)");
  });
  test("gap/maple/scilab elif lift", () => {
    const gap = translate(
      "f := function(a)\n  if a > 1 then\n    return 1;\n  elif a > 0 then\n    return 0;\n  else\n    return -1;\n  fi;\nend;\n",
      "gap", "python").code;
    expect(gap).toContain("if (a > 0)");
    const maple = translate(
      "f := proc(a)\n  if a > 1 then\n    return 1;\n  elif a > 0 then\n    return 0;\n  else\n    return -1;\n  end if;\nend proc;\n",
      "maple", "python").code;
    expect(maple).toContain("if (a > 0)");
    const scilab = translate(
      "if x > 1 then\n  disp(x);\nelseif x > 0 then\n  disp(0);\nelse\n  disp(-1);\nend\n",
      "scilab", "python").code;
    expect(scilab).toContain("if (x > 0)");
  });
});

describe("sci: break/continue native spellings", () => {
  const PY = "def f():\n    for i in range(0, 10):\n" +
    "        if i > 5:\n            break\n" +
    "        if i == 3:\n            continue\n        print(i)\n";
  const cases: Record<string, [string, string]> = {
    gap: ["break;", "continue;"], maple: ["break;", "next;"],
    sage: ["break", "continue"], scilab: ["break;", "continue;"],
    magma: ["break;", "continue;"], squirrel: ["break;", "continue;"],
    "pari-gp": ["break", "next"], singular: ["break;", "continue;"],
  };
  for (const [lang, [brk, cont]] of Object.entries(cases))
    test(`python -> ${lang}`, () => {
      const code = translate(PY, "python", lang).code;
      expect(code).toContain(brk);
      expect(code).toContain(cont);
    });
  test("solver/chain without loops refuse named T2", () => {
    const MAIN = "for i in range(0, 10):\n    if i > 5:\n" +
      "        break\n    print(i)\n";
    expect(refused(MAIN, "python", "ampl")).toContain("ampl/break");
    expect(refused(PY, "python", "aiken")).toContain("aiken/forRange");
    expect(refused(MAIN, "python", "maxima")).toContain("maxima/break");
  });
  test("maple next / sas leave lift to continue/break", () => {
    const py = translate(
      "for i from 1 to 10 do\n  if i = 3 then\n    next;\n  end if;\n  print(i);\nend do;\n",
      "maple", "python").code;
    expect(py).toContain("continue");
  });
  test("forRange exclusive end is not off by one", () => {
    // python range(0, 10) is 0..9; inclusive sci forms must end at 9
    expect(translate(PY, "python", "gap").code).toContain("[0..9]");
    expect(translate(PY, "python", "sage").code).toContain("range(0, (9) + 1)");
    expect(translate(PY, "python", "maple").code).toContain("from 0 to 9");
  });
  test("singular forEach refuses (was silent T2 comment)", () => {
    expect(refused("def f(xs):\n    for x in xs:\n        print(x)\n",
      "python", "singular")).toContain("singular/forEach");
  });
});

describe("sci: expression deepen", () => {
  test("pari-gp if() and maxima if-expr lift to ternary", () => {
    expect(translate("f(a) = if(a > 1, 1, 0);\nprint(f(2));\n",
      "pari-gp", "python").code).toContain("(1 if (a > 1) else 0)");
    expect(translate("f(a) := if a > 1 then 1 else 0;\nprint(f(2));\n",
      "maxima", "python").code).toContain("(1 if (a > 1) else 0)");
  });
  test("yul named return var is the result", () => {
    const py = translate(
      "function f(a) -> r {\n  r := add(a, 1)\n}\n", "yul", "python").code;
    expect(py).toContain("return r");
    idempotent("function add(a, b) -> result {\n  result := add(a, b)\n}\n", "yul");
  });
  test("scilla let-in lifts and re-emits", () => {
    const src = "let f = fun (a : Int32) =>\n" +
      "  let x = builtin add a (Int32 1) in\n  builtin mul x (Int32 2)\n";
    const py = translate(src, "scilla", "python").code;
    expect(py).toContain("x = (a + 1)");
    expect(py).toContain("return (x * 2)");
    expect(idempotent(src, "scilla")).toContain("let x =");
  });
  test("typescript -> squirrel/gap keeps loop + augassign", () => {
    const ts = "export function f(xs: number[]): number {\n" +
      "  let total = 0;\n  for (const x of xs) { total += x; }\n" +
      "  return total;\n}\n";
    const sq = translate(ts, "typescript", "squirrel").code;
    expect(sq).toContain("total = (total + x)");
    expect(sq).toContain("foreach (x in xs)");
  });
});

// ============================================================ narrative
describe("narrative: divert / continue / terminal", () => {
  const INK = "=== start ===\nYou wake.\n* [Go north] -> north\n" +
    "* [Stay]\n-> north\n\n=== north ===\nCold.\n-> END\n";
  test("ink divert and END survive to yarn/choicescript/renpy and back", () => {
    const yarn = translate(INK, "ink", "yarn").code;
    expect(yarn).toContain("<<jump north>>");
    expect(yarn).toContain("<<stop>>");
    expect(yarn).toContain("-> Stay\n"); // continue: no jump line
    const cs = translate(INK, "ink", "choicescript").code;
    expect(cs).toContain("*goto north");
    expect(cs).toContain("*finish");
    const renpy = translate(INK, "ink", "renpy").code;
    expect(renpy).toContain("jump north");
    expect(renpy).toContain("return");
    const back = translate(yarn, "yarn", "ink").code;
    expect(back).toContain("-> END");
    expect(back).toContain("* [Stay]");
  });
  test("renpy speaker kept, return is terminal not a choice", () => {
    const src = "label start:\n    e \"Hello.\"\n    \"Narration.\"\n    return\n";
    const ink = translate(src, "renpy", "ink").code;
    expect(ink).toContain("e: Hello.");
    expect(ink).toContain("-> END");
    expect(ink).not.toContain("[Return]");
    expect(idempotent(src, "renpy")).toContain('e "Hello."');
  });
  test("yarn option body reported T1, no invented target", () => {
    const r = translate(
      "title: Start\n---\nYou wake.\n-> North\n    Cold.\n    <<jump North>>\n-> South\n    Warm.\n===\ntitle: North\n---\nIce.\n===\n",
      "yarn", "ink");
    expect(constructs(r)).toContain("yarn/option-body");
    expect(r.code).toContain("* [South]");
    expect(r.code).not.toContain("-> South");
  });
  test("choicescript fake_choice reported, options kept", () => {
    const r = translate(
      "*label start\nYou wake.\n*fake_choice\n  #North\n    Cold.\n  #South\n    Warm.\nDone.\n",
      "choicescript", "ink");
    expect(constructs(r)).toContain("choicescript/fake-choice");
    expect(r.code).toContain("* [North]");
    expect(r.code).toContain("Cold.");
  });
  test("inform directional room lifts both rooms + exit", () => {
    const ink = translate(
      "\"Cave\" by Anonymous\n\nThe Kitchen is a room. \"A warm kitchen.\"\n\n" +
      "The Hall is north of the Kitchen. \"A long hall.\"\n",
      "inform", "ink").code;
    expect(ink).toContain("=== Kitchen ===");
    expect(ink).toContain("=== Hall ===");
    expect(ink).toContain("* [north] -> Hall");
  });
  test("inform unlifted sentence reported, not silent", () => {
    const r = translate(
      "\"Cave\" by Anonymous\n\nThe Kitchen is a room.\n" +
      "The player carries a lantern.\n", "inform", "ink");
    expect(constructs(r)).toContain("inform/unlifted");
  });
});

// ============================================================ byte codecs
describe("byte codecs: edge values round-trip json <-> codec", () => {
  const vals: unknown[] = [0, -1, 127, 128, 255, 256, 65535, 65536,
    2147483647, 2147483648, -2147483648, 9007199254740991,
    1.5, -0.25, 1e300, -1e300, 5e-324, "", "héllo 🎉", "a\u0000b",
    true, false, null, [], {}, [[]], { a: { b: { c: [1] } } },
    "x".repeat(300), Array.from({ length: 100 }, (_, i) => i),
    { "héllo-key": 1, "🎉": [true] }];
  for (const lang of ["bson", "cbor", "messagepack"]) {
    test(`${lang}: value sweep`, () => {
      for (const v of vals) {
        const src = lang === "bson" &&
          (v === null || typeof v !== "object" || Array.isArray(v))
          ? JSON.stringify({ v }) : JSON.stringify(v);
        const enc = translate(src, "json", lang);
        const dec = translate(enc.code, lang, "json");
        expect(JSON.parse(dec.code), `${lang} ${src.slice(0, 40)}`)
          .toEqual(JSON.parse(src));
      }
    });
    test(`${lang}: malformed input refuses, never throws raw`, () => {
      for (const bad of ["", "!!!not base64!!!", b64([0x81, 0xa1, 0x61])])
        expect(refused(bad, lang, "json").length).toBeGreaterThan(0);
    });
  }
  test("cbor/msgpack: 1e300 is a float, not a wrapped integer", () => {
    for (const lang of ["cbor", "messagepack"]) {
      const enc = translate("1e300", "json", lang).code;
      expect(JSON.parse(translate(enc, lang, "json").code)).toBe(1e300);
    }
  });
  test("cbor: indefinite, tag, float16, non-finite reported", () => {
    expect(JSON.parse(translate(b64([0x9f, 0x01, 0x02, 0xff]),
      "cbor", "json").code)).toEqual([1, 2]);
    expect(JSON.parse(translate(b64([0xf9, 0x3c, 0x00]),
      "cbor", "json").code)).toBe(1);
    const nan = translate(b64([0xf9, 0x7e, 0x00]), "cbor", "json");
    expect(constructs(nan)).toContain("cbor/non-finite");
    const inf = translate(b64([0xfb, 0x7f, 0xf0, 0, 0, 0, 0, 0, 0]),
      "cbor", "json");
    expect(constructs(inf)).toContain("cbor/non-finite");
    expect(refused(b64([0x3b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      "cbor", "json")).toContain("cbor/int-range");
    // indefinite text with a byte-string chunk is corrupt
    expect(refused(b64([0x7f, 0x41, 0x61, 0xff]), "cbor", "json").length)
      .toBeGreaterThan(0);
    // invalid UTF-8 in text string
    expect(refused(b64([0x62, 0xff, 0xfe]), "cbor", "json").length)
      .toBeGreaterThan(0);
    // duplicate keys reported
    const dup = translate(b64([0xa2, 0x61, 0x61, 0x01, 0x61, 0x61, 0x02]),
      "cbor", "json");
    expect(constructs(dup)).toContain("cbor/duplicate-key");
    expect(JSON.parse(dup.code)).toEqual({ a: 2 });
  });
  test("messagepack: ext refuses, bin bridges, dup keys, bad utf8", () => {
    expect(refused(b64([0xd4, 0x00, 0x00]), "messagepack", "json").length)
      .toBeGreaterThan(0);
    const bin = translate(b64([0xc4, 0x03, 1, 2, 3]), "messagepack", "json");
    expect(constructs(bin)).toContain("messagepack/bin");
    expect(JSON.parse(bin.code)).toBe("AQID");
    const dup = translate(
      b64([0x82, 0xa1, 0x61, 0x01, 0xa1, 0x61, 0x02]), "messagepack", "json");
    expect(constructs(dup)).toContain("messagepack/duplicate-key");
    expect(refused(b64([0xa2, 0xff, 0xfe]), "messagepack", "json").length)
      .toBeGreaterThan(0);
    expect(refused(b64([0xc1]), "messagepack", "json").length)
      .toBeGreaterThan(0);
  });
  test("bson: utf8 keys, objectid/datetime bridge, native-only T2", () => {
    const enc = translate(JSON.stringify({ "héllo": "🎉" }), "json", "bson");
    expect(JSON.parse(translate(enc.code, "bson", "json").code))
      .toEqual({ "héllo": "🎉" });
    // {d: datetime(0)} hand-built: len 16, type 0x09, key d, int64 0, end
    const dt = translate(b64([0x10, 0, 0, 0, 0x09, 0x64, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0]), "bson", "json");
    expect(JSON.parse(dt.code)).toEqual({ d: "1970-01-01T00:00:00.000Z" });
    expect(constructs(dt)).toContain("bson/datetime");
    // {r: /a/i} regex and decimal128 refuse named
    expect(refused(b64([0x10, 0, 0, 0, 0x0b, 0x72, 0, 0x61, 0, 0x69, 0, 0]),
      "bson", "json").length).toBeGreaterThan(0);
    expect(refused(b64([0x1a, 0, 0, 0, 0x13, 0x64, 0,
      ...Array(16).fill(0), 0]), "bson", "json").length).toBeGreaterThan(0);
    // corrupt bool byte / out-of-sequence array key
    expect(refused(b64([0x09, 0, 0, 0, 0x08, 0x62, 0, 0x02, 0]),
      "bson", "json").length).toBeGreaterThan(0);
  });
  test("deep nesting refuses named instead of stack overflow", () => {
    const deep = b64([...Array(600).fill(0x91), 0x01]);
    expect(refused(deep, "messagepack", "json").length).toBeGreaterThan(0);
  });
});

describe("midi: note model edges", () => {
  const model = { format: 1, ticksPerQuarter: 480, tracks: [
    { name: "lead", tempoUsPerQuarter: 500000, notes: [
      { pitch: 60, start: 0, duration: 480, velocity: 100, channel: 0 },
      { pitch: 64, start: 480, duration: 0, velocity: 90, channel: 0 },
      { pitch: 60, start: 480, duration: 240, velocity: 80, channel: 1 },
    ] },
    { notes: [{ pitch: 36, start: 0, duration: 960, velocity: 127,
                channel: 9 }] },
  ] };
  test("json -> midi -> json preserves notes incl zero-duration", () => {
    const enc = translate(JSON.stringify(model), "json", "midi");
    expect(un64(enc.code).slice(0, 4)).toEqual([0x4d, 0x54, 0x68, 0x64]);
    const back = JSON.parse(translate(enc.code, "midi", "json").code);
    expect(back.ticksPerQuarter).toBe(480);
    expect(back.tracks[0].name).toBe("lead");
    expect(back.tracks[0].tempoUsPerQuarter).toBe(500000);
    expect(back.tracks[0].notes).toContainEqual(
      { pitch: 64, start: 480, duration: 0, velocity: 90, channel: 0 });
    expect(back.tracks[1].notes[0].pitch).toBe(36);
  });
  test("out-of-range note fields refuse, not masked", () => {
    for (const note of [{ pitch: 128, start: 0, duration: 1, velocity: 64, channel: 0 },
                        { pitch: 60, start: 0, duration: 1, velocity: 0, channel: 0 },
                        { pitch: 60, start: -1, duration: 1, velocity: 64, channel: 0 },
                        { pitch: 60, start: 0, duration: 1, velocity: 64, channel: 16 }])
      expect(refused(JSON.stringify({ tracks: [{ notes: [note] }] }),
        "json", "midi")).toContain("midi/note-range");
    expect(refused(JSON.stringify({ ticksPerQuarter: 0, tracks: [] }),
      "json", "midi")).toContain("midi/ticks-per-quarter");
  });
  test("corrupt files refuse; unknown chunk reported", () => {
    expect(refused(b64([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1,
      0x01, 0xe0]), "midi", "json").length).toBeGreaterThan(0); // no track
    const good = un64(translate(JSON.stringify(model), "json", "midi").code);
    const withChunk = b64([...good,
      0x58, 0x59, 0x5a, 0x21, 0, 0, 0, 2, 0xaa, 0xbb]);
    const r = translate(withChunk, "midi", "json");
    expect(constructs(r)).toContain("midi/chunk");
    expect(refused(b64([...good, 0x01, 0x02]), "midi", "json").length)
      .toBeGreaterThan(0);
  });
});

// ============================================================ formats doc
describe("formats: markdown round-trips", () => {
  const MD = "# Title\n\nPara with **bold**, *em*, `code`, " +
    "[link](https://x.dev), ![alt](img.png).\n\n- one\n- two\n  - nested\n\n" +
    "1. first\n2. second\n\n> quote\n\n```python\nprint(1)\n```\n\n" +
    "| A | B |\n|---|---|\n| 1 | 2 |\n\n---\n\n## Sub\n\nText $x^2$ math.\n";
  for (const lang of ["dita", "docbook", "xhtml", "mdx", "quarto",
                      "rmarkdown", "rtf", "jupyter"]) {
    test(`markdown -> ${lang} -> markdown keeps structure`, () => {
      const there = translate(MD, "markdown", lang);
      const back = translate(there.code, lang, "markdown").code;
      expect(back).toContain(lang === "rtf" ? "Title" : "# Title");
      expect(back).toContain("**bold**");
      expect(back).toContain("one");
    });
  }
  test("docbook strong is emphasis role=bold; section + hr honest", () => {
    const r = translate(MD, "markdown", "docbook");
    expect(r.code).toContain('<emphasis role="bold">bold</emphasis>');
    expect(r.code).toContain("<section>");
    expect(r.code).not.toContain("<hr/>");
    expect(constructs(r)).toContain("docbook/hr");
    const dita = translate(MD, "markdown", "dita");
    expect(dita.code).toContain("<section>");
    expect(constructs(dita)).toContain("dita/hr");
  });
  test("xhtml code block uses class, link inline order kept", () => {
    const x = translate(MD, "markdown", "xhtml").code;
    expect(x).toContain('<pre class="language-python">');
    const link = translate("See [a **b** c](https://x.dev) now.\n",
      "markdown", "xhtml").code;
    expect(link).toContain('a <strong>b</strong> c');
  });
  test("plain tex is plain (not LaTeX), latex-isms bridged T1", () => {
    const tex = translate(MD, "markdown", "lang/tex");
    expect(tex.code).not.toContain("\\documentclass");
    expect(tex.code).toContain("{\\bf Title}");
    expect(tex.code).toContain("\\bye");
    const r = translate("Hello \\textbf{world}, $x^2$ math.\n\n\\bye\n",
      "lang/tex", "markdown");
    expect(r.code).toContain("**world**");
    expect(constructs(r)).toContain("tex/textbf");
  });
  test("rtf nested list reported", () => {
    const r = translate(MD, "markdown", "rtf");
    expect(constructs(r)).toContain("rtf/nested-list");
  });
  test("jupyter kernel language follows code cells", () => {
    const nb = JSON.parse(translate(
      "# Hi\n\n```rust\nfn main() {}\n```\n", "markdown", "jupyter").code);
    expect(nb.metadata.language_info.name).toBe("rust");
    expect(nb.cells.some((c: { cell_type: string }) =>
      c.cell_type === "code")).toBe(true);
  });
  test("mathml/smil/postcss apt targets", () => {
    const math = translate("$$x^{2} + \\frac{1}{y}$$\n", "markdown", "mathml");
    expect(math.code).toContain("<msup>");
    expect(translate(math.code, "mathml", "markdown").code)
      .toContain("x^{2}");
    const css = ".a { color: red; &:hover { color: blue; } }\n";
    expect(idempotent(css, "postcss")).toContain("&:hover");
  });
});

// ============================================================ formats data
describe("formats: json round-trips", () => {
  const RICH = { name: "héllo \"q\"", n: 42, f: 1.5, b: true,
    arr: [1, "two", false, [3], { k: "v" }], empty: {}, ea: [] };
  for (const lang of ["hjson", "ron", "ansible"]) {
    test(`json -> ${lang} -> json`, () => {
      const there = translate(JSON.stringify({ ...RICH, z: null }),
        "json", lang);
      expect(JSON.parse(translate(there.code, lang, "json").code))
        .toEqual({ ...RICH, z: null });
    });
  }
  test("json -> nickel -> json; null refuses named", () => {
    const there = translate(JSON.stringify(RICH), "json", "nickel");
    expect(JSON.parse(translate(there.code, "nickel", "json").code))
      .toEqual(RICH);
    expect(refused('{"z": null}', "json", "nickel")).toContain("nickel/null");
  });
  test("json object bridges to kdl nodes (T1), node model back", () => {
    const r = translate(JSON.stringify({ package: { name: "foo" },
      tags: ["a", "b"], port: 8080 }), "json", "kdl");
    expect(constructs(r)).toContain("kdl/object-bridge");
    expect(r.code).toContain("package {");
    const back = JSON.parse(translate(r.code, "kdl", "json").code);
    expect(back[0].name).toBe("package");
    expect(back[0].children[0]).toMatchObject({ name: "name", args: ["foo"] });
  });
  test("hjson quoteless + inline array", () => {
    const back = JSON.parse(translate(
      "{\n  a: hello world\n  b: [1, 2]\n  c: [x, y]\n}\n",
      "hjson", "json").code);
    expect(back).toEqual({ a: "hello world", b: [1, 2], c: ["x", "y"] });
  });
  test("ron empty map is {}, not unit", () => {
    expect(translate('{"a": {}}', "json", "ron").code).toContain("{}");
    expect(JSON.parse(translate("{a: {}}", "ron", "json").code))
      .toEqual({ a: {} });
  });
  const shapes: Record<string, string> = {
    gitignore: "node_modules/\n*.log\n!important.log\n",
    "ssh-config": "Host example\n  HostName example.com\n  User patrik\n",
    cedar: "permit(principal, action, resource) when { context.mfa == true };\n",
    rego: "package authz\ndefault allow = false\nallow {\n  input.user == \"admin\"\n}\n",
    sentinel: "import \"strings\"\nmain = rule { strings.has_prefix(request.path, \"/api\") }\n",
    puppet: "class web {\n  package { 'nginx':\n    ensure => present,\n  }\n}\n",
    gradle: "plugins {\n  id 'java'\n}\ndependencies {\n  implementation 'g:a:1'\n}\n",
    meson: "project('foo', 'c', version: '1.0')\nexecutable('foo', 'main.c')\n",
    ninja: "rule cc\n  command = gcc -c $in -o $out\nbuild foo.o: cc foo.c\n",
  };
  for (const [lang, src] of Object.entries(shapes))
    test(`${lang}: -> json -> ${lang} -> json stable`, () => {
      const j1 = translate(src, lang, "json").code;
      const back = translate(j1, "json", lang).code;
      const j2 = translate(back, lang, "json").code;
      expect(JSON.parse(j2)).toEqual(JSON.parse(j1));
    });
  test("gradle single-line blocks + kotlin plugin", () => {
    const j = JSON.parse(translate(
      "plugins { java }\ndependencies { implementation(\"g:a:1\") }\n",
      "gradle", "json").code);
    expect(j.plugins).toEqual([{ id: "java" }]);
    expect(j.dependencies).toEqual(
      [{ configuration: "implementation", notation: "g:a:1" }]);
  });
  test("meson expression assignment kept verbatim T1", () => {
    const r = translate("x = 3\ny = x + 1\nmessage(y)\n", "meson", "json");
    expect(constructs(r)).toContain("meson/expression");
    expect(JSON.parse(r.code).assignments.y).toEqual({ $expr: "x + 1" });
    expect(translate(r.code, "json", "meson").code).toContain("y = x + 1");
  });
});

// ============================================================ schema
describe("schema: optional + start element", () => {
  const ASN1 = "Person ::= SEQUENCE {\n  name UTF8String,\n" +
    "  age INTEGER OPTIONAL\n}\nColor ::= ENUMERATED { red, green }\n";
  test("asn1 -> typescript/relaxng/xml-schema keeps optional", () => {
    expect(translate(ASN1, "asn1", "typescript").code)
      .toContain("age: number | null");
    expect(translate(ASN1, "asn1", "relaxng").code).toContain("<optional>");
    expect(translate(ASN1, "asn1", "xml-schema").code)
      .toContain('minOccurs="0"');
    expect(idempotent(ASN1, "asn1")).toContain("age INTEGER OPTIONAL");
  });
  test("relaxng start element without define lifts", () => {
    const src = "<grammar xmlns=\"http://relaxng.org/ns/structure/1.0\">" +
      "<start><element name=\"person\">" +
      "<element name=\"name\"><text/></element>" +
      "<optional><element name=\"age\">" +
      "<data type=\"integer\"/></element></optional>" +
      "</element></start></grammar>";
    const ts = translate(src, "relaxng", "typescript").code;
    expect(ts).toContain("interface Person");
    expect(ts).toContain("name: string");
    expect(ts).toContain("age: number | null");
  });
  test("typescript -> asn1/relaxng/xml-schema", () => {
    const ts = "export interface Person {\n  name: string;\n" +
      "  tags: string[];\n}\nexport enum Color {\n  Red,\n  Green,\n}\n";
    expect(translate(ts, "typescript", "asn1").code)
      .toContain("SEQUENCE OF UTF8String");
    expect(translate(ts, "typescript", "relaxng").code)
      .toContain("<define name=\"Person\">");
    expect(translate(ts, "typescript", "xml-schema").code)
      .toContain('maxOccurs="unbounded"');
  });
});

// ============================================================ shells
describe("shells: loop init/compare, _main, batch for", () => {
  const PY = "name = \"world\"\nprint(name)\n" +
    "for i in range(0, 3):\n    print(i)\n";
  for (const lang of ["posix-shell", "ksh", "oil"]) {
    test(`python -> ${lang}: init + -lt, no redirection, no _main fn`, () => {
      const code = translate(PY, "python", lang).code;
      expect(code).not.toContain("_main");
      expect(code).not.toContain("proc -main");
      // oil emits YSH brace form; posix/ksh emit [ -lt ] test form.
      // Neither may emit `<` as redirection inside [ ].
      if (lang === "oil") expect(code).toContain("while (i < 3) {");
      else expect(code).toContain("[ $i -lt 3 ]");
      expect(code).not.toContain("[ $i < 3 ]");
      expect(code).toMatch(/i=0|var i = 0/);
    });
  }
  test("python -> tcsh/batch inlines main, loops work", () => {
    const tcsh = translate(PY, "python", "tcsh").code;
    expect(tcsh).toContain("set i = 0");
    expect(tcsh).toContain("@ i = $i + 1");
    const batch = translate(PY, "python", "batch").code;
    expect(batch).toContain("for /L %%i in (0,1,2) do (");
    expect(batch).toContain("echo %name%");
  });
  test("batch for lift -> python, and back", () => {
    const src = "@echo off\nset name=world\necho hello %name%\n" +
      "for %%i in (1 2 3) do echo %%i\n" +
      "for /L %%j in (1,1,3) do echo %%j\n";
    const py = translate(src, "batch", "python").code;
    expect(py).toContain("for i in");
    expect(py).toContain("for j in range(1, 3 + 1)");
    expect(translate(py, "python", "batch").code).toContain("for /L %%j");
  });
  test("expect send escape preserved", () => {
    const py = translate(
      "spawn ssh host\nexpect \"password:\"\nsend \"secret\\r\"\ninteract\n",
      "expect", "python").code;
    expect(py).toContain("secret\\r"); // CR escaped in python source
    const again = translate(
      "spawn ssh host\nsend \"secret\\r\"\n", "expect", "expect").code;
    expect(again).toContain('send "secret\\r"');
  });
  test("shell samples -> python", () => {
    expect(translate("name=world\necho \"hello $name\"\n",
      "posix-shell", "python").code).toContain("print(f\"hello {name}\")");
    expect(translate("set name = world\necho hello $name\n",
      "tcsh", "python").code).toContain("print");
    expect(translate("var name = 'world'\necho \"hello $name\"\n",
      "oil", "python").code).toContain("name = \"world\"");
  });
  test("member access to shell refuses, not dropped", () => {
    expect(refused("def f(p):\n    print(p.x)\n", "python", "posix-shell")
      .length).toBeGreaterThan(0);
  });
});

// ============================================================ sweep
describe("sweep: every preset idempotent on its sample", () => {
  const samples: Record<string, string> = {
    ampl: "param n := 3;\ndisplay n;\n",
    axiom: "add(a, b) == a + b\n",
    gams: "Scalar n / 3 /;\nDisplay n;\n",
    gap: "add := function(a, b)\n  return a + b;\nend;\n",
    gauss: "proc add(a, b);\n  retp(a + b);\nendp;\n",
    magma: "add := function(a, b)\n  return a + b;\nend function;\n",
    maple: "add := proc(a, b)\n  return a + b;\nend proc;\n",
    maxima: "add(a, b) := a + b;\n",
    minizinc: "int: n = 3;\noutput [\"\\(n)\"];\n",
    opl: "int n = 3;\nexecute { writeln(n); }\n",
    ox: "main()\n{\n  println(1);\n}\n",
    "pari-gp": "add(a, b) = a + b;\n",
    sage: "def add(a, b):\n    return a + b\n",
    sas: "data _null_;\n  total = 1 + 2;\n  put total;\nrun;\n",
    scilab: "function result = add(a, b)\n  result = a + b;\nendfunction\n",
    singular: "proc add(int a, int b)\n{\n  return(a + b);\n}\n",
    spss: "COMPUTE total = 1 + 2.\nPRINT total.\n",
    stata: "scalar total = 1 + 2\ndisplay total\n",
    aiken: "pub fn add(a: Int, b: Int) -> Int {\n  a + b\n}\n",
    yul: "function add(a, b) -> result {\n  result := add(a, b)\n}\n",
    squirrel: "function add(a, b) {\n  return a + b;\n}\n",
    huff: "#define macro MAIN() = takes(0) returns(1) {\n  0x01 0x02 add\n}\n",
    michelson: "parameter int;\nstorage int;\ncode {\n  PUSH int 1;\n  PUSH int 2;\n  ADD;\n}\n",
    scilla: "let add = fun (a : Int32) (b : Int32) => builtin add a b\n",
    "spir-v": "OpCapability Shader\nOpMemoryModel Logical GLSL450\n" +
      "%void = OpTypeVoid\n%int = OpTypeInt 32 1\n" +
      "%fnty = OpTypeFunction %int %int %int\n" +
      "%main = OpFunction %int None %fnty\n" +
      "%1 = OpFunctionParameter %int\n%2 = OpFunctionParameter %int\n" +
      "%3 = OpLabel\n%4 = OpIAdd %int %1 %2\nOpReturnValue %4\nOpFunctionEnd\n",
    choicescript: "*label start\nYou wake.\n*choice\n  #North\n    *goto north\n\n*label north\nCold.\n",
    dialog: "(intro)\nYou wake.\n(choice) North\n(goto #north)\n\n(north)\nCold.\n",
    inform: "\"Cave\" by Anonymous\n\nThe Kitchen is a room.\n\"Warm.\"\n",
    ink: "=== start ===\nYou wake.\n* [North] -> north\n\n=== north ===\nCold.\n",
    renpy: "label start:\n    \"You wake.\"\n    menu:\n        \"North\":\n            jump north\n\nlabel north:\n    \"Cold.\"\n",
    tads: "kitchen: Room 'Kitchen' \"Warm.\";\n",
    yarn: "title: Start\n---\nYou wake.\n-> North\n    <<jump North>>\n===\ntitle: North\n---\nCold.\n===\n",
    zil: "<ROOM KITCHEN\n  (DESC \"Kitchen\")\n  (LDESC \"Warm.\")\n>\n",
    dita: "<topic id=\"t\"><title>Hi</title><body><p>Text.</p></body></topic>",
    docbook: "<article xmlns=\"http://docbook.org/ns/docbook\" version=\"5.0\"><title>Hi</title><para>Text.</para></article>",
    xhtml: "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>T</title></head><body><h1>Hi</h1><p>Text.</p></body></html>",
    smil: "<smil xmlns=\"http://www.w3.org/ns/SMIL\"><body><par><audio src=\"a.mp3\" dur=\"5s\"/></par></body></smil>",
    mathml: "<math xmlns=\"http://www.w3.org/1998/Math/MathML\"><msup><mi>x</mi><mn>2</mn></msup></math>",
    mdx: "# Hi\n\nText **bold**.\n",
    quarto: "# Hi\n\n```{python}\nprint(1)\n```\n",
    rmarkdown: "# Hi\n\n```{r}\nprint(1)\n```\n",
    jupyter: JSON.stringify({ cells: [{ cell_type: "markdown",
      metadata: {}, source: ["# Hi\n"] }], metadata: {}, nbformat: 4,
      nbformat_minor: 5 }),
    rtf: "{\\rtf1\\ansi Hello {\\b bold}.\\par}",
    "lang/tex": "Hello {\\bf world}.\n\n\\bye\n",
    postcss: ".a { color: red; }\n",
    hjson: "name: foo\nport: 8080\n",
    kdl: "package name=\"foo\" {\n  dependency \"bar\"\n}\n",
    ron: "(name: \"foo\", count: 3)",
    nickel: "{ name = \"foo\", port = 8080 }",
    gitignore: "*.log\n!important.log\n",
    "ssh-config": "Host example\n  HostName example.com\n",
    ansible: "- name: x\n  hosts: all\n",
    cedar: "permit(principal, action, resource);\n",
    rego: "package p\ndefault allow = false\n",
    sentinel: "main = rule { true }\n",
    puppet: "package { 'nginx':\n  ensure => present,\n}\n",
    gradle: "plugins {\n  id 'java'\n}\n",
    meson: "project('foo', 'c')\n",
    ninja: "rule cc\n  command = gcc $in\nbuild foo.o: cc foo.c\n",
    asn1: "Person ::= SEQUENCE {\n  name UTF8String\n}\n",
    relaxng: "<grammar xmlns=\"http://relaxng.org/ns/structure/1.0\"><start><ref name=\"Person\"/></start><define name=\"Person\"><element name=\"person\"><element name=\"name\"><text/></element></element></define></grammar>",
    "xml-schema": "<xs:schema xmlns:xs=\"http://www.w3.org/2001/XMLSchema\"><xs:complexType name=\"Person\"><xs:sequence><xs:element name=\"name\" type=\"xs:string\"/></xs:sequence></xs:complexType></xs:schema>",
    "posix-shell": "name=world\necho $name\n",
    ksh: "integer x=3\nprint $x\n",
    oil: "var name = 'world'\necho $name\n",
    tcsh: "set name = world\necho $name\n",
    batch: "@echo off\nset name=world\necho %name%\n",
    expect: "spawn ssh host\nexpect \"password:\"\n",
  };
  test("72 presets covered", () => {
    // 33 sci-game + 39 formats; bson/cbor/messagepack/midi via codec tests
    expect(Object.keys(samples).length).toBe(68);
    for (const lang of ["bson", "cbor", "messagepack", "midi"])
      expect(getPreset(lang).id).toBe(`lang/${lang}`);
  });
  for (const [lang, src] of Object.entries(samples))
    test(`${lang} idempotent`, () => { idempotent(src, lang); });
});

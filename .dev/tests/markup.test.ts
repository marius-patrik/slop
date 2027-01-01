// Markup/document/data/style presets: shared Doc IR, any->any via lift+emit.
// Run: bun test tests/markup.test.ts
import { describe, expect, test } from "bun:test";
import {
  getPreset, irHash, listPresets, translate, tryTranslate,
} from "../../packages/kernel/src/index";

const MD = `---
title: Demo Doc
author: Patrik
---

# Hello *world*

A **bold** move with \`code\`, a [link](https://example.com "Example"), math $x^2 + y^2 = z^2$ and a note.[^n1]

## Items

- first
- second with *emphasis*
  - nested
- [x] done task

1. one
2. two

> quoted **text**

\`\`\`python
print("hi")
\`\`\`

| Name | Value |
| :--- | ---: |
| alpha | 1 |
| beta | 2 |

---

$$
E = mc^2
$$

![Alt text](img.png)

[^n1]: The footnote text.
`;

const MARKUP = ["markdown", "html", "latex", "typst", "rst", "asciidoc",
  "org", "xml", "css", "scss", "json", "yaml", "toml"];
const PROSE = ["markdown", "html", "latex", "typst", "rst", "asciidoc", "org", "xml"];

const hashOf = (src: string, lang: string) =>
  irHash(getPreset(lang).lift(src).module);
const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);

describe("registry", () => {
  test("all 13 markup/data/style presets resolve by id, name and extension", () => {
    for (const lang of MARKUP) expect(getPreset(lang).id).toBe(`lang/${lang}`);
    expect(getPreset("md").id).toBe("lang/markdown");
    expect(getPreset("tex").id).toBe("lang/latex");
    expect(getPreset("typ").id).toBe("lang/typst");
    expect(getPreset("adoc").id).toBe("lang/asciidoc");
    expect(getPreset("yml").id).toBe("lang/yaml");
    expect(getPreset("reStructuredText").id).toBe("lang/rst");
    expect(getPreset("Org-mode").id).toBe("lang/org");
    const ids = listPresets().map((p) => p.id);
    for (const lang of MARKUP) expect(ids).toContain(`lang/${lang}`);
  });

  test("markup lift is one doc decl plus the native marker", () => {
    const { module } = getPreset("md").lift("# Hi\n");
    expect(module.decls[0]!.kind).toBe("doc");
    expect(module.decls[1]).toMatchObject({ kind: "native", lang: "doc" });
  });
});

describe("markdown -> every markup language", () => {
  test("markdown -> markdown is T0 and hash-stable", () => {
    const r = translate(MD, "md", "markdown");
    expect(r.report.tier).toBe("T0");
    expect(hashOf(r.code, "md")).toBe(hashOf(MD, "md"));
  });

  test.each(PROSE)("%s: content survives, self round-trip hash-stable", (to) => {
    const r = translate(MD, "md", to);
    expect(r.code).toContain("Hello");
    expect(r.code).toContain("bold");
    expect(r.code).toContain("alpha");
    expect(r.code).toContain("footnote text");
    const again = translate(r.code, to, to);
    expect(hashOf(again.code, to)).toBe(hashOf(r.code, to));
  });

  test("specific syntax per target", () => {
    expect(translate(MD, "md", "html").code).toContain("<h1>Hello <em>world</em></h1>");
    expect(translate(MD, "md", "html").code).toContain("<title>Demo Doc</title>");
    expect(translate(MD, "md", "latex").code).toContain("\\section{Hello \\emph{world}}");
    expect(translate(MD, "md", "latex").code).toContain("\\title{Demo Doc}");
    expect(translate(MD, "md", "latex").code).toContain("\\footnote{The footnote text.}");
    expect(translate(MD, "md", "typst").code).toContain("= Hello _world_");
    expect(translate(MD, "md", "typst").code).toContain('#set document(title: "Demo Doc"');
    expect(translate(MD, "md", "rst").code).toContain("Hello *world*");
    expect(translate(MD, "md", "asciidoc").code).toContain("= Hello _world_");
    expect(translate(MD, "md", "org").code).toContain("* Hello /world/");
    expect(translate(MD, "md", "org").code).toContain("#+TITLE: Demo Doc");
    expect(translate(MD, "md", "xml").code).toContain("<h1>Hello <em>world</em></h1>");
  });

  test("losses are reported, never silent (link title, table align, alt)", () => {
    const latex = translate(MD, "md", "latex");
    expect(latex.report.tier).toBe("T1");
    expect(constructs(latex)).toContain("latex/link-title");
    expect(constructs(latex)).toContain("latex/image-alt");
    expect(constructs(translate(MD, "md", "rst"))).toContain("rst/table-align");
    expect(constructs(translate(MD, "md", "typst"))).toContain("typst/link-title");
    expect(constructs(translate(MD, "md", "html"))).toContain("html/math");
  });

  test.each(["html", "xml", "json", "yaml", "toml"])(
    "md -> %s -> md is IR-exact", (via) => {
      const there = translate(MD, "md", via);
      const back = translate(there.code, via, "md");
      expect(hashOf(back.code, "md")).toBe(hashOf(MD, "md"));
    });

  test("md -> css/scss bridges prose as comments with T1 per block", () => {
    for (const to of ["css", "scss"]) {
      const r = translate(MD, "md", to);
      expect(r.report.tier).toBe("T1");
      expect(r.code).toContain("/* Hello world */");
      expect(constructs(r)).toContain(`${to}/prose`);
    }
  });

  test("md -> data wraps blocks as $slop doc (T1)", () => {
    const r = translate(MD, "md", "json");
    expect(r.report.tier).toBe("T1");
    expect(constructs(r)).toContain("json/document");
    expect(JSON.parse(r.code)["$slop"]).toBe("doc");
  });
});

describe("cross pairs (not just via markdown)", () => {
  const pairs: [string, string, string, string][] = [
    // from, source, to, expected substring
    ["latex", "\\section{Intro}\n\nText \\textbf{bold}.\n", "typst", "= Intro"],
    ["typst", "= Intro\n\nText *bold*.\n", "latex", "\\section{Intro}"],
    ["html", "<h1>Intro</h1><p>Text <strong>bold</strong></p>", "rst", "Intro"],
    ["org", "* Intro\n\nText *bold*.\n", "asciidoc", "= Intro"],
    ["asciidoc", "= Intro\n\nText **bold**.\n", "org", "* Intro"],
    ["rst", "Intro\n=====\n\nText **bold**.\n", "html", "<h1>Intro</h1>"],
    ["xml", "<document><h1>Intro</h1><p>Text</p></document>", "latex", "\\section{Intro}"],
    ["latex", "\\section{Intro}\n\n\\begin{itemize}\n\\item one\n\\end{itemize}\n", "html", "<li>one</li>"],
    ["typst", "= Intro\n\n- one\n- two\n", "org", "- one"],
    ["html", "<table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>", "md", "| A |"],
  ];
  test.each(pairs)("%s -> %s", (from, src, to, expected) => {
    expect(translate(src, from, to).code).toContain(expected);
  });

  test("every prose pair translates without refusal", () => {
    for (const from of PROSE)
      for (const to of PROSE) {
        const src = translate(MD, "md", from).code;
        const r = tryTranslate(src, from, to);
        expect("refused" in r).toBe(false);
      }
  });
});

describe("native-format round-trips (lift -> emit -> lift hash)", () => {
  const samples: Record<string, string> = {
    html: `<!DOCTYPE html><html><head><title>Page</title></head><body>
<h1>Title <em>one</em></h1><p>Text <strong>bold</strong></p>
<ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul>
<blockquote><p>quote</p></blockquote><hr></body></html>`,
    latex: `\\documentclass{article}\n\\title{Paper}\n\\begin{document}\n\\maketitle\n
\\section{Intro}\nText \\textbf{bold} and $a^2$.\n
\\begin{itemize}\n\\item one\n\\item two\n\\end{itemize}\n\\end{document}`,
    typst: `#set document(title: "Doc")\n\n= Heading\n\nText *bold* _emph_.\n\n- one\n- two\n  - nested\n`,
    rst: `Title\n=====\n\nText **bold** *emph*.\n\n- one\n- two\n\nSection\n-------\n\n.. code-block:: python\n\n   print("hi")\n`,
    asciidoc: `:author: Patrik\n\n= Title\n\nText **bold** _emph_.\n\n* one\n* two\n** nested\n\n== Section\n\n[source,rust]\n----\nfn main() {}\n----\n`,
    org: `#+TITLE: Doc\n\n* Heading\n\nText *bold* /emph/.\n\n- one\n- two\n  - nested\n\n| A | B |\n|---+---|\n| 1 | 2 |\n`,
    xml: `<?xml version="1.0"?>\n<document>\n<title>Doc</title>\n<h1>Heading</h1>\n<p>Text <strong>bold</strong></p>\n</document>`,
    css: `/* header */\n.btn:hover {\n  color: red;\n}\n@media (max-width: 600px) {\n  .btn { color: blue; }\n}\n@import url("base.css");\n`,
    scss: `$brand: #06c;\n.btn {\n  color: $brand;\n  &:hover { color: red; }\n}\n`,
    json: `{"name": "slop", "tags": ["a", "b"], "opts": {"fast": true, "nothing": null}}`,
    yaml: `name: slop\nitems:\n  - id: 1\n    label: one\n  - id: 2\n    label: two\nnested:\n  deep:\n    flag: true\n`,
    toml: `title = "T"\ncount = 3\n\n[owner]\nname = "Patrik"\n\n[[items]]\nid = 1\n\n[[items]]\nid = 2\n`,
  };
  test.each(Object.entries(samples))("%s round-trips", (lang, src) => {
    const preset = getPreset(lang);
    const lifted = preset.lift(src);
    const emitted = preset.emit(lifted.module);
    expect(hashOf(emitted.code, lang)).toBe(irHash(lifted.module));
  });
});

describe("data languages", () => {
  const data = { name: "slop", version: 1, tags: ["a", "b"],
    opts: { fast: true, ratio: 1.5 }, items: [{ id: 1 }, { id: 2 }] };

  test("json -> yaml -> toml -> json preserves the value", () => {
    const yaml = translate(JSON.stringify(data), "json", "yaml");
    expect(yaml.report.tier).toBe("T0");
    const toml = translate(yaml.code, "yaml", "toml");
    const back = translate(toml.code, "toml", "json");
    expect(JSON.parse(back.code)).toEqual(data);
  });

  test("data -> markdown renders structure with T1", () => {
    const r = translate(JSON.stringify(data), "json", "md");
    expect(r.report.tier).toBe("T1");
    expect(constructs(r)).toContain("markdown/data");
    expect(r.code).toContain("**name**: slop");
  });

  test("array of objects -> markdown table", () => {
    const r = translate('[{"id":1,"name":"a"},{"id":2,"name":"b"}]', "json", "md");
    expect(r.code).toContain("| id | name |");
    expect(r.code).toContain("| 1 | a |");
  });

  test("yaml anchors expand with T1, toml null refuses T2, bad json refuses", () => {
    const anchor = translate("a: &x 1\nb: *x\n", "yaml", "json");
    expect(JSON.parse(anchor.code)).toEqual({ a: 1, b: 1 });
    expect(anchor.report.tier).toBe("T1");
    expect(constructs(anchor)).toContain("yaml/anchor");
    const nul = tryTranslate('{"a": null}', "json", "toml");
    expect("refused" in nul && constructs(nul)).toContain("toml/null");
    const bad = tryTranslate("{nope", "json", "yaml");
    expect("refused" in bad && bad.report.tier).toBe("T2");
  });

  test("yaml block scalars, flow collections, quoted keys", () => {
    const r = translate("text: |\n  line one\n  line two\nlist: [1, two]\n\"a: b\": 3\n",
      "yaml", "json");
    expect(JSON.parse(r.code)).toEqual(
      { text: "line one\nline two\n", list: [1, "two"], "a: b": 3 });
  });

  test("toml dotted keys, inline tables, arrays of tables", () => {
    const r = translate('a.b.c = 1\npoint = { x = 1, y = 2 }\n[[items]]\nid = 1\n',
      "toml", "json");
    expect(JSON.parse(r.code)).toEqual(
      { a: { b: { c: 1 } }, point: { x: 1, y: 2 }, items: [{ id: 1 }] });
  });
});

describe("css / scss", () => {
  const SCSS = "$brand: #06c;\n.btn {\n  color: $brand;\n  &:hover { color: red; }\n  .icon { width: 1em; }\n}\n";

  test("scss -> css flattens nesting and bridges variables (T1)", () => {
    const r = translate(SCSS, "scss", "css");
    expect(r.report.tier).toBe("T1");
    expect(r.code).toContain(".btn:hover");
    expect(r.code).toContain(".btn .icon");
    expect(r.code).toContain("--brand: #06c");
    expect(r.code).toContain("var(--brand)");
    expect(constructs(r)).toContain("css/nesting");
  });

  test("css -> scss is exact (CSS is valid SCSS)", () => {
    const css = ".btn { color: red; }\n";
    const r = translate(css, "css", "scss");
    expect(r.report.tier).toBe("T0");
    expect(hashOf(r.code, "scss")).toBe(hashOf(css, "css"));
  });

  test("css -> json -> css preserves rules incl. @import", () => {
    const css = '@import url("base.css");\n.btn { color: red; }\n';
    const json = translate(css, "css", "json");
    expect(JSON.parse(json.code)["@import"]).toBe('url("base.css")');
    const back = translate(json.code, "json", "css");
    expect(back.code).toContain('@import url("base.css");');
    expect(back.code).toContain(".btn");
  });

  test("scss mixin: unused definition drops with T1, used mixin expands", () => {
    const src = "@mixin big { font-size: 2em; }\n.a { color: red; }\n";
    const same = translate(src, "scss", "scss");
    expect(same.code).toBe(".a {\n  color: red;\n}\n");
    expect(same.report.tier).toBe("T1");
    expect(constructs(same)).toEqual(["scss/mixin"]);
    const cross = translate(src, "scss", "css");
    expect(cross.code).toBe(".a {\n  color: red;\n}\n");
    expect(constructs(cross)).toEqual(["scss/mixin"]);
    const used = translate(
      "@mixin big($s) { font-size: $s; }\n.a { @include big(2em); color: red; }\n",
      "scss", "css");
    expect(used.code).toBe(".a {\n  font-size: 2em;\n  color: red;\n}\n");
    expect(constructs(used)).toEqual(["scss/mixin", "scss/include"]);
  });

  test("stylesheet -> html bridges as <style> (T1)", () => {
    const r = translate(".btn { color: red; }\n", "css", "html");
    expect(r.code).toContain("<style>");
    expect(constructs(r)).toContain("html/style");
  });
});

describe("xml generic vocabulary", () => {
  const XML = `<?xml version="1.0"?>\n<book lang="en"><title>Slop</title><chapter id="1"><p>Hello <b>world</b></p></chapter></book>\n`;

  test("generic elements and attributes round-trip", () => {
    const r = translate(XML, "xml", "xml");
    expect(r.code).toContain('<book lang="en">');
    expect(r.code).toContain('<chapter id="1">');
    expect(hashOf(r.code, "xml")).toBe(hashOf(XML, "xml"));
  });

  test("generic xml -> markdown flattens with T1, content kept", () => {
    const r = translate(XML, "xml", "md");
    expect(r.report.tier).toBe("T1");
    expect(constructs(r)).toContain("markdown/element");
    expect(r.code).toContain("Hello **world**");
    expect(r.code).toContain("Slop");
  });
});

describe("code <-> document", () => {
  test("document -> code language refuses T2, never silent", () => {
    const r = tryTranslate("# Hi\n\ntext\n", "md", "python");
    expect("refused" in r).toBe(true);
    if ("refused" in r) {
      expect(r.report.tier).toBe("T2");
      expect(constructs(r)).toContain("native/doc");
    }
    const lossy = translate("# Hi\n", "md", "python", { allowLossy: true });
    expect(lossy.report.tier).toBe("T2");
    expect(lossy.code).toContain("slop T2 native doc");
  });

  test("code -> document bridges as code listing (T1)", () => {
    const r = translate("def add(a: int, b: int) -> int:\n    return a + b\n",
      "python", "md");
    expect(r.report.tier).toBe("T1");
    expect(constructs(r)).toContain("doc/code-decl");
    expect(r.code).toContain("```typescript");
    expect(r.code).toContain("function add");
  });

  test("data -> code also refuses; code -> data wraps with T1", () => {
    expect("refused" in tryTranslate('{"a": 1}', "json", "typescript")).toBe(true);
    const r = translate("export const x = 1;\n", "ts", "json");
    expect(r.report.tier).toBe("T1");
    expect(JSON.parse(r.code)["$slop"]).toBe("doc");
  });
});

describe("unsupported constructs: raw verbatim same-format, T2 cross-format", () => {
  test("latex tikz", () => {
    const src = "\\begin{tikzpicture}\n\\draw (0,0) -- (1,1);\n\\end{tikzpicture}\n";
    expect(translate(src, "latex", "latex").code).toContain("tikzpicture");
    const cross = tryTranslate(src, "latex", "md");
    expect("refused" in cross && constructs(cross)).toContain("raw/latex");
  });

  test("typst #let substitutes with T1, rst unknown directive refuses, org drawer bridges", () => {
    const letMd = translate('#let name = "Ada"\n\nHello #name\n', "typst", "md");
    expect(letMd.code).toBe("Hello Ada\n");
    expect(constructs(letMd)).toEqual(["typst/let", "typst/let"]);
    const rst = tryTranslate(".. toctree::\n\n   intro\n", "rst", "md");
    expect("refused" in rst && constructs(rst)).toContain("raw/rst");
    const org = translate("* Hi\n:PROPERTIES:\n:ID: 123\n:END:\nBody\n", "org", "md");
    expect(org.code).toBe('# Hi\n\n---\nid: "123"\n---\n\nBody\n');
    expect(constructs(org)).toContain("org/properties");
  });

  test("html script: verbatim in html/markdown (T1), T2 elsewhere", () => {
    const src = "<p>hi</p>\n<script>alert(1)</script>\n";
    expect(translate(src, "html", "html").code).toContain("<script>alert(1)</script>");
    const md = translate(src, "html", "md");
    expect(md.report.tier).toBe("T1");
    expect(md.code).toContain("<script>alert(1)</script>");
    expect("refused" in tryTranslate(src, "html", "latex")).toBe(true);
  });

  test("latex citation bridges to pandoc form with T1, not dropped", () => {
    const r = translate("Text \\cite{knuth} here.\n", "latex", "md");
    expect(r.code).toBe("Text \\[@knuth\\] here.\n");
    expect(r.report.tier).toBe("T1");
    expect(constructs(r)).toEqual(["latex/cite"]);
    const same = translate("Text \\cite{knuth} here.\n", "latex", "latex");
    expect(same.code).toContain("Text [@knuth] here.");
    expect(constructs(same)).toEqual(["latex/cite"]);
  });
});

describe("inline/block details", () => {
  test("escaping survives md -> latex -> md and md -> html -> md", () => {
    const src = "Costs 50% & fees #1 under_score *not emph* $5\n";
    for (const via of ["latex", "html", "typst", "rst", "org", "asciidoc"]) {
      const there = translate(src, "md", via);
      const back = translate(there.code, via, "md");
      expect(hashOf(back.code, "md")).toBe(hashOf(src, "md"));
    }
  });

  test("hard break round-trips through prose formats", () => {
    const src = "line one\\\nline two\n";
    for (const via of PROSE) {
      const back = translate(translate(src, "md", via).code, via, "md");
      expect(hashOf(back.code, "md")).toBe(hashOf(src, "md"));
    }
  });

  test("heading levels 1-6; latex clamps 6 with T1", () => {
    const src = "# a\n\n## b\n\n### c\n\n#### d\n\n##### e\n\n###### f\n";
    const html = translate(src, "md", "html").code;
    expect(html).toContain("<h6>f</h6>");
    const latex = translate(src, "md", "latex");
    expect(constructs(latex)).toContain("latex/heading");
  });

  test("meta without native form rides in a comment (T1) and lifts back", () => {
    const src = "---\ntitle: T\ncustom-key: value\n---\n\n# Hi\n";
    const latex = translate(src, "md", "latex");
    expect(constructs(latex)).toContain("latex/meta");
    expect(latex.code).toContain("slop-meta:");
    const back = translate(latex.code, "latex", "md");
    expect(back.code).toContain("custom-key: value");
    expect(back.code).toContain("title: T");
  });

  test("empty document translates everywhere", () => {
    for (const to of MARKUP) {
      const r = tryTranslate("", "md", to);
      expect("refused" in r).toBe(false);
    }
  });

  test("ordered list start and task list cross formats", () => {
    const src = "3. three\n4. four\n\n- [ ] todo\n- [x] done\n";
    expect(translate(src, "md", "html").code).toContain('<ol start="3">');
    expect(translate(src, "md", "latex").code).toContain("[start=3]");
    const back = translate(translate(src, "md", "org").code, "org", "md");
    expect(hashOf(back.code, "md")).toBe(hashOf(src, "md"));
  });
});

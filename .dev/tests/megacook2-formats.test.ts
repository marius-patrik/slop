// MEGACOOK2 formats track (src/langs/megacook2-formats.ts): 39 presets.
// Run: bun test tests/megacook2-formats.test.ts
// The module is not wired into src/langs/index.ts yet (integrator owns
// that), so it is imported directly here for its registration side effect.
import { describe, expect, test } from "bun:test";
import { Refusal, getPreset, translate, tryTranslate } from "../../packages/kernel/src/index";
import { megacook2FormatsPresets } from "../../packages/kernel/src/langs/megacook2-formats";

const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);
const tiers = (r: { report: { entries: { tier: string; construct: string }[] } }) =>
  r.report.entries.map((e) => `${e.tier} ${e.construct}`);

const IDS = [
  "dita", "docbook", "jupyter", "mathml", "mdx", "quarto", "rmarkdown",
  "rtf", "smil", "tex", "xhtml", "midi", "bson", "cbor", "hjson", "kdl",
  "messagepack", "ron", "asn1", "relaxng", "xml-schema", "ansible",
  "cedar", "gitignore", "nickel", "puppet", "rego", "sentinel",
  "ssh-config", "gradle", "meson", "ninja", "batch", "expect", "ksh",
  "oil", "posix-shell", "tcsh", "postcss",
];

describe("registry", () => {
  test("all 39 presets registered with lang/<id>", () => {
    expect(megacook2FormatsPresets.length).toBe(39);
    for (const id of IDS)
      expect(getPreset(`lang/${id}`).id, id).toBe(`lang/${id}`);
  });
  test("owned extensions are not stolen", () => {
    expect(getPreset("tex").id).toBe("lang/latex");
    expect(getPreset("sh").id).toBe("lang/bash");
    expect(getPreset("xml").id).toBe("lang/xml");
    expect(getPreset("pp").id).toBe("lang/pascal");
  });
  test("new extensions resolve", () => {
    expect(getPreset("dita").id).toBe("lang/dita");
    expect(getPreset("dbk").id).toBe("lang/docbook");
    expect(getPreset("ipynb").id).toBe("lang/jupyter");
    expect(getPreset("mml").id).toBe("lang/mathml");
    expect(getPreset("qmd").id).toBe("lang/quarto");
    expect(getPreset("msgpack").id).toBe("lang/messagepack");
    expect(getPreset("mid").id).toBe("lang/midi");
    expect(getPreset("xsd").id).toBe("lang/xml-schema");
    expect(getPreset("ncl").id).toBe("lang/nickel");
    expect(getPreset("bat").id).toBe("lang/batch");
    expect(getPreset("osh").id).toBe("lang/oil");
    expect(getPreset("pcss").id).toBe("lang/postcss");
  });
});

describe("xml markup family", () => {
  test("dita -> markdown + back, conref reported", () => {
    const src = `<topic id="t"><title>Hi</title><body><p>A <b>bold</b> word.</p>` +
      `<ul><li>one</li><li>two</li></ul>` +
      `<p conref="other.dita#x/y">reused</p></body></topic>`;
    const md = translate(src, "dita", "markdown");
    expect(md.code).toContain("# Hi");
    expect(md.code).toContain("**bold**");
    expect(md.code).toContain("- one");
    expect(constructs(md)).toContain("dita/conref");
    const back = translate(md.code, "markdown", "dita");
    expect(back.code).toContain("<topic");
    expect(back.code).toContain("<title>Hi</title>");
    expect(back.code).toContain("<ul>");
  });
  test("docbook round-trip, emphasis role=bold is strong", () => {
    const src = `<article xmlns="http://docbook.org/ns/docbook" version="5.0">` +
      `<title>Guide</title><para>Hello <emphasis role="bold">world</emphasis> ` +
      `and <literal>code</literal>.</para>` +
      `<itemizedlist><listitem><para>a</para></listitem></itemizedlist></article>`;
    const md = translate(src, "docbook", "markdown");
    expect(md.code).toContain("# Guide");
    expect(md.code).toContain("**world**");
    expect(md.code).toContain("`code`");
    const back = translate(md.code, "markdown", "docbook");
    expect(back.code).toContain("<article");
    expect(back.code).toContain("<para>");
    expect(back.code).toContain("<itemizedlist>");
  });
  test("xhtml -> markdown, script refuses T2", () => {
    const src = `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>T</title></head>` +
      `<body><h1>Hi</h1><p>Para <em>em</em> <a href="https://x.dev">link</a></p></body></html>`;
    const md = translate(src, "xhtml", "markdown");
    expect(md.code).toContain("# Hi");
    expect(md.code).toContain("*em*");
    expect(md.code).toContain("[link](https://x.dev)");
    const back = translate(md.code, "markdown", "xhtml");
    expect(back.code).toContain("<h1>Hi</h1>");
    const bad = tryTranslate(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><script>alert(1)</script></body></html>`,
      "xhtml", "markdown");
    expect("refused" in bad && bad.refused).toBe(true);
    if ("refused" in bad)
      expect(bad.report.entries.map((e) => e.construct)).toContain("xhtml/script");
  });
  test("mathml <-> markdown math", () => {
    const src = `<math xmlns="http://www.w3.org/1998/Math/MathML">` +
      `<msup><mi>x</mi><mn>2</mn></msup><mo>+</mo>` +
      `<mfrac><mn>1</mn><mi>y</mi></mfrac></math>`;
    const md = translate(src, "mathml", "markdown");
    expect(md.code).toContain("x^{2} + \\frac{1}{y}");
    const back = translate(md.code, "markdown", "mathml");
    expect(back.code).toContain("<msup>");
    expect(back.code).toContain("<mfrac>");
  });
  test("smil timing tree preserved, reported T1", () => {
    const src = `<smil xmlns="http://www.w3.org/ns/SMIL"><body><par>` +
      `<audio src="a.mp3" begin="0s" dur="5s"/>` +
      `<img src="p.png" alt="pic"/></par></body></smil>`;
    const md = translate(src, "smil", "markdown");
    expect(md.code).toContain("a.mp3");
    expect(md.code).toContain("![pic](p.png)");
    expect(constructs(md)).toContain("smil/timing");
    const back = translate(src, "smil", "smil");
    expect(back.code).toContain("<par>");
    expect(back.code).toContain('src="a.mp3"');
    expect(back.code).toContain('dur="5s"');
  });
});

describe("markdown family + notebook + rtf + tex", () => {
  test("mdx: plain markdown flows, JSX is raw T2 cross-format", () => {
    const md = translate("# Hi\n\nText **bold**.\n", "mdx", "markdown");
    expect(md.code).toContain("# Hi");
    const back = translate(md.code, "markdown", "mdx");
    expect(back.code).toContain("**bold**");
    const jsx = `import { Chart } from "./chart";\n\n# Hi\n\n<Chart data={x} />\n`;
    const same = translate(jsx, "mdx", "mdx");
    expect(same.code).toContain("<Chart");
    expect(constructs(same)).toContain("mdx/component");
    const cross = tryTranslate(jsx, "mdx", "markdown");
    expect("refused" in cross && cross.refused).toBe(true);
    if ("refused" in cross)
      expect(cross.report.entries.map((e) => e.construct)).toContain("raw/mdx");
  });
  test("quarto: frontmatter, executable cell, callout", () => {
    const src = "---\ntitle: Hi\n---\n\n# Intro\n\n```{python}\nprint(1)\n```\n\n" +
      "::: {.callout-note}\nCareful.\n:::\n";
    const md = translate(src, "quarto", "markdown");
    expect(md.code).toContain("title: Hi");
    expect(md.code).toContain("```python");
    expect(md.code).toContain("Careful.");
    expect(constructs(md)).toContain("quarto/callout");
    const back = translate(src, "quarto", "quarto");
    expect(back.code).toContain("```{python}");
    expect(back.code).toContain("callout-note");
  });
  test("rmarkdown: R chunk + inline R reported", () => {
    const src = "---\ntitle: Hi\n---\n\n# Intro\n\n```{r setup}\nx <- 1\n```\n\n" +
      "Value is `r x`.\n";
    // inline `r x` executes: raw cross-format, so markdown refuses T2
    const cross = tryTranslate(src, "rmarkdown", "markdown");
    expect("refused" in cross && cross.refused).toBe(true);
    if ("refused" in cross) {
      const cs = cross.report.entries.map((e) => e.construct);
      expect(cs).toContain("rmarkdown/inline-r");
      expect(cs).toContain("raw/rmarkdown");
    }
    const md = translate(src.replace("Value is `r x`.\n", ""),
      "rmarkdown", "markdown");
    expect(md.code).toContain("```r");
    const back = translate("# Intro\n\n```{r}\nx <- 1\n```\n",
      "rmarkdown", "rmarkdown");
    expect(back.code).toContain("```{r}");
  });
  test("jupyter: cells lift, outputs reported, emit is nbformat", () => {
    const nb = JSON.stringify({
      cells: [
        { cell_type: "markdown", source: ["# Hi\n"] },
        { cell_type: "code", source: ["print(1)\n"], execution_count: 1,
          outputs: [{ output_type: "stream", text: "1\n" }] },
      ],
      metadata: { kernelspec: { name: "python3", language: "python" } },
      nbformat: 4, nbformat_minor: 5,
    });
    const md = translate(nb, "jupyter", "markdown");
    expect(md.code).toContain("# Hi");
    expect(md.code).toContain("```python");
    expect(constructs(md)).toContain("jupyter/outputs");
    const back = translate(md.code, "markdown", "jupyter");
    const parsed = JSON.parse(back.code);
    expect(parsed.nbformat).toBe(4);
    expect(parsed.cells.some((c: { cell_type: string }) =>
      c.cell_type === "code")).toBe(true);
  });
  test("rtf: heading heuristic, runs, emit round-trip", () => {
    const src = String.raw`{\rtf1\ansi{\fonttbl{\f0 Times;}}\fs36\b Title\b0\fs24\par Hello {\i world}.\par}`;
    const md = translate(src, "rtf", "markdown");
    expect(md.code).toContain("# **Title**");
    expect(md.code).toContain("*world*");
    expect(constructs(md)).toContain("rtf/fonttbl");
    const back = translate("# Title\n\nHello *world*.\n", "markdown", "rtf");
    expect(back.code).toContain("{\\rtf1");
    expect(back.code).toContain("\\fs36");
    expect(() => translate("not rtf", "rtf", "markdown")).toThrow(Refusal);
  });
  test("plain tex: groups/math, macros refuse T2", () => {
    const src = "Hello {\\bf bold} and $x^2$ world.\n\n$$y = \\frac{1}{2}$$\n\n\\bye\n";
    const md = translate(src, "lang/tex", "markdown");
    expect(md.code).toContain("**bold**");
    expect(md.code).toContain("$x^2$");
    const back = translate(md.code, "markdown", "lang/tex");
    expect(back.code).toContain("{\\bf bold}");
    expect(back.code).toContain("\\bye");
    const macro = tryTranslate("\\def\\foo#1{#1}\n\nText.\n",
      "lang/tex", "markdown");
    expect("refused" in macro && macro.refused).toBe(true);
    if ("refused" in macro)
      expect(macro.report.entries.map((e) => e.construct)).toContain("tex/macro");
  });
});

describe("binary codecs (real bytes, base64 surface)", () => {
  const roundTrip = (lang: string, value: unknown) => {
    const encoded = translate(JSON.stringify(value), "json", lang);
    expect(constructs(encoded)).toContain(`${lang}/base64-surface`);
    const decoded = translate(encoded.code, lang, "json");
    expect(JSON.parse(decoded.code)).toEqual(value);
    return encoded.code.trim();
  };
  test("bson round-trip + known bytes", () => {
    roundTrip("bson", { a: 1, b: [true, null, "x"], c: 1.5, d: { e: "y" } });
    // {"hello": "world"} canonical BSON example from bsonspec.org
    const known = Buffer.from(
      "160000000268656c6c6f0006000000776f726c640000", "hex").toString("base64");
    const decoded = translate(known, "bson", "json");
    expect(JSON.parse(decoded.code)).toEqual({ hello: "world" });
    expect(() => translate("!!!not-base64!!!", "bson", "json")).toThrow(Refusal);
  });
  test("cbor round-trip + RFC 8949 vectors", () => {
    roundTrip("cbor", { a: -3, b: [1, 2], c: "hi", d: null, e: true });
    // RFC 8949: 0xa201020304 = {1: 2, 3: 4} non-string keys refuse
    const bad = tryTranslate(
      Buffer.from("a201020304", "hex").toString("base64"), "cbor", "json");
    expect("refused" in bad && bad.refused).toBe(true);
    if ("refused" in bad)
      expect(bad.report.entries.map((e) => e.construct)).toContain("cbor/map-key");
    // 0x83010203 = [1, 2, 3]
    const arr = translate(
      Buffer.from("83010203", "hex").toString("base64"), "cbor", "json");
    expect(JSON.parse(arr.code)).toEqual([1, 2, 3]);
  });
  test("messagepack round-trip, ext refuses", () => {
    roundTrip("messagepack", { a: 300, b: "hi", c: [-40, 1.5, false] });
    // fixext1 0xd4 0x00 0x00
    expect(() => translate(
      Buffer.from("d40000", "hex").toString("base64"),
      "messagepack", "json")).toThrow(Refusal);
  });
  test("midi: notes round-trip through real SMF bytes", () => {
    const value = { ticksPerQuarter: 480, tracks: [{ name: "lead", notes: [
      { pitch: 60, start: 0, duration: 480, velocity: 90, channel: 0 },
      { pitch: 64, start: 480, duration: 240, velocity: 80, channel: 0 },
    ] }] };
    const encoded = translate(JSON.stringify(value), "json", "midi");
    const bytes = Buffer.from(encoded.code.trim(), "base64");
    expect(bytes.subarray(0, 4).toString()).toBe("MThd");
    expect(bytes.includes(Buffer.from("MTrk"))).toBe(true);
    const decoded = translate(encoded.code, "midi", "json");
    const parsed = JSON.parse(decoded.code);
    expect(parsed.ticksPerQuarter).toBe(480);
    expect(parsed.tracks[0].name).toBe("lead");
    expect(parsed.tracks[0].notes).toEqual(value.tracks[0]!.notes);
    expect(() => translate(
      Buffer.from("not a midi file").toString("base64"),
      "midi", "json")).toThrow(Refusal);
  });
});

describe("data text formats", () => {
  test("hjson quoteless + root-brace-less, emit", () => {
    const md = translate("{\n  name: foo bar\n  count: 3\n  ok: true\n}\n",
      "hjson", "json");
    expect(JSON.parse(md.code)).toEqual({ name: "foo bar", count: 3, ok: true });
    const rootless = translate("name: foo\ncount: 3\n", "hjson", "json");
    expect(JSON.parse(rootless.code)).toEqual({ name: "foo", count: 3 });
    const back = translate('{"name":"foo","count":3}', "json", "hjson");
    expect(back.code).toContain("name: foo");
  });
  test("kdl nodes/props/children, slashdash reported", () => {
    const src = 'package name="foo" version="1.0" {\n' +
      '  dependency "bar" version="2"\n}\n/-disabled "x"\n';
    const json = translate(src, "kdl", "json");
    const parsed = JSON.parse(json.code);
    expect(parsed[0].name).toBe("package");
    expect(parsed[0].props).toEqual({ name: "foo", version: "1.0" });
    expect(parsed[0].children[0].args).toEqual(["bar"]);
    expect(constructs(json)).toContain("kdl/slashdash");
    const back = translate(json.code, "json", "kdl");
    expect(back.code).toContain('package name="foo"');
    expect(back.code).toContain('dependency "bar"');
  });
  test("ron named struct/option, emit restores $type", () => {
    const json = translate(
      'Config(name: "foo", count: 3, tags: ["a"], opt: Some(1), none: None)',
      "ron", "json");
    expect(JSON.parse(json.code)).toEqual(
      { $type: "Config", name: "foo", count: 3, tags: ["a"], opt: 1, none: null });
    expect(constructs(json)).toContain("ron/named-struct");
    expect(constructs(json)).toContain("ron/option");
    const back = translate(json.code, "json", "ron");
    expect(back.code).toContain("Config(");
    expect(back.code).toContain('name: "foo"');
  });
  test("gitignore patterns, comments reported", () => {
    const json = translate("# deps\nnode_modules/\n*.log\n!keep.log\n",
      "gitignore", "json");
    expect(JSON.parse(json.code)).toEqual(["node_modules/", "*.log", "!keep.log"]);
    expect(constructs(json)).toContain("gitignore/comments");
    const back = translate(json.code, "json", "gitignore");
    expect(back.code).toContain("node_modules/");
  });
  test("ssh-config hosts/options, Match refuses", () => {
    const src = "Host example\n    HostName example.com\n    User patrik\n" +
      "    IdentityFile ~/.ssh/id_a\n    IdentityFile ~/.ssh/id_b\n";
    const json = translate(src, "ssh-config", "json");
    const parsed = JSON.parse(json.code);
    expect(parsed.hosts[0].host).toBe("example");
    expect(parsed.hosts[0].options.IdentityFile).toEqual(
      ["~/.ssh/id_a", "~/.ssh/id_b"]);
    const back = translate(json.code, "json", "ssh-config");
    expect(back.code).toContain("Host example");
    expect(back.code).toContain("HostName example.com");
    const bad = tryTranslate("Match user bob\n    HostName x\n",
      "ssh-config", "json");
    expect("refused" in bad && bad.refused).toBe(true);
  });
  test("ansible playbook shape + jinja reported", () => {
    const src = "- hosts: web\n  tasks:\n    - name: greet\n" +
      "      debug:\n        msg: \"hi {{ name }}\"\n";
    const json = translate(src, "ansible", "json");
    const parsed = JSON.parse(json.code);
    expect(parsed[0].hosts).toBe("web");
    expect(constructs(json)).toContain("ansible/jinja");
    const back = translate(json.code, "json", "ansible");
    expect(back.code).toContain("hosts: web");
  });
  test("nickel record, programs refuse", () => {
    const json = translate('{ name = "foo", port = 8080, tags = ["a"], }',
      "nickel", "json");
    expect(JSON.parse(json.code)).toEqual(
      { name: "foo", port: 8080, tags: ["a"] });
    const back = translate(json.code, "json", "nickel");
    expect(back.code).toContain('name = "foo"');
    expect(() => translate("let x = 1 in x", "nickel", "json"))
      .toThrow(Refusal);
  });
});

describe("policy/config/build formats", () => {
  test("cedar policy scope/conditions verbatim T1", () => {
    const src = '@id("p1")\npermit (principal, action == Action::"view", resource)\n' +
      "when { context.mfa == true };\n";
    const json = translate(src, "cedar", "json");
    const parsed = JSON.parse(json.code);
    expect(parsed.policies[0].effect).toBe("permit");
    expect(parsed.policies[0].annotations).toEqual({ id: "p1" });
    expect(parsed.policies[0].conditions[0].kind).toBe("when");
    expect(constructs(json)).toContain("cedar/expression");
    const back = translate(json.code, "json", "cedar");
    expect(back.code).toContain("permit (principal");
    expect(back.code).toContain("when { context.mfa == true };");
  });
  test("rego package/default/body", () => {
    const src = "package authz\n\ndefault allow := false\n\n" +
      "allow if {\n\tinput.user == \"admin\"\n}\n";
    const json = translate(src, "rego", "json");
    const parsed = JSON.parse(json.code);
    expect(parsed.package).toBe("authz");
    expect(parsed.rules[0]).toEqual(
      { name: "allow", default: true, value: false });
    expect(parsed.rules[1].body).toContain("input.user");
    expect(constructs(json)).toContain("rego/body");
    const back = translate(json.code, "json", "rego");
    expect(back.code).toContain("package authz");
    expect(back.code).toContain("default allow := false");
  });
  test("sentinel imports/rule", () => {
    const src = 'import "tfplan"\nmain = rule {\n  tfplan.cost < 100\n}\n';
    const json = translate(src, "sentinel", "json");
    const parsed = JSON.parse(json.code);
    expect(parsed.imports).toEqual([{ path: "tfplan" }]);
    expect(parsed.rules[0].name).toBe("main");
    expect(constructs(json)).toContain("sentinel/rule");
    const back = translate(json.code, "json", "sentinel");
    expect(back.code).toContain('import "tfplan"');
    expect(back.code).toContain("main = rule {");
  });
  test("puppet resources/class/include, logic refuses", () => {
    const src = "class web {\n  package { 'nginx':\n    ensure => present,\n  }\n}\n" +
      "include web\n";
    const json = translate(src, "puppet", "json");
    const parsed = JSON.parse(json.code);
    expect(parsed.includes).toEqual(["web"]);
    expect(parsed.classes[0].resources[0].type).toBe("package");
    expect(parsed.classes[0].resources[0].attributes.ensure).toBe("present");
    const back = translate(json.code, "json", "puppet");
    expect(back.code).toContain("package { 'nginx':");
    const bad = tryTranslate("if $os == 'Debian' { }\n", "puppet", "json");
    expect("refused" in bad && bad.refused).toBe(true);
  });
  test("gradle plugins/dependencies, groovy refuses", () => {
    const src = "plugins {\n    id 'java'\n    id 'application' version '1.0'\n}\n" +
      "repositories {\n    mavenCentral()\n}\n" +
      "dependencies {\n    implementation 'com.google.guava:guava:32.0'\n" +
      "    testImplementation 'junit:junit:4.13'\n}\n";
    const json = translate(src, "gradle", "json");
    const parsed = JSON.parse(json.code);
    expect(parsed.plugins).toEqual(
      [{ id: "java" }, { id: "application", version: "1.0" }]);
    expect(parsed.repositories).toEqual(["mavenCentral"]);
    expect(parsed.dependencies[0].configuration).toBe("implementation");
    const back = translate(json.code, "json", "gradle");
    expect(back.code).toContain("id 'java'");
    expect(back.code).toContain("implementation 'com.google.guava:guava:32.0'");
    const bad = tryTranslate("def x = compute()\n", "gradle", "json");
    expect("refused" in bad && bad.refused).toBe(true);
  });
  test("meson calls/kwargs, control flow refuses", () => {
    const src = "project('demo', 'c', version: '1.0')\n" +
      "executable('demo', 'main.c', install: true)\n";
    const json = translate(src, "meson", "json");
    const parsed = JSON.parse(json.code);
    expect(parsed.calls[0]).toEqual({ name: "project",
      args: ["demo", "c"], kwargs: { version: "1.0" } });
    const back = translate(json.code, "json", "meson");
    expect(back.code).toContain("project('demo', 'c', version: '1.0')");
    const bad = tryTranslate("if get_option('x')\nendif\n", "meson", "json");
    expect("refused" in bad && bad.refused).toBe(true);
  });
  test("ninja vars/rules/builds round-trip", () => {
    const src = "cc = gcc\nrule cc\n    command = $cc -c $in -o $out\n" +
      "build main.o: cc main.c | config.h\ndefault main.o\n";
    const json = translate(src, "ninja", "json");
    const parsed = JSON.parse(json.code);
    expect(parsed.vars.cc).toBe("gcc");
    expect(parsed.builds[0].outputs).toEqual(["main.o"]);
    expect(parsed.builds[0].implicit).toEqual(["config.h"]);
    const back = translate(json.code, "json", "ninja");
    expect(back.code).toContain("build main.o: cc main.c | config.h");
    expect(back.code).toContain("default main.o");
  });
  test("postcss nesting/@media/@import round-trip", () => {
    const src = ".card { color: red; &:hover { color: blue; } " +
      ".title { font-weight: bold; } }\n" +
      "@media (min-width: 600px) { .card { padding: 1rem; } }\n" +
      '@import "x.css";\n';
    const back = translate(src, "postcss", "postcss");
    expect(back.code).toContain("&:hover {");
    expect(back.code).toContain("@media (min-width: 600px) {");
    expect(back.code).toContain('@import "x.css";');
    const json = translate(src, "postcss", "json");
    expect(json.code).toContain(".card");
    expect(tiers(json).some((t) => t.includes("stylesheet"))).toBe(true);
  });
});

describe("schema formats", () => {
  test("asn1 sequence/enum -> typescript, emit back", () => {
    const src = "Mod DEFINITIONS ::= BEGIN\n" +
      "Person ::= SEQUENCE { name UTF8String, age INTEGER OPTIONAL }\n" +
      "Color ::= ENUMERATED { red(0), green(1) }\nEND\n";
    const ts = translate(src, "asn1", "typescript");
    expect(ts.code).toContain("interface Person");
    expect(ts.code).toContain("name: string");
    expect(ts.code).toContain("enum Color");
    const back = translate(src, "asn1", "asn1");
    expect(back.code).toContain("Person ::= SEQUENCE {");
    expect(back.code).toContain("age INTEGER OPTIONAL");
  });
  test("relaxng define/element/attribute -> typescript; rnc refuses", () => {
    const src = `<grammar xmlns="http://relaxng.org/ns/structure/1.0">` +
      `<start><ref name="Person"/></start>` +
      `<define name="Person"><element name="person">` +
      `<element name="name"><text/></element>` +
      `<optional><attribute name="age">` +
      `<data type="integer" datatypeLibrary="http://www.w3.org/2001/XMLSchema-datatypes"/>` +
      `</attribute></optional></element></define></grammar>`;
    const ts = translate(src, "relaxng", "typescript");
    expect(ts.code).toContain("interface Person");
    expect(ts.code).toContain("name: string");
    const back = translate(src, "relaxng", "relaxng");
    expect(back.code).toContain('<define name="Person">');
    expect(() => translate("element person { element name { text } }",
      "relaxng", "typescript")).toThrow(Refusal);
  });
  test("xml-schema complexType/enumeration -> typescript, emit back", () => {
    const src = `<?xml version="1.0"?>` +
      `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">` +
      `<xs:complexType name="Person"><xs:sequence>` +
      `<xs:element name="name" type="xs:string"/>` +
      `<xs:element name="age" type="xs:int" minOccurs="0"/>` +
      `<xs:element name="tag" type="xs:string" maxOccurs="unbounded"/>` +
      `</xs:sequence></xs:complexType>` +
      `<xs:simpleType name="Color"><xs:restriction base="xs:string">` +
      `<xs:enumeration value="red"/><xs:enumeration value="green"/>` +
      `</xs:restriction></xs:simpleType></xs:schema>`;
    const ts = translate(src, "xml-schema", "typescript");
    expect(ts.code).toContain("interface Person");
    expect(ts.code).toContain("name: string");
    expect(ts.code).toContain("enum Color");
    const back = translate(src, "xml-schema", "xml-schema");
    expect(back.code).toContain('<xs:complexType name="Person">');
    expect(back.code).toContain('maxOccurs="unbounded"');
  });
});

describe("shells", () => {
  test("posix-shell -> typescript, pipeline refuses, emit back", () => {
    const src = "#!/bin/sh\nname=world\necho \"hello $name\"\n" +
      "if [ \"$name\" = \"world\" ]; then\n  echo yes\nfi\n";
    const ts = translate(src, "posix-shell", "typescript");
    expect(ts.code).toContain('let name = "world"');
    expect(ts.code).toContain("console.log");
    const back = translate(src, "posix-shell", "posix-shell");
    expect(back.code).toContain("name=world");
    expect(back.code).toContain("if [ $name = world ]; then");
    const bad = tryTranslate("ls | grep foo\n", "posix-shell", "typescript");
    expect("refused" in bad && bad.refused).toBe(true);
    if ("refused" in bad)
      expect(bad.report.entries.map((e) => e.construct))
        .toContain("posix-shell/pipeline");
  });
  test("ksh function + typeset", () => {
    const src = "function greet {\n  typeset msg=hi\n  echo $msg\n}\ngreet\n";
    const ts = translate(src, "ksh", "typescript");
    expect(ts.code).toContain("function greet");
    expect(ts.code).toContain("console.log");
    const back = translate(src, "ksh", "ksh");
    expect(back.code).toContain("greet() {");
  });
  test("oil proc/var", () => {
    const src = "proc greet (name) {\n  echo \"hi $name\"\n}\nvar x = 1\n";
    const ts = translate(src, "oil", "typescript");
    expect(ts.code).toContain("function greet");
    const back = translate(src, "oil", "oil");
    // proc params are named in Oil and must round-trip; the old
    // expectation ("proc greet {") asserted the lossy param drop.
    expect(back.code).toContain("proc greet (name) {");
    expect(back.code).toContain("var x = 1");
  });
  test("tcsh set/foreach", () => {
    const src = "set name = world\necho hello $name\n" +
      "foreach f (a b)\n  echo $f\nend\n";
    const ts = translate(src, "tcsh", "typescript");
    expect(ts.code).toContain('let name = "world"');
    expect(ts.code).toContain("for (const f of");
    const back = translate(src, "tcsh", "tcsh");
    expect(back.code).toContain("set name = world");
    expect(back.code).toContain("foreach f (a b)");
  });
  test("batch set/echo %VAR%, goto refuses", () => {
    const src = "@echo off\r\nset NAME=world\r\necho Hello %NAME%\r\n";
    const ts = translate(src, "batch", "typescript");
    expect(ts.code).toContain('let NAME = "world"');
    expect(ts.code).toContain("Hello ${NAME}");
    expect(constructs(ts)).toContain("batch/echo-mode");
    const back = translate(src, "batch", "batch");
    expect(back.code).toContain("set NAME=world");
    expect(back.code).toContain("echo Hello %NAME%");
    const bad = tryTranslate("goto end\n:end\n", "batch", "typescript");
    expect("refused" in bad && bad.refused).toBe(true);
  });
  test("expect spawn/expect/send, proc", () => {
    const src = "proc login {user} {\n  send \"$user\\r\"\n}\n" +
      "spawn ssh example.com\nexpect \"password:\"\nsend \"secret\\r\"\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain("function login");
    expect(ts.code).toContain('spawn("ssh example.com")');
    expect(ts.code).toContain('expect("password:")');
    const back = translate(src, "expect", "expect");
    expect(back.code).toContain("proc login {user} {");
    expect(back.code).toContain('spawn "ssh example.com"');
  });
  test("typescript -> posix-shell", () => {
    const sh = translate(
      'function main() {\n  const name = "world";\n  console.log(name);\n}\n',
      "typescript", "posix-shell");
    expect(sh.code).toContain("name=world");
    expect(sh.code).toContain("echo $name");
  });
});

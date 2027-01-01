// megacook4 Track A: template/doc nested-construct deepening.
// Supported = honest bridge (T0/T1 named); still-T2 = named refusal,
// never a fake translation.
import { describe, expect, test } from "bun:test";
import { tryTranslate } from "../../packages/kernel/src/index";

const constructs = (r: ReturnType<typeof tryTranslate>) =>
  r.report.entries.map((e) => e.construct);
const ok = (src: string, from: string, to: string) => {
  const r = tryTranslate(src, from, to);
  expect(r.report.tier).not.toBe("T2");
  return r;
};
const refused = (src: string, from: string, to: string, construct: string) => {
  const r = tryTranslate(src, from, to);
  expect(r.report.tier).toBe("T2");
  expect(constructs(r)).toContain(construct);
};

describe("templates: brace family", () => {
  test("include fallback list + modifiers survive jinja->twig", () => {
    const r = ok("{% include ['a.html','b.html'] ignore missing %}", "jinja", "twig");
    expect(r.code).toContain("include ['a.html', 'b.html'] ignore missing");
  });
  test("twig include args bridge to jinja as assignments (T1)", () => {
    const r = ok("{% include 'card' with {title: t} only %}", "twig", "jinja");
    expect(r.code).toContain("{% set title = t %}{% include 'card' %}");
    expect(constructs(r)).toContain("jinja/include-args");
  });
  test("filter block captures and filters", () => {
    const r = ok("{% filter upper %}hi {{ name }}{% endfilter %}", "jinja", "twig");
    expect(r.code).toContain("| upper");
    expect(r.code).toContain("hi {{ name }}");
  });
  test("with block becomes assignments (T1 scope)", () => {
    const r = ok("{% with a=1 %}{{ a }}{% endwith %}", "jinja", "jinja");
    expect(r.code).toContain("{% set a = 1 %}{{ a }}");
    expect(constructs(r)).toContain("jinja/with");
  });
  test("filtered for wraps body in if (T1 loop metadata)", () => {
    const r = ok("{% for i in items if i.ok %}{{ i }}{% endfor %}", "jinja", "twig");
    expect(r.code).toContain("{% if i.ok %}");
    expect(constructs(r)).toContain("jinja/for-if");
  });
  test("liquid contains flips to jinja in", () => {
    const r = ok("{% if tags contains 'x' %}y{% endif %}", "liquid", "jinja");
    expect(r.code).toContain('"x" in tags');
  });
  test("liquid for limit/offset/reversed transform iterable (T1)", () => {
    const r = ok("{% for i in items limit: 3 offset: 1 reversed %}{{ i }}{% endfor %}",
      "liquid", "jinja");
    expect(r.code).toContain("reverse");
    expect(constructs(r)).toContain("liquid/for-params");
  });
  test("filter kwargs: jinja map(attribute=) -> twig", () => {
    const r = ok("{{ users | map(attribute='name') | join(', ') }}", "jinja", "twig");
    expect(r.code).toContain("map");
    expect(r.code).toContain("name");
  });
  test("still T2: import namespace, recursive for, money, break", () => {
    refused("{% import 'forms.html' as forms %}{{ forms.input('n') }}",
      "jinja", "twig", "raw/jinja");
    refused("{% for i in items recursive %}{{ i }}{% endfor %}",
      "jinja", "twig", "raw/jinja");
    refused("{{ price | money }}", "liquid", "jinja", "jinja/filter-money");
    refused("{% break %}", "liquid", "jinja", "raw/liquid");
  });
});

describe("templates: other families", () => {
  test("handlebars each block params -> loop.index0 (T1)", () => {
    const r = ok("{{#each items as |item idx|}}{{idx}}:{{item.name}}{{/each}}",
      "handlebars", "jinja");
    expect(r.code).toContain("loop.index0");
    expect(r.code).toContain("item.name");
  });
  test("handlebars with/else keeps else branch", () => {
    const r = ok("{{#with user}}{{name}}{{else}}anon{{/with}}", "handlebars", "jinja");
    expect(r.code).toContain("anon");
    expect(r.code).toContain("item.name");
  });
  test("blade switch fallthrough duplicates bodies (T1)", () => {
    const r = ok(
      "@switch($x)@case(1)one@break@case(2)two@case(3)three@break@default many@endswitch",
      "blade", "jinja");
    expect(r.code).toContain("twothree");
    expect(constructs(r)).toContain("blade/switch");
  });
  test("blade C-style for -> range (T1)", () => {
    const r = ok("@for($i=0;$i<3;$i++){{ $i }}@endfor", "blade", "jinja");
    expect(r.code).toContain("range(0,");
  });
  test("smarty call / velocity macro / pug mixin call -> call expr", () => {
    expect(ok("{call name=m x=2}", "smarty", "jinja").code).toContain('m({"x": 2})');
    expect(ok("#m($y)", "velocity", "jinja").code).toContain("m(y)");
    expect(ok("+m(1)", "pug", "jinja").code).toContain("m(1)");
  });
  test("freemarker sep -> if not loop.last (T1)", () => {
    const r = ok("<#list items as i>${i}<#sep>, </#list>", "freemarker", "jinja");
    expect(r.code).toContain("if not loop.last");
  });
  test("svelte snippet/render -> macro/call", () => {
    const r = ok("{#snippet row(i)}<li>{i}</li>{/snippet}{@render row(1)}",
      "svelte", "jinja");
    expect(r.code).toContain("{% macro row(i) %}");
    expect(r.code).toContain("row(1)");
  });
  test("vue v-for index -> loop.index0", () => {
    const r = ok('<div v-for="(v,k,i) in obj">{{ i }}:{{ k }}={{ v }}</div>',
      "vue", "jinja");
    expect(r.code).toContain("loop.index0");
  });
  test("thymeleaf switch/case -> if/else", () => {
    const r = ok(
      '<div th:switch="${x}"><p th:case="1">one</p><p th:case="*">other</p></div>',
      "thymeleaf", "jinja");
    expect(r.code).toContain("{% if x == 1 %}");
    expect(r.code).toContain("{% else %}");
  });
});

describe("docs: markdown/html", () => {
  test("reference links/images resolve", () => {
    const r = ok(
      "See [the docs][d] and ![logo][l].\n\n[d]: https://example.com \"Title\"\n[l]: img.png\n",
      "markdown", "html");
    expect(r.code).toContain('<a href="https://example.com" title="Title">the docs</a>');
    expect(r.code).toContain('<img src="img.png" alt="logo">');
  });
  test("definition list + strong-em + heading attrs named", () => {
    const r = ok("Term\n: Definition\n\n***both***\n\n# Head {#custom}\n",
      "markdown", "html");
    expect(r.code).toContain("<strong>Term</strong>");
    expect(r.code).toContain("<strong><em>both</em></strong>");
    expect(constructs(r)).toContain("markdown/definition-list");
    expect(constructs(r)).toContain("markdown/heading-attrs");
  });
  test("ragged table rows padded (T1)", () => {
    const r = ok("| A | B | C |\n|---|---|---|\n| 1 | 2 |\n", "markdown", "html");
    expect(constructs(r)).toContain("markdown/table-ragged");
    expect(r.code).toContain("<td>2</td>");
  });
  test("html dl multiple dd keeps term; table span fillers", () => {
    const r = ok(
      "<dl><dt>T</dt><dd>one</dd><dd>two</dd></dl>" +
      '<table><tr><th colspan="2">H</th></tr><tr><td>a</td><td>b</td></tr></table>',
      "html", "markdown");
    expect(r.code).toContain("**T**");
    expect(r.code).toContain("two");
    expect(constructs(r)).toContain("html/table-span");
  });
  test("html picture/abbr/mark flatten named", () => {
    const r = ok(
      '<p><abbr title="World Health Organization">WHO</abbr> <mark>hi</mark></p>',
      "html", "markdown");
    expect(r.code).toContain("WHO hi");
    expect(constructs(r)).toContain("html/mark");
  });
});

describe("docs: latex/typst/rst/asciidoc/org", () => {
  test("latex figure caption/label/ref bridge (T1)", () => {
    const r = ok(
      "\\begin{figure}\n\\centering\n\\includegraphics{img.png}\n" +
      "\\caption{Cap \\emph{em}}\n\\label{fig:x}\n\\end{figure}\nSee \\ref{fig:x}.\n",
      "latex", "markdown");
    expect(r.code).toContain("![](img.png)");
    expect(r.code).toContain("[fig:x](#fig:x)");
  });
  test("latex multicolumn + verb + heading remainder", () => {
    const r = ok(
      "\\section*{Star} Text \\verb|x|.\n\n\\begin{tabular}{lcr}\n" +
      "A & B & C \\\\\n\\multicolumn{2}{c}{span} & 3 \\\\\n\\end{tabular}\n",
      "latex", "markdown");
    expect(r.code).toContain("Text `x`");
    expect(r.code).toContain("| span |  | 3 |");
  });
  test("typst quote attribution, raw, terms, ref", () => {
    const r = ok(
      "= Head <sec>\n\nSee @sec #raw(lang: \"js\", \"x\")\n\n" +
      "#quote(attribution: [Author])[quoted]\n\n/ Term: definition\n",
      "typst", "markdown");
    expect(r.code).toContain("[sec](#sec)");
    expect(r.code).toContain("`x`");
    expect(r.code).toContain("quoted");
    expect(r.code).toContain("Author");
    expect(r.code).toContain("**Term**");
  });
  test("rst targets, substitution, roles, definition list", () => {
    const r = ok(
      "See docs_ and |sub| :kbd:`Ctrl`.\n\n.. _docs: https://d.example\n" +
      ".. |sub| replace:: replaced\n\nTerm\n   Definition.\n",
      "rst", "markdown");
    expect(r.code).toContain("[docs](https://d.example)");
    expect(r.code).toContain("replaced");
    expect(r.code).toContain("`Ctrl`");
  });
  test("asciidoc block title/image, table cols, xref", () => {
    const r = ok(
      ".Cap\nimage::img.png[Alt,300]\n\nSee <<sec,Section>>.\n\n" +
      '[cols="1,2",options="header"]\n|===\n|A |B\n|1 |2\n|===\n',
      "asciidoc", "markdown");
    expect(r.code).toContain("Cap");
    expect(r.code).toContain("![Alt](img.png)");
    expect(r.code).toContain("[Section](#sec)");
    expect(r.code).toContain("| A | B |");
  });
  test("org planning/priority/properties/internal link", () => {
    const r = ok(
      "* TODO [#A] Head\nSCHEDULED: <2026-01-01>\n:PROPERTIES:\n:ID: abc\n:END:\n\n" +
      "See [[*Head]].\n",
      "org", "markdown");
    expect(r.code).toContain("# Head");
    expect(r.code).toContain("[Head](#Head)");
    expect(constructs(r)).toContain("org/priority");
  });
});

describe("docs: css/scss/yaml", () => {
  test("css selector-list nesting cross product", () => {
    const r = ok(".a, .b { &:hover, .c { color: red; } }", "css", "scss");
    expect(r.report.tier).not.toBe("T2");
    const flat = ok(".a, .b { &:hover, .c { color: red; } }", "scss", "css");
    expect(flat.code).toContain(".a:hover");
    expect(flat.code).toContain(".b .c");
  });
  test("scss same-file mixin/include expands to css (T1)", () => {
    const r = ok(
      "$c: red;\n@mixin m($x) { color: $x; }\n" +
      ".a { @include m($c); @media (min-width: 1px) { margin: 0; } }\n",
      "scss", "css");
    expect(r.code).toContain("color: var(--c)");
    expect(r.code).toContain("@media (min-width: 1px) {\n  .a {");
    expect(constructs(r)).toContain("scss/include");
  });
  test("yaml block scalar blank lines + folded + core tags", () => {
    const r = ok("a: |\n  line1\n\n  line3\nb: >-\n  folded\n  text\nc: !!str 123\n",
      "yaml", "json");
    const v = JSON.parse(r.code!);
    expect(v.a).toBe("line1\n\nline3\n");
    expect(v.b).toBe("folded text");
    expect(v.c).toBe("123");
  });
  test("yaml multi-doc bridges as array (T1)", () => {
    const r = ok("---\na: 1\n---\nb: 2\n", "yaml", "json");
    expect(JSON.parse(r.code!)).toEqual([{ a: 1 }, { b: 2 }]);
    expect(constructs(r)).toContain("yaml/multi-doc");
  });
  test("still T2: yaml anchors/complex key, toml null", () => {
    refused("a: &x 1\nb: *x\n", "yaml", "json", "yaml/anchor");
    refused("? [complex, key]\n: value\n", "yaml", "json", "yaml/complex-key");
    const r = tryTranslate('{"a": null}', "json", "toml");
    expect(r.report.tier).toBe("T2");
  });
});

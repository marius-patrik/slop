// m10 TEMPLATES/DOC deepening: template import/break, liquid arithmetic,
// twig operators, freemarker/smarty/blade/velocity/thymeleaf/haml/vue
// bridges, YAML anchors/merge/tags, TOML strictness, LaTeX same-line
// environments/cite/newcommand, RST/Typst, heading attrs, SCSS control
// flow/functions, CSV delimiter sniffing, INI continuation.
// Run: bun test tests/m10-templates.test.ts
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
  return r;
};

describe("m10 template import/break/continue", () => {
  test("jinja import/from roundtrip to twig", () => {
    expect(ok("{% from 'm' import foo as bar %}{{bar()}}", "jinja", "twig").code)
      .toContain("{% from 'm' import foo as bar %}");
    expect(ok("{% import 'm' as m with context %}", "jinja", "jinja").code)
      .toContain("with context");
    expect(ok("{% import _self as m %}", "twig", "jinja").code)
      .toContain("import");
  });
  test("import refused named where unsupported", () => {
    refused("{% from 'm' import foo %}", "jinja", "liquid", "liquid/import");
    refused("{% from 'm' import foo %}", "jinja", "blade", "raw/import");
  });
  test("break/continue native or T2 named", () => {
    expect(ok("{% for i in items %}{% break %}{% endfor %}", "liquid", "blade").code)
      .toContain("@break");
    refused("{% for i in items %}{% continue %}{% endfor %}",
      "liquid", "mustache", "raw/continue");
    expect(ok("@foreach($items as $i)@break($i>2)@endforeach", "blade", "jinja").code)
      .toContain("{% break %}");
    expect(ok("{foreach $items as $i}{break}{/foreach}", "smarty", "jinja").code)
      .toContain("{% break %}");
    expect(ok("#foreach($i in $items)#break#end", "velocity", "jinja").code)
      .toContain("{% break %}");
    expect(ok("<#list items as i><#break></#list>", "freemarker", "jinja").code)
      .toContain("{% break %}");
  });
  test("jinja do / twig cache bridged T1", () => {
    const r = ok("{% do list.append(1) %}", "jinja", "twig");
    expect(constructs(r)).toContain("jinja/do");
    const c = ok("{% cache 'k' %}x{% endcache %}", "twig", "jinja");
    expect(constructs(c)).toContain("twig/cache");
    expect(c.code).toContain("x");
  });
});

describe("m10 liquid bridges", () => {
  test("cycle/increment/form/paginate/section/layout/style/schema", () => {
    expect(ok("{% cycle 'a','b' %}{% cycle 'a','b' %}", "liquid", "jinja").code)
      .toContain("__slop_cycle_1");
    expect(ok("{% increment counter %}", "liquid", "jinja").code)
      .toContain("__slop_increment_counter");
    expect(ok("{% form 'product' %}x{% endform %}", "liquid", "jinja").code)
      .toContain("<form>x</form>");
    expect(ok("{% paginate items by 5 %}x{% endpaginate %}", "liquid", "jinja").code)
      .toContain("x");
    expect(ok("{% section 'header' %}", "liquid", "jinja").code)
      .toContain("include");
    expect(ok("{% layout 'theme' %}x", "liquid", "jinja").code)
      .toContain("extends");
    expect(ok("{% style %}.a{color:red}{% endstyle %}", "liquid", "jinja").code)
      .toContain("<style>");
    expect(ok('{% schema %}{"name":"x"}{% endschema %}hi', "liquid", "jinja").code)
      .toContain("hi");
  });
  test("arithmetic filters both directions", () => {
    expect(ok("{{ x | plus: 1 }}", "liquid", "jinja").code).toContain("+");
    expect(ok("{{ x | divided_by: 2 }}", "liquid", "jinja").code).toContain("//");
    expect(ok("{{ x | at_least: 5 }}", "liquid", "jinja").code).toContain("max");
    expect(ok("{{ x | ceil }}", "liquid", "twig").code).toContain("round");
    expect(ok("{{ x | sort_natural }}", "liquid", "jinja").code).toContain("sort");
    expect(ok("{{ x + 1 }}", "jinja", "liquid").code).toContain("plus");
    expect(ok("{{ x * 2 + y }}", "jinja", "liquid").code).toContain("times");
    expect(ok("{{ -x }}", "jinja", "liquid").code).toContain("times: -1");
    expect(ok("{{ x ?? y }}", "twig", "liquid").code).toContain("default");
    expect(ok("{{ x ? y : z }}", "twig", "liquid").code)
      .toContain("__slop_ternary");
  });
});

describe("m10 twig operators", () => {
  test("same as / divisible by keep their argument", () => {
    expect(ok("{{ x is same as(true) }}", "twig", "jinja").code)
      .toContain("sameas true");
    expect(ok("{{ x is sameas true }}", "jinja", "twig").code)
      .toContain("same as true");
    expect(ok("{{ x is divisible by 3 }}", "twig", "jinja").code)
      .toContain("divisibleby 3");
  });
  test("matches / starts with / has some", () => {
    expect(ok("{{ x matches '/^a/' }}", "twig", "ejs").code).toContain("RegExp");
    refused("{{ x matches '/^a/' }}", "twig", "jinja", "jinja/matches");
    expect(ok("{{ x starts with 'a' }}", "twig", "jinja").code)
      .toContain("startswith");
    expect(ok("{{ x ends with 'a' }}", "twig", "freemarker").code)
      .toContain("ends_with");
    expect(ok("{{ x has some y => y > 1 }}", "twig", "ejs").code)
      .toContain("some");
    refused("{{ x has every y => y > 1 }}", "twig", "jinja", "jinja/has-every");
  });
  test("arrow filters and bitwise", () => {
    expect(ok("{{ x|map(y => y*2) }}", "twig", "twig").code).toContain("=>");
    expect(ok("{{ x|filter(y => y>1) }}", "twig", "freemarker").code)
      .toContain("y ->");
    expect(ok("{{ x b-and y }}", "twig", "twig").code).toContain("b-and");
  });
});

describe("m10 freemarker/smarty/handlebars", () => {
  test("freemarker existence/attempt/nested/import/function", () => {
    expect(ok("${x??}", "freemarker", "jinja").code).toContain("is defined");
    expect(ok("<#if x??>a</#if>", "freemarker", "freemarker").code)
      .toContain("x??");
    const a = ok("<#attempt>a<#recover>b</#attempt>", "freemarker", "jinja");
    expect(constructs(a)).toContain("freemarker/attempt");
    expect(ok("<#macro m><#nested></#macro>", "freemarker", "jinja").code)
      .toContain("caller()");
    expect(ok('<#import "m.ftl" as m>', "freemarker", "jinja").code)
      .toContain("import");
    expect(ok("<#function f(x)><#return x*2></#function>", "freemarker", "jinja").code)
      .toContain("macro f(x)");
  });
  test("smarty section and @modifier", () => {
    expect(ok("{section name=i loop=$items}{$items[i]}{/section}",
      "smarty", "jinja").code).toContain("loop.index0");
    expect(ok("{$x|@count}", "smarty", "jinja").code).toContain("length");
  });
  test("handlebars inline partial and with block params", () => {
    expect(ok('{{#* inline "x"}}hi{{/inline}}{{> x}}', "handlebars", "jinja").code)
      .toContain("macro x");
    const r = ok("{{#with person as |p|}}{{p.name}}{{/with}}",
      "handlebars", "jinja");
    expect(r.code).toContain("p.name");
    expect(r.code).not.toContain("item.person");
  });
});

describe("m10 thymeleaf/haml/vue", () => {
  test("thymeleaf message/link/utility/selection/ternary-no-else", () => {
    expect(ok('<p th:text="#{msg.hello}"></p>', "thymeleaf", "jinja").code)
      .toContain('t("msg.hello")');
    expect(ok('<a th:href="@{/x(id=${id})}">y</a>', "thymeleaf", "jinja").code)
      .toContain("/x?id=");
    expect(ok('<a th:href="@{/x/{id}(id=${id})}">y</a>', "thymeleaf", "jinja").code)
      .toContain("/x/");
    expect(ok('<p th:text="${#strings.toUpperCase(name)}"></p>',
      "thymeleaf", "jinja").code).toContain("upper");
    expect(ok('<p th:text="${#lists.size(items)}"></p>', "thymeleaf", "jinja").code)
      .toContain("length");
    expect(ok('<div th:classappend="${x} ? \'a\'"></div>', "thymeleaf", "jinja").code)
      .toContain("class=");
    expect(ok('<p th:text="*{name}"></p>', "thymeleaf", "jinja").code)
      .toContain("name");
  });
  test("haml render and filter blocks", () => {
    expect(ok("= render 'x'", "haml", "jinja").code).toContain("include");
    expect(ok(":markdown\n  # Hi", "haml", "jinja").code).toContain("# Hi");
    expect(ok(":javascript\n  alert(1)", "haml", "jinja").code)
      .toContain("<script>");
  });
  test("vue component props/events and v-model", () => {
    const r = ok('<div><MyComp :count="n" @click="go" /></div>', "vue", "jinja");
    expect(r.code).toContain("count=");
    expect(constructs(r)).toContain("vue/event");
    expect(ok('<input v-model="name">', "vue", "jinja").code)
      .toContain("modelValue=");
  });
});

describe("m10 yaml anchors/merge/tags/numbers", () => {
  test("anchors, aliases and merge keys expand T1", () => {
    const r = ok("a: &x {p: 1}\nb: *x\nc:\n  <<: *x\n  q: 2\n", "yaml", "json");
    expect(constructs(r)).toContain("yaml/anchor");
    const v = JSON.parse(r.code!);
    expect(v.b).toEqual({ p: 1 });
    expect(v.c).toEqual({ p: 1, q: 2 });
  });
  test("unknown alias and custom tag refuse named", () => {
    refused("a: *missing\n", "yaml", "json", "yaml/alias");
    refused("a: !custom 1\n", "yaml", "json", "yaml/tag");
  });
  test("explicit scalar key, duplicate key T1, directives", () => {
    expect(JSON.parse(ok("? key\n: value\n", "yaml", "json").code!))
      .toEqual({ key: "value" });
    const dup = ok("a: 1\na: 2\n", "yaml", "json");
    expect(constructs(dup)).toContain("yaml/duplicate-key");
    expect(JSON.parse(dup.code!)).toEqual({ a: 2 });
    expect(JSON.parse(ok("%YAML 1.2\n---\na: 1\n", "yaml", "json").code!))
      .toEqual({ a: 1 });
  });
  test("number forms and tags", () => {
    const v = JSON.parse(ok(
      "a: 0x10\nb: 0o17\nc: .5\nd: !!bool 'yes'\ne: !!str 42\n",
      "yaml", "json").code!);
    expect(v).toEqual({ a: 16, b: 15, c: 0.5, d: true, e: "42" });
  });
});

describe("m10 toml strictness", () => {
  test("duplicates and leading zeros refuse named", () => {
    refused("a = 1\na = 2\n", "toml", "json", "toml/duplicate-key");
    refused("[a]\nx = 1\n[a]\ny = 2\n", "toml", "json", "toml/duplicate-table");
    refused("a = 01\n", "toml", "json", "toml/parse");
  });
  test("supertable after subtable still valid", () => {
    expect(ok("[a.b]\nx = 1\n[a]\ny = 2\n", "toml", "json").code)
      .toContain('"y": 2');
  });
});

describe("m10 latex/rst/typst/heading attrs", () => {
  test("same-line environments keep their content", () => {
    expect(ok("\\begin{itemize}\\item a\\item b\\end{itemize}",
      "latex", "markdown").code).toContain("a");
    expect(ok("\\begin{equation}x=1\\end{equation}", "latex", "markdown").code)
      .toContain("x=1");
    expect(ok("$$y$$", "latex", "markdown").code).toContain("y");
  });
  test("cite, usepackage and newcommand bridges", () => {
    expect(ok("Text \\cite{knuth}.", "latex", "markdown").code)
      .toContain("@knuth");
    const r = ok(
      "\\newcommand{\\vect}[1]{\\mathbf{#1}}\n$\\vect{v}$",
      "latex", "markdown");
    expect(constructs(r)).toContain("latex/newcommand");
    expect(r.code).toContain("mathbf");
  });
  test("rst short heading and definition list", () => {
    expect(ok("Hi\n==\n\nBody.\n", "rst", "markdown").code).toContain("# Hi");
    expect(ok("Term\n  Definition.\n", "rst", "markdown").code)
      .toContain("Term");
  });
  test("typst heading/list/let/set", () => {
    expect(ok("#heading(level: 1)[Hi]", "typst", "markdown").code)
      .toContain("# Hi");
    expect(ok("#list[a][b]", "typst", "markdown").code).toContain("a");
    const r = ok('#let name = "Patrik"\nHello #name', "typst", "markdown");
    expect(r.code).toContain("Patrik");
    expect(ok("#set text(size: 11pt)\nHi", "typst", "markdown").code)
      .toContain("Hi");
  });
  test("heading attrs preserved md/html, T1-dropped elsewhere", () => {
    expect(ok("# Hi {#id.cls1.cls2 k=v}", "markdown", "html").code)
      .toContain('id="id"');
    expect(ok("# Hi {#id.cls}", "markdown", "markdown").code)
      .toContain("{#id .cls}");
    const r = ok("# Hi {#id.cls}", "markdown", "rst");
    expect(constructs(r)).toContain("rst/heading-attrs");
  });
  test("html standalone checkbox", () => {
    expect(ok('<input type="checkbox" checked>', "html", "markdown").code)
      .toContain("\\[x\\]");
  });
});

describe("m10 scss control flow and functions", () => {
  test("function/if/for/each/while/placeholder/arithmetic", () => {
    expect(ok("@function dbl($x) { @return $x * 2; }\n.a { width: dbl(3px); }",
      "scss", "css").code).toContain("6px");
    expect(ok("$dark: true;\n.a { @if $dark { color: white; } @else { color: black; } }",
      "scss", "css").code).toContain("white");
    const loop = ok("@for $i from 1 through 3 { .m-#{$i} { margin: $i * 1px; } }",
      "scss", "css");
    expect(loop.code).toContain(".m-3");
    expect(ok("@each $n in a, b { .#{$n} { color: red; } }", "scss", "css").code)
      .toContain(".b");
    expect(ok("%base { color: red; }\n.a { @extend %base; }", "scss", "css").code)
      .toContain("red");
    expect(ok(".a { width: 1px + 2px; }", "scss", "css").code)
      .toContain("3px");
    expect(ok('@use "sass:math";\n.a { width: math.div(10px, 2); }',
      "scss", "css").code).toContain("5px");
  });
  test("unused mixin dropped T1, @error refuses named", () => {
    const r = ok("@mixin unused { color: red; }\n.a { color: blue; }",
      "scss", "css");
    expect(r.code).toContain("blue");
    refused('@error "boom";\n.a { color: red; }', "scss", "css", "scss/error");
  });
});

describe("m10 csv/ini data", () => {
  test("csv delimiter sniffing", () => {
    const r = ok("a;b\n1;2", "csv", "json");
    expect(constructs(r)).toContain("csv/delimiter");
    expect(JSON.parse(r.code!)).toEqual([{ a: "1", b: "2" }]);
    expect(JSON.parse(ok("a\tb\n1\t2", "csv", "json").code!))
      .toEqual([{ a: "1", b: "2" }]);
    expect(JSON.parse(ok('a,b\n"x;y",2', "csv", "json").code!))
      .toEqual([{ a: "x;y", b: "2" }]);
  });
  test("ini continuation and bare flag", () => {
    const r = ok("[sec]\nkey = value \\\n continued\nflag", "ini", "json");
    expect(JSON.parse(r.code!))
      .toEqual({ sec: { key: "value continued", flag: "true" } });
  });
});

// megacook7 track TEMPLATES: loop metadata, super/parent, filter
// transforms, break/continue portability, include context, component
// slots, thymeleaf/xslt deepening, whitespace control. Supported =
// honest bridge (T0/T1 named); still-T2 = named refusal, never silent.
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

describe("loop metadata revindex family", () => {
  test("liquid rindex <-> jinja revindex", () => {
    expect(ok("{% for i in items %}{{ forloop.rindex }}{% endfor %}",
      "liquid", "jinja").code).toContain("loop.revindex");
    expect(ok("{% for i in items %}{{ loop.revindex0 }}{% endfor %}",
      "jinja", "liquid").code).toContain("forloop.rindex0");
  });
  test("jinja revindex -> blade remaining+1, smarty total-index", () => {
    expect(ok("{% for i in items %}{{ loop.revindex }}{% endfor %}",
      "jinja", "blade").code).toContain("$loop->remaining + 1");
    expect(ok("{% for i in items %}{{ loop.revindex }}{% endfor %}",
      "jinja", "smarty").code).toContain("$i@total - $i@index");
  });
  test("jinja revindex -> freemarker/velocity/thymeleaf/xslt arithmetic", () => {
    expect(ok("{% for i in items %}{{ loop.revindex }}{% endfor %}",
      "jinja", "freemarker").code).toContain("items?size - i?index");
    expect(ok("{% for i in items %}{{ loop.revindex }}{% endfor %}",
      "jinja", "velocity").code).toContain("$items.size() - $foreach.index");
    expect(ok("{% for i in items %}{{ loop.revindex }}{% endfor %}",
      "jinja", "xslt").code).toContain("last() - position() + 1");
  });
  test("blade remaining -> jinja revindex0", () => {
    expect(ok("@foreach($items as $i){{ $loop->remaining }}@endforeach",
      "blade", "jinja").code).toContain("loop.revindex0");
  });
  test("handlebars revindex is a named T2, not @revindex", () => {
    refused("{% for i in items %}{{ loop.revindex }}{% endfor %}",
      "jinja", "handlebars", "handlebars/loop-revindex");
  });
  test("jinja loop.changed/cycle -> liquid named T2", () => {
    refused("{% for i in items %}{{ loop.cycle('a', 'b') }}{% endfor %}",
      "jinja", "liquid", "liquid/loop-cycle");
  });
});

describe("super / parent / block append-prepend", () => {
  test("jinja super() <-> twig parent()", () => {
    expect(ok("{% extends 'b' %}{% block c %}{{ super() }} x{% endblock %}",
      "jinja", "twig").code).toContain("{{ parent() }}");
    expect(ok("{% extends 'b' %}{% block c %}{{ parent() }} x{% endblock %}",
      "twig", "jinja").code).toContain("{{ super() }}");
  });
  test("blade @parent -> jinja super(); jinja super -> blade @parent", () => {
    expect(ok("@extends('b')@section('c')@parent x@endsection",
      "blade", "jinja").code).toContain("{{ super() }}");
    expect(ok("{% extends 'b' %}{% block c %}{{ super() }} x{% endblock %}",
      "jinja", "blade").code).toContain("@section('c')@parent");
  });
  test("smarty block parent and append", () => {
    expect(ok("{extends file='b'}{block name=c}{$smarty.block.parent} x{/block}",
      "smarty", "jinja").code).toContain("{{ super() }}");
    expect(ok("{extends file='b'}{block name=c append}extra{/block}",
      "smarty", "jinja").code).toContain("{{ super() }}extra");
    expect(ok("{% extends 'b' %}{% block c %}{{ super() }} x{% endblock %}",
      "jinja", "smarty").code).toContain("{block name=c append}");
  });
  test("pug block append/prepend carry parent content", () => {
    expect(ok("extends b\nblock append c\n  p extra", "pug", "jinja").code)
      .toContain("{{ super() }}");
    expect(ok("{% extends 'b' %}{% block c %}{{ super() }}<p>x</p>{% endblock %}",
      "jinja", "pug").code).toContain("block append c");
  });
  test("super -> liquid named T2", () => {
    refused("{% extends 'b' %}{% block c %}{{ super() }}{% endblock %}",
      "jinja", "liquid", "liquid/super");
  });
});

describe("filter transforms", () => {
  test("liquid append/prepend -> jinja concat; jinja ~ -> liquid append", () => {
    expect(ok("{{ x | append: '!' | prepend: '>' }}", "liquid", "jinja").code)
      .toContain("~");
    expect(ok("{{ '>' ~ x ~ '!' }}", "jinja", "liquid").code)
      .toContain("append:");
  });
  test("smarty cat -> jinja concat; colon filter args parse", () => {
    expect(ok("{$x|cat:'!'}", "smarty", "jinja").code).toContain("~");
    expect(ok("{$x|truncate:5:'...'}", "smarty", "jinja").code)
      .toContain('truncate(5, "...")');
  });
  test("liquid sort chain does not swallow next filter", () => {
    expect(ok("{{ items | sort: 'price' | first }}", "liquid", "jinja").code)
      .toContain('sort(attribute="price") | first');
  });
  test("where/map/selectattr property filters cross", () => {
    const r = ok("{{ items | where: 'available', true | map: 'name' }}",
      "liquid", "jinja");
    expect(r.code).toContain('selectattr("available")');
    expect(r.code).toContain('map(attribute="name")');
    expect(ok("{{ items | selectattr('available') | map(attribute='name') }}",
      "jinja", "liquid").code).toContain('where: "available", true');
  });
  test("sort property + reverse cross", () => {
    expect(ok("{{ items | sort(attribute='price', reverse=true) }}",
      "jinja", "liquid").code).toContain('sort: "price" | reverse');
  });
  test("slice semantics differ per dialect and convert", () => {
    expect(ok("{{ x | slice: 1, 3 }}", "liquid", "jinja").code)
      .toContain("[1:1 + 3]");
    expect(ok("{{ x | slice(1, 3) }}", "nunjucks", "liquid").code)
      .toContain("slice: 1, (3) - (1)");
    refused("{{ x | slice(2) }}", "jinja", "liquid",
      "liquid/filter-slice_parts");
  });
  test("date format converts php <-> strftime", () => {
    expect(ok("{{ x|date('Y-m-d') }}", "twig", "smarty").code)
      .toContain('date_format: "%Y-%m-%d"');
    expect(ok("{$x|date_format:'%Y-%m-%d'}", "smarty", "twig").code)
      .toContain('date("Y-m-d")');
  });
  test("strip_newlines/remove/replace_first/wordcount bridges", () => {
    expect(ok("{{ x | strip_newlines | remove: 'a' }}", "liquid", "jinja").code)
      .toContain("replace");
    expect(ok("{{ x | wordcount }}", "jinja", "liquid").code)
      .toContain('split: " " | size');
  });
  test("freemarker has_content + boolean string", () => {
    const r = ok("${x?has_content?string('yes','no')}", "freemarker", "jinja");
    expect(r.code).toContain("is defined");
    expect(constructs(r)).toContain("jinja/filter-has_content");
  });
  test("escape strategy is not folded to html escaping", () => {
    refused("{{ x|e('js') }}", "twig", "jinja", "jinja/escape-strategy");
    expect(ok("{{ x|e('js') }}", "twig", "twig").code).toContain("e(\"js\")");
  });
  test("smarty is div by / is odd", () => {
    expect(ok("{if $x is div by 2}even{/if}", "smarty", "jinja").code)
      .toContain("x % 2 == 0");
    expect(ok("{if $x is odd}odd{/if}", "smarty", "jinja").code)
      .toContain("x % 2 != 0");
  });
});

describe("break / continue portability", () => {
  test("liquid break -> blade/smarty/freemarker/ejs native forms", () => {
    const src = "{% for i in items %}{% break %}{% endfor %}";
    expect(ok(src, "liquid", "blade").code).toContain("@break");
    expect(ok(src, "liquid", "smarty").code).toContain("{break}");
    expect(ok(src, "liquid", "freemarker").code).toContain("<#break>");
    const ejs = ok(src, "liquid", "ejs");
    expect(ejs.code).toContain("<% break; %>");
    expect(ejs.code).toContain("for (let __i0");
  });
  test("blade conditional @break(cond) -> liquid if+break", () => {
    expect(ok("@foreach($items as $i)@break($i > 2)@endforeach",
      "blade", "liquid").code).toContain("{% if i > 2 %}{% break %}");
  });
  test("blade @continue is recognised (was silent text)", () => {
    expect(ok("@foreach($items as $i)@continue@endforeach",
      "blade", "liquid").code).toContain("{% continue %}");
  });
  test("break -> jinja stays named T2 raw/liquid", () => {
    refused("{% for i in items %}{% break %}{% endfor %}",
      "liquid", "jinja", "raw/liquid");
  });
});

describe("includes with context + components", () => {
  test("liquid include with / render for bind variables", () => {
    expect(ok("{% include 'card' with product %}", "liquid", "jinja").code)
      .toContain("{% set card = product %}");
    expect(ok("{% render 'card' for products as product %}",
      "liquid", "jinja").code)
      .toContain("{% for product in products %}{% include 'card' %}");
  });
  test("handlebars partial context dropped only with T1", () => {
    const r = ok("{{> card product}}", "handlebars", "jinja");
    expect(constructs(r)).toContain("jinja/include-context");
  });
  test("blade @component/@slot capture + include", () => {
    const r = ok(
      "@component('card', ['title' => 'Hi'])@slot('header')H@endslot Body @endcomponent",
      "blade", "jinja");
    expect(r.code).toContain("{% set __slot_header %}H{% endset %}");
    expect(r.code).toContain("{% include 'card' %}");
    expect(constructs(r)).toContain("blade/component");
  });
  test("blade @php assignment block -> set nodes", () => {
    expect(ok("@php $x = 1; $y = $x + 2; @endphp{{ $y }}",
      "blade", "jinja").code).toContain("{% set y = x + 2 %}");
  });
  test("blade <x-...> component tag is named T1, not silent", () => {
    const r = ok("<x-card title=\"Hi\">body</x-card>", "blade", "jinja");
    expect(constructs(r)).toContain("blade/component-tag");
  });
  test("handlebars inline partial <-> parameterless macro", () => {
    expect(ok('{{#*inline "card"}}<b>{{title}}</b>{{/inline}}{{> card title="Hi"}}',
      "handlebars", "jinja").code).toContain("{% macro card() %}");
    expect(ok("{% macro card() %}<b>hi</b>{% endmacro %}{{ card() }}",
      "jinja", "handlebars").code).toContain('{{#*inline "card"}}');
  });
});

describe("component slots", () => {
  test("astro/svelte <slot> -> yield; vue named slot -> block", () => {
    expect(ok('<div><slot name="header" /></div>', "astro", "jinja").code)
      .toContain("block('header')");
    expect(ok('<div><slot name="header"></slot></div>', "svelte", "vue").code)
      .toContain('<slot name="header" />');
    const r = ok("<Card><template #header><h2>H</h2></template></Card>",
      "vue", "svelte");
    expect(r.code).toContain('slot="header"');
    expect(constructs(r)).toContain("vue/named-slot");
  });
  test("svelte directive attrs named T1", () => {
    const r = ok("<button class:active={x} on:click={go}>hi</button>",
      "svelte", "jinja");
    expect(constructs(r)).toContain("svelte/directive");
  });
});

describe("razor / thymeleaf / xslt", () => {
  test("razor partial tag single quotes + model; PartialAsync", () => {
    expect(ok("<partial name='_Card' model='product' />", "razor", "jinja").code)
      .toContain("{% include '_Card' %}");
    expect(ok('@await Html.PartialAsync("_Card", product)', "razor", "jinja").code)
      .toContain("{% include '_Card' %}");
  });
  test("razor optional chain -> jinja defined guard", () => {
    const r = ok("@x?.Name", "razor", "jinja");
    expect(r.code).toContain("x is defined");
    expect(constructs(r)).toContain("jinja/optional-chain");
  });
  test("thymeleaf elvis + ternary attribute", () => {
    expect(ok('<p th:text="${x} ?: \'default\'"></p>', "thymeleaf", "jinja").code)
      .toContain("is defined");
    expect(ok('<a th:classappend="${active} ? \'on\' : \'\'">go</a>',
      "thymeleaf", "jinja").code).toContain("active");
  });
  test("thymeleaf classappend/href dynamic attributes", () => {
    const r = ok('<a class="btn" th:classappend="${cls}" th:href="${url}">go</a>',
      "thymeleaf", "jinja");
    expect(r.code).toContain('class="btn {{ cls }}"');
    expect(r.code).toContain('href="{{ url }}"');
  });
  test("thymeleaf fragment args + params", () => {
    expect(ok('<div th:replace="~{footer :: copy(title=\'Hi\')}"></div>',
      "thymeleaf", "jinja").code).toContain("{% set title = \"Hi\" %}");
    expect(ok('<div th:fragment="card(title)"><h2 th:text="${title}"></h2></div>',
      "thymeleaf", "jinja").code).toContain("{% macro card(title) %}");
  });
  test("xslt named template params + call-template as macro call", () => {
    const src = '<xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform">' +
      '<xsl:template name="card"><xsl:param name="title" select="\'Hi\'"/>' +
      '<h2><xsl:value-of select="$title"/></h2></xsl:template>' +
      '<xsl:template match="/"><xsl:call-template name="card">' +
      '<xsl:with-param name="title" select="\'Yo\'"/></xsl:call-template>' +
      "</xsl:template></xsl:stylesheet>";
    const r = ok(src, "xslt", "jinja");
    expect(r.code).toContain('{% macro card(title="Hi") %}');
    expect(r.code).toContain('card({"title": "Yo"})');
  });
  test("xslt sort -> sort filter; xsl:number -> loop.index", () => {
    const src = '<xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform">' +
      '<xsl:template match="/"><xsl:for-each select="items">' +
      '<xsl:sort select="price" order="descending"/><p><xsl:number/></p>' +
      "</xsl:for-each></xsl:template></xsl:stylesheet>";
    const r = ok(src, "xslt", "jinja");
    expect(r.code).toContain('sort(attribute="price", reverse=true)');
    expect(r.code).toContain("loop.index");
  });
});

describe("whitespace control + indent templates", () => {
  test("ejs <%_ slurps left whitespace", () => {
    expect(ok("<p>  <%_ if (x) { _%>y<% } _%>  </p>", "ejs", "jinja").code)
      .toBe("<p>{% if x %}y{% endif %}</p>");
  });
  test("twig ~ trims spaces but not newlines", () => {
    expect(ok("a  \n{%~ if x %}y{% endif %}", "twig", "jinja").code)
      .toContain("a  \n{% if x %}");
  });
  test("smarty {strip} and freemarker <#compress> squeeze text", () => {
    expect(ok("{strip}<p>  <b>hi</b>  </p>{/strip}", "smarty", "jinja").code)
      .toContain("<p><b>hi</b></p>");
    expect(ok("<#compress><p>  <b>hi</b>  </p></#compress>",
      "freemarker", "jinja").code).toContain("<p><b>hi</b></p>");
  });
  test("smarty defined function invocation", () => {
    expect(ok("{function name=card title='x'}<b>{$title}</b>{/function}{card title='Hi'}",
      "smarty", "jinja").code).toContain('card({"title": "Hi"})');
  });
  test("pug literal block is literal text", () => {
    expect(ok("p.\n  literal line\n  second #{name}", "pug", "jinja").code)
      .toContain("literal line\nsecond {{ name }}");
  });
  test("haml/slim whitespace modifiers named + approximated", () => {
    const r = ok("%p> hi\n%span next", "haml", "jinja");
    expect(constructs(r)).toContain("haml/whitespace-modifier");
    expect(r.code).not.toContain("%p>");
    expect(constructs(ok("p> hi", "slim", "jinja")))
      .toContain("slim/whitespace-modifier");
  });
});

describe("still T2, named", () => {
  test("macro import, recursive for, money filter", () => {
    refused("{% import 'forms.html' as forms %}{{ forms.input() }}",
      "jinja", "twig", "raw/jinja");
    refused("{% for i in items recursive %}{{ i }}{% endfor %}",
      "jinja", "twig", "raw/jinja");
    refused("{{ product.price | money }}", "liquid", "jinja",
      "jinja/filter-money");
  });
  test("svelte await block raw refusal cross-format", () => {
    refused("{#await promise}<p>wait</p>{:then v}<p>{v}</p>{/await}",
      "svelte", "jinja", "raw/svelte");
  });
});

// Template/component presets: shared Template IR, any->any via lift+emit.
// Run: bun test tests/templates.test.ts
import { describe, expect, test } from "bun:test";
import {
  getPreset, irHash, listPresets, translate, tryTranslate,
} from "../../packages/kernel/src/index";
import { listTaxonomy } from "../../packages/kernel/src/taxonomy";

const SAMPLES: Record<string, string> = {
  jinja: `{% extends "base.html" %}{% block content %}<h1>{{ title | upper }}</h1>{% if user.admin %}<p>Hi {{ user.name }}</p>{% elif user %}<p>Hi</p>{% else %}<p>Guest</p>{% endif %}<ul>{% for item in items %}<li>{{ loop.index }}. {{ item.name }}: {{ item.price | round(2) }}</li>{% else %}<li>Empty</li>{% endfor %}</ul>{% set total = items | length %}<p>{{ total }} items, {{ note | safe }}</p>{# a comment #}{% include "footer.html" %}{% endblock %}`,
  twig: `{% extends 'base.html.twig' %}{% block body %}<h1>{{ title|upper }}</h1>{% if user.admin %}<p>{{ user.name }}</p>{% elseif user %}<p>Hi</p>{% else %}<p>Guest</p>{% endif %}{% for key, item in items %}<li>{{ key }}: {{ item.name }}</li>{% else %}<li>Empty</li>{% endfor %}{% set total = items|length %}{{ total }} {{ note|raw }}{# comment #}{% include 'footer.html.twig' %}{% endblock %}`,
  nunjucks: `{% extends "base.html" %}{% block content %}<h1>{{ title | upper }}</h1>{% if user %}<p>{{ user.name }}</p>{% else %}<p>Guest</p>{% endif %}{% for item in items %}<li>{{ loop.index }} {{ item.name }}</li>{% else %}<li>Empty</li>{% endfor %}{% set total = items | length %}{{ total }} {{ note | safe }}{# comment #}{% include "footer.html" %}{% endblock %}`,
  liquid: `<h1>{{ title | upcase }}</h1>{% if user.admin %}<p>{{ user.name | escape }}</p>{% elsif user %}<p>Hi</p>{% else %}<p>Guest</p>{% endif %}{% for item in items %}<li>{{ forloop.index }}. {{ item.name }}</li>{% else %}<li>Empty</li>{% endfor %}{% assign total = items | size %}{{ total }}{% comment %}note{% endcomment %}{% include 'footer' %}`,
  mustache: `<h1>{{title}}</h1>{{#user}}<p>{{name}}</p>{{/user}}{{^user}}<p>Guest</p>{{/user}}<ul>{{#items}}<li>{{name}}: {{price}}</li>{{/items}}</ul>{{! a comment}}{{> footer}}{{{rawHtml}}}`,
  handlebars: `<h1>{{title}}</h1>{{#if user.admin}}<p>{{user.name}}</p>{{else if user}}<p>Hi</p>{{else}}<p>Guest</p>{{/if}}<ul>{{#each items}}<li>{{@index}}: {{name}} ({{../title}})</li>{{else}}<li>Empty</li>{{/each}}</ul>{{!-- comment --}}{{> footer}}{{{rawHtml}}}`,
  ejs: `<h1><%= title.toUpperCase() %></h1><% if (user.admin) { %><p><%= user.name %></p><% } else if (user) { %><p>Hi</p><% } else { %><p>Guest</p><% } %><ul><% items.forEach((item, i) => { %><li><%= i + 1 %>. <%= item.name %></li><% }); %></ul><% const total = items.length; %><p><%= total %></p><%# comment %><%- include('footer') %><%- rawHtml %>`,
  erb: `<h1><%= title.upcase %></h1><% if user.admin %><p><%= user.name %></p><% elsif user %><p>Hi</p><% else %><p>Guest</p><% end %><ul><% items.each_with_index do |item, i| %><li><%= i + 1 %>. <%= item.name %></li><% end %></ul><% total = items.length %><p><%= total %></p><%# comment %><%= render partial: 'footer' %><%== raw_html %>`,
  blade: `@extends('layouts.app')@section('content')<h1>{{ strtoupper($title) }}</h1>@if($user->admin)<p>{{ $user->name }}</p>@elseif($user)<p>Hi</p>@else<p>Guest</p>@endif<ul>@forelse($items as $item)<li>{{ $loop->iteration }}. {{ $item->name }}</li>@empty<li>Empty</li>@endforelse</ul>@php($total = count($items))<p>{{ $total }}</p>{{-- comment --}}@include('footer'){!! $rawHtml !!}@endsection`,
  smarty: `<h1>{$title|upper}</h1>{if $user.admin}<p>{$user.name|escape}</p>{elseif $user}<p>Hi</p>{else}<p>Guest</p>{/if}<ul>{foreach $items as $item}<li>{$item@iteration}. {$item.name}</li>{foreachelse}<li>Empty</li>{/foreach}</ul>{assign var=total value=$items|count}<p>{$total}</p>{* comment *}{include file="footer.tpl"}{$rawHtml nofilter}`,
  velocity: `<h1>$title.toUpperCase()</h1>#if($user.admin)<p>$esc.html($user.name)</p>#elseif($user)<p>Hi</p>#else<p>Guest</p>#end<ul>#foreach($item in $items)<li>$foreach.count. $esc.html($item.name)</li>#end</ul>#set($total = $items.size())<p>$total</p>#* comment *##parse("footer.vm")$rawHtml`,
  freemarker: `<h1>\${title?upper_case}</h1><#if user.admin><p>\${user.name?html}</p><#elseif user><p>Hi</p><#else><p>Guest</p></#if><ul><#list items as item><li>\${item?counter}. \${item.name?html}</li><#else><li>Empty</li></#list></ul><#assign total = items?size><p>\${total}</p><#-- comment --><#include "footer.ftl">\${rawHtml}`,
  razor: `@{ Layout = "_Layout"; }<h1>@title.ToUpper()</h1>@if (user.Admin) {<p>@user.Name</p>} else if (user != null) {<p>Hi</p>} else {<p>Guest</p>}<ul>@foreach (var item in items) {<li>@item.Name</li>}</ul>@{ var total = items.Count; }<p>@total</p>@* comment *@<partial name="_Footer" />@Html.Raw(rawHtml)@section Scripts {<script src="app.js"></script>}`,
  thymeleaf: `<html xmlns:th="http://www.thymeleaf.org"><body><h1 th:text="\${title}">Title</h1><p th:if="\${user.admin}" th:text="\${user.name}">Name</p><ul><li th:each="item, stat : \${items}"><span th:text="\${stat.count}">1</span>. <span th:text="\${item.name}">Item</span></li></ul><p>[[ \${total} ]] items</p><div th:insert="~{footer :: copy}"></div></body></html>`,
  xslt: `<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:template match="/"><html><body><h1><xsl:value-of select="title"/></h1><xsl:if test="user/admin"><p><xsl:value-of select="user/name"/></p></xsl:if><ul><xsl:for-each select="items/item"><li><xsl:value-of select="position()"/>. <xsl:value-of select="name"/></li></xsl:for-each></ul></body></html></xsl:template></xsl:stylesheet>`,
  pug: "extends layout\nblock content\n  h1= title.toUpperCase()\n  if user.admin\n    p= user.name\n  else if user\n    p Hi\n  else\n    p Guest\n  ul\n    each item in items\n      li #{item.name}\n    else\n      li Empty\n  - var total = items.length\n  p= total\n  //- a comment\n  include footer\n  div!= rawHtml\n",
  haml: "%h1= title.upcase\n- if user.admin\n  %p= user.name\n- elsif user\n  %p Hi\n- else\n  %p Guest\n%ul\n  - items.each do |item|\n    %li= item.name\n- total = items.length\n%p= total\n-# a comment\n- render partial: 'footer'\n%div!= raw_html\n",
  slim: "h1 = title.upcase\n- if user.admin\n  p = user.name\n- elsif user\n  p Hi\n- else\n  p Guest\nul\n  - items.each do |item|\n    li = item.name\n- total = items.length\np = total\n/ a comment\n- render partial: 'footer'\ndiv == raw_html\n",
  astro: "---\nconst title = \"Hello\";\n---\n<html><body><h1>{title}</h1><p>{user.name}</p><!-- comment --><slot /></body></html>",
  svelte: `<script>let count = 0;</script><h1>{title}</h1>{#if user.admin}<p>{user.name}</p>{:else if user}<p>Hi</p>{:else}<p>Guest</p>{/if}<ul>{#each items as item}<li>{item.name}</li>{:else}<li>Empty</li>{/each}</ul><!-- comment -->{@html rawHtml}`,
  vue: `<template><div><h1>{{ title }}</h1><p v-if="user.admin">{{ user.name }}</p><p v-else-if="user">Hi</p><p v-else>Guest</p><ul><li v-for="item in items" :key="item.id">{{ item.name }}</li></ul><!-- comment --><slot /></div></template><script setup>const count = 0;</script>`,
};
const LANGS = Object.keys(SAMPLES);

const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);

describe("registry", () => {
  test("all 21 template presets resolve; taxonomy template category implemented", () => {
    for (const lang of LANGS) expect(getPreset(lang).id).toBe(`lang/${lang}`);
    expect(getPreset("jinja2").id).toBe("lang/jinja");
    expect(getPreset("hbs").id).toBe("lang/handlebars");
    expect(getPreset("njk").id).toBe("lang/nunjucks");
    expect(getPreset("ftl").id).toBe("lang/freemarker");
    expect(getPreset("cshtml").id).toBe("lang/razor");
    expect(getPreset("jade").id).toBe("lang/pug");
    const ids = listPresets().map((p) => p.id);
    for (const lang of LANGS) expect(ids).toContain(`lang/${lang}`);
    const tpl = listTaxonomy({ category: "template" });
    expect(tpl.length).toBe(21);
    expect(tpl.every((e) => e.status === "implemented")).toBe(true);
  });

  test("template lift is one template decl plus the native marker", () => {
    const { module } = getPreset("jinja").lift("<p>{{ x }}</p>");
    expect(module.decls[0]!.kind).toBe("template");
    expect(module.decls[1]).toMatchObject({ kind: "native", lang: "template" });
  });
});

describe("round-trip hash stability", () => {
  for (const lang of LANGS) {
    test(`${lang} lift->emit->lift is hash-stable`, () => {
      const p = getPreset(lang);
      const first = p.lift(SAMPLES[lang]!);
      const emitted = p.emit(first.module);
      const second = p.lift(emitted.code);
      expect(irHash(second.module)).toBe(irHash(first.module));
      // same-format emit never refuses
      expect(emitted.losses.tier).not.toBe("T2");
    });
  }

  test("jinja -> jinja is T0", () => {
    const r = translate(SAMPLES.jinja!, "jinja", "jinja");
    expect(r.report.tier).toBe("T0");
    expect(r.code).toContain("{% block content %}");
  });
});

describe("cross-template translation", () => {
  test("jinja -> twig keeps structure, filters and loop metadata", () => {
    const r = translate(
      "{% for i in items %}{{ loop.index }}:{{ i.name }} {% endfor %}",
      "jinja", "twig");
    expect(r.code).toBe(
      "{% for i in items %}{{ loop.index }}:{{ i.name }} {% endfor %}");
  });

  test("jinja -> liquid renames filters and adds escaping", () => {
    const r = translate(
      "<h1>{{ title|upper }}</h1>{% if user %}Hi {{ user.name }}{% endif %}",
      "jinja", "liquid");
    expect(r.code).toContain("{{ title | upcase | escape }}");
    expect(r.code).toContain("{{ user.name | escape }}");
  });

  test("liquid raw output stays raw in jinja via safe", () => {
    const r = translate("{{ note }}", "liquid", "jinja");
    expect(r.code).toBe("{{ note | safe }}");
  });

  test("handlebars each -> mustache section", () => {
    const r = translate("{{#each items}}{{name}} {{/each}}",
      "handlebars", "mustache");
    expect(r.code).toBe("{{#items}}{{name}} {{/items}}");
  });

  test("mustache section -> jinja for-loop with T1", () => {
    const r = translate(
      "{{#items}}{{name}}{{/items}}{{^items}}none{{/items}}",
      "mustache", "jinja");
    expect(r.code).toContain("{% for item in items %}{{ item.name }}{% endfor %}");
    expect(r.code).toContain("{% if not items %}none{% endif %}");
    expect(constructs(r)).toContain("jinja/section");
  });

  test("mustache -> handlebars keeps sections", () => {
    const r = translate("{{#items}}{{name}}{{/items}}", "mustache", "handlebars");
    expect(r.code).toBe("{{#items}}{{name}}{{/items}}");
  });

  test("ejs -> erb converts forEach and output", () => {
    const r = translate(
      "<% items.forEach(item => { %><%= item.name %><% }); %>", "ejs", "erb");
    expect(r.code).toContain("items.each_with_index do |item, __i0|");
    expect(r.code).toContain("<%= item.name %>");
  });

  test("blade -> jinja strips $ and -> member access", () => {
    const r = translate(
      "@foreach($items as $item){{ $item->name }}@endforeach", "blade", "jinja");
    expect(r.code).toBe("{% for item in items %}{{ item.name }}{% endfor %}");
  });

  test("jinja -> blade adds $ and ->", () => {
    const r = translate(
      "{% if user.admin %}{{ user.name }}{% endif %}", "jinja", "blade");
    expect(r.code).toBe("@if($user->admin){{ $user->name }}@endif");
  });

  test("jinja -> handlebars: filter becomes helper with T1", () => {
    const r = translate("{{ title | upper }}", "jinja", "handlebars");
    expect(r.code).toBe("{{upper title}}");
    expect(constructs(r)).toContain("handlebars/filter-upper");
  });

  test("jinja -> pug/haml/slim indent forms", () => {
    const src = "{% if user %}<p>{{ user.name }}</p>{% endif %}";
    expect(translate(src, "jinja", "pug").code).toContain("if user");
    expect(translate(src, "jinja", "haml").code).toContain("- if user");
    expect(translate(src, "jinja", "slim").code).toContain("- if user");
  });

  test("thymeleaf th:each -> jinja for with loop metadata", () => {
    const r = translate(
      '<li th:each="item, stat : ${items}"><span th:text="${stat.count}">1</span> <span th:text="${item.name}">x</span></li>',
      "thymeleaf", "jinja");
    expect(r.code).toContain("{% for item in items %}");
    expect(r.code).toContain("{{ loop.index }}");
    expect(r.code).toContain("{{ item.name }}");
  });

  test("xslt for-each -> jinja for", () => {
    const r = translate(SAMPLES.xslt!, "xslt", "jinja");
    expect(r.code).toContain("{% for item in items.item %}");
    expect(r.code).toContain("{{ loop.index }}");
  });

  test("svelte each/if -> vue v-for/v-if", () => {
    const r = translate(
      "{#if user}<p>{user.name}</p>{/if}{#each items as item}<li>{item.name}</li>{/each}",
      "svelte", "vue");
    expect(r.code).toContain('<template v-if="user">');
    expect(r.code).toContain('<template v-for="item in items">');
    expect(r.code).toContain("{{ item.name }}");
  });
});

describe("refusals are honest (T2, never silent wrong output)", () => {
  test("handlebars helper -> mustache refuses", () => {
    const r = tryTranslate("{{upper name}}", "handlebars", "mustache");
    expect("refused" in r && r.refused).toBe(true);
    if ("refused" in r)
      expect(constructs(r)).toContain("mustache/expr");
  });

  test("arithmetic -> mustache/handlebars refuses", () => {
    for (const to of ["mustache", "handlebars"]) {
      const r = tryTranslate("{{ a + b }}", "jinja", to);
      expect("refused" in r && r.refused, to).toBe(true);
    }
  });

  test("inheritance -> liquid/mustache refuses", () => {
    const src = '{% extends "base" %}{% block c %}x{% endblock %}';
    for (const to of ["liquid", "mustache", "velocity", "freemarker"]) {
      const r = tryTranslate(src, "jinja", to);
      expect("refused" in r && r.refused, to).toBe(true);
      if ("refused" in r)
        expect(constructs(r).some((c) => c.endsWith("/extends"))).toBe(true);
    }
  });

  test("assignment -> handlebars/mustache refuses", () => {
    for (const to of ["handlebars", "mustache"]) {
      const r = tryTranslate("{% set x = 1 %}{{ x }}", "jinja", to);
      expect("refused" in r && r.refused, to).toBe(true);
    }
  });

  test("unknown filter cross-format refuses", () => {
    const r = tryTranslate("{{ x | filesizeformat }}", "jinja", "liquid");
    expect("refused" in r && r.refused).toBe(true);
    if ("refused" in r)
      expect(constructs(r)).toContain("liquid/filter-filesizeformat");
  });

  test("script block cross-format refuses (raw)", () => {
    const r = tryTranslate(SAMPLES.svelte!, "svelte", "jinja");
    expect("refused" in r && r.refused).toBe(true);
    if ("refused" in r)
      expect(constructs(r)).toContain("raw/svelte");
  });

  test("template -> code language refuses via marker", () => {
    const r = tryTranslate("<p>{{ x }}</p>", "jinja", "python");
    expect("refused" in r && r.refused).toBe(true);
    if ("refused" in r)
      expect(constructs(r)).toContain("native/template");
  });

  test("code -> template embeds where definable, refuses where not", () => {
    // jinja: fn bridges as a render-returning macro (T1, named)
    const r = translate("def f():\n    return 1\n", "python", "jinja");
    expect(r.code).toContain("{% macro f() %}");
    expect(constructs(r)).toContain("jinja/fn-embed");
    // liquid/mustache/handlebars: no definable form, comment + T2
    for (const to of ["liquid", "mustache", "handlebars"]) {
      const refused = tryTranslate("def f():\n    return 1\n", "python", to);
      expect("refused" in refused && refused.refused, to).toBe(true);
      if ("refused" in refused)
        expect(constructs(refused)).toContain(`${to}/fn`);
    }
  });

  test("unclosed block is a parse refusal, not a guess", () => {
    const r = tryTranslate("{% if user %}<p>hi</p>", "jinja", "twig");
    expect("refused" in r && r.refused).toBe(true);
    if ("refused" in r)
      expect(constructs(r)).toContain("Jinja/parse");
  });

  test("mismatched closing tag refuses", () => {
    const r = tryTranslate("{{#items}}x{{/users}}", "mustache", "jinja");
    expect("refused" in r && r.refused).toBe(true);
  });
});

describe("escaping and whitespace control", () => {
  test("raw vs escaped forms per target", () => {
    expect(translate("{{{x}}}", "mustache", "ejs").code).toBe("<%- x %>");
    expect(translate("{{x}}", "mustache", "ejs").code).toBe("<%= x %>");
    expect(translate("{{ x | safe }}", "jinja", "blade").code)
      .toBe("{!! $x !!}");
    expect(translate("{{ x }}", "jinja", "freemarker").code)
      .toBe("${(x)?html}");
    expect(translate("${x}", "freemarker", "jinja").code)
      .toBe("{{ x | safe }}");
  });

  test("jinja whitespace control trims literal text", () => {
    const { module } = getPreset("jinja").lift("<p>  \n  {%- if x %}y{% endif -%}  \n</p>");
    const nodes = (module.decls[0] as { nodes: { kind: string; text?: string }[] }).nodes;
    expect(nodes[0]).toEqual({ kind: "text", text: "<p>" });
    expect(nodes[nodes.length - 1]).toEqual({ kind: "text", text: "</p>" });
  });

  test("mustache standalone section lines are removed", () => {
    const r = translate("A\n{{#items}}\n{{name}}\n{{/items}}\nB\n",
      "mustache", "mustache");
    expect(r.code).toBe("A\n{{#items}}{{name}}\n{{/items}}B\n");
  });

  test("literal delimiters in text are raw-wrapped", () => {
    const r = translate("{% raw %}{{ notatag }}{% endraw %}", "jinja", "twig");
    expect(r.code).toBe("{% raw %}{{ notatag }}{% endraw %}");
    const r2 = translate("{{ x }}", "jinja", "pug");
    expect(r2.code).toContain("= x");
  });
});

describe("expression dialects", () => {
  test("python ternary / is defined / concat cross to twig and js", () => {
    const twig = translate("{{ a if cond else b }}", "jinja", "twig");
    expect(twig.code).toContain("cond ? a : b");
    const ejs = translate("{{ user is defined }}", "jinja", "ejs");
    expect(ejs.code).toContain('typeof user !== "undefined"');
    const blade = translate("{{ first ~ last }}", "jinja", "blade");
    expect(blade.code).toContain("$first . $last");
  });

  test("php concat and ternary cross to jinja", () => {
    const r = translate("{{ $a . $b }}", "blade", "jinja");
    expect(r.code).toBe("{{ a ~ b }}");
  });

  test("filters with arguments", () => {
    const r = translate("{{ name | replace('a', 'b') }}", "jinja", "liquid");
    expect(r.code).toContain("replace: \"a\", \"b\"");
    const r2 = translate("{{ name | default('anon') }}", "jinja", "ejs");
    expect(r2.code).toContain('name ?? "anon"');
  });

  test("macro definition jinja -> twig/nunjucks, refuses liquid", () => {
    const src = "{% macro input(name, value='') %}<input name=\"{{ name }}\">{% endmacro %}";
    expect(translate(src, "jinja", "twig").code).toContain("{% macro input(");
    const r = tryTranslate(src, "jinja", "liquid");
    expect("refused" in r && r.refused).toBe(true);
  });
});

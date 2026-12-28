// MEGACOOK track A: templates (17) + query dialects (8 new) + esoteric (5).
// Run: bun test tests/megacook-templates-query.test.ts
import { describe, expect, test } from "bun:test";
import { irHash, listPresets, translate, tryTranslate } from "../src/index";
import { lookupTaxonomy, taxonomyStats } from "../src/taxonomy";

const refusedWith = (src: string, from: string, to: string, construct: string) => {
  const r = tryTranslate(src, from, to);
  expect("refused" in r, `${from}->${to} should refuse`).toBe(true);
  if ("refused" in r)
    expect(r.report.entries.map((e) => e.construct)).toContain(construct);
};

describe("batch counts", () => {
  test("30 new presets: 93 -> 123, taxonomy 422 -> 424", () => {
    // >=123: other test files register fixture presets in-process
    expect(listPresets().length).toBeGreaterThanOrEqual(123);
    const presetIds = new Set(listPresets().map((p) => p.id));
    for (const id of ["jinja", "blade", "thymeleaf", "cypher", "promql",
      "mongodb-aggregation", "elasticsearch-dsl", "brainfuck", "piet"])
      expect(presetIds.has(`lang/${id}`), id).toBe(true);
    const s = taxonomyStats();
    expect(s.total).toBe(424);
    expect(s.implemented).toBe(121);
    expect(s.spec).toBe(2);
    expect(s.registered).toBe(301);
    for (const id of ["jinja", "twig", "handlebars", "mustache", "ejs", "erb",
      "liquid", "nunjucks", "smarty", "velocity", "freemarker", "razor",
      "blade", "thymeleaf", "pug", "haml", "slim",
      "cypher", "sparql", "gremlin", "kql", "promql", "logql",
      "mongodb-aggregation", "elasticsearch-dsl",
      "brainfuck", "whitespace", "befunge", "malbolge", "piet"])
      expect(lookupTaxonomy(id)?.status, id).toBe("implemented");
    // GraphQL was already implemented; not duplicated
    expect(lookupTaxonomy("graphql")?.preset).toBe("lang/graphql");
    expect(lookupTaxonomy("mongo")?.id).toBe("mongodb-aggregation");
    expect(lookupTaxonomy("elastic")?.id).toBe("elasticsearch-dsl");
  });
});

// ---------------------------------------------------------------- templates
const TEMPLATES: Record<string, string> = {
  jinja: "<h1>Hello {{ name }}</h1>{% if admin %}<b>admin</b>{% else %}<i>user</i>{% endif %}{% for u in users %}<li>{{ u.name }}</li>{% endfor %}",
  twig: "<h1>Hello {{ name }}</h1>{% if admin %}A{% elseif mod %}M{% else %}U{% endif %}{% for u in users %}{{ u.name }}{% endfor %}",
  nunjucks: "Hello {{ name }}{% for u in users %}{{ u.name }}{% endfor %}",
  liquid: "Hello {{ name | upcase }}{% if admin %}A{% elsif mod %}M{% endif %}{% for u in users %}{{ u.name }}{% endfor %}",
  handlebars: "Hello {{name}}{{#if admin}}A{{else}}U{{/if}}{{#each users as |u|}}{{u.name}}{{/each}}",
  mustache: "Hello {{name}}{{#users}}<li>{{name}}</li>{{/users}}{{^users}}none{{/users}}",
  ejs: "Hello <%= name %><% if (admin) { %>A<% } else { %>U<% } %><% for (const u of users) { %><%= u.name %><% } %>",
  erb: "Hello <%= name %><% if admin %>A<% elsif mod %>M<% else %>U<% end %><% users.each do |u| %><%= u.name %><% end %>",
  smarty: "Hello {$name}{if $admin}A{elseif $mod}M{else}U{/if}{foreach $users as $u}{$u.name}{/foreach}",
  velocity: "Hello $name#if($admin)A#elseif($mod)M#else U#end#foreach($u in $users)$u.name#end",
  freemarker: "Hello ${name}<#if admin>A<#elseif mod>M<#else>U</#if><#list users as u>${u.name}</#list>",
  razor: "<h1>Hello @name</h1>@if (admin) {<b>A</b>} else {<i>U</i>}@foreach (var u in users) {<li>@u.name</li>}",
  blade: "Hello {{ $name }}@if($admin)A@elseif($mod)M@else U@endif@foreach($users as $u){{ $u->name }}@endforeach",
  thymeleaf: '<h1>Hello <span th:text="${name}"></span></h1><b th:if="${admin}">A</b><li th:each="u : ${users}" th:text="${u.name}"></li>',
  pug: "h1 Hello #{name}\nif admin\n  b A\nelse\n  i U\neach u in users\n  li= u.name\n",
  haml: "%h1 Hello #{name}\n- if admin\n  %b A\n- else\n  %i U\n- users.each do |u|\n  %li= u.name\n",
  slim: "h1 Hello #{name}\n- if admin\n  b A\n- else\n  i U\n- users.each do |u|\n  li= u.name\n",
};

describe("templates", () => {
  test("every template lifts to _render IR and crosses to jinja + python", () => {
    for (const [lang, src] of Object.entries(TEMPLATES)) {
      const py = translate(src, lang, "python");
      expect(py.code, lang).toContain("out");
      // Liquid/Velocity/Smarty do not autoescape: bare append, no escapeHtml
      if (!["liquid", "velocity", "smarty"].includes(lang))
        expect(py.code, lang).toContain("escapeHtml");
      const jinja = translate(src, lang, "jinja");
      expect(jinja.code, lang).toContain("name");
      expect(jinja.report.refused).toBe(false);
    }
  });

  test("cross pairs: jinja -> every template dialect", () => {
    for (const lang of Object.keys(TEMPLATES)) {
      if (lang === "mustache") continue; // binary/elif-free subset below
      const r = tryTranslate(TEMPLATES.jinja!, "jinja", lang);
      expect("refused" in r, `jinja->${lang}`).toBe(false);
      if (!("refused" in r)) expect(r.code).toContain("name");
    }
    // mustache: path-only subset works, set/elif refuse by name
    const ok = translate("Hello {{ name }}{% for u in users %}{{ u.name }}{% endfor %}",
      "jinja", "mustache");
    expect(ok.code).toContain("{{#users}}");
    refusedWith("{% set x = 1 %}hi", "jinja", "mustache", "mustache/set");
    refusedWith("{% if a %}x{% elif b %}y{% endif %}", "jinja", "mustache",
      "mustache/elif");
  });

  test("escaping is in the IR: raw vs escaped survives dialect hops", () => {
    const raw = translate("{{{html}}}", "mustache", "jinja");
    expect(raw.code).toContain("{{ html | safe }}");
    const esc = translate("{{html}}", "mustache", "ejs");
    expect(esc.code).toContain("<%= html %>");
    const liquidRaw = translate("{{ html }}", "liquid", "blade");
    expect(liquidRaw.code).toContain("{!! $html !!}");
    const liquidEsc = translate("{{ html | escape }}", "liquid", "blade");
    expect(liquidEsc.code).toContain("{{ $html }}");
  });

  test("filters lift to calls and re-emit per dialect", () => {
    expect(translate("{{ name | upper }}", "jinja", "liquid").code)
      .toContain("upcase");
    expect(translate("{{ name | upcase }}", "liquid", "twig").code)
      .toContain("| upper");
    expect(translate("{{ users | length }}", "jinja", "python").code)
      .toContain("len(users)");
  });

  test("round-trip IR hash settles for brace/angle dialects", () => {
    for (const lang of ["jinja", "twig", "ejs", "erb", "blade", "smarty",
      "freemarker", "handlebars", "liquid", "nunjucks"]) {
      let cur = translate(TEMPLATES[lang]!, lang, lang);
      for (let i = 0; i < 2; i++) {
        const next = translate(cur.code, lang, lang);
        if (i === 1) expect(irHash(next.ir), lang).toBe(irHash(cur.ir));
        cur = next;
      }
    }
  });

  test("native-only constructs refuse T2 by name, never drop", () => {
    refusedWith('{% extends "base.html" %}{% block body %}x{% endblock %}',
      "jinja", "python", "jinja/block");
    refusedWith('{% include "x.html" %}', "twig", "python", "twig/include");
    refusedWith("{{> partial}}", "handlebars", "python", "handlebars/partial");
    refusedWith("{{#with user}}{{name}}{{/with}}", "handlebars", "python",
      "handlebars/with");
    refusedWith("{{> partial}}", "mustache", "python", "mustache/partial");
    refusedWith("@section('content')x@endsection", "blade", "python",
      "blade/section");
    refusedWith("<#macro m>x</#macro>", "freemarker", "python",
      "freemarker/macro");
    refusedWith('#parse("x.vm")', "velocity", "python", "velocity/parse");
    refusedWith('<div th:fragment="x"></div>', "thymeleaf", "python",
      "thymeleaf/th-fragment");
    refusedWith("mixin foo\n  p x\n", "pug", "python", "pug/mixin");
    refusedWith("{% capture x %}y{% endcapture %}", "liquid", "python",
      "liquid/capture");
    refusedWith("<%- include('x') %>", "ejs", "python", "ejs/render");
  });

  test("while loops: host dialects keep them, brace dialects refuse", () => {
    const src = "<% while (x) { %>y<% } %>";
    expect(translate(src, "ejs", "erb").code).toContain("while");
    refusedWith(src, "ejs", "jinja", "jinja/while");
  });
});

// -------------------------------------------------------------------- query
const QUERIES: Record<string, string> = {
  cypher: "MATCH (n:User) WHERE n.age > 18 RETURN n.name AS name, n.age AS age ORDER BY n.age DESC LIMIT 10",
  sparql: "PREFIX : <http://example.org/> SELECT ?name ?age WHERE { ?s a :User ; :name ?name ; :age ?age . FILTER(?age > 18) } ORDER BY DESC(?age) LIMIT 10",
  gremlin: "g.V().hasLabel('User').has('age', gt(18)).values('name').limit(10)",
  kql: "Users | where age > 18 | project name, age | sort by age desc | take 10",
  "mongodb-aggregation":
    "db.users.aggregate([{ $match: { age: { $gt: 18 } } }, { $project: { name: 1, age: 1 } }, { $sort: { age: -1 } }, { $limit: 10 }])",
  "elasticsearch-dsl": JSON.stringify({
    query: { bool: { must: [{ term: { status: "active" } },
      { range: { age: { gt: 18 } } }] } },
    _source: ["name", "age"], sort: [{ age: "desc" }], size: 10 }),
};

describe("query dialects", () => {
  test("tabular/graph queries cross into kql, cypher, sql, mongo, elastic", () => {
    for (const [lang, src] of Object.entries(QUERIES)) {
      for (const to of ["kql", "cypher", "mongodb-aggregation",
        "elasticsearch-dsl"]) {
        const r = tryTranslate(src, lang, to);
        expect("refused" in r, `${lang}->${to}`).toBe(false);
        if (!("refused" in r)) expect(r.code).toContain("age");
      }
      const sql = translate(src, lang, "sql");
      expect(sql.code, `${lang}->sql`).toContain("SELECT");
      expect(sql.code).toContain("age");
    }
  });

  test("sql select() crosses into query dialects", () => {
    const src = "SELECT name, age FROM users WHERE age > 18 ORDER BY age DESC LIMIT 10";
    expect(translate(src, "sql", "kql").code).toContain("| where");
    expect(translate(src, "sql", "cypher").code).toContain("MATCH (n:users)");
    expect(translate(src, "sql", "mongodb-aggregation").code)
      .toContain("$match");
    expect(translate(src, "sql", "sparql").code).toContain("SELECT ?name ?age");
    expect(translate(src, "sql", "gremlin").code).toContain("hasLabel('users')");
  });

  test("aggregates cross kql <-> mongo <-> elastic", () => {
    const kql = "Users | summarize n = count(), avgAge = avg(age) by city";
    expect(translate(kql, "kql", "mongodb-aggregation").code).toContain("$group");
    expect(translate(kql, "kql", "elasticsearch-dsl").code).toContain("terms");
    const mongo = 'db.users.aggregate([{ $group: { _id: "$city", n: { $sum: 1 } } }])';
    expect(translate(mongo, "mongodb-aggregation", "kql").code)
      .toContain("summarize");
  });

  test("promql/logql round-trip and cross; tabular targets refuse", () => {
    const prom = 'sum by (job) (rate(http_requests_total{status="200"}[5m]))';
    expect(translate(prom, "promql", "promql").code).toContain("rate(");
    expect(translate(prom, "promql", "promql").code).toContain("by (job)");
    refusedWith(prom, "promql", "kql", "kql/timeseries");
    refusedWith(prom, "promql", "sql", "sql/query");
    const log = 'sum by (app) (rate({app="api"} |= "error" [5m]))';
    expect(translate(log, "logql", "logql").code).toContain('|= "error"');
    expect(translate(log, "logql", "logql").code).toContain("rate(");
    refusedWith(log, "logql", "cypher", "cypher/timeseries");
    // metric selector crosses promql -> logql with a named T1
    const cross = translate('http_requests_total{job="api"}[5m]',
      "promql", "logql");
    expect(cross.code).toContain('{job="api"}');
    expect(cross.report.entries.map((e) => e.construct))
      .toContain("logql/metric-name");
  });

  test("graph traversal refuses into tabular, crosses cypher <-> gremlin", () => {
    const src = "MATCH (n:User)-[:KNOWS]->(m:User) RETURN m.name AS name";
    refusedWith(src, "cypher", "kql", "kql/traverse");
    expect(translate(src, "cypher", "gremlin").code).toContain("out('KNOWS')");
    const g = "g.V().hasLabel('User').out('KNOWS').values('name')";
    expect(translate(g, "gremlin", "cypher").code).toContain("[:KNOWS]");
  });

  test("write/native clauses refuse T2 by name", () => {
    refusedWith("CREATE (n:User {name: 'x'})", "cypher", "kql", "cypher/create");
    refusedWith("Users | join Orders on userId", "kql", "cypher", "kql/join");
    refusedWith("db.users.aggregate([{ $lookup: { from: 'orders' } }])",
      "mongodb-aggregation", "kql", "mongodb/$lookup");
    refusedWith(JSON.stringify({ query: { query_string: { query: "x" } } }),
      "elasticsearch-dsl", "kql", "elasticsearch/query_string");
    refusedWith("ASK { ?s a :User }", "sparql", "kql", "sparql/ask");
    refusedWith("g.V().repeat(out()).times(3)", "gremlin", "cypher",
      "gremlin/repeat");
  });
});

// ----------------------------------------------------------------- esoteric
describe("esoteric", () => {
  test("brainfuck: tape model lifts, hello-world shape round-trips", () => {
    const bf = "++++++++[>++++[>++>+++>+++>+<<<<-]>+>+>->>+[<]<-]>>.>---.+++++++..+++.>>.<-.<.+++.------.--------.>>+.>++.";
    const py = translate(bf, "brainfuck", "python");
    expect(py.code).toContain("tape = ([0] * 30000)");
    expect(py.code).toContain("while (tape[ptr] != 0):");
    expect(py.code).toContain("print(chr(tape[ptr]))");
    expect(translate(bf, "brainfuck", "brainfuck").code.trim()).toBe(bf);
    refusedWith("++[", "brainfuck", "python", "Brainfuck/parse");
  });

  test("whitespace: push/print lifts and re-encodes exactly", () => {
    // push 72, outChar, push 105, outChar, end
    const ws = "   \t  \t   \n\t\n     \t\t \t  \t\n\t\n  \n\n\n";
    const py = translate(ws, "whitespace", "python");
    expect(py.code).toContain("push(stack, 72)");
    expect(py.code).toContain("print(chr(pop(stack)))");
    expect(translate(ws, "whitespace", "whitespace").code).toBe(ws);
    const hi = translate('print("Hi")\n', "python", "whitespace");
    expect(translate(hi.code, "whitespace", "python").code)
      .toContain("push(stack, 72)");
  });

  test("befunge: string mode + arithmetic; conditional refuses", () => {
    const py = translate('"olleH",,,,,@', "befunge", "python");
    expect(py.code).toContain("push(stack, 72)"); // H pushed last
    expect(translate('"olleH",,,,,@', "befunge", "befunge").code)
      .toContain('"olleH"');
    expect(translate("25*.@", "befunge", "befunge").code.trim()).toBe("25*.@");
    refusedWith("1_@", "befunge", "python", "befunge/conditional");
    refusedWith("??@", "befunge", "python", "befunge/random");
  });

  test("malbolge: VM-lift with shim T1; mem array round-trips", () => {
    const hello = "(=<`#9]~6ZY32Vx/4Rs+0No-&Jk)\"Fh}|Bcy?`=*z]Kw%oG4UUS0/@-ejc(:'8dc";
    const py = translate(hello, "malbolge", "python");
    expect(py.code).toContain("malbolgeInit([40, 61, 60");
    expect(py.report.entries.map((e) => e.construct))
      .toContain("malbolge/vm-lift");
    expect(translate(hello, "malbolge", "malbolge").code.trim()).toBe(hello);
    refusedWith('print("Hi")\n', "python", "malbolge", "malbolge/generate");
    refusedWith("!!!", "malbolge", "python", "Malbolge/parse");
  });

  test("piet: print program emits PPM that lifts back to stack ops", () => {
    const ppm = translate('print("Hi")\n', "python", "piet");
    expect(ppm.code.startsWith("P3\n")).toBe(true);
    const back = translate(ppm.code, "piet", "python");
    expect(back.code).toContain("push(stack, 72)");
    expect(back.code).toContain("push(stack, 105)");
    expect(back.code).toContain("print(chr(pop(stack)))");
    refusedWith("P6\n1 1\n255\n\x00\x00\x00", "piet", "python", "Piet/parse");
  });

  test("print string crosses python -> bf/ws/befunge/piet", () => {
    for (const lang of ["brainfuck", "whitespace", "befunge", "piet"]) {
      const r = translate('print("Hi")\n', "python", lang);
      expect(r.code.length, lang).toBeGreaterThan(0);
      const back = translate(r.code, lang, "python");
      expect(back.code, lang).toContain("72");
    }
  });
});

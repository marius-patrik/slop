// Query presets (src/langs/query.ts): 21 taxonomy query languages.
// Run: bun test tests/query.test.ts
import { describe, expect, test } from "bun:test";
import { getPreset, irHash, listPresets, translate, tryTranslate } from "../../packages/kernel/src/index";
import { listTaxonomy, lookupTaxonomy, taxonomyStats } from "../../packages/kernel/src/taxonomy";

const QUERY_LANGS = [
  "cypher", "datalog", "flux", "iso-gql", "gremlin", "hiveql", "jmespath",
  "jq", "jsonpath", "kql", "logql", "lucene", "pig-latin", "pl-pgsql",
  "pl-sql", "promql", "soql", "sparql", "t-sql", "xpath", "xquery",
] as const;

const SAMPLES: Record<string, string> = {
  cypher:
    "MATCH (a:Person)-[:KNOWS]->(b:Person) WHERE a.age > 21 " +
    "RETURN b.name AS name ORDER BY name LIMIT 10",
  datalog:
    "ancestor(X, Y) :- parent(X, Y).\n" +
    "ancestor(X, Y) :- parent(X, Z), ancestor(Z, Y).",
  flux:
    'from(bucket: "telegraf")\n  |> range(start: -5m)\n' +
    '  |> filter(fn: (r) => r._measurement == "cpu")\n' +
    "  |> aggregateWindow(every: 5m, fn: mean)",
  "iso-gql": "MATCH (n:Person) WHERE n.age > 21 RETURN n.name AS name",
  gremlin:
    "g.V().hasLabel('person').has('age', P.gt(21)).out('knows').values('name')",
  hiveql:
    "SELECT `name`, COUNT(*) AS c FROM `users` WHERE age > 21 " +
    "GROUP BY `name` LIMIT 10;",
  jmespath: "people[?age > `20`].name",
  jq: ".store.book[] | select(.price < 10) | .title",
  jsonpath: "$.store.book[?(@.price < 10)].title",
  kql:
    "StormEvents | where StartTime > ago(1d) | summarize count() by State " +
    "| sort by count_ desc | take 10",
  logql: 'sum(rate({app="api"} |= "error" [5m]))',
  lucene: 'title:(quick OR fox) AND author:"john smith" AND year:[2000 TO 2020]',
  "pig-latin":
    "A = LOAD 'data.csv' AS (name:chararray, age:int);\n" +
    "B = FILTER A BY age > 21;\nC = FOREACH B GENERATE name;\nDUMP C;",
  "pl-pgsql":
    "DECLARE\n  total INTEGER;\nBEGIN\n  total := 1 + 2;\n" +
    "  RAISE NOTICE '%', total;\nEND;",
  "pl-sql":
    "CREATE OR REPLACE PROCEDURE greet(p_name VARCHAR2) AS\nBEGIN\n" +
    "  DBMS_OUTPUT.PUT_LINE('hi ' || p_name);\nEND;",
  promql: 'sum by (job) (rate(http_requests_total{job="api"}[5m]))',
  soql: "SELECT Id, Name FROM Account WHERE Industry = 'Tech' ORDER BY Name LIMIT 10",
  sparql:
    "PREFIX ex: <http://example.org/> SELECT ?name WHERE { " +
    "?p a ex:Person . ?p ex:name ?name . ?p ex:age ?age . " +
    "FILTER(?age > 21) } LIMIT 10",
  "t-sql": "DECLARE @total INT;\nSET @total = 1 + 2;\nPRINT @total;",
  xpath: "/store/book[price < 10]/title",
  xquery: "for $b in /store/book where $b/price < 10 return $b/title",
};

describe("query taxonomy", () => {
  test("all 21 registered query entries are now implemented presets", () => {
    for (const id of QUERY_LANGS) {
      const entry = lookupTaxonomy(id);
      expect(entry?.status, id).toBe("implemented");
      expect(entry?.preset, id).toBe(`lang/${id}`);
      expect(getPreset(`lang/${id}`).id).toBe(`lang/${id}`);
    }
    const query = listTaxonomy({ category: "query" });
    expect(query.length).toBe(25); // 21 here + SQL + mongo + elastic + yq
    expect(query.every((e) => e.status === "implemented")).toBe(true);
    const s = taxonomyStats();
    expect(s.total).toBe(455);
    expect(s.implemented).toBe(453);
    expect(s.registered).toBe(0);
    expect(listPresets().length).toBeGreaterThanOrEqual(114);
  });

  test(".gql stays GraphQL, .sql stays SQL (registry conflicts not stolen)", () => {
    expect(getPreset("gql").id).toBe("lang/graphql");
    expect(getPreset("sql").id).toBe("lang/sql");
    expect(getPreset("plpgsql").id).toBe("lang/pl-pgsql");
    expect(getPreset("tsql").id).toBe("lang/t-sql");
    expect(getPreset("iso-gql").id).toBe("lang/iso-gql");
  });
});

describe("query round-trips", () => {
  for (const lang of QUERY_LANGS) {
    test(`${lang} round-trips its sample`, () => {
      const r = translate(SAMPLES[lang]!, lang, lang);
      expect(r.report.refused).toBe(false);
      expect(r.code.trim().length).toBeGreaterThan(0);
      // second cycle must also translate (emitted form is in-subset)
      const r2 = translate(r.code, lang, lang, { allowLossy: true });
      expect(r2.code.trim().length).toBeGreaterThan(0);
    });
  }

  test("IR hash stable after first cycle (path/graph/metrics/pipeline cores)", () => {
    for (const lang of ["jsonpath", "jmespath", "jq", "xpath", "cypher",
                        "gremlin", "promql", "logql", "kql", "flux",
                        "datalog", "lucene", "pig-latin"] as const) {
      let cur = translate(SAMPLES[lang]!, lang, lang);
      for (let i = 0; i < 2; i++) {
        const next = translate(cur.code, lang, lang, { allowLossy: true });
        if (i === 1) expect(irHash(next.ir), lang).toBe(irHash(cur.ir));
        cur = next;
      }
    }
  });

  test("sample outputs keep the load-bearing tokens", () => {
    expect(translate(SAMPLES.cypher!, "cypher", "cypher").code)
      .toContain("MATCH (a:Person)-[:KNOWS]->(b:Person)");
    expect(translate(SAMPLES.gremlin!, "gremlin", "gremlin").code)
      .toContain("has('age', P.gt(21))");
    expect(translate(SAMPLES.kql!, "kql", "kql").code).toContain("ago(1d)");
    expect(translate(SAMPLES["t-sql"]!, "t-sql", "t-sql").code)
      .toContain("PRINT @total");
    expect(translate(SAMPLES["pl-sql"]!, "pl-sql", "pl-sql").code)
      .toContain("DBMS_OUTPUT.PUT_LINE");
    expect(translate(SAMPLES.hiveql!, "hiveql", "hiveql").code)
      .toContain("count(*)");
  });
});

describe("query cross pairs", () => {
  test("JSONPath <-> JMESPath", () => {
    const jm = translate("$.store.book[?(@.price < 10)].title", "jsonpath", "jmespath");
    expect(jm.code.trim()).toBe("store.book[?(price < 10)].title");
    const jp = translate("people[?age > `20`].name", "jmespath", "jsonpath");
    expect(jp.code.trim()).toBe("$.people[?((@.age > 20))].name");
    const back = translate(jp.code, "jsonpath", "jmespath");
    expect(back.code).toContain("people[?(age > 20)].name");
  });

  test("path family crosses: jq -> JSONPath, JMESPath -> jq, XPath -> JSONPath", () => {
    const jp = translate(SAMPLES.jq!, "jq", "jsonpath");
    expect(jp.code).toContain("$.store.book[*]");
    expect(jp.code).toContain("@.price < 10");
    const jq = translate("people[?age > `20`].name", "jmespath", "jq");
    expect(jq.code).toContain("select((.age > 20))");
    const xp = translate("/store/book/title", "xpath", "jsonpath");
    expect(xp.code.trim()).toBe("$.store.book.title");
  });

  test("Cypher -> Gremlin subset, Gremlin -> Cypher, Cypher -> SPARQL/GQL", () => {
    const g = translate(
      "MATCH (a:Person)-[:KNOWS]->(b:Person) WHERE b.age > 21 RETURN b.name",
      "cypher", "gremlin");
    expect(g.code).toContain("g.V().hasLabel('Person').out('KNOWS')");
    expect(g.code).toContain("has('age', P.gt(21))");
    expect(g.code).toContain("values('name')");
    const c = translate(SAMPLES.gremlin!, "gremlin", "cypher");
    expect(c.code).toContain("MATCH (a:person)-[:knows]->(b)");
    expect(c.code).toContain("RETURN b.name");
    const sp = translate(
      "MATCH (a:Person) WHERE a.age > 21 RETURN a.name AS name", "cypher", "sparql");
    expect(sp.code).toContain("?a a <Person>");
    expect(sp.code).toContain("FILTER((?a_age > 21))");
    const gql = translate(SAMPLES.cypher!, "cypher", "iso-gql");
    expect(gql.code).toContain("MATCH (a:Person)-[:KNOWS]->(b:Person)");
  });

  test("PromQL -> LogQL and back (label selector); metric name bridges T1", () => {
    const lq = translate('sum by (job) (rate({job="api"}[5m]))', "promql", "logql");
    expect(lq.code.trim()).toBe('sum by (job) (rate({job="api"}[5m]))');
    const pq = translate('sum(rate({app="api"}[5m]))', "logql", "promql");
    expect(pq.code).toContain('rate({app="api"}[5m])');
    const named = translate(SAMPLES.promql!, "promql", "logql");
    expect(named.code).toContain('__name__="http_requests_total"');
    expect(named.report.entries.map((e) => e.construct)).toContain("logql/metric-name");
  });

  test("pipeline crosses: KQL <-> Flux, KQL -> HiveQL select bridge", () => {
    const fx = translate(
      'StormEvents | where State == "TEXAS" | project StartTime, State | take 10',
      "kql", "flux");
    expect(fx.code).toContain('from(bucket: "StormEvents")');
    expect(fx.code).toContain('r.State == "TEXAS"');
    expect(fx.code).toContain("limit(n: 10)");
    const kq = translate(
      'from(bucket: "b") |> range(start: -1h) ' +
      '|> filter(fn: (r) => r._measurement == "cpu") |> limit(n: 10)',
      "flux", "kql");
    expect(kq.code).toContain('where (_measurement == "cpu")');
    expect(kq.code).toContain("take 10");
    const hv = translate("Users | where age > 21 | project name | take 10", "kql", "hiveql");
    expect(hv.code).toContain("SELECT name FROM Users");
    expect(hv.code).toContain("LIMIT 10");
  });

  test("relational bridges: SQL -> Cypher/KQL, dialect -> dialect", () => {
    const cy = translate(
      "SELECT name, age FROM users WHERE age > 21 LIMIT 10;", "sql", "cypher");
    expect(cy.code).toContain("MATCH (n:User)");
    expect(cy.code).toContain("RETURN n.name, n.age");
    const kq = translate("SELECT name FROM users WHERE age > 21;", "sql", "kql");
    expect(kq.code).toContain("users");
    expect(kq.code).toContain("| project name");
    const ts = translate("SELECT TOP 10 name FROM users WHERE age > 21;", "t-sql", "hiveql");
    expect(ts.code).toContain("LIMIT 10");
    const so = translate(SAMPLES.soql!, "soql", "hiveql");
    expect(so.code).toContain("FROM Account");
  });
});

describe("query refusals are precise T2", () => {
  const REFUSALS: [string, string, string, string][] = [
    // [from, source, to, construct]
    ["cypher", "CREATE (a:Person {name: 'x'}) RETURN a", "cypher", "cypher/create"],
    ["cypher", "MATCH (a) WITH a RETURN a", "gremlin", "cypher/with"],
    ["gremlin", "g.V().repeat(out()).until(hasLabel('x'))", "cypher", "gremlin/repeat"],
    ["sparql", "ASK { ?s ?p ?o }", "cypher", "sparql/ask"],
    ["sparql", "SELECT ?s WHERE { ?s ?p ?o . SERVICE <http://x> { ?s ?p ?o } }",
      "sparql", "sparql/service"],
    ["jsonpath", "$.book[(length(@.title) - 1)]", "jmespath", "jsonpath/script"],
    ["jmespath", "people | sort_by(@, &age)", "jsonpath", "jmespath/expref"],
    ["jq", "def f: . + 1; f", "jsonpath", "jq/def"],
    ["promql", "rate(http_requests_total[5m:1m])", "logql", "promql/subquery"],
    ["logql", 'sum(rate({app="api"} |= "error" [5m]))', "promql", "promql/log-stages"],
    ["kql", "T | evaluate autocluster()", "flux", "kql/evaluate"],
    ["flux", 'from(bucket: "b") |> map(fn: (r) => ({r with _value: 1}))',
      "kql", "flux/map"],
    ["hiveql", "SELECT * FROM t LATERAL VIEW explode(arr) x AS y", "soql",
      "hiveql/lateral-view"],
    ["soql", "SELECT Id FROM Account JOIN Contact ON Account.Id = Contact.AccountId",
      "hiveql", "soql/join"],
    ["pl-sql", "DECLARE CURSOR c IS SELECT name FROM users; BEGIN NULL; END;",
      "pl-pgsql", "pl-sql/cursor"],
    ["t-sql", "BEGIN TRY SELECT 1; END TRY BEGIN CATCH SELECT 2; END CATCH",
      "hiveql", "t-sql/try-catch"],
    ["datalog", "p(X) :- q(X); r(X).", "datalog", "datalog/disjunction"],
    ["pig-latin", "A = LOAD 'x';\nB = CROSS A, A;", "pig-latin", "pig-latin/cross"],
    ["xquery", "declare variable $x := 1; $x", "xpath", "xquery/prolog"],
    // cross-kind: no fake translation
    ["cypher", "MATCH (a:Person) RETURN a.name", "jsonpath", "jsonpath/query-kind"],
    ["jsonpath", "$.store.book[*].title", "cypher", "cypher/query-kind"],
    ["lucene", "title:fox", "kql", "kql/query-kind"],
  ];
  for (const [from, src, to, construct] of REFUSALS) {
    test(`${from} -> ${to} refuses ${construct}`, () => {
      const r = tryTranslate(src, from, to);
      expect("refused" in r).toBe(true);
      if ("refused" in r) {
        expect(r.report.tier).toBe("T2");
        expect(r.report.entries.map((e) => e.construct)).toContain(construct);
      }
    });
  }

  test("host declarations refuse instead of fake-translating", () => {
    const r = tryTranslate("def add(a, b):\n    return a + b\n", "python", "cypher");
    expect("refused" in r).toBe(true);
    if ("refused" in r)
      expect(r.report.entries.map((e) => e.construct)).toContain("cypher/host-decl");
  });
});

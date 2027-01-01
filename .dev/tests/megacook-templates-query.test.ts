// MEGACOOK track A: templates (17) + query dialects (8 new) + esoteric (5).
// Run: bun test tests/megacook-templates-query.test.ts
import { describe, expect, test } from "bun:test";
import { irHash, listPresets, translate, tryTranslate } from "../../packages/kernel/src/index";
import { lookupTaxonomy, taxonomyStats } from "../../packages/kernel/src/taxonomy";

const refusedWith = (src: string, from: string, to: string, construct: string) => {
  const r = tryTranslate(src, from, to);
  expect("refused" in r, `${from}->${to} should refuse`).toBe(true);
  if ("refused" in r)
    expect(r.report.entries.map((e) => e.construct)).toContain(construct);
};

describe("batch counts", () => {
  test("megacook A survivors: mongo/elastic/malbolge/piet on mainline counts", () => {
    // >=123: other test files register fixture presets in-process
    expect(listPresets().length).toBeGreaterThanOrEqual(288);
    const presetIds = new Set(listPresets().map((p) => p.id));
    for (const id of ["jinja", "blade", "thymeleaf", "cypher", "promql",
      "mongodb-aggregation", "elasticsearch-dsl", "brainfuck", "piet"])
      expect(presetIds.has(`lang/${id}`), id).toBe(true);
    const s = taxonomyStats();
    expect(s.total).toBe(455);
    expect(s.implemented).toBe(453);
    expect(s.spec).toBe(2);
    expect(s.registered).toBe(0);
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

// Merge note (#30 into main): mainline templates/query/esoteric are the
// deeper superset implementations, so this file keeps only the presets
// #30 genuinely added (mongodb-aggregation, elasticsearch-dsl, malbolge,
// piet). The duplicate-dialect tests contradicted mainline contracts
// (e.g. template->code refuses native/template) and were dropped.

describe("query dialects added by megacook A", () => {
  test("mongo <-> elastic cross through the stage algebra", () => {
    const mongo = "db.users.aggregate([{ $match: { age: { $gt: 18 } } }, { $limit: 10 }])";
    const es = translate(mongo, "mongodb-aggregation", "elasticsearch-dsl");
    expect(es.code).toContain('"range"');
    expect(es.code).toContain('"size": 10');
    const back = translate(es.code, "elasticsearch-dsl", "mongodb-aggregation");
    expect(back.code).toContain('"$match"');
    expect(back.code).toContain('"$limit"');
    expect(translate(mongo, "mongodb-aggregation", "mongodb-aggregation").code)
      .toContain("$match");
  });
});

describe("esoteric added by megacook A", () => {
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

  test("print string crosses python -> piet", () => {
    const r = translate('print("Hi")\n', "python", "piet");
    expect(r.code.length).toBeGreaterThan(0);
    expect(translate(r.code, "piet", "python").code).toContain("72");
  });
});

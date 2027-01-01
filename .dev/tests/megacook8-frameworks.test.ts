// MEGACOOK8 frameworks: +22 members in existing categories
// (frontend inferno/stencil, backend litestar/sanic/sinatra/symfony,
// orm bookshelf/ponyorm, build rolldown/farm/tsup, validation
// superstruct/classvalidator/typia, dates spacetime/jsjoda/chrono,
// query vuequery/sveltequery/relay, utility es-toolkit/remeda) and
// 8 new categories markdown/idgen/jwt/featureflags/terminalui/ml/
// cron/csv (+48 base, +240 pairs). Total +70 base, +786 pairs:
// 364/3370/48 categories -> 434/4156/56 (megacook9: 498/4552/64). Every concept in the new
// tables carries a T1/T2 note, asserted per derived pair; identity
// aliases are same spelling, not T0 equivalence. Alias-collision
// check: new members introduce no many-to-one source collapse; the
// +75 inventory entries are pre-existing synonyms (date-fns
// addDays/addMonths/..., diesel establish variants, flask route)
// landing on new targets. validateFrameworkRegistry() gained the
// coverage-accounting invariants (base categorised, pair derived,
// single primary import target, member alias-collision re-check).
// Run: bun test tests/megacook8-frameworks.test.ts
import { describe, expect, test } from "bun:test";
import {
  FRAMEWORK_GROUPS, definePair, frameworkAliasCollisions,
  frameworkPairCoverage, getAliasMap, getFramework, listFrameworks,
  translateFramework, validateFrameworkRegistry,
} from "../../packages/kernel/src/index";

const unmapped = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias-unmapped")
    .map((e) => e.message.split(" ")[0]);
const notes = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/note").map((e) => e.message);

const NEW_CATEGORIES = [
  "markdown", "idgen", "jwt", "featureflags", "terminalui", "ml",
  "cron", "csv",
] as const;
const NEW_MEMBERS = [
  "inferno", "stencil", "litestar", "sanic", "sinatra", "symfony",
  "bookshelf", "ponyorm", "rolldown", "farm", "tsup", "superstruct",
  "classvalidator", "typia", "spacetime", "jsjoda", "chrono",
  "vuequery", "sveltequery", "relay", "estoolkit", "remeda",
  ...NEW_CATEGORIES.flatMap((c) => FRAMEWORK_GROUPS[c]!),
];

describe("megacook8 registry", () => {
  test("498 base + 4552 pairs = 5050 (was 364/3370); coverage generated", () => {
    const cov = frameworkPairCoverage();
    expect(cov.base).toBe(498); // was 434 before megacook9
    expect(cov.pairs).toBe(4552); // was 4156 before megacook9
    expect(cov.base + cov.pairs).toBe(listFrameworks().length);
    expect(cov.derivedPairs).toBe(4554); // + cypress<->playwright x2
    expect(cov.overlaps).toEqual([
      { pair: "cypress->playwright", categories: ["e2e", "testing"] },
      { pair: "playwright->cypress", categories: ["e2e", "testing"] },
    ]);
    expect(cov.derivedPairs - cov.pairs).toBe(cov.overlaps.length);
    expect(Object.keys(cov.categories).length).toBe(64); // was 56 before megacook9
    expect(validateFrameworkRegistry()).toEqual([]);
    // Existing categories grew; new categories are 6 members each.
    expect(cov.categories.frontend).toEqual({ members: 12, derivedPairs: 132 });
    expect(cov.categories.backend).toEqual({ members: 30, derivedPairs: 870 });
    expect(cov.categories.orm).toEqual({ members: 26, derivedPairs: 650 });
    expect(cov.categories.build).toEqual({ members: 10, derivedPairs: 90 });
    expect(cov.categories.validation).toEqual({ members: 11, derivedPairs: 110 });
    expect(cov.categories.dates).toEqual({ members: 8, derivedPairs: 56 });
    expect(cov.categories.query).toEqual({ members: 7, derivedPairs: 42 });
    expect(cov.categories.utility).toEqual({ members: 6, derivedPairs: 30 });
    for (const c of NEW_CATEGORIES)
      expect(cov.categories[c]).toEqual({ members: 6, derivedPairs: 30 });
    expect(FRAMEWORK_GROUPS.markdown).toEqual([
      "marked", "markdownit", "remark", "micromark", "showdown",
      "pythonmarkdown"]);
    expect(FRAMEWORK_GROUPS.jwt).toEqual([
      "jsonwebtoken", "jose", "pyjwt", "golangjwt", "jjwt", "firebasejwt"]);
    expect(getFramework("chrono").lang).toBe("rust");
    expect(getFramework("symfony").lang).toBe("php");
    expect(getFramework("sinatra").lang).toBe("ruby");
    expect(getFramework("quartz").lang).toBe("java");
    expect(getFramework("bubbletea").lang).toBe("go");
    expect(getFramework("scikitlearn").lang).toBe("python");
    // Cross-category pairs still have no preset, reported not faked.
    expect(getAliasMap("marked", "uuid")).toBeUndefined();
    expect(getAliasMap("jsonwebtoken", "ink")).toBeUndefined();
    expect(getAliasMap("relay", "marked")).toBeUndefined();
    expect(getAliasMap("litestar", "papaparse")).toBeUndefined();
  });

  test("every new-category pair: aliases non-empty, every alias noted T1/T2", () => {
    const members = new Set(NEW_CATEGORIES.flatMap((c) => FRAMEWORK_GROUPS[c]!));
    const pairs = listFrameworks().filter((f) => {
      if (!f.id.includes("->")) return false;
      const [from, to] = f.id.slice(3).split("->");
      return members.has(from!) && members.has(to!);
    });
    expect(pairs.length).toBe(240);
    for (const p of pairs) {
      const aliases = Object.entries(p.aliases ?? {});
      expect(aliases.length).toBeGreaterThan(0);
      for (const [name] of aliases) {
        const note = p.notes?.[name];
        expect(note, `${p.id} alias ${name} has no concept note`).toBeDefined();
        expect(note).toMatch(/^T[12] /);
      }
    }
  });

  test("alias-collision check: new members add no many-to-one source collapse", () => {
    const collisions = frameworkAliasCollisions();
    expect(collisions.length).toBe(715); // was 665 before idiom deepening 2026-12-28
    const fresh = new Set(NEW_MEMBERS);
    // No collapse originates from a new member's own concept table...
    expect(collisions.filter((c) => fresh.has(c.pair.split("->")[0])))
      .toEqual([]);
    // ...the +75 are old synonyms landing on new targets, inventoried:
    expect(collisions).toContainEqual(
      { pair: "datefns->chrono", target: "d.checked_add_signed",
        sources: ["add", "addDays", "addMonths", "addYears"] });
    expect(collisions).toContainEqual(
      { pair: "diesel->ponyorm", target: "Database",
        sources: ["MysqlConnection.establish", "PgConnection.establish",
          "SqliteConnection.establish"] });
    expect(collisions).toContainEqual(
      { pair: "flask->litestar", target: "get",
        sources: ["app.get", "app.route"] });
    for (const c of collisions) {
      const [from, to] = c.pair.split("->");
      const map = getAliasMap(from!, to!)!;
      for (const s of c.sources) expect(map[s]).toBe(c.target);
    }
  });

  test("validation rejects multi-target import rewrites (accounting invariant)", () => {
    const derived = listFrameworks().find((f) => f.id === "fw/marked->markdownit")!;
    definePair("marked", "markdownit", {},
      { marked: "markdown-it", "marked/lib": "showdown" },
      { "marked.parse": "md.render" }, { "marked.parse": "T1 fixture" });
    expect(validateFrameworkRegistry().some((i) =>
      i.includes("fw/marked->markdownit") &&
      i.includes("import rewrites target multiple imports"))).toBe(true);
    definePair("marked", "markdownit", derived.calls, derived.imports,
      derived.aliases, derived.notes);
    expect(validateFrameworkRegistry()).toEqual([]);
  });

  test("identity alias is same spelling, not T0: csv parse->parse still T1", () => {
    expect(getAliasMap("csvparse", "fastcsv")).toEqual({ parse: "parse" });
    const r = translateFramework(
      `import { parse } from "csv-parse";\nconst rows = parse(text);\n`,
      "csvparse", "fastcsv");
    expect(r.code).toContain(`from "@fast-csv/parse"`);
    expect(r.report.tier).toBe("T1"); // import rewrite is reported
    // Identity name itself is silent by design (no alias entry); the
    // pair table still carries the T1 semantics note for the concept.
    expect(r.report.entries.some((e) =>
      e.construct === "fw/alias" && e.message.includes("parse"))).toBe(false);
    const pair = listFrameworks().find((f) => f.id === "fw/csvparse->fastcsv")!;
    expect(pair.notes?.parse).toMatch(/^T1 csv parse/);
  });
});

describe("existing categories deepened", () => {
  test("frontend: inferno/stencil bridge element/component, hooks stay unmapped", () => {
    expect(getAliasMap("inferno", "react")?.createVNode).toBe("createElement");
    expect(getAliasMap("inferno", "react")?.Component).toBe("Component");
    expect(getAliasMap("stencil", "lit")?.Component).toBe("LitElement");
    expect(getAliasMap("stencil", "lit")?.State).toBe("state");
    expect(getAliasMap("stencil", "lit")?.h).toBe("html");
    // No hooks in inferno table: react useState has no inferno alias.
    expect(getAliasMap("react", "inferno")?.useState).toBeUndefined();
    const r = translateFramework(
      `import { useState } from "react";\nconst a = useState(0);\n`,
      "react", "inferno");
    expect(unmapped(r)).toContain("useState");
  });

  test("backend: litestar/sanic/sinatra/symfony verb+json+redirect bridges", () => {
    expect(getAliasMap("litestar", "express")?.Litestar).toBe("express");
    expect(getAliasMap("litestar", "express")?.get).toBe("app.get");
    expect(getAliasMap("litestar", "express")?.Response).toBe("res.json");
    expect(getAliasMap("sanic", "fastapi")?.Sanic).toBe("FastAPI");
    expect(getAliasMap("sanic", "fastapi")?.json).toBeUndefined(); // fastapi has no json concept
    expect(getAliasMap("sinatra", "rails")?.get).toBe("get");
    expect(getAliasMap("sinatra", "rails")?.redirect).toBe("redirect_to");
    expect(getAliasMap("symfony", "django")?.JsonResponse).toBe("JsonResponse");
    expect(getAliasMap("symfony", "django")?.Route).toBe("path");
    // Symfony has no verb decorators: express app.get stays unmapped.
    expect(getAliasMap("express", "symfony")?.["app.get"]).toBeUndefined();
  });

  test("orm: bookshelf/ponyorm transaction+base bridges", () => {
    expect(getAliasMap("bookshelf", "sequelize")?.["bookshelf.transaction"])
      .toBe("sequelize.transaction");
    expect(getAliasMap("bookshelf", "sequelize")?.hasMany).toBe("hasMany");
    expect(getAliasMap("ponyorm", "sqlalchemy")?.db_session)
      .toBe("session.begin");
    expect(getAliasMap("ponyorm", "djangoorm")?.["db.Entity"])
      .toBe("models.Model");
  });

  test("validation: superstruct builders, classvalidator/typia validate-only", () => {
    expect(getAliasMap("superstruct", "zod")?.string).toBe("z.string");
    expect(getAliasMap("superstruct", "zod")?.assert).toBe("schema.parse");
    expect(getAliasMap("superstruct", "zod")?.is).toBe("schema.safeParse");
    // Decorator/compile-time models: no builder names bridge.
    expect(getAliasMap("classvalidator", "zod")).toEqual({
      validate: "schema.parse", ValidationError: "ZodError" });
    expect(getAliasMap("typia", "zod")?.validate).toBe("schema.parse");
    expect(getAliasMap("typia", "zod")?.is).toBe("schema.safeParse");
    const r = translateFramework(
      `import { IsString, validate } from "class-validator";\nconst ok = validate(obj);\n`,
      "classvalidator", "zod");
    expect(unmapped(r)).toContain("IsString");
    expect(notes(r).some((n) => n.startsWith("T2 decorator validation")))
      .toBe(true);
  });

  test("dates/query/utility/build: new members bridge shared concepts", () => {
    expect(getAliasMap("spacetime", "luxon")?.spacetime)
      .toBe("DateTime.fromISO");
    expect(getAliasMap("spacetime", "luxon")?.["d.goto"]).toBe("d.setZone");
    expect(getAliasMap("chrono", "datefns")?.["d.checked_add_signed"])
      .toBe("add");
    expect(getAliasMap("jsjoda", "moment")?.["LocalDateTime.parse"])
      .toBe("moment");
    expect(getAliasMap("vuequery", "reactquery")?.useQuery).toBe("useQuery");
    expect(getAliasMap("sveltequery", "reactquery")?.createQuery)
      .toBe("useQuery");
    expect(getAliasMap("relay", "reactquery")?.useLazyLoadQuery)
      .toBe("useQuery");
    expect(getAliasMap("relay", "apollo")?.graphql).toBe("gql");
    expect(getAliasMap("estoolkit", "lodash")?.cloneDeep).toBe("_.cloneDeep");
    expect(getAliasMap("remeda", "ramda")?.unique).toBe("uniq");
    expect(getAliasMap("remeda", "ramda")?.prop).toBe("prop");
    expect(getAliasMap("rolldown", "vite")?.rolldown).toBe("build");
    expect(getAliasMap("farm", "vite")?.defineConfig).toBe("defineConfig");
    expect(getAliasMap("tsup", "webpack")?.defineConfig).toBe("Configuration");
  });
});

describe("new categories", () => {
  test("markdown: marked -> markdown-it render renames, namespace unmapped", () => {
    const r = translateFramework(
      `import { marked } from "marked";\nconst html = marked.parse("# hi");\n`,
      "marked", "markdownit");
    expect(r.code).toContain(`from "markdown-it"`);
    expect(r.code).toContain(`md.render("# hi")`);
    expect(unmapped(r)).toEqual(["marked"]);
    expect(notes(r).some((n) => n.startsWith("T1 markdown render"))).toBe(true);
    expect(getAliasMap("remark", "marked")?.["processor.stringify"])
      .toBe("marked.parse");
    expect(getAliasMap("pythonmarkdown", "showdown")?.["markdown.markdown"])
      .toBe("converter.makeHtml");
  });

  test("idgen: uuid v4 -> nanoid, format change is T1 not silent", () => {
    const r = translateFramework(
      `import { v4 } from "uuid";\nconst id = v4();\n`, "uuid", "nanoid");
    expect(r.code).toContain(`import { nanoid } from "nanoid"`);
    expect(r.code).toContain("nanoid()");
    expect(r.report.tier).toBe("T1");
    expect(notes(r).some((n) => n.startsWith("T1 id generate"))).toBe(true);
    expect(getAliasMap("ulid", "cuid2")?.ulid).toBe("createId");
    expect(getAliasMap("ksuid", "shortuuid")?.["KSUID.randomSync"]).toBe("uuid");
  });

  test("jwt: sign/verify bridge with T2/T1 security notes, decode stays apart", () => {
    const r = translateFramework(
      `import { sign, verify } from "jsonwebtoken";\nconst t = sign(payload, secret);\nconst d = verify(t, secret);\n`,
      "jsonwebtoken", "jose");
    expect(r.code).toContain(`from "jose"`);
    expect(r.code).toContain("SignJWT(payload, secret)");
    expect(r.code).toContain("jwtVerify(t, secret)");
    expect(notes(r).some((n) => n.startsWith("T2 jwt sign"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T1 jwt verify"))).toBe(true);
    // PyJWT decode() verifies: it maps to verify, never to decode.
    const py = translateFramework(
      `import jwt\nt = jwt.encode(payload, secret)\nd = jwt.decode(t, secret)\n`,
      "pyjwt", "jsonwebtoken");
    expect(py.code).toContain("sign(payload, secret)");
    expect(py.code).toContain("verify(t, secret)");
    expect(getAliasMap("pyjwt", "jsonwebtoken")?.["jwt.decode"]).toBe("verify");
    expect(getAliasMap("golangjwt", "firebasejwt")?.["token.SignedString"])
      .toBe("JWT.encode");
  });

  test("featureflags: evaluate/client bridge, context shape T1", () => {
    expect(getAliasMap("launchdarkly", "openfeature")?.init)
      .toBe("OpenFeature.getClient");
    expect(getAliasMap("launchdarkly", "openfeature")?.["client.variation"])
      .toBe("client.getBooleanValue");
    expect(getAliasMap("unleash", "growthbook")?.["unleash.isEnabled"])
      .toBe("gb.evalFeature");
    expect(getAliasMap("splitio", "configcat")?.["client.getTreatment"])
      .toBe("client.getValueAsync");
  });

  test("terminalui: ink -> blessed run renames, Box import unmapped (dotted target)", () => {
    const r = translateFramework(
      `import { render, Box } from "ink";\nrender(app);\n`, "ink", "blessed");
    expect(r.code).toContain("screen.render(app)");
    expect(unmapped(r)).toContain("Box");
    expect(notes(r).some((n) => n.startsWith("T2 tui run"))).toBe(true);
    expect(getAliasMap("bubbletea", "tview")?.["program.Run"]).toBe("app.Run");
    expect(getAliasMap("ratatui", "textual")?.["terminal.draw"]).toBe("app.run");
  });

  test("ml: estimator fit/predict bridge, pytorch model-only", () => {
    expect(getAliasMap("scikitlearn", "xgboost")?.["model.fit"])
      .toBe("model.fit");
    expect(getAliasMap("keras", "tensorflow")?.Sequential).toBe("Sequential");
    // No fit/predict in pytorch table: only the model base bridges.
    expect(getAliasMap("scikitlearn", "pytorch"))
      .toEqual({ BaseEstimator: "nn.Module" });
    expect(getAliasMap("lightgbm", "xgboost")?.LGBMClassifier)
      .toBe("XGBClassifier");
  });

  test("cron: schedule bridges with T2 dialect note", () => {
    expect(getAliasMap("nodecron", "apscheduler")?.["cron.schedule"])
      .toBe("scheduler.add_job");
    expect(getAliasMap("robfigcron", "quartz")?.["c.AddFunc"])
      .toBe("scheduler.scheduleJob");
    const r = translateFramework(
      `import cron from "node-cron";\ncron.schedule("0 9 * * *", job);\n`,
      "nodecron", "croner");
    expect(r.code).toContain("Cron(");
    expect(notes(r).some((n) => n.startsWith("T2 cron schedule"))).toBe(true);
  });

  test("csv: papaparse -> d3-dsv parse/format rename, Papa namespace unmapped", () => {
    const r = translateFramework(
      `import Papa from "papaparse";\nconst rows = Papa.parse(text);\nconst out = Papa.unparse(rows);\n`,
      "papaparse", "d3dsv");
    expect(r.code).toContain(`from "d3-dsv"`);
    expect(r.code).toContain("csvParse(text)");
    expect(r.code).toContain("csvFormat(rows)");
    expect(unmapped(r)).toEqual(["Papa"]);
    expect(getAliasMap("pycsv", "encodingcsv")?.["csv.reader"])
      .toBe("csv.NewReader");
  });
});

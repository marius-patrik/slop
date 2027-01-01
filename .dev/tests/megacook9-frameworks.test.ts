// MEGACOOK9 frameworks: +16 members in existing categories
// (e2e webdriverio/testcafe, css-preprocessor postcss/lightningcss,
// mobile nativescript/capacitor, data danfojs/arquero, css-in-js
// vanillaextract/linaria, analytics plausible/fathom, errortracking
// appsignal/newrelic, image skimage/opencv) and 8 new categories
// graphql/dbdriver/mocking/di/rpc/serialization/compression/decimal
// (+48 base, +240 pairs). Total +64 base, +396 pairs:
// 434/4156/56 categories -> 498/4552/64. Every concept in the new
// tables carries a T1/T2 note, asserted per derived pair; identity
// aliases are same spelling, not T0 equivalence (msgpack->cborx
// encode, decimaljs->pydecimal Decimal). Alias-collision check: new
// members introduce no many-to-one source collapse; the +13
// inventory entries are pre-existing synonyms (flutter app/button,
// jimp write/writeAsync, sass/stylus compile, rollbar error/critical,
// compose TextField, reactnative list) landing on new targets.
// validateFrameworkRegistry() must stay empty: no collisions, every
// pair alias+notes bearing, coverage accounting exact.
// Run: bun test tests/megacook9-frameworks.test.ts
import { describe, expect, test } from "bun:test";
import {
  FRAMEWORK_GROUPS, frameworkAliasCollisions, frameworkPairCoverage,
  getAliasMap, getFramework, listFrameworks, translateFramework,
  validateFrameworkRegistry,
} from "../../packages/kernel/src/index";

const unmapped = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias-unmapped")
    .map((e) => e.message.split(" ")[0]);
const notes = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/note").map((e) => e.message);

const NEW_CATEGORIES = [
  "graphql", "dbdriver", "mocking", "di", "rpc", "serialization",
  "compression", "decimal",
] as const;
const DEEPENED = [
  "webdriverio", "testcafe", "postcss", "lightningcss", "nativescript",
  "capacitor", "danfojs", "arquero", "vanillaextract", "linaria",
  "plausible", "fathom", "appsignal", "newrelic", "skimage", "opencv",
];
const NEW_MEMBERS = [
  ...DEEPENED,
  ...NEW_CATEGORIES.flatMap((c) => FRAMEWORK_GROUPS[c]!),
];

describe("megacook9 registry", () => {
  test("498 base + 4552 pairs = 5050 (was 434/4156); coverage generated", () => {
    const cov = frameworkPairCoverage();
    expect(cov.base).toBe(498); // +64
    expect(cov.pairs).toBe(4552); // +396
    expect(cov.base + cov.pairs).toBe(listFrameworks().length);
    expect(cov.derivedPairs).toBe(4554); // + cypress<->playwright x2
    expect(cov.overlaps).toEqual([
      { pair: "cypress->playwright", categories: ["e2e", "testing"] },
      { pair: "playwright->cypress", categories: ["e2e", "testing"] },
    ]);
    expect(cov.derivedPairs - cov.pairs).toBe(cov.overlaps.length);
    expect(Object.keys(cov.categories).length).toBe(64); // was 56
    expect(validateFrameworkRegistry()).toEqual([]);
    // Deepened categories grew by 2; new categories are 6 members each.
    expect(cov.categories.e2e).toEqual({ members: 6, derivedPairs: 30 });
    expect(cov.categories["css-preprocessor"])
      .toEqual({ members: 5, derivedPairs: 20 });
    expect(cov.categories.mobile).toEqual({ members: 7, derivedPairs: 42 });
    expect(cov.categories.data).toEqual({ members: 6, derivedPairs: 30 });
    expect(cov.categories["css-in-js"]).toEqual({ members: 6, derivedPairs: 30 });
    expect(cov.categories.analytics).toEqual({ members: 7, derivedPairs: 42 });
    expect(cov.categories.errortracking).toEqual({ members: 7, derivedPairs: 42 });
    expect(cov.categories.image).toEqual({ members: 7, derivedPairs: 42 });
    for (const c of NEW_CATEGORIES)
      expect(cov.categories[c]).toEqual({ members: 6, derivedPairs: 30 });
    expect(FRAMEWORK_GROUPS.graphql).toEqual([
      "graphqljs", "apolloserver", "yogagraphql", "mercurius",
      "strawberry", "ariadne"]);
    expect(FRAMEWORK_GROUPS.decimal).toEqual([
      "decimaljs", "bignumberjs", "bigjs", "dinero", "currencyjs",
      "pydecimal"]);
    expect(getFramework("strawberry").lang).toBe("python");
    expect(getFramework("rusqlite").lang).toBe("rust");
    expect(getFramework("guice").lang).toBe("java");
    expect(getFramework("gomock").lang).toBe("go");
    expect(getFramework("phpdi").lang).toBe("php");
    expect(getFramework("opencv").lang).toBe("python");
    // Cross-category pairs still have no preset, reported not faked.
    expect(getAliasMap("graphqljs", "sinon")).toBeUndefined();
    expect(getAliasMap("pg", "trpc")).toBeUndefined();
    expect(getAliasMap("msgpack", "pako")).toBeUndefined();
    expect(getAliasMap("decimaljs", "marked")).toBeUndefined();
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
    // ...the +13 are old synonyms landing on new targets, inventoried:
    expect(collisions).toContainEqual(
      { pair: "flutter->nativescript", target: "Button",
        sources: ["ElevatedButton", "OutlinedButton", "TextButton"] });
    expect(collisions).toContainEqual(
      { pair: "sass->postcss", target: "postcss",
        sources: ["compile", "compileString"] });
    expect(collisions).toContainEqual(
      { pair: "rollbar->newrelic", target: "newrelic.noticeError",
        sources: ["rollbar.critical", "rollbar.error"] });
    for (const c of collisions) {
      const [from, to] = c.pair.split("->");
      const map = getAliasMap(from!, to!)!;
      for (const s of c.sources) expect(map[s]).toBe(c.target);
    }
  });

  test("identity alias is same spelling, not T0: msgpack encode->encode still T1", () => {
    expect(getAliasMap("msgpack", "cborx")?.encode).toBe("encode");
    const r = translateFramework(
      `import { encode, decode } from "@msgpack/msgpack";\nconst bytes = encode(obj);\n`,
      "msgpack", "cborx");
    expect(r.code).toContain(`from "cbor-x"`);
    expect(r.report.tier).toBe("T1"); // import rewrite is reported
    const pair = listFrameworks().find((f) => f.id === "fw/msgpack->cborx")!;
    expect(pair.notes?.encode).toMatch(/^T1 serialization encode/);
    // Decimal identity across JS/Python is likewise only same spelling.
    expect(getAliasMap("decimaljs", "pydecimal"))
      .toEqual({ Decimal: "Decimal", "d.sqrt": "d.sqrt" });
  });
});

describe("existing categories deepened", () => {
  test("e2e/css-preprocessor: webdriverio/testcafe, postcss/lightningcss", () => {
    expect(getAliasMap("webdriverio", "playwright")?.["browser.url"])
      .toBe("page.goto");
    expect(getAliasMap("webdriverio", "playwright")?.$).toBe("page.locator");
    expect(getAliasMap("testcafe", "cypress")?.["t.navigateTo"]).toBe("cy.visit");
    expect(getAliasMap("testcafe", "cypress")?.Selector).toBe("cy.get");
    expect(getAliasMap("postcss", "sass")?.postcss).toBe("compileString");
    expect(getAliasMap("lightningcss", "less")?.transform).toBe("less.render");
    // PostCSS plugin API has no preprocessor counterpart.
    expect(getAliasMap("postcss", "sass")?.plugin).toBeUndefined();
  });

  test("mobile/data/css-in-js: nativescript/capacitor, danfo/arquero, vanilla/linaria", () => {
    expect(getAliasMap("nativescript", "reactnative")?.Label).toBe("Text");
    expect(getAliasMap("nativescript", "flutter")?.ListView).toBe("ListView");
    // Capacitor is a bridge, not a widget toolkit: no view/text names.
    expect(getAliasMap("capacitor", "reactnative")?.Capacitor)
      .toBe("AppRegistry");
    expect(getAliasMap("reactnative", "capacitor")?.View).toBeUndefined();
    expect(getAliasMap("danfojs", "arquero")?.DataFrame).toBe("table");
    expect(getAliasMap("danfojs", "pandas")?.readCSV).toBe("read_csv");
    expect(getAliasMap("arquero", "polars")?.loadCSV).toBe("read_csv");
    expect(getAliasMap("vanillaextract", "emotion")?.style).toBe("css");
    expect(getAliasMap("vanillaextract", "emotion")?.globalStyle).toBe("Global");
    expect(getAliasMap("linaria", "styledcomponents")?.styled).toBe("styled");
  });

  test("analytics/errortracking/image: plausible/fathom, appsignal/newrelic, skimage/opencv", () => {
    expect(getAliasMap("plausible", "fathom")?.track).toBe("trackEvent");
    expect(getAliasMap("fathom", "plausible")?.load).toBe("init");
    expect(getAliasMap("appsignal", "sentry")?.["appsignal.sendError"])
      .toBe("Sentry.captureException");
    expect(getAliasMap("newrelic", "bugsnag")?.["newrelic.noticeError"])
      .toBe("Bugsnag.notify");
    expect(getAliasMap("opencv", "pillow")?.["cv2.imread"]).toBe("Image.open");
    expect(getAliasMap("skimage", "opencv")?.["io.imread"]).toBe("cv2.imread");
    expect(getAliasMap("skimage", "opencv")?.["filters.threshold_otsu"])
      .toBe("cv2.threshold");
  });
});

describe("new categories", () => {
  test("graphql: entry bridges T2, buildSchema stays unmapped vs apollo", () => {
    const r = translateFramework(
      `import { buildSchema, graphql } from "graphql";\nconst schema = buildSchema(sdl);\n`,
      "graphqljs", "apolloserver");
    expect(r.code).toContain(`from "@apollo/server"`);
    expect(r.code).toContain("ApolloServer");
    expect(unmapped(r)).toContain("buildSchema");
    expect(notes(r).some((n) => n.startsWith("T2 graphql entry"))).toBe(true);
    expect(getAliasMap("strawberry", "ariadne")?.["strawberry.Schema"])
      .toBe("make_executable_schema");
    expect(getAliasMap("graphqljs", "strawberry")?.execute)
      .toBe("schema.execute_sync");
  });

  test("dbdriver: pg -> mongodb entry/connect only, SQL query not faked", () => {
    const r = translateFramework(
      `import { Pool } from "pg";\nconst pool = new Pool();\n`,
      "pg", "mongodb");
    expect(r.code).toContain(`from "mongodb"`);
    expect(r.code).toContain("MongoClient");
    expect(notes(r).some((n) => n.startsWith("T2 db driver entry"))).toBe(true);
    // Document find/insert have no SQL counterpart.
    expect(getAliasMap("mongodb", "pg")?.["collection.find"]).toBeUndefined();
    expect(getAliasMap("bettersqlite3", "rusqlite")?.["db.transaction"])
      .toBe("conn.transaction");
    expect(getAliasMap("psycopg", "mysql2")?.["conn.execute"])
      .toBe("pool.execute");
  });

  test("mocking: sinon stub unmapped vs msw (HTTP interception is not a stub)", () => {
    const r = translateFramework(
      `import { stub } from "sinon";\nconst s = stub(obj, "m");\n`,
      "sinon", "msw");
    expect(unmapped(r)).toContain("stub");
    expect(notes(r).some((n) => n.startsWith("T1 mock stub"))).toBe(true);
    expect(getAliasMap("msw", "nock")?.setupServer).toBe("nock");
    expect(getAliasMap("mockito", "unittestmock")?.["Mockito.mock"]).toBe("Mock");
    expect(getAliasMap("gomock", "mockito")?.["gomock.Any"])
      .toBe("ArgumentMatchers.any");
  });

  test("di/rpc: container and entry bridges carry T2 notes", () => {
    expect(getAliasMap("inversify", "guice")?.Container)
      .toBe("Guice.createInjector");
    expect(getAliasMap("inversify", "guice")?.["container.get"])
      .toBe("injector.getInstance");
    expect(getAliasMap("awilix", "tsyringe")?.["container.resolve"])
      .toBe("container.resolve");
    expect(getAliasMap("dependencyinjector", "phpdi")?.["providers.Singleton"])
      .toBeUndefined(); // php-di has no singleton concept here
    expect(getAliasMap("trpc", "grpcjs")?.initTRPC).toBe("Server");
    expect(getAliasMap("connectrpc", "trpc")?.createClient).toBe("initTRPC");
    expect(getAliasMap("grpcio", "grpcjs")?.["grpc.server"]).toBe("Server");
    const pair = listFrameworks().find((f) => f.id === "fw/trpc->grpcjs")!;
    expect(pair.notes?.initTRPC).toMatch(/^T2 rpc entry/);
  });

  test("serialization/compression: wire/format change is never silent", () => {
    expect(getAliasMap("flatbuffers", "msgpack")).toEqual({ Builder: "ExtensionCodec" });
    expect(getAliasMap("avrojs", "protobufjs")?.["type.toBuffer"])
      .toBe("message.encode");
    expect(getAliasMap("bson", "msgpack")?.serialize).toBe("encode");
    const r = translateFramework(
      `import { compress } from "lz-string";\nconst out = compress(text);\n`,
      "lzstring", "nodezlib");
    expect(r.code).toContain("gzipSync(text)");
    expect(r.report.tier).toBe("T1");
    expect(notes(r).some((n) => n.startsWith("T1 compression compress")))
      .toBe(true);
    expect(getAliasMap("pako", "fflate")?.deflate).toBe("gzipSync");
    expect(getAliasMap("flate2", "zlibpy")?.GzEncoder).toBe("zlib.compress");
  });

  test("decimal: money vs arbitrary-precision bridges are T2 at entry", () => {
    expect(getAliasMap("dinero", "currencyjs")?.dinero).toBe("currency");
    expect(getAliasMap("dinero", "currencyjs")?.add).toBe("c.add");
    // Allocation/distribute are money-specific, unmapped vs decimals.
    expect(getAliasMap("dinero", "decimaljs")?.allocate).toBeUndefined();
    expect(getAliasMap("bignumberjs", "bigjs")?.["n.multipliedBy"])
      .toBe("n.times");
    const pair = listFrameworks().find((f) => f.id === "fw/dinero->decimaljs")!;
    expect(pair.notes?.dinero).toMatch(/^T2 decimal entry/);
  });
});

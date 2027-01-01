// Track E regression tests: markup/proof/query/data/schema/template.
// Exact output + named loss constructs; no silent drops.
import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/index";

const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);
const tiers = (r: { report: { entries: { tier: string }[] } }) =>
  r.report.entries.map((e) => e.tier);

describe("proof presets", () => {
  test("Lean lambda argument does not hang and emits a lambda", () => {
    const r = translate("def ys := xs.map (fun x => x + 1)", "lean", "python");
    expect(r.code).toBe("ys = xs.map(lambda x: (x + 1))\n");
  });

  test("Lean expression-position if/let lower exactly", () => {
    expect(translate(
      "def f (x : Int) : Int := if x > 0 then x else 0", "lean", "python").code)
      .toBe("def f(x: int) -> int:\n  if (x > 0):\n    return x\n  else:\n    return 0\n");
    expect(translate(
      "def f (x : Int) : Int := let y := x + 1 in y * 2", "lean", "python").code)
      .toBe("def f(x: int) -> int:\n  y = (x + 1)\n  return (y * 2)\n");
  });

  test("Agda zero/suc equations keep both branches", () => {
    const r = translate(
      "add : Nat -> Nat -> Nat\nadd zero n = n\nadd (suc m) n = suc (add m n)",
      "agda", "python");
    expect(r.code).toBe(
      "def add(p0: int, n: int) -> int:\n" +
      "  if (p0 == 0):\n    return n\n" +
      "  else:\n    m = (p0 - 1)\n    return (add(m, n) + 1)\n");
    expect(constructs(r)).toContain("agda/nat");
  });

  test("Idris Z/S and Coq S match lower to predecessor branches", () => {
    expect(translate("pred : Nat -> Nat\npred Z = Z\npred (S n) = n",
      "idris", "python").code).toBe(
      "def pred(p0: int) -> int:\n  if (p0 == 0):\n    return 0\n" +
      "  else:\n    n = (p0 - 1)\n    return n\n");
    expect(translate(
      "Definition pred (n : nat) : nat := match n with | 0 => 0 | S m => m end.",
      "coq", "python").code).toBe(
      "def pred(n: int) -> int:\n  if (n == 0):\n    return 0\n" +
      "  else:\n    m = (n - 1)\n    return m\n");
  });

  test("Lean list/option matches keep exhaustive branches", () => {
    expect(translate(
      "def headOr (xs : List Int) : Int := match xs with | [] => 0 | x :: _ => x",
      "lean", "python").code).toBe(
      "def headOr(xs: list[int]) -> int:\n  if (len(xs) == 0):\n    return 0\n" +
      "  else:\n    x = xs[0]\n    return x\n");
    expect(translate(
      "def getOr (o : Option Int) : Int := match o with | none => 0 | some x => x",
      "lean", "python").code).toBe(
      "def getOr(o: Optional[int]) -> int:\n  if (o == None):\n    return 0\n" +
      "  else:\n    x = o\n    return x\n");
  });

  test("Lean equation-style def and where helpers lift", () => {
    expect(translate("def f : Nat -> Nat\n  | 0 => 1\n  | n + 1 => n",
      "lean", "python").code).toBe(
      "def f(p0: int) -> int:\n  if (p0 == 0):\n    return 1\n" +
      "  else:\n    n = (p0 - 1)\n    return n\n");
    const r = translate(
      "def f (x : Int) : Int := g x + h x\nwhere\n" +
      "  g (y : Int) : Int := y * 2\n  h (y : Int) : Int := y + 1",
      "lean", "python");
    expect(r.code).toBe(
      "def g(y: int) -> int:\n  return (y * 2)\n\n" +
      "def h(y: int) -> int:\n  return (y + 1)\n\n" +
      "def f(x: int) -> int:\n  return (g(x) + h(x))\n");
    expect(constructs(r).filter((c) => c === "lean/where")).toHaveLength(2);
  });
});

describe("SQL/query presets", () => {
  test("join type, aliases, schema, aggregate and null ordering round-trip", () => {
    const r = translate(
      "SELECT u.name, COUNT(*) AS c FROM public.users u " +
      "LEFT JOIN orders o ON o.user_id = u.id GROUP BY u.name " +
      "HAVING COUNT(*) > 2 ORDER BY c DESC NULLS LAST LIMIT 5 OFFSET 10;",
      "sql", "sql");
    expect(r.code).toBe(
      "SELECT u.name, COUNT(*) AS c FROM public.users AS u " +
      "LEFT JOIN orders AS o ON (o.user_id = u.id) GROUP BY u.name " +
      "HAVING (COUNT(*) > 2) ORDER BY c DESC NULLS LAST LIMIT 5 OFFSET 10;\n");
    expect(r.report.entries).toEqual([]);
  });

  test("right/full/cross and comma joins are not flattened silently", () => {
    const r = translate(
      "SELECT * FROM a RIGHT JOIN b ON a.id = b.id " +
      "FULL OUTER JOIN c ON b.id = c.id CROSS JOIN d, e;", "sql", "sql");
    expect(r.code).toBe(
      "SELECT * FROM a RIGHT JOIN b ON (a.id = b.id) " +
      "FULL OUTER JOIN c ON (b.id = c.id) CROSS JOIN d CROSS JOIN e;\n");
    expect(r.report.entries).toEqual([]);
  });

  test("aggregate DISTINCT/FILTER, LIKE ESCAPE, ILIKE and ROLLUP round-trip", () => {
    expect(translate(
      "SELECT COUNT(DISTINCT dept), SUM(salary) FILTER (WHERE salary > 0) FROM emp;",
      "sql", "sql").code).toBe(
      "SELECT COUNT(DISTINCT dept), SUM(salary) FILTER (WHERE (salary > 0)) FROM emp;\n");
    expect(translate(
      "SELECT * FROM t WHERE name ILIKE 'a%' AND code LIKE 'x!_%' ESCAPE '!';",
      "sql", "sql").code).toBe(
      "SELECT * FROM t WHERE ((name ILIKE 'a%') AND (code LIKE 'x!_%' ESCAPE '!'));\n");
    expect(translate("SELECT dept, COUNT(*) FROM emp GROUP BY ROLLUP (dept);",
      "sql", "sql").code).toBe(
      "SELECT dept, COUNT(*) FROM emp GROUP BY ROLLUP(dept);\n");
    expect(translate("SELECT * FROM a JOIN b USING (id);", "sql", "sql").code)
      .toBe("SELECT * FROM a JOIN b USING (id);\n");
  });

  test("IS DISTINCT FROM bridges with named T1, never silent", () => {
    const r = translate(
      "SELECT * FROM t WHERE a IS DISTINCT FROM b AND c IS NOT DISTINCT FROM d;",
      "sql", "sql");
    expect(r.code).toBe("SELECT * FROM t WHERE ((a <> b) AND (c = d));\n");
    expect(constructs(r)).toEqual(["sql/is-distinct", "sql/is-distinct"]);
    expect(tiers(r)).toEqual(["T1", "T1"]);
  });

  test("quoted identifiers and doubled-quote strings survive", () => {
    const quoted = translate('SELECT "user name" FROM "my table";', "sql", "sql");
    expect(quoted.code).toBe('SELECT "user name" FROM "my table";\n');
    expect(constructs(quoted)).toEqual(["sql/quoted-ident"]);
    const str = translate("SELECT * FROM t WHERE note = 'it''s';", "sql", "sql");
    expect(str.code).toBe("SELECT * FROM t WHERE (note = 'it''s');\n");
    expect(str.report.entries).toEqual([]);
  });

  test("qualified INSERT/UPDATE/DELETE preserve schema and aliases", () => {
    expect(translate(
      "INSERT INTO public.users (id, name) VALUES (1, 'Ada');", "sql", "sql").code)
      .toBe("INSERT INTO public.users (id, name) VALUES (1, 'Ada');\n");
    expect(translate(
      "UPDATE public.users u SET u.name = 'Ada' WHERE u.id = 1;", "sql", "sql").code)
      .toBe("UPDATE public.users AS u SET u.name = 'Ada' WHERE (u.id = 1);\n");
    expect(translate("DELETE FROM public.users u WHERE u.id = 1;", "sql", "sql").code)
      .toBe("DELETE FROM public.users AS u WHERE (u.id = 1);\n");
  });
});

describe("markup presets", () => {
  test("Markdown entities decode in text but not code spans", () => {
    const r = translate("Fish &amp; Chips &copy; 2026 &lt;tag&gt; &#233;",
      "markdown", "html");
    expect(r.code).toContain("<p>Fish &amp; Chips © 2026 &lt;tag&gt; é</p>");
    expect(r.report.entries).toEqual([]);
    const code = translate("Use `&amp;` code and &amp; text", "markdown", "html");
    expect(code.code).toContain("<p>Use <code>&amp;amp;</code> code and &amp; text</p>");
  });

  test("HTML attributes with no Doc IR form are named T1 drops", () => {
    const list = translate(
      '<ol start="3" type="A" reversed><li value="5">x</li></ol>',
      "html", "markdown");
    expect(list.code).toBe("3. x\n");
    expect(constructs(list)).toEqual(["html/attrs", "html/attrs"]);
    const link = translate(
      '<a href="https://e.com" title="T" target="_blank" rel="noopener">x</a> ' +
      '<img src="a.png" alt="A" width="10">', "html", "markdown");
    expect(link.code).toBe('[x](https://e.com "T")![A](a.png)\n');
    expect(constructs(link)).toEqual(["html/attrs", "html/attrs"]);
  });

  test("LaTeX long commands are not shadowed by short prefixes", () => {
    const r = translate(
      String.raw`\textcolor{red}{warning} and \textsuperscript{2} and {\bf bold}`,
      "latex", "markdown");
    expect(r.code).toBe("warning and 2 and { bold}\n");
    expect(constructs(r)).toEqual([
      "latex/textcolor", "latex/textsuperscript", "latex/bf",
    ]);
    const star = translate("\\section*{Intro}\nText.", "latex", "markdown");
    expect(star.code).toBe("# Intro\n\nText.\n");
    expect(constructs(star)).toEqual(["latex/section-star"]);
  });

  test("Typst enum start is preserved; numbering is named T1", () => {
    const start = translate("#enum(start: 3)[three][four]", "typst", "markdown");
    expect(start.code).toBe("3. three\n4. four\n");
    expect(start.report.entries).toEqual([]);
    const numbering = translate('#enum(numbering: "a)")[one][two]',
      "typst", "markdown");
    expect(numbering.code).toBe("1. one\n2. two\n");
    expect(constructs(numbering)).toEqual(["typst/numbering"]);
  });

  test("JSON bigint precision and duplicate keys are named T1", () => {
    const r = translate(
      '{"id": 9007199254740993, "a": 1, "a": 2, "s": "12345678901234567890"}',
      "json", "yaml");
    expect(r.code).toBe('id: 9007199254740992\na: 2\ns: "12345678901234567890"\n');
    expect(constructs(r)).toEqual(["json/bigint", "json/duplicate-key"]);
    const safe = translate('{"ok": 9007199254740991}', "json", "yaml");
    expect(safe.code).toBe("ok: 9007199254740991\n");
    expect(safe.report.entries).toEqual([]);
  });
});

describe("template/document cross-kind", () => {
  test("document bridges to a static HTML template with T1", () => {
    const r = translate("# Hello *world*\n\n- one\n- two\n", "markdown", "jinja");
    expect(r.code).toBe(
      "<h1>Hello <em>world</em></h1>\n<ul>\n<li>one</li>\n<li>two</li>\n</ul>\n");
    expect(constructs(r)).toContain("template/doc");
  });

  test("template bridges to a document with placeholders and control comments", () => {
    const r = translate(
      "<h1>{{ title }}</h1>{% if user %}<p>Hi {{ user.name }}</p>" +
      "{% else %}<p>Anon</p>{% endif %}", "jinja", "markdown");
    expect(r.code).toBe(
      "# {{ title }}\n\n<!-- slop template: if user -->\n\nHi {{ user.name }}\n\n" +
      "<!-- slop template: else -->\n\nAnon\n\n<!-- slop template: endif -->\n");
    expect(constructs(r)).toContain("template/doc");
  });

  test("include/import scope modifiers are exact or named T1", () => {
    const only = translate("{% include 'x.html' only %}", "twig", "jinja");
    expect(only.code).toBe("{% include 'x.html' %}");
    expect(constructs(only)).toContain("jinja/include-only");

    const without = translate("{% include 'x.html' without context %}",
      "jinja", "twig");
    expect(without.code).toBe("{% include 'x.html' only %}");
    expect(constructs(without)).not.toContain("twig/include-context");

    const imported = translate(
      "{% import 'forms.html' as forms with context %}{{ forms.input('name') }}",
      "jinja", "twig");
    expect(imported.code).toBe(
      '{% import \'forms.html\' as forms %}{{ forms.input("name") }}');
    expect(constructs(imported)).toContain("twig/import-context");
  });
});

describe("data/schema presets", () => {
  test("JSON Schema constraints and optional/nullable conflation are named", () => {
    const r = translate(JSON.stringify({
      title: "User", type: "object", additionalProperties: false,
      properties: {
        id: { type: "integer", minimum: 1 },
        email: { type: "string", format: "email", pattern: "^[^@]+@" },
        nick: { type: ["string", "null"] },
      },
      required: ["id"],
    }), "json-schema", "typescript");
    expect(r.code).toBe(
      "export interface User {\n  id: number;\n" +
      "  email: string | null;\n  nick: string | null;\n}\n");
    expect(constructs(r)).toContain("json-schema/constraint");
    expect(constructs(r)).toContain("json-schema/optional");
    expect(constructs(r)).toContain("json-schema/format");
    expect(r.code).not.toContain("null | null");
  });

  test("OpenAPI info, route, summary and parameter location are named", () => {
    const r = translate(JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Pet API", version: "2.1" },
      paths: {
        "/users/{id}": {
          get: {
            operationId: "getUser", summary: "Fetch",
            parameters: [{
              name: "id", in: "path", required: true,
              schema: { type: "integer" },
            }],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: { name: { type: "string" } },
                      required: ["name"],
                    },
                  },
                },
              },
            },
          },
        },
      },
    }), "openapi", "typescript");
    expect(r.code).toBe(
      "export interface GetUserResult {\n  name: string;\n}\n\n" +
      "export function getUser(id: number): GetUserResult {\n\n}\n");
    expect(constructs(r)).toContain("openapi/info");
    expect(constructs(r)).toContain("openapi/route");
    expect(constructs(r)).toContain("openapi/summary");
    expect(constructs(r)).toContain("openapi/param-in");
  });

  test("iCalendar PRODID regeneration is named T1", () => {
    const src =
      "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//x//y//EN\r\n" +
      "BEGIN:VEVENT\r\nUID:1\r\nSUMMARY:Meet\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    const r = translate(src, "icalendar", "icalendar");
    expect(r.code).toBe(
      "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" +
      "PRODID:-//slop//markup-data//EN\r\nBEGIN:VEVENT\r\nUID:1\r\n" +
      "SUMMARY:Meet\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
    expect(constructs(r)).toEqual(["icalendar/prodid"]);
  });

  test("unsupported cross-kind data still refuses with a named T2", () => {
    const r = tryTranslate('{"a": null}', "json", "toml");
    expect("refused" in r).toBe(true);
    if ("refused" in r) {
      expect(r.report.tier).toBe("T2");
      expect(constructs(r)).toContain("toml/null");
    }
  });
});

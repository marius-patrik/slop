// Code -> template code-embed lowering (megacook5 track A).
// Corpus top refusal was template/fn (code decl -> 21 template targets).
// Contract: embed where definable with a named T1, refuse with a named
// T2 + comment preservation where not. Never silent, never a rendering
// that computes a different value (macro result used as a number).
// Run: bun test tests/megacook5-template-fn.test.ts
import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/index";
import { CORPUS } from "../../packages/kernel/src/corpus";

const TEMPLATES = ["jinja", "twig", "nunjucks", "liquid", "mustache",
  "handlebars", "ejs", "erb", "blade", "smarty", "velocity", "freemarker",
  "razor", "thymeleaf", "xslt", "pug", "haml", "slim", "astro", "svelte",
  "vue"];
const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);
const refusedWith = (src: string, from: string, to: string,
                     construct: string) => {
  const r = tryTranslate(src, from, to);
  expect("refused" in r && r.refused, `${from}->${to}`).toBe(true);
  if ("refused" in r) expect(constructs(r)).toContain(construct);
  return r;
};

const ADD = `def add(a: int, b: int) -> int:
    return a + b

print(add(2, 3))
`;

describe("corpus refusal delta (template/fn)", () => {
  test("code corpus -> 21 templates: most embed, rest named T2", () => {
    // Before megacook5 every entry refused (189/189, template/fn|struct|try).
    let refused = 0, total = 0;
    const byConstruct = new Map<string, number>();
    for (const c of CORPUS) for (const to of TEMPLATES) {
      total++;
      const r = tryTranslate(c.source, c.from, to);
      if ("refused" in r && r.refused) {
        refused++;
        for (const e of r.report.entries)
          if (e.tier === "T2")
            byConstruct.set(e.construct,
              (byConstruct.get(e.construct) ?? 0) + 1);
      }
    }
    expect(total).toBe(483); // corpus grew 14->19 megacook7, ->23 megacook8
    expect(refused).toBeLessThan(215); // measured 204/483 megacook8 (was 165/399)
    expect(byConstruct.get("template/fn") ?? 0).toBe(0);
    expect(byConstruct.get("template/struct") ?? 0).toBe(0);
  });

  test("add-clamp-sum embeds in macro/host/function engines", () => {
    const c = CORPUS.find((x) => x.name === "add-clamp-sum")!;
    for (const to of ["jinja", "twig", "nunjucks", "smarty", "velocity",
                      "ejs", "erb", "blade", "razor", "pug", "haml", "slim",
                      "astro", "svelte", "vue", "freemarker"])
      expect("refused" in tryTranslate(c.source, c.from, to), to)
        .toBe(false);
    // no definable form / loop-assign scope / immutable variables
    refusedWith(c.source, c.from, "liquid", "liquid/fn");
    refusedWith(c.source, c.from, "mustache", "mustache/fn");
    refusedWith(c.source, c.from, "handlebars", "handlebars/fn");
    refusedWith(c.source, c.from, "thymeleaf", "thymeleaf/loop-assign");
    refusedWith(c.source, c.from, "xslt", "xslt/assign");
  });
});

describe("macro/fragment render-return engines", () => {
  test("jinja macro + namespace loop-assign + invocation output", () => {
    const r = translate(
      `def sum_to(n: int) -> int:
    total = 0
    for i in range(1, n + 1):
        total += i
    return total

print(sum_to(10))
`, "python", "jinja");
    expect(r.code).toContain("{% macro sum_to(n) %}");
    expect(r.code).toContain("namespace(value=0)");
    expect(r.code).toContain("{% set __ns_total.value = __ns_total.value + i %}");
    expect(r.code).toContain("{{ sum_to(10) | safe }}");
    expect(constructs(r)).toContain("jinja/fn-embed");
    expect(constructs(r)).toContain("jinja/loop-assign");
  });

  test("early return in branches does not fall through (clamp)", () => {
    const r = translate(
      `def clamp(v, lo, hi):
    if v < lo:
        return lo
    elif v > hi:
        return hi
    return v
print(clamp(15, 0, 10))
`, "python", "jinja");
    expect(r.code).toContain(
      "{% if v < lo %}{{ lo | safe }}{% elif v > hi %}{{ hi | safe }}" +
      "{% else %}{{ v | safe }}{% endif %}");
  });

  test("arithmetic on macro result refuses fn-value (fib)", () => {
    const src = `def fib(n):
    if n < 2:
        return n
    return fib(n - 1) + fib(n - 2)
print(fib(10))
`;
    for (const to of ["jinja", "twig", "nunjucks", "smarty", "velocity",
                      "thymeleaf"])
      refusedWith(src, "python", to, `${to}/fn-value`);
    // value-returning engines compute it for real
    expect(translate(src, "python", "freemarker").code)
      .toContain("<#function fib n>");
    expect(translate(src, "python", "xslt").code)
      .toContain('<xsl:function name="slop:fib">');
    expect(translate(src, "python", "ejs").code)
      .toContain("function fib(n)");
  });

  test("smarty/velocity/thymeleaf invocation forms", () => {
    expect(translate(ADD, "python", "smarty").code)
      .toContain("{call name=add a=2 b=3}");
    const vel = translate(ADD, "python", "velocity");
    expect(vel.code).toContain("#macro(add $a $b)");
    expect(vel.code).toContain("#set($__slop_ret = $a + $b)");
    expect(vel.code).toContain("#add(2 3)");
    const thy = translate(ADD, "python", "thymeleaf");
    expect(thy.code).toContain('th:fragment="add(a, b)"');
    expect(thy.code).toContain("~{ :: add(2, 3)}");
  });

  test("logic-less engines comment-preserve the fn and refuse", () => {
    for (const to of ["liquid", "mustache", "handlebars"]) {
      const r = tryTranslate(ADD, "python", to, { allowLossy: true });
      expect("code" in r && r.code).toContain("fn add(a, b)");
      expect(constructs(r as never)).toContain(`${to}/fn`);
    }
  });

  test("while/try/break named per engine", () => {
    const whileSrc = "i = 0\nwhile i < 3:\n    i += 1\nprint(i)\n";
    refusedWith(whileSrc, "python", "jinja", "jinja/while");
    expect(translate(whileSrc, "python", "blade").code)
      .toContain("@while($i < 3)");
    const trySrc = `def f(a, b):
    try:
        return a // b
    except ZeroDivisionError:
        return -1
print(f(1, 0))
`;
    refusedWith(trySrc, "python", "jinja", "jinja/try");
    expect(translate(trySrc, "python", "freemarker").code)
      .toContain("<#attempt>");
    expect(translate(trySrc, "python", "xslt").code)
      .toContain("<xsl:try>");
    const breakSrc =
      "for i in range(10):\n    if i == 3:\n        break\n    print(i)\n";
    expect(translate(breakSrc, "python", "liquid").code)
      .toContain("{% break %}");
    refusedWith(
      "for i in range(10):\n    if i == 3:\n        continue\n    print(i)\n",
      "python", "jinja", "jinja/continue");
  });
});

describe("host-code engines", () => {
  const CLASS = `class Counter:
    def __init__(self, start: int):
        self.value = start
    def bump(self, by: int) -> int:
        self.value += by
        return self.value

c = Counter(10)
print(c.bump(5))
`;
  test("class embeds as host class; construction is new", () => {
    expect(translate(CLASS, "python", "ejs").code)
      .toContain("const c = new Counter(10);");
    expect(translate(CLASS, "python", "blade").code)
      .toContain("class Counter {");
    expect(translate(CLASS, "python", "blade").code)
      .toContain("new Counter(10)");
    expect(translate(CLASS, "python", "erb").code)
      .toContain("@value += by");
    expect(translate(CLASS, "python", "haml").code)
      .toContain("Counter = Class.new do");
    expect(translate(CLASS, "python", "haml").code)
      .toContain("return @value");
    expect(translate(CLASS, "python", "razor").code)
      .toContain("@functions {");
    expect(translate(CLASS, "python", "astro").code)
      .toContain("class Counter {");
    for (const to of ["jinja", "liquid", "freemarker", "xslt", "thymeleaf"])
      refusedWith(CLASS, "python", to, `${to}/class`);
  });

  test("try embeds in host code; catch type named", () => {
    const src = `def safe_div(a, b):
    try:
        return a // b
    except ZeroDivisionError:
        return -1
print(safe_div(10, 0))
`;
    const ejs = translate(src, "python", "ejs");
    expect(ejs.code).toContain("try {");
    expect(constructs(ejs)).toContain("ejs/catch-type");
    expect(translate(src, "python", "blade").code)
      .toContain("intdiv($a, $b)");
    expect(translate(src, "python", "erb").code).toContain("rescue");
  });

  test("script engines accumulate print into __slop_out", () => {
    for (const to of ["astro", "svelte", "vue"]) {
      const r = translate(ADD, "python", to);
      expect(r.code, to).toContain('let __slop_out = "";');
      expect(r.code, to).toContain("__slop_out += String(add(2, 3))");
      expect(r.code, to).toContain("function add(a, b)");
    }
    expect(translate(ADD, "python", "vue").code)
      .toContain("<template>{{ __slop_out }}</template>");
  });

  test("async: js host ok, svelte top-level call refuses, jinja refuses", () => {
    const src = `async function main() {
  console.log(await fetchDouble(21));
}
async function fetchDouble(n) { return n * 2; }
main();
`;
    expect(translate(src, "javascript", "astro").code)
      .toContain("await main();");
    refusedWith(src, "javascript", "svelte", "svelte/async-main");
    refusedWith(src, "javascript", "jinja", "jinja/async");
  });

  test("print inside host fn refuses; macro/script print embeds", () => {
    const src = "def greet(name):\n    print(name)\n\ngreet('bob')\n";
    refusedWith(src, "python", "ejs", "ejs/print-in-fn");
    expect(translate(src, "python", "jinja").code)
      .toContain("{% macro greet(name) %}{{ name }}");
    expect(translate(src, "python", "astro").code)
      .toContain("__slop_out += String(name)");
  });

  test("nested fn binds as lambda in host code", () => {
    const src = `def outer(x):
    def inner(y):
        return y * 2
    return inner(x) + 1
print(outer(21))
`;
    expect(translate(src, "python", "ejs").code)
      .toContain("const inner = (y) => {");
    refusedWith(src, "python", "jinja", "jinja/lambda");
  });
});

describe("other decls", () => {
  test("const/enum/struct/alias/import", () => {
    const ts = `export const PI = 3.14;
export enum Color { Red, Green }
console.log(PI);
console.log(Color.Green);
`;
    const jinja = translate(ts, "typescript", "jinja");
    expect(jinja.code).toContain("{% set PI = 3.14 %}");
    expect(jinja.code).toContain("{% set Color_Green = 1 %}");
    expect(jinja.code).toContain("{{ Color_Green }}");
    const imp = `import { readFile } from "fs";\nconsole.log(1);\n`;
    expect(translate(imp, "typescript", "astro").code)
      .toContain('import { readFile } from "fs";');
    refusedWith(imp, "typescript", "jinja", "jinja/import");
  });

  test("builtins and string methods bridge per dialect", () => {
    const src = `xs = [1, 2, 3]
print(len(xs))
name = "bob"
print(name.upper())
`;
    expect(translate(src, "python", "jinja").code)
      .toContain("{{ xs | length }}");
    expect(translate('name = "bob"\nprint(name.upper())\n',
      "python", "liquid").code).toContain("{{ name | upcase | escape }}");
    refusedWith(src, "python", "liquid", "liquid/array-literal");
    expect(translate(src, "python", "ejs").code)
      .toContain("name.toUpperCase()");
  });

  test("top-level code inlines as render body (liquid _main)", () => {
    const r = translate("total = 0\nfor i in range(1, 4):\n" +
      "    total += i\nprint(total)\n", "python", "liquid");
    expect(r.code).toContain("{% assign total = 0 %}");
    expect(r.code).toContain("{% for i in (1..3) %}");
    expect(r.code).toContain("{{ total | escape }}");
  });
});

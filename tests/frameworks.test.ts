// Framework/lib translation tests: pair presets rewrite imports/calls on IR;
// unknown pairs still translate the host language and report T1.
// Run: bun test tests/frameworks.test.ts
import { describe, expect, test } from "bun:test";
import {
  applyAliasMap, getAliasMap, getFramework, listFrameworks, translateFramework,
  type Module,
} from "../src/index";

const aliasEntries = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct.startsWith("fw/alias"));

describe("express -> fastify", () => {
  const SRC = `import express from "express";
const app = express();
app.get("/health", (req, res) => {
  res.json({ ok: true });
});
`;

  test("import source is rewritten to fastify", () => {
    const r = translateFramework(SRC, "express", "fastify");
    expect(r.code).toContain(`from "fastify"`);
    expect(r.code).not.toContain(`from "express"`);
    // Route handler shape is carried over verbatim (no call renames in this
    // pair table); that is exactly what the T1 entry below discloses.
    expect(r.code).toContain(`app.get("/health"`);
    expect(r.report.source).toBe("fw/express");
    expect(r.report.target).toBe("fw/fastify");
    expect(r.report.refused).toBe(false);
  });

  test("the rewrite is reported T1, never silent", () => {
    const r = translateFramework(SRC, "express", "fastify");
    expect(r.report.tier).toBe("T1");
    expect(r.report.entries.some(
      (e) => e.construct === "fw/import" && e.message.includes("express -> fastify"),
    )).toBe(true);
  });
});

describe("requests -> httpx", () => {
  test("import and calls are rewritten", () => {
    const src = `import requests
r = requests.get("https://example.com")
s = requests.post("https://example.com/submit")
`;
    const r = translateFramework(src, "requests", "httpx");
    expect(r.code).toContain("import httpx");
    expect(r.code).toContain(`httpx.get("https://example.com")`);
    expect(r.code).toContain(`httpx.post("https://example.com/submit")`);
    expect(r.code).not.toContain("requests");
    expect(r.report.tier).toBe("T1");
    expect(r.report.entries.map((e) => e.construct)).toContain("fw/import");
  });

  test("reverse pair httpx -> requests exists", () => {
    const r = translateFramework(`import httpx\nr = httpx.get("https://example.com")\n`, "httpx", "requests");
    expect(r.code).toContain("import requests");
    expect(r.code).toContain("requests.get(");
  });
});

describe("react -> vue", () => {
  test("useState call becomes ref, import source becomes vue", () => {
    const src = `import { useState } from "react";
const count = useState(0);
`;
    const r = translateFramework(src, "react", "vue");
    expect(r.code).toContain(`from "vue"`);
    expect(r.code).toContain("ref(0)");
    expect(r.report.tier).toBe("T1");
    // Named import specifiers are renamed by the alias map too, so the
    // import and the call site agree: no useState survives.
    expect(r.code).toContain(`import { ref } from "vue"`);
    expect(r.code).not.toContain("useState");
    expect(aliasEntries(r).some((e) => e.message === "useState -> ref (2 uses)")).toBe(true);
  });

  test("useEffect/useMemo map to watchEffect/computed", () => {
    const src = `import { useEffect, useMemo } from "react";
const doubled = useMemo(() => 2);
useEffect(() => {
  console.log(doubled);
});
`;
    const r = translateFramework(src, "react", "vue");
    expect(r.code).toContain("computed(");
    expect(r.code).toContain("watchEffect(");
  });
});

describe("unknown pair: still translates, reported T1", () => {
  test("express -> vue (no pair preset): language translated, API verbatim, T1 entry", () => {
    const src = `import express from "express";
const app = express();
`;
    const r = translateFramework(src, "express", "vue");
    expect(r.code).toContain(`from "express"`); // kept verbatim, not dropped
    expect(r.code).toContain("express()");
    expect(r.report.tier).toBe("T1");
    expect(r.report.refused).toBe(false);
    expect(r.report.entries.some(
      (e) => e.construct === "fw/no-pair-preset" && e.message.includes("express->vue"),
    )).toBe(true);
  });

  test("cross-language unknown pair still goes through the IR", () => {
    // django (python) -> express (typescript): no pair preset, but the host
    // languages translate and the gap is a T1 entry, not a refusal.
    const r = translateFramework(`def view(request):\n    return request\n`, "django", "express");
    expect(r.code).toContain("function view(request");
    expect(r.report.entries.map((e) => e.construct)).toContain("fw/no-pair-preset");
  });
});

describe("framework registry", () => {
  test("unknown framework throws, naming the known ones", () => {
    expect(() => translateFramework("x = 1\n", "nope", "fastify"))
      .toThrow(/unknown framework\/lib "nope"/);
    expect(() => getFramework("nope")).toThrow(/known:.*express/);
  });

  test("base presets and pair presets are both listed", () => {
    const ids = listFrameworks().map((f) => f.id);
    expect(ids).toContain("fw/express");
    expect(ids).toContain("fw/express->fastify");
    expect(ids).toContain("fw/react->vue");
    expect(ids).toContain("fw/requests->httpx");
    expect(getFramework("express").lang).toBe("typescript");
    expect(getFramework("requests").lang).toBe("python");
  });
});

describe("alias rename maps", () => {
  test("express -> fastify renames default alias and its calls", () => {
    const r = translateFramework(
      `import express from "express";\nconst app = express();\n`, "express", "fastify");
    expect(r.code).toContain(`import fastify from "fastify"`);
    expect(r.code).toContain("fastify()");
    expect(r.code).not.toContain("express");
    expect(aliasEntries(r).map((e) => e.message)).toContain("express -> fastify (2 uses)");
  });

  test("user-chosen default alias follows the module (import e from express)", () => {
    const r = translateFramework(
      `import e from "express";\nconst app = e();\n`, "express", "fastify");
    expect(r.code).toContain(`import fastify from "fastify"`);
    expect(r.code).toContain("fastify()");
    expect(aliasEntries(r).map((e) => e.message)).toContain("e -> fastify (2 uses)");
  });

  test("python module alias follows too (import requests as rq)", () => {
    const r = translateFramework(
      `import requests as rq\nr = rq.get("https://example.com")\n`, "requests", "httpx");
    expect(r.code).toContain("httpx.get(");
    expect(r.code).not.toContain("rq");
  });

  test("react -> vue: bare reference and React.* member rename; string and map key do not", () => {
    const src = `import { useState } from "react";
const a = useState;
const s = "useState";
const o = { useState: 1 };
`;
    const r = translateFramework(src, "react", "vue");
    expect(r.code).toContain("const a = ref;");
    expect(r.code).toContain(`"useState"`);       // string literal untouched
    expect(r.code).toContain("{ useState: 1 }");   // property key untouched
    const member = translateFramework(
      `import React from "react";\nconst a = React.useState(0);\n`, "react", "vue");
    expect(member.code).toContain("ref(0)");
    // Default React import has no vue alias: kept, but reported unmapped.
    expect(member.report.entries.some(
      (e) => e.construct === "fw/alias-unmapped" && e.message.startsWith("React has no vue alias"),
    )).toBe(true);
  });

  test("unmapped named import is kept verbatim and reported, identity alias is not", () => {
    const r = translateFramework(
      `import { useState, useReducer, useId } from "react";\nconst a = useState(0);\n`,
      "react", "vue");
    expect(r.code).toContain("useReducer"); // kept, not dropped
    expect(r.code).toContain("useId");      // same name in vue, identity entry
    const unmapped = r.report.entries.filter((e) => e.construct === "fw/alias-unmapped");
    expect(unmapped.map((e) => e.message)).toEqual([
      "useReducer has no vue alias; kept verbatim — rename by hand",
    ]);
  });

  test("two names renaming to one target dedupe the import specifier", () => {
    const r = translateFramework(
      `import { useState, useRef } from "react";\nconst a = useState(0);\nconst b = useRef(1);\n`,
      "react", "vue");
    expect(r.code).toContain(`import { ref } from "vue"`);
    expect(r.code).not.toContain("ref, ref");
  });

  test("react -> svelte / angular, angular -> react, vue <-> svelte", () => {
    const svelte = translateFramework(
      `import { useState, useMemo } from "react";\nconst a = useState(0);\n`, "react", "svelte");
    expect(svelte.code).toContain(`import { state, derived } from "svelte"`);
    const angular = translateFramework(
      `import { useState, useEffect } from "react";\nconst a = useState(0);\nuseEffect(() => {});\n`,
      "react", "angular");
    expect(angular.code).toContain(`import { signal, effect } from "@angular/core"`);
    expect(angular.code).toContain("signal(0)");
    const back = translateFramework(
      `import { signal, effect } from "@angular/core";\nconst a = signal(0);\n`, "angular", "react");
    expect(back.code).toContain(`import { useState, useEffect } from "react"`);
    const vueSvelte = translateFramework(
      `import { ref, computed } from "vue";\nconst a = ref(0);\n`, "vue", "svelte");
    expect(vueSvelte.code).toContain(`import { state, derived } from "svelte"`);
    const svelteVue = translateFramework(
      `import { state, derived } from "svelte";\nconst a = state(0);\n`, "svelte", "vue");
    expect(svelteVue.code).toContain(`import { ref, computed } from "vue"`);
  });

  test("flask -> fastapi renames Flask specifier+call; jsonify unmapped", () => {
    const r = translateFramework(
      `from flask import Flask, jsonify\napp = Flask(__name__)\n`, "flask", "fastapi");
    expect(r.code).toContain("from fastapi import FastAPI, jsonify");
    expect(r.code).toContain("FastAPI(__name__)");
    expect(r.report.entries.some(
      (e) => e.construct === "fw/alias-unmapped" && e.message.startsWith("jsonify"),
    )).toBe(true);
  });

  test("django -> flask and koa -> express pairs exist", () => {
    const django = translateFramework(
      `from django.http import JsonResponse\ndef view(request):\n    return JsonResponse({})\n`,
      "django", "flask");
    expect(django.code).toContain("from flask import jsonify");
    expect(django.code).toContain("jsonify({})");
    const koa = translateFramework(
      `import Koa from "koa";\nconst app = new Koa();\n`, "koa", "express");
    expect(koa.code).toContain(`from "express"`);
    expect(koa.code).not.toContain("Koa");
  });

  test("lodash -> underscore: _ is identity, no alias entry, import still reported", () => {
    const r = translateFramework(
      `import _ from "lodash";\nconst xs = _.map([1, 2], (x) => x);\n`, "lodash", "underscore");
    expect(r.code).toContain(`import _ from "underscore"`);
    expect(r.code).toContain("_.map(");
    expect(aliasEntries(r)).toEqual([]);
    expect(r.report.entries.map((e) => e.construct)).toContain("fw/import");
  });

  test("member alias applies outside callee position (express -> koa res.json)", () => {
    const r = translateFramework(
      `import express from "express";\nconst f = res.json;\n`, "express", "koa");
    expect(r.code).toContain("ctx.body");
    expect(aliasEntries(r).map((e) => e.message)).toContain("res.json -> ctx.body (1 use)");
  });

  test("shadowed import: references kept and reported, not guessed", () => {
    const src = `import { useState } from "react";
function f(useState) { return useState(1); }
`;
    const r = translateFramework(src, "react", "vue");
    expect(r.code).toContain("useState(1)");
    expect(r.report.entries.some((e) => e.construct === "fw/alias-shadowed")).toBe(true);
  });

  test("rename target colliding with a top-level binding is reported", () => {
    const src = `import { useState } from "react";
const ref = 1;
const a = useState(0);
`;
    const r = translateFramework(src, "react", "vue");
    expect(r.report.entries.some(
      (e) => e.construct === "fw/alias-collision" && e.message.includes("ref"),
    )).toBe(true);
  });

  test("local binding with an API name but no import is left alone, silently correct", () => {
    const src = `function useState(x) { return x; }
const a = useState(0);
`;
    const r = translateFramework(src, "react", "vue");
    expect(r.code).toContain("useState(0)");
    expect(aliasEntries(r)).toEqual([]);
  });

  test("getAliasMap exposes pair maps; no pair -> undefined; unknown fw throws", () => {
    expect(getAliasMap("react", "angular")?.useState).toBe("signal");
    expect(getAliasMap("express", "fastify")).toEqual({ express: "fastify" });
    expect(getAliasMap("express", "vue")).toBeUndefined();
    expect(() => getAliasMap("nope", "vue")).toThrow(/unknown framework\/lib "nope"/);
    // Returned map is a copy: mutating it does not poison the registry.
    const m = getAliasMap("express", "fastify")!;
    m.express = "hacked";
    expect(getAliasMap("express", "fastify")?.express).toBe("fastify");
  });

  test("applyAliasMap is pure and aggregates rename counts", () => {
    const module: Module = { decls: [
      { kind: "import", source: "react", names: ["useState"] },
      { kind: "const", name: "a", value: { kind: "call", callee: { kind: "name", name: "useState" }, args: [{ kind: "int", value: 0 }] } },
    ]};
    const before = JSON.stringify(module);
    const r = applyAliasMap(module, { useState: "ref" }, { imports: { react: "vue" } });
    expect(JSON.stringify(module)).toBe(before);
    expect(r.renames).toEqual([{ from: "useState", to: "ref", count: 2 }]);
    expect(r.unmapped).toEqual([]);
    expect(JSON.stringify(r.module)).toContain('"ref"');
    expect(JSON.stringify(r.module)).not.toContain("useState");
  });

  test("new pair presets are listed", () => {
    const ids = listFrameworks().map((f) => f.id);
    for (const id of ["fw/react->angular", "fw/angular->react", "fw/vue->svelte",
      "fw/svelte->vue", "fw/koa->express", "fw/django->flask", "fw/axios->httpx"])
      expect(ids).toContain(id);
  });
});

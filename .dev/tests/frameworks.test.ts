// Framework/lib translation tests: pair presets rewrite imports/calls on IR;
// unknown pairs still translate the host language and report T1.
// Run: bun test tests/frameworks.test.ts
import { describe, expect, test } from "bun:test";
import {
  applyAliasMap, getAliasMap, getFramework, listFrameworks, translateFramework,
  type Module,
} from "../../packages/kernel/src/index";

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
    // django (python) -> vue (typescript): no pair preset (backend and
    // frontend categories do not pair), but the host languages translate
    // and the gap is a T1 entry, not a refusal.
    const r = translateFramework(`def view(request):\n    return request\n`, "django", "vue");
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
    expect(getAliasMap("express", "fastify")?.express).toBe("fastify");
    expect(getAliasMap("express", "fastify")?.["res.json"]).toBe("reply.send");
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

describe("next frameworks registry counts", () => {
  test("498 base frameworks/libs + 4552 ordered pairs = 5050 entries", () => {
    const all = listFrameworks();
    const base = all.filter((f) => !f.id.includes("->"));
    const pairs = all.filter((f) => f.id.includes("->"));
    expect(base.length).toBe(498);
    expect(pairs.length).toBe(4552);
    expect(all.length).toBe(5050);
    for (const id of ["fw/hono", "fw/nestjs", "fw/zod", "fw/valibot",
      "fw/polars", "fw/chi", "fw/warp", "fw/rails", "fw/phoenix",
      "fw/hono->express", "fw/express->hono", "fw/hono->fastify",
      "fw/fastify->hono", "fw/nestjs->express", "fw/express->nestjs",
      "fw/zod->valibot", "fw/valibot->zod", "fw/polars->pandas",
      "fw/pandas->polars", "fw/chi->gin", "fw/gin->chi", "fw/chi->echo",
      "fw/echo->chi", "fw/warp->axum", "fw/axum->warp", "fw/warp->actix",
      "fw/actix->warp", "fw/rails->phoenix", "fw/phoenix->rails"])
      expect(all.map((f) => f.id)).toContain(id);
    expect(getFramework("hono").lang).toBe("typescript");
    expect(getFramework("polars").lang).toBe("python");
    expect(getFramework("chi").lang).toBe("go");
    expect(getFramework("warp").lang).toBe("rust");
    expect(getFramework("rails").lang).toBe("ruby");
    expect(getFramework("phoenix").lang).toBe("elixir");
    expect(getAliasMap("hono", "express")?.Hono).toBe("express");
    expect(getAliasMap("polars", "pandas")?.DataFrame).toBe("DataFrame");
  });
});

describe("hono / nestjs <-> express / fastify", () => {
  test("hono -> express: import specifier, constructor call and c.json rename; Context unmapped", () => {
    const r = translateFramework(
      `import { Hono, Context } from "hono";\nconst app = new Hono();\napp.get("/health", (c) => c.json({ ok: true }));\n`,
      "hono", "express");
    expect(r.code).toContain(`import { express, Context } from "express"`);
    expect(r.code).toContain("express()");
    expect(r.code).toContain("res.json({ ok: true })");
    expect(r.code).not.toContain("Hono");
    expect(r.code).not.toContain("c.json");
    expect(aliasEntries(r).map((e) => e.message)).toContain("Hono -> express (2 uses)");
    expect(aliasEntries(r).map((e) => e.message)).toContain("c.json -> res.json (1 use)");
    expect(r.report.entries.some(
      (e) => e.construct === "fw/alias-unmapped" && e.message.startsWith("Context has no express alias"),
    )).toBe(true);
    expect(r.report.tier).toBe("T1");
  });

  test("express -> hono and hono <-> fastify response-call renames", () => {
    const hono = translateFramework(
      `import express from "express";\nconst app = express();\napp.get("/health", (req, res) => { res.json({ ok: true }); });\n`,
      "express", "hono");
    expect(hono.code).toContain(`import Hono from "hono"`);
    expect(hono.code).toContain("Hono()");
    expect(hono.code).toContain("c.json({ ok: true })");
    const fastify = translateFramework(
      `import { Hono } from "hono";\nconst app = new Hono();\napp.get("/health", (c) => c.json({ ok: true }));\n`,
      "hono", "fastify");
    expect(fastify.code).toContain(`import { fastify } from "fastify"`);
    expect(fastify.code).toContain("reply.send({ ok: true })");
    const back = translateFramework(
      `import fastify from "fastify";\nconst app = fastify();\napp.get("/health", (request, reply) => { reply.send({ ok: true }); });\n`,
      "fastify", "hono");
    expect(back.code).toContain(`import Hono from "hono"`);
    expect(back.code).toContain("c.json({ ok: true })");
  });

  test("nestjs -> express: NestFactory renames, DI/decorator names unmapped, never faked", () => {
    const r = translateFramework(
      `import { NestFactory } from "@nestjs/core";\nimport { Module, Controller, Get } from "@nestjs/common";\nconst app = NestFactory.create(AppModule);\n`,
      "nestjs", "express");
    expect(r.code).toContain(`import { express, Module, Controller, Get } from "express"`); // collapsed imports merge
    expect(r.code).toContain("express.create(AppModule)");
    const unmapped = r.report.entries
      .filter((e) => e.construct === "fw/alias-unmapped")
      .map((e) => e.message.split(" ")[0]);
    expect(unmapped).toEqual(["Controller", "Get", "Module"]);
    const back = translateFramework(
      `import express from "express";\nconst app = express();\n`, "express", "nestjs");
    expect(back.code).toContain(`import NestFactory from "@nestjs/core"`);
    expect(back.code).toContain("NestFactory()");
  });

  test("shadowed Hono import: local references kept and reported", () => {
    const r = translateFramework(
      `import { Hono } from "hono";\nfunction f(Hono) { return Hono(); }\n`,
      "hono", "express");
    expect(r.code).toContain("return Hono();");
    expect(r.report.entries.some((e) => e.construct === "fw/alias-shadowed")).toBe(true);
  });
});

describe("zod <-> valibot", () => {
  test("zod -> valibot: z.* builders rename, z namespace itself unmapped", () => {
    const r = translateFramework(
      `import { z } from "zod";\nconst s = z.string();\nconst o = z.object({ name: z.string() });\nconst e = z.enum(["a", "b"]);\n`,
      "zod", "valibot");
    expect(r.code).toContain(`from "valibot"`);
    expect(r.code).toContain("const s = string();");
    expect(r.code).toContain("object({ name: string() })");
    expect(r.code).toContain(`picklist(["a", "b"])`);
    expect(r.code).not.toContain("z.string");
    expect(aliasEntries(r).map((e) => e.message)).toContain("z.string -> string (2 uses)");
    expect(r.report.entries.some(
      (e) => e.construct === "fw/alias-unmapped" && e.message.startsWith("z has no valibot alias"),
    )).toBe(true);
  });

  test("valibot -> zod: bare builders become z.*, specifiers/parse unmapped", () => {
    const r = translateFramework(
      `import { string, number, object, parse } from "valibot";\nconst s = string();\nconst o = object({ name: string() });\n`,
      "valibot", "zod");
    expect(r.code).toContain(`from "zod"`);
    expect(r.code).toContain("z.string()");
    expect(r.code).toContain("z.object({ name: z.string() })");
    // Dotted z.* targets cannot rename import specifiers; that gap and
    // parse (no z.parse equivalent) are reported, not silently kept.
    const unmapped = r.report.entries
      .filter((e) => e.construct === "fw/alias-unmapped")
      .map((e) => e.message.split(" ")[0]);
    expect(unmapped).toEqual(["number", "object", "parse", "string"]);
  });

  test("shadowed valibot builder: kept and reported", () => {
    const r = translateFramework(
      `import { string } from "valibot";\nfunction f(string) { return string(); }\n`,
      "valibot", "zod");
    expect(r.code).toContain("return string();");
    expect(r.report.entries.some((e) => e.construct === "fw/alias-shadowed")).toBe(true);
  });
});

describe("polars <-> pandas", () => {
  test("polars -> pandas: module alias follows, identity names silent, LazyFrame unmapped", () => {
    const r = translateFramework(
      `from polars import DataFrame, LazyFrame\nimport polars as pl\ndf = pl.read_csv("data.csv")\nframe = DataFrame({})\n`,
      "polars", "pandas");
    expect(r.code).toContain("from pandas import DataFrame, LazyFrame");
    expect(r.code).toContain(`pandas.read_csv("data.csv")`);
    expect(r.code).toContain("DataFrame({})");
    expect(r.code).not.toContain("pl.");
    // Identity entry: DataFrame is same-name in pandas, no alias report.
    expect(aliasEntries(r).map((e) => e.message)).not.toContain(
      expect.stringContaining("DataFrame"));
    expect(r.report.entries.some(
      (e) => e.construct === "fw/alias-unmapped" && e.message.startsWith("LazyFrame has no pandas alias"),
    )).toBe(true);
  });

  test("pandas -> polars: reverse renames, to_datetime unmapped", () => {
    const r = translateFramework(
      `from pandas import DataFrame, to_datetime\nimport pandas as pd\ndf = pd.read_csv("data.csv")\n`,
      "pandas", "polars");
    expect(r.code).toContain("from polars import DataFrame, to_datetime");
    expect(r.code).toContain(`polars.read_csv("data.csv")`);
    expect(r.report.entries.some(
      (e) => e.construct === "fw/alias-unmapped" && e.message.startsWith("to_datetime has no polars alias"),
    )).toBe(true);
  });

  test("shadowed polars module alias: references kept and reported", () => {
    const r = translateFramework(
      `import polars as pl\ndef f(pl):\n    return pl.read_csv("data.csv")\n`,
      "polars", "pandas");
    expect(r.code).toContain(`return pl.read_csv("data.csv")`);
    expect(r.report.entries.some((e) => e.construct === "fw/alias-shadowed")).toBe(true);
  });
});

describe("chi <-> gin / echo", () => {
  test("chi -> gin: import alias, NewRouter and Title-case methods rename", () => {
    const r = translateFramework(
      `package main\nimport chi "github.com/go-chi/chi/v5"\nfunc main() { r := chi.NewRouter(); r.Get("/health", handler); r.Post("/x", handler) }\n`,
      "chi", "gin");
    expect(r.code).toContain(`import gin "github.com/gin-gonic/gin"`);
    expect(r.code).toContain("gin.Default()");
    expect(r.code).toContain(`r.GET("/health", handler)`);
    expect(r.code).toContain(`r.POST("/x", handler)`);
    expect(aliasEntries(r).map((e) => e.message)).toContain("chi.NewRouter -> gin.Default (1 use)");
    expect(r.report.entries.some(
      (e) => e.construct === "fw/import"
        && e.message === "github.com/go-chi/chi/v5 -> github.com/gin-gonic/gin",
    )).toBe(true);
  });

  test("gin -> chi, chi -> echo, echo -> chi", () => {
    const chi = translateFramework(
      `package main\nimport gin "github.com/gin-gonic/gin"\nfunc main() { r := gin.Default(); r.GET("/health", handler) }\n`,
      "gin", "chi");
    expect(chi.code).toContain(`import chi "github.com/go-chi/chi/v5"`);
    expect(chi.code).toContain("chi.NewRouter()");
    expect(chi.code).toContain(`r.Get("/health", handler)`);
    const echo = translateFramework(
      `package main\nimport chi "github.com/go-chi/chi/v5"\nfunc main() { r := chi.NewRouter(); r.Get("/health", handler) }\n`,
      "chi", "echo");
    expect(echo.code).toContain(`import echo "github.com/labstack/echo/v4"`);
    expect(echo.code).toContain("echo.New()");
    expect(echo.code).toContain(`e.GET("/health", handler)`);
    const back = translateFramework(
      `package main\nimport echo "github.com/labstack/echo/v4"\nfunc main() { e := echo.New(); e.GET("/health", handler) }\n`,
      "echo", "chi");
    expect(back.code).toContain(`import chi "github.com/go-chi/chi/v5"`);
    expect(back.code).toContain("chi.NewRouter()");
    expect(back.code).toContain(`r.Get("/health", handler)`);
  });

  test("chi middleware package collapses to gin, Logger maps, import dedupes", () => {
    // chi/v5/middleware is a declared import source: it collapses to the
    // target primary import (fw/import T1 each), middleware.Logger maps
    // to gin.Logger, and the two collapsed import decls merge into one
    // instead of emitting a duplicate gin import.
    const r = translateFramework(
      `package main\nimport (\n  "github.com/go-chi/chi/v5"\n  "github.com/go-chi/chi/v5/middleware"\n)\nfunc main() { r := chi.NewRouter(); r.Use(middleware.Logger) }\n`,
      "chi", "gin");
    expect(r.code).not.toContain("go-chi");
    expect(r.code).toContain("r.Use(gin.Logger)");
    expect(r.code).toContain("gin.Default()");
    expect(r.code.match(/github\.com\/gin-gonic\/gin/g)?.length).toBe(1);
    expect(r.report.entries.filter((e) => e.construct === "fw/import")
      .map((e) => e.message)).toEqual([
        "github.com/go-chi/chi/v5 -> github.com/gin-gonic/gin",
        "github.com/go-chi/chi/v5/middleware -> github.com/gin-gonic/gin",
      ]);
  });
});

describe("warp <-> axum / actix", () => {
  test("warp -> axum: serve renames, Filter unmapped (no axum counterpart)", () => {
    const r = translateFramework(
      `use warp::Filter;\nfn main() { let s = warp::serve(routes); }\n`,
      "warp", "axum");
    expect(r.code).toContain("use axum::Filter;");
    expect(r.code).toContain("axum.serve(routes)");
    expect(r.report.entries.some(
      (e) => e.construct === "fw/alias-unmapped" && e.message.startsWith("Filter has no axum alias"),
    )).toBe(true);
  });

  test("axum -> warp: serve renames back, Router unmapped", () => {
    const r = translateFramework(
      `use axum::Router;\nfn main() { let app = Router::new(); let s = axum::serve(listener, app); }\n`,
      "axum", "warp");
    expect(r.code).toContain("use warp::Router;");
    expect(r.code).toContain("warp.serve(listener, app)");
    expect(r.code).toContain("Router::new()");
    expect(r.report.entries.some(
      (e) => e.construct === "fw/alias-unmapped" && e.message.startsWith("Router has no warp alias"),
    )).toBe(true);
  });

  test("warp -> actix and actix -> warp: HttpServer entrypoint, App unmapped", () => {
    const actix = translateFramework(
      `use warp::Filter;\nfn main() { let s = warp::serve(routes); }\n`,
      "warp", "actix");
    expect(actix.code).toContain("use actix_web::Filter;");
    expect(actix.code).toContain("HttpServer::new(routes)");
    const warp = translateFramework(
      `use actix_web::{App, HttpServer};\nfn main() { let s = HttpServer::new(app); }\n`,
      "actix", "warp");
    expect(warp.code).toContain("use warp::{App, HttpServer};");
    expect(warp.code).toContain("warp.serve(app)");
    const unmapped = warp.report.entries
      .filter((e) => e.construct === "fw/alias-unmapped")
      .map((e) => e.message.split(" ")[0]);
    expect(unmapped).toEqual(["App", "HttpServer"]);
  });
});

describe("rails <-> phoenix (cross-language ruby/elixir)", () => {
  const PHX = `defmodule MyAppWeb.UserController do
  use Phoenix.Controller
  def index(conn, params) do
    json(conn, users)
  end
  def show(conn, params) do
    redirect(conn, to: "/users")
  end
end
`;
  const RAILS = `require "action_controller"
class UsersController < ActionController::Base
  def index
    render json: users
  end
  def show
    redirect_to "/users"
  end
end
`;

  test("phoenix -> rails emits ruby: require, def/end, json->render, redirect->redirect_to", () => {
    const r = translateFramework(PHX, "phoenix", "rails");
    expect(r.report.source).toBe("fw/phoenix");
    expect(r.report.target).toBe("fw/rails");
    expect(r.code).toContain(`require "action_controller"`);
    expect(r.code).toContain("def index(conn, params)");
    expect(r.code).toContain("render(conn, users)");
    expect(r.code).toContain(`redirect_to(conn, {to: "/users"})`);
    expect(r.code).not.toContain("defmodule");
    expect(r.code).not.toContain("Phoenix.Controller");
    expect(r.report.entries.some(
      (e) => e.construct === "fw/import" && e.message === "Phoenix.Controller -> action_controller",
    )).toBe(true);
    expect(r.report.tier).toBe("T1");
  });

  test("rails -> phoenix emits elixir: defmodule, render->json, redirect_to->redirect", () => {
    const r = translateFramework(RAILS, "rails", "phoenix");
    expect(r.report.source).toBe("fw/rails");
    expect(r.report.target).toBe("fw/phoenix");
    expect(r.code).toContain("alias Phoenix.Controller");
    expect(r.code).toContain("defmodule");
    expect(r.code).toContain("json(%{json: users})");
    expect(r.code).toContain(`redirect("/users")`);
    expect(r.code).not.toContain("render");
    expect(r.code).not.toContain("redirect_to");
    expect(r.report.entries.some(
      (e) => e.construct === "fw/import" && e.message === "action_controller -> Phoenix.Controller",
    )).toBe(true);
  });

  test("locally bound json param is not renamed into render", () => {
    // json here is a parameter, not the Phoenix helper: the IR has no
    // scope info and json is not an imported name, so the reference is
    // kept verbatim with no alias entry rather than guessed at.
    const r = translateFramework(
      `defmodule MyAppWeb.UserController do\n  use Phoenix.Controller\n  def index(json, params) do\n    json(conn, users)\n  end\nend\n`,
      "phoenix", "rails");
    expect(r.code).toContain("json(conn, users)");
    expect(aliasEntries(r)).toEqual([]);
  });
});

describe("more frameworks registry (jest/vitest/prisma/drizzle/preact/solid/sqlalchemy/peewee/click/typer/puppeteer/playwright/moment/dayjs)", () => {
  test("14 new base frameworks and 16 new ordered pairs are listed", () => {
    const ids = listFrameworks().map((f) => f.id);
    for (const id of ["fw/jest", "fw/vitest", "fw/prisma", "fw/drizzle",
      "fw/preact", "fw/solid", "fw/sqlalchemy", "fw/peewee", "fw/click",
      "fw/typer", "fw/puppeteer", "fw/playwright", "fw/moment", "fw/dayjs",
      "fw/jest->vitest", "fw/vitest->jest", "fw/prisma->drizzle",
      "fw/drizzle->prisma", "fw/react->preact", "fw/preact->react",
      "fw/react->solid", "fw/solid->react", "fw/sqlalchemy->peewee",
      "fw/peewee->sqlalchemy", "fw/click->typer", "fw/typer->click",
      "fw/puppeteer->playwright", "fw/playwright->puppeteer",
      "fw/moment->dayjs", "fw/dayjs->moment"])
      expect(ids).toContain(id);
    expect(getFramework("jest").lang).toBe("typescript");
    expect(getFramework("sqlalchemy").lang).toBe("python");
    expect(getFramework("click").lang).toBe("python");
    expect(getAliasMap("jest", "vitest")?.jest).toBe("vi");
    expect(getAliasMap("jest", "vitest")?.describe).toBe("describe");
    expect(getAliasMap("peewee", "sqlalchemy")?.CharField).toBe("String");
  });
});

const unmappedNames = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias-unmapped")
    .map((e) => e.message.split(" ")[0]);

describe("jest <-> vitest", () => {
  test("jest -> vitest: identity globals silent, jest -> vi, xit unmapped", () => {
    const r = translateFramework(
      `import { describe, test, expect, jest, xit } from "@jest/globals";\nconst fn = jest.fn();\ndescribe("x", () => { test("y", () => { expect(1).toBe(1); }); });\n`,
      "jest", "vitest");
    expect(r.code).toContain(`import { describe, test, expect, vi, xit } from "vitest"`);
    expect(r.code).toContain("vi.fn()");
    expect(r.code).not.toContain("jest");
    // Longest-prefix wins: the jest.fn use site counts under jest.fn,
    // the imported specifier under jest.
    expect(aliasEntries(r).map((e) => e.message)).toContain("jest -> vi (1 use)");
    expect(aliasEntries(r).map((e) => e.message)).toContain("jest.fn -> vi.fn (1 use)");
    expect(unmappedNames(r)).toEqual(["xit"]);
    expect(r.report.tier).toBe("T1");
  });

  test("vitest -> jest: vi -> jest, bench unmapped", () => {
    const r = translateFramework(
      `import { describe, vi, bench } from "vitest";\nconst fn = vi.fn();\nvi.mock("./m");\n`,
      "vitest", "jest");
    expect(r.code).toContain(`import { describe, jest, bench } from "@jest/globals"`);
    expect(r.code).toContain("jest.fn()");
    expect(r.code).toContain(`jest.mock("./m")`);
    expect(unmappedNames(r)).toEqual(["bench"]);
  });
});

describe("prisma <-> drizzle", () => {
  test("prisma -> drizzle: PrismaClient -> drizzle, Prisma namespace unmapped", () => {
    const r = translateFramework(
      `import { PrismaClient, Prisma } from "@prisma/client";\nconst db = new PrismaClient();\n`,
      "prisma", "drizzle");
    expect(r.code).toContain(`import { drizzle, Prisma } from "drizzle-orm"`);
    expect(aliasEntries(r).map((e) => e.message)).toContain("PrismaClient -> drizzle (2 uses)");
    expect(unmappedNames(r)).toEqual(["Prisma"]);
  });

  test("drizzle -> prisma: drizzle -> PrismaClient, eq operator unmapped", () => {
    const r = translateFramework(
      `import { drizzle, eq } from "drizzle-orm";\nconst db = drizzle(url);\n`,
      "drizzle", "prisma");
    expect(r.code).toContain(`import { PrismaClient, eq } from "@prisma/client"`);
    expect(r.code).toContain("PrismaClient(url)");
    expect(unmappedNames(r)).toEqual(["eq"]);
  });
});

describe("react <-> preact", () => {
  test("react -> preact: createElement -> h, Fragment identity, useState unmapped (preact/hooks)", () => {
    const r = translateFramework(
      `import { createElement, Fragment, useState } from "react";\nconst el = createElement("div");\n`,
      "react", "preact");
    expect(r.code).toContain(`import { h, Fragment, useState } from "preact"`);
    expect(r.code).toContain(`h("div")`);
    expect(unmappedNames(r)).toEqual(["useState"]);
  });

  test("preact -> react: h -> createElement, render unmapped (react-dom/client)", () => {
    const r = translateFramework(
      `import { h, Fragment, render } from "preact";\nconst el = h("div");\nrender(el, root);\n`,
      "preact", "react");
    expect(r.code).toContain(`import { createElement, Fragment, render } from "react"`);
    expect(r.code).toContain(`createElement("div")`);
    expect(unmappedNames(r)).toEqual(["render"]);
  });
});

describe("react <-> solid", () => {
  test("react -> solid: useState/useEffect rename, useRef unmapped", () => {
    const r = translateFramework(
      `import { useState, useEffect, useRef } from "react";\nconst pair = useState(0);\nuseEffect(() => {});\n`,
      "react", "solid");
    expect(r.code).toContain(`import { createSignal, createEffect, useRef } from "solid-js"`);
    expect(r.code).toContain("createSignal(0)");
    expect(r.code).toContain("createEffect(");
    expect(unmappedNames(r)).toEqual(["useRef"]);
  });

  test("solid -> react: createSignal/createEffect rename, Show unmapped", () => {
    const r = translateFramework(
      `import { createSignal, createEffect, Show } from "solid-js";\nconst pair = createSignal(0);\ncreateEffect(() => {});\n`,
      "solid", "react");
    expect(r.code).toContain(`import { useState, useEffect, Show } from "react"`);
    expect(r.code).toContain("useState(0)");
    expect(r.code).toContain("useEffect(");
    expect(unmappedNames(r)).toEqual(["Show"]);
  });
});

describe("sqlalchemy <-> peewee", () => {
  test("sqlalchemy -> peewee: types rename, Column/create_engine unmapped", () => {
    const r = translateFramework(
      `from sqlalchemy import Column, String, Integer, create_engine\nname = Column(String)\nage = Column(Integer)\n`,
      "sqlalchemy", "peewee");
    expect(r.code).toContain("from peewee import Column, CharField, IntegerField, create_engine");
    expect(r.code).toContain("Column(CharField)");
    expect(r.code).toContain("Column(IntegerField)");
    expect(unmappedNames(r)).toEqual(["Column", "create_engine"]);
  });

  test("peewee -> sqlalchemy: Model/fields rename, SqliteDatabase unmapped", () => {
    const r = translateFramework(
      `from peewee import Model, CharField, SqliteDatabase\nname = CharField()\n`,
      "peewee", "sqlalchemy");
    expect(r.code).toContain("from sqlalchemy import declarative_base, String, SqliteDatabase");
    expect(r.code).toContain("String()");
    expect(unmappedNames(r)).toEqual(["SqliteDatabase"]);
  });
});

describe("click <-> typer", () => {
  test("click -> typer: option/argument/echo rename, command unmapped; module members too", () => {
    const r = translateFramework(
      `from click import option, argument, echo, command\nname_opt = option("--name")\necho("hi")\n`,
      "click", "typer");
    expect(r.code).toContain("from typer import Option, Argument, echo, command");
    expect(r.code).toContain(`Option("--name")`);
    expect(unmappedNames(r)).toEqual(["command"]);
    const mod = translateFramework(
      `import click\nname_opt = click.option("--name")\nclick.echo("hi")\n`,
      "click", "typer");
    expect(mod.code).toContain("import typer");
    expect(mod.code).toContain(`typer.Option("--name")`);
    expect(mod.code).toContain(`typer.echo("hi")`);
  });

  test("typer -> click: Option/Argument/echo rename, Typer unmapped", () => {
    const r = translateFramework(
      `from typer import Option, Argument, echo, Typer\nname_opt = Option("--name")\necho("hi")\n`,
      "typer", "click");
    expect(r.code).toContain("from click import option, argument, echo, Typer");
    expect(r.code).toContain(`option("--name")`);
    expect(unmappedNames(r)).toEqual(["Typer"]);
  });
});

describe("puppeteer <-> playwright", () => {
  // Default+named in one import statement is refused by the TS lift, so
  // these use two import statements (same module, same rename path).
  test("puppeteer -> playwright: default -> chromium, KnownDevices -> devices, launch unmapped", () => {
    const r = translateFramework(
      `import puppeteer from "puppeteer";\nimport { KnownDevices, launch } from "puppeteer";\nconst browser = puppeteer.launch();\nconst phone = KnownDevices;\n`,
      "puppeteer", "playwright");
    expect(r.code).toContain(`import chromium, { devices, launch } from "playwright"`); // collapsed imports merge
    expect(r.code).toContain("chromium.launch()");
    expect(unmappedNames(r)).toEqual(["launch"]);
  });

  test("playwright -> puppeteer: chromium -> puppeteer, devices -> KnownDevices, firefox unmapped", () => {
    const r = translateFramework(
      `import { chromium, devices, firefox } from "playwright";\nconst browser = chromium.launch();\nconst phone = devices;\n`,
      "playwright", "puppeteer");
    expect(r.code).toContain(`import { puppeteer, KnownDevices, firefox } from "puppeteer"`);
    expect(r.code).toContain("puppeteer.launch()");
    expect(unmappedNames(r)).toEqual(["firefox"]);
  });
});

describe("moment <-> dayjs", () => {
  test("moment -> dayjs: default and Moment type rename, Duration unmapped", () => {
    const r = translateFramework(
      `import moment from "moment";\nimport { Moment, Duration } from "moment";\nconst now = moment();\n`,
      "moment", "dayjs");
    expect(r.code).toContain(`import dayjs, { Dayjs, Duration } from "dayjs"`); // collapsed imports merge
    expect(r.code).toContain("dayjs()");
    expect(unmappedNames(r)).toEqual(["Duration"]);
  });

  test("dayjs -> moment: default and Dayjs type rename, extend unmapped", () => {
    const r = translateFramework(
      `import dayjs from "dayjs";\nimport { Dayjs, extend } from "dayjs";\nconst now = dayjs();\n`,
      "dayjs", "moment");
    expect(r.code).toContain(`import moment, { Moment, extend } from "moment"`); // collapsed imports merge
    expect(r.code).toContain("moment()");
    expect(unmappedNames(r)).toEqual(["extend"]);
  });
});

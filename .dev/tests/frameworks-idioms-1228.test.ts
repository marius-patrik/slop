// Framework idiom deepening (2026-12-28): real API idiom mappings for the
// top frontend/backend frameworks, named T1/T2 loss, honest unmapped
// gaps. No new base/pairs: 498 base / 4552 pairs / 64 categories stay;
// alias entries 22987 -> 30100, note entries 32360 -> 65624,
// many-to-one collision inventory 665 -> 715 (new synonyms/concepts
// landing on shared targets, reported fw/alias-collision when exercised).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  frameworkAliasCollisions, frameworkPairCoverage, getAliasMap,
  listFrameworks, translateFramework, validateFrameworkRegistry,
} from "../../packages/kernel/src/frameworks";

const notes = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/note").map((e) => e.message);
const unmapped = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias-unmapped").map((e) => e.message);

describe("idioms registry accounting", () => {
  test("498 base / 4552 pairs / 64 categories unchanged; registry valid", () => {
    const cov = frameworkPairCoverage();
    expect(cov.base).toBe(498);
    expect(cov.pairs).toBe(4552);
    expect(Object.keys(cov.categories).length).toBe(64);
    expect(validateFrameworkRegistry()).toEqual([]);
    expect(frameworkAliasCollisions().length).toBe(715); // was 665
  });

  test("alias/note entry totals grew, calls shrank by the axum hand pair", () => {
    let aliases = 0, noteEntries = 0, calls = 0;
    for (const p of listFrameworks()) if (p.id.includes("->")) {
      aliases += Object.keys(p.aliases ?? {}).length;
      noteEntries += Object.keys(p.notes ?? {}).length;
      calls += Object.keys(p.calls ?? {}).length;
    }
    expect(aliases).toBe(30100); // was 22987
    expect(noteEntries).toBe(65624); // was 32360
    expect(calls).toBe(58); // was 60: express->axum app.get/post now alias to axum routing fns
  });

  test("no duplicate concept keys in frontend/backend member tables", () => {
    // A duplicate key in a concept object literal collapses silently in
    // JS (hono get: "app.get" was overwritten by get: "c.get"), so the
    // table source itself is checked.
    const src = readFileSync(new URL("../../packages/kernel/src/frameworks.ts", import.meta.url), "utf8");
    const region = src.slice(src.indexOf('defineGroup("frontend"'),
      src.indexOf("// ORM/DB."));
    for (const block of region.split(/\n  M\("/).slice(1)) {
      const name = block.split('"')[0];
      const body = block.split("\n  }),")[0]!.split("\n  }, [")[0]!;
      const keys = [...body.matchAll(/(?:^|[{,]\s)(\w+):\s*(?:"|\[)/gm)].map((m) => m[1]);
      expect([...new Set(keys)].length, `${name} duplicate concept keys`).toBe(keys.length);
    }
  });
});

describe("frontend idioms", () => {
  test("react -> vue: portal maps, useOptimistic unmapped with T2 note", () => {
    const r = translateFramework(
      `import { useState, useOptimistic, createPortal } from "react";\nconst [x, setX] = useState(0);`,
      "react", "vue");
    expect(r.code).toContain("Teleport");
    expect(r.code).toContain("useOptimistic"); // kept verbatim
    expect(unmapped(r).join()).toContain("useOptimistic");
    expect(notes(r).join()).toContain("T2 useOptimistic");
    expect(notes(r).join()).toContain("T1 portal/teleport");
  });

  test("vue -> angular: defineModel/onErrorCaptured map, KeepAlive/Teleport/defineSlots honest gaps", () => {
    const r = translateFramework(
      `import { defineModel, defineSlots, onErrorCaptured, Teleport, KeepAlive } from "vue";`,
      "vue", "angular");
    expect(r.code).toContain("model");
    expect(r.code).toContain("ErrorHandler");
    for (const gap of ["KeepAlive", "Teleport", "defineSlots"])
      expect(unmapped(r).join()).toContain(gap);
    expect(notes(r).join()).toContain("T2 KeepAlive");
    expect(notes(r).join()).toContain("T2 error capture");
    expect(notes(r).join()).toContain("T1 two-way binding");
  });

  test("svelte runes rename: $state/$derived -> ref/computed", () => {
    const r = translateFramework(
      `import { onMount } from "svelte";\nlet count = $state(0);\nlet doubled = $derived(count * 2);`,
      "svelte", "vue");
    expect(r.code).toContain("ref(0)");
    expect(r.code).toContain("computed(");
    expect(r.code).not.toContain("$state");
    expect(notes(r).join()).toContain("T1 memo/computed");
  });

  test("angular -> vue: signal/model/InjectionToken/DestroyRef idioms", () => {
    const r = translateFramework(
      `import { signal, model, InjectionToken, DestroyRef } from "@angular/core";`,
      "angular", "vue");
    expect(r.code).toContain("ref");
    expect(r.code).toContain("defineModel");
    expect(r.code).toContain("provide");
    expect(r.code).toContain("onScopeDispose");
    expect(notes(r).join()).toContain("T2 cleanup scope");
  });

  test("solid -> react: Portal maps, Show/createResource unmapped T2", () => {
    const r = translateFramework(
      `import { createSignal, createResource, Portal, Show } from "solid-js";`,
      "solid", "react");
    expect(r.code).toContain("createPortal");
    expect(unmapped(r).join()).toContain("Show");
    expect(unmapped(r).join()).toContain("createResource");
    expect(notes(r).join()).toContain("T2 Show");
    expect(notes(r).join()).toContain("T2 resource");
  });

  test("preact hooks stay an honest gap (preact/hooks, not core)", () => {
    const r = translateFramework(
      `import { useState, createElement } from "react";`, "react", "preact");
    expect(r.code).toContain("h");
    expect(unmapped(r).join()).toContain("useState");
  });
});

describe("backend idioms", () => {
  test("express -> hono: req.params/res.status idioms, app.get stays app.get", () => {
    const r = translateFramework(
      `import express from "express";\nconst app = express();\napp.get("/u/:id", (req, res) => res.status(200).json(req.params));`,
      "express", "hono");
    expect(getAliasMap("express", "hono")?.["app.get"]).toBe("app.get");
    expect(r.code).toContain("c.req.param");
    expect(r.code).toContain("c.status(200)");
    expect(notes(r).join()).toContain("T1 path params");
    expect(notes(r).join()).toContain("T1 status set");
  });

  test("express -> fastapi alias map: request/response idioms", () => {
    const m = getAliasMap("express", "fastapi")!;
    expect(m["req.params"]).toBe("request.path_params");
    expect(m["req.query"]).toBe("request.query_params");
    expect(m["req.body"]).toBe("request.json");
    expect(m["res.send"]).toBe("PlainTextResponse");
    expect(m["res.cookie"]).toBe("response.set_cookie");
  });

  test("django -> flask: render/Http404 map, get_object_or_404 unmapped, imports dedupe", () => {
    const r = translateFramework(
      `from django.shortcuts import render, get_object_or_404\nfrom django.http import JsonResponse, Http404\n`,
      "django", "flask");
    expect(r.code).toContain("render_template");
    expect(r.code).toContain("abort");
    expect(unmapped(r).join()).toContain("get_object_or_404");
    expect(notes(r).join()).toContain("T1 not found");
    // django.shortcuts + django.http both collapse to flask: one import.
    expect(r.code.match(/from flask import/g)?.length).toBe(1);
  });

  test("nestjs -> spring: binding decorators + guard, NotFoundException gap", () => {
    const r = translateFramework(
      `import { Controller, Get, Param, Body, UseGuards, NotFoundException } from "@nestjs/common";`,
      "nestjs", "spring", { allowLossy: true });
    const alias = r.report.entries.filter((e) => e.construct === "fw/alias")
      .map((e) => e.message).join("\n");
    expect(alias).toContain("Param -> PathVariable");
    expect(alias).toContain("Body -> RequestBody");
    expect(alias).toContain("UseGuards -> PreAuthorize");
    expect(unmapped(r).join()).toContain("NotFoundException");
    expect(notes(r).join()).toContain("T2 guard");
    expect(notes(r).join()).toContain("T1 path binding");
  });

  test("fastapi -> django alias map: HTTPException/Path/Query/UploadFile", () => {
    const m = getAliasMap("fastapi", "django")!;
    expect(m.HTTPException).toBe("Http404");
    expect(m.UploadFile).toBeUndefined(); // no django name: honest gap
    expect(getAliasMap("fastapi", "nestjs")?.Path).toBe("Param");
    expect(getAliasMap("fastapi", "nestjs")?.Query).toBe("Query");
    expect(getAliasMap("spring", "fastapi")?.PathVariable).toBe("Path");
    expect(getAliasMap("spring", "nestjs")?.RequestBody).toBe("Body");
  });

  test("gin/echo/fiber/chi context idioms", () => {
    expect(getAliasMap("gin", "echo")?.["c.Param"]).toBe("c.Param");
    expect(getAliasMap("gin", "fiber")?.["c.Param"]).toBe("c.Params");
    expect(getAliasMap("gin", "chi")?.["c.Param"]).toBe("chi.URLParam");
    expect(getAliasMap("chi", "gin")?.["middleware.Logger"]).toBe("gin.Logger");
    expect(getAliasMap("echo", "gin")?.["c.QueryParam"]).toBe("c.Query");
    expect(getAliasMap("fiber", "echo")?.["c.Get"]).toBe("c.Request.Header");
  });

  test("chi -> gin: middleware import collapses and dedupes, Logger maps", () => {
    const r = translateFramework(
      `package main\nimport (\n  "github.com/go-chi/chi/v5"\n  "github.com/go-chi/chi/v5/middleware"\n)\nfunc main() { r := chi.NewRouter(); r.Use(middleware.Logger) }\n`,
      "chi", "gin");
    expect(r.code).toContain("gin.Logger");
    expect(r.code.match(/github\.com\/gin-gonic\/gin/g)?.length).toBe(1);
    expect(notes(r).join()).toContain("T1 logger");
  });

  test("rails -> phoenix: params/session/cookies/flash idioms", () => {
    const m = getAliasMap("rails", "phoenix")!;
    expect(m.params).toBe("params");
    expect(m.session).toBe("get_session");
    expect(m.cookies).toBe("put_resp_cookie");
    expect(m.flash).toBe("put_flash");
    expect(m.head).toBe("put_status");
    expect(m["request.headers"]).toBe("get_req_header");
  });

  test("axum/actix extractors; express -> axum routing fns", () => {
    expect(getAliasMap("axum", "actix")?.Path).toBe("Path");
    expect(getAliasMap("axum", "actix")?.State).toBe("Data");
    expect(getAliasMap("express", "axum")?.["app.get"]).toBe("get");
    expect(getAliasMap("axum", "express")?.get).toBe("app.get");
  });

  test("session/cookie idioms carry security-review notes", () => {
    const r = translateFramework(
      `import express from "express";\nconst app = express();\napp.get("/", (req, res) => res.cookie("a", req.session));`,
      "express", "fastify");
    expect(r.code).toContain("reply.setCookie");
    expect(r.code).toContain("request.session");
    expect(notes(r).join()).toContain("security review");
  });
});

// MEGACOOK framework/lib expansion: category concept tables derive every
// ordered pair (frontend/meta/backend/orm/testing/e2e/state/css/build/
// mobile). Alias renames apply to import specifiers and use sites;
// concepts with no target counterpart stay verbatim, reported
// fw/alias-unmapped T1. Run: bun test tests/frameworks-megacook.test.ts
import { describe, expect, test } from "bun:test";
import {
  FRAMEWORK_GROUPS, getAliasMap, getFramework, listFrameworks,
  translateFramework,
} from "../../packages/kernel/src/index";

const unmapped = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias-unmapped")
    .map((e) => e.message.split(" ")[0]);
const aliasMsgs = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias").map((e) => e.message);

describe("megacook registry", () => {
  test("498 base + 4552 pairs; every category pair exists, alias-bearing", () => {
    const all = listFrameworks();
    const base = all.filter((f) => !f.id.includes("->"));
    const pairs = all.filter((f) => f.id.includes("->"));
    expect(base.length).toBe(498); // was 317 before megacook7
    expect(pairs.length).toBe(4552); // was 3094
    const ids = new Set(all.map((f) => f.id));
    let derived = 0;
    for (const members of Object.values(FRAMEWORK_GROUPS))
      for (const a of members) for (const b of members) {
        if (a === b) continue;
        derived++;
        expect(ids.has(`fw/${a}->${b}`)).toBe(true);
      }
    // 42+20+420+272+132+6+56+6+6+30+12 category pairs, cypress<->
    // playwright counted in both testing and e2e; the rest of the 1016
    // are hand pairs outside the categories (zod, lodash, ...).
    expect(derived).toBe(4554); // 4552 unique + cypress<->playwright in testing+e2e
    for (const p of pairs) {
      expect(Object.keys(p.imports).length).toBeGreaterThan(0);
      expect(Object.keys(p.aliases ?? {}).length).toBeGreaterThan(0);
      expect(p.lang).toBe(getFramework(p.id.split("->")[1]!).lang);
    }
    expect(FRAMEWORK_GROUPS.frontend).toEqual(
      ["react", "vue", "svelte", "angular", "solid", "preact", "qwik", "lit", "ember", "mithril", "inferno", "stencil"]);
    expect(FRAMEWORK_GROUPS.backend!.length).toBe(30);
    expect(FRAMEWORK_GROUPS.orm!.length).toBe(26);
    expect(getFramework("aspnet").lang).toBe("csharp");
    expect(getFramework("flutter").lang).toBe("dart");
    expect(getFramework("swiftui").lang).toBe("swift");
    expect(getFramework("compose").lang).toBe("kotlin");
    // Puppeteer is a driver, not a test runner: no unit-framework pairs.
    expect(getAliasMap("jest", "puppeteer")).toBeUndefined();
    expect(getAliasMap("cypress", "puppeteer")?.["cy.visit"]).toBe("page.goto");
  });
});

describe("frontend: qwik joins react/vue/svelte/angular/solid/preact", () => {
  test("react -> qwik: useState/useEffect rename, useReducer unmapped", () => {
    const r = translateFramework(
      `import { useState, useEffect, useReducer } from "react";\nconst a = useState(0);\nuseEffect(() => {});\n`,
      "react", "qwik");
    expect(r.code).toContain(`import { useSignal, useTask$, useReducer } from "@builder.io/qwik"`);
    expect(r.code).toContain("useSignal(0)");
    expect(unmapped(r)).toEqual(["useReducer"]);
    expect(r.report.tier).toBe("T1");
  });

  test("qwik -> solid and angular -> qwik, solid -> angular", () => {
    const solid = translateFramework(
      `import { useSignal, useComputed$, component$ } from "@builder.io/qwik";\nconst a = useSignal(0);\n`,
      "qwik", "solid");
    expect(solid.code).toContain(`import { createSignal, createMemo, component$ } from "solid-js"`);
    expect(unmapped(solid)).toEqual(["component$"]);
    const qwik = translateFramework(
      `import { signal, computed, inject } from "@angular/core";\nconst a = signal(0);\n`,
      "angular", "qwik");
    expect(qwik.code).toContain(`import { useSignal, useComputed$, useContext } from "@builder.io/qwik"`);
    const angular = translateFramework(
      `import { createSignal, Show } from "solid-js";\nconst a = createSignal(0);\n`,
      "solid", "angular");
    expect(angular.code).toContain(`from "@angular/core"`);
    expect(angular.code).toContain("signal(0)");
    expect(unmapped(angular)).toEqual(["Show"]);
  });
});

describe("meta: next/nuxt/sveltekit/remix/astro", () => {
  test("next -> nuxt: Link -> NuxtLink, subpath imports collapse, useParams unmapped", () => {
    const r = translateFramework(
      `import Link from "next/link";\nimport { useRouter, useParams } from "next/navigation";\nconst el = Link({});\n`,
      "next", "nuxt");
    expect(r.code).toContain(`import NuxtLink, { useRouter, useParams } from "#app"`); // collapsed imports merge
    expect(r.code).toContain("NuxtLink({})");
    expect(unmapped(r)).toEqual(["useParams"]);
  });

  test("nuxt -> remix, remix -> sveltekit, sveltekit -> astro, astro -> next", () => {
    const remix = translateFramework(
      `import { useFetch, navigateTo, NuxtLink } from "#app";\nconst d = useFetch("/api");\nnavigateTo("/x");\n`,
      "nuxt", "remix");
    expect(remix.code).toContain(`import { useLoaderData, useNavigate, Link } from "@remix-run/react"`);
    expect(remix.code).toContain("useNavigate(\"/x\")");
    const kit = translateFramework(
      `import { Link, useNavigate, useLoaderData } from "@remix-run/react";\nconst n = useNavigate();\n`,
      "remix", "sveltekit");
    expect(kit.code).toContain("goto()");
    expect(unmapped(kit)).toEqual(["Link", "useLoaderData"]);
    const astro = translateFramework(
      `import { goto } from "$app/navigation";\ngoto("/x");\n`, "sveltekit", "astro");
    expect(astro.code).toContain(`import { navigate } from "astro:content"`);
    expect(astro.code).toContain(`navigate("/x")`);
    const next = translateFramework(
      `import { getCollection, getStaticPaths } from "astro:content";\nconst p = getCollection("blog");\n`,
      "astro", "next");
    expect(next.code).toContain("getServerSideProps");
    expect(unmapped(next)).toEqual(["getCollection"]);
  });
});

describe("backend: laravel/spring/aspnet join, cross-language any->any", () => {
  test("aspnet -> express: WebApplication/MapGet/Run rename", () => {
    const r = translateFramework(
      `using Microsoft.AspNetCore.Builder;\nvar app = WebApplication.CreateBuilder();\napp.MapGet("/h", handler);\napp.Run();\n`,
      "aspnet", "express");
    expect(r.code).toContain(`from "express"`);
    expect(r.code).toContain(`app.get("/h", handler)`);
    expect(r.code).toContain("app.listen()");
    expect(aliasMsgs(r)).toContain("WebApplication -> express (1 use)");
  });

  test("laravel -> express: Route::get/post rename, facade import unmapped", () => {
    const r = translateFramework(
      `<?php\nuse Illuminate\\Support\\Facades\\Route;\nRoute::get("/h", handler);\nRoute::post("/h", handler);\n`,
      "laravel", "express");
    expect(r.code).toContain(`app.get("/h", handler)`);
    expect(r.code).toContain(`app.post("/h", handler)`);
    expect(r.report.entries.some((e) => e.construct === "fw/import"
      && e.message === "Facades_Route -> express")).toBe(true);
  });

  test("django -> axum and rails -> django (pairs that did not exist)", () => {
    const axum = translateFramework(
      `from django.http import JsonResponse\ndef view(request):\n    return JsonResponse({})\n`,
      "django", "axum");
    expect(axum.code).toContain("use axum::Json;");
    expect(axum.code).toContain("return Json(");
    const django = translateFramework(
      `require "action_controller"\nclass C < ActionController::Base\n  def index\n    render json: users\n  end\nend\n`,
      "rails", "django");
    expect(django.code).toContain("import django.http");
    expect(django.code).toContain("JsonResponse(");
  });

  test("spring -> aspnet imports rewrite; nest Get stays unmapped vs django", () => {
    const r = translateFramework(
      `import org.springframework.boot.SpringApplication;\nimport org.springframework.web.bind.annotation.GetMapping;\nString h() { return "ok"; }\n`,
      "spring", "aspnet");
    expect(r.report.entries.filter((e) => e.construct === "fw/import")
      .map((e) => e.message)).toContain(
        "org.springframework.boot.SpringApplication -> Microsoft.AspNetCore.Builder");
    expect(getAliasMap("nestjs", "django")?.["res.json"]).toBe("JsonResponse");
    expect(getAliasMap("nestjs", "django")?.Get).toBeUndefined();
    expect(getAliasMap("spring", "nestjs")?.GetMapping).toBe("Get");
  });
});

describe("orm/db", () => {
  test("typeorm -> sequelize: DataSource/OneToMany rename, Entity/Column unmapped", () => {
    const r = translateFramework(
      `import { DataSource, Entity, Column, OneToMany } from "typeorm";\nconst ds = DataSource({});\n`,
      "typeorm", "sequelize");
    expect(r.code).toContain(`import { Sequelize, Entity, Column, hasMany } from "sequelize"`);
    expect(unmapped(r)).toEqual(["Column", "Entity"]);
  });

  test("mongoose -> knex, knex -> kysely (collision reported), gorm -> diesel", () => {
    const knex = translateFramework(
      `import mongoose from "mongoose";\nimport { Schema } from "mongoose";\nconst s = Schema({});\n`,
      "mongoose", "knex");
    expect(knex.code).toContain(`import knex, { Schema } from "knex"`); // collapsed imports merge
    expect(unmapped(knex)).toEqual(["Schema"]);
    const kysely = translateFramework(
      `import knex from "knex";\nconst db = knex({});\nconst t = knex.transaction();\n`,
      "knex", "kysely");
    expect(kysely.code).toContain(`import Kysely from "kysely"`);
    expect(kysely.code).toContain("db.transaction()");
    expect(kysely.report.entries.some(
      (e) => e.construct === "fw/alias-collision")).toBe(true);
    const diesel = translateFramework(
      `package main\nimport "gorm.io/gorm"\nfunc main() { db := gorm.Open(d) }\n`,
      "gorm", "diesel");
    expect(diesel.code).toContain("PgConnection::establish(d)");
  });

  test("ecto -> activerecord Repo.get -> find; hibernate -> efcore imports", () => {
    const r = translateFramework(
      `defmodule User do\n  use Ecto.Schema\n  def q do\n    Repo.get(User, 1)\n  end\nend\n`,
      "ecto", "activerecord");
    expect(r.code).toContain(`require "active_record"`);
    expect(r.code).toContain("find(User, 1)");
    const ef = translateFramework(
      `import org.hibernate.SessionFactory;\nimport jakarta.persistence.Entity;\nclass User { String name; }\n`,
      "hibernate", "efcore");
    expect(ef.report.entries.filter((e) => e.construct === "fw/import")
      .map((e) => e.message)).toContain(
        "org.hibernate.SessionFactory -> Microsoft.EntityFrameworkCore");
    expect(getAliasMap("prisma", "eloquent")?.["prisma.$transaction"])
      .toBe("DB.transaction");
  });
});

describe("testing + e2e", () => {
  test("mocha -> vitest: it -> test, before -> beforeAll", () => {
    const r = translateFramework(
      `import { describe, it, before } from "mocha";\ndescribe("x", () => { it("y", () => {}); });\n`,
      "mocha", "vitest");
    expect(r.code).toContain(`import { describe, test, beforeAll } from "vitest"`);
    expect(r.code).toContain(`test("y"`);
  });

  test("pytest -> jest unmapped fixture/raises; rspec -> exunit; phpunit -> junit", () => {
    const jest = translateFramework(
      `from pytest import fixture, raises\ndef check():\n    return raises(ValueError)\n`,
      "pytest", "jest");
    expect(jest.code).toContain(`from "@jest/globals"`);
    expect(unmapped(jest)).toEqual(["fixture", "raises"]);
    const exunit = translateFramework(
      `require "rspec"\ndescribe "x" do\n  it "y" do\n    expect(1)\n  end\nend\n`,
      "rspec", "exunit");
    expect(exunit.code).toContain(`test("y"`);
    expect(exunit.code).toContain("assert(1)");
    const junit = translateFramework(
      `<?php\nuse PHPUnit\\Framework\\TestCase;\nclass T extends TestCase { public function testX() { $this->assertEquals(1, 1); } }\n`,
      "phpunit", "junit");
    expect(junit.code).toContain("assertEquals(1, 1)");
    expect(unmapped(junit)).toEqual(["TestCase"]);
  });

  test("cypress -> playwright: cy.visit/cy.get rename; junit -> xunit assert", () => {
    const r = translateFramework(
      `import { it } from "cypress";\nit("y", () => { cy.visit("/"); cy.get(".a"); });\n`,
      "cypress", "playwright");
    expect(r.code).toContain(`from "@playwright/test"`);
    expect(r.code).toContain(`page.goto("/")`);
    expect(r.code).toContain(`page.locator(".a")`);
    const xunit = translateFramework(
      `import org.junit.jupiter.api.Test;\nclass T { void t() { assertEquals(1, 1); } }\n`,
      "junit", "xunit");
    expect(xunit.code).toContain("Assert.Equal(1, 1)");
  });
});

describe("state", () => {
  test("redux -> zustand, pinia -> vuex, jotai -> mobx, xstate -> redux", () => {
    const zustand = translateFramework(
      `import { configureStore, createSlice } from "@reduxjs/toolkit";\nconst s = configureStore({});\n`,
      "redux", "zustand");
    expect(zustand.code).toContain(`import { create, createSlice } from "zustand"`);
    expect(unmapped(zustand)).toEqual(["createSlice"]);
    const vuex = translateFramework(
      `import { defineStore, createPinia } from "pinia";\nconst useMain = defineStore("main", {});\n`,
      "pinia", "vuex");
    expect(vuex.code).toContain(`import { createStore, createPinia } from "vuex"`);
    expect(unmapped(vuex)).toEqual(["createPinia"]);
    const mobx = translateFramework(
      `import { atom, useAtom } from "jotai";\nconst a = atom(0);\n`,
      "jotai", "mobx");
    expect(mobx.code).toContain(`import { observable, useAtom } from "mobx"`);
    expect(unmapped(mobx)).toEqual(["useAtom"]);
    const redux = translateFramework(
      `import { createMachine, assign } from "xstate";\nconst m = createMachine({});\n`,
      "xstate", "redux");
    expect(redux.code).toContain("createAction");
    expect(unmapped(redux)).toEqual(["createMachine"]);
    expect(getAliasMap("ngrx", "redux")?.createAction).toBe("createAction");
    expect(getAliasMap("zustand", "pinia")?.create).toBe("defineStore");
  });
});

describe("css utility + preprocessor", () => {
  test("unocss -> windicss defineConfig identity, presetUno unmapped", () => {
    const r = translateFramework(
      `import { defineConfig, presetUno } from "unocss";\nconst c = defineConfig({});\n`,
      "unocss", "windicss");
    expect(r.code).toContain(`from "windicss/helpers"`);
    expect(r.code).toContain("defineConfig({})");
    expect(unmapped(r)).toEqual(["presetUno"]);
    expect(aliasMsgs(r)).toEqual([]);
  });

  test("tailwind -> unocss plugin -> UnoCSS; sass -> less compileString use site", () => {
    const uno = translateFramework(
      `import plugin from "tailwindcss/plugin";\nconst p = plugin(() => {});\n`,
      "tailwind", "unocss");
    expect(uno.code).toContain("UnoCSS(() =>");
    const less = translateFramework(
      `import { compileString } from "sass";\nconst r = compileString(".a {}");\n`,
      "sass", "less");
    expect(less.code).toContain(`less.render(".a {}")`);
    // Dotted target cannot rename the specifier: reported, not silent.
    expect(unmapped(less)).toEqual(["compileString"]);
    const stylus = translateFramework(
      `import less from "less";\nconst r = less.render(".a {}");\n`,
      "less", "stylus");
    expect(stylus.code).toContain(`stylus.render(".a {}")`);
  });
});

describe("build", () => {
  test("vite -> webpack, rollup -> vite, esbuild -> parcel, webpack -> turbopack", () => {
    const webpack = translateFramework(
      `import { defineConfig, build, createServer } from "vite";\nconst c = defineConfig({});\nbuild({});\n`,
      "vite", "webpack");
    expect(webpack.code).toContain(`import { Configuration, webpack, DevServer } from "webpack"`);
    const vite = translateFramework(
      `import { defineConfig, rollup } from "rollup";\nconst c = defineConfig({});\nrollup({});\n`,
      "rollup", "vite");
    expect(vite.code).toContain(`import { defineConfig, build } from "vite"`);
    const parcel = translateFramework(
      `import { build, serve } from "esbuild";\nbuild({});\n`, "esbuild", "parcel");
    expect(parcel.code).toContain(`import { Parcel, serve } from "@parcel/core"`);
    expect(unmapped(parcel)).toEqual(["serve"]);
    const turbo = translateFramework(
      `import webpack from "webpack";\nimport { Configuration } from "webpack";\nconst c = webpack({});\n`,
      "webpack", "turbopack");
    expect(turbo.code).toContain(`import webpack, { NextConfig } from "next"`); // collapsed imports merge
    expect(unmapped(turbo)).toEqual(["webpack"]);
  });
});

describe("mobile: reactnative/flutter/swiftui/compose", () => {
  test("reactnative -> flutter: View/FlatList rename, StyleSheet unmapped", () => {
    const r = translateFramework(
      `import { View, Text, FlatList, StyleSheet } from "react-native";\nconst list = FlatList({});\n`,
      "reactnative", "flutter");
    expect(r.code).toContain("show Container, Text, ListView, StyleSheet");
    expect(r.code).toContain("ListView({})");
    expect(unmapped(r)).toEqual(["StyleSheet"]);
  });

  test("flutter -> swiftui/compose, swiftui -> compose List -> LazyColumn", () => {
    const swiftui = translateFramework(
      `import "package:flutter/material.dart";\nvoid main() { runApp(MaterialApp()); }\n`,
      "flutter", "swiftui");
    expect(swiftui.code).toContain("import SwiftUI");
    expect(swiftui.code).toContain("runApp(App())");
    const compose = translateFramework(
      `import "package:flutter/material.dart";\nvoid main() { runApp(MaterialApp()); }\n`,
      "flutter", "compose");
    expect(compose.code).toContain("import androidx.compose.material3");
    expect(compose.code).toContain("runApp(setContent())");
    const lazy = translateFramework(
      `func view() { return Text("hi") }\nfunc list() { return List(items) }\n`,
      "swiftui", "compose");
    expect(lazy.code).toContain("LazyColumn(items)");
    expect(lazy.code).toContain(`Text("hi")`); // identity concept
    expect(getAliasMap("compose", "swiftui")?.remember).toBe("State");
    expect(getAliasMap("reactnative", "compose")?.TextInput).toBe("TextField");
  });
});

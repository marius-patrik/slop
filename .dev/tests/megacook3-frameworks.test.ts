// MEGACOOK3 frameworks deepen: gap categories (http/validation/dates/
// cli/charts/ui/routing/forms/query/utility/data/css-in-js), expanded
// frontend/meta/backend/orm/testing/state/build/mobile, lifecycle/
// hooks/routing/middleware concepts with T1/T2 notes, alias-collision
// fixes (many-to-one collapse, orphaned default alias, load-time
// concept-claim guard). Alias-level only: every rename T1, concepts
// with no counterpart stay verbatim + fw/alias-unmapped.
// Run: bun test tests/megacook3-frameworks.test.ts
import { describe, expect, test } from "bun:test";
import {
  FRAMEWORK_GROUPS, getAliasMap, getFramework, listFrameworks,
  translateFramework,
} from "../../packages/kernel/src/index";

const unmapped = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias-unmapped")
    .map((e) => e.message.split(" ")[0]);
const notes = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/note").map((e) => e.message);

describe("megacook3 registry", () => {
  test("498 base + 4552 pairs = 5050; every category pair alias+notes bearing", () => {
    const all = listFrameworks();
    const base = all.filter((f) => !f.id.includes("->"));
    const pairs = all.filter((f) => f.id.includes("->"));
    expect(base.length).toBe(498); // was 317 before megacook7
    expect(pairs.length).toBe(4552); // was 3094 before megacook7
    expect(all.length).toBe(5050);
    const ids = new Set(all.map((f) => f.id));
    let derived = 0;
    for (const members of Object.values(FRAMEWORK_GROUPS))
      for (const a of members) for (const b of members) {
        if (a === b) continue;
        derived++;
        expect(ids.has(`fw/${a}->${b}`)).toBe(true);
      }
    // Category pairs sum to 4554; cypress<->playwright counted in both
    // testing and e2e, and every former hand pair (zod/valibot, lodash,
    // axios/requests/httpx, polars/pandas, click/typer, moment/dayjs)
    // now lives inside a category, so 4554 - 2 = 4552 exactly.
    expect(derived).toBe(4554);
    for (const p of pairs) {
      expect(Object.keys(p.imports).length).toBeGreaterThan(0);
      expect(Object.keys(p.aliases ?? {}).length).toBeGreaterThan(0);
      expect(Object.keys(p.notes ?? {}).length).toBeGreaterThan(0);
      expect(p.lang).toBe(getFramework(p.id.split("->")[1]!).lang);
    }
    expect(Object.keys(FRAMEWORK_GROUPS).sort()).toEqual([
      "analytics", "animation", "auth", "backend", "build", "cache",
      "charts", "cli", "compression", "cron", "css-in-js",
      "css-preprocessor", "css-utility", "csv", "data", "dates",
      "dbdriver", "decimal", "di", "e2e", "editor", "email",
      "errortracking", "featureflags", "forms", "frontend", "graphics",
      "graphql", "hashing", "http", "i18n", "idgen", "image", "jwt",
      "llm", "logging", "maps", "markdown", "messaging", "meta", "ml",
      "mobile", "mocking", "orm", "payments", "pdf", "query", "queue",
      "realtime", "routing", "rpc", "search", "serialization", "sms",
      "spreadsheet", "state", "storage", "templating", "terminalui",
      "testing", "ui", "utility", "validation", "vectordb",
    ]);
    expect(FRAMEWORK_GROUPS.frontend!.length).toBe(12);
    expect(FRAMEWORK_GROUPS.backend!.length).toBe(30);
    expect(FRAMEWORK_GROUPS.orm!.length).toBe(26);
    expect(FRAMEWORK_GROUPS.http!.length).toBe(10);
    expect(FRAMEWORK_GROUPS.ui!.length).toBe(8);
    // Cross-category pairs still have no preset, reported not faked.
    expect(getAliasMap("axios", "vue")).toBeUndefined();
    expect(getAliasMap("mui", "express")).toBeUndefined();
  });
});

describe("alias collisions", () => {
  test("many-to-one collapse in one module is reported (useState+useRef -> ref)", () => {
    const r = translateFramework(
      `import { useState, useRef } from "react";\nconst a = useState(0);\nconst b = useRef(1);\n`,
      "react", "vue");
    expect(r.code).toContain(`import { ref } from "vue"`);
    expect(r.report.entries.some((e) => e.construct === "fw/alias-collision"
      && e.message.includes("ref"))).toBe(true);
    // One of them alone is not a collision.
    const single = translateFramework(
      `import { useState } from "react";\nconst a = useState(0);\n`, "react", "vue");
    expect(single.report.entries.some(
      (e) => e.construct === "fw/alias-collision")).toBe(false);
  });

  test("orphaned default alias reported when dotted uses renamed (plt, _)", () => {
    const charts = translateFramework(
      `import matplotlib.pyplot as plt\ndef f():\n    plt.plot(x, y)\n`,
      "matplotlib", "recharts");
    expect(charts.code).toContain("LineChart(x, y)");
    expect(unmapped(charts)).toEqual(["plt"]);
    const util = translateFramework(
      `import _ from "lodash";\nconst m = _.map(xs, f);\n`, "lodash", "ramda");
    expect(util.code).toContain("map(xs, f)");
    expect(unmapped(util)).toEqual(["_"]);
    expect(notes(util).some((n) => n.startsWith("T1 utility"))).toBe(true);
  });
});

describe("http: axios/got/ky/superagent/requests/httpx/aiohttp/reqwest/faraday/guzzle", () => {
  test("axios -> got root+verb rename with T1 note; ky -> axios", () => {
    const got = translateFramework(
      `import axios from "axios";\nconst r = axios.get("/x");\n`, "axios", "got");
    expect(got.code).toContain(`import got from "got"`);
    expect(got.code).toContain(`got.get("/x")`);
    expect(notes(got).some((n) => n.startsWith("T1 http"))).toBe(true);
    const axios = translateFramework(
      `import ky from "ky";\nconst r = ky.get("/x");\n`, "ky", "axios");
    expect(axios.code).toContain(`axios.get("/x")`);
  });

  test("cross-language pairs exist at alias level", () => {
    expect(getAliasMap("guzzle", "axios")?.["client.get"]).toBe("axios.get");
    expect(getAliasMap("reqwest", "axios")?.["reqwest.get"]).toBe("axios.get");
    expect(getAliasMap("faraday", "requests")?.["Faraday.get"]).toBe("requests.get");
    expect(getAliasMap("superagent", "ky")?.["superagent.agent"]).toBe("ky.create");
    expect(getAliasMap("requests", "aiohttp")?.["requests.get"]).toBe("session.get");
    expect(getFramework("aiohttp").lang).toBe("python");
    expect(getFramework("reqwest").lang).toBe("rust");
  });
});

describe("validation: zod/valibot/yup/joi/arktype/ajv/pydantic/marshmallow", () => {
  test("zod -> yup builders rename, z namespace unmapped; yup -> joi dotted", () => {
    const yup = translateFramework(
      `import { z } from "zod";\nconst s = z.string();\nconst o = z.object({});\n`,
      "zod", "yup");
    expect(yup.code).toContain("string()");
    expect(unmapped(yup)).toEqual(["z"]);
    const joi = translateFramework(
      `import { string } from "yup";\nconst s = string();\n`, "yup", "joi");
    expect(joi.code).toContain("Joi.string()");
    // Dotted target cannot rename the specifier: reported, not silent.
    expect(unmapped(joi)).toContain("string");
  });

  test("ajv -> zod validate renames, Ajv unmapped; pydantic/marshmallow base", () => {
    const zod = translateFramework(
      `import Ajv from "ajv";\nconst ajv = Ajv();\nconst v = ajv.validate(schema, data);\n`,
      "ajv", "zod");
    expect(zod.code).toContain("schema.parse(schema, data)");
    expect(unmapped(zod)).toEqual(["Ajv"]);
    expect(getAliasMap("arktype", "valibot")?.["schema.assert"]).toBe("parse");
    expect(getAliasMap("marshmallow", "pydantic")?.Schema).toBe("BaseModel");
    expect(getAliasMap("pydantic", "marshmallow")?.BaseModel).toBe("Schema");
  });
});

describe("dates: moment/dayjs/datefns/luxon/tempo", () => {
  test("datefns -> luxon use sites rename, specifiers reported; tempo -> datefns", () => {
    const luxon = translateFramework(
      `import { format, addDays } from "date-fns";\nconst s = format(d, "yyyy");\nconst e = addDays(d, 1);\n`,
      "datefns", "luxon");
    expect(luxon.code).toContain("d.toFormat(d,");
    expect(luxon.code).toContain("d.plus(d, 1)");
    expect(unmapped(luxon)).toEqual(["addDays", "format"]);
    expect(notes(luxon).some((n) => n.includes("format tokens"))).toBe(true);
    const fns = translateFramework(
      `import { format, parse, addDay } from "@formkit/tempo";\nconst s = format(d, "yyyy");\n`,
      "tempo", "datefns");
    expect(fns.code).toContain(`import { format, parseISO, add } from "date-fns"`);
  });
});

describe("cli: click/typer/commander/yargs/argparse/cobra/clap/thor", () => {
  test("yargs -> commander app rename; cross-language alias maps", () => {
    const r = translateFramework(
      `import yargs from "yargs";\nconst p = yargs.option("port", {});\n`,
      "yargs", "commander");
    expect(r.code).toContain(`import Command from "commander"`);
    expect(getAliasMap("cobra", "clap")?.["cobra.Command"]).toBe("Command");
    expect(getAliasMap("thor", "click")?.say).toBe("echo");
    expect(getAliasMap("commander", "cobra")?.["program.command"]).toBe("cobra.Command");
    expect(getAliasMap("argparse", "click")?.["parser.add_argument"]).toBe("argument");
    // Hand click<->typer specifics survive category derivation.
    expect(getAliasMap("click", "typer")?.["click.option"]).toBe("typer.Option");
  });
});

describe("charts: chartjs/echarts/recharts/d3/plotly/matplotlib/highcharts/apexcharts", () => {
  test("matplotlib -> recharts, echarts -> apexcharts T2 root note", () => {
    const re = translateFramework(
      `import matplotlib.pyplot as plt\ndef f():\n    plt.plot(x, y)\n    plt.bar(a, b)\n`,
      "matplotlib", "recharts");
    expect(re.code).toContain("LineChart(x, y)");
    expect(re.code).toContain("BarChart(a, b)");
    const apex = translateFramework(
      `import * as echarts from "echarts";\nconst c = echarts.init(el);\n`,
      "echarts", "apexcharts");
    expect(apex.code).toContain("ApexCharts(el)");
    expect(notes(apex).some((n) => n.startsWith("T2 chart root"))).toBe(true);
    expect(getAliasMap("recharts", "d3")?.LineChart).toBe("line");
    expect(getAliasMap("chartjs", "highcharts")?.Chart).toBe("Highcharts.chart");
  });
});

describe("ui: mui/antd/chakra/mantine/radix/vuetify/elementplus/primereact", () => {
  test("mui -> vuetify component renames; radix identity vs mui", () => {
    const r = translateFramework(
      `import { Button, TextField, Dialog } from "@mui/material";\nconst b = Button({});\n`,
      "mui", "vuetify");
    expect(r.code).toContain(`import { VBtn, VTextField, VDialog } from "vuetify"`);
    expect(r.code).toContain("VBtn({})");
    expect(notes(r).some((n) => n.startsWith("T1 dialog"))).toBe(true);
    expect(getAliasMap("antd", "elementplus")?.Modal).toBe("ElDialog");
    expect(getAliasMap("primereact", "mui")?.Dropdown).toBe("Select");
    expect(getAliasMap("radix", "chakra")?.DropdownMenu).toBe("Menu");
  });
});

describe("routing/forms/query", () => {
  test("reactrouter -> vuerouter Link renames, hooks unmapped", () => {
    const r = translateFramework(
      `import { Link, useNavigate, useParams } from "react-router-dom";\nconst n = useNavigate();\n`,
      "reactrouter", "vuerouter");
    expect(r.code).toContain("RouterLink");
    expect(unmapped(r)).toEqual(["useNavigate", "useParams"]);
    expect(getAliasMap("wouter", "tanstackrouter")?.useLocation).toBe("useRouterState");
  });

  test("reacthookform -> formik, formik -> veevalidate", () => {
    const formik = translateFramework(
      `import { useForm, Controller } from "react-hook-form";\nconst f = useForm();\n`,
      "reacthookform", "formik");
    expect(formik.code).toContain("useFormik()");
    expect(unmapped(formik)).toEqual(["Controller"]);
    const vee = translateFramework(
      `import { Formik, Field, ErrorMessage } from "formik";\nconst f = Formik({});\n`,
      "formik", "veevalidate");
    expect(vee.code).toContain("useField");
    expect(unmapped(vee)).toEqual(["Formik"]);
  });

  test("reactquery -> swr, apollo -> urql", () => {
    const swr = translateFramework(
      `import { useQuery, useMutation, QueryClient } from "@tanstack/react-query";\nconst q = useQuery({});\n`,
      "reactquery", "swr");
    expect(swr.code).toContain("useSWR({})");
    expect(unmapped(swr)).toEqual(["QueryClient"]);
    const urql = translateFramework(
      `import { useQuery, ApolloClient, gql } from "@apollo/client";\nconst q = useQuery(DOC);\n`,
      "apollo", "urql");
    expect(urql.code).toContain(`import { useQuery, Client, gql } from "urql"`);
  });
});

describe("utility/data/css-in-js", () => {
  test("ramda -> lodash map renames dotted, curry/prop unmapped", () => {
    const r = translateFramework(
      `import { map, prop, curry } from "ramda";\nconst m = map(f, xs);\n`,
      "ramda", "lodash");
    expect(r.code).toContain("_.map(f, xs)");
    expect(unmapped(r)).toContain("curry");
    expect(getAliasMap("radash", "lodash")?.group).toBe("_.groupBy");
  });

  test("data alias maps; styledcomponents -> pandacss", () => {
    expect(getAliasMap("polars", "xarray")?.DataFrame).toBe("Dataset");
    expect(getAliasMap("numpy", "xarray")?.["np.mean"]).toBe("ds.mean");
    expect(getAliasMap("pandas", "polars")?.["df.groupby"]).toBe("df.group_by");
    const panda = translateFramework(
      `import styled from "styled-components";\nimport { css, keyframes } from "styled-components";\nconst b = styled.button;\n`,
      "styledcomponents", "pandacss");
    expect(panda.code).toContain("defineKeyframes");
    expect(getAliasMap("stitches", "emotion")?.globalCss).toBe("Global");
  });
});

describe("expanded categories: lifecycle/hooks/routing/middleware", () => {
  test("frontend lit/ember/mithril join; lifecycle notes fire", () => {
    const react = translateFramework(
      `import { LitElement, html } from "lit";\nconst t = html;\n`, "lit", "react");
    expect(react.code).toContain(`import { Component, createElement } from "react"`);
    const mithril = translateFramework(
      `import m from "mithril";\nconst v = m("div");\n`, "mithril", "react");
    expect(mithril.code).toContain(`createElement("div")`);
    expect(getAliasMap("ember", "vue")?.tracked).toBe("ref");
    expect(getAliasMap("vue", "svelte")?.onMounted).toBe("onMount");
    expect(getAliasMap("angular", "solid")?.OnDestroy).toBe("onCleanup");
    expect(getAliasMap("react", "solid")?.Suspense).toBe("Suspense");
  });

  test("meta gatsby/solidstart join; middleware concept", () => {
    const remix = translateFramework(
      `import { A, useNavigate, createAsync } from "@solidjs/router";\nconst n = useNavigate();\n`,
      "solidstart", "remix");
    expect(remix.code).toContain("Link");
    expect(remix.code).toContain("useLoaderData");
    expect(getAliasMap("next", "nuxt")?.NextResponse).toBe("defineNuxtRouteMiddleware");
    expect(getAliasMap("gatsby", "astro")?.navigate).toBe("navigate");
  });

  test("backend starlette/tornado/slim/ktor/vapor join; middleware/router concepts", () => {
    const express = translateFramework(
      `from starlette.responses import JSONResponse\ndef view(request):\n    return JSONResponse({})\n`,
      "starlette", "express");
    expect(express.code).toContain("res.json({})");
    expect(getAliasMap("vapor", "express")?.["app.middleware.use"]).toBe("app.use");
    expect(getAliasMap("slim", "laravel")?.["app.addMiddleware"]).toBe("Route.middleware");
    expect(getAliasMap("express", "gin")?.["express.Router"]).toBe("r.Group");
    expect(getAliasMap("fastapi", "flask")?.APIRouter).toBe("Blueprint");
    expect(getAliasMap("hono", "express")?.cors).toBeUndefined();
    const ktor = translateFramework(
      `fun main() { get("/h") { } }\n`, "ktor", "express");
    expect(ktor.code).toContain(`app.get("/h")`);
  });

  test("orm mikroorm/tortoise/djangoorm join; hook concept", () => {
    const typeorm = translateFramework(
      `import { MikroORM, Entity, Property } from "@mikro-orm/core";\nconst o = MikroORM({});\n`,
      "mikroorm", "typeorm");
    expect(typeorm.code).toContain("DataSource({})");
    expect(notes(typeorm).some((n) => n.startsWith("T2 client/schema"))).toBe(true);
    expect(getAliasMap("djangoorm", "peewee")?.["models.CharField"]).toBe("CharField");
    expect(getAliasMap("mongoose", "sequelize")?.["schema.pre"]).toBe("beforeCreate");
    expect(getAliasMap("tortoise", "djangoorm")?.["fields.CharField"]).toBe("models.CharField");
  });

  test("testing ava/jasmine, state recoil/valtio/nanostores, build rspack, mobile ionic", () => {
    const vitest = translateFramework(
      `import test from "ava";\ntest("x", t => { t.is(1, 1); });\n`, "ava", "vitest");
    expect(vitest.code).toContain("expect(1, 1)");
    const jest = translateFramework(
      `import { describe, it, expect } from "jasmine";\ndescribe("x", () => { it("y", () => {}); });\n`,
      "jasmine", "jest");
    expect(jest.code).toContain(`test("y"`);
    const zustand = translateFramework(
      `import { proxy, useSnapshot } from "valtio";\nconst s = proxy({});\n`,
      "valtio", "zustand");
    expect(zustand.code).toContain("create({})");
    expect(unmapped(zustand)).toEqual(["useSnapshot"]);
    expect(getAliasMap("recoil", "jotai")?.useRecoilState).toBe("useAtom");
    expect(getAliasMap("nanostores", "mobx")?.computed).toBe("computed");
    const vite = translateFramework(
      `import { rspack } from "@rspack/core";\nconst c = rspack({});\n`,
      "rspack", "vite");
    expect(vite.code).toContain("build({})");
    const rn = translateFramework(
      `import { IonButton, IonInput, IonList } from "@ionic/react";\nconst b = IonButton({});\n`,
      "ionic", "reactnative");
    expect(rn.code).toContain("Button({})");
    expect(rn.code).toContain("FlatList");
  });
});

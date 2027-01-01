// MEGACOOK4 frameworks: new categories auth/i18n/animation/graphics/
// maps + deepened routing/state/forms/testing/e2e/orm/charts, registry
// validation and alias-collision inventory. Alias-level only: every
// rename T1, concepts with no counterpart stay verbatim +
// fw/alias-unmapped, T1/T2 concept notes surface as fw/note.
// Run: bun test tests/megacook4-frameworks.test.ts
import { describe, expect, test } from "bun:test";
import {
  FRAMEWORK_GROUPS, frameworkAliasCollisions, getAliasMap, getFramework,
  listFrameworks, translateFramework, validateFrameworkRegistry,
} from "../../packages/kernel/src/index";

const unmapped = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias-unmapped")
    .map((e) => e.message.split(" ")[0]);
const notes = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/note").map((e) => e.message);

describe("megacook4 registry", () => {
  test("498 base + 4552 pairs = 5050 (was 364/3370 before megacook8); registry valid", () => {
    const all = listFrameworks();
    const base = all.filter((f) => !f.id.includes("->"));
    const pairs = all.filter((f) => f.id.includes("->"));
    expect(base.length).toBe(498);
    expect(pairs.length).toBe(4552);
    expect(all.length).toBe(5050);
    expect(validateFrameworkRegistry()).toEqual([]);
    // New categories and deepened memberships.
    expect(FRAMEWORK_GROUPS.auth).toEqual([
      "nextauth", "clerk", "auth0", "betterauth", "supabase", "firebase",
      "passport", "djangoauth", "devise"]);
    expect(FRAMEWORK_GROUPS.i18n!.length).toBe(7);
    expect(FRAMEWORK_GROUPS.animation!.length).toBe(6);
    expect(FRAMEWORK_GROUPS.graphics!.length).toBe(6);
    expect(FRAMEWORK_GROUPS.maps!.length).toBe(6);
    expect(FRAMEWORK_GROUPS.routing!.length).toBe(6); // was 4
    expect(FRAMEWORK_GROUPS.state!.length).toBe(14); // was 11
    expect(FRAMEWORK_GROUPS.forms!.length).toBe(7); // was 4
    expect(FRAMEWORK_GROUPS.testing!.length).toBe(17); // was 14
    expect(FRAMEWORK_GROUPS.e2e!.length).toBe(6); // was 4 before megacook9
    expect(FRAMEWORK_GROUPS.orm!.length).toBe(26); // was 24 before megacook8
    expect(FRAMEWORK_GROUPS.charts!.length).toBe(12); // was 8
    let derived = 0;
    for (const members of Object.values(FRAMEWORK_GROUPS))
      derived += members.length * (members.length - 1);
    expect(derived).toBe(4554); // 4552 unique + cypress<->playwright x2
    expect(getFramework("djangoauth").lang).toBe("python");
    expect(getFramework("devise").lang).toBe("ruby");
    expect(getFramework("sqlx").lang).toBe("rust");
    expect(getFramework("doctrine").lang).toBe("php");
    expect(getFramework("seaborn").lang).toBe("python");
    // Cross-category pairs still have no preset, reported not faked.
    expect(getAliasMap("nextauth", "leaflet")).toBeUndefined();
    expect(getAliasMap("three", "gsap")).toBeUndefined();
    expect(getAliasMap("chai", "puppeteer")).toBeUndefined();
  });

  test("alias-collision inventory lists many-to-one collapses", () => {
    const collisions = frameworkAliasCollisions();
    expect(collisions.length).toBeGreaterThan(0);
    // Known collapse: react useState+useRef (and React.* forms) -> ref.
    expect(collisions).toContainEqual(
      { pair: "react->vue", target: "ref",
        sources: ["React.useRef", "React.useState", "useRef", "useState"] });
    // Identity + rename onto it is a collapse too (auth + getServerSession).
    expect(collisions).toContainEqual(
      { pair: "nextauth->clerk", target: "auth",
        sources: ["auth", "getServerSession"] });
    // Every entry is a real collapse in the pair's alias map, sorted.
    for (const c of collisions) {
      expect(c.sources.length).toBeGreaterThan(1);
      const [from, to] = c.pair.split("->");
      const map = getAliasMap(from!, to!)!;
      for (const s of c.sources) expect(map[s]).toBe(c.target);
    }
    const keys = collisions.map((c) => `${c.pair}\0${c.target}`);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("many-to-one collapse in a new pair is reported, not silent", () => {
    // nextauth session synonyms getServerSession+auth both -> clerk auth.
    const r = translateFramework(
      `import { getServerSession, auth } from "next-auth";\nconst a = getServerSession();\nconst b = auth();\n`,
      "nextauth", "clerk");
    expect(r.code).toContain(`import { auth } from "@clerk/nextjs"`);
    expect(r.report.entries.some((e) => e.construct === "fw/alias-collision"
      && e.message.includes("auth"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T2 session"))).toBe(true);
  });
});

describe("auth: nextauth/clerk/auth0/betterauth/supabase/firebase/passport/djangoauth/devise", () => {
  test("nextauth -> clerk: session hook renames, signIn unmapped (no clerk export)", () => {
    const r = translateFramework(
      `import { signIn, useSession, getServerSession } from "next-auth/react";\nconst s = useSession();\n`,
      "nextauth", "clerk");
    expect(r.code).toContain(`import { signIn, useAuth, auth } from "@clerk/nextjs"`);
    expect(r.code).toContain("useAuth()");
    expect(unmapped(r)).toEqual(["signIn"]);
    expect(notes(r).some((n) => n.startsWith("T2 session"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T1 session hook"))).toBe(true);
    expect(r.report.tier).toBe("T1");
  });

  test("passport -> clerk session middleware is a T2 signpost, root unmapped", () => {
    const r = translateFramework(
      `import passport from "passport";\nconst m = passport.session();\nconst a = passport.authenticate("local");\n`,
      "passport", "clerk");
    expect(r.code).toContain("auth()");
    expect(unmapped(r)).toEqual(["passport"]);
    expect(notes(r).some((n) => n.startsWith("T2 session"))).toBe(true);
    expect(getAliasMap("passport", "djangoauth")?.["passport.authenticate"])
      .toBe("authenticate");
  });

  test("djangoauth -> nextauth/devise cross-language; supabase/firebase alias maps", () => {
    const r = translateFramework(
      `from django.contrib.auth import login, authenticate\ndef view(request):\n    return authenticate(request)\n`,
      "djangoauth", "nextauth");
    expect(r.code).toContain(`import { signIn, authenticate } from "next-auth"`);
    expect(unmapped(r)).toEqual(["authenticate"]);
    expect(getAliasMap("djangoauth", "devise")?.login).toBe("sign_in");
    expect(getAliasMap("supabase", "firebase")?.["supabase.auth.signInWithPassword"])
      .toBe("signInWithEmailAndPassword");
    expect(getAliasMap("firebase", "supabase")?.signOut)
      .toBe("supabase.auth.signOut");
    expect(getAliasMap("betterauth", "nextauth")?.betterAuth).toBe("NextAuth");
    expect(getAliasMap("auth0", "clerk")?.getSession).toBe("auth");
    expect(getAliasMap("clerk", "auth0")?.useUser).toBe("useUser");
  });
});

describe("i18n: i18next/reacti18next/vuei18n/nextintl/reactintl/lingui/sveltei18n", () => {
  test("reacti18next -> vuei18n hook/component rename with notes", () => {
    const r = translateFramework(
      `import { useTranslation, Trans } from "react-i18next";\nconst x = useTranslation();\n`,
      "reacti18next", "vuei18n");
    expect(r.code).toContain(`import { useI18n, I18nT } from "vue-i18n"`);
    expect(r.code).toContain("useI18n()");
    expect(notes(r).some((n) => n.startsWith("T1 i18n hook"))).toBe(true);
  });

  test("sveltei18n -> lingui: t identity, locale specifier unmapped (dotted target)", () => {
    const r = translateFramework(
      `import { t, locale } from "svelte-i18n";\nconst s = t("hi");\nconst l = locale;\n`,
      "sveltei18n", "lingui");
    expect(r.code).toContain(`from "@lingui/react"`);
    expect(r.code).toContain("i18n.locale");
    expect(unmapped(r)).toEqual(["locale"]);
    expect(getAliasMap("i18next", "reactintl")?.["i18next.t"])
      .toBe("intl.formatMessage");
    expect(getAliasMap("nextintl", "reacti18next")?.useTranslations)
      .toBe("useTranslation");
    expect(getAliasMap("lingui", "sveltei18n")?.["i18n.activate"])
      .toBeUndefined(); // svelte-i18n has no activate counterpart
  });
});

describe("animation: framermotion/reactspring/gsap/animejs/motion/lottie", () => {
  test("framermotion -> reactspring: motion->animated, AnimatePresence unmapped T2", () => {
    const r = translateFramework(
      `import { motion, AnimatePresence, useSpring } from "framer-motion";\nconst v = useSpring(0);\n`,
      "framermotion", "reactspring");
    expect(r.code).toContain(
      `import { animated, AnimatePresence, useSpring } from "@react-spring/web"`);
    expect(unmapped(r)).toEqual(["AnimatePresence"]);
    expect(notes(r).some((n) => n.startsWith("T2 exit animation"))).toBe(true);
  });

  test("gsap -> animejs: gsap.to->anime, root orphaned unmapped, T2 model note", () => {
    const r = translateFramework(
      `import gsap from "gsap";\ngsap.to(el, {});\ngsap.timeline();\n`,
      "gsap", "animejs");
    expect(r.code).toContain("anime(el, {})");
    expect(r.code).toContain("anime.timeline()");
    expect(unmapped(r)).toEqual(["gsap"]);
    expect(notes(r).some((n) => n.startsWith("T2 animation model"))).toBe(true);
    expect(getAliasMap("motion", "framermotion")?.inView).toBe("useInView");
    expect(getAliasMap("lottie", "gsap")?.["lottie.loadAnimation"]).toBe("gsap.to");
    expect(getAliasMap("reactspring", "lottie")?.["api.start"]).toBe("lottie.play");
  });
});

describe("graphics: three/babylon/pixi/playcanvas/konva/fabric", () => {
  test("three -> babylon camera renames, Scene identity, T2 scene note on group", () => {
    const r = translateFramework(
      `import { Scene, PerspectiveCamera, Group } from "three";\nconst s = Scene();\nconst c = PerspectiveCamera();\n`,
      "three", "babylon");
    expect(r.code).toContain(
      `import { Scene, FreeCamera, TransformNode } from "@babylonjs/core"`);
    expect(notes(r).some((n) => n.startsWith("T1 camera"))).toBe(true);
    expect(getAliasMap("three", "playcanvas")?.Vector3).toBe("Vec3");
    expect(getAliasMap("pixi", "three")?.Container).toBe("Scene");
    expect(getAliasMap("babylon", "pixi")?.Engine).toBe("Renderer");
  });

  test("konva -> fabric stage/group rename with T2 scene-graph note", () => {
    const r = translateFramework(
      `import Konva from "konva";\nconst stage = Konva.Stage({});\nconst g = Konva.Group();\n`,
      "konva", "fabric");
    expect(r.code).toContain(`import fabric from "fabric"`);
    expect(r.code).toContain("fabric.Canvas({})");
    expect(r.code).toContain("fabric.Group()");
    expect(notes(r).some((n) => n.startsWith("T2 scene graph"))).toBe(true);
  });
});

describe("maps: leaflet/maplibre/mapbox/openlayers/googlemaps/deckgl", () => {
  test("leaflet -> maplibre root/map/marker rename, T2 basemap note", () => {
    const r = translateFramework(
      `import L from "leaflet";\nconst m = L.map("map");\nconst mk = L.marker([1, 2]);\nconst t = L.tileLayer(url);\n`,
      "leaflet", "maplibre");
    expect(r.code).toContain(`import maplibregl from "maplibre-gl"`);
    expect(r.code).toContain(`maplibregl.Map("map")`);
    expect(r.code).toContain("maplibregl.Marker([1, 2])");
    // tileLayer has no maplibre counterpart: kept verbatim, root renamed.
    expect(r.code).toContain("maplibregl.tileLayer(url)");
    expect(notes(r).some((n) => n.startsWith("T2 basemap"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T1 marker"))).toBe(true);
  });

  test("openlayers/deckgl -> leaflet: use sites rename, specifiers unmapped", () => {
    const ol = translateFramework(
      `import { Map, View } from "ol";\nconst m = Map({});\n`,
      "openlayers", "leaflet");
    expect(ol.code).toContain("L.map({})");
    expect(unmapped(ol)).toEqual(["Map", "View"]);
    const deck = translateFramework(
      `import { Deck, ScatterplotLayer } from "@deck.gl/core";\nconst d = Deck({});\n`,
      "deckgl", "leaflet");
    expect(deck.code).toContain("L.map({})");
    expect(unmapped(deck)).toEqual(["Deck", "ScatterplotLayer"]);
    expect(notes(deck).some((n) => n.startsWith("T2 layer model"))).toBe(true);
    expect(getAliasMap("mapbox", "maplibre")?.["mapboxgl.Map"])
      .toBe("maplibregl.Map");
    expect(getAliasMap("googlemaps", "leaflet")?.["google.maps.LatLng"])
      .toBe("L.latLng");
  });
});

describe("deepened routing/state/forms", () => {
  test("angularrouter -> reactrouter link/outlet/provider rename, guard note", () => {
    const r = translateFramework(
      `import { RouterLink, RouterOutlet, provideRouter, CanActivateFn } from "@angular/router";\nconst p = provideRouter([]);\n`,
      "angularrouter", "reactrouter");
    expect(r.code).toContain(`import { Link, Outlet, BrowserRouter, CanActivateFn } from "react-router-dom"`);
    expect(unmapped(r)).toEqual(["CanActivateFn"]);
    expect(notes(r).some((n) => n.startsWith("T2 route guards"))).toBe(true);
    expect(getAliasMap("svelterouter", "vuerouter")?.link).toBe("RouterLink");
    expect(getAliasMap("svelterouter", "reactrouter")?.push).toBe("useNavigate");
  });

  test("effector/preactsignals/tanstackstore join state", () => {
    const redux = translateFramework(
      `import { createStore, createEvent, createEffect } from "effector";\nconst s = createStore(0);\n`,
      "effector", "redux");
    expect(redux.code).toContain("configureStore(0)");
    expect(redux.code).toContain("createAction");
    expect(unmapped(redux)).toEqual(["createEffect"]);
    const zustand = translateFramework(
      `import { signal, computed, effect } from "@preact/signals";\nconst s = signal(0);\n`,
      "preactsignals", "zustand");
    expect(zustand.code).toContain("subscribeWithSelector");
    expect(unmapped(zustand)).toEqual(["computed", "signal"]);
    expect(getAliasMap("tanstackstore", "jotai")?.useStore).toBe("useAtom");
    expect(getAliasMap("tanstackstore", "mobx")?.Derived).toBe("computed");
  });

  test("angularforms/finalform/superforms join forms", () => {
    const formik = translateFramework(
      `import { FormGroup, FormControl, Validators } from "@angular/forms";\nconst f = FormGroup({});\n`,
      "angularforms", "formik");
    expect(formik.code).toContain(
      `import { Formik, Field, Validators } from "formik"`);
    expect(unmapped(formik)).toEqual(["Validators"]);
    expect(getAliasMap("finalform", "reacthookform")?.Field).toBeUndefined();
    expect(getAliasMap("finalform", "formik")?.Form).toBe("Formik");
    expect(getAliasMap("superforms", "reacthookform")?.superForm).toBe("useForm");
    expect(getAliasMap("superforms", "angularforms")?.form).toBe("FormGroup");
  });
});

describe("deepened testing/e2e/orm/charts", () => {
  test("chai/buntest/nodetest join testing; chai has no runner half", () => {
    const mocha = translateFramework(
      `import { expect, assert } from "chai";\nexpect(1);\n`, "chai", "mocha");
    expect(mocha.code).toContain(`from "mocha"`);
    expect(unmapped(mocha)).toEqual(["assert", "expect"]);
    expect(notes(mocha).some((n) => n.startsWith("T1 assertions"))).toBe(true);
    expect(getAliasMap("chai", "mocha")?.chai).toBe("Mocha");
    expect(getAliasMap("chai", "pytest")?.chai).toBe("pytest");
    const vitest = translateFramework(
      `import { describe, test, expect, mock } from "bun:test";\ndescribe("x", () => {});\n`,
      "buntest", "vitest");
    expect(vitest.code).toContain(`from "vitest"`);
    expect(unmapped(vitest)).toEqual(["mock"]); // dotted vi.fn target
    expect(getAliasMap("nodetest", "jest")?.["mock.fn"]).toBe("jest.fn");
    expect(getAliasMap("nodetest", "mocha")?.before).toBe("before");
  });

  test("testinglibrary joins e2e on the query concept only", () => {
    const r = translateFramework(
      `import { render, screen, fireEvent } from "@testing-library/react";\nconst el = screen.getByText("hi");\n`,
      "testinglibrary", "cypress");
    expect(r.code).toContain(`cy.get("hi")`);
    expect(unmapped(r)).toEqual(["fireEvent", "render", "screen"]);
    expect(getAliasMap("testinglibrary", "playwright")?.["screen.getByText"])
      .toBe("page.locator");
  });

  test("objection/doctrine/sqlx/sqlmodel join orm", () => {
    const typeorm = translateFramework(
      `import { Model } from "objection";\nconst q = Model.query();\n`,
      "objection", "typeorm");
    expect(typeorm.code).toContain("BaseEntity.query()");
    expect(notes(typeorm).some((n) => n.startsWith("T2 model base"))).toBe(true);
    expect(getAliasMap("doctrine", "typeorm")?.EntityManager).toBe("DataSource");
    expect(getAliasMap("sqlx", "diesel")?.PgPool).toBe("PgConnection.establish");
    expect(getAliasMap("sqlmodel", "sqlalchemy")?.SQLModel)
      .toBe("declarative_base");
    expect(getAliasMap("sqlmodel", "prisma")?.["session.begin"])
      .toBe("prisma.$transaction");
  });

  test("victory/nivo/seaborn/altair join charts", () => {
    const recharts = translateFramework(
      `import { VictoryChart, VictoryLine, VictoryBar } from "victory";\nconst c = VictoryChart({});\n`,
      "victory", "recharts");
    expect(recharts.code).toContain(
      `import { ResponsiveContainer, LineChart, BarChart } from "recharts"`);
    expect(notes(recharts).some((n) => n.startsWith("T2 chart root"))).toBe(true);
    const nivo = translateFramework(
      `import { ResponsiveLine, ResponsiveBar } from "@nivo/line";\nconst c = ResponsiveLine({});\n`,
      "nivo", "recharts");
    expect(nivo.code).toContain("ResponsiveContainer({})");
    expect(nivo.code).toContain("BarChart");
    const mpl = translateFramework(
      `import seaborn as sns\ndef f():\n    sns.lineplot(x, y)\n`,
      "seaborn", "matplotlib");
    expect(mpl.code).toContain("plt.plot(x, y)");
    expect(unmapped(mpl)).toEqual(["sns"]); // orphaned module alias
    expect(getAliasMap("altair", "seaborn")?.["chart.mark_line"])
      .toBe("sns.lineplot");
    expect(getAliasMap("chartjs", "victory")?.LineController).toBe("VictoryLine");
    expect(getAliasMap("echarts", "nivo")?.LineChart).toBeUndefined();
  });
});

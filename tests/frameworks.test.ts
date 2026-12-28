// Framework/lib translation tests: pair presets rewrite imports/calls on IR;
// unknown pairs still translate the host language and report T1.
// Run: bun test tests/frameworks.test.ts
import { describe, expect, test } from "bun:test";
import { getFramework, listFrameworks, translateFramework } from "../src/index";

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
    // Known limit, asserted so it cannot regress silently either way:
    // named import specifiers are not renamed yet, only the source + calls.
    expect(r.code).toContain("useState");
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

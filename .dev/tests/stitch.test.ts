// Polyglot stitching tests: seam choice under constraints, capability
// matrix, boundary type tiers, glue stubs, manifest, refusal.
// Run: bun test tests/stitch.test.ts
import { describe, expect, test } from "bun:test";
import { T, type Module } from "../../packages/kernel/src/ir";
import { Refusal } from "../../packages/kernel/src/loss";
import {
  SEAM_KINDS, boundaryTypeName, capabilityMatrix, evaluateSeams,
  exportsFromModule, generateGlue, langCapability, manifestJson,
  mapTypeAcrossBoundary, normalizeLang, planStitch, seamCapability,
  tryPlanStitch, type StitchApp, type StitchModule,
} from "../../packages/kernel/src/stitch";

const web: StitchModule = {
  id: "web", lang: "typescript", framework: "express",
  exports: [{ name: "page", params: [], ret: T.string }],
};
const ml: StitchModule = {
  id: "ml", lang: "python", framework: "fastapi",
  exports: [{
    name: "predict",
    params: [{ name: "xs", type: T.array(T.float) }],
    ret: T.float,
  }],
};
const core: StitchModule = {
  id: "core", lang: "rust", framework: "axum",
  exports: [{
    name: "hash",
    params: [{ name: "data", type: T.string }],
    ret: T.string,
  }],
};
const app = (over: Partial<StitchApp> = {}): StitchApp => ({
  name: "demo", modules: [web, ml, core], ...over,
});
const seamOf = (plan: ReturnType<typeof tryPlanStitch>, to: string) =>
  plan.seams.find((s) => s.to === to)!;

describe("capability matrix", () => {
  test("all five seams declared, tightest latency first", () => {
    const m = capabilityMatrix();
    expect(m.schema).toBe("slop.stitch.capabilities/1");
    expect(m.seams.map((s) => s.seam)).toEqual(SEAM_KINDS);
    const lat = m.seams.map((s) => s.latencyUsTypical);
    expect([...lat].sort((a, b) => a - b)).toEqual(lat);
    expect(seamCapability("in-process-ffi").sharedMemory).toBe("pointers");
    expect(seamCapability("wasm").sharedMemory).toBe("buffer");
    expect(seamCapability("container").isolation).toBe("container");
    expect(seamCapability("service-http").platforms).toContain("browser");
    expect(seamCapability("sidecar-process").platforms).not.toContain("browser");
  });

  test("language rows + aliases; unknown language is not guessed", () => {
    expect(normalizeLang("lang/rs")).toBe("rust");
    expect(normalizeLang("TS")).toBe("typescript");
    expect(langCapability("python")!.ffiGuest).toBe(false);
    expect(langCapability("rust")!.wasmGuest).toBe(true);
    expect(langCapability("typescript")!.wasmGuest).toBe(false);
    expect(langCapability("brainfuck")).toBeUndefined();
  });
});

describe("seam planning", () => {
  test("default star: TS host -> Python sidecar, TS -> Rust FFI", () => {
    const plan = tryPlanStitch(app());
    expect(plan.refused).toBe(false);
    expect(plan.schema).toBe("slop.stitch/1");
    expect(seamOf(plan, "ml").seam).toBe("sidecar-process");
    expect(seamOf(plan, "core").seam).toBe("in-process-ffi");
    // Cross-language semantics delta is reported, never silent.
    expect(plan.tier).toBe("T1");
    expect(plan.report.entries.map((e) => e.construct))
      .toContain("semantics/intOverflow");
  });

  test("browser platform forces wasm/service; python callee -> service", () => {
    const plan = tryPlanStitch(app({ constraints: { platform: "browser" } }));
    expect(seamOf(plan, "core").seam).toBe("wasm");
    expect(seamOf(plan, "ml").seam).toBe("service-http");
    const ffi = seamOf(plan, "core").candidates
      .find((c) => c.seam === "in-process-ffi")!;
    expect(ffi.feasible).toBe(false);
    expect(ffi.blockers.join(" ")).toContain("browser");
  });

  test("latency budget blocks process/network seams", () => {
    const plan = tryPlanStitch(app({
      edges: [{ from: "web", to: "core", constraints: { maxLatencyUs: 2 } }],
    }));
    expect(seamOf(plan, "core").seam).toBe("in-process-ffi");
    const sidecar = seamOf(plan, "core").candidates
      .find((c) => c.seam === "sidecar-process")!;
    expect(sidecar.blockers.join(" ")).toContain("latency budget");
  });

  test("shared-memory pointers require FFI; buffer allows wasm", () => {
    const ptr = tryPlanStitch(app({
      edges: [{ from: "web", to: "core", constraints: { sharedMemory: true } }],
    }));
    expect(seamOf(ptr, "core").seam).toBe("in-process-ffi");
    const buf = tryPlanStitch(app({
      edges: [{
        from: "web", to: "core",
        constraints: { sharedMemory: "buffer", prefer: "wasm" },
      }],
    }));
    expect(seamOf(buf, "core").seam).toBe("wasm");
  });

  test("prefer / isolation / deployment / remote steer the pick", () => {
    const pref = tryPlanStitch(app({
      edges: [{ from: "web", to: "ml", constraints: { prefer: "container" } }],
    }));
    expect(seamOf(pref, "ml").seam).toBe("container");
    const iso = tryPlanStitch(app({
      edges: [{ from: "web", to: "core", constraints: { isolation: "container" } }],
    }));
    expect(seamOf(iso, "core").seam).toBe("container");
    const single = tryPlanStitch(app({
      edges: [{ from: "web", to: "core", constraints: { deployment: "single-binary" } }],
    }));
    expect(["in-process-ffi", "wasm"]).toContain(seamOf(single, "core").seam);
    const remote = tryPlanStitch(app({
      edges: [{ from: "web", to: "ml", constraints: { deployment: "remote" } }],
    }));
    expect(["service-http", "container"]).toContain(seamOf(remote, "ml").seam);
  });

  test("same-language edge is a direct in-process call, T0 seam", () => {
    const plan = tryPlanStitch({
      name: "mono",
      modules: [web, { ...core, id: "lib", lang: "typescript", framework: undefined }],
    });
    expect(seamOf(plan, "lib").seam).toBe("in-process-ffi");
    expect(seamOf(plan, "lib").tier).toBe("T0");
  });

  test("evaluateSeams explains every candidate", () => {
    const cands = evaluateSeams(web, ml, ml.exports!);
    expect(cands.map((c) => c.seam)).toEqual(SEAM_KINDS);
    const ffi = cands.find((c) => c.seam === "in-process-ffi")!;
    expect(ffi.feasible).toBe(false);
    expect(ffi.blockers.join(" ")).toContain("native shared library");
    expect(cands.find((c) => c.seam === "sidecar-process")!.feasible).toBe(true);
  });

  test("calls subset limits the boundary surface", () => {
    const two: StitchModule = {
      ...core,
      exports: [...core.exports!, { name: "sign", params: [], ret: T.string }],
    };
    const plan = tryPlanStitch({
      name: "subset", modules: [web, two],
      edges: [{ from: "web", to: "core", calls: ["sign"] }],
    });
    expect(seamOf(plan, "core").calls).toEqual(["sign"]);
    expect(plan.glue[0]!.code).toContain("sign");
    expect(plan.glue[0]!.code).not.toContain("hash");
  });
});

describe("boundary type mapping", () => {
  test("scalars and containers are T0 on a binary seam", () => {
    const m = mapTypeAcrossBoundary(T.array(T.int), "wasm", "rust", "rust");
    expect(m.tier).toBe("T0");
    expect(m.serializable).toBe(true);
    expect(m.representations).toEqual({
      typescript: "number[]", python: "list[int]", rust: "Vec<i64>",
    });
  });

  test("int through a float53 language over JSON is T1, named in notes", () => {
    const m = mapTypeAcrossBoundary(T.int, "service-http", "typescript", "python");
    expect(m.tier).toBe("T1");
    expect(m.notes.join(" ")).toContain("2^53");
  });

  test("non-string map keys, any, encoded + unknown named types are T1", () => {
    expect(mapTypeAcrossBoundary(T.map(T.int, T.string), "service-http").tier).toBe("T1");
    expect(mapTypeAcrossBoundary(T.any, "sidecar-process").tier).toBe("T1");
    const dec = mapTypeAcrossBoundary(T.named("Decimal"), "service-http");
    expect(dec.tier).toBe("T1");
    expect(dec.wire).toContain("decimal string");
    expect(mapTypeAcrossBoundary(T.named("Widget"), "sidecar-process").tier).toBe("T1");
  });

  test("callbacks: T1 over FFI/WASM, T2 over serializing seams", () => {
    const cb: typeof T.int = { kind: "fn", params: [T.int], ret: T.bool };
    expect(mapTypeAcrossBoundary(cb, "in-process-ffi").tier).toBe("T1");
    expect(mapTypeAcrossBoundary(cb, "wasm").serializable).toBe(false);
    const overHttp = mapTypeAcrossBoundary(cb, "service-http");
    expect(overHttp.tier).toBe("T2");
    expect(overHttp.notes.join(" ")).toContain("second edge");
  });

  test("live handles cannot serialize; FFI passes an opaque handle T1", () => {
    expect(mapTypeAcrossBoundary(T.named("Socket"), "container").tier).toBe("T2");
    const ffi = mapTypeAcrossBoundary(T.named("Socket"), "in-process-ffi");
    expect(ffi.tier).toBe("T1");
    expect(ffi.serializable).toBe(false);
  });

  test("boundaryTypeName spells option/map/fn per glue language", () => {
    expect(boundaryTypeName(T.option(T.string), "rust")).toBe("Option<String>");
    expect(boundaryTypeName(T.option(T.string), "python")).toBe("Optional[str]");
    expect(boundaryTypeName(T.map(T.string, T.int), "typescript"))
      .toBe("Record<string, number>");
  });
});

describe("refusal + loss report", () => {
  test("impossible seam refuses with every blocker named", () => {
    // Python callee, sub-microsecond budget, shared pointers: nothing fits.
    const plan = tryPlanStitch(app({
      edges: [{
        from: "web", to: "ml",
        constraints: { maxLatencyUs: 1, sharedMemory: true },
      }],
    }));
    expect(plan.refused).toBe(true);
    expect(plan.tier).toBe("T2");
    expect(seamOf(plan, "ml").seam).toBeNull();
    const entry = plan.report.entries.find((e) => e.construct === "stitch/no-seam")!;
    expect(entry.tier).toBe("T2");
    expect(entry.code).toBe("SLOP-LOSS-002");
    for (const seam of SEAM_KINDS) expect(entry.message).toContain(seam);
    expect(plan.manifest.refused).toBe(true);
  });

  test("planStitch throws Refusal; allowLossy returns the plan anyway", () => {
    const bad = app({ edges: [{ from: "web", to: "ml", constraints: { platform: "browser", allowSeams: ["sidecar-process"] } }] });
    expect(() => planStitch(bad)).toThrow(Refusal);
    expect(planStitch(bad, { allowLossy: true }).refused).toBe(true);
    expect(planStitch(app()).refused).toBe(false);
  });

  test("callback export forced over HTTP refuses", () => {
    const withCb: StitchModule = {
      id: "events", lang: "python",
      exports: [{
        name: "onEvent",
        params: [{ name: "cb", type: { kind: "fn", params: [T.string], ret: T.void } }],
        ret: T.void,
      }],
    };
    const plan = tryPlanStitch({
      name: "cb", modules: [web, withCb],
      edges: [{ from: "web", to: "events", constraints: { allowSeams: ["service-http"] } }],
    });
    expect(plan.refused).toBe(true);
    expect(plan.report.entries.map((e) => e.message).join(" ")).toContain("callback");
  });

  test("structural errors are T2 entries, not exceptions", () => {
    const plan = tryPlanStitch({
      name: "broken",
      modules: [web, web, { id: "empty", lang: "python" }],
      edges: [
        { from: "web", to: "ghost" },
        { from: "web", to: "web" },
        { from: "web", to: "empty", calls: ["nope"] },
      ],
    });
    expect(plan.refused).toBe(true);
    const constructs = plan.report.entries.map((e) => e.construct);
    expect(constructs).toContain("stitch/duplicate-module");
    expect(constructs).toContain("stitch/unknown-edge-endpoint");
    expect(constructs).toContain("stitch/self-edge");
    expect(constructs).toContain("stitch/unknown-call");
    expect(tryPlanStitch({ name: "none", modules: [] }).refused).toBe(true);
  });

  test("framework/language mismatch refuses; unknown framework is T1", () => {
    const mismatch = tryPlanStitch({
      name: "x", modules: [{ ...ml, framework: "express" }],
    });
    expect(mismatch.refused).toBe(true);
    expect(mismatch.report.entries.map((e) => e.construct))
      .toContain("stitch/framework-lang-mismatch");
    const unknown = tryPlanStitch(app({
      modules: [web, { ...ml, framework: "some-new-fw" }],
    }));
    expect(unknown.refused).toBe(false);
    expect(unknown.report.entries.map((e) => e.construct))
      .toContain("stitch/unknown-framework");
  });

  test("unknown language only gets process/service/container seams", () => {
    const plan = tryPlanStitch({
      name: "x",
      modules: [web, {
        id: "odd", lang: "brainfuck",
        exports: [{ name: "run", params: [], ret: T.int }],
      }],
    });
    expect(seamOf(plan, "odd").seam).toBe("sidecar-process");
    expect(plan.report.entries.map((e) => e.construct))
      .toContain("stitch/unknown-language");
    expect(plan.report.entries.map((e) => e.construct))
      .toContain("stitch/glue-unsupported-lang");
  });
});

describe("glue generation", () => {
  test("plan glue: typed TS client + Python server for the sidecar", () => {
    const plan = tryPlanStitch(app());
    const client = plan.glue.find((g) => g.path === "glue/web__ml.client.ts")!;
    expect(client.code).toContain("export async function predict(xs: number[]): Promise<number>");
    expect(client.code).toContain("SLOP_ML_BIN");
    const server = plan.glue.find((g) => g.path === "glue/web__ml.server.py")!;
    expect(server.code).toContain("HANDLERS");
    expect(server.code).toContain('"predict"');
    const rustServer = plan.glue.find((g) => g.path === "glue/web__core.server.rs")!;
    expect(rustServer.code).toContain('#[no_mangle]');
    expect(rustServer.code).toContain('pub extern "C" fn hash');
  });

  test("every seam x TS/Python/Rust pair generates client+server stubs", () => {
    const used = core.exports!;
    for (const seam of SEAM_KINDS)
      for (const [fromLang, toLang] of [
        ["typescript", "python"], ["python", "rust"], ["rust", "typescript"],
      ] as const) {
        const files = generateGlue(
          { id: "a", lang: fromLang }, { id: "b", lang: toLang }, seam, used);
        expect(files.map((f) => f.role)).toEqual(["client", "server"]);
        expect(files[0]!.code).toContain("hash");
        expect(files[1]!.code).toContain("hash");
        expect(files[0]!.code).toContain(seam);
      }
  });

  test("transport specifics: fetch, JSON-lines, ctypes, dlopen, wasm", () => {
    const used = ml.exports!;
    const tsHttp = generateGlue(web, ml, "service-http", used)[0]!.code;
    expect(tsHttp).toContain("/__slop/ml/");
    expect(tsHttp).toContain("fetch(");
    const pySidecar = generateGlue(ml, core, "sidecar-process", core.exports!)[0]!.code;
    expect(pySidecar).toContain("subprocess.Popen");
    const pyFfi = generateGlue(ml, core, "in-process-ffi", core.exports!)[0]!.code;
    expect(pyFfi).toContain("ctypes.CDLL");
    const tsFfi = generateGlue(web, core, "in-process-ffi", core.exports!)[0]!.code;
    expect(tsFfi).toContain("dlopen");
    const rustWasm = generateGlue(core, core, "wasm", core.exports!)[0]!.code;
    expect(rustWasm).toContain("wasmtime");
    const pyHttpServer = generateGlue(web, ml, "container", used)[1]!.code;
    expect(pyHttpServer).toContain("HTTPServer");
  });
});

describe("manifest + IR integration", () => {
  test("manifest JSON: units merge in-process neighbours, env, order", () => {
    const plan = tryPlanStitch(app());
    const parsed = JSON.parse(manifestJson(plan));
    expect(parsed.schema).toBe("slop.stitch.manifest/1");
    expect(parsed.app).toBe("demo");
    expect(parsed.deploymentUnits).toContainEqual({
      id: "web+core", modules: ["web", "core"],
      kind: "single-unit (in-process seams)",
    });
    expect(parsed.env.SLOP_ML_BIN).toContain("sidecar");
    expect(parsed.env.SLOP_CORE_LIB).toContain("shared library");
    // Sidecar callee starts before its caller.
    expect(parsed.startupOrder.indexOf("ml"))
      .toBeLessThan(parsed.startupOrder.indexOf("web"));
    expect(parsed.seams[0].glueFiles).toHaveLength(2);
  });

  test("exports derived from an IR module's exported functions", () => {
    const ir: Module = {
      name: "core",
      decls: [
        {
          kind: "fn", name: "hash", exported: true,
          params: [{ name: "data", type: T.string }], ret: T.string, body: [],
        },
        { kind: "fn", name: "helper", params: [], ret: T.void, body: [] },
      ],
    };
    expect(exportsFromModule(ir).map((e) => e.name)).toEqual(["hash"]);
    const plan = tryPlanStitch({
      name: "ir", modules: [web, { id: "core", lang: "rust", module: ir }],
    });
    expect(plan.refused).toBe(false);
    expect(seamOf(plan, "core").calls).toEqual(["hash"]);
  });

  test("stateful callee over HTTP is T1 sticky-instance, reported", () => {
    const plan = tryPlanStitch({
      name: "state", modules: [web, { ...ml, stateful: true }],
      edges: [{ from: "web", to: "ml", constraints: { prefer: "service-http" } }],
    });
    expect(seamOf(plan, "ml").seam).toBe("service-http");
    expect(plan.report.entries.map((e) => e.message).join(" "))
      .toContain("stick to one instance");
  });
});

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

// ---------------------------------------------------------------- runner
// Live end-to-end: plan -> write glue/manifest/handlers -> spawn
// callees, health-check, env-wire -> call through generated client
// glue -> teardown. Real TS<->Python processes, no mocks.
import { afterAll, setDefaultTimeout } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  StitchRunError, deployStitch, runStitch, startStitch, stitchHandlerFile,
  writeStitchDeployment,
} from "../../packages/kernel/src/stitch";

// CLI spawns import every preset; live runs spawn python/bun children.
setDefaultTimeout(60_000);

const tmpRoots: string[] = [];
function tmp(): string {
  // Scratch in ~/workspace/tmp-work per repo convention; fall back to
  // the OS tmp dir when that tree is unavailable (CI, quota).
  for (const base of [join(homedir(), "workspace", "tmp-work"), tmpdir()]) {
    try {
      const dir = mkdtempSync(join(base, "slop-stitch-run-"));
      tmpRoots.push(dir);
      return dir;
    } catch { /* try next base */ }
  }
  throw new Error("no writable scratch dir");
}
afterAll(() => {
  for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
});

const pidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

async function expectRunError(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(StitchRunError);
    expect((e as StitchRunError).code).toBe(code);
    return e as StitchRunError;
  }
  throw new Error(`expected StitchRunError ${code}, but the run succeeded`);
}

const liveApp = (prefer: "sidecar-process" | "service-http"): StitchApp => ({
  name: "live",
  modules: [
    web,
    {
      ...ml,
      handlers: "def predict(xs):\n    return sum(xs) * 2\n",
    },
  ],
  edges: [{ from: "web", to: "ml", constraints: { prefer } }],
});

describe("runner: wired glue", () => {
  test("handlers wire real dispatch into server glue, no TODO", () => {
    const plan = tryPlanStitch(liveApp("sidecar-process"));
    const server = plan.glue.find((g) => g.path.endsWith(".server.py"))!;
    expect(server.code).toContain("import ml_handlers as _handlers");
    expect(server.code).toContain('_handlers.predict(args["xs"])');
    expect(server.code).not.toContain("TODO");
    expect(server.code).toContain("__health");
    expect(stitchHandlerFile({ id: "ml", lang: "python" }))
      .toBe("handlers/ml_handlers.py");
    // Without wiring the stub stays a stub (planner honesty).
    const stub = tryPlanStitch(app()).glue
      .find((g) => g.path.endsWith(".server.py"))!;
    expect(stub.code).toContain("TODO");
  });

  test("writeStitchDeployment writes artifacts without spawning", () => {
    const out = join(tmp(), "out");
    const { plan, written } = writeStitchDeployment(
      liveApp("service-http"), { outDir: out });
    expect(plan.refused).toBe(false);
    for (const rel of ["manifest.json", "report.json", "run.json",
      "glue/web__ml.client.ts", "glue/web__ml.server.py",
      "handlers/ml_handlers.py"])
      expect(written).toContain(rel);
    expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).app)
      .toBe("live");
    expect(readFileSync(join(out, "handlers/ml_handlers.py"), "utf8"))
      .toContain("def predict");
  });
});

describe("runner: live cross-language calls", () => {
  test("TS host -> Python sidecar via generated glue returns 12, torn down", async () => {
    const out = join(tmp(), "out");
    const result = await runStitch(liveApp("sidecar-process"), {
      outDir: out,
      calls: [{ module: "ml", fn: "predict", args: [[1, 2, 3]] }],
    });
    expect(result.calls).toEqual([{
      call: "ml.predict", module: "ml", fn: "predict", ok: true, result: 12,
    }]);
    expect(JSON.parse(result.env.SLOP_ML_BIN!)[0]).toBe("python3");
    expect(result.health).toEqual([expect.objectContaining({
      module: "ml", seam: "sidecar-process", ok: true,
    })]);
    for (const rel of result.written)
      expect(existsSync(join(out, rel)), rel).toBe(true);
    expect(result.written).toContain("host/web.driver.ts");
    const events = result.events.map((e) => e.event);
    expect(events.indexOf("healthy")).toBeLessThan(events.indexOf("call"));
    // Probe, host driver, and the serving sidecar are all reaped.
    expect(result.processes.map((p) => p.role).sort())
      .toEqual(["host-driver", "sidecar", "sidecar-probe"]);
    for (const p of result.processes) expect(pidAlive(p.pid), p.role).toBe(false);
  });

  test("TS host -> Python HTTP service via generated glue, server reaped", async () => {
    const out = join(tmp(), "out");
    const result = await runStitch(liveApp("service-http"), {
      outDir: out,
      calls: [{ module: "ml", fn: "predict", args: { xs: [4, 5] } }],
    });
    expect(result.calls[0]!.result).toBe(18);
    expect(result.env.SLOP_ML_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(result.endpoints["web->ml"]).toBe(result.env.SLOP_ML_URL);
    const server = result.processes.find((p) => p.role === "server")!;
    expect(pidAlive(server.pid)).toBe(false);
    expect(result.events.map((e) => e.event)).toContain("teardown");
  });

  test("Python host -> TS callee over HTTP and sidecar (reverse direction)", async () => {
    const reverse = (prefer: "sidecar-process" | "service-http"): StitchApp => ({
      name: "reverse",
      modules: [
        { id: "cli", lang: "python",
          exports: [{ name: "main", params: [], ret: T.void }] },
        { id: "svc", lang: "typescript",
          handlers: "export function greet(name: string): string {\n" +
            "  return `hello ${name}`;\n}\n",
          exports: [{ name: "greet",
            params: [{ name: "name", type: T.string }], ret: T.string }] },
      ],
      edges: [{ from: "cli", to: "svc", constraints: { prefer } }],
    });
    for (const seam of ["service-http", "sidecar-process"] as const) {
      const result = await runStitch(reverse(seam), {
        outDir: join(tmp(), "out"),
        calls: [{ module: "svc", fn: "greet", args: ["Ada"] }],
      });
      expect(result.calls[0]!.result).toBe("hello Ada");
      for (const p of result.processes) expect(pidAlive(p.pid), p.role).toBe(false);
    }
  });

  test("handlerModule file and entry file are copied into the deployment", async () => {
    const src = tmp();
    writeFileSync(join(src, "ml.py"), "def predict(xs):\n    return len(xs)\n");
    for (const wiring of [{ handlerModule: "ml.py" }, { entry: "ml.py" }]) {
      const out = join(tmp(), "out");
      const result = await runStitch({
        name: "file-wired",
        modules: [web, { ...ml, ...wiring }],
      }, {
        outDir: out, baseDir: src,
        calls: [{ module: "ml", fn: "predict", args: [[9, 9, 9, 9]] }],
      });
      expect(result.calls[0]!.result).toBe(4);
      expect(readFileSync(join(out, "handlers/ml_handlers.py"), "utf8"))
        .toContain("def predict");
    }
  });

  test("explicit command callee speaking the sidecar protocol", async () => {
    const src = tmp();
    writeFileSync(join(src, "svc.py"), [
      "import json, sys",
      "for line in sys.stdin:",
      "    msg = json.loads(line)",
      "    if msg['fn'] == '__health':",
      "        out = {'result': {'ok': True, 'module': 'ml', 'exports': ['predict']}}",
      "    elif msg['fn'] == 'predict':",
      "        out = {'result': sum(msg['args']['xs']) + 100}",
      "    else:",
      "        out = {'error': 'unknown fn'}",
      "    sys.stdout.write(json.dumps(out) + '\\n'); sys.stdout.flush()",
      "",
    ].join("\n"));
    const result = await runStitch({
      name: "command-callee",
      modules: [web, { ...ml, command: ["python3", join(src, "svc.py")] }],
    }, {
      outDir: join(tmp(), "out"),
      calls: [{ module: "ml", fn: "predict", args: [[1, 2]] }],
    });
    expect(result.calls[0]!.result).toBe(103);
  });

  test("host command is the app: seam env wired, exit captured", async () => {
    const src = tmp();
    const out = join(tmp(), "out");
    writeFileSync(join(src, "host.ts"),
      `import { predict, __slopClose } from ${JSON.stringify(join(out, "glue/web__ml.client.ts"))};\n` +
      `console.log("host-result", await predict([10, 20]));\nawait __slopClose();\n`);
    const result = await runStitch({
      name: "host-command",
      modules: [
        { ...web, command: ["bun", join(src, "host.ts")] },
        { ...ml, handlers: "def predict(xs):\n    return sum(xs)\n" },
      ],
    }, { outDir: out, baseDir: src });
    expect(result.hostExit).toBe(0);
    expect(result.hostStdout).toContain("host-result 30");
    for (const p of result.processes) expect(pidAlive(p.pid), p.role).toBe(false);
  });

  test("deploy handle serves HTTP until stop(), then reaps", async () => {
    const out = join(tmp(), "out");
    const handle = await deployStitch(liveApp("service-http"), { outDir: out });
    const base = handle.result.endpoints["web->ml"]!;
    const health = await (await fetch(`${base}/__slop/ml/__health`)).json();
    expect(health.result).toEqual({ ok: true, module: "ml", exports: ["predict"] });
    const res = await fetch(`${base}/__slop/ml/predict`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ xs: [7, 8] }),
    });
    expect((await res.json()).result).toBe(30);
    const runJson = JSON.parse(readFileSync(join(out, "run.json"), "utf8"));
    expect(runJson.mode).toBe("deploy");
    expect(runJson.env.SLOP_ML_URL).toBe(base);
    const server = handle.result.processes.find((p) => p.role === "server")!;
    const stopped = await handle.stop();
    expect(pidAlive(server.pid)).toBe(false);
    expect(stopped.events.map((e) => e.event)).toContain("teardown");
    await handle.stop(); // idempotent
  });
});

describe("runner: named failures, nothing silent", () => {
  test("refused plan: named error, artifacts as evidence, nothing spawned", async () => {
    const out = join(tmp(), "out");
    const err = await expectRunError(runStitch(app({
      edges: [{ from: "web", to: "ml",
        constraints: { maxLatencyUs: 1, sharedMemory: true } }],
    }), { outDir: out }), "stitch-runner/refused-plan");
    expect(err.report!.entries.some((e) => e.tier === "T2")).toBe(true);
    expect(err.result!.processes).toEqual([]);
    expect(existsSync(join(out, "manifest.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).refused)
      .toBe(true);
  });

  test("no handler wiring refuses instead of running the TODO stub", async () => {
    const err = await expectRunError(
      runStitch({ name: "stub", modules: [web, ml] },
        { outDir: join(tmp(), "out") }),
      "stitch-runner/no-handler-wiring");
    expect(err.message).toContain("TODO stub");
    expect(err.result!.processes).toEqual([]);
  });

  test("missing handler export fails health by name", async () => {
    const bad: StitchApp = {
      name: "missing",
      modules: [web, { ...ml, handlers: "def other(xs):\n    return 0\n" }],
    };
    const err = await expectRunError(
      runStitch(bad, { outDir: join(tmp(), "out") }),
      "stitch-runner/callee-exit");
    expect(err.message).toContain("missing export(s): predict");
  });

  test("handler exception surfaces as call-failed with its message", async () => {
    const boom: StitchApp = {
      name: "boom",
      modules: [web, { ...ml,
        handlers: "def predict(xs):\n    raise ValueError('boom-42')\n" }],
      edges: [{ from: "web", to: "ml", constraints: { prefer: "service-http" } }],
    };
    const err = await expectRunError(runStitch(boom, {
      outDir: join(tmp(), "out"),
      calls: [{ module: "ml", fn: "predict", args: [[1]] }],
    }), "stitch-runner/call-failed");
    expect(err.message).toContain("boom-42");
    for (const p of err.result!.processes) expect(pidAlive(p.pid), p.role).toBe(false);
  });

  test("unknown call / bad args / non-empty out / FFI seam refuse by name", async () => {
    await expectRunError(runStitch(liveApp("sidecar-process"), {
      outDir: join(tmp(), "out"),
      calls: [{ module: "ml", fn: "nope", args: [] }],
    }), "stitch-runner/unknown-call");
    await expectRunError(runStitch(liveApp("sidecar-process"), {
      outDir: join(tmp(), "out"),
      calls: [{ module: "ml", fn: "predict", args: { ys: [1] } }],
    }), "stitch-runner/invalid-call-args");
    const occupied = tmp();
    writeFileSync(join(occupied, "keep.txt"), "keep");
    await expectRunError(runStitch(liveApp("sidecar-process"),
      { outDir: occupied }), "stitch-runner/out-not-empty");
    expect(readFileSync(join(occupied, "keep.txt"), "utf8")).toBe("keep");
    // Default TS -> Rust plan picks FFI; the runner refuses it by name.
    const err = await expectRunError(runStitch(
      { name: "ffi", modules: [web, core] }, { outDir: join(tmp(), "out") }),
      "stitch-runner/unsupported-seam");
    expect(err.message).toContain("in-process-ffi");
  });
});

describe("runner: CLI run/deploy modes", () => {
  const CLI = join(import.meta.dir, "..", "..", "packages", "kernel", "src", "cli.ts");
  const cli = (args: string[]) => {
    const p = Bun.spawnSync(["bun", CLI, ...args]);
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const appJson = (dir: string, value: unknown) => {
    const path = join(dir, "app.json");
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const liveJson = {
    name: "demo",
    modules: [
      { id: "web", lang: "typescript",
        exports: [{ name: "page", params: [], ret: { kind: "string" } }] },
      { id: "ml", lang: "python",
        handlers: "def predict(xs):\n    return sum(xs) * 2\n",
        exports: [{ name: "predict",
          params: [{ name: "xs", type: { kind: "array", of: { kind: "float" } } }],
          ret: { kind: "float" } }] },
    ],
  };

  test("stitch run --call --json returns the live result", () => {
    const dir = tmp();
    const out = join(dir, "out");
    const r = cli(["stitch", "run", appJson(dir, liveJson), "--out", out,
      "--call", "ml.predict=[[1,2,3]]", "--json"]);
    expect(r.code).toBe(0);
    const result = JSON.parse(r.out);
    expect(result.calls[0].result).toBe(12);
    expect(existsSync(join(out, "manifest.json"))).toBe(true);
    expect(existsSync(join(out, "handlers/ml_handlers.py"))).toBe(true);
  });

  test("stitch deploy --timeout-ms serves then tears down; plan --out writes", () => {
    const dir = tmp();
    const file = appJson(dir, liveJson);
    const deploy = cli(["stitch", "deploy", file, "--out", join(dir, "dep"),
      "--timeout-ms", "300"]);
    expect(deploy.code).toBe(0);
    expect(deploy.out).toContain("deployed");
    expect(deploy.out).toContain("SLOP_ML_BIN=");
    expect(deploy.out).toContain("stopped");
    const plan = cli(["stitch", file, "--out", join(dir, "planned")]);
    expect(plan.code).toBe(0);
    expect(existsSync(join(dir, "planned", "manifest.json"))).toBe(true);
    expect(existsSync(join(dir, "planned", "glue", "web__ml.server.py"))).toBe(true);
  });

  test("stitch run on a refused plan exits 2 with the named code", () => {
    const dir = tmp();
    const refused = {
      ...liveJson,
      edges: [{ from: "web", to: "ml",
        constraints: { maxLatencyUs: 1, sharedMemory: true } }],
    };
    const r = cli(["stitch", "run", appJson(dir, refused),
      "--out", join(dir, "out")]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("stitch-runner/refused-plan");
  });
});

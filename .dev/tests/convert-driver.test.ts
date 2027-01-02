import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  convertApp, validateBundle, verifyOutput, gitStatus,
} from "../../packages/kernel/src/convert/driver/index";

let root: string, app: string;

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "slop-convert-app-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture-app" }));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "App.tsx"),
    `import { helper } from "./util";\nexport function App() { return <div>{helper()}</div>; }\n`);
  writeFileSync(join(dir, "src", "util.ts"),
    `export function helper() { return "hi"; }\n`);
  writeFileSync(join(dir, "src", "api.ts"),
    `export const router = { ping: protectedProcedure.query(async () => "pong") };\n`);
  mkdirSync(join(dir, "node_modules", "junk"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "junk", "x.ts"), "export const x = 1;\n");
  return dir;
}

const cleanAdapters = {
  frontend: ({ files }: any) => ({
    modules: files.filter((f: any) => f.ext !== ".css")
      .map((f: any) => ({ id: f.path, imports: [], exports: [], body: [] })),
    components: [{ id: "src/App.tsx#App", module: "src/App.tsx", name: "App", props: [], hooks: [], render: { k: "el", tag: "div" } }],
    functions: [], styles: {}, losses: [],
  }),
  server: () => ({
    procedures: [{ id: "ping", kind: "query" as const, input: null, auth: "protected", body: null }],
    losses: [],
  }),
};
// slopRoot with fake runtime/surfaces so a clean run is actually clean
function fakeSlopRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "slop-root-"));
  for (const track of ["runtime", "surfaces"]) {
    mkdirSync(join(dir, track, "src"), { recursive: true });
    writeFileSync(join(dir, track, "Cargo.toml"),
      `[package]\nname = "fake-${track}"\nversion = "0.1.0"\nedition = "2021"\n`);
    writeFileSync(join(dir, track, "src", "lib.rs"), "// fake\n");
  }
  return dir;
}

beforeAll(() => { root = mkdtempSync(join(tmpdir(), "slop-convert-")); app = fixture(); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); rmSync(app, { recursive: true, force: true }); });

describe("convert driver", () => {
  test("clean conversion with real adapters: exit 0, layout, schema", async () => {
    const out = join(root, "clean");
    const r = await convertApp({ appPath: app, outDir: out, adapters: cleanAdapters, slopRoot: fakeSlopRoot() });
    expect(r.exitCode).toBe(0);
    expect(r.summary.app).toBe("fixture-app");
    expect(r.summary.files).toBe(3); // node_modules ignored
    expect(r.summary.components).toBe(1);
    expect(r.summary.procedures).toBe(1);
    expect(r.summary.stubbed).toEqual([]);
    for (const f of ["bundle.json", "losses.json", "losses.md", "summary.json",
                     "Cargo.toml", "app/src/main.rs", "crates/runtime/Cargo.toml",
                     "crates/surfaces/Cargo.toml", ".slop-convert.json"])
      expect(existsSync(join(out, f))).toBe(true);
    expect(readFileSync(join(out, "Cargo.toml"), "utf8")).toContain("crates/runtime");
    expect(validateBundle(r.bundle)).toEqual([]);
    expect(verifyOutput(out).ok).toBe(true);
  });

  test("deterministic: re-run produces byte-identical artefacts", async () => {
    const out = join(root, "det");
    const opts = { appPath: app, outDir: out, adapters: cleanAdapters, slopRoot: fakeSlopRoot() };
    await convertApp(opts);
    const first = Object.fromEntries(
      ["bundle.json", "losses.json", "losses.md", "summary.json", "Cargo.toml", "app/src/main.rs"]
        .map((f) => [f, readFileSync(join(out, f), "utf8")]));
    const r2 = await convertApp(opts); // marked dir: regenerates without --force
    expect(r2.exitCode).toBe(0);
    for (const [f, bytes] of Object.entries(first))
      expect(readFileSync(join(out, f), "utf8")).toBe(bytes);
    expect(bundleHasNoTimestamp(first["bundle.json"]!)).toBe(true);
  });

  test("integrated seams: exit 2, losses named, never claims clean", async () => {
    const out = join(root, "stubbed");
    const r = await convertApp({ appPath: app, outDir: out, slopRoot: root /* no runtime/surfaces */ });
    expect(r.exitCode).toBe(2);
    expect(r.summary.stubbed).not.toContain("frontend");
    expect(r.summary.stubbed).not.toContain("server");
    expect(r.summary.lossesByConstruct["convert/server-no-registry"]).toBe(1);
    expect(r.summary.lossesByConstruct["convert/runtime-missing"]).toBe(1);
    expect(existsSync(join(out, "functions-rust"))).toBe(true);
    expect(existsSync(join(out, "components-rust"))).toBe(true);
    expect(readFileSync(join(out, "losses.md"), "utf8")).toContain("Parity is NOT claimed");
    expect(verifyOutput(out).ok).toBe(true);
  });

  test("safety: out inside app, app inside out, foreign out dir all refused", async () => {
    await expect(convertApp({ appPath: app, outDir: join(app, "out") })).rejects.toThrow(/read-only/);
    await expect(convertApp({ appPath: app, outDir: join(app, "..") })).rejects.toThrow(/must not contain/);
    const foreign = join(root, "foreign");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "keep.txt"), "mine");
    await expect(convertApp({ appPath: app, outDir: foreign })).rejects.toThrow(/--force/);
    expect(readFileSync(join(foreign, "keep.txt"), "utf8")).toBe("mine");
  });

  test("dry-run writes nothing and leaves a git app untouched", async () => {
    const gitApp = fixture();
    spawnSync("git", ["-C", gitApp, "init", "-q"]);
    spawnSync("git", ["-C", gitApp, "add", "-A"]);
    const before = gitStatus(gitApp);
    const r = await convertApp({ appPath: gitApp, dryRun: true });
    expect(r.exitCode).toBe(0);
    expect(r.summary.dryRun).toBe(true);
    expect(r.summary.readOnlyVerified).toBe(true);
    expect(gitStatus(gitApp)).toBe(before);
    expect(existsSync(join(gitApp, "bundle.json"))).toBe(false);
    rmSync(gitApp, { recursive: true, force: true });
  });

  test("full conversion leaves a git app untouched (before == after)", async () => {
    const gitApp = fixture();
    spawnSync("git", ["-C", gitApp, "init", "-q"]);
    spawnSync("git", ["-C", gitApp, "add", "-A"]);
    const before = gitStatus(gitApp);
    const r = await convertApp({
      appPath: gitApp, outDir: join(root, "gitapp-out"),
      adapters: cleanAdapters, slopRoot: fakeSlopRoot(),
    });
    expect(r.summary.readOnlyVerified).toBe(true);
    expect(gitStatus(gitApp)).toBe(before);
    rmSync(gitApp, { recursive: true, force: true });
  });

  test("duplicate adapter ids are disambiguated, named, not fatal", async () => {
    const dup = {
      frontend: () => ({
        modules: [], components: [], styles: {}, losses: [],
        functions: [1, 2, 3].map(() => ({
          id: "src/util.ts#helper", module: "src/util.ts", name: "helper",
          params: [], body: [], async: false, generator: false,
        })),
      }),
      server: () => ({ procedures: [], losses: [] }),
    };
    const r = await convertApp({
      appPath: app, outDir: join(root, "dup"), adapters: dup, slopRoot: fakeSlopRoot(),
    });
    expect(r.exitCode).toBe(2);
    expect(r.bundle!.functions.map((f) => f.id)).toEqual([
      "src/util.ts#helper", "src/util.ts#helper@2", "src/util.ts#helper@3",
    ]);
    expect(r.summary.lossesByConstruct["convert/duplicate-id"]).toBe(1);
    expect(validateBundle(r.bundle)).toEqual([]);
  });

  test("validateBundle rejects malformed bundles", () => {
    expect(validateBundle(null).length).toBeGreaterThan(0);
    expect(validateBundle({ schema: "nope" }).length).toBeGreaterThan(0);
    const dup = {
      schema: "slop.convert/1", app: { name: "x", sourceHash: "y" },
      modules: [{ id: "a" }, { id: "a" }], components: [], functions: [],
      procedures: [{ id: "p", kind: "sideways" }], styles: {}, losses: [],
    };
    const errors = validateBundle(dup);
    expect(errors.some((e) => e.includes("duplicate"))).toBe(true);
    expect(errors.some((e) => e.includes("bad kind"))).toBe(true);
  });

  test("CLI: convert fixture exits 2 with named losses, summary readable", () => {
    const out = join(root, "cli-out");
    const r = spawnSync("bun", ["packages/kernel/src/cli.ts", "convert", app, "--out", out],
      { cwd: join(import.meta.dir, "..", ".."), encoding: "utf8", timeout: 60_000 });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("converted fixture-app");
    expect(r.stdout).toContain("workflow 1");
    expect(r.stdout).toContain("workflow 2");
    expect(r.stdout).toContain("parity NOT claimed");
    expect(existsSync(join(out, "bundle.json"))).toBe(true);
  }, 60_000);

  test("CLI: convert --dry-run exits 0 and writes nothing", () => {
    const r = spawnSync("bun", ["packages/kernel/src/cli.ts", "convert", app, "--dry-run"],
      { cwd: join(import.meta.dir, "..", ".."), encoding: "utf8", timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("dry-run");
  }, 60_000);
});

function bundleHasNoTimestamp(json: string): boolean {
  return !/"(generatedAt|timestamp|convertedAt)"/.test(json);
}

describe("dynamic-import loss dedupe", () => {
  test("one site one loss across stages; distinct sites kept", async () => {
    const { sortLosses } = await import(
      "../../packages/kernel/src/convert/driver/index");
    const l = (construct: string, file: string, line: number,
      message: string) => ({ tier: "T1" as const, construct, file, line, message });
    const out = sortLosses([
      l("convert/dynamic-import", "a.ts", 59,
        "dynamic import() with a non-literal specifier cannot resolve"),
      l("aot/dynamic-import", "a.ts", 1,
        "dynamic import() with a non-literal specifier emitted as pending"),
      l("convert/dynamic-import", "b.tsx", 175,
        "dynamic import('@tauri-apps/api/event') resolves to a partial host namespace"),
      l("wf2/dynamic-import", "b.tsx", 45,
        "dynamic import('@tauri-apps/api/event') has no emitted module"),
      // Two distinct non-literal sites in one file stay two.
      l("convert/dynamic-import", "c.ts", 10,
        "dynamic import() with a non-literal specifier cannot resolve"),
      l("convert/dynamic-import", "c.ts", 20,
        "dynamic import() with a non-literal specifier cannot resolve"),
      l("aot/dynamic-import", "c.ts", 1,
        "dynamic import() with a non-literal specifier emitted as pending"),
      l("aot/dynamic-import", "c.ts", 1,
        "dynamic import() with a non-literal specifier emitted as pending"),
    ]);
    expect(out.length).toBe(4);
    expect(out.filter((x) => x.file === "a.ts")[0]!.construct)
      .toBe("convert/dynamic-import");
  });
});

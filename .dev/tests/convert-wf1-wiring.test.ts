// Workflow 2 components calling real Workflow 1 functions (issue #111):
// one canonical Value, calls resolve through re-export chains to the
// emitted functions crate, stubs only for refs with a named reason.
import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { convertFunctions } from "../../packages/kernel/src/convert/aot/functions";
import { emitCrate } from "../../packages/kernel/src/convert/aot-components/emit";
import { convertProject } from "../../packages/kernel/src/convert/frontend/project";

const CARGO = `${process.env.HOME}/.cargo/bin/cargo`;
const SURFACE_NODE = join(import.meta.dir, "..", "..", "packages", "surfaces", "crates", "surface-node");

function fixtureApp(): string {
  const root = mkdtempSync(join(import.meta.dir, "..", "..", "..", "slop-wiring-app-"));
  mkdirSync(join(root, "src", "util"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), "{}");
  mkdirSync(join(root, "packages", "lib", "src"), { recursive: true });
  writeFileSync(join(root, "packages", "lib", "src", "math.ts"),
    `export function add(a: number, b: number): number { return a + b; }\n`);
  writeFileSync(join(root, "src", "util", "format.ts"), `
import { add } from "../../packages/lib/src/math";
export function shout(s: string): string { return s.toUpperCase() + "!"; }
export function total(): number { return add(20, 22); }
export const label = "hi";
export const twice = (n: number): number => n * 2;
export default function greet(name: string): string { return "hello " + name; }
`);
  writeFileSync(join(root, "src", "util", "index.ts"),
    `export * from "./format";\n`);
  writeFileSync(join(root, "src", "App.tsx"), `
import { useState } from "react";
import greet, { shout, label, twice, total } from "./util/format";
import { shout as shoutViaBarrel } from "./util/index";
const LOCAL_WIDTH = 320;
function localHelper(n: number): number { return n + LOCAL_WIDTH; }
export function App() {
  const [n, setN] = useState(1);
  return (
    <div>
      <span>{shout(label)}</span>
      <span>{shoutViaBarrel(greet("patrik"))}</span><span>{total()}</span>
      <span>{localHelper(1)}</span>
      <button onClick={() => setN(twice(n))}>{n}</button>
    </div>
  );
}
`);
  return root;
}

describe("wf1 wiring", () => {
  test("components call real wf1 functions, one Value, cargo runs", async () => {
    const app = fixtureApp();
    const out = mkdtempSync(join(import.meta.dir, "..", "..", "..", "slop-wiring-out-"));
    const wf1 = await convertFunctions(app, join(out, "functions-rust"),
      { splitCrates: true });
    expect(wf1.modulesEmitted).toBe(4); // 3 .ts + App.tsx
    // Split per package group (acyclic here): src + packages/lib + slop-rt.
    expect(wf1.crates?.map((c) => c.name).sort())
      .toEqual(["converted-packages-lib", "converted-src"]);

    const bundle = await convertProject(app, { collect: true });
    const wf2 = emitCrate(bundle.modules, bundle.components, {
      outDir: join(out, "components-rust"),
      crateName: "wf2-wiring-proof",
      surfaceNodePath: SURFACE_NODE,
      wf1: { crateName: "converted-app", path: "../functions-rust" },
      mainRs: `
use wf2_wiring_proof::components::src::app::App;
use wf2_wiring_proof::support::Value;
fn text(node: &wf2_wiring_proof::support::Node, out: &mut String) {
    if let Some(t) = &node.text { out.push_str(t); out.push('|'); }
    for c in &node.children { text(c, out); }
}
fn main() {
    let mut app = App::new(Value::obj(vec![]));
    let mut s = String::new();
    text(&app.render(), &mut s);
    println!("before: {s}");
    assert!(s.contains("HI!"), "real wf1 shout(label): {s}");
    assert!(s.contains("HELLO PATRIK!"), "barrel + default wf1 fns: {s}");
    assert!(s.contains("42"), "cross-crate wf1 call total()->add(): {s}");
    assert!(s.contains("321"), "module-level non-exported helper+const: {s}");
    let ids = app.handler_ids();
    assert_eq!(ids.len(), 1);
    app.dispatch(ids[0], Value::Undefined);
    let mut s2 = String::new();
    text(&app.render(), &mut s2);
    println!("after: {s2}");
    assert!(s2.contains("2"), "handler calls real wf1 twice(): {s2}");
    println!("wiring ok");
}
`,
    });
    // Every wf1 ref resolved to a real item: zero stubs.
    expect(wf2.wf1Stubs.length).toBe(0);
    expect(wf2.losses.filter((l) => l.construct === "wf2/wf1-stub").length).toBe(0);
    const refs = wf2.components.flatMap((c) => c.wf1Refs);
    expect(refs.length).toBeGreaterThanOrEqual(4);
    expect(refs.every((r) => r.target?.includes("crate::wf1::"))).toBe(true);

    const run = execSync(`${CARGO} run --offline`, {
      cwd: join(out, "components-rust"), encoding: "utf8",
      timeout: 300_000,
      env: { ...process.env, CARGO_BUILD_JOBS: "1",
        CARGO_TARGET_DIR: join(out, "target") },
    });
    expect(run).toContain("wiring ok");
  }, 320_000);
});

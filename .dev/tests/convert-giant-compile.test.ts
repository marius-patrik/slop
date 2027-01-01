// Giant-crate partition (issue #111): package groups cycle, modules
// (almost) don't. Oversized group crates partition along module SCCs
// into topo-ordered bins; references stay direct paths, the root
// facade keeps crate::<module path> unchanged, rustc memory is
// bounded by bin size instead of the whole SCC group.
import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  convertFunctions, partitionModules,
} from "../../packages/kernel/src/convert/aot/functions";

const CARGO = `${process.env.HOME}/.cargo/bin/cargo`;

function fixtureApp(): string {
  const root = mkdtempSync(join(import.meta.dir, "..", "..", "..", "slop-giant-app-"));
  writeFileSync(join(root, "tsconfig.json"), "{}");
  // packages/a <-> packages/b cycle at group level (one SCC crate
  // without partition); module graph is a chain + one 2-cycle.
  for (const p of ["a", "b"]) mkdirSync(join(root, "packages", p, "src"),
    { recursive: true });
  for (let i = 0; i < 6; i++) {
    writeFileSync(join(root, "packages", "a", "src", `m${i}.ts`), `
import { b${i} } from "../../b/src/m${i}";
export const av${i} = ${i};
export function a${i}(): number { return b${i}() + av${i}; }
`);
    writeFileSync(join(root, "packages", "b", "src", `m${i}.ts`), i === 0 ? `
export function b0(): number { return 100; }
` : `
import { a${i - 1} } from "../../a/src/m${i - 1}";
export function b${i}(): number { return a${i - 1}() + 1; }
`);
  }
  // Module 2-cycle: must stay in one bin (SCC atomic).
  writeFileSync(join(root, "packages", "a", "src", "cyc1.ts"), `
import { cyc2 } from "./cyc2";
export function cyc1(n: number): number { return n <= 0 ? 0 : cyc2(n - 1) + 1; }
`);
  writeFileSync(join(root, "packages", "a", "src", "cyc2.ts"), `
import { cyc1 } from "./cyc1";
export function cyc2(n: number): number { return n <= 0 ? 0 : cyc1(n - 1) + 1; }
`);
  // foo.ts + foo/bar.ts siblings: _children convention must survive
  // the pair landing in different bins.
  mkdirSync(join(root, "packages", "a", "src", "foo"), { recursive: true });
  writeFileSync(join(root, "packages", "a", "src", "foo.ts"),
    `export function foo(): number { return 7; }\n`);
  writeFileSync(join(root, "packages", "a", "src", "foo", "bar.ts"), `
import { foo } from "../foo";
export function bar(): number { return foo() + 1; }
`);
  // var hoisting: assigned in a switch case, declared later at body
  // level (real DockFlow scramjet inject.js pattern, E0425 before fix).
  writeFileSync(join(root, "packages", "b", "src", "varhoist.ts"), `
export function varhoist(cmd: string): number {
  var result;
  switch (cmd) {
    case "sync": {
      bindings = [1, 2, 3];
      result = bindings.length;
      break;
    }
    default:
      result = bindings ? bindings.length : -1;
  }
  var bindings = null;
  return result;
}
const self = { id: "me" };
export function selfId(): string { return self.id; }
export function notePattern(): string {
  const money = (n: number) => "$" + n;
  const centre = { note: noteFor(5, 3) };
  function noteFor(value: number, budget: number) {
    return value > budget ? money(value - budget) + " over" : "ok";
  }
  return centre.note;
}
`);
  // export default <host import> (DockFlow i18n pattern): module emits
  // __default, importers must not resolve to the local name (E0425).
  writeFileSync(join(root, "packages", "b", "src", "hostdefault.ts"), `
import thing from "some-host-pkg";
export default thing;
`);
  writeFileSync(join(root, "packages", "b", "src", "reexport.ts"),
    `export { Thing as RenamedThing } from "some-host-pkg";\n`);
  writeFileSync(join(root, "packages", "b", "src", "top.ts"), `
import hostDefault from "./hostdefault";
import { RenamedThing } from "./reexport";
export function hostKind(): string {
  return typeof hostDefault + "/" + typeof RenamedThing;
}
import { a5 } from "../../a/src/m5";
import { cyc1 } from "../../a/src/cyc1";
import { bar } from "../../a/src/foo/bar";
export function top(): number { return a5() + cyc1(3) + bar(); }
`);
  return root;
}

describe("giant compile partition", () => {
  test("partitionModules: SCC atomic, deps in earlier bins", () => {
    const edges = new Map<string, string[]>([
      ["a", ["b"]], ["b", ["a"]], ["c", ["a"]], ["d", ["c"]], ["e", []],
    ]);
    const bins = partitionModules(["a", "b", "c", "d", "e"], edges, 2);
    const binOf = new Map(bins.flatMap((b, i) => b.map((f) => [f, i])));
    expect(binOf.get("a")).toBe(binOf.get("b")); // cycle stays together
    for (const [v, ws] of edges)
      for (const w of ws)
        expect(binOf.get(w)!).toBeLessThanOrEqual(binOf.get(v)!);
    expect(bins.every((b) => b.length <= 2)).toBe(true);
    // Byte cap binds even when module cap does not.
    const weights = new Map([["a", 900], ["b", 900], ["c", 900],
      ["d", 900], ["e", 900]]);
    const byBytes = partitionModules(["a", "b", "c", "d", "e"], edges,
      100, weights, 1000);
    for (const b of byBytes)
      expect(b.reduce((n, f) => n + weights.get(f)!, 0))
        .toBeLessThanOrEqual(1800); // SCC a+b atomic may exceed cap
    expect(byBytes.length).toBeGreaterThan(bins.length);
  });

  test("cyclic groups partition, cargo runs registry across bins", async () => {
    const app = fixtureApp();
    const out = mkdtempSync(join(import.meta.dir, "..", "..", "..", "slop-giant-out-"));
    const wf1 = await convertFunctions(app, join(out, "functions-rust"),
      { splitCrates: true, maxModulesPerCrate: 4 });
    // 17 modules, group SCC would be one crate; cap 4 partitions it.
    expect(wf1.crates!.length).toBeGreaterThan(2);
    expect(wf1.crates!.every((c) => c.modules <= 4)).toBe(true);
    expect(wf1.crates!.reduce((n, c) => n + c.modules, 0))
      .toBe(wf1.modulesEmitted);

    mkdirSync(join(out, "functions-rust", "examples"), { recursive: true });
    writeFileSync(join(out, "functions-rust", "examples", "probe.rs"), `
fn main() {
    let reg = converted_app::__slop::registry::registry();
    let top = reg.iter().find(|e| e.name == "top").expect("top registered");
    let v = (top.call)(&[]);
    // a5 chain: b0=100, a_i = b_i + i, b_i = a_{i-1}+1
    // a0=100 a1=102 a2=105 a3=109 a4=114 a5=120; + cyc1(3)=3 + bar()=8
    println!("top={}", v.to_string_js());
    assert_eq!(v.to_string_js(), "131");
    // Root facade path unchanged, incl. foo_children convention.
    let bar = converted_app::packages::a::src::foo_children::bar::bar(&[]);
    assert_eq!(bar.to_string_js(), "8");
    let vh = reg.iter().find(|e| e.name == "varhoist").expect("varhoist");
    assert_eq!((vh.call)(&[converted_app::__slop::rt::Value::str("sync")])
        .to_string_js(), "3");
    assert_eq!((vh.call)(&[converted_app::__slop::rt::Value::str("x")])
        .to_string_js(), "-1");
    let hk = reg.iter().find(|e| e.name == "hostKind").expect("hostKind");
    assert!(!(hk.call)(&[]).to_string_js().is_empty());
    let np = reg.iter().find(|e| e.name == "notePattern").expect("notePattern");
    assert_eq!((np.call)(&[]).to_string_js(), "$2 over");
    let si = reg.iter().find(|e| e.name == "selfId").expect("selfId");
    assert_eq!((si.call)(&[]).to_string_js(), "me");
    println!("giant ok");
}
`);
    const run = execSync(`${CARGO} run --offline --example probe`, {
      cwd: join(out, "functions-rust"), encoding: "utf8",
      timeout: 300_000,
      env: { ...process.env, CARGO_BUILD_JOBS: "1",
        CARGO_TARGET_DIR: join(out, "target") },
    });
    expect(run).toContain("giant ok");
  }, 320_000);
});

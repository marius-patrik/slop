import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
// Cargo fixtures must not build in /tmp (512M tmpfs on the VM).
const tmpdir = () => join(homedir(), "workspace", "tmp-work");
import { join } from "node:path";
import { convertFunctions } from "../../packages/kernel/src/convert/aot/functions";
import { rustType, sanitizeIdent } from "../../packages/kernel/src/convert/aot/emit";

const CARGO = `${process.env.HOME}/.cargo/bin/cargo`;

function fixtureApp(): string {
  const root = mkdtempSync(join(tmpdir(), "slop-aot-app-"));
  mkdirSync(join(root, "src", "util"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), "{}");
  writeFileSync(join(root, "src", "util", "math.ts"), `
export function add(a: number, b: number): number { return a + b; }
export const scale = (xs: number[], factor: number): number[] =>
  xs.map((x) => x * factor);
export interface Point { x: number; y: number; label?: string }
export const ORIGIN = { x: 0, y: 0 };
let counter = 0;
export function bump(): number { counter += 1; return counter; }
export let level = 10;
export function raise(): void { level += 5; }
export class Counter {
  n = 0;
  inc(): number { this.n += 1; return this.n; }
}
`);
  writeFileSync(join(root, "src", "util", "index.ts"), `
export * from "./math";
export * as mathNs from "./math";
`);
  writeFileSync(join(root, "src", "greeter.ts"), `
import { add, scale } from "./util/math";
import * as math from "./util/math";
import * as barrel from "./util/index";
import { mathNs } from "./util/index";
import { readFileSync } from "node:fs";
export { readFileSync };
export function greet(name: string, times: number): string {
  const parts: string[] = [];
  for (let i = 0; i < times; i++) parts.push(\`hello \${name}\`);
  return parts.join(", ");
}
export function total(xs: number[]): number {
  return scale(xs, 2).reduce((acc, x) => add(acc, x), 0);
}
export async function load(path: string): Promise<string> {
  return String(readFileSync(path));
}
export class Box {
  value: number;
  static count = 0;
  static make(v: number): Box { Box.count += 1; return new Box(v); }
  static { Box.count = 10; }
  constructor(v: number) { this.value = v; }
  double(): number { return this.value * 2; }
  get triple(): number { return this.value * 3; }
  set triple(v: number) { this.value = v / 3; }
  ["quad" + "ruple"](): number { return this.value * 4; }
}
export function boxFeatures(): number {
  const b = Box.make(2);
  b.triple = 9;
  return b.double() + b.triple + b.quadruple() + Box.count;
}
export const objAcc = { _v: 5, get v(): number { return this._v; },
  set v(x: number) { this._v = x; } };
export function objFeatures(): number { objAcc.v = 7; return objAcc.v; }
export function makeBox(v: number): number { return new Box(v).double(); }
export function originSum(): number {
  return math.add(math.ORIGIN.x, math.ORIGIN.y) + math.bump();
}
export function nsValueFeatures(): string {
  math.raise();
  const snapshot = math;
  const { add } = math;
  return [
    Object.keys(math).sort().join(","),
    add(1, 2),
    snapshot.level,
    barrel.add(2, 3),
    Object.keys(barrel).sort().join(","),
    mathNs.add(4, 5),
    Object.keys(mathNs).sort().join(","),
    new math.Counter().inc() + new barrel.Counter().inc(),
  ].join("|");
}
class Named {
  label: string;
  kind = "base";
  constructor(name: string) { this.label = name; }
  describe(): string { return "base:" + this.label; }
  get shout(): string { return this.label + "!"; }
  rename(n: string): void { this.label = n; }
}
class Loud extends Named {
  volume: number;
  echo = this.label + "?";
  constructor(name: string, volume: number) {
    super(name.toUpperCase());
    this.volume = volume;
  }
  describe(): string { return super.describe() + " x" + this.volume; }
  get shout(): string { return super.shout + "?"; }
}
export function loudFeatures(): string {
  const l = new Loud("hey", 3);
  l.rename("yo");
  return [l.describe(), l.echo, l.shout, l.kind, l.label].join("|");
}
class CodedError extends Error {
  code: number;
  constructor(msg: string, code: number) {
    super("E:" + msg);
    this.code = code;
  }
}
export function errorFeatures(): string {
  const e = new CodedError("bad", 7);
  return e.message + "|" + e.name + "|" + e.code;
}
class A {
  static who(): string { return "A"; }
  static only(): string { return "only"; }
}
class B extends A {
  static who(): string { return super.who() + ">B"; }
}
export function staticFeatures(): string {
  return B.who() + "|" + B.only();
}
class Point2 {
  x: number;
  constructor(x: number) { this.x = x; }
}
class Point3 extends Point2 { z = 9; }
export function defaultCtor(): number {
  const p = new Point3(4);
  return p.x + p.z;
}
export namespace Tools {
  export let count = 1;
  export function inc(): number { count += 1; return count; }
  export const label = "tools";
}
export function nsFeatures(): string {
  Tools.inc();
  return Tools.label + "|" + Tools.count;
}
`);
  writeFileSync(join(root, "src", "App.tsx"), `
export function App() { return <div className="flex">hi</div>; }
`);
  return root;
}

describe("aot emitter units", () => {
  test("sanitizeIdent escapes keywords and punctuation", () => {
    expect(sanitizeIdent("type")).toBe("r#type");
    expect(sanitizeIdent("$foo-bar")).toBe("_foo_bar");
  });
  test("rustType maps simple annotations only", () => {
    expect(rustType("string")?.rust).toBe("String");
    expect(rustType("number[]")?.rust).toBe("std::vec::Vec<f64>");
    expect(rustType("string | null")?.rust).toBe("std::option::Option<String>");
    expect(rustType("Record<string, number>")).toBeNull();
  });
});

describe("workflow 1 conversion", () => {
  test("emits .rs tree, copies tsx, registry, cargo checks", async () => {
    const app = fixtureApp();
    const out = mkdtempSync(join(tmpdir(), "slop-aot-out-"));
    const result = await convertFunctions(app, out);
    expect(result.modulesEmitted).toBe(4); // 3 .ts + App.tsx helpers
    expect(result.componentsCopied).toBe(1);
    expect(result.functionsRegistered).toBeGreaterThanOrEqual(5);
    expect(result.typedWrappers).toBeGreaterThanOrEqual(2);
    expect(result.interfacesEmitted).toBe(1);
    const tsx = readFileSync(join(out, "src", "App.tsx"), "utf8");
    expect(tsx).toContain("className");
    // In-place layout: .rs replaces .ts in the same directory, .tsx
    // unchanged beside its emitted .rs, support only under __slop/.
    expect(readFileSync(join(out, "src", "App.rs"), "utf8"))
      .toContain("pub fn App(");
    // Namespace values/members, super, and TS namespaces are
    // implemented, not losses, in this fixture.
    expect(result.losses.filter((l) =>
      ["aot/namespace-value", "aot/namespace-member", "aot/super",
        "aot/namespace", "convert/namespace"].includes(l.construct)))
      .toEqual([]);
    const registry = readFileSync(join(out, "__slop", "registry.rs"), "utf8");
    expect(registry).toContain("greeter.ts#greet");
    const greeter = readFileSync(join(out, "src", "greeter.rs"), "utf8");
    expect(greeter).toContain("pub static readFileSync");
    const math = readFileSync(join(out, "src", "util", "math.rs"), "utf8");
    expect(math).toContain("pub fn add(");
    expect(math).toContain("add_typed");
    const check = execSync(`${CARGO} check --offline`, {
      cwd: out, encoding: "utf8", timeout: 300_000,
    });
    expect(check).toBeDefined();
    // Execute the generated Rust: typed wrappers + registry dispatch.
    mkdirSync(join(out, "examples"), { recursive: true });
    writeFileSync(join(out, "examples", "smoke.rs"), `
use converted_app::__slop::registry::registry;
use converted_app::__slop::rt::Value;
fn main() {
    assert_eq!(converted_app::src::util::math::add_typed(2.0, 3.0), 5.0);
    assert_eq!(converted_app::src::greeter::greet_typed("patrik".into(), 2.0),
        "hello patrik, hello patrik");
    assert_eq!(converted_app::src::greeter::total_typed(vec![1.0, 2.0, 3.0]), 12.0);
    assert_eq!(converted_app::src::greeter::makeBox_typed(21.0), 42.0);
    assert_eq!(converted_app::src::greeter::boxFeatures_typed(), 38.0);
    assert_eq!(converted_app::src::greeter::objFeatures_typed(), 7.0);
    assert_eq!(converted_app::src::greeter::originSum_typed(), 1.0);
    assert_eq!(converted_app::src::greeter::nsValueFeatures_typed(),
        "Counter,ORIGIN,add,bump,level,raise,scale|3|15|5|Counter,ORIGIN,add,bump,level,mathNs,raise,scale|9|Counter,ORIGIN,add,bump,level,raise,scale|2");
    assert_eq!(converted_app::src::greeter::loudFeatures_typed(),
        "base:yo x3|HEY?|yo!?|base|yo");
    assert_eq!(converted_app::src::greeter::errorFeatures_typed(),
        "E:bad|Error|7");
    assert_eq!(converted_app::src::greeter::staticFeatures_typed(),
        "A>B|only");
    assert_eq!(converted_app::src::greeter::defaultCtor_typed(), 13.0);
    assert_eq!(converted_app::src::greeter::nsFeatures_typed(), "tools|2");
    let reg = registry();
    let greet = reg.iter().find(|e| e.id == "src/greeter.ts#greet").unwrap();
    let out = (greet.call)(&[Value::str("x"), Value::Num(1.0)]);
    assert_eq!(out.to_string_js(), "hello x");
    println!("smoke ok: {} registry entries", reg.len());
}
`);
    const run = execSync(`${CARGO} run --offline --example smoke`, {
      cwd: out, encoding: "utf8", timeout: 300_000,
    });
    expect(run).toContain("smoke ok");
  }, 320_000);
});

import { lowerModule } from "../../packages/kernel/src/convert/frontend/lower";
import { emitModule } from "../../packages/kernel/src/convert/aot/functions";
import { makeEnv } from "../../packages/kernel/src/convert/aot/emit";
import { moduleInfoOf } from "../../packages/kernel/src/convert/aot/module-info";

describe("unresolved-name root causes", () => {
  const emit = (src: string) => {
    const { module } = lowerModule("src/x.ts", src,
      () => ({ resolved: null, kind: "host" as const }));
    const env = makeEnv("src/x.ts");
    const info = moduleInfoOf(module);
    env.moduleNames = info.declKinds;
    for (const imp of module.imports) for (const b of imp.bindings)
      if (!b.typeOnly) env.imports.set(b.local, {
        path: "crate::x", imported: b.imported, kind: "host",
        source: imp.source });
    const { code } = emitModule(env, module, info);
    return { code, losses: [...env.losses, ...module.losses] };
  };
  const unresolved = (src: string) => emit(src).losses
    .filter((l) => l.construct === "aot/unresolved-name");

  test("closure referencing later sibling const (timer shape)", () => {
    const src = `
      export function start(): () => void {
        const cleanup = () => clearTimeout(timer);
        const timer = setTimeout(() => {}, 10);
        return cleanup;
      }`;
    expect(unresolved(src)).toEqual([]);
    expect(emit(src).code).toContain("Value::cell(Value::Undefined)");
  });

  test("mutual const closures + fnDecl calling later const", () => {
    const src = `
      export function run(): number { return evaluate(1); }
      const evaluate = (n: number): number =>
        n <= 0 ? 0 : helper(n - 1);
      const helper = (n: number): number => evaluate(n);`;
    expect(unresolved(src)).toEqual([]);
  });

  test("ambient declare const reads globalThis, named host obligation", () => {
    const src = `
      declare const __APP_VERSION__: string | undefined;
      export function version(): string {
        return typeof __APP_VERSION__ === "string"
          ? __APP_VERSION__ : "dev";
      }`;
    const { losses } = emit(src);
    expect(losses.filter((l) =>
      l.construct === "aot/unresolved-name")).toEqual([]);
    expect(losses.some((l) =>
      l.construct === "convert/ambient-declare")).toBe(true);
  });

  test("standard bare globals resolve (ClipboardItem/setImmediate)", () => {
    const src = `
      export function go(parts: unknown): void {
        if (typeof ClipboardItem !== "undefined")
          void new ClipboardItem(parts);
        setImmediate(() => {});
        requestIdleCallback(() => {});
        addEventListener("resize", () => {});
      }`;
    expect(unresolved(src)).toEqual([]);
  });
});

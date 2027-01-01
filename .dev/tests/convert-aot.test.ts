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
`);
  writeFileSync(join(root, "src", "greeter.ts"), `
import { add, scale } from "./util/math";
import * as math from "./util/math";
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
  constructor(v: number) { this.value = v; }
  double(): number { return this.value * 2; }
}
export function makeBox(v: number): number { return new Box(v).double(); }
export function originSum(): number {
  return math.add(math.ORIGIN.x, math.ORIGIN.y) + math.bump();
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
    expect(result.modulesEmitted).toBe(3); // 2 .ts + App.tsx helpers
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
    assert_eq!(converted_app::src::greeter::originSum_typed(), 1.0);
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

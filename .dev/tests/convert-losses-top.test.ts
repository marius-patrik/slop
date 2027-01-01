import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { convertFunctions } from "../../packages/kernel/src/convert/aot/functions";
import { convertSource } from "../../packages/kernel/src/convert/frontend/project";
import { emitComponent } from "../../packages/kernel/src/convert/aot-components/component";

const CARGO = `${process.env.HOME}/.cargo/bin/cargo`;

describe("wf2 fragment + spread emission", () => {
  test("fragment renders children, no dynamic-tag loss", () => {
    const r = convertSource("test.tsx", `
      export function Wrap({ label }: { label: string }) {
        const base = { a: 1, b: 2 };
        const { a, ...rest } = base;
        const items = [1, ...[2, 3]];
        return <><span>{label}</span><span>{a + rest.b + items.length}</span></>;
      }`);
    const comp = r.components.find((c) => c.name === "Wrap")!;
    const out = emitComponent(r.module, comp,
      new Set(r.components.map((c) => c.id)));
    expect(out.losses.some((l) => l.construct === "wf2/jsx-dynamic-tag"))
      .toBe(false);
    expect(out.losses.some((l) => l.construct === "wf2/spread-array"))
      .toBe(false);
    expect(out.losses.some((l) => l.construct === "wf2/rest-destructure"))
      .toBe(false);
    expect(out.code).toContain("Kind::Fragment");
    expect(out.code).toContain("iter_values");
  });
});

describe("try flow + spread/rest (differential vs JS)", () => {
  test("return/break/continue through try, finally, catch execute", async () => {
    const app = mkdtempSync(join(homedir(), "workspace/tmp-work/lt-app-"));
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "tsconfig.json"), "{}");
    writeFileSync(join(app, "src", "flow.ts"), `
const log: string[] = [];
export function tryReturn(x: number): string {
  try {
    if (x > 0) return "pos";
    throw new Error("neg");
  } catch (e) {
    return "caught";
  } finally {
    log.push("fin");
  }
}
export function tryLoop(): string {
  const out: string[] = [];
  for (let i = 0; i < 6; i++) {
    try {
      if (i === 2) continue;
      if (i === 4) break;
      if (i === 3) throw new Error("three");
      out.push(String(i));
    } catch {
      out.push("c" + i);
    } finally {
      out.push("f" + i);
    }
  }
  return out.join(",");
}
export function spreadRest(): string {
  const base = { a: 1, b: 2, c: 3 };
  const merged = { ...base, b: 20, ["d"]: 4 };
  const { a, ...rest } = merged;
  const arr = [0, ...[1, 2], 3];
  const sum = (...xs: number[]) => xs.reduce((p, q) => p + q, 0);
  const obj: any = { n: 1 };
  obj.n++;
  ++obj.n;
  delete obj.n;
  return [a, rest.b, rest.c, rest.d, arr.join("-"), sum(...arr),
    String(obj.n)].join(";");
}
export function logJoin(): string { return log.join(","); }
`);
    writeFileSync(join(app, "src", "inner.ts"), `
export function useThing(x: number): number { return x * 2; }
export const answer = 42;
export type Thing = { x: number };
export interface Other { y: string }
export default function hidden(): number { return 0; }
`);
    writeFileSync(join(app, "src", "barrel.ts"), `
export * from "./inner";
export const own = 1;
`);
    writeFileSync(join(app, "src", "usebarrel.ts"), `
import { useThing, answer } from "./barrel";
export function viaBarrel(): string {
  return useThing(21) + ";" + answer;
}
`);
    const out = mkdtempSync(join(homedir(), "workspace/tmp-work/lt-out-"));
    const result = await convertFunctions(app, out);
    const constructs = new Map(result.lossesByConstruct
      .map((l) => [l.construct, l.occurrences]));
    expect(constructs.get("aot/try-flow") ?? 0).toBe(0);
    expect(constructs.get("aot/for-continue") ?? 0).toBe(0);
    expect(constructs.get("aot/export-star") ?? 0).toBe(0);
    expect(constructs.get("aot/hook-host") ?? 0).toBe(0);

    mkdirSync(join(out, "examples"), { recursive: true });
    writeFileSync(join(out, "examples", "smoke.rs"), `
use converted_app::__slop::rt::Value;
fn call(f: fn(&[Value]) -> Value, args: &[Value]) -> String {
    f(args).to_string_js()
}
fn main() {
    assert_eq!(call(converted_app::src::flow::tryReturn, &[Value::Num(1.0)]), "pos");
    assert_eq!(call(converted_app::src::flow::tryReturn, &[Value::Num(-1.0)]), "caught");
    assert_eq!(call(converted_app::src::flow::logJoin, &[]), "fin,fin");
    assert_eq!(call(converted_app::src::flow::tryLoop, &[]),
        "0,f0,1,f1,f2,c3,f3,f4");
    assert_eq!(call(converted_app::src::flow::spreadRest, &[]),
        "1;20;3;4;0-1-2-3;6;undefined");
    assert_eq!(call(converted_app::src::usebarrel::viaBarrel, &[]), "42;42");
    assert_eq!(call(converted_app::src::barrel::useThing, &[Value::Num(3.0)]), "6");
    println!("losses-top smoke ok");
}
`);
    const run = execSync(`${CARGO} run --offline --example smoke`, {
      cwd: out, encoding: "utf8", timeout: 300_000,
      env: { ...process.env, CARGO_BUILD_JOBS: "2",
        CARGO_TARGET_DIR: join(homedir(), "workspace/tmp-work/losses-top-target") },
    });
    expect(run).toContain("losses-top smoke ok");
  }, 320_000);
});

describe("style vars + dynamic class consts + app css", () => {
  test("component-local vars, ancestor vars, imported const class", async () => {
    const { convertSource } = await import("../../packages/kernel/src/convert/frontend/project");
    const { lowerModule, resolveImportedClassConsts } =
      await import("../../packages/kernel/src/convert/frontend/lower");
    const { makeResolver } = await import("../../packages/kernel/src/convert/frontend/resolve");
    const { emitComponent } = await import("../../packages/kernel/src/convert/aot-components/component");
    const src = `
      import { FOCUS } from "./consts";
      const local = "flex gap-2";
      export function Card({ w }: { w: number }) {
        return (
          <div className="[--gutter:12px] p-2" style={{ width: w }}>
            <style>{\`.card-root { --radius: 9px; } .card-root:hover { opacity: 0.9; }\`}</style>
            <div className={FOCUS + " left-(--gutter) rounded-(--radius) text-[color:var(--foreground)]"}>
              <span className={local}>hi</span>
            </div>
          </div>
        );
      }`;
    const resolver = makeResolver("/nonexistent", {});
    const card = lowerModule("card.tsx", src, resolver);
    const consts = lowerModule("consts.ts",
      `export const FOCUS = "outline-none ring-offset-background top-full";`,
      resolver);
    card.module.imports[0]!.resolved = "consts.ts";
    resolveImportedClassConsts([card.module, consts.module]);
    const comp = card.components.find((c) => c.name === "Card")!;
    const out = emitComponent(card.module, comp,
      new Set(card.components.map((c) => c.id)));
    const constructs = new Set(out.losses.map((l) => l.construct));
    expect(constructs.has("wf2/style-value")).toBe(false);
    expect(constructs.has("wf2/dynamic-class")).toBe(false);
    expect(constructs.has("wf2/unknown-classes")).toBe(false);
    expect(out.code).toContain("__rt_apply_inline");
    expect(out.code).toContain("Length::Px(12.0)");
  });
});

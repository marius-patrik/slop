import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { convertFunctions } from "../../packages/kernel/src/convert/aot/functions";
import { regexUntranslatable } from "../../packages/kernel/src/convert/aot/emit";
import { extraClass, splitVariants } from "../../packages/kernel/src/convert/frontend/tailwind-extra";
import { lowerModule } from "../../packages/kernel/src/convert/frontend/lower";

const CARGO = `${process.env.HOME}/.cargo/bin/cargo`;

describe("regex translation gate", () => {
  test("lookaround/backreference named, ordinary patterns pass", () => {
    expect(regexUntranslatable("a(?=b)", "")).toBe("lookahead");
    expect(regexUntranslatable("(?<=a)b", "")).toBe("lookbehind");
    expect(regexUntranslatable("(a)\\1", "")).toBe("a backreference");
    expect(regexUntranslatable("(?<y>\\d{4})-(?<m>\\d{2})", "g")).toBeNull();
    expect(regexUntranslatable("[a-z]+", "i")).toBeNull();
  });
});

describe("tailwind unknown families", () => {
  test("top corpus unknowns resolve", () => {
    for (const cls of [
      "focus-visible:ring-(length:--ring-width)", "transition-[width]",
      "mt-[3px]", "px-(--tab-spacing)", "text-(--shell-foreground)/50",
      "data-closed:animate-out", "border-t-primary", "bg-emerald-500/10",
      "text-white/55", "group/plate", "slide-in-from-top-2",
      "pt-[clamp(28px,4.5cqi,56px)]", "whitespace-normal", "backdrop-blur",
      "rounded-b-[9px]", "appearance-none", "m-auto", "leading-badge",
      "border-collapse", "outline-offset-2", "fade-out-0", "zoom-in-95",
    ]) {
      const { base } = splitVariants(cls);
      expect(extraClass(base), cls).toBeDefined();
    }
  });
});

describe("dynamic className expansion", () => {
  test("template/const/join resolve, prop remainder only", () => {
    const src = `
const ROOT = "flex items-center";
export function C({ className, active }: any) {
  return <div className={\`\${ROOT} gap-2 \${active ? "bg-primary" : "bg-muted"} \${className}\`} />;
}
export function D({ ok }: any) {
  return <span className={["text-sm", ok && "font-bold"].filter(Boolean).join(" ")} />;
}`;
    const { module } = lowerModule("x.tsx", src,
      () => ({ resolved: null, kind: "host" }));
    const dyn = module.losses.filter((l) => l.construct === "convert/dynamic-class");
    // C's opaque prop remains as a classExpr for the runtime table;
    // D fully resolves. Neither is a loss.
    expect(dyn.length).toBe(0);
    expect(JSON.stringify(module)).toContain("classExpr");
    const json = JSON.stringify(module);
    expect(json).toContain("background-color");
    expect(json).toContain("font-weight");
  });
});

function fixtureApp(): string {
  const root = mkdtempSync(join(homedir(), "workspace/tmp-work/sem-app-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), "{}");
  writeFileSync(join(root, "src", "regex.ts"), `
export function regexChecks(): string {
  const out: string[] = [];
  out.push(String(/^\\d{4}-\\d{2}$/.test("2027-01")));
  const m = "2027-01-02".match(/(?<y>\\d{4})-(?<mo>\\d{2})-(\\d{2})/);
  out.push(m ? m[1] + "/" + m.groups.mo + "/" + m.index : "null");
  out.push("a1 b2".replace(/([a-z])(\\d)/g, "$2$1"));
  out.push("hello world".replace(/(\\w+)/, (w) => w.toUpperCase()));
  out.push("x".replace("x", "$$&"));
  out.push("a,b;c".split(/[,;]/).join("|"));
  out.push("a1b2".split(/(\\d)/).join("|"));
  out.push(("one two two".match(/two/g) ?? []).join(","));
  out.push(String("abc123".search(/\\d+/)));
  const re = /\\d+/g;
  out.push(String(re.exec("a1 b22")?.[0]) + "@" + re.lastIndex);
  out.push(String(re.exec("a1 b22")?.[0]) + "@" + re.lastIndex);
  out.push([... "a1 b2".matchAll(/([a-z])(\\d)/g)].map((x) => x[0]).join(","));
  return out.join(";");
}
`);
  writeFileSync(join(root, "src", "capture.ts"), `
export function captureChecks(): string {
  const out: string[] = [];
  let count = 0;
  const inc = () => { count += 1; return count; };
  inc(); inc();
  out.push(String(count));
  let x = 1;
  const read = () => x;
  x = 2;
  out.push(String(read()));
  const walk = (n: number): number => n <= 0 ? 0 : n + walk(n - 1);
  out.push(String(walk(4)));
  const fns: (() => number)[] = [];
  for (let i = 0; i < 3; i++) fns.push(() => i);
  out.push(fns.map((f) => f()).join(","));
  let total = 0;
  [1, 2, 3].forEach((n) => { total += n; });
  out.push(String(total));
  return out.join(";");
}
export function catchCheck(): string {
  try { throw new Error("boom"); } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
export function typedCheck(): string {
  const bytes = new Uint8Array([1, 2, 255]);
  bytes[1] = 7;
  const view = new DataView(new ArrayBuffer(4));
  view.setUint16(0, 513);
  return [bytes.length, bytes[1], view.getUint16(0), typeof Bun].join(";");
}
`);
  writeFileSync(join(root, "src", "async.ts"), `
function delay(ms: number, v: string): Promise<string> {
  return new Promise((resolve) => setTimeout(() => resolve(v), ms));
}
async function inner(): Promise<string> {
  const a = await delay(5, "a");
  return a + "b";
}
export async function asyncChecks(): Promise<string> {
  const out: string[] = [];
  out.push(await inner());
  const all = await Promise.all([delay(1, "x"), delay(1, "y")]);
  out.push(all.join(""));
  try {
    await Promise.reject(new Error("nope"));
    out.push("unreachable");
  } catch (e) {
    out.push(e instanceof Error ? e.message : String(e));
  }
  const chained = await delay(1, "c").then((v) => v + "d");
  out.push(chained);
  return out.join(";");
}
`);
  writeFileSync(join(root, "src", "b.ts"), `
export const log: string[] = [];
log.push("b");
`);
  writeFileSync(join(root, "src", "a.ts"), `
import { log } from "./b";
log.push("a");
export function order(): string { return log.join(","); }
`);
  writeFileSync(join(root, "src", "c.ts"), `
import { dlog } from "./d";
export const clog: string[] = ["c"];
export function cycle(): string { return clog.concat(dlog).join(","); }
`);
  writeFileSync(join(root, "src", "d.ts"), `
import { clog } from "./c";
export const dlog: string[] = ["d"];
void clog;
`);
  return root;
}

describe("semantics conversion (differential vs JS)", () => {
  test("regex/capture/async/module-init execute with JS semantics", async () => {
    const app = fixtureApp();
    const out = mkdtempSync(join(homedir(), "workspace/tmp-work/sem-out-"));
    const result = await convertFunctions(app, out);
    const constructs = new Map(result.lossesByConstruct
      .map((l) => [l.construct, l.occurrences]));
    expect(constructs.get("aot/regex") ?? 0).toBe(0);
    expect(constructs.get("aot/capture-mutation") ?? 0).toBe(0);
    expect(constructs.get("aot/async") ?? 0).toBe(0);
    expect(constructs.get("aot/await") ?? 0).toBe(0);
    expect(constructs.get("aot/module-init") ?? 0).toBe(0);
    expect(constructs.get("aot/unresolved-name") ?? 0).toBe(0);

    mkdirSync(join(out, "examples"), { recursive: true });
    writeFileSync(join(out, "examples", "smoke.rs"), `
use converted_app::__slop::rt::{self, Value};
fn call(f: fn(&[Value]) -> Value) -> String { f(&[]).to_string_js() }
fn main() {
    assert_eq!(call(converted_app::src::regex::regexChecks),
        "true;2027/01/0;1a 2b;HELLO world;$&;a|b|c;a|1|b|2|;two,two;3;1@2;22@6;a1,b2");
    assert_eq!(call(converted_app::src::capture::captureChecks),
        "2;2;10;0,1,2;6");
    assert_eq!(call(converted_app::src::capture::catchCheck), "boom");
    assert_eq!(call(converted_app::src::capture::typedCheck), "3;7;513;object");
    assert_eq!(call(converted_app::src::a::order), "b,a");
    assert_eq!(call(converted_app::src::c::cycle), "c,d");
    let p = converted_app::src::r#async::asyncChecks(&[]);
    assert_eq!(rt::await_value(p).to_string_js(), "ab;xy;nope;cd");
    println!("semantics smoke ok");
}
`);
    const run = execSync(`${CARGO} run --offline --example smoke`, {
      cwd: out, encoding: "utf8", timeout: 300_000,
      env: { ...process.env, CARGO_BUILD_JOBS: "2",
        CARGO_TARGET_DIR: join(homedir(), "workspace/tmp-work/semantics-target") },
    });
    expect(run).toContain("semantics smoke ok");
  }, 320_000);
});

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
  test("fallback constructs pass, v flag and unsupported props named", () => {
    // Lookaround/backreferences run on the backtracking fallback
    // engine in value.rs; only v and unsupported \p combos are losses.
    expect(regexUntranslatable("a(?=b)", "")).toBeNull();
    expect(regexUntranslatable("(?<=a)b", "")).toBeNull();
    expect(regexUntranslatable("(a)\\1", "")).toBeNull();
    expect(regexUntranslatable("(?<y>\\d{4})-(?<m>\\d{2})", "g")).toBeNull();
    expect(regexUntranslatable("[a-z]+", "i")).toBeNull();
    expect(regexUntranslatable("[a-z]", "v")).toBe("the v (unicodeSets) flag");
    expect(regexUntranslatable("\\p{Script=Greek}(?=x)", "u"))
      .toContain("Script=Greek");
    expect(regexUntranslatable("\\p{Script=Greek}", "u")).toBeNull();
    expect(regexUntranslatable("\\p{L}(?=x)", "u")).toBeNull();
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
  // Backtracking fallback: lookahead/lookbehind/backreferences.
  out.push(String(/a(?=b)/.test("ab")), String(/a(?!b)/.test("ac")));
  out.push("100px 200em".replace(/(\\d+)(?=px)/g, "[$1]"));
  out.push(String(/(?<=a)b/.test("ab")), String(/(?<!a)b/.test("cb")));
  out.push(/(?<=(a+))b/.exec("aab")![1]);
  out.push(String(/(\\w)\\1/.test("aa")), String(/(\\w)\\1/.test("ab")));
  out.push("abcabc".replace(/(abc)\\1/g, "X"));
  out.push(/(?<q>['"]).*?\\k<q>/.exec("say \\"hi\\" ok")![0]);
  out.push("aaa".replace(/a(?=a)/g, "b"));
  out.push(String(/(a|b)*\\1/.test("abba")));
  out.push(/(?:(a)|(b))+\\1/.exec("aba")?.[0] ?? "null");
  out.push(String(/(?=\\d{2})(\\d)/.exec("a42")![1]));
  // ASCII classes / dot / identity escapes (crate translation).
  out.push(String(/\\d/.test("٥")), String(/\\w/.test("é")),
    String(/\\s/.test("\\u00a0")));
  out.push(String(/a.b/.test("a\\rb")), String(/a.b/s.test("a\\rb")));
  out.push(String(/\\bfoo\\b/.test("a foo bar")));
  out.push(String(/\\a/.test("a")), String(/[\\a]/.test("a")));
  out.push(String(/x$/m.test("x\\ny")), String(/^y/m.test("x\\ny")));
  out.push("héllo".match(/\\p{L}+/u)![0]);
  const dm = /(?<y>\\d{4})-(\\d{2})/d.exec("x2027-01")!;
  out.push(JSON.stringify(dm.indices), JSON.stringify(dm.indices!.groups));
  return out.join(";");
}
`);
  writeFileSync(join(root, "src", "destructure.ts"), `
const src = { a: 1, b: { c: 2, d: 3 }, e: [10, 20, 30],
  f: undefined, g: null };
const { a, b: { c, d: dd = 99 }, e: [x, , z, ...restArr],
  f = "def", g = "nodef", h = a + 1, ...restObj } = src as any;
const [p, q = 5, ...r] = [1] as any[];
let { m1 } = { m1: 7 };
const key = "dyn";
const { [key]: dynVal, ...ro } = { dyn: 42, other: 1 } as any;
// Defaults/computed keys evaluate once, in pattern order, and a
// default may reference an earlier binding (v reads u).
let defaultCalls = 0;
function nextDefault(): number { defaultCalls += 1; return defaultCalls; }
const { u = nextDefault(), v = u + 10 } = {} as any;
// let/var destructured names are mutex statics, like plain let/var.
var { w1 } = { w1: 3 };
let [l1, l2 = l1 + 1] = [4] as any[];
export const { expA, expB: expRenamed = expA + 1 } = { expA: 40 } as any;
const { ignored: _, kept } = { ignored: 1, kept: 2 } as any;
const { ka = "dyn2", [ka]: kb } = { dyn2: 7 } as any;
export function destructureChecks(): string {
  m1 = 8;
  w1 = 9;
  l1 = 44;
  return [a, c, dd, x, z, restArr.join(","), f, g, h,
    JSON.stringify(restObj), p, q, r.length, m1, dynVal,
    JSON.stringify(ro), v, u, defaultCalls, w1, l1, l2,
    expA, expRenamed, kept, kb].join(";");
}
`);
  writeFileSync(join(root, "src", "switch.ts"), `
export function switchChecks(): string {
  const out: string[] = [];
  // Fallthrough, default in the middle (later case tests still
  // match), continue inside switch inside a for loop.
  for (let i = 0; i < 5; i++) {
    switch (i) {
      case 0: out.push("0");
      case 1: out.push("1"); break;
      default: out.push("d");
      case 2: out.push("2"); continue;
      case 3: out.push("3"); break;
      case 4: out.push("4");
    }
    out.push(";");
  }
  // No match enters at default and falls through into the next case.
  switch (9) {
    case 1: out.push("one"); break;
    default: out.push("def");
    case 2: out.push("two"); break;
    case 3: out.push("three");
  }
  // Strict matching: null !== undefined, "1" !== 1.
  switch (null as any) {
    case undefined: out.push("undef"); break;
    default: out.push("nulldef");
  }
  switch ("1" as any) {
    case 1: out.push("num"); break;
    default: out.push("strdef");
  }
  // Discriminant once; case tests in order until the first match,
  // including tests after a middle default.
  let discCalls = 0, testCalls = 0;
  const disc = () => { discCalls++; return 2; };
  const tst = (v: number) => { testCalls++; return v; };
  switch (disc()) {
    case tst(1): out.push("a"); break;
    default: out.push("dflt");
    case tst(2): out.push("b"); break;
    case tst(3): out.push("c");
  }
  out.push(String(discCalls) + "/" + String(testCalls));
  // Shared lexical scope across cases: a declaration in an earlier
  // case is read (and captured) in a later fallthrough case.
  switch (1) {
    case 1: const y = "Y"; const readY = () => y;
    case 2: out.push(y + readY()); break;
    default: out.push("no");
  }
  switch (2) {
    case 1: out.push("skip"); break;
    case 2: let z = 5;
    case 3: z += 1; out.push(String(z)); break;
  }
  // fnDecl in a case is lexical: assigned when its case executes.
  switch (2) {
    case 1: out.push("skip1"); break;
    case 2: function helper(): string { return "H"; }
      out.push(helper()); break;
  }
  // Continue inside switch inside a while loop targets the loop;
  // break exits only the switch.
  let n = 0;
  while (n < 3) {
    n++;
    switch (n) {
      case 2: continue;
      default: out.push("w" + n);
    }
    out.push("end" + n);
  }
  // Labelled continue to a for loop still runs its step.
  let steps = 0;
  outer: for (let i = 0; i < 3; i++) {
    switch (i) {
      case 1: continue outer;
      default: steps += 10;
    }
    steps += 1;
  }
  out.push(String(steps));
  // var in a case is the function binding, not a CaseBlock
  // lexical: it persists after the switch, bare var does not reset.
  switch (1) {
    case 1: var vv = 5; break;
    default: vv = 9;
  }
  out.push(String(vv));
  var ww = 1;
  switch (2) {
    case 2: ww = 2; var ww; break;
  }
  out.push(String(ww));
  // Continue in switch inside try inside loop; break in try
  // inside switch (finally runs, next case not entered).
  for (let i = 0; i < 3; i++) {
    try {
      switch (i) {
        case 1: continue;
        default: out.push("t" + i);
      }
    } catch (e) { out.push("catch"); }
    out.push("end" + i);
  }
  switch (1) {
    case 1:
      try { out.push("in"); break; } finally { out.push("fin"); }
    case 2: out.push("unreach");
  }
  // Nested switch break exits only the inner switch; labelled
  // break exits the labelled block.
  switch (1) {
    case 1:
      switch (2) {
        case 2: out.push("inner"); break;
        default: out.push("id");
      }
      out.push("outer"); break;
    default: out.push("od");
  }
  block: {
    switch (1) {
      case 1: break block;
    }
    out.push("unreach2");
  }
  out.push("after");
  return out.join(",");
}
`);
  writeFileSync(join(root, "src", "tagged.ts"), `
function tag(strings: TemplateStringsArray, ...vals: unknown[]): string {
  return strings.join("|") + "#" + strings.raw.join("|") + "#" +
    vals.join(",") + "#" + strings.length + "#" + Array.isArray(strings);
}
const obj = { v: "V",
  tag(strings: TemplateStringsArray, ...vals: unknown[]): string {
    return strings[0] + vals[0] + strings[1];
  } };
export function taggedChecks(): string {
  return [tag\`a\\n\${1}b\\t\${2}c\`, obj.tag\`x\${9}y\`,
    String.raw\`a\\n\${1}b\`].join(";");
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
  // for-await over an async iterator object (next() -> Promise).
  let cleaned = "";
  const makeIter = (items: string[], tag: string) => {
    let i = 0;
    return {
      next: () => Promise.resolve(i < items.length
        ? { done: false, value: items[i++] }
        : { done: true, value: undefined }),
      return: () => { cleaned += tag; return Promise.resolve({ done: true }); },
    };
  };
  for await (const item of makeIter(["p", "q"], "A") as any) {
    out.push(item);
  }
  out.push("clean1=" + cleaned);
  for await (const item of makeIter(["r", "s", "t"], "B") as any) {
    out.push(item);
    break;
  }
  out.push("clean2=" + cleaned);
  // Sync iterable fallback.
  for await (const item of ["u", "v"]) out.push(item);
  return out.join(";");
}
`);
  writeFileSync(join(root, "src", "bigint.ts"), `
export function bigintChecks(): string {
  const out: string[] = [];
  const mask = (1n << 64n) - 1n;
  out.push(mask.toString(), (mask + 1n).toString(16));
  let hash = 0xcbf29ce484222325n;
  for (const byte of [104, 105]) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & mask;
  }
  out.push(hash.toString(16));
  out.push(String(0xffffffffffffffffn === mask), String(mask > 1e18),
    String(10n == 10), String(10n === (10 as any)), typeof mask);
  out.push(String(-7n / 2n), String(-7n % 2n), String(2n ** 64n),
    String(~5n), String(-8n >> 2n), String(-1n & 0xffn));
  let n = 41n;
  n++;
  out.push(String(n), String(++n), String(n--), String(n));
  out.push(BigInt("0xdeadbeef").toString(), BigInt(123).toString(2),
    String(BigInt.asUintN(8, 300n)), String(BigInt.asIntN(8, 200n)));
  try { const bad = (1n as any) + 1; out.push("mixed:" + bad); }
  catch (e) { out.push(e instanceof TypeError ? "TypeError" : String(e)); }
  try { out.push(String(1n / 0n)); }
  catch (e) { out.push(e instanceof RangeError ? "RangeError" : String(e)); }
  try { out.push(JSON.stringify({ x: 1n })); }
  catch (e) { out.push(e instanceof TypeError ? "TypeError" : String(e)); }
  out.push("v=" + 9007199254740993n, String(0n ? "t" : "f"),
    String(Number(42n)));
  return out.join(";");
}
`);
  writeFileSync(join(root, "src", "instance.ts"), `
class Animal { speak(): string { return "..."; } }
class Dog extends Animal { speak(): string { return "woof"; } }
class Puppy extends Dog {}
class Rock {}
const ns = { Animal, Dog };
export function instanceChecks(): string {
  const d = new Dog();
  const p = new Puppy();
  const out: string[] = [];
  out.push(String(d instanceof Dog), String(d instanceof Animal),
    String(d instanceof Rock), String(p instanceof Animal),
    String(p instanceof Dog), String(p instanceof Puppy));
  // Non-name right operand: member access on a namespace object.
  out.push(String(d instanceof ns.Animal), String(d instanceof ns.Dog),
    String(new Rock() instanceof ns.Animal));
  out.push(String(d instanceof Object), String([] instanceof Array),
    String(new Error("x") instanceof Error),
    String(new TypeError("x") instanceof Error),
    String(new Error("x") instanceof TypeError),
    String((5 as any) instanceof Animal),
    String(null instanceof Animal));
  try {
    const bad = d instanceof (5 as any);
    out.push("bad:" + bad);
  } catch (e) {
    out.push(e instanceof TypeError ? "TypeError" : String(e));
  }
  return out.join(";");
}
`);
  writeFileSync(join(root, "src", "initcapture.ts"), `
// Module-init block locals captured and assigned by closures (cells),
// plus the release/gate shape in a function body.
export const log: string[] = [];
{
  let count = 0;
  const inc = () => { count += 1; };
  inc(); inc();
  log.push(String(count));
  let rejected = false;
  const failing = Promise.reject(new Error("x"));
  failing.catch(() => { rejected = true; log.push(String(rejected)); });
}
export async function initCaptureChecks(): Promise<string> {
  let release = (): void => undefined;
  let released = false;
  const gate = new Promise<void>((resolve) => {
    release = () => { released = true; resolve(); };
  });
  release();
  await gate;
  await new Promise((r) => setTimeout(r, 1));
  return [String(released), log.join(",")].join(";");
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
    expect(constructs.get("aot/top-level-destructure") ?? 0).toBe(0);
    expect(constructs.get("aot/switch-continue") ?? 0).toBe(0);
    expect(constructs.get("aot/tagged-template") ?? 0).toBe(0);
    expect(constructs.get("aot/capture-mutation") ?? 0).toBe(0);
    expect(constructs.get("aot/async") ?? 0).toBe(0);
    expect(constructs.get("aot/await") ?? 0).toBe(0);
    expect(constructs.get("aot/module-init") ?? 0).toBe(0);
    expect(constructs.get("aot/unresolved-name") ?? 0).toBe(0);
    expect(constructs.get("aot/bigint") ?? 0).toBe(0);
    expect(constructs.get("aot/instanceof") ?? 0).toBe(0);
    expect(constructs.get("aot/for-await") ?? 0).toBe(0);

    mkdirSync(join(out, "examples"), { recursive: true });
    writeFileSync(join(out, "examples", "smoke.rs"), `
use converted_app::__slop::rt::{self, Value};
fn call(f: fn(&[Value]) -> Value) -> String { f(&[]).to_string_js() }
fn main() {
    assert_eq!(call(converted_app::src::regex::regexChecks),
        "true;2027/01/0;1a 2b;HELLO world;$&;a|b|c;a|1|b|2|;two,two;3;1@2;22@6;a1,b2;true;true;[100]px 200em;true;true;aa;true;false;X;\\"hi\\";bba;true;ab;4;false;false;true;false;true;true;true;true;true;true;héllo;[[1,8],[1,5],[6,8]];{\\"y\\":[1,5]}");
    assert_eq!(call(converted_app::src::destructure::destructureChecks),
        "1;2;3;10;30;;def;;2;{};1;5;0;8;42;{\\"other\\":1};11;1;1;9;44;5;40;41;2;7");
    assert_eq!((*converted_app::src::destructure::expA).clone()
        .to_string_js(), "40");
    assert_eq!(call(converted_app::src::switch::switchChecks),
        "0,1,;,1,;,2,3,;,4,;,def,two,nulldef,strdef,b,1/2,YY,6,H,w1,end1,w3,end3,22,5,2,t0,end0,t2,end2,in,fin,inner,outer,after");
    assert_eq!(call(converted_app::src::tagged::taggedChecks),
        "a\\n|b\\t|c#a\\\\n|b\\\\t|c#1,2#3#true;x9y;a\\\\n1b");
    assert_eq!(call(converted_app::src::bigint::bigintChecks),
        "18446744073709551615;10000000000000000;8ba5f07b55ec3da;true;true;true;false;bigint;-3;-1;18446744073709551616;-6;-2;255;42;43;43;42;3735928559;1111011;44;-56;TypeError;RangeError;TypeError;v=9007199254740993;f;42");
    assert_eq!(call(converted_app::src::instance::instanceChecks),
        "true;true;false;true;true;true;true;true;false;true;true;true;true;false;false;false;TypeError");
    assert_eq!(call(converted_app::src::capture::captureChecks),
        "2;2;10;0,1,2;6");
    assert_eq!(call(converted_app::src::capture::catchCheck), "boom");
    assert_eq!(call(converted_app::src::capture::typedCheck), "3;7;513;object");
    assert_eq!(call(converted_app::src::a::order), "b,a");
    assert_eq!(call(converted_app::src::c::cycle), "c,d");
    let p = converted_app::src::r#async::asyncChecks(&[]);
    assert_eq!(rt::await_value(p).to_string_js(),
        "ab;xy;nope;cd;p;q;clean1=;r;clean2=B;u;v");
    let p2 = converted_app::src::initcapture::initCaptureChecks(&[]);
    assert_eq!(rt::await_value(p2).to_string_js(), "true;2,true");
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

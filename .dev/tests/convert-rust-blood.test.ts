// Rust frontend -> canonical IR -> declarative preset engine.
// Proof: fixture with traits/enum-data/match/borrow roundtrips Rust->IR->Rust
// (rustc runs it) and Rust->IR->Blood (blood check+test when the pinned
// toolchain is present; named skip otherwise — never a silent pass).
import { describe, expect, test, setDefaultTimeout } from "bun:test";
setDefaultTimeout(180_000);
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lowerRustFiles } from "../../packages/kernel/src/convert/rust-frontend.ts";
import { emitModule, rustPreset, bloodPreset, PRESETS } from "../../packages/kernel/src/convert/preset/index.ts";

const fixture = ".dev/tests/fixtures/rust-blood/shapes.rs";
const bloodBin = process.env.BLOOD_BIN
  ?? join(process.env.HOME ?? "", "workspace/tmp-work/blood/toolchain/blood");

describe("rust frontend + preset engine", () => {
  // subprocess proofs (rustc, blood) under VM load
  test("presets are declarative data in one registry", () => {
    expect(Object.keys(PRESETS).sort()).toEqual(["blood", "rust"]);
    for (const p of Object.values(PRESETS)) {
      expect(typeof p.syntax.pathSep).toBe("string");
      expect(p.verifiedAgainst).toBeTruthy();
    }
  });

  test("Rust -> IR: traits, enum data, match, borrow, zero losses", () => {
    const r = lowerRustFiles([fixture]);
    expect(r.stats.filesZeroT2).toBe(1);
    expect(r.losses).toEqual([]);
    const kinds = r.modules[0].body.map((s) => s.k);
    expect(kinds).toContain("structDecl");
    expect(kinds).toContain("enumDecl");
    expect(kinds).toContain("traitDecl");
    expect(kinds).toContain("implDecl");
  });

  test("Rust -> IR -> Rust roundtrip compiles and runs", () => {
    const r = lowerRustFiles([fixture]);
    const { code, losses } = emitModule(r.modules[0], rustPreset);
    expect(losses).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "slop-rt-"));
    const src = join(dir, "shapes.rs");
    writeFileSync(src, code + `
fn main() {
    let s = Shape::Line { a: Point { x: 1, y: 2 }, b: Point { x: 5, y: 6 } };
    assert_eq!(s.area(), 16);
    assert_eq!(s.scaled(2), 32);
    assert_eq!(checked(3), Some(6));
    assert_eq!(total(&[s, Shape::Dot]), 16);
    assert_eq!(use_checked_big(3), Ok(4));
    assert_eq!(macro_demo(10), "10-true");
    assert_eq!(describe(Some(7)), 7);
    assert_eq!(describe(None), 0);
    println!("roundtrip ok");
}
`);
    const rustc = join(process.env.HOME ?? "", ".cargo/bin/rustc");
    const build = spawnSync(rustc, ["--edition", "2021", src, "-o", join(dir, "shapes")],
      { encoding: "utf8" });
    expect(build.status).toBe(0);
    const run = spawnSync(join(dir, "shapes"), [], { encoding: "utf8" });
    expect(run.stdout).toContain("roundtrip ok");
  });

  test("Rust -> IR -> Blood passes blood check + test (pinned 0.0.30)", () => {
    const r = lowerRustFiles([fixture]);
    const { code, losses } = emitModule(r.modules[0], bloodPreset, "shapes");
    // Only named loss: the panic! message Blood assert false drops.
    expect(losses.map((l) => l.construct)).toEqual(["preset/macro-panic"]);
    expect(code).toContain("namespace shapes");
    expect(code).toContain("impl Area for Shape");
    // Result<T, E> derives fails { E }; Ok/Err unwrap to value/fail.
    expect(code).toContain("-> u64 fails { TooBig }");
    expect(code).toContain("fail TooBig { n: n }");
    // vec!/matches!/format!/assert_eq! expand; if-let desugars to match.
    expect(code).toContain("assert xs.len() == 3");
    expect(code).toContain("match x { Option.Some(v)");
    if (!existsSync(bloodBin)) {
      console.warn(`SKIP blood check: toolchain not at ${bloodBin} (set BLOOD_BIN)`);
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "slop-blood-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "package.blood"), 'Package { name: "probe" }\n');
    writeFileSync(join(dir, "src/shapes.blood"), code + `
test "shapes area" {
    let s = Shape.Line { a: Point { x: 1, y: 2 }, b: Point { x: 5, y: 6 } }
    assert s.area() == 16
    assert s.scaled(2) == 32
    assert checked(3) == Option.Some(6)
    assert total([s, Shape.Dot]) == 16
    assert use_checked_big(3)? == 4
    assert macro_demo(10) == "10-true"
    assert describe(Option.Some(7)) == 7
    assert describe(Option.None) == 0
}
`);
    const check = spawnSync(bloodBin, ["check", "."], { cwd: dir, encoding: "utf8" });
    expect(check.stdout + check.stderr).toContain("ok: check");
    const t = spawnSync(bloodBin, ["test", "."], { cwd: dir, encoding: "utf8" });
    expect(t.stdout + t.stderr).toContain("passed=1");
  });

  test("macros expand or classify by name, never silent", () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-loss-"));
    const src = join(dir, "lossy.rs");
    writeFileSync(src, `
pub fn first<'a>(xs: &'a [i64]) -> i64 { xs[0] }
pub fn shout(n: i64) -> String { format!("hi {}", n) }
pub fn debug_fmt(n: i64) -> String { format!("{:?}", n) }
pub fn custom() -> i64 { my_macro!(1, 2) }
pub fn repeated() -> Vec<i64> { vec![7; 3] }
`);
    const r = lowerRustFiles([src]);
    const constructs = r.losses.map((l) => l.construct);
    expect(constructs).toContain("rust/lifetime");
    // format! expands (spec is a named T1); unknown macros classify.
    expect(constructs).toContain("rust/format-spec");
    expect(constructs).toContain("rust/macro-my_macro");
    expect(r.stats.handled["macro-format"]).toBe(2);
    expect(r.stats.handled["macro-vec"]).toBe(1);
    const blood = emitModule(r.modules[0], bloodPreset, "lossy");
    expect(blood.losses.map((l) => l.construct))
      .toContain("preset/macro-my_macro");
    expect(blood.code).toContain("Vec.filled(3, 7)");
    const rust = emitModule(r.modules[0], rustPreset);
    expect(rust.code).toContain("vec![7; 3]");
    expect(rust.code).toContain('format!("hi {}", n)');
  });

  test("effects derive needs from host paths; unmapped named", () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-fx-"));
    const src = join(dir, "fx.rs");
    writeFileSync(src, `
pub fn read_it() -> String { std::fs::read_to_string("x").unwrap() }
pub fn dial() -> String { std::net::TcpStream::connect("h:1").unwrap().peer_addr().unwrap().to_string() }
`);
    const r = lowerRustFiles([src]);
    const blood = emitModule(r.modules[0], bloodPreset, "fx");
    expect(blood.code).toContain("needs { std.sys.Fs }");
    // std::net:: derives needs { net }; Blood has no verified Net
    // service mapping, so the omission is a named loss.
    expect(blood.losses.map((l) => l.construct)).toContain("preset/needs");
  });

  test("use paths qualify at use sites in Blood, emit in Rust", () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-use-"));
    const src = join(dir, "uses.rs");
    writeFileSync(src, `
use std::sync::Mutex;
pub fn wrap(n: i64) -> Mutex<i64> { Mutex::new(n) }
`);
    const r = lowerRustFiles([src]);
    const blood = emitModule(r.modules[0], bloodPreset, "uses");
    expect(blood.code).toContain("std.sync.Mutex<i64>");
    expect(blood.losses.map((l) => l.construct)).not.toContain("preset/use");
    const rust = emitModule(r.modules[0], rustPreset);
    expect(rust.code).toContain("use std::sync::Mutex;");
  });

  // A real converted runtime-dependent module (DockFlow functions-rust
  // backoff_seconds.rs, verbatim body): Value/rt prelude port slice
  // must blood check + test with zero losses at both stages.
  test("converted Value/rt module passes blood check + test", () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-rtmod-"));
    const src = join(dir, "backoff.rs");
    writeFileSync(src, `
use crate::__slop::rt::{self, Value};
use std::sync::{LazyLock, Mutex};
pub fn backoffSeconds(__args: &[Value]) -> Value { let mut v_attempt = rt::arg(__args, 0);
let mut v_n = rt::call_method(&(rt::global("Math")), "max", &[Value::Num(1.0), rt::call_method(&(rt::global("Math")), "floor", &[v_attempt.clone()])]);
return rt::call_method(&(rt::global("Math")), "min", &[Value::Num(300.0), rt::mul(&(Value::Num(5.0)), &(rt::pow(&(Value::Num(2.0)), &(rt::sub(&(v_n.clone()), &(Value::Num(1.0)))))))]);
Value::Undefined }
pub fn backoffSeconds_typed(v_attempt: f64) -> f64 { (backoffSeconds(&[Value::from(v_attempt)])).to_num() }
`);
    const r = lowerRustFiles([src]);
    expect(r.losses).toEqual([]);
    const { code, losses } = emitModule(r.modules[0], bloodPreset, "backoff");
    expect(losses).toEqual([]);
    expect(code).toContain("pub enum Value");
    expect(code).toContain("Rt.call_method");
    if (!existsSync(bloodBin)) {
      console.warn(`SKIP blood check: toolchain not at ${bloodBin} (set BLOOD_BIN)`);
      return;
    }
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "package.blood"), 'Package { name: "probe" }\n');
    writeFileSync(join(dir, "src/backoff.blood"), code + `
test "backoffcheck" {
    assert backoffSeconds([Value.Num(1.0)]).to_num() == 5.0
    assert backoffSeconds([Value.Num(3.0)]).to_num() == 20.0
    assert backoffSeconds([Value.Num(10.0)]).to_num() == 300.0
    assert backoffSeconds_typed(3.0) == 20.0
}
`);
    const check = spawnSync(bloodBin, ["check", "."], { cwd: dir, encoding: "utf8" });
    expect(check.stdout + check.stderr).toContain("ok: check");
    const t = spawnSync(bloodBin, ["test", "."], { cwd: dir, encoding: "utf8" });
    expect(t.stdout + t.stderr).toContain("passed=1");
  });
});

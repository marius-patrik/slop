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
    expect(losses).toEqual([]);
    expect(code).toContain("namespace shapes");
    expect(code).toContain("impl Area for Shape");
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
}
`);
    const check = spawnSync(bloodBin, ["check", "."], { cwd: dir, encoding: "utf8" });
    expect(check.stdout + check.stderr).toContain("ok: check");
    const t = spawnSync(bloodBin, ["test", "."], { cwd: dir, encoding: "utf8" });
    expect(t.stdout + t.stderr).toContain("passed=1");
  });

  test("macros and lifetimes are named losses, never silent", () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-loss-"));
    const src = join(dir, "lossy.rs");
    writeFileSync(src, `
pub fn first<'a>(xs: &'a [i64]) -> i64 { xs[0] }
pub fn shout() -> String { format!("hi {}", 1) }
`);
    const r = lowerRustFiles([src]);
    const constructs = r.losses.map((l) => l.construct);
    expect(constructs).toContain("rust/lifetime");
    expect(constructs).toContain("rust/macro");
    const blood = emitModule(r.modules[0], bloodPreset, "lossy");
    expect(blood.losses.map((l) => l.construct)).toContain("preset/macro");
  });
});

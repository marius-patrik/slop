// Self-hosting proof slice: slop converts a real subsystem of itself
// (src/schema-hash.ts, the schema-hash/version-handshake module) to Rust,
// cargo-checks it, and runs it differentially against the TS original.
// See .agents/PRD.md §16 for the full self-conversion measurement.
import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { convertFunctions } from "../../packages/kernel/src/convert/aot/functions";
import { artifactHash, canonicalJson, semanticHash } from "../../packages/kernel/src/schema-hash";

const CARGO = `${process.env.HOME}/.cargo/bin/cargo`;
const tmpdir = () => join(homedir(), "workspace", "tmp-work");

describe("self-host proof slice", () => {
  test("schema-hash subsystem: converted Rust matches TS original", async () => {
    const app = mkdtempSync(join(tmpdir(), "slop-selfhost-app-"));
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "tsconfig.json"), "{}");
    // Real slop modules, copied read-only from this repo. schema-hash
    // imports type-only from ir; ir re-exports types from doc-ir/template-ir.
    for (const f of ["schema-hash.ts", "ir.ts", "doc-ir.ts", "template-ir.ts"]) {
      copyFileSync(join(import.meta.dir, "..", "..", "packages", "kernel", "src", f), join(app, "src", f));
    }
    const out = mkdtempSync(join(tmpdir(), "slop-selfhost-out-"));
    const result = await convertFunctions(app, out);
    expect(result.modulesEmitted).toBeGreaterThanOrEqual(4);

    const value = {
      b: 1,
      a: [3, 2],
      required: ["z", "a", "a"],
      description: "hi",
      nested: { y: true, x: null },
    };
    const expected = [
      canonicalJson(value),
      semanticHash(value),
      artifactHash(value),
    ];

    mkdirSync(join(out, "examples"), { recursive: true });
    writeFileSync(
      join(out, "examples", "selfhost_smoke.rs"),
      `
use converted_app::__slop::rt::Value;
use converted_app::src::schema_hash::{artifactHash, canonicalJson, semanticHash};
fn main() {
    let v = Value::object(vec![
        ("b".into(), Value::Num(1.0)),
        ("a".into(), Value::array(vec![Value::Num(3.0), Value::Num(2.0)])),
        ("required".into(), Value::array(vec![
            Value::str("z"), Value::str("a"), Value::str("a")])),
        ("description".into(), Value::str("hi")),
        ("nested".into(), Value::object(vec![
            ("y".into(), Value::Bool(true)), ("x".into(), Value::Null)])),
    ]);
    println!("{}", canonicalJson(&[v.clone()]).to_string_js());
    println!("{}", semanticHash(&[v.clone()]).to_string_js());
    println!("{}", artifactHash(&[v]).to_string_js());
}
`,
    );
    const run = execSync(`${CARGO} run --offline --example selfhost_smoke`, {
      cwd: out,
      encoding: "utf8",
      timeout: 600_000,
      env: { ...process.env, CARGO_BUILD_JOBS: "1" },
    });
    expect(run.trim().split("\n")).toEqual(expected);
  }, 620_000);
});

// bun sdk/examples/counter-v2/gen.ts — regenerate Rust crate from schema.
// functions.rs is handwritten and NEVER overwritten by codegen.
import { genRustCrateWithEnums } from "../../src/v2/codegen/index.ts";
import { Counter } from "./Counter.tsx";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";

const dir = new URL("./rust/", import.meta.url).pathname;
mkdirSync(`${dir}src`, { recursive: true });
const { cargoToml, libRs, functionsStub } = genRustCrateWithEnums(Counter);
writeFileSync(`${dir}Cargo.toml`, cargoToml);
writeFileSync(`${dir}src/lib.rs`, libRs);
writeFileSync(`${dir}src/main.rs`, `fn main() {
    use std::io::{BufRead, Write};
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line.expect("stdin");
        if line.trim().is_empty() { continue; }
        writeln!(out, "{}", slop_counter::dispatch_json(&line)).expect("stdout");
        out.flush().expect("flush");
    }
}
`);
if (!existsSync(`${dir}src/functions.rs`)) writeFileSync(`${dir}src/functions.rs`, functionsStub);
console.log("generated", dir);

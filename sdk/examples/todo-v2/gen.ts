// bun sdk/examples/todo-v2/gen.ts — regenerate the Rust crates from schema.
// One crate per component (genRustCrate takes one definition):
//   rust-todo/   from Todo.tsx   (todo_add, todo_toggle, ...)
//   rust-timer/  from Timer.tsx  (timer_set, timer_start, ...)
// functions.rs is handwritten and NEVER overwritten by codegen, matching
// counter-v2/gen.ts. Generated lib.rs/Cargo.toml/main.rs are overwritten.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { genRustCrate } from "../../src/v2/codegen.ts";
import type { ComponentDef } from "../../src/v2/core.ts";
import { Todo } from "./Todo.tsx";
import { Timer } from "./Timer.tsx";

function gen(def: ComponentDef, dirName: string): void {
  const dir = new URL(`./${dirName}/`, import.meta.url).pathname;
  mkdirSync(`${dir}src`, { recursive: true });
  const { cargoToml, libRs, functionsStub } = genRustCrate(def);
  writeFileSync(`${dir}Cargo.toml`, cargoToml);
  writeFileSync(`${dir}src/lib.rs`, libRs);
  writeFileSync(
    `${dir}src/main.rs`,
    `fn main() {\n    use std::io::{BufRead, Write};\n    let stdin = std::io::stdin();\n    let mut out = std::io::stdout();\n    for line in stdin.lock().lines() {\n        let line = line.expect("stdin");\n        if line.trim().is_empty() { continue; }\n        writeln!(out, "{}", ${crateName(def)}::dispatch_json(&line)).expect("stdout");\n        out.flush().expect("flush");\n    }\n}\n`,
  );
  if (!existsSync(`${dir}src/functions.rs`))
    writeFileSync(`${dir}src/functions.rs`, functionsStub);
  if (!existsSync(`${dir}.gitignore`)) writeFileSync(`${dir}.gitignore`, "target/\n");
  console.log("generated", dir);
}

// Cargo package "slop-todo" -> lib crate ident "slop_todo".
const crateName = (def: ComponentDef) =>
  `slop_${def.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()}`;

gen(Todo, "rust-todo");
gen(Timer, "rust-timer");

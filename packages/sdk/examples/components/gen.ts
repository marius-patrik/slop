// bun sdk/examples/components/gen.ts — generate enum-aware Rust crates +
// TS types for Todo/Notes/Timer into rust/<name>/ (functions.rs handwritten
// in rust/functions.rs is the logic mirror; generated stubs never overwrite).
import { genRustCrateWithEnums, genTsTypes } from "../../src/v2/codegen/index.ts";
import { Todo } from "./Todo.tsx";
import { Notes } from "./Notes.tsx";
import { Timer } from "./Timer.tsx";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";

for (const def of [Todo, Notes, Timer]) {
  const dir = new URL(`./rust/${def.name.toLowerCase()}/`, import.meta.url).pathname;
  mkdirSync(`${dir}src`, { recursive: true });
  const { cargoToml, libRs, functionsStub } = genRustCrateWithEnums(def as never);
  writeFileSync(`${dir}Cargo.toml`, cargoToml);
  writeFileSync(`${dir}src/lib.rs`, libRs);
  writeFileSync(`${dir}types.d.ts`, genTsTypes(def as never));
  if (!existsSync(`${dir}src/functions.rs`)) writeFileSync(`${dir}src/functions.rs`, functionsStub);
  console.log("generated", dir);
}

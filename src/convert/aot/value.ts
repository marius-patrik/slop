// The one canonical dynamic Value (value.rs beside this file): shared by
// Workflow 1 functions and Workflow 2 components. Emitted verbatim into
// generated crates; when components depend on the real wf1 crate, their
// support module re-exports this type from there instead of copying it,
// so there is exactly one Value type identity in the shipped app.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const VALUE_SOURCE = readFileSync(join(import.meta.dir, "value.rs"), "utf8");

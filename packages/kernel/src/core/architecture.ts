// Canonical architecture map (.agents/VISION.md). One definition; tests
// enumerate the tree against it. Layers, in dependency order:
// core <- presets/projections <- workloads. Core never imports a
// workload: a proof instance must not become the product.

export type Layer = "core" | "presets" | "projections" | "workloads";

export interface ArchitectureEntry {
  path: string;
  layer: Layer;
  role: string;
}

export const ARCHITECTURE: ArchitectureEntry[] = [
  { path: "packages/kernel/src/ir.ts", layer: "core", role: "the one canonical IR + preset projection" },
  { path: "packages/kernel/src/loss.ts", layer: "core", role: "T0/T1/T2 loss report" },
  { path: "packages/kernel/src/preset.ts", layer: "core", role: "preset interface: lift/emit + mandatory semantics" },
  { path: "packages/kernel/src/spec.ts", layer: "core", role: "language as data: spec preset" },
  { path: "packages/kernel/src/preset-registry.ts", layer: "core", role: "preset packages: pin/compose/conformance" },
  { path: "packages/kernel/src/lsp-bootstrap.ts", layer: "core", role: "LSP harvest -> draft preset" },
  { path: "packages/kernel/src/stitch.ts", layer: "core", role: "polyglot seam planner" },
  { path: "packages/kernel/src/translate.ts", layer: "core", role: "lift -> IR -> emit driver" },
  { path: "packages/kernel/src/langs", layer: "presets", role: "language presets" },
  { path: "packages/kernel/src/frameworks.ts", layer: "presets", role: "framework/lib pair presets" },
  { path: "packages/kernel/src/doc-ir.ts", layer: "presets", role: "markup/data/style Doc IR" },
  { path: "packages/kernel/src/template-ir.ts", layer: "presets", role: "template/component IR" },
  { path: "packages/kernel/src/taxonomy.ts", layer: "presets", role: "format taxonomy registry" },
  { path: "packages/surfaces", layer: "projections", role: "Rune GUI + ratatui TUI from one tree" },
  { path: "packages/sdk", layer: "projections", role: "declare-once definition -> surfaces (spike)" },
  { path: "packages/kernel/src/convert/server", layer: "projections", role: "one registry -> axum/clap/MCP" },
  { path: "packages/kernel/src/convert", layer: "workloads", role: "whole-app TS/TSX -> Rust conversion (proof)" },
  { path: "packages/kernel/src/tsx-rune", layer: "workloads", role: "TSX -> Rune subset (proof)" },
  { path: "packages/runtime", layer: "workloads", role: "IR interpreter, verification only" },
];

export const CORE_MODULES = ARCHITECTURE.filter((e) => e.layer === "core").map((e) => e.path);
export const WORKLOAD_PATHS = ARCHITECTURE.filter((e) => e.layer === "workloads").map((e) => e.path);

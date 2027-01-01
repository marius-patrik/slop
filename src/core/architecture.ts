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
  { path: "src/ir.ts", layer: "core", role: "canonical translator IR" },
  { path: "src/loss.ts", layer: "core", role: "T0/T1/T2 loss report" },
  { path: "src/preset.ts", layer: "core", role: "preset interface: lift/emit + mandatory semantics" },
  { path: "src/spec.ts", layer: "core", role: "language as data: spec preset" },
  { path: "src/preset-registry.ts", layer: "core", role: "preset packages: pin/compose/conformance" },
  { path: "src/lsp-bootstrap.ts", layer: "core", role: "LSP harvest -> draft preset" },
  { path: "src/stitch.ts", layer: "core", role: "polyglot seam planner" },
  { path: "src/translate.ts", layer: "core", role: "lift -> IR -> emit driver" },
  { path: "src/langs", layer: "presets", role: "language presets" },
  { path: "src/frameworks.ts", layer: "presets", role: "framework/lib pair presets" },
  { path: "src/doc-ir.ts", layer: "presets", role: "markup/data/style Doc IR" },
  { path: "src/template-ir.ts", layer: "presets", role: "template/component IR" },
  { path: "src/taxonomy.ts", layer: "presets", role: "format taxonomy registry" },
  { path: "surfaces", layer: "projections", role: "Rune GUI + ratatui TUI from one tree" },
  { path: "sdk", layer: "projections", role: "declare-once definition -> surfaces (spike)" },
  { path: "src/convert/server", layer: "projections", role: "one registry -> axum/clap/MCP" },
  { path: "src/convert", layer: "workloads", role: "whole-app TS/TSX -> Rust conversion (proof)" },
  { path: "src/tsx-rune", layer: "workloads", role: "TSX -> Rune subset (proof)" },
  { path: "runtime", layer: "workloads", role: "IR interpreter, verification only" },
];

export const CORE_MODULES = ARCHITECTURE.filter((e) => e.layer === "core").map((e) => e.path);
export const WORKLOAD_PATHS = ARCHITECTURE.filter((e) => e.layer === "workloads").map((e) => e.path);

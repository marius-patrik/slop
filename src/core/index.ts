// Generic core facade: the vision's centre, separated from presets,
// projections and proof workloads (.agents/VISION.md). Import core
// contracts from here; workloads import core, never the reverse.
export * from "./architecture";
export * from "../ir";
export * from "../loss";
export * from "../preset";
export * from "../spec";
export * from "../lsp-bootstrap";
export * from "../stitch";

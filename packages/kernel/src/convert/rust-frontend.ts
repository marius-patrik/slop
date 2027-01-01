// Rust frontend: Rust source -> canonical IR via the syn crate
// (packages/rust-frontend). Target-agnostic: the IR feeds any preset
// (preset/engine.ts), Rust and Blood included.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Loss, Module } from "./ir.ts";

export type RustFrontendResult = {
  modules: Module[];
  losses: Loss[];
  lossCount: number;
  stats: {
    files: number;
    filesZeroT2: number;
    handled: Record<string, number>;
    unhandledByConstruct: Record<string, number>;
  };
};

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const crateDir = join(repoRoot, "packages", "rust-frontend");
const releaseBinary = join(crateDir, "target", "release", "slop-rust-frontend");
const debugBinary = join(crateDir, "target", "debug", "slop-rust-frontend");
const binary = existsSync(releaseBinary) ? releaseBinary : debugBinary;

/** Build the frontend binary if missing (offline; syn is registry-cached). */
export function ensureRustFrontend(): string {
  if (existsSync(binary)) return binary;
  const cargo = join(process.env.HOME ?? "", ".cargo", "bin", "cargo");
  const r = spawnSync(cargo, ["build", "--release", "--offline", "--manifest-path",
    join(crateDir, "Cargo.toml")], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`rust frontend build failed: ${r.stderr?.slice(-2000)}`);
  }
  return binary;
}

export function lowerRustFiles(paths: string[], opts: { statsOnly?: boolean } = {}): RustFrontendResult {
  const bin = ensureRustFrontend();
  const args = [...(opts.statsOnly ? ["--stats"] : []), ...paths];
  const r = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`rust frontend failed: ${r.stderr?.slice(-2000)}`);
  }
  return JSON.parse(r.stdout) as RustFrontendResult;
}

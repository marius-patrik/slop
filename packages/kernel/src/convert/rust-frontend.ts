// Rust frontend: Rust source -> canonical IR via the syn crate
// (packages/rust-frontend). Target-agnostic: the IR feeds any preset
// (preset/engine.ts), Rust and Blood included.

import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Loss, Module } from "../ir.ts";
import { rustDefinition } from "../preset-definitions.ts";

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

/** Build the frontend binary if missing or older than its source
 *  (offline; syn is registry-cached). A stale binary silently
 *  lowering with yesterday's classification is a false green. */
export function ensureRustFrontend(): string {
  const src = join(crateDir, "src", "main.rs");
  if (existsSync(binary)
      && statSync(binary).mtimeMs >= statSync(src).mtimeMs) {
    return binary;
  }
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
  const result = JSON.parse(r.stdout) as RustFrontendResult;
  for (const mod of result.modules) deriveEffects(mod.body);
  return result;
}

/** Effects derivation, from the canonical rustDefinition rows:
 *  a Result<T, E> return is fails { E }; a call/path under a host
 *  prefix (std::fs::, std::net::, ...) is needs { <effect> }.
 *  Targets render or name these (Blood fails/needs clauses; Rust
 *  keeps Result). Derivation is syntactic: a Result alias or a
 *  re-exported host path is not seen, and stays undeclared. */
export function deriveEffects(body: unknown): void {
  const prefixes = Object.entries(rustDefinition.effects ?? {});
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    const isFn = obj.k === "fn"
      || (Array.isArray(obj.params) && Array.isArray(obj.body)
          && typeof obj.name === "string");
    if (isFn && Array.isArray(obj.body)) {
      const needs = new Set<string>();
      const scan = (n: unknown): void => {
        if (Array.isArray(n)) { n.forEach(scan); return; }
        if (!n || typeof n !== "object") return;
        const o = n as Record<string, unknown>;
        for (const key of ["name", "path"]) {
          const v = o[key];
          if (typeof v === "string") {
            for (const [prefix, effect] of prefixes) {
              if (v.startsWith(prefix)) needs.add(effect);
            }
          }
        }
        Object.values(o).forEach(scan);
      };
      scan(obj.body);
      const fails: string[] = [];
      if (typeof obj.retTy === "string") {
        const m = obj.retTy.match(/^(?:[\w:]+::)?Result<(.+)>$/s);
        if (m) {
          let depth = 0;
          for (let i = 0; i < m[1].length; i++) {
            const c = m[1][i];
            if (c === "<" || c === "(" || c === "[") depth++;
            else if (c === ">" || c === ")" || c === "]") depth--;
            else if (c === "," && depth === 0) {
              fails.push(m[1].slice(i + 1).trim());
              break;
            }
          }
        }
      }
      if (needs.size || fails.length) {
        obj.effects = {
          ...(needs.size ? { needs: [...needs].sort() } : {}),
          ...(fails.length ? { fails } : {}),
        };
      }
    }
    Object.values(obj).forEach(visit);
  };
  visit(body);
}

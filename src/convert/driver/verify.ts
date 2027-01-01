// Bundle schema validation + output verification + coverage numbers.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./stable";
import type { ConvertBundle, ScanResult } from "./types";

export function validateBundle(b: any): string[] {
  const errors: string[] = [];
  if (!b || typeof b !== "object") return ["bundle is not an object"];
  if (b.schema !== "slop.convert/1") errors.push(`schema must be slop.convert/1, got ${JSON.stringify(b.schema)}`);
  if (!b.app || typeof b.app.name !== "string") errors.push("app.name missing");
  if (!b.app || typeof b.app.sourceHash !== "string") errors.push("app.sourceHash missing");
  for (const key of ["modules", "components", "functions", "procedures", "losses"] as const) {
    if (!Array.isArray(b[key])) { errors.push(`${key} must be an array`); continue; }
    const seen = new Set<string>();
    for (const item of b[key]) {
      if (key !== "losses") {
        if (typeof item?.id !== "string" || !item.id) errors.push(`${key} entry without id`);
        else if (seen.has(item.id)) errors.push(`${key} duplicate id ${item.id}`);
        else seen.add(item.id);
      }
    }
  }
  if (Array.isArray(b.components))
    for (const c of b.components)
      if (typeof c.module !== "string" || typeof c.name !== "string")
        errors.push(`component ${c.id ?? "?"} missing module/name`);
  if (Array.isArray(b.procedures))
    for (const p of b.procedures)
      if (!["query", "mutation", "unknown"].includes(p.kind))
        errors.push(`procedure ${p.id ?? "?"} bad kind ${JSON.stringify(p.kind)}`);
  if (Array.isArray(b.losses))
    for (const l of b.losses)
      if (!["T0", "T1", "T2"].includes(l.tier) || typeof l.construct !== "string")
        errors.push(`loss entry malformed: ${JSON.stringify(l).slice(0, 120)}`);
  if (!b.styles || typeof b.styles !== "object" || Array.isArray(b.styles))
    errors.push("styles must be an object map");
  return errors;
}

export type Coverage = {
  files: number;
  modules: number;
  fileCoveragePct: number;
  components: number;
  procedures: number;
  filesWithLosses: number;
  cleanFiles: number;
  lossesByConstruct: Record<string, number>;
};

export function coverage(bundle: ConvertBundle, scan?: ScanResult): Coverage {
  const byConstruct: Record<string, number> = {};
  const lossFiles = new Set<string>();
  for (const l of bundle.losses) {
    byConstruct[l.construct] = (byConstruct[l.construct] ?? 0) + 1;
    if (l.file) lossFiles.add(l.file);
  }
  const files = scan ? scan.counts.total : bundle.modules.length;
  return {
    files,
    modules: bundle.modules.length,
    fileCoveragePct: files ? Math.round((1000 * bundle.modules.length) / files) / 10 : 100,
    components: bundle.components.length,
    procedures: bundle.procedures.length,
    filesWithLosses: lossFiles.size,
    cleanFiles: Math.max(0, files - lossFiles.size),
    lossesByConstruct: byConstruct,
  };
}

export function verifyOutput(outDir: string): { ok: boolean; errors: string[]; coverage: Coverage | null } {
  const errors: string[] = [];
  for (const f of [".slop-convert.json", "bundle.json", "losses.json", "losses.md",
                   "summary.json", "Cargo.toml", "app/Cargo.toml", "app/src/main.rs"])
    if (!existsSync(join(outDir, f))) errors.push(`missing ${f}`);
  if (errors.length) return { ok: false, errors, coverage: null };

  let bundle: ConvertBundle, summary: any, lossesDoc: any;
  try {
    bundle = JSON.parse(readFileSync(join(outDir, "bundle.json"), "utf8"));
    summary = JSON.parse(readFileSync(join(outDir, "summary.json"), "utf8"));
    lossesDoc = JSON.parse(readFileSync(join(outDir, "losses.json"), "utf8"));
  } catch (e) {
    return { ok: false, errors: [`unparseable JSON: ${(e as Error).message}`], coverage: null };
  }
  errors.push(...validateBundle(bundle));
  const bundleBytes = readFileSync(join(outDir, "bundle.json"), "utf8");
  if (summary.bundleSha256 !== sha256(bundleBytes))
    errors.push("summary.bundleSha256 does not match bundle.json bytes");
  if (!Array.isArray(lossesDoc.losses) || lossesDoc.losses.length !== bundle.losses.length)
    errors.push("losses.json count does not match bundle losses");
  return { ok: errors.length === 0, errors, coverage: coverage(bundle) };
}

// Integration seams with the parallel tracks. This is the ONLY driver file
// that knows where the frontend/server tracks live. When their modules land
// (merged into one tree), they are picked up automatically; until then the
// stubs below run and say so, by name, in the loss report. A stubbed
// conversion therefore exits 2 and never claims parity.
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ConvertBundle, ConvertLoss, ConvertProcedure, FrontendAdapter,
  ScannedFile, ServerAdapter,
} from "./types";

const here = dirname(fileURLToPath(import.meta.url)); // src/convert/driver
export const SLOP_ROOT = join(here, "..", "..", "..");

async function loadFirst<T>(
  candidates: string[], names: string[],
): Promise<T | null> {
  for (const rel of candidates) {
    const abs = join(here, rel);
    if (!existsSync(abs)) continue;
    const mod = await import(abs);
    for (const n of names)
      if (typeof mod[n] === "function") return mod[n] as T;
    if (typeof mod.default === "function") return mod.default as T;
  }
  return null;
}

export async function loadFrontend(): Promise<{ fn: FrontendAdapter; stubbed: boolean }> {
  const fn = await loadFirst<FrontendAdapter>(
    ["../frontend/index.ts", "../frontend.ts"],
    ["lowerProject", "convertProject", "lowerFrontend", "lowerApp"],
  );
  return fn ? { fn, stubbed: false } : { fn: stubFrontend, stubbed: true };
}

export async function loadServer(): Promise<{ fn: ServerAdapter; stubbed: boolean }> {
  const fn = await loadFirst<ServerAdapter>(
    ["../server/index.ts", "../server.ts"],
    ["extractProcedures", "extractRegistry", "extractServer"],
  );
  return fn ? { fn, stubbed: false } : { fn: stubServer, stubbed: true };
}

const lineOf = (src: string, idx: number) => src.slice(0, idx).split("\n").length;

/** Regex-level placeholder lowering: module/import/export/component/function
 *  inventory only. Bodies and render trees are empty, and one T2 loss per
 *  file with code says exactly that. Replaced wholesale by the frontend
 *  track's lowerProject; do not grow this. */
export const stubFrontend: FrontendAdapter = ({ files }) => {
  const bundle: Partial<ConvertBundle> = {
    modules: [], components: [], functions: [], styles: {}, losses: [],
  };
  for (const f of files) {
    if (f.ext === ".css") continue;
    const imports: { name: string; from: string; kind: string }[] = [];
    for (const m of f.source.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g)) {
      const clause = m[1]!.trim();
      const names = clause.startsWith("{")
        ? clause.slice(1, clause.lastIndexOf("}")).split(",").map((s) => s.trim().split(/\s+as\s+/).pop()!).filter(Boolean)
        : [clause.split(",")[0]!.trim()].filter(Boolean);
      for (const name of names) imports.push({ name, from: m[2]!, kind: "value" });
    }
    const exports_ = [...f.source.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function|const|class|interface|type|enum)\s+(\w+)/g)]
      .map((m) => m[1]!);
    bundle.modules!.push({ id: f.path, imports, exports: exports_, body: [] });

    for (const m of f.source.matchAll(/(?:export\s+)?(?:default\s+)?function\s+([A-Za-z_$][\w$]*)/g)) {
      const name = m[1]!;
      if (/^[A-Z]/.test(name) && f.ext === ".tsx")
        bundle.components!.push({
          id: `${f.path}#${name}`, module: f.path, name,
          props: [], hooks: [], render: null,
        });
      else
        bundle.functions!.push({
          id: `${f.path}#${name}`, module: f.path, name,
          params: [], body: [], async: false, generator: false,
        });
    }
    if (f.source.trim())
      bundle.losses!.push({
        tier: "T2", construct: "convert/frontend-stub", file: f.path, line: 1,
        message: "frontend track not integrated: inventory only, body/render not lowered",
      });
  }
  return bundle;
};

/** Regex-level placeholder: procedure names only, kind unknown, no input
 *  schema, no body. One T2 loss per file containing procedures. */
export const stubServer: ServerAdapter = ({ files }) => {
  const procedures: ConvertProcedure[] = [];
  const losses: ConvertLoss[] = [];
  for (const f of files) {
    let found = 0;
    for (const m of f.source.matchAll(/(\w+)\s*:\s*(?:protectedProcedure|publicProcedure)\b/g)) {
      procedures.push({
        id: m[1]!, kind: "unknown", input: null, auth: "unknown", body: null,
      });
      found++;
      void lineOf;
    }
    if (found)
      losses.push({
        tier: "T2", construct: "convert/server-stub", file: f.path, line: 1,
        message: `server track not integrated: ${found} procedure name(s) only, no schema/body`,
      });
  }
  return { procedures, losses };
};

export function normalizeLosses(raw: unknown): ConvertLoss[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((l: any) => ({
    tier: l.tier === "T0" || l.tier === "T1" ? l.tier : "T2",
    construct: String(l.construct ?? "convert/unknown"),
    file: String(l.file ?? l.path ?? ""),
    line: Number(l.line ?? 0) || 0,
    message: String(l.message ?? ""),
  }));
}

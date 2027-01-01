// Integration seams, wired to the real tracks (integration, 2027-01-01):
// frontend = oxc lowering (convertProject), server = tRPC registry
// extraction + axum/clap/MCP generation. Stubs remain only as named
// fallbacks if a track module is absent from the tree.
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ConvertBundle, ConvertLoss, ConvertProcedure, FrontendAdapter,
  ServerAdapter,
} from "./types";

const here = dirname(fileURLToPath(import.meta.url)); // src/convert/driver
export const SLOP_ROOT = join(here, "..", "..", "..");

export async function loadFrontend(): Promise<{ fn: FrontendAdapter; stubbed: boolean }> {
  if (!existsSync(join(here, "../frontend/project.ts")))
    return { fn: stubFrontend, stubbed: true };
  const { convertProject } = await import("../frontend/project");
  const fn: FrontendAdapter = async ({ appPath }) => {
    const b = await convertProject(appPath, { collect: true });
    return {
      modules: b.modules as unknown as ConvertBundle["modules"],
      components: b.components.map((c) => ({
        ...c, props: [], render: null,
      })) as unknown as ConvertBundle["components"],
      functions: b.functions.map((f) => ({
        ...f, body: [],
      })) as unknown as ConvertBundle["functions"],
      styles: {},
      losses: b.losses as ConvertLoss[],
      _ir: { modules: b.modules, components: b.components },
    } as Partial<ConvertBundle>;
  };
  return { fn, stubbed: false };
}

export async function loadServer(): Promise<{ fn: ServerAdapter; stubbed: boolean }> {
  if (!existsSync(join(here, "../server/extract.ts")))
    return { fn: stubServer, stubbed: true };
  const { extractRegistry } = await import("../server/extract");
  const gen = await import("../server/generate");
  const fn: ServerAdapter = async ({ appPath }) => {
    let registry;
    try { registry = extractRegistry(appPath); }
    catch (e) {
      return { procedures: [], losses: [{
        tier: "T1", construct: "convert/server-no-registry", file: "", line: 0,
        message: `no tRPC registry extracted: ${(e as Error).message}`,
      }] };
    }
    const procedures: ConvertProcedure[] = registry.procedures.map((p) => ({
      id: p.id, kind: p.kind, input: p.inputSchema, auth: p.auth,
      body: `${p.bodyRef.module}:${p.bodyRef.line}`,
      file: p.file, line: p.line, inputExact: p.inputExact,
      description: p.description ?? null,
    }));
    return {
      procedures,
      losses: registry.losses as ConvertLoss[],
      generated: {
        "server/axum.rs": gen.generateAxumTableDriven(),
        "server/cli.rs": gen.generateClapModule(),
        "server/cli-registry.json": gen.generateCliRegistryJson(registry),
        "server/mcp-tools.json": gen.generateMcpToolsJson(registry),
        "server/registry.json": gen.generateRegistryJson(registry),
      },
      stats: registry.stats as unknown as Record<string, unknown>,
    };
  };
  return { fn, stubbed: false };
}

export const stubFrontend: FrontendAdapter = ({ files }) => {
  const bundle: Partial<ConvertBundle> = {
    modules: [], components: [], functions: [], styles: {}, losses: [],
  };
  for (const f of files) {
    if (f.ext === ".css") continue;
    bundle.modules!.push({ id: f.path, imports: [], exports: [], body: [] });
    if (f.source.trim())
      bundle.losses!.push({
        tier: "T2", construct: "convert/frontend-stub", file: f.path, line: 1,
        message: "frontend track not integrated: inventory only, body/render not lowered",
      });
  }
  return bundle;
};

export const stubServer: ServerAdapter = ({ files }) => {
  const procedures: ConvertProcedure[] = [];
  const losses: ConvertLoss[] = [];
  for (const f of files) {
    let found = 0;
    for (const m of f.source.matchAll(/(\w+)\s*:\s*(?:protectedProcedure|publicProcedure)\b/g)) {
      procedures.push({ id: m[1]!, kind: "unknown", input: null, auth: "unknown", body: null });
      found++;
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

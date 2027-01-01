// Integration seams wired to the real tracks: frontend = oxc lowering
// (convertProject), server = tRPC registry extraction + axum/clap/MCP
// generation. No stub fallbacks: a missing track is a hard failure.
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ConvertBundle, ConvertLoss, ConvertProcedure, FrontendAdapter,
  ServerAdapter,
} from "./types";

const here = dirname(fileURLToPath(import.meta.url)); // src/convert/driver
export const SLOP_ROOT = join(here, "..", "..", "..", "..", "..");

export async function loadFrontend(): Promise<{ fn: FrontendAdapter }> {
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
  return { fn };
}

export async function loadServer(): Promise<{ fn: ServerAdapter }> {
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
      effects: p.effects,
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
      router: registry.router,
    };
  };
  return { fn };
}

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

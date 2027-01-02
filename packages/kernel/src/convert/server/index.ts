// Server track: DockFlow tRPC contract -> canonical registry -> generated
// axum routes / clap CLI / MCP tools. See .agents/PRD.md §8 and
// .agents/PRD.md §8 in this directory.
export { extractRegistry, ModuleGraph, type ExtractOptions } from "./extract";
export {
  generateAxumTableDriven,
  generateClapModule,
  generateCliRegistryJson,
  generateMcpTools,
  generateMcpToolsJson,
  mcpExcludedProcedures,
  MCP_TRANSPORT_NAMESPACE,
  generateRegistryJson,
  type McpTool,
} from "./generate";
export type {
  AuthClass,
  JsonSchema,
  Loss,
  Procedure,
  ProcedureKind,
  Registry,
} from "./types";

// Server track: DockFlow tRPC contract -> canonical registry -> generated
// axum routes / clap CLI / MCP tools. See docs/ONE-CONVERSION.md and
// HOST-BINDINGS.md in this directory.
export { extractRegistry, ModuleGraph, type ExtractOptions } from "./extract";
export {
  generateAxumTableDriven,
  generateClapModule,
  generateCliRegistryJson,
  generateMcpTools,
  generateMcpToolsJson,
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

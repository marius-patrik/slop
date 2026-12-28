// v2 registry surfaces: declare once, project to CLI + MCP + API + TUI.
//   const registry = new Registry();
//   registry.register(Counter, tsHost([Counter]));       // or wasm/stdio host
//   await runCliV2(registry, argv);                      // CLI mode
//   await serveMcpStdioV2(registry);                     // MCP mode (stdio)
//   serveApiV2(registry, { port: 4321 });                // HTTP API mode
//   const tui = createTuiSession(registry, "Counter");   // TUI mode
// All modes dispatch through Registry.dispatch: one validation path,
// one error shape, tests declared at the definition run via
// registry.runDefinitionTests() / CLI `test` / POST .../tests.
export * from "./registry.ts";
export * from "./auth.ts";
export * from "./cli.ts";
export * from "./mcp.ts";
export * from "./api.ts";
export * from "./tui.ts";
export * from "./tui-raw.ts";

// todo-v2 example host: Todo + Timer in ONE v2 registry, every surface
// projected from the same two definitions. No per-surface logic here —
// this file only picks a transport.
//
//   bun sdk/examples/todo-v2/main.ts                  definition tests + manifest
//   bun sdk/examples/todo-v2/main.ts cli Todo add --title "ship it"
//   bun sdk/examples/todo-v2/main.ts cli Timer start
//   bun sdk/examples/todo-v2/main.ts cli help|list|manifest|test|state Todo|view Todo
//   bun sdk/examples/todo-v2/main.ts mcp              MCP tools on stdio
//   bun sdk/examples/todo-v2/main.ts api [port]       HTTP API (default 4321, localhost)
//   bun sdk/examples/todo-v2/main.ts tui [Todo|Timer] terminal session (q quits)
//
// Host: tsHost (the TS fallback impls). The Rust crates under rust-todo/
// and rust-timer/ are generated from the same schemas (gen.ts) but are
// NOT compiled in this environment (no cargo) — nothing here claims
// Rust/WASM parity for these two components. See .agents/PRD.md §11.
import { tsHost } from "../../src/v2/core.ts";
import {
  Registry,
  createTuiSession,
  runCliV2,
  serveApiV2,
  serveMcpStdioV2,
} from "../../src/v2/surfaces/index.ts";
import { Todo } from "./Todo.tsx";
import { Timer } from "./Timer.tsx";

export function makeRegistry(): Registry {
  const registry = new Registry();
  const host = tsHost([Todo, Timer]);
  registry.register(Todo, host);
  registry.register(Timer, host);
  return registry;
}

async function tui(component: string): Promise<number> {
  const session = createTuiSession(makeRegistry(), component);
  console.log(session.render());
  const stdin = process.stdin as typeof process.stdin & {
    setRawMode?: (raw: boolean) => void;
  };
  stdin.setRawMode?.(true);
  stdin.resume();
  try {
    for await (const chunk of stdin) {
      for (const key of chunk.toString()) {
        if (key === "\x03") return 0; // Ctrl-C
        const res = await session.handleKey(key);
        console.log(res.output);
        if (res.quit) return 0;
      }
    }
    return 0;
  } finally {
    stdin.setRawMode?.(false);
    stdin.pause();
  }
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  const registry = makeRegistry();
  let code = 0;
  if (mode === undefined) {
    const results = await registry.runDefinitionTests();
    console.log(JSON.stringify(results, null, 2));
    console.log(JSON.stringify(registry.manifest(), null, 2));
    code = results.every((r) => r.ok) ? 0 : 1;
  } else if (mode === "cli") {
    code = await runCliV2(registry, rest);
  } else if (mode === "mcp") {
    await serveMcpStdioV2(registry);
  } else if (mode === "api") {
    const port = rest[0] === undefined ? 4321 : Number(rest[0]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error(`error: invalid port "${rest[0]}"`);
      code = 2;
    } else {
      const server = serveApiV2(registry, { port });
      console.log(`api http://127.0.0.1:${server.port} (Ctrl-C to stop)`);
      await new Promise(() => {}); // serve until killed
    }
  } else if (mode === "tui") {
    code = await tui(rest[0] ?? "Todo");
  } else {
    console.error(`error: unknown mode "${mode}" (cli|mcp|api|tui, or no argument)`);
    code = 2;
  }
  if (code !== 0) process.exit(code);
}

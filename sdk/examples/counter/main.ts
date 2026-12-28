/**
 * Counter example entry point — one definition, every surface.
 *
 *   bun sdk/examples/counter/main.ts            # definition tests + manifest
 *   bun sdk/examples/counter/main.ts test       # tests declared at definition
 *   bun sdk/examples/counter/main.ts manifest   # registry manifest (JSON)
 *   bun sdk/examples/counter/main.ts cli <args...>  # CLI surface
 *   bun sdk/examples/counter/main.ts serve      # HTTP API (PORT, default 4321)
 *   bun sdk/examples/counter/main.ts mcp        # MCP over stdio (JSON lines)
 *   bun sdk/examples/counter/main.ts tui        # render the TUI surface once
 *   bun sdk/examples/counter/main.ts html       # render the GUI surface as HTML
 *
 * Parameters come from ./counter.df. Only parameters declared by Counter
 * (step, accent) may appear there; checkDeadParams() fails startup on any
 * other key instead of silently ignoring it.
 *
 * Rust functions: set SLOP_RUST_BIN to a built counter-server binary to use
 * the real RustBridge (JSON-lines over stdio). Without it, FakeBridge stands
 * in so the example runs anywhere with zero dependencies.
 */
import { createInterface } from "node:readline";

import { Counter } from "./Counter.tsx";
import { Instance, Registry } from "../../src/runtime.ts";
import { runCli } from "../../src/cli.ts";
import { handleMcp } from "../../src/mcp.ts";
import { createApiHandler } from "../../src/api.ts";
import { renderTui } from "../../src/tui.ts";
import { renderHtml } from "../../src/gui.ts";
import { parseDf, checkDeadParams, dfParamsFor } from "../../src/df.ts";
import { runDefinitionTests } from "../../src/testing.ts";
import { RustBridge, FakeBridge } from "../../src/rust-bridge.ts";

/** Print a surface result whatever shape it takes: string, JSON value, void. */
function printResult(result: unknown): void {
  if (result === undefined || result === null) return;
  if (typeof result === "string") {
    if (result.length > 0) console.log(result);
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

/** Normalise a dead-parameter report (array, or { dead: [...] }) to keys. */
function deadKeys(report: unknown): string[] {
  if (Array.isArray(report)) return report.map(String);
  if (report && typeof report === "object" && "dead" in report) {
    const dead = (report as { dead: unknown }).dead;
    if (Array.isArray(dead)) return dead.map(String);
  }
  return [];
}

/** True when a definition-test report contains any failure. */
function testsFailed(report: unknown): boolean {
  if (typeof report === "boolean") return !report;
  if (Array.isArray(report)) {
    return report.some(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        ("passed" in entry
          ? !(entry as { passed: unknown }).passed
          : "ok" in entry
            ? !(entry as { ok: unknown }).ok
            : false),
    );
  }
  if (report && typeof report === "object") {
    const r = report as Record<string, unknown>;
    if (typeof r.failed === "number") return r.failed > 0;
    if (typeof r.passed === "boolean") return !r.passed;
    if (typeof r.ok === "boolean") return !r.ok;
  }
  return false;
}

async function loadInstance(): Promise<Instance> {
  const dfUrl = new URL("./counter.df", import.meta.url);
  const text = await Bun.file(dfUrl).text();
  const parsed = parseDf(text);

  const dead = deadKeys(checkDeadParams(Counter, parsed));
  if (dead.length > 0) {
    throw new Error(
      `counter.df sets undeclared parameter(s): ${dead.join(", ")}. ` +
        `Counter declares only: step, accent.`,
    );
  }

  const rustBin = process.env.SLOP_RUST_BIN;
  const bridge = rustBin ? new RustBridge(rustBin) : new FakeBridge();

  return new Instance(
    Counter,
    { label: "Counter" },
    { params: dfParamsFor(Counter, parsed), bridge },
  );
}

function manifest(): unknown {
  const registry = new Registry();
  // Registration spelling is not frozen yet in the spike; accept either.
  const reg = registry as unknown as {
    register?: (definition: unknown) => void;
    add?: (definition: unknown) => void;
    manifest?: () => unknown;
  };
  if (typeof reg.register === "function") reg.register(Counter);
  else if (typeof reg.add === "function") reg.add(Counter);
  return typeof reg.manifest === "function" ? reg.manifest() : registry;
}

async function runTests(): Promise<boolean> {
  const report = await runDefinitionTests(Counter);
  printResult(report);
  return !testsFailed(report);
}

async function main(): Promise<void> {
  const [mode = "default", ...args] = process.argv.slice(2);
  const instance = await loadInstance();

  switch (mode) {
    case "default": {
      const ok = await runTests();
      printResult(manifest());
      if (!ok) process.exitCode = 1;
      break;
    }
    case "test": {
      if (!(await runTests())) process.exitCode = 1;
      break;
    }
    case "manifest": {
      printResult(manifest());
      break;
    }
    case "cli": {
      const result = await runCli(instance, args);
      if (typeof result === "number") process.exitCode = result;
      else printResult(result);
      break;
    }
    case "serve": {
      const port = Number(process.env.PORT ?? 4321);
      const server = Bun.serve({ port, fetch: createApiHandler(instance) });
      console.log(`Counter API listening on http://localhost:${server.port}`);
      break;
    }
    case "mcp": {
      const rl = createInterface({ input: process.stdin });
      for await (const line of rl) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const response = await handleMcp(instance, trimmed);
        if (response !== undefined && response !== null) {
          console.log(
            typeof response === "string" ? response : JSON.stringify(response),
          );
        }
      }
      break;
    }
    case "tui": {
      printResult(await renderTui(instance));
      break;
    }
    case "html": {
      printResult(await renderHtml(instance));
      break;
    }
    default: {
      console.error(
        `Unknown mode "${mode}". Use: cli <args...> | serve | mcp | tui | html | test | manifest`,
      );
      process.exitCode = 2;
    }
  }
}

await main();

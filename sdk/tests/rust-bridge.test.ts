import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBridge, RustBridge } from "../src/rust-bridge";
import type { FunctionBridge } from "../src/rust-bridge";

describe("FakeBridge counter semantics (parity with sdk/rust/counter)", () => {
  test("increment/add/decrement/reset/get", async () => {
    const bridge: FunctionBridge = new FakeBridge();
    expect(await bridge.call("counter_get")).toEqual({ count: 0 });
    expect(await bridge.call("counter_increment")).toEqual({ count: 1 });
    expect(await bridge.call("counter_increment", { amount: 4 })).toEqual({
      count: 5,
    });
    expect(await bridge.call("counter_add", { amount: 37 })).toEqual({
      count: 42,
    });
    expect(await bridge.call("counter_decrement")).toEqual({ count: 41 });
    expect(await bridge.call("counter_decrement", { amount: 1 })).toEqual({
      count: 40,
    });
    expect(await bridge.call("counter_reset")).toEqual({ count: 0 });
    expect(await bridge.call("counter_get")).toEqual({ count: 0 });
    bridge.close();
  });

  test("manifest lists the counter functions", async () => {
    const bridge = new FakeBridge();
    const manifest = (await bridge.manifest()) as Array<{
      name: string;
      params: Array<{ name: string; required: boolean }>;
    }>;
    expect(manifest.map((fn) => fn.name)).toEqual([
      "counter_increment",
      "counter_decrement",
      "counter_add",
      "counter_reset",
      "counter_get",
    ]);
    const add = manifest.find((fn) => fn.name === "counter_add");
    expect(add?.params).toEqual([
      { name: "amount", kind: "number", required: true },
    ]);
    bridge.close();
  });

  test("unknown method and missing amount reject; state unchanged", async () => {
    const bridge = new FakeBridge();
    await bridge.call("counter_add", { amount: 3 });
    await expect(bridge.call("nope")).rejects.toThrow("unknown method: nope");
    await expect(bridge.call("counter_add")).rejects.toThrow(
      "missing required param: amount",
    );
    await expect(
      bridge.call("counter_add", { amount: 1.5 }),
    ).rejects.toThrow("param amount must be an integer");
    expect(await bridge.call("counter_get")).toEqual({ count: 3 });
    bridge.close();
    await expect(bridge.call("counter_get")).rejects.toThrow("closed");
  });

  test("custom handler", async () => {
    const bridge = new FakeBridge((method, params) => {
      if (method === "manifest") return [{ name: "echo", params: [] }];
      if (method === "echo") return params;
      throw new Error(`unknown method: ${method}`);
    });
    expect(await bridge.manifest()).toEqual([{ name: "echo", params: [] }]);
    expect(await bridge.call("echo", { a: 1 })).toEqual({ a: 1 });
    await expect(bridge.call("nope")).rejects.toThrow("unknown method: nope");
    bridge.close();
  });
});

/**
 * Inline JSON-lines server speaking the Rust protocol, written to a temp
 * file and run via `bun -e <script>` as a real subprocess. `echo` replies
 * after params.delay ms so concurrent calls can arrive out of order,
 * proving id correlation. `hang` never replies (timeout test).
 */
const SERVER_SCRIPT = `
import { createInterface } from "node:readline";
let count = 0;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const reply = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const send = () => {
    try {
      let result;
      switch (req.method) {
        case "manifest":
          result = [{ name: "counter_get", description: "Return the current count", params: [] }];
          break;
        case "echo":
          result = req.params;
          break;
        case "counter_increment":
          count += req.params.amount ?? 1;
          result = { count };
          break;
        case "counter_get":
          result = { count };
          break;
        case "boom":
          throw new Error("boom error");
        case "hang":
          return;
        default:
          throw new Error("unknown method: " + req.method);
      }
      reply({ id: req.id, result });
    } catch (err) {
      reply({ id: req.id, error: String(err && err.message ? err.message : err) });
    }
  };
  const delay = req.params && typeof req.params.delay === "number" ? req.params.delay : 0;
  if (delay > 0) setTimeout(send, delay);
  else send();
});
`;

async function withServer(
  run: (bridge: RustBridge) => Promise<void>,
  opts?: { timeoutMs?: number },
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "slop-rust-bridge-"));
  const scriptPath = join(dir, "server.ts");
  await writeFile(scriptPath, SERVER_SCRIPT);
  const script = await readFile(scriptPath, "utf8");
  const bridge = new RustBridge(["bun", "-e", script], opts);
  try {
    await run(bridge);
  } finally {
    bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
}

describe("RustBridge subprocess protocol (bun -e JSON-lines server)", () => {
  test("manifest, stateful calls, error propagation", async () => {
    await withServer(async (bridge) => {
      expect(await bridge.manifest()).toEqual([
        {
          name: "counter_get",
          description: "Return the current count",
          params: [],
        },
      ]);
      expect(await bridge.call("counter_increment")).toEqual({ count: 1 });
      expect(await bridge.call("counter_increment", { amount: 4 })).toEqual({
        count: 5,
      });
      expect(await bridge.call("counter_get")).toEqual({ count: 5 });
      await expect(bridge.call("boom")).rejects.toThrow("boom error");
      await expect(bridge.call("nope")).rejects.toThrow(
        "unknown method: nope",
      );
      // Errors do not kill the bridge.
      expect(await bridge.call("counter_get")).toEqual({ count: 5 });
    });
  });

  test("id correlation under out-of-order replies", async () => {
    await withServer(async (bridge) => {
      const [slow, fast, instant] = await Promise.all([
        bridge.call("echo", { tag: "slow", delay: 80 }),
        bridge.call("echo", { tag: "fast", delay: 10 }),
        bridge.call("echo", { tag: "instant" }),
      ]);
      expect(slow).toEqual({ tag: "slow", delay: 80 });
      expect(fast).toEqual({ tag: "fast", delay: 10 });
      expect(instant).toEqual({ tag: "instant" });
    });
  });

  test("timeout rejects with RustBridgeTimeoutError", async () => {
    await withServer(
      async (bridge) => {
        let caught: Error | undefined;
        try {
          await bridge.call("hang");
        } catch (err) {
          caught = err as Error;
        }
        expect(caught?.name).toBe("RustBridgeTimeoutError");
        expect(caught?.message).toContain("timeout after 100ms");
        expect(caught?.message).toContain("hang");
      },
      { timeoutMs: 100 },
    );
  });

  test("close rejects subsequent calls and is idempotent", async () => {
    await withServer(async (bridge) => {
      expect(await bridge.call("counter_get")).toEqual({ count: 0 });
      bridge.close();
      bridge.close();
      await expect(bridge.call("counter_get")).rejects.toThrow("closed");
    });
  });
});

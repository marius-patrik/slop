/**
 * Bridge to a slop Rust server (sdk/rust) over JSON-lines stdio.
 *
 * Protocol, one JSON object per line each direction:
 *   -> {"id":1,"method":"counter_add","params":{"amount":5}}
 *   <- {"id":1,"result":{"count":5}}
 *   <- {"id":2,"error":"unknown method: nope"}
 * Built-in method "manifest" returns the functions list.
 *
 * Zero dependencies, Bun only (Bun.spawn).
 */

export interface FunctionBridge {
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  manifest(): Promise<unknown>;
  close(): void;
}

export type BridgeHandler = (
  method: string,
  params: Record<string, unknown>,
) => unknown;

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_TIMEOUT_MS = 5000;

function bridgeError(message: string, name = "RustBridgeError"): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

/**
 * Real subprocess bridge: spawns `cmd` (e.g. the compiled counter-server)
 * with stdin/stdout pipes, correlates responses by id, rejects on
 * `{error}` responses, and rejects with `RustBridgeTimeoutError` after
 * `timeoutMs` (default 5000).
 */
export class RustBridge implements FunctionBridge {
  private proc: ReturnType<typeof Bun.spawn>;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private closed = false;
  private timeoutMs: number;

  constructor(cmd: string[], opts?: { timeoutMs?: number }) {
    if (cmd.length === 0) {
      throw bridgeError("RustBridge: cmd must not be empty");
    }
    this.timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    void this.readLoop();
  }

  async call(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    if (this.closed) {
      throw bridgeError(`RustBridge: closed, cannot call ${method}`);
    }
    const id = this.nextId++;
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          bridgeError(
            `RustBridge timeout after ${this.timeoutMs}ms calling ${method}`,
            "RustBridgeTimeoutError",
          ),
        );
      }, this.timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
    });
    try {
      const stdin = this.proc.stdin as { write(data: string): unknown; flush?: () => unknown };
      stdin.write(JSON.stringify({ id, method, params: params ?? {} }) + "\n");
      await stdin.flush?.();
    } catch (err) {
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(
          bridgeError(
            `RustBridge: failed to write request for ${method}: ${String(err)}`,
          ),
        );
      }
    }
    return response;
  }

  manifest(): Promise<unknown> {
    return this.call("manifest", {});
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAllPending(bridgeError("RustBridge: closed"));
    try {
      const stdin = this.proc.stdin as { end?: () => unknown };
      stdin.end?.();
    } catch {
      // Process may already be gone; kill below is the real teardown.
    }
    try {
      this.proc.kill();
    } catch {
      // Already exited.
    }
  }

  private failAllPending(err: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }

  private async readLoop(): Promise<void> {
    const stdout = this.proc.stdout as ReadableStream<Uint8Array>;
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line.length > 0) this.handleLine(line);
          newline = buffer.indexOf("\n");
        }
      }
    } catch {
      // Stream error: fall through to failing pending calls.
    }
    if (!this.closed) {
      this.closed = true;
      this.failAllPending(
        bridgeError("RustBridge: server process exited"),
      );
    }
  }

  private handleLine(line: string): void {
    let message: { id?: unknown; result?: unknown; error?: unknown };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return; // Not protocol output; ignore rather than corrupt correlation.
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return; // Timed out or unknown id.
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if ("error" in message) {
      pending.reject(bridgeError(String(message.error)));
    } else {
      pending.resolve(message.result);
    }
  }
}

/** Manifest of the default in-process counter, mirroring sdk/rust/counter. */
const COUNTER_MANIFEST = [
  {
    name: "counter_increment",
    description: "Increment the count by amount (default 1)",
    params: [{ name: "amount", kind: "number", required: false }],
  },
  {
    name: "counter_decrement",
    description: "Decrement the count by amount (default 1)",
    params: [{ name: "amount", kind: "number", required: false }],
  },
  {
    name: "counter_add",
    description: "Add amount to the count",
    params: [{ name: "amount", kind: "number", required: true }],
  },
  { name: "counter_reset", description: "Reset the count to 0", params: [] },
  { name: "counter_get", description: "Return the current count", params: [] },
];

/**
 * In-process fake with the same call/manifest/close interface, for parity
 * tests without cargo. With no handler it implements the counter example's
 * exact semantics (including manifest shape and error messages); pass a
 * handler to fake any other server — `manifest()` then routes to
 * `handler("manifest", {})`.
 */
export class FakeBridge implements FunctionBridge {
  private handler: BridgeHandler;
  private closed = false;

  constructor(handler?: BridgeHandler) {
    if (handler) {
      this.handler = handler;
    } else {
      let count = 0;
      const amount = (
        params: Record<string, unknown>,
        required: boolean,
      ): number => {
        const value = params.amount;
        if (value === undefined) {
          if (required) throw new Error("missing required param: amount");
          return 1;
        }
        if (typeof value !== "number" || !Number.isInteger(value)) {
          throw new Error("param amount must be an integer");
        }
        return value;
      };
      this.handler = (method, params) => {
        switch (method) {
          case "manifest":
            return structuredClone(COUNTER_MANIFEST);
          case "counter_increment":
            count += amount(params, false);
            return { count };
          case "counter_decrement":
            count -= amount(params, false);
            return { count };
          case "counter_add":
            count += amount(params, true);
            return { count };
          case "counter_reset":
            count = 0;
            return { count };
          case "counter_get":
            return { count };
          default:
            throw new Error(`unknown method: ${method}`);
        }
      };
    }
  }

  async call(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    if (this.closed) {
      throw bridgeError(`FakeBridge: closed, cannot call ${method}`);
    }
    return this.handler(method, params ?? {});
  }

  manifest(): Promise<unknown> {
    return this.call("manifest", {});
  }

  close(): void {
    this.closed = true;
  }
}

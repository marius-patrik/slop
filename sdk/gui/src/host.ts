// Host selection for the GUI: real Rust via WASM first, named TS
// fallback second. The fallback is never silent — the UI badges which
// host is live and, when WASM failed, why.
import { Instance, tsHost, type FunctionHost } from "../../src/v2/core.ts";
import { wasmHost } from "../../src/v2/hosts.ts";
import { Counter } from "../../examples/counter-v2/Counter.tsx";

export type HostMode = "wasm" | "ts-fallback";
export type CounterInstance = Instance<
  { label: string; initial: number },
  { step: number; accent: string },
  { count: number },
  typeof Counter.actions
>;

export interface Booted {
  instance: CounterInstance;
  mode: HostMode;
  /** Why the named fallback is in use; null when WASM (Rust) is live. */
  fallbackReason: string | null;
}

interface Preserve {
  id?: string;
  props: unknown;
  params: unknown;
  state: unknown;
  events: CounterInstance["events"];
}

const preserveOf = (i: CounterInstance): Preserve => ({
  id: i.id,
  props: structuredClone(i.props),
  params: structuredClone(i.params),
  state: structuredClone(i.state),
  events: structuredClone(i.events),
});

function instantiate(host: FunctionHost, preserve?: Preserve): CounterInstance {
  const instance = new Instance(Counter, host,
    preserve ? { id: preserve.id, props: preserve.props, params: preserve.params, state: preserve.state } : {}) as CounterInstance;
  // Event log is public append-only state on the instance; carry it
  // across a host switch so history is not lost when the host changes.
  if (preserve) instance.events = preserve.events;
  return instance;
}

/**
 * Create a Counter instance on the requested host. `loadWasm` supplies
 * the counter.wasm bytes (fetch in the browser, fs in tests); it is
 * only called for mode "wasm". A WASM failure in "wasm" mode does not
 * throw: it returns the named ts-fallback with the reason attached,
 * so the caller must surface it instead of pretending Rust ran.
 */
export async function createCounter(
  mode: HostMode,
  loadWasm: () => Promise<BufferSource>,
  preserveFrom?: CounterInstance,
): Promise<Booted> {
  const preserve = preserveFrom ? preserveOf(preserveFrom) : undefined;
  if (mode === "ts-fallback") {
    return { instance: instantiate(tsHost([Counter]), preserve), mode, fallbackReason: null };
  }
  try {
    const host = await wasmHost(await loadWasm());
    return { instance: instantiate(host, preserve), mode: "wasm", fallbackReason: null };
  } catch (e) {
    return {
      instance: instantiate(tsHost([Counter]), preserve),
      mode: "ts-fallback",
      fallbackReason: `wasm-unavailable: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

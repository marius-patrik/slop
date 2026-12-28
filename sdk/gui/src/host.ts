// Host selection for the GUI: real Rust via WASM first, named TS
// fallback second. The fallback is never silent — the UI badges which
// host is live per instance and, when WASM is not, why. Resolution is
// per registry entry: a component with no WASM artifact registered
// runs on the named fallback even while another component runs Rust.
import { Instance, tsHost, type ComponentDef, type Event, type FunctionHost } from "../../src/v2/core.ts";
import { wasmHost } from "../../src/v2/hosts.ts";
import { Counter } from "../../examples/counter-v2/Counter.tsx";
import type { RegistryEntry } from "./registry.ts";

export type HostMode = "wasm" | "ts-fallback";
export type AnyInstance = Instance<any, any, any, any>;
export type CounterInstance = Instance<
  { label: string; initial: number },
  { step: number; accent: string },
  { count: number },
  typeof Counter.actions
>;

export interface ResolvedHost {
  host: FunctionHost;
  mode: HostMode;
  /** Why the named fallback is in use; null when WASM (Rust) is live
   *  or the fallback was explicitly chosen. */
  fallbackReason: string | null;
}

/**
 * Resolve the function host for one registry entry. `allDefs` feeds the
 * TS fallback (it dispatches by Rust fn name across defs). A WASM
 * failure in "wasm" mode does not throw: it returns the named
 * ts-fallback with the reason attached, so the caller must surface it
 * instead of pretending Rust ran.
 */
export async function resolveHost(
  entry: RegistryEntry,
  mode: HostMode,
  allDefs: ComponentDef[],
): Promise<ResolvedHost> {
  if (mode === "ts-fallback") {
    return { host: tsHost(allDefs), mode, fallbackReason: null };
  }
  if (!entry.loadWasm) {
    return {
      host: tsHost(allDefs),
      mode: "ts-fallback",
      fallbackReason: `wasm-unavailable: no WASM artifact registered for ${entry.def.name}`,
    };
  }
  try {
    return { host: await wasmHost(await entry.loadWasm()), mode: "wasm", fallbackReason: null };
  } catch (e) {
    return {
      host: tsHost(allDefs),
      mode: "ts-fallback",
      fallbackReason: `wasm-unavailable: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

export interface InstanceSeed {
  id?: string;
  props?: unknown;
  params?: unknown;
  state?: unknown;
  events?: unknown[];
}

/** Sanitize a persisted event log: keep well-formed events, renumber
 *  seq contiguously so the next dispatch appends cleanly. */
export function sanitizeEvents(raw: unknown[] | undefined): Event[] {
  if (!Array.isArray(raw)) return [];
  const out: Event[] = [];
  for (const item of raw) {
    const e = item as Record<string, unknown> | null;
    if (!e || typeof e !== "object" || typeof e.action !== "string") continue;
    out.push({
      seq: out.length,
      action: e.action,
      input: e.input ?? {},
      result: e.result,
      at: typeof e.at === "number" ? e.at : 0,
    });
  }
  return out;
}

/** Create an instance of any registered component on a resolved host.
 *  Props/params/state are schema-validated by the Instance ctor
 *  (fail-closed: invalid seeds throw, caller surfaces). */
export function instantiate(entry: RegistryEntry, host: FunctionHost, seed: InstanceSeed = {}): AnyInstance {
  const instance = new Instance(entry.def, host, {
    id: seed.id,
    props: seed.props,
    params: seed.params,
    state: seed.state,
  }) as AnyInstance;
  if (seed.events) instance.events = sanitizeEvents(structuredClone(seed.events));
  return instance;
}

/** Snapshot an instance for host switch / duplicate / persistence.
 *  State and the append-only event log carry across; history is not
 *  lost when the host changes. */
export function seedOf(instance: AnyInstance): Required<InstanceSeed> {
  return {
    id: instance.id,
    props: structuredClone(instance.props),
    params: structuredClone(instance.params),
    state: structuredClone(instance.state),
    events: structuredClone(instance.events),
  };
}

export interface Booted {
  instance: CounterInstance;
  mode: HostMode;
  /** Why the named fallback is in use; null when WASM (Rust) is live. */
  fallbackReason: string | null;
}

/**
 * Back-compat Counter boot (pre-registry API, kept for existing
 * callers/tests): create a Counter instance on the requested host.
 * `loadWasm` supplies the counter.wasm bytes (fetch in the browser, fs
 * in tests); it is only called for mode "wasm".
 */
export async function createCounter(
  mode: HostMode,
  loadWasm: () => Promise<BufferSource>,
  preserveFrom?: CounterInstance,
): Promise<Booted> {
  const entry: RegistryEntry = { id: "counter", def: Counter, loadWasm, wasmName: "counter.wasm" };
  const resolved = await resolveHost(entry, mode, [Counter]);
  const instance = instantiate(entry, resolved.host, preserveFrom ? seedOf(preserveFrom) : {}) as CounterInstance;
  return { instance, mode: resolved.mode, fallbackReason: resolved.fallbackReason };
}

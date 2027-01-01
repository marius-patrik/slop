// Component registry + hash routing for the GUI.
//
// The GUI is not hand-wired to one component: anything that can be
// registered here (a v2 ComponentDef plus, optionally, a loader for
// its Rust/WASM artifact) gets routing, multi-instance management,
// schema-derived editors, and generic action dispatch. A component
// without a WASM artifact still works — on the named ts-fallback host,
// badged as such, never silently.
import type { ComponentDef } from "../../src/v2/core.ts";

export interface RegistryEntry {
  /** Route/storage id, slug: /^[a-z][a-z0-9-]*$/ (e.g. "counter"). */
  id: string;
  def: ComponentDef;
  /** Loads the component's Rust/WASM artifact bytes. Omit when the
   *  component has no WASM build yet: instances then run on the named
   *  ts-fallback host with the reason surfaced. */
  loadWasm?: () => Promise<BufferSource>;
  /** Display name for the WASM artifact, e.g. "counter.wasm (Rust)". */
  wasmName?: string;
}

const SLUG = /^[a-z][a-z0-9-]*$/;

export class ComponentRegistry {
  #entries = new Map<string, RegistryEntry>();

  register(entry: RegistryEntry): this {
    if (!SLUG.test(entry.id))
      throw new Error(`registry: id ${JSON.stringify(entry.id)} is not a slug ([a-z][a-z0-9-]*)`);
    if (!entry.def?.name?.trim())
      throw new Error(`registry: entry "${entry.id}" has no component def name`);
    if (this.#entries.has(entry.id))
      throw new Error(`registry: duplicate component id "${entry.id}" (known: ${this.ids().join(", ")})`);
    this.#entries.set(entry.id, entry);
    return this;
  }

  has(id: string): boolean {
    return this.#entries.has(id);
  }

  /** Fail-closed lookup: unknown ids throw, naming what is known. */
  get(id: string): RegistryEntry {
    const entry = this.#entries.get(id);
    if (!entry)
      throw new Error(`registry: unknown component "${id}" (known: ${this.ids().join(", ") || "none"})`);
    return entry;
  }

  find(id: string): RegistryEntry | undefined {
    return this.#entries.get(id);
  }

  list(): RegistryEntry[] {
    return [...this.#entries.values()];
  }

  ids(): string[] {
    return [...this.#entries.keys()];
  }

  get size(): number {
    return this.#entries.size;
  }
}

// --- hash routing -------------------------------------------------------
// #/                 registry home (components + all instances)
// #/c/<componentId>  one component, its instances
// #/i/<instanceId>   one instance detail
// anything else      unknown route (shown, never silently redirected)

export type Route =
  | { kind: "home" }
  | { kind: "component"; componentId: string }
  | { kind: "instance"; instanceId: string }
  | { kind: "unknown"; raw: string };

export function parseRoute(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw === "" || raw === "/") return { kind: "home" };
  const m = /^\/(c|i)\/([^/]+)$/.exec(raw);
  if (m) {
    let id: string;
    try {
      id = decodeURIComponent(m[2]!);
    } catch {
      return { kind: "unknown", raw: hash };
    }
    return m[1] === "c" ? { kind: "component", componentId: id } : { kind: "instance", instanceId: id };
  }
  return { kind: "unknown", raw: hash };
}

export function formatRoute(route: Route): string {
  switch (route.kind) {
    case "home": return "#/";
    case "component": return `#/c/${encodeURIComponent(route.componentId)}`;
    case "instance": return `#/i/${encodeURIComponent(route.instanceId)}`;
    case "unknown": return route.raw;
  }
}

/** Move `draggedId` to `targetId`'s position. Pure; unknown ids are a
 *  no-op returning the original order (drag events can race removals). */
export function reorderById<T>(items: readonly T[], idOf: (item: T) => string, draggedId: string, targetId: string): T[] {
  const from = items.findIndex((i) => idOf(i) === draggedId);
  const to = items.findIndex((i) => idOf(i) === targetId);
  if (from < 0 || to < 0 || from === to) return [...items];
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

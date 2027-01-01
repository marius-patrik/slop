// Settings + instance persistence for the GUI, behind a named adapter.
//
// The v2 event-log persistence (sdk/src/v2/persistence) is a Node/fs
// JSONL store; a browser cannot write it. So the browser adapter is
// localStorage, named as such in the UI, storing the same shape the
// core already snapshots: settings, host preference, and per-instance
// {props, params, state, events}. If localStorage is unavailable or
// throws (private mode, quota), the adapter degrades to a named
// memory-only adapter and the reason is surfaced — persistence never
// silently pretends to have saved.
//
// Corrupt stored data is never silently discarded: the raw bytes are
// copied to `<key>:corrupt` before defaults are used, and the error is
// returned to the caller to display.

export type Density = "compact" | "comfortable";
export type HostModePref = "wasm" | "ts-fallback";

export interface GuiSettings {
  density: Density;
  fontScale: number; // rem multiplier for the count readout
  radius: number; // px, card/button corner radius
  showEvents: boolean;
  showSnapshot: boolean;
  // Exactly three icon sizes exist in the whole UI; these tokens are
  // their (adjustable, persisted) px values. No fourth size anywhere.
  iconS: number;
  iconM: number;
  iconL: number;
  sidebarWidth: number; // px, drag-resizable
}

export const DEFAULT_SETTINGS: GuiSettings = {
  density: "comfortable",
  fontScale: 3,
  radius: 10,
  showEvents: true,
  showSnapshot: false,
  iconS: 14,
  iconM: 18,
  iconL: 24,
  sidebarWidth: 260,
};

export interface PersistedInstance {
  id: string;
  componentId: string;
  props: unknown;
  params: unknown;
  state: unknown;
  events: unknown[];
}

export interface PersistedDoc {
  version: 1;
  settings: GuiSettings;
  hostMode: HostModePref;
  instances: PersistedInstance[];
  activeInstanceId: string | null;
  /** Monotonic counter for minting instance ids across reloads. */
  nextId: number;
}

export const STORAGE_KEY = "slop-sdk-gui:v1";

const clamp = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

/** Validate/clamp untrusted settings (storage, imports). Unknown or
 *  out-of-range fields fall back/clamp per-field; never throws. */
export function sanitizeSettings(raw: unknown): GuiSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS;
  return {
    density: r.density === "compact" || r.density === "comfortable" ? r.density : d.density,
    fontScale: clamp(r.fontScale, 1.5, 5, d.fontScale),
    radius: clamp(r.radius, 0, 24, d.radius),
    showEvents: typeof r.showEvents === "boolean" ? r.showEvents : d.showEvents,
    showSnapshot: typeof r.showSnapshot === "boolean" ? r.showSnapshot : d.showSnapshot,
    iconS: clamp(r.iconS, 10, 20, d.iconS),
    iconM: clamp(r.iconM, 12, 28, d.iconM),
    iconL: clamp(r.iconL, 16, 40, d.iconL),
    sidebarWidth: clamp(r.sidebarWidth, 180, 440, d.sidebarWidth),
  };
}

export interface SanitizedDoc {
  doc: PersistedDoc;
  warnings: string[];
}

/** Validate an untrusted persisted doc. Structurally invalid instances
 *  are dropped with a warning naming them; a doc that is not an object
 *  at all throws (caller backs up the raw bytes). */
export function sanitizeDoc(raw: unknown): SanitizedDoc {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("persisted doc is not an object");
  const r = raw as Record<string, unknown>;
  const warnings: string[] = [];
  if (r.version !== 1) warnings.push(`persisted doc version ${JSON.stringify(r.version)} (expected 1); reading best-effort`);
  const instances: PersistedInstance[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(r.instances) ? r.instances : []) {
    const i = item as Record<string, unknown> | null;
    if (!i || typeof i !== "object" || typeof i.id !== "string" || !i.id
      || typeof i.componentId !== "string" || !i.componentId) {
      warnings.push("dropped a persisted instance with no id/componentId");
      continue;
    }
    if (seen.has(i.id)) {
      warnings.push(`dropped duplicate persisted instance "${i.id}"`);
      continue;
    }
    seen.add(i.id);
    instances.push({
      id: i.id,
      componentId: i.componentId,
      props: i.props ?? {},
      params: i.params ?? {},
      state: i.state,
      events: Array.isArray(i.events) ? i.events : [],
    });
  }
  return {
    warnings,
    doc: {
      version: 1,
      settings: sanitizeSettings(r.settings),
      hostMode: r.hostMode === "ts-fallback" ? "ts-fallback" : "wasm",
      instances,
      activeInstanceId: typeof r.activeInstanceId === "string" ? r.activeInstanceId : null,
      nextId: typeof r.nextId === "number" && Number.isInteger(r.nextId) && r.nextId > 0 ? r.nextId : instances.length + 1,
    },
  };
}

export interface LoadResult {
  doc: PersistedDoc | null;
  /** Non-fatal problems to surface (corruption, dropped entries). */
  error: string | null;
}

export interface SettingsAdapter {
  /** Named adapter, shown in the UI: "localStorage" | "memory-only". */
  readonly name: string;
  load(): LoadResult;
  /** Returns an error string on failure, null on success. */
  save(doc: PersistedDoc): string | null;
  clear(): string | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class LocalStorageSettingsAdapter implements SettingsAdapter {
  readonly name = "localStorage";
  constructor(
    private storage: StorageLike,
    private key: string = STORAGE_KEY,
  ) {}

  load(): LoadResult {
    let raw: string | null;
    try {
      raw = this.storage.getItem(this.key);
    } catch (e) {
      return { doc: null, error: `localStorage read failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (raw === null) return { doc: null, error: null };
    try {
      const { doc, warnings } = sanitizeDoc(JSON.parse(raw));
      return { doc, error: warnings.length ? warnings.join("; ") : null };
    } catch (e) {
      // Never lose data: preserve the corrupt bytes under a backup key
      // before the caller falls back to defaults and overwrites.
      let backup = "";
      try {
        this.storage.setItem(`${this.key}:corrupt`, raw);
        backup = ` Raw bytes backed up at "${this.key}:corrupt".`;
      } catch { /* backup best-effort; error below still names the loss risk */ }
      return {
        doc: null,
        error: `saved GUI data was corrupt (${e instanceof Error ? e.message : String(e)}); starting from defaults.${backup}`,
      };
    }
  }

  save(doc: PersistedDoc): string | null {
    try {
      this.storage.setItem(this.key, JSON.stringify(doc));
      return null;
    } catch (e) {
      return `localStorage save failed (settings/instances not persisted): ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  clear(): string | null {
    try {
      this.storage.removeItem(this.key);
      return null;
    } catch (e) {
      return `localStorage clear failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
}

/** Named non-persistent adapter: works for the session, says so. */
export class MemorySettingsAdapter implements SettingsAdapter {
  readonly name = "memory-only";
  #doc: PersistedDoc | null = null;
  constructor(readonly reason: string = "no storage available") {}
  load(): LoadResult {
    return { doc: this.#doc ? structuredClone(this.#doc) : null, error: null };
  }
  save(doc: PersistedDoc): string | null {
    this.#doc = structuredClone(doc);
    return null;
  }
  clear(): string | null {
    this.#doc = null;
    return null;
  }
}

/** Pick the real adapter: localStorage when it actually works (probed,
 *  not assumed), otherwise memory-only with the reason attached. */
export function createSettingsAdapter(
  storage?: StorageLike | null,
  key: string = STORAGE_KEY,
): { adapter: SettingsAdapter; fallbackReason: string | null } {
  const candidate = storage === undefined
    ? (globalThis as { localStorage?: StorageLike }).localStorage ?? null
    : storage;
  if (!candidate) {
    const reason = "localStorage unavailable in this environment";
    return { adapter: new MemorySettingsAdapter(reason), fallbackReason: reason };
  }
  try {
    const probe = `${key}:probe`;
    candidate.setItem(probe, "1");
    candidate.removeItem(probe);
  } catch (e) {
    const reason = `localStorage probe failed: ${e instanceof Error ? e.message : String(e)}`;
    return { adapter: new MemorySettingsAdapter(reason), fallbackReason: reason };
  }
  return { adapter: new LocalStorageSettingsAdapter(candidate, key), fallbackReason: null };
}

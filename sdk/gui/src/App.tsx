import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { validate, type Schema } from "../../src/v2/schema.ts";
import type { ActionDef } from "../../src/v2/core.ts";
import { Counter } from "../../examples/counter-v2/Counter.tsx";
import { Todo } from "../../examples/components/Todo.tsx";
import { Notes } from "../../examples/components/Notes.tsx";
import { Timer } from "../../examples/components/Timer.tsx";
// Committed Rust artifact (sdk/examples/counter-v2/counter.wasm),
// emitted by Vite as a static asset and fetched at boot.
import wasmUrl from "../../examples/counter-v2/counter.wasm?url";
import {
  instantiate, resolveHost, seedOf,
  type AnyInstance, type HostMode, type InstanceSeed, type ResolvedHost,
} from "./host.ts";
import {
  ComponentRegistry, formatRoute, parseRoute, reorderById,
  type RegistryEntry, type Route,
} from "./registry.ts";
import { vnodeToReact } from "./renderer.ts";
import {
  createSettingsAdapter, DEFAULT_SETTINGS, sanitizeSettings,
  type GuiSettings, type PersistedDoc, type PersistedInstance, type SettingsAdapter,
} from "./settings.ts";
import { useInstanceVersion } from "./useInstance.ts";

let wasmBytes: Promise<ArrayBuffer> | null = null;
function loadCounterWasm(): Promise<ArrayBuffer> {
  wasmBytes ??= fetch(wasmUrl).then(async (r) => {
    if (!r.ok) throw new Error(`fetch counter.wasm: HTTP ${r.status}`);
    return r.arrayBuffer();
  }).catch((e) => {
    wasmBytes = null; // a failed fetch must not poison later retries
    throw e;
  });
  return wasmBytes;
}

/** Default registry: every component with a GUI presence. Today that is
 *  Counter/Todo/Notes/Timer; registering another ComponentDef here
 *  is the whole integration — routing, instances, editors, actions,
 *  persistence, and host fallback all derive from the registry. */
export function createDefaultRegistry(): ComponentRegistry {
  return new ComponentRegistry()
    .register({
      id: "counter",
      def: Counter,
      loadWasm: loadCounterWasm,
      wasmName: "counter.wasm (Rust)",
    })
    // No wasm artifacts built for these yet: named ts-fallback host.
    .register({ id: "todo", def: Todo as never })
    .register({ id: "notes", def: Notes as never })
    .register({ id: "timer", def: Timer as never });
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const HEX = /^#[0-9a-fA-F]{6}$/;

// --- icons: exactly three sizes (s/m/l tokens), adjustable in Settings --
type IconName = "plus" | "grid" | "box" | "sliders" | "x" | "copy" | "trash" | "open" | "grip" | "up" | "down";
const ICON_PATHS: Record<IconName, string> = {
  plus: "M12 5v14M5 12h14",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  box: "M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9",
  sliders: "M5 7h9M18 7h1M5 17h3M12 17h7M16 4v6M10 14v6",
  x: "M6 6l12 12M18 6L6 18",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6",
  open: "M14 4h6v6M20 4L11 13M9 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-4",
  grip: "M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01",
  up: "M12 19V5M5 12l7-7 7 7",
  down: "M12 5v14M19 12l-7 7-7-7",
};
export function Icon({ name, size = "m" }: { name: IconName; size?: "s" | "m" | "l" }) {
  return (
    <svg className={`icon icon-${size}`} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

// --- schema-derived field editor (params / props / action inputs) ------
function unwrap(schema: Schema<unknown>): Schema<unknown> {
  return (schema.kind === "optional" || schema.kind === "nullable") && schema.item
    ? unwrap(schema.item)
    : schema;
}

export function SchemaField(props: {
  name: string;
  schema: Schema<unknown>;
  value: unknown;
  onChange: (value: unknown) => void;
  onError?: (message: string) => void;
}) {
  const schema = unwrap(props.schema);
  const label = props.name + (schema.description ? ` — ${schema.description}` : "");
  const { value, onChange } = props;
  if (schema.kind === "boolean") {
    return (
      <label className="field check">
        <input type="checkbox" aria-label={props.name} checked={value === true}
          onChange={(e) => onChange(e.target.checked)} />
        {label}
      </label>
    );
  }
  if (schema.kind === "enum") {
    return (
      <label className="field">{label}
        <select aria-label={props.name} value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}>
          {(schema.values ?? []).map((v) => <option key={v} value={v}>{v}</option>)}
        </select>
      </label>
    );
  }
  if (schema.kind === "integer" || schema.kind === "number") {
    return (
      <label className="field">{label}
        <input type="number" aria-label={props.name}
          min={schema.min} max={schema.max} step={schema.kind === "integer" ? 1 : "any"}
          value={typeof value === "number" ? value : ""}
          onChange={(e) => onChange(e.target.value === "" ? Number.NaN : Number(e.target.value))} />
      </label>
    );
  }
  if (schema.kind === "string") {
    const isColor = /accent|color|colour/i.test(props.name) || (typeof value === "string" && HEX.test(value));
    if (isColor) {
      return (
        <label className="field">{label}
          <span className="row">
            <input type="color" aria-label={props.name}
              value={typeof value === "string" && HEX.test(value) ? value : "#a3a3a3"}
              onChange={(e) => onChange(e.target.value)} />
            <code>{String(value ?? "")}</code>
          </span>
        </label>
      );
    }
    return (
      <label className="field">{label}
        <input type="text" aria-label={props.name} value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)} />
      </label>
    );
  }
  // object/array/record: JSON editor, committed on blur, parse errors shown.
  return (
    <label className="field">{label} (JSON)
      <input type="text" aria-label={props.name} defaultValue={JSON.stringify(value ?? null)}
        key={JSON.stringify(value ?? null)}
        onBlur={(e) => {
          try { onChange(JSON.parse(e.target.value)); }
          catch (err) { props.onError?.(`${props.name}: invalid JSON (${errText(err)})`); }
        }} />
    </label>
  );
}

function objectFields(schema: Schema<unknown>): [string, Schema<unknown>][] {
  const s = unwrap(schema);
  return s.kind === "object" && s.fields ? Object.entries(s.fields) : [];
}

// --- instance records ----------------------------------------------------
interface InstanceRecord {
  id: string;
  componentId: string;
  instance: AnyInstance;
  mode: HostMode;
  fallbackReason: string | null;
}

const recordLabel = (r: InstanceRecord): string => {
  const label = (r.instance.props as Record<string, unknown>)?.label;
  return typeof label === "string" && label ? label : r.instance.def.name;
};
const hostBadge = (r: InstanceRecord): string =>
  r.mode === "wasm" ? "host: wasm (Rust)" : "host: ts-fallback (named fallback)";

export interface AppProps {
  /** Injectable for tests/embedders; defaults to the Counter registry. */
  registry?: ComponentRegistry;
  /** Injectable persistence; defaults to probed localStorage/memory-only. */
  adapter?: SettingsAdapter;
}

export function App(props: AppProps) {
  const registry = useMemo(() => props.registry ?? createDefaultRegistry(), [props.registry]);
  const adapterInfo = useMemo(
    () => (props.adapter ? { adapter: props.adapter, fallbackReason: null } : createSettingsAdapter()),
    [props.adapter],
  );
  const adapter = adapterInfo.adapter;
  const allDefs = useMemo(() => registry.list().map((e) => e.def), [registry]);

  const [booted, setBooted] = useState(false);
  const [records, setRecords] = useState<InstanceRecord[]>([]);
  const [orphans, setOrphans] = useState<PersistedInstance[]>([]);
  const [settings, setSettings] = useState<GuiSettings>(DEFAULT_SETTINGS);
  const [hostPref, setHostPref] = useState<HostMode>("wasm");
  const [route, setRoute] = useState<Route>(() =>
    parseRoute(typeof location !== "undefined" ? location.hash : ""));
  const [notice, setNotice] = useState<string | null>(adapterInfo.fallbackReason
    ? `persistence: ${adapterInfo.fallbackReason}; using named memory-only adapter (nothing survives reload)`
    : null);
  const [switching, setSwitching] = useState(false);
  const [tick, setTick] = useState(0);
  const [menu, setMenu] = useState<{ recordId: string; x: number; y: number } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const bootStarted = useRef(false);
  const nextIdRef = useRef(1);
  const activeIdRef = useRef<string | null>(null);
  const hostCache = useRef(new Map<string, Promise<ResolvedHost>>());
  const recordsRef = useRef<InstanceRecord[]>([]);
  recordsRef.current = records;

  const resolveCached = useCallback((entry: RegistryEntry, mode: HostMode, fresh = false) => {
    const key = `${entry.id}:${mode}`;
    if (fresh) hostCache.current.delete(key);
    let p = hostCache.current.get(key);
    if (!p) {
      p = resolveHost(entry, mode, allDefs);
      hostCache.current.set(key, p);
    }
    return p;
  }, [allDefs]);

  const makeRecord = useCallback(async (
    entry: RegistryEntry, seed: InstanceSeed, mode: HostMode, freshHost = false,
  ): Promise<InstanceRecord> => {
    const resolved = await resolveCached(entry, mode, freshHost);
    const instance = instantiate(entry, resolved.host, seed);
    return {
      id: instance.id, componentId: entry.id, instance,
      mode: resolved.mode, fallbackReason: resolved.fallbackReason,
    };
  }, [resolveCached]);

  const navigate = useCallback((next: Route) => {
    setRoute(next);
    if (next.kind === "instance") activeIdRef.current = next.instanceId;
    const hash = formatRoute(next);
    if (typeof location !== "undefined" && location.hash !== hash) location.hash = hash;
  }, []);

  // Boot: restore persisted doc (settings + instances + host pref) or,
  // on first run, create one instance of the first registered component.
  // WASM is the default host preference; a persisted explicit
  // ts-fallback choice is respected and badged.
  useEffect(() => {
    if (bootStarted.current) return;
    bootStarted.current = true;
    void (async () => {
      const { doc, error } = adapter.load();
      const notes: string[] = [];
      if (error) notes.push(error);
      const mode: HostMode = doc?.hostMode ?? "wasm";
      if (doc) {
        setSettings(doc.settings);
        setHostPref(mode);
        nextIdRef.current = doc.nextId;
        activeIdRef.current = doc.activeInstanceId;
      }
      const restored: InstanceRecord[] = [];
      const keptOrphans: PersistedInstance[] = [];
      for (const saved of doc?.instances ?? []) {
        const entry = registry.find(saved.componentId);
        if (!entry) {
          keptOrphans.push(saved); // preserved verbatim, never silently dropped
          continue;
        }
        try {
          restored.push(await makeRecord(entry, saved, mode));
        } catch (e) {
          keptOrphans.push(saved);
          notes.push(`instance "${saved.id}" could not be restored (${errText(e)}); preserved in storage`);
        }
      }
      if (!doc && registry.size > 0) {
        const entry = registry.list()[0]!;
        const id = `${entry.id}-${nextIdRef.current++}`;
        try {
          restored.push(await makeRecord(entry, { id }, mode));
          activeIdRef.current = id;
        } catch (e) {
          notes.push(`could not create initial ${entry.def.name} instance: ${errText(e)}`);
        }
      }
      setOrphans(keptOrphans);
      setRecords(restored);
      const fallback = restored.find((r) => r.fallbackReason);
      if (fallback) notes.push(`${fallback.id}: ${fallback.fallbackReason}`);
      if (notes.length) setNotice((prev) => [prev, ...notes].filter(Boolean).join(" · "));
      setBooted(true);
    })();
  }, [adapter, makeRecord, registry]);

  // Hash routing: back/forward + deep links.
  useEffect(() => {
    const onHash = () => setRoute(parseRoute(location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Any instance dispatch re-renders lists and persists the new state.
  useEffect(() => {
    const unsubs = records.map((r) => r.instance.subscribe(() => setTick((t) => t + 1)));
    return () => { for (const u of unsubs) u(); };
  }, [records]);

  // Persist on every meaningful change, once booted (never overwrite a
  // stored doc with pre-boot defaults).
  useEffect(() => {
    if (!booted) return;
    const doc: PersistedDoc = {
      version: 1,
      settings,
      hostMode: hostPref,
      instances: [
        ...records.map((r) => ({ componentId: r.componentId, ...seedOf(r.instance) })),
        ...orphans,
      ],
      activeInstanceId: activeIdRef.current,
      nextId: nextIdRef.current,
    };
    const saveError = adapter.save(doc);
    if (saveError) setNotice(saveError);
  }, [adapter, booted, hostPref, orphans, records, settings, tick]);

  // Context menu dismissal.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(null); };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const mintId = useCallback((componentId: string): string => {
    let id = `${componentId}-${nextIdRef.current++}`;
    while (recordsRef.current.some((r) => r.id === id) || orphans.some((o) => o.id === id))
      id = `${componentId}-${nextIdRef.current++}`;
    return id;
  }, [orphans]);

  const createInstance = useCallback(async (entry: RegistryEntry, seed: InstanceSeed = {}) => {
    try {
      const record = await makeRecord(entry, { ...seed, id: seed.id ?? mintId(entry.id) }, hostPref);
      setRecords((prev) => [...prev, record]);
      navigate({ kind: "instance", instanceId: record.id });
      setNotice(record.fallbackReason ? `${record.id}: ${record.fallbackReason}` : null);
    } catch (e) {
      setNotice(`create ${entry.def.name} instance failed: ${errText(e)}`);
    }
  }, [hostPref, makeRecord, mintId, navigate]);

  const duplicateInstance = useCallback(async (record: InstanceRecord) => {
    const entry = registry.get(record.componentId);
    const seed = seedOf(record.instance);
    const props = { ...(seed.props as Record<string, unknown>) };
    if (typeof props.label === "string") props.label = `${props.label} copy`;
    // Duplicate = same props/params, fresh state + empty event log.
    await createInstance(entry, { props, params: seed.params });
  }, [createInstance, registry]);

  const removeInstance = useCallback((record: InstanceRecord) => {
    setRecords((prev) => prev.filter((r) => r.id !== record.id));
    if (activeIdRef.current === record.id) activeIdRef.current = null;
    if (route.kind === "instance" && route.instanceId === record.id) navigate({ kind: "home" });
    setTick((t) => t + 1);
  }, [navigate, route]);

  const moveInstance = useCallback((record: InstanceRecord, dir: -1 | 1) => {
    setRecords((prev) => {
      const i = prev.findIndex((r) => r.id === record.id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= prev.length) return prev;
      const next = [...prev];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });
  }, []);

  const switchHost = useCallback(async (mode: HostMode) => {
    setSwitching(true);
    try {
      const next: InstanceRecord[] = [];
      for (const record of recordsRef.current) {
        const entry = registry.get(record.componentId);
        next.push(await makeRecord(entry, seedOf(record.instance), mode, true));
      }
      setHostPref(mode);
      setRecords(next);
      const fallback = next.find((r) => r.fallbackReason);
      setNotice(fallback ? `${fallback.id}: ${fallback.fallbackReason}` : null);
    } catch (e) {
      setNotice(`host switch failed: ${errText(e)}`);
    } finally {
      setSwitching(false);
    }
  }, [makeRecord, registry]);

  /** Schema-validated param/prop edit. Invalid values are rejected with
   *  the schema error shown, never stored. Prop edits before the first
   *  dispatch re-derive initial state (so e.g. Counter `initial` is
   *  live, not a dead setting); afterwards they apply to duplicates. */
  const editInstanceField = useCallback((
    record: InstanceRecord, bag: "params" | "props", field: string, value: unknown,
  ) => {
    const entry = registry.get(record.componentId);
    try {
      const schema = (bag === "params" ? entry.def.params : entry.def.props) as Schema<unknown>;
      const next = validate(schema, { ...(record.instance[bag] as Record<string, unknown>), [field]: value });
      record.instance[bag] = next;
      if (bag === "props" && record.instance.events.length === 0) {
        record.instance.state = validate(
          entry.def.state as Schema<unknown>,
          entry.def.initial(record.instance.props, record.instance.params),
        );
      }
      setNotice(record.fallbackReason ? `${record.id}: ${record.fallbackReason}` : null);
      setTick((t) => t + 1); // core notifies on dispatch, not param mutation
    } catch (e) {
      setNotice(errText(e));
    }
  }, [registry]);

  const resetAll = useCallback(async () => {
    const clearError = adapter.clear();
    hostCache.current.clear();
    nextIdRef.current = 1;
    activeIdRef.current = null;
    setOrphans([]);
    setSettings(DEFAULT_SETTINGS);
    setHostPref("wasm");
    setConfirmReset(false);
    const first = registry.list()[0];
    if (first) {
      const id = `${first.id}-${nextIdRef.current++}`;
      const record = await makeRecord(first, { id }, "wasm", true);
      activeIdRef.current = id;
      setRecords([record]);
    } else {
      setRecords([]);
    }
    navigate({ kind: "home" });
    setNotice(clearError ?? "saved GUI data reset");
  }, [adapter, makeRecord, navigate, registry]);

  const updateSettings = useCallback((patch: Partial<GuiSettings>) => {
    setSettings((prev) => sanitizeSettings({ ...prev, ...patch }));
  }, []);

  const selected = route.kind === "instance"
    ? records.find((r) => r.id === route.instanceId)
    : undefined;
  const accentSource = selected ?? records[0];
  const accentRaw = (accentSource?.instance.params as Record<string, unknown> | undefined)?.accent;
  const accent = typeof accentRaw === "string" && HEX.test(accentRaw) ? accentRaw : "#a3a3a3";

  const shellStyle = {
    "--accent": accent,
    "--radius": `${settings.radius}px`,
    "--pad": settings.density === "compact" ? "10px" : "18px",
    "--count-size": `${settings.fontScale}rem`,
    "--icon-s": `${settings.iconS}px`,
    "--icon-m": `${settings.iconM}px`,
    "--icon-l": `${settings.iconL}px`,
    "--sidebar-width": `${settings.sidebarWidth}px`,
  } as CSSProperties;

  if (!booted) {
    return (
      <main className="shell" style={shellStyle}>
        <p className="muted" role="status">Loading registry (WASM host first)…</p>
      </main>
    );
  }

  const menuRecord = menu ? records.find((r) => r.id === menu.recordId) : undefined;

  return (
    <main className="shell" style={shellStyle}>
      <header className="row spread">
        <h1><Icon name="grid" size="l" /> slop SDK</h1>
        <span className="row">
          <span className="badge" title="Registered components / live instances">
            registry: {registry.size} component{registry.size === 1 ? "" : "s"} · {records.length} instance{records.length === 1 ? "" : "s"}
          </span>
          <span className="badge" title="Named persistence adapter">
            persistence: {adapter.name}
          </span>
          {selected && (
            <span className="badge" data-host={selected.mode} title="Function host executing action logic">
              {hostBadge(selected)}
            </span>
          )}
        </span>
      </header>

      {notice && <p className="error" role="alert">{notice}</p>}

      <div className="layout">
        <aside className="sidebar card" aria-label="Registry">
          <h2>Components</h2>
          {registry.size === 0 && <p className="muted">No components registered.</p>}
          <ul className="nav-list">
            {registry.list().map((entry) => (
              <li key={entry.id} className="row spread">
                <button type="button" className="nav-link"
                  aria-current={route.kind === "component" && route.componentId === entry.id}
                  onClick={() => navigate({ kind: "component", componentId: entry.id })}>
                  <Icon name="box" size="m" /> {entry.def.name}
                  <span className="muted"> ({records.filter((r) => r.componentId === entry.id).length})</span>
                </button>
                <button type="button" className="iconbtn" title={`New ${entry.def.name} instance`}
                  aria-label={`new ${entry.def.name} instance`}
                  onClick={() => void createInstance(entry)}>
                  <Icon name="plus" size="m" />
                </button>
              </li>
            ))}
          </ul>

          <h2>Instances</h2>
          {records.length === 0 && <p className="muted">No instances. Create one above.</p>}
          <ul className="nav-list">
            {records.map((record) => (
              <li key={record.id}
                className={`instance-item${dropId === record.id ? " drop-target" : ""}`}
                draggable
                onDragStart={(e) => {
                  setDragId(record.id);
                  e.dataTransfer?.setData("text/plain", record.id);
                }}
                onDragOver={(e) => { e.preventDefault(); setDropId(record.id); }}
                onDragLeave={() => setDropId((d) => (d === record.id ? null : d))}
                onDrop={(e) => {
                  e.preventDefault();
                  const dragged = dragId ?? e.dataTransfer?.getData("text/plain");
                  if (dragged) setRecords((prev) => reorderById(prev, (r) => r.id, dragged, record.id));
                  setDragId(null);
                  setDropId(null);
                }}
                onDragEnd={() => { setDragId(null); setDropId(null); }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ recordId: record.id, x: e.clientX, y: e.clientY });
                }}>
                <span className="grip" title="Drag to reorder (persisted)"><Icon name="grip" size="s" /></span>
                <button type="button" className="nav-link instance-link"
                  aria-current={route.kind === "instance" && route.instanceId === record.id}
                  title={`${record.id} · ${hostBadge(record)} · right-click for menu`}
                  onClick={() => navigate({ kind: "instance", instanceId: record.id })}>
                  {recordLabel(record)}
                  <span className="muted"> {record.id} · {JSON.stringify(record.instance.state)}</span>
                </button>
              </li>
            ))}
          </ul>

          {orphans.length > 0 && (
            <>
              <h2>Unavailable</h2>
              <ul className="nav-list">
                {orphans.map((o) => (
                  <li key={o.id} className="row spread">
                    <span className="muted" title="Component not registered; preserved verbatim in storage">
                      {o.id} ({o.componentId})
                    </span>
                    <button type="button" className="iconbtn"
                      aria-label={`remove unavailable instance ${o.id}`}
                      title="Remove preserved instance from storage"
                      onClick={() => setOrphans((prev) => prev.filter((x) => x.id !== o.id))}>
                      <Icon name="trash" size="s" />
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="muted hint">Drag instances to reorder · right-click for menu · order persists via {adapter.name}.</p>
        </aside>

        <div className="sidebar-divider" role="separator" aria-orientation="vertical"
          aria-label="Resize sidebar (drag)" title="Drag to resize sidebar (persisted)"
          onPointerDown={(e) => {
            const startX = e.clientX;
            const startWidth = settings.sidebarWidth;
            const onMove = (ev: PointerEvent) =>
              updateSettings({ sidebarWidth: startWidth + (ev.clientX - startX) });
            const onUp = () => {
              window.removeEventListener("pointermove", onMove);
              window.removeEventListener("pointerup", onUp);
            };
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
          }} />

        <div className="content">
          {route.kind === "home" && (
            <HomeView registry={registry} records={records}
              onCreate={(entry) => void createInstance(entry)}
              onOpen={(r) => navigate({ kind: "instance", instanceId: r.id })}
              onComponent={(id) => navigate({ kind: "component", componentId: id })} />
          )}
          {route.kind === "component" && (() => {
            const entry = registry.find(route.componentId);
            if (!entry) {
              return (
                <section className="card">
                  <h2>Unknown component</h2>
                  <p className="muted">No component "{route.componentId}" in the registry
                    (known: {registry.ids().join(", ") || "none"}).</p>
                  <button type="button" onClick={() => navigate({ kind: "home" })}>Registry home</button>
                </section>
              );
            }
            return (
              <section className="card" aria-label={`${entry.def.name} instances`}>
                <div className="row spread">
                  <h2><Icon name="box" size="m" /> {entry.def.name}</h2>
                  <button type="button" onClick={() => void createInstance(entry)}>
                    <Icon name="plus" size="s" /> new instance
                  </button>
                </div>
                {entry.def.description && <p className="muted">{entry.def.description}</p>}
                <p className="muted">
                  actions: {Object.keys(entry.def.actions).join(", ") || "none"} ·
                  wasm: {entry.loadWasm ? (entry.wasmName ?? "registered") : "none (named ts-fallback)"}
                </p>
                <InstanceCards records={records.filter((r) => r.componentId === entry.id)}
                  onOpen={(r) => navigate({ kind: "instance", instanceId: r.id })} />
              </section>
            );
          })()}
          {route.kind === "instance" && (selected ? (
            <InstanceDetail key={selected.id} record={selected} entry={registry.get(selected.componentId)}
              settings={settings} onEdit={editInstanceField}
              onError={setNotice}
              onDuplicate={() => void duplicateInstance(selected)}
              onRemove={() => removeInstance(selected)} />
          ) : (
            <section className="card">
              <h2>Unknown instance</h2>
              <p className="muted">No instance "{route.instanceId}" (known: {records.map((r) => r.id).join(", ") || "none"}).</p>
              <button type="button" onClick={() => navigate({ kind: "home" })}>Registry home</button>
            </section>
          ))}
          {route.kind === "unknown" && (
            <section className="card">
              <h2>Unknown route</h2>
              <p className="muted"><code>{route.raw}</code> is not a registry route (#/, #/c/&lt;component&gt;, #/i/&lt;instance&gt;).</p>
              <button type="button" onClick={() => navigate({ kind: "home" })}>Registry home</button>
            </section>
          )}

          <section className="card" aria-label="Settings">
            <h2><Icon name="sliders" size="m" /> Settings <span className="muted">(persisted via {adapter.name})</span></h2>
            <div className="grid">
              <label className="field">host
                <select aria-label="host" value={hostPref} disabled={switching}
                  onChange={(e) => void switchHost(e.target.value as HostMode)}>
                  <option value="wasm">wasm — Rust dispatch (primary)</option>
                  <option value="ts-fallback">ts-fallback — named TS fallback</option>
                </select>
              </label>
              <label className="field">density
                <select aria-label="density" value={settings.density}
                  onChange={(e) => updateSettings({ density: e.target.value as GuiSettings["density"] })}>
                  <option value="compact">compact</option>
                  <option value="comfortable">comfortable</option>
                </select>
              </label>
              <label className="field">count size ({settings.fontScale}rem)
                <input type="range" aria-label="count size" min={1.5} max={5} step={0.25} value={settings.fontScale}
                  onChange={(e) => updateSettings({ fontScale: Number(e.target.value) })} />
              </label>
              <label className="field">corner radius ({settings.radius}px)
                <input type="range" aria-label="corner radius" min={0} max={24} step={1} value={settings.radius}
                  onChange={(e) => updateSettings({ radius: Number(e.target.value) })} />
              </label>
              <label className="field">sidebar width ({settings.sidebarWidth}px)
                <input type="range" aria-label="sidebar width" min={180} max={440} step={4} value={settings.sidebarWidth}
                  onChange={(e) => updateSettings({ sidebarWidth: Number(e.target.value) })} />
              </label>
              <label className="field">icon size S ({settings.iconS}px)
                <input type="range" aria-label="icon size S" min={10} max={20} step={1} value={settings.iconS}
                  onChange={(e) => updateSettings({ iconS: Number(e.target.value) })} />
              </label>
              <label className="field">icon size M ({settings.iconM}px)
                <input type="range" aria-label="icon size M" min={12} max={28} step={1} value={settings.iconM}
                  onChange={(e) => updateSettings({ iconM: Number(e.target.value) })} />
              </label>
              <label className="field">icon size L ({settings.iconL}px)
                <input type="range" aria-label="icon size L" min={16} max={40} step={1} value={settings.iconL}
                  onChange={(e) => updateSettings({ iconL: Number(e.target.value) })} />
              </label>
              <label className="field check">
                <input type="checkbox" aria-label="show event log" checked={settings.showEvents}
                  onChange={(e) => updateSettings({ showEvents: e.target.checked })} />
                show event log
              </label>
              <label className="field check">
                <input type="checkbox" aria-label="show snapshot JSON" checked={settings.showSnapshot}
                  onChange={(e) => updateSettings({ showSnapshot: e.target.checked })} />
                show snapshot JSON
              </label>
            </div>
            <div className="row settings-foot">
              {confirmReset ? (
                <>
                  <span className="muted">Reset saved settings + instances?</span>
                  <button type="button" onClick={() => void resetAll()}>confirm reset</button>
                  <button type="button" onClick={() => setConfirmReset(false)}>cancel</button>
                </>
              ) : (
                <button type="button" onClick={() => setConfirmReset(true)}>
                  <Icon name="trash" size="s" /> reset saved data
                </button>
              )}
            </div>
          </section>
        </div>
      </div>

      {menu && menuRecord && (
        <div className="context-menu" role="menu" aria-label={`Instance ${menuRecord.id} menu`}
          style={{ left: menu.x, top: menu.y }}>
          <button type="button" role="menuitem"
            onClick={() => navigate({ kind: "instance", instanceId: menuRecord.id })}>
            <Icon name="open" size="s" /> Open
          </button>
          <button type="button" role="menuitem" title="Same props/params, fresh state"
            onClick={() => void duplicateInstance(menuRecord)}>
            <Icon name="copy" size="s" /> Duplicate
          </button>
          <button type="button" role="menuitem"
            onClick={() => moveInstance(menuRecord, -1)}>
            <Icon name="up" size="s" /> Move up
          </button>
          <button type="button" role="menuitem"
            onClick={() => moveInstance(menuRecord, 1)}>
            <Icon name="down" size="s" /> Move down
          </button>
          <button type="button" role="menuitem"
            onClick={() => {
              const routeText = formatRoute({ kind: "instance", instanceId: menuRecord.id });
              const url = typeof location !== "undefined" ? `${location.origin}${location.pathname}${routeText}` : routeText;
              const clip = (navigator as { clipboard?: { writeText(t: string): Promise<void> } }).clipboard;
              if (clip) void clip.writeText(url).then(
                () => setNotice(`route copied: ${routeText}`),
                () => setNotice(`route: ${routeText}`),
              );
              else setNotice(`route: ${routeText}`);
            }}>
            <Icon name="copy" size="s" /> Copy route
          </button>
          <button type="button" role="menuitem" className="danger"
            onClick={() => removeInstance(menuRecord)}>
            <Icon name="trash" size="s" /> Remove
          </button>
        </div>
      )}
    </main>
  );
}

function InstanceCards(props: { records: InstanceRecord[]; onOpen: (r: InstanceRecord) => void }) {
  if (props.records.length === 0) return <p className="muted">No instances yet.</p>;
  return (
    <div className="grid">
      {props.records.map((r) => (
        <button key={r.id} type="button" className="instance-card" onClick={() => props.onOpen(r)}>
          <strong>{recordLabel(r)}</strong>
          <span className="muted">{r.id} · {r.instance.def.name}</span>
          <code>{JSON.stringify(r.instance.state)}</code>
          <span className="badge" data-host={r.mode}>{hostBadge(r)}</span>
        </button>
      ))}
    </div>
  );
}

function HomeView(props: {
  registry: ComponentRegistry;
  records: InstanceRecord[];
  onCreate: (entry: RegistryEntry) => void;
  onOpen: (r: InstanceRecord) => void;
  onComponent: (id: string) => void;
}) {
  return (
    <>
      <section className="card" aria-label="Components">
        <h2>Registry</h2>
        {props.registry.size === 0 && <p className="muted">No components registered.</p>}
        <div className="grid">
          {props.registry.list().map((entry) => (
            <div key={entry.id} className="instance-card">
              <strong><Icon name="box" size="m" /> {entry.def.name}</strong>
              {entry.def.description && <span className="muted">{entry.def.description}</span>}
              <span className="muted">
                {props.records.filter((r) => r.componentId === entry.id).length} instance(s) ·
                wasm: {entry.loadWasm ? (entry.wasmName ?? "registered") : "none (named ts-fallback)"}
              </span>
              <span className="row">
                <button type="button" onClick={() => props.onCreate(entry)}>
                  <Icon name="plus" size="s" /> new instance
                </button>
                <button type="button" onClick={() => props.onComponent(entry.id)}>view</button>
              </span>
            </div>
          ))}
        </div>
      </section>
      <section className="card" aria-label="All instances">
        <h2>Instances</h2>
        <InstanceCards records={props.records} onOpen={props.onOpen} />
      </section>
    </>
  );
}

function InstanceDetail(props: {
  record: InstanceRecord;
  entry: RegistryEntry;
  settings: GuiSettings;
  onEdit: (record: InstanceRecord, bag: "params" | "props", field: string, value: unknown) => void;
  onError: (message: string | null) => void;
  onDuplicate: () => void;
  onRemove: () => void;
}) {
  const { record, entry, settings } = props;
  const instance = record.instance;
  const version = useInstanceVersion(instance);
  const run = (p: Promise<unknown>) => {
    p.then(() => props.onError(record.fallbackReason ? `${record.id}: ${record.fallbackReason}` : null))
      .catch((e) => props.onError(errText(e)));
  };
  return (
    <>
      <section className="card" aria-label={`${entry.def.name} instance ${record.id}`}>
        <div className="row spread">
          <h2>{recordLabel(record)} <span className="muted">{record.id} · {entry.def.name}</span></h2>
          <span className="row">
            <span className="badge" data-host={record.mode} title="Function host executing action logic">
              {hostBadge(record)}
            </span>
            <button type="button" title="Same props/params, fresh state" onClick={props.onDuplicate}>
              <Icon name="copy" size="s" /> duplicate
            </button>
            <button type="button" className="danger" onClick={props.onRemove}>
              <Icon name="trash" size="s" /> remove
            </button>
          </span>
        </div>
        {record.fallbackReason && <p className="muted">{record.fallbackReason}</p>}
        {!entry.loadWasm && !record.fallbackReason && (
          <p className="muted">wasm-unavailable: no WASM artifact registered for {entry.def.name}; ts-fallback is its only host</p>
        )}
        {/* The component's own TSX view (VNode tree) rendered by React;
            its buttons dispatch through the v2 store. */}
        <div className="vnode-view" aria-live="polite">{vnodeToReact(instance.view())}</div>
        <p className="muted">
          state <code>{JSON.stringify(instance.state)}</code> · store v{version} · {instance.events.length} events
        </p>
        <ActionPanel record={record} entry={entry} run={run} onError={props.onError} />
      </section>

      <section className="card" aria-label="Instance params and props">
        <h2>Params &amp; props <span className="muted">(schema-validated, persisted)</span></h2>
        <div className="grid">
          {objectFields(entry.def.params as Schema<unknown>).map(([field, schema]) => (
            <SchemaField key={`param-${field}`} name={field} schema={schema}
              value={(instance.params as Record<string, unknown>)[field]}
              onChange={(v) => props.onEdit(record, "params", field, v)}
              onError={props.onError} />
          ))}
          {objectFields(entry.def.props as Schema<unknown>).map(([field, schema]) => (
            <SchemaField key={`prop-${field}`} name={field} schema={schema}
              value={(instance.props as Record<string, unknown>)[field]}
              onChange={(v) => props.onEdit(record, "props", field, v)}
              onError={props.onError} />
          ))}
        </div>
        <p className="muted hint">
          Prop edits re-derive initial state until the first dispatch; after that they apply to duplicates.
        </p>
      </section>

      {settings.showEvents && (
        <section className="card" aria-label="Event log">
          <h2>Events</h2>
          {instance.events.length === 0
            ? <p className="muted">No dispatches yet.</p>
            : (
              <ol className="events">
                {instance.events.map((ev) => (
                  <li key={ev.seq}>
                    <code>#{ev.seq} {ev.action}({JSON.stringify(ev.input)}) → {JSON.stringify(ev.result)}</code>
                  </li>
                ))}
              </ol>
            )}
        </section>
      )}

      {settings.showSnapshot && (
        <section className="card" aria-label="Snapshot">
          <h2>Snapshot</h2>
          <pre>{JSON.stringify(instance.snapshot(), null, 2)}</pre>
        </section>
      )}
    </>
  );
}

/** Generic action dispatch: inputs derived from each action's input
 *  schema, no per-component hand wiring. */
function ActionPanel(props: {
  record: InstanceRecord;
  entry: RegistryEntry;
  run: (p: Promise<unknown>) => void;
  onError: (message: string | null) => void;
}) {
  const actions = Object.entries(props.entry.def.actions) as [string, ActionDef][];
  if (actions.length === 0) return null;
  return (
    <div className="actions" aria-label="Actions">
      {actions.map(([name, action]) => (
        <ActionRow key={`${props.record.id}:${name}`} name={name}
          description={action.description}
          fields={objectFields(action.input as Schema<unknown>)}
          onDispatch={(input) => props.run(props.record.instance.dispatch(name, input))}
          onError={props.onError} />
      ))}
    </div>
  );
}

function ActionRow(props: {
  name: string;
  description?: string;
  fields: [string, Schema<unknown>][];
  onDispatch: (input: Record<string, unknown>) => void;
  onError: (message: string | null) => void;
}) {
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    Object.fromEntries(props.fields.map(([field, schema]) => {
      const s = unwrap(schema);
      return [field, s.default ?? (s.kind === "boolean" ? false : s.kind === "enum" ? (s.values?.[0] ?? "") : "")];
    })));
  return (
    <div className="row action-row">
      <button type="button" aria-label={`dispatch ${props.name}`}
        title={props.description ?? props.name}
        onClick={() => props.onDispatch(values)}>
        {props.name}
      </button>
      {props.fields.map(([field, schema]) => (
        <SchemaField key={field} name={field} schema={schema} value={values[field]}
          onChange={(v) => setValues((prev) => ({ ...prev, [field]: v }))}
          onError={props.onError} />
      ))}
      {props.description && <span className="muted">{props.description}</span>}
    </div>
  );
}

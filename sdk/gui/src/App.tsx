import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { validate } from "../../src/v2/schema.ts";
import { Counter } from "../../examples/counter-v2/Counter.tsx";
// Committed Rust artifact (sdk/examples/counter-v2/counter.wasm),
// emitted by Vite as a static asset and fetched at boot.
import wasmUrl from "../../examples/counter-v2/counter.wasm?url";
import { createCounter, type Booted, type CounterInstance, type HostMode } from "./host.ts";
import { vnodeToReact } from "./renderer.ts";
import { useInstanceVersion } from "./useInstance.ts";

let wasmBytes: Promise<ArrayBuffer> | null = null;
function loadWasm(): Promise<ArrayBuffer> {
  wasmBytes ??= fetch(wasmUrl).then(async (r) => {
    if (!r.ok) throw new Error(`fetch counter.wasm: HTTP ${r.status}`);
    return r.arrayBuffer();
  });
  return wasmBytes;
}

type Density = "compact" | "comfortable";

interface GuiSettings {
  density: Density;
  fontScale: number; // rem multiplier for the count readout
  radius: number; // px, card/button corner radius
  showEvents: boolean;
  showSnapshot: boolean;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function App() {
  const [booted, setBooted] = useState<Booted | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [settings, setSettings] = useState<GuiSettings>({
    density: "comfortable",
    fontScale: 3,
    radius: 10,
    showEvents: true,
    showSnapshot: false,
  });
  const [customAmount, setCustomAmount] = useState(5);
  // Params/props live on the instance (the store); this tick only
  // re-renders after a GUI-side param edit, since core notifies on
  // dispatch, not on param mutation. Dispatches notify via the store.
  const [, setParamTick] = useState(0);
  const bootedRef = useRef<Booted | null>(null);
  bootedRef.current = booted;

  useEffect(() => {
    let live = true;
    // WASM (real Rust dispatch) first; named ts-fallback if it fails.
    createCounter("wasm", loadWasm).then((b) => { if (live) setBooted(b); });
    return () => { live = false; };
  }, []);

  const switchHost = useCallback(async (mode: HostMode) => {
    const current = bootedRef.current;
    if (!current || current.mode === mode) return;
    setSwitching(true);
    try {
      const next = await createCounter(mode, loadWasm, current.instance);
      setBooted(next);
      setError(next.fallbackReason);
    } finally {
      setSwitching(false);
    }
  }, []);

  if (!booted) {
    return (
      <main className="shell">
        <p className="muted" role="status">Loading counter.wasm (Rust host)…</p>
      </main>
    );
  }
  return (
    <CounterGui
      booted={booted}
      error={error}
      setError={setError}
      switching={switching}
      onSwitchHost={switchHost}
      settings={settings}
      setSettings={setSettings}
      customAmount={customAmount}
      setCustomAmount={setCustomAmount}
      bumpParams={() => setParamTick((t) => t + 1)}
    />
  );
}

function CounterGui(props: {
  booted: Booted;
  error: string | null;
  setError: (e: string | null) => void;
  switching: boolean;
  onSwitchHost: (mode: HostMode) => void;
  settings: GuiSettings;
  setSettings: (s: GuiSettings) => void;
  customAmount: number;
  setCustomAmount: (n: number) => void;
  bumpParams: () => void;
}) {
  const { booted, settings, setSettings } = props;
  const instance: CounterInstance = booted.instance;
  // Real React subscription to the v2 store: every committed dispatch
  // bumps instance.version and re-renders this tree.
  const version = useInstanceVersion(instance);
  const { params, props: cprops, state } = instance;

  const run = (p: Promise<unknown>) => {
    p.then(() => props.setError(booted.fallbackReason)).catch((e) => props.setError(errText(e)));
  };

  // Adjustable params: validated against the component's own schema,
  // written to the instance, consumed by the view/dispatch below.
  // An invalid value is rejected with the schema error, never stored.
  const setParam = (patch: Partial<typeof params>) => {
    try {
      instance.params = validate(Counter.params, { ...instance.params, ...patch });
      props.setError(booted.fallbackReason);
      props.bumpParams();
    } catch (e) {
      props.setError(errText(e));
    }
  };
  const setLabel = (label: string) => {
    try {
      instance.props = validate(Counter.props, { ...instance.props, label });
      props.bumpParams();
    } catch (e) {
      props.setError(errText(e));
    }
  };

  const shellStyle = {
    "--accent": params.accent,
    "--radius": `${settings.radius}px`,
    "--pad": settings.density === "compact" ? "10px" : "18px",
    "--count-size": `${settings.fontScale}rem`,
  } as CSSProperties;

  return (
    <main className="shell" style={shellStyle}>
      <header className="row spread">
        <h1>slop SDK · Counter</h1>
        <span className="badge" data-host={booted.mode} title="Function host executing action logic">
          {booted.mode === "wasm" ? "host: wasm (Rust)" : "host: ts-fallback (named fallback)"}
        </span>
      </header>

      {props.error && (
        <p className="error" role="alert">{props.error}</p>
      )}

      <section className="card" aria-label="Counter">
        {/* The component's own TSX view (VNode tree) rendered by React.
            Its + / reset buttons dispatch through the v2 store. */}
        <div className="vnode-view" aria-live="polite">{vnodeToReact(instance.view())}</div>
        <div className="row">
          <button type="button" onClick={() => run(instance.dispatch("add", { amount: -params.step }))}>
            −{params.step}
          </button>
          <label className="field inline">
            amount
            <input
              type="number"
              value={props.customAmount}
              onChange={(e) => props.setCustomAmount(Number(e.target.value))}
            />
          </label>
          <button
            type="button"
            onClick={() => run(instance.dispatch("add", { amount: props.customAmount }))}
          >
            add
          </button>
          <span className="muted">count {state.count} · store v{version} · {instance.events.length} events</span>
        </div>
      </section>

      <section className="card" aria-label="Settings">
        <h2>Settings</h2>
        <div className="grid">
          <label className="field">
            step (param)
            <input
              type="number" min={1} max={100} value={params.step}
              onChange={(e) => setParam({ step: Number(e.target.value) })}
            />
          </label>
          <label className="field">
            accent (param)
            <span className="row">
              <input
                type="color" value={params.accent}
                onChange={(e) => setParam({ accent: e.target.value })}
              />
              <code>{params.accent}</code>
            </span>
          </label>
          <label className="field">
            label (prop)
            <input type="text" value={cprops.label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label className="field">
            host
            <select
              value={booted.mode} disabled={props.switching}
              onChange={(e) => props.onSwitchHost(e.target.value as HostMode)}
            >
              <option value="wasm">wasm — Rust dispatch</option>
              <option value="ts-fallback">ts-fallback — named TS fallback</option>
            </select>
          </label>
          <label className="field">
            density
            <select
              value={settings.density}
              onChange={(e) => setSettings({ ...settings, density: e.target.value as Density })}
            >
              <option value="compact">compact</option>
              <option value="comfortable">comfortable</option>
            </select>
          </label>
          <label className="field">
            count size ({settings.fontScale}rem)
            <input
              type="range" min={1.5} max={5} step={0.25} value={settings.fontScale}
              onChange={(e) => setSettings({ ...settings, fontScale: Number(e.target.value) })}
            />
          </label>
          <label className="field">
            corner radius ({settings.radius}px)
            <input
              type="range" min={0} max={24} step={1} value={settings.radius}
              onChange={(e) => setSettings({ ...settings, radius: Number(e.target.value) })}
            />
          </label>
          <label className="field check">
            <input
              type="checkbox" checked={settings.showEvents}
              onChange={(e) => setSettings({ ...settings, showEvents: e.target.checked })}
            />
            show event log
          </label>
          <label className="field check">
            <input
              type="checkbox" checked={settings.showSnapshot}
              onChange={(e) => setSettings({ ...settings, showSnapshot: e.target.checked })}
            />
            show snapshot JSON
          </label>
        </div>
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
    </main>
  );
}

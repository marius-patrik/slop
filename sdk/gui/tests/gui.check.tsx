// GUI tests. Named *.check.tsx (not *.test.tsx) on purpose: the repo
// root `bun test` discovers **/*.test.* across the tree, and this
// package's deps (react, happy-dom) are installed locally in sdk/gui.
// Run via `bun run test` here after `bun install`; root suite stays
// green on a fresh clone without gui deps.
import { test, expect, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { createElement, act } from "react";
import { parseStyle, reactProps, vnodeToReact } from "../src/renderer.ts";
import { createCounter, instantiate, resolveHost } from "../src/host.ts";
import { ComponentRegistry, formatRoute, parseRoute, reorderById } from "../src/registry.ts";
import {
  createSettingsAdapter, LocalStorageSettingsAdapter, sanitizeSettings,
  STORAGE_KEY, type PersistedDoc, type StorageLike,
} from "../src/settings.ts";
import { validate } from "../../src/v2/schema.ts";
import { defineComponent, s } from "../../src/v2/core.ts";
import { Counter } from "../../examples/counter-v2/Counter.tsx";

const wasmBytes = readFileSync(new URL("../../examples/counter-v2/counter.wasm", import.meta.url));
const loadWasm = async () => wasmBytes;

// A second, unrelated component with NO WASM artifact: proves the GUI is
// registry-driven (routing/editors/actions/fallback), not Counter-wired.
const Greeter = defineComponent({
  name: "Greeter",
  description: "Greets by name.",
  props: s.object({ label: s.string({ default: "Greeter" }) }),
  params: s.object({ exclaim: s.boolean({ default: false }) }),
  state: s.object({ greeting: s.string() }),
  initial: () => ({ greeting: "—" }),
  actions: {
    greet: {
      description: "Greet someone",
      input: s.object({ name: s.string({ default: "world" }) }),
      rust: "greeter_greet",
      args: { name: { from: "input", path: "name" }, exclaim: { from: "params", path: "exclaim" } },
      applyTo: "greeting",
      returns: s.string(),
      ts: ({ name, exclaim }) => `hello ${name as string}${exclaim ? "!" : ""}`,
    },
  },
  view: ({ props, state }) => ({
    tag: "section", props: { class: "greeter" },
    children: [
      { tag: "h2", props: {}, children: [props.label] },
      { tag: "output", props: {}, children: [state.greeting] },
    ],
  }),
});

function makeRegistry() {
  return new ComponentRegistry()
    .register({ id: "counter", def: Counter, loadWasm, wasmName: "counter.wasm (Rust)" })
    .register({ id: "greeter", def: Greeter });
}

class FakeStorage implements StorageLike {
  map = new Map<string, string>();
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, v); }
  removeItem(k: string) { this.map.delete(k); }
}

// --- DOM globals for react-dom (happy-dom), before importing it ------
let win: InstanceType<typeof Window>;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  win = new Window({ url: "http://localhost/" });
  const g = globalThis as Record<string, unknown>;
  g.window = win;
  g.document = win.document;
  g.navigator = win.navigator;
  g.location = win.location;
  g.localStorage = win.localStorage;
  for (const k of [
    "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "HTMLButtonElement",
    "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "CustomEvent",
    "MutationObserver", "SVGElement", "DocumentFragment", "Text", "Comment",
    "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  ]) {
    if ((win as any)[k] !== undefined) g[k] = (win as any)[k];
  }
  g.IS_REACT_ACT_ENVIRONMENT = true;
  ({ createRoot } = await import("react-dom/client"));
});

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

function mount(node: React.ReactNode) {
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  return {
    container, root,
    // fresh element each render: re-rendering the identical element
    // reference lets React bail out and keeps the stale view closure
    render: async (next: React.ReactNode = node) => { await act(async () => root.render(next)); await flush(); },
    unmount: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

/** Boot/host resolution is async (WASM instantiate); poll instead of
 *  assuming one flush is enough. */
async function waitFor(pred: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await flush();
  }
  throw new Error(`waitFor timed out: ${label}`);
}

const click = async (el: unknown) => {
  await act(async () => { (el as { click(): void }).click(); });
  await flush();
};

function setValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof win.HTMLSelectElement ? win.HTMLSelectElement.prototype : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value); else (el as any).value = value;
  el.dispatchEvent(new win.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }) as unknown as Event);
}

const byLabel = (c: Element, label: string) => c.querySelector(`[aria-label="${label}"]`);
const buttonWith = (c: Element, text: string) =>
  [...c.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
const instanceLinks = (c: Element) => [...c.querySelectorAll(".instance-link")];

// --- renderer unit -----------------------------------------------------

test("renderer: style string, class, handlers, fail-closed props", () => {
  expect(parseStyle("--accent:#a3a3a3;color:red; margin-top: 4px")).toEqual({
    "--accent": "#a3a3a3", color: "red", marginTop: "4px",
  } as any);
  const onClick = () => {};
  expect(reactProps({ class: "counter", style: "--accent:#fff", onClick, "data-action": "increment" }))
    .toEqual({ className: "counter", style: { "--accent": "#fff" }, onClick, "data-action": "increment" });
  // string handlers and javascript: URLs never become live code
  expect(reactProps({ onClick: "evil()", href: "javascript:evil()" })).toEqual({});
  expect(() => vnodeToReact({ tag: "bad tag!", props: {}, children: [] })).toThrow("invalid tag");
  const frag = vnodeToReact({ tag: "", props: {}, children: ["hi"] }) as any;
  expect(frag.props.children).toBe("hi");
});

// --- registry + routing --------------------------------------------------

test("registry: register/list/duplicate/unknown fail-closed, routes, reorder", () => {
  const reg = makeRegistry();
  expect(reg.ids()).toEqual(["counter", "greeter"]);
  expect(reg.get("greeter").def.name).toBe("Greeter");
  expect(() => reg.register({ id: "counter", def: Counter })).toThrow("duplicate");
  expect(() => reg.register({ id: "Bad Id", def: Counter })).toThrow("not a slug");
  expect(() => reg.get("nope")).toThrow('unknown component "nope" (known: counter, greeter)');

  expect(parseRoute("")).toEqual({ kind: "home" });
  expect(parseRoute("#/")).toEqual({ kind: "home" });
  expect(parseRoute("#/c/counter")).toEqual({ kind: "component", componentId: "counter" });
  expect(parseRoute("#/i/counter-2")).toEqual({ kind: "instance", instanceId: "counter-2" });
  expect(parseRoute("#/bogus")).toEqual({ kind: "unknown", raw: "#/bogus" });
  expect(formatRoute({ kind: "instance", instanceId: "a b" })).toBe("#/i/a%20b");
  expect(parseRoute("#/i/a%20b")).toEqual({ kind: "instance", instanceId: "a b" });

  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  expect(reorderById(items, (i) => i.id, "c", "a").map((i) => i.id)).toEqual(["c", "a", "b"]);
  expect(reorderById(items, (i) => i.id, "zz", "a").map((i) => i.id)).toEqual(["a", "b", "c"]);
});

// --- settings persistence adapter ----------------------------------------

test("settings: localStorage roundtrip, corrupt backup, clamping, memory-only fallback", () => {
  const storage = new FakeStorage();
  const adapter = new LocalStorageSettingsAdapter(storage);
  expect(adapter.name).toBe("localStorage");
  expect(adapter.load()).toEqual({ doc: null, error: null });

  const doc: PersistedDoc = {
    version: 1,
    settings: { ...sanitizeSettings({}), density: "compact", iconS: 12 },
    hostMode: "ts-fallback",
    instances: [{ id: "counter-1", componentId: "counter", props: { label: "Hits" }, params: { step: 5 }, state: { count: 6 }, events: [] }],
    activeInstanceId: "counter-1",
    nextId: 2,
  };
  expect(adapter.save(doc)).toBeNull();
  expect(adapter.load().doc).toEqual(doc);

  // corrupt bytes: defaults (doc null) + error + raw backup preserved
  storage.setItem(STORAGE_KEY, "{not json");
  const corrupt = adapter.load();
  expect(corrupt.doc).toBeNull();
  expect(corrupt.error).toContain("corrupt");
  expect(storage.getItem(`${STORAGE_KEY}:corrupt`)).toBe("{not json");

  // invalid instance entries dropped with warnings, valid ones kept
  storage.setItem(STORAGE_KEY, JSON.stringify({
    version: 1, settings: { density: "huge", iconM: 999 }, hostMode: "wasm", nextId: 3,
    instances: [{ id: "x" }, doc.instances[0], doc.instances[0]],
  }));
  const partial = adapter.load();
  expect(partial.doc?.instances.map((i) => i.id)).toEqual(["counter-1"]);
  expect(partial.error).toContain("dropped");
  expect(partial.doc?.settings.density).toBe("comfortable"); // invalid enum -> default
  expect(partial.doc?.settings.iconM).toBe(28); // clamped to token range

  // throwing storage -> named memory-only adapter with reason, not silent
  const throwing: StorageLike = {
    getItem: () => null,
    setItem: () => { throw new Error("quota"); },
    removeItem: () => {},
  };
  const picked = createSettingsAdapter(throwing);
  expect(picked.adapter.name).toBe("memory-only");
  expect(picked.fallbackReason).toContain("quota");
  expect(createSettingsAdapter(null).adapter.name).toBe("memory-only");
  expect(createSettingsAdapter(new FakeStorage()).adapter.name).toBe("localStorage");
});

test("styles: exactly three icon sizes, OLED black", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const tokens = [...css.matchAll(/--icon-([a-z]+)\s*:/g)].map((m) => m[1]);
  expect([...new Set(tokens)].sort()).toEqual(["l", "m", "s"]);
  const classes = [...css.matchAll(/\.icon-([a-z]+)\s*\{/g)].map((m) => m[1]);
  expect([...new Set(classes)].sort()).toEqual(["l", "m", "s"]);
  expect(css).toContain("--bg: #000");
});

// --- host: wasm primary, named fallback, multi-instance ------------------

test("host: wasm (Rust) dispatch, named ts-fallback on wasm failure, preserve on switch", async () => {
  const wasm = await createCounter("wasm", loadWasm);
  expect(wasm.mode).toBe("wasm");
  expect(wasm.fallbackReason).toBeNull();
  await wasm.instance.dispatch("increment", { amount: 3 });
  expect(wasm.instance.state.count).toBe(3);

  const broken = await createCounter("wasm", async () => { throw new Error("no wasm here"); });
  expect(broken.mode).toBe("ts-fallback");
  expect(broken.fallbackReason).toContain("wasm-unavailable: no wasm here");
  await broken.instance.dispatch("increment", { amount: 1 });
  expect(broken.instance.state.count).toBe(1);

  // switching host preserves state + event log
  const switched = await createCounter("ts-fallback", loadWasm, wasm.instance);
  expect(switched.instance.state.count).toBe(3);
  expect(switched.instance.events.map((e) => e.action)).toEqual(["increment"]);
  await switched.instance.dispatch("reset", {});
  expect(switched.instance.state.count).toBe(0);
  expect(switched.instance.events.length).toBe(2);
});

test("host: registry entries resolve independently; multi-instance state is independent", async () => {
  const reg = makeRegistry();
  const defs = reg.list().map((e) => e.def);
  // Greeter has no WASM artifact: named fallback even in wasm mode.
  const greeterHost = await resolveHost(reg.get("greeter"), "wasm", defs);
  expect(greeterHost.mode).toBe("ts-fallback");
  expect(greeterHost.fallbackReason).toContain("no WASM artifact registered for Greeter");
  const greeter = instantiate(reg.get("greeter"), greeterHost.host, { id: "greeter-1" });
  await greeter.dispatch("greet", { name: "Patrik" });
  expect(greeter.state.greeting).toBe("hello Patrik");

  // Two Counter instances on one WASM host: dispatching one leaves the other.
  const counterHost = await resolveHost(reg.get("counter"), "wasm", defs);
  expect(counterHost.mode).toBe("wasm");
  const a = instantiate(reg.get("counter"), counterHost.host, { id: "counter-a", params: { step: 5 } });
  const b = instantiate(reg.get("counter"), counterHost.host, { id: "counter-b" });
  await a.dispatch("increment", { amount: 5 });
  expect(a.state.count).toBe(5);
  expect(b.state.count).toBe(0);
  expect(a.events.length).toBe(1);
  expect(b.events.length).toBe(0);
});

// --- React over the v2 store: useSyncExternalStore + VNode view -------

test("react: VNode view rendered by React, clicks dispatch through wasm store", async () => {
  const { useInstanceVersion } = await import("../src/useInstance.ts");
  const { instance } = await createCounter("wasm", loadWasm);
  function Harness() {
    const version = useInstanceVersion(instance);
    return createElement("div", null,
      vnodeToReact(instance.view()),
      createElement("span", { "data-version": true }, String(version)),
    );
  }
  const { container, render, unmount } = mount(createElement(Harness));
  await render();
  const out = () => container.querySelector("output")?.textContent;
  const ver = () => container.querySelector("[data-version]")?.textContent;
  expect(container.querySelector("h2")?.textContent).toBe("Counter");
  expect(out()).toBe("0");
  expect(ver()).toBe("0");

  await click(container.querySelector('[data-action="increment"]')!);
  expect(out()).toBe("1");
  expect(ver()).toBe("1"); // external-store snapshot moved, React re-rendered

  // adjustable param consumed by the view's dispatch closure
  instance.params = validate(Counter.params, { ...instance.params, step: 5 });
  await render(createElement(Harness));
  await click(container.querySelector('[data-action="increment"]')!);
  expect(out()).toBe("6");

  await click(container.querySelector('[data-action="reset"]')!);
  expect(out()).toBe("0");
  expect(instance.events.map((e) => e.action)).toEqual(["increment", "increment", "reset"]);
  await unmount();
});

// --- full App: registry routing, multi-instance, persistence -------------

test("app: multi-instance + settings persist across remount; context menu duplicate/remove; greeter fallback", async () => {
  win.location.hash = "#/";
  const storage = new FakeStorage();
  const { App } = await import("../src/App.tsx");
  const appEl = () => createElement(App, {
    registry: makeRegistry(),
    adapter: new LocalStorageSettingsAdapter(storage),
  });

  const first = mount(appEl());
  await first.render();
  const c = first.container as unknown as Element;
  await waitFor(() => c.textContent?.includes("persistence:") ?? false, "first boot");
  const out = () => c.querySelector(".vnode-view output")?.textContent;
  expect(c.textContent).toContain("persistence: localStorage");
  expect(c.textContent).toContain("registry: 2 components · 1 instance");

  // open the auto-created counter-1 from the sidebar
  await click(instanceLinks(c)[0]!);
  expect(win.location.hash).toBe("#/i/counter-1");
  expect(c.querySelector(".badge[data-host]")?.textContent).toContain("wasm (Rust)");
  expect(out()).toBe("0");
  await click(c.querySelector('[data-action="increment"]')!);
  expect(out()).toBe("1");

  // step/label/accent/density edits (persisted below)
  await act(async () => setValue(byLabel(c, "step") as unknown as HTMLInputElement, "5"));
  await flush();
  await act(async () => setValue(byLabel(c, "label") as unknown as HTMLInputElement, "Hits"));
  await flush();
  await act(async () => setValue(byLabel(c, "accent") as unknown as HTMLInputElement, "#ff0000"));
  await flush();
  await act(async () => setValue(byLabel(c, "density") as unknown as HTMLSelectElement, "compact"));
  await flush();
  expect(c.querySelector(".vnode-view h2")?.textContent).toBe("Hits");
  await click(c.querySelector('[data-action="increment"]')!);
  expect(out()).toBe("6"); // step 5 consumed

  // invalid step rejected by schema, error shown, count untouched
  await act(async () => setValue(byLabel(c, "step") as unknown as HTMLInputElement, "0"));
  await flush();
  expect(c.querySelector('[role="alert"]')?.textContent).toContain("step");
  expect(out()).toBe("6");
  await act(async () => setValue(byLabel(c, "step") as unknown as HTMLInputElement, "5"));
  await flush();

  // second instance: independent state/params
  await click(byLabel(c, "new Counter instance")!);
  expect(win.location.hash).toBe("#/i/counter-2");
  expect(out()).toBe("0");
  await click(c.querySelector('[data-action="increment"]')!);
  expect(out()).toBe("1"); // default step 1, not counter-1's 5

  // reorder via context menu (drag uses the same reorder path)
  const secondItem = instanceLinks(c)[1]!.closest("li")!;
  await act(async () => {
    secondItem.dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }) as unknown as Event);
  });
  await flush();
  expect(c.querySelector('[role="menu"]')).not.toBeNull();
  await click(buttonWith(c, "Move up")!);
  expect(instanceLinks(c).map((l) => l.textContent)).toEqual([
    expect.stringContaining("counter-2"),
    expect.stringContaining("counter-1"),
  ]);
  await first.unmount();

  // remount on the same storage: instances, order, settings, label,
  // step, accent, count, and events all restored
  const second = mount(appEl());
  await second.render();
  const c2 = second.container as unknown as Element;
  await waitFor(() => c2.textContent?.includes("persistence:") ?? false, "remount boot");
  const out2 = () => c2.querySelector(".vnode-view output")?.textContent;
  expect(win.location.hash).toBe("#/i/counter-2");
  expect(out2()).toBe("1");
  expect(instanceLinks(c2).map((l) => l.textContent)).toEqual([
    expect.stringContaining("counter-2"),
    expect.stringContaining("counter-1"),
  ]);
  await click(instanceLinks(c2)[1]!); // counter-1 (Hits)
  expect(out2()).toBe("6");
  expect(c2.querySelector(".vnode-view h2")?.textContent).toBe("Hits");
  expect((byLabel(c2, "step") as unknown as HTMLInputElement).value).toBe("5");
  expect(c2.textContent).toContain("#ff0000");
  expect((byLabel(c2, "density") as unknown as HTMLSelectElement).value).toBe("compact");
  expect(c2.querySelector(".events")?.textContent).toContain("increment");

  // snapshot toggle + host switch preserves count
  await click(byLabel(c2, "show snapshot JSON")!);
  expect(c2.textContent).toContain('"count": 6');
  await act(async () => setValue(byLabel(c2, "host") as unknown as HTMLSelectElement, "ts-fallback"));
  await flush();
  expect(c2.querySelector(".badge[data-host]")?.textContent).toContain("ts-fallback");
  expect(out2()).toBe("6");
  await click(c2.querySelector('[data-action="reset"]')!);
  expect(out2()).toBe("0");

  // context menu duplicate: same props/params, fresh state, " copy" label
  const hitsItem = instanceLinks(c2)[1]!.closest("li")!;
  await act(async () => {
    hitsItem.dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }) as unknown as Event);
  });
  await flush();
  await click(buttonWith(c2, "Duplicate")!);
  await waitFor(() => c2.querySelector(".vnode-view h2")?.textContent === "Hits copy", "duplicate created");
  expect(out2()).toBe("0");
  expect((byLabel(c2, "step") as unknown as HTMLInputElement).value).toBe("5");

  // context menu remove
  const copyLink = instanceLinks(c2).find((l) => l.textContent?.includes("Hits copy"))!;
  await act(async () => {
    copyLink.closest("li")!.dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }) as unknown as Event);
  });
  await flush();
  await click(buttonWith(c2, "Remove")!);
  expect(instanceLinks(c2).some((l) => l.textContent?.includes("Hits copy"))).toBe(false);

  // second registered component: generic editors/actions, named fallback
  await click(byLabel(c2, "new Greeter instance")!);
  await waitFor(() => c2.textContent?.includes("no WASM artifact registered for Greeter") ?? false, "greeter created");
  expect(c2.querySelector(".badge[data-host]")?.textContent).toContain("ts-fallback");
  expect(c2.textContent).toContain("no WASM artifact registered for Greeter");
  await act(async () => setValue(byLabel(c2, "name") as unknown as HTMLInputElement, "Patrik"));
  await flush();
  await click(byLabel(c2, "dispatch greet")!);
  expect(out2()).toBe("hello Patrik");

  // unknown route is shown, not silently redirected
  await act(async () => { win.location.hash = "#/bogus"; });
  await flush();
  expect(c2.textContent).toContain("Unknown route");
  await second.unmount();
}, 30_000);

test("app: default registry + localStorage adapter boot on wasm", async () => {
  win.localStorage.clear();
  win.location.hash = "#/";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(wasmBytes)) as unknown as typeof fetch;
  try {
    const { App } = await import("../src/App.tsx");
    const { container, render, unmount } = mount(createElement(App));
    await render();
    const c = container as unknown as Element;
    await waitFor(() => c.textContent?.includes("persistence:") ?? false, "default boot");
    expect(c.textContent).toContain("persistence: localStorage");
    expect(c.textContent).toContain("registry: 4 components · 1 instance");
    await click(instanceLinks(c)[0]!);
    expect(c.querySelector(".badge[data-host]")?.textContent).toContain("wasm (Rust)");
    await click(c.querySelector('[data-action="increment"]')!);
    expect(c.querySelector(".vnode-view output")?.textContent).toBe("1");
    // persisted to real (happy-dom) localStorage under the named key
    const saved = JSON.parse(win.localStorage.getItem(STORAGE_KEY)!);
    expect(saved.instances[0].state.count).toBe(1);
    expect(saved.instances[0].events).toHaveLength(1);
    await unmount();
  } finally {
    globalThis.fetch = realFetch;
    win.localStorage.clear();
    win.location.hash = "#/";
  }
}, 30_000);

test("default registry: counter (wasm) + todo/notes/timer (named ts-fallback)", async () => {
  const { createDefaultRegistry } = await import("../src/App.tsx");
  const reg = createDefaultRegistry();
  expect(reg.ids()).toEqual(["counter", "todo", "notes", "timer"]);
  expect(reg.get("counter").loadWasm).toBeDefined();
  expect(reg.get("todo").loadWasm).toBeUndefined();
  expect(Object.keys(reg.get("timer").def.actions)).toContain("start");
});

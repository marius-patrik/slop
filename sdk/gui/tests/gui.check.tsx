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
import { createCounter } from "../src/host.ts";
import { validate } from "../../src/v2/schema.ts";
import { Counter } from "../../examples/counter-v2/Counter.tsx";

const wasmBytes = readFileSync(new URL("../../examples/counter-v2/counter.wasm", import.meta.url));
const loadWasm = async () => wasmBytes;

// --- DOM globals for react-dom (happy-dom), before importing it ------
let win: InstanceType<typeof Window>;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  win = new Window({ url: "http://localhost/" });
  const g = globalThis as Record<string, unknown>;
  g.window = win;
  g.document = win.document;
  g.navigator = win.navigator;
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
  };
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

// --- host: wasm primary, named fallback, preserve on switch -----------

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
  const { container, render } = mount(createElement(Harness));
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
});

// --- full App: boot wasm, settings wired, host switch ------------------

test("app: boots on wasm, step/accent/label/host/settings all consumed", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(wasmBytes)) as unknown as typeof fetch;
  try {
    const { App } = await import("../src/App.tsx");
    const { container, render } = mount(createElement(App));
    await render();
    await flush();

    const badge = () => container.querySelector(".badge")?.textContent ?? "";
    const out = () => container.querySelector("output")?.textContent;
    expect(badge()).toContain("wasm (Rust)");
    expect(out()).toBe("0");

    await click(container.querySelector('[data-action="increment"]')!);
    expect(out()).toBe("1");

    // step param: change to 5, + now adds 5
    const inputs = [...container.querySelectorAll("input")];
    const stepInput = inputs.find((i) => i.type === "number" && i.min === "1")!;
    await act(async () => setValue(stepInput as unknown as HTMLInputElement, "5"));
    await flush();
    await click(container.querySelector('[data-action="increment"]')!);
    expect(out()).toBe("6");

    // invalid step rejected by schema, error shown, count untouched
    await act(async () => setValue(stepInput as unknown as HTMLInputElement, "0"));
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("step");
    expect(out()).toBe("6");

    // label prop re-renders the view heading
    const labelInput = inputs.find((i) => i.type === "text")!;
    await act(async () => setValue(labelInput as unknown as HTMLInputElement, "Hits"));
    await flush();
    expect(container.querySelector(".vnode-view h2")?.textContent).toBe("Hits");

    // snapshot toggle shows JSON; event log lists dispatches
    const boxes = [...container.querySelectorAll('input[type="checkbox"]')];
    await click(boxes[1]!); // show snapshot
    expect(container.textContent).toContain('"count": 6');
    expect(container.querySelector(".events")?.textContent).toContain("increment");

    // host switch to named fallback preserves count
    const hostSelect = [...container.querySelectorAll("select")][0]!;
    await act(async () => setValue(hostSelect as unknown as HTMLSelectElement, "ts-fallback"));
    await flush();
    expect(badge()).toContain("ts-fallback");
    expect(out()).toBe("6");
    await click(container.querySelector('[data-action="reset"]')!);
    expect(out()).toBe("0");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- persistence + multi-instance -------------------------------------------
import { Instance, tsHost } from "../../src/v2/core.ts";
import { Todo } from "../../examples/components/Todo.tsx";
import { loadSnapshot, persistOnDispatch, saveInstance, type StorageLike } from "../src/persist.ts";

const memStorage = (): StorageLike & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } };
};

test("persist: snapshot round-trips per instance, corrupt/drift named", async () => {
  const storage = memStorage();
  const todo = new Instance(Todo as never, tsHost([Todo as never]), { id: "todo" });
  persistOnDispatch(storage, todo);
  await todo.dispatch("add" as never, { title: "persist me" } as never);
  const snap = loadSnapshot(storage, Todo as never, "todo")!;
  expect(snap.state).toMatchObject({ items: [{ title: "persist me" }] });
  expect(snap.events.length).toBe(1);
  expect(loadSnapshot(storage, Todo as never, "nope")).toBeNull();
  storage.setItem("slop-sdk-gui:v1:todo", "{broken");
  expect(() => loadSnapshot(storage, Todo as never, "todo")).toThrow(/corrupt JSON/);
  storage.setItem("slop-sdk-gui:v1:todo", JSON.stringify({ component: "Todo", props: {}, params: {}, state: { items: "x", nextId: 1 }, events: [] }));
  expect(() => loadSnapshot(storage, Todo as never, "todo")).toThrow(/schema drift/);
  saveInstance(storage, todo);
  expect(loadSnapshot(storage, Todo as never, "todo")!.state).toMatchObject({ nextId: 2 });
});

test("app: hash routing to todo instance, add persists", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(wasmBytes)) as unknown as typeof fetch;
  try {
    const { App } = await import("../src/App.tsx");
    const { container, render } = mount(createElement(App));
    await render(); await flush(); await flush();
    const todoLink = [...container.querySelectorAll("a")].find((a) => a.textContent === "todo")!;
    await click(todoLink);
    await flush();
    expect(container.textContent).toContain("slop SDK · Todo");
    expect(container.textContent).toContain("ts-fallback (named fallback)");
    const input = container.querySelector('input[type="text"]') as unknown as HTMLInputElement;
    await act(async () => setValue(input, "from gui"));
    await flush();
    const addBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "add")!;
    await click(addBtn);
    expect(container.textContent).toContain("from gui (normal)");
    const stored = win.localStorage.getItem("slop-sdk-gui:v1:todo");
    expect(stored).toContain("from gui");
  } finally {
    globalThis.fetch = realFetch;
    win.location.hash = "";
  }
});

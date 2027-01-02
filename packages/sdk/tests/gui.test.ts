// gui.test.ts — GUI / TUI / React projections against a fake instance.
// define.ts + runtime.ts land in a parallel track, so this file builds
// its own def/instance structurally and must pass standalone.

import { describe, expect, test } from "bun:test";
import { renderHtml, vnodeToHtml } from "../src/gui.ts";
import { renderTui, runTuiKey, textOfVNode } from "../src/tui.ts";
import { createReactComponent, toReact } from "../src/react.ts";

// --- fake Counter-like def + instance -------------------------------------

function fakeDef(): any {
  return {
    name: "Counter",
    description: "Counts <things> & stuff",
    props: {
      label: { type: "string", default: "Counter" },
      initial: { type: "integer", default: 0 },
    },
    params: {
      step: { type: "integer", default: 1, min: 1 },
      accent: { type: "string", default: "#a3a3a3" },
    },
    initialState: { count: 0 },
    actions: {
      increment: {
        description: "Add amount",
        params: { amount: { type: "integer", default: 1, min: 1 } },
        run: ({ state, params }: any) => (state.count += params.amount ?? 1),
      },
      add: {
        description: "Add a required amount",
        params: { amount: { type: "integer" } },
        run: ({ state, params }: any) => (state.count += params.amount),
      },
      reset: { description: "Back to zero", run: ({ state }: any) => (state.count = 0) },
      rename: {
        description: "Rename + flag",
        params: {
          label: { type: "string", default: "Counter" },
          loud: { type: "boolean", default: true },
        },
        run: () => {},
      },
    },
    view: ({ state, props }: any) => ({
      tag: "section",
      props: { class: "counter" },
      children: [
        { tag: "h2", props: null, children: [props.label] },
        { tag: "output", props: null, children: [String(state.count)] },
        { tag: "button", props: { "data-action": "increment" }, children: ["+"] },
      ],
    }),
  };
}

function fakeInstance(overrides: Record<string, any> = {}): any {
  const def = fakeDef();
  const instance: any = {
    def,
    props: { label: "Counter", initial: 0 },
    params: { step: 1, accent: "#a3a3a3" },
    state: { count: 0 },
    dispatch: async (action: string, params: Record<string, any> = {}) => {
      const merged: Record<string, any> = {};
      for (const [k, p] of Object.entries<any>(def.actions[action].params ?? {})) {
        if (p.default !== undefined) merged[k] = p.default;
      }
      Object.assign(merged, params);
      return def.actions[action].run({ state: instance.state, params: merged });
    },
    view: () => def.view({ state: instance.state, props: instance.props, params: instance.params }),
    snapshot: () => ({ ...instance.state }),
    ...overrides,
  };
  return instance;
}

// --- vnodeToHtml -----------------------------------------------------------

describe("vnodeToHtml", () => {
  test("escapes text and attributes", () => {
    const html = vnodeToHtml({
      tag: "p",
      props: { title: 'a "quoted" <tag> & more' },
      children: ["<script>alert(1)</script> & done"],
    } as any);
    expect(html).toBe(
      '<p title="a &quot;quoted&quot; &lt;tag&gt; &amp; more">&lt;script&gt;alert(1)&lt;/script&gt; &amp; done</p>',
    );
  });

  test("void tags, boolean attrs, dropped on* handlers", () => {
    expect(
      vnodeToHtml({
        tag: "input",
        props: { type: "checkbox", checked: true, disabled: false, onclick: "evil()" },
        children: [],
      } as any),
    ).toBe('<input type="checkbox" checked>');
  });

  test("nested children and plain strings", () => {
    expect(
      vnodeToHtml({
        tag: "div",
        props: { class: "x" },
        children: ["hi ", { tag: "b", props: null, children: ["there"] }],
      } as any),
    ).toBe('<div class="x">hi <b>there</b></div>');
    expect(vnodeToHtml("a<b")).toBe("a&lt;b");
  });
});

// --- renderHtml ------------------------------------------------------------

describe("renderHtml", () => {
  test("standalone page: title, view, action buttons, typed inputs", () => {
    const html = renderHtml(fakeInstance());
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("<title>Counter</title>");
    expect(html).toContain('<section class="counter">');
    expect(html).toContain("<output>0</output>");
    // action panel buttons + inputs
    expect(html).toContain('data-action="increment"');
    expect(html).toContain('data-action="reset"');
    expect(html).toContain('data-param="amount"');
    expect(html).toContain('type="number"');
    expect(html).toContain('min="1"');
    expect(html).toContain('value="1"'); // amount default
    expect(html).toContain('type="text"'); // rename.label
    expect(html).toContain('type="checkbox"'); // rename.loud
    expect(html).toContain("checked"); // loud default true
    // description escaped, state snapshot, dispatch script
    expect(html).toContain("Counts &lt;things&gt; &amp; stuff");
    expect(html).toContain('id="state"');
    expect(html).toContain('"count": 0');
    expect(html).toContain("/actions/");
    expect(html).toContain("POST");
  });

  test("OLED dark defaults, no purple", () => {
    const html = renderHtml(fakeInstance({ params: {} }));
    expect(html).toContain("--bg: #000");
    expect(html).toContain("--fg: #e5e5e5");
    expect(html).toContain("--accent: #a3a3a3");
    expect(html.toLowerCase()).not.toContain("purple");
  });

  test("CSS vars come from instance params; unsafe values rejected", () => {
    const html = renderHtml(
      fakeInstance({ params: { bg: "#101010", fg: "#fafafa", accent: "#123456" } }),
    );
    expect(html).toContain("--bg: #101010");
    expect(html).toContain("--fg: #fafafa");
    expect(html).toContain("--accent: #123456");

    const evil = renderHtml(fakeInstance({ params: { accent: "red; } body { display:none" } }));
    expect(evil).toContain("--accent: #a3a3a3");
    expect(evil).not.toContain("display:none");
  });

  test("step param is the GUI default for amount", () => {
    const html = renderHtml(fakeInstance({ params: { step: 5, accent: "#a3a3a3" } }));
    // step is the amount one increment moves (counter.df), so it is the
    // GUI default for every amount param, overriding the action default;
    // it also prefills add's required amount. Same rule on TUI/React
    // via actionDefaults.
    expect(html).toContain('id="param-add-amount"');
    expect(html).toMatch(/id="param-add-amount"[^>]*value="5"/);
    expect(html).toMatch(/id="param-increment-amount"[^>]*value="5"/);
  });

  test("view content is escaped end-to-end", () => {
    const instance = fakeInstance();
    instance.props.label = "<img src=x onerror=alert(1)>";
    const html = renderHtml(instance);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});

// --- TUI -------------------------------------------------------------------

describe("tui", () => {
  test("textOfVNode flattens blocks and buttons", () => {
    const text = textOfVNode(fakeInstance().view());
    expect(text).toContain("Counter");
    expect(text).toContain("0");
    expect(text).toContain("[+]");
  });

  test("renderTui is boxed with numbered actions", () => {
    const out = renderTui(fakeInstance());
    const lines = out.split("\n");
    expect(lines[0]!.startsWith("┌")).toBe(true);
    expect(lines.at(-1)!.startsWith("└")).toBe(true);
    expect(out).toContain("Counter");
    expect(out).toContain("[1] increment");
    expect(out).toContain("[2] add");
    expect(out).toContain("[3] reset");
    expect(out).toContain("q to quit");
    // every line same visual width
    const widths = new Set(lines.map((l) => [...l].length));
    expect(widths.size).toBe(1);
  });

  test("digit key dispatches with defaults, q quits, unknown notes", async () => {
    const instance = fakeInstance();

    const inc = await runTuiKey(instance, "1");
    expect(inc.quit).toBe(false);
    expect(instance.state.count).toBe(1);
    expect(inc.output).toContain("> increment");

    const reset = await runTuiKey(instance, "3");
    expect(reset.quit).toBe(false);
    expect(instance.state.count).toBe(0);

    const unknown = await runTuiKey(instance, "x");
    expect(unknown.quit).toBe(false);
    expect(unknown.output).toContain("unknown key");
    expect(instance.state.count).toBe(0);

    const outOfRange = await runTuiKey(instance, "9");
    expect(outOfRange.quit).toBe(false);
    expect(outOfRange.output).toContain("no action [9]");

    const quit = await runTuiKey(instance, "q");
    expect(quit.quit).toBe(true);
  });
});

// --- React -----------------------------------------------------------------

function fakeReact() {
  const calls: any[] = [];
  return {
    calls,
    createElement: (type: any, props: any, ...children: any[]) => {
      const el = { type, props: props ?? {}, children };
      calls.push(el);
      return el;
    },
  };
}

describe("toReact", () => {
  test("class->className, data-action kept, string on* dropped, fn on* kept", () => {
    const react = fakeReact();
    const onClick = () => {};
    const el = toReact(
      {
        tag: "button",
        props: {
          class: "btn",
          "data-action": "increment",
          onclick: "evil()",
          onClick,
          for: "field",
        },
        children: ["+", { tag: "span", props: null, children: ["now"] }],
      } as any,
      react as any,
    );
    expect(el.type).toBe("button");
    expect(el.props.className).toBe("btn");
    expect(el.props.class).toBeUndefined();
    expect(el.props["data-action"]).toBe("increment");
    expect(el.props.onclick).toBeUndefined();
    expect(el.props.onClick).toBe(onClick);
    expect(el.props.htmlFor).toBe("field");
    expect(el.children[0]).toBe("+");
    expect(el.children[1].type).toBe("span");
    expect(el.children[1].children).toEqual(["now"]);
  });
});

describe("createReactComponent", () => {
  test("renders view + action buttons; click dispatches then ticks", async () => {
    const react = fakeReact() as any;
    // minimal hooks: slot array + cursor reset per render
    const slots: any[] = [];
    let cursor = 0;
    react.useState = (init: any) => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof init === "function" ? init() : init;
      const set = (next: any) => {
        slots[i] = typeof next === "function" ? next(slots[i]) : next;
      };
      return [slots[i], set];
    };

    let created = 0;
    const Component = createReactComponent(fakeDef(), react, () => {
      created++;
      return fakeInstance();
    });

    const render = () => {
      cursor = 0;
      return Component({ label: "Counter" });
    };

    const first = render();
    expect(created).toBe(1);
    expect(first.type).toBe("div");
    expect(first.props["data-component"]).toBe("Counter");
    const viewEl = first.children[0];
    expect(viewEl.type).toBe("section");
    expect(viewEl.props.className).toBe("counter");
    const actionsEl = first.children[1];
    const buttons = actionsEl.children;
    expect(buttons.map((b: any) => b.props["data-action"])).toEqual([
      "increment",
      "add",
      "reset",
      "rename",
    ]);

    // click increment: async dispatch, then tick -> re-render shows 1,
    // and the instance is the same one (created once).
    const tickBefore = slots[1];
    buttons[0].props.onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(slots[1]).toBe(tickBefore + 1);

    const second = render();
    expect(created).toBe(1);
    const outputEl = second.children[0].children[1];
    expect(outputEl.type).toBe("output");
    expect(outputEl.children).toEqual(["1"]);
  });

  test("works without useState (stateless fallback)", () => {
    const react = fakeReact() as any;
    const Component = createReactComponent(fakeDef(), react, () => fakeInstance());
    const el = Component();
    expect(el.type).toBe("div");
    expect(el.children[1].children.length).toBe(4);
  });
});

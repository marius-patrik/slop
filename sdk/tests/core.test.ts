import { describe, expect, test } from "bun:test";
import {
  Registry,
  defineComponent,
  defineRustFunction,
  h,
  textOf,
  type ComponentDef,
} from "../src/define";
import { ValidationError, validateParams } from "../src/validate";
import { Instance } from "../src/runtime";
import { checkDeadParams, dfParamsFor, parseDf } from "../src/df";
import { runDefinitionTests } from "../src/testing";

interface CounterState {
  count: number;
}

function makeCounter(overrides: Partial<ComponentDef<CounterState>> = {}): ComponentDef<CounterState> {
  return defineComponent<CounterState>({
    name: "Counter",
    description: "Counts things",
    props: {
      label: { type: "string", default: "Count" },
      start: { type: "integer", default: 0, min: 0, max: 100 },
    },
    params: {
      step: { type: "integer", default: 1, min: 1 },
      mode: { type: "string", enum: ["up", "down"], default: "up" },
    },
    initialState: (props) => ({ count: props.start as number }),
    actions: {
      inc: {
        description: "Increment",
        params: { by: { type: "integer", default: 1, min: 1, max: 10 } },
        run: ({ state, params }) => {
          state.count += params.by as number;
          return state.count;
        },
      },
      reset: {
        run: ({ state }) => {
          state.count = 0;
        },
      },
    },
    view: ({ props, state }) => h("div", { class: "counter" }, `${props.label}: `, state.count),
    tests: [
      {
        name: "increments",
        props: { start: 2 },
        steps: [
          { action: "inc", params: { by: 3 }, expectResult: 5, expectState: { count: 5 }, expectViewContains: "Count: 5" },
          { action: "reset", expectState: { count: 0 } },
        ],
      },
    ],
    ...overrides,
  });
}

describe("h / textOf", () => {
  test("numbers become strings, arrays flatten, null props ok", () => {
    const node = h("ul", null, [h("li", null, "a", 1), [h("li", null, "b")]], "tail", 2);
    expect(node).toEqual({
      tag: "ul",
      props: {},
      children: [
        { tag: "li", props: {}, children: ["a", "1"] },
        { tag: "li", props: {}, children: ["b"] },
        "tail",
        "2",
      ],
    });
    expect(textOf(node)).toBe("a1btail2");
    expect(textOf("plain")).toBe("plain");
  });

  test("props are copied, empty tag throws", () => {
    const props = { id: "x" };
    const node = h("div", props);
    props.id = "y";
    expect(node.props.id).toBe("x");
    expect(() => h("")).toThrow();
  });
});

describe("defineComponent / defineRustFunction", () => {
  test("valid definition passes through", () => {
    const def = makeCounter();
    expect(def.name).toBe("Counter");
    expect(defineRustFunction({ name: "add", params: { a: { type: "integer" } }, returns: "integer" }).name).toBe("add");
  });

  test("missing name/actions/view/initialState throw", () => {
    const base = makeCounter();
    expect(() => defineComponent({ ...base, name: "" })).toThrow(/name/);
    expect(() => defineComponent({ ...base, actions: {} })).toThrow(/action/);
    expect(() => defineComponent({ ...base, view: undefined as never })).toThrow(/view/);
    expect(() => defineComponent({ ...base, initialState: undefined as never })).toThrow(/initialState/);
    expect(() => defineComponent({ ...base, actions: { bad: {} as never } })).toThrow(/run/);
  });

  test("invalid param defs and duplicate test names throw", () => {
    const base = makeCounter();
    expect(() => defineComponent({ ...base, params: { x: { type: "nope" as never } } })).toThrow(/invalid type/);
    expect(() => defineComponent({ ...base, params: { x: { type: "number", min: 5, max: 1 } } })).toThrow(/min/);
    expect(() =>
      defineComponent({
        ...base,
        tests: [
          { name: "t", steps: [] },
          { name: "t", steps: [] },
        ],
      }),
    ).toThrow(/duplicate test/);
    expect(() => defineRustFunction({ name: "f", returns: "void" as never })).toThrow(/returns/);
    expect(() => defineRustFunction({ name: "" })).toThrow(/name/);
  });
});

describe("validateParams", () => {
  const defs = {
    name: { type: "string", required: true },
    count: { type: "integer", default: 3, min: 0, max: 10 },
    ratio: { type: "number" },
    flag: { type: "boolean", default: false },
    mode: { type: "string", enum: ["a", "b"] },
  } as const;

  test("applies defaults, keeps provided values, omits absent optionals", () => {
    expect(validateParams(defs, { name: "x" })).toEqual({ name: "x", count: 3, flag: false });
    expect(validateParams(defs, { name: "x", count: 0, ratio: 1.5, mode: "b" })).toEqual({
      name: "x",
      count: 0,
      ratio: 1.5,
      flag: false,
      mode: "b",
    });
    expect(validateParams(undefined, undefined)).toEqual({});
  });

  test("required, type, integer, min/max, enum, unknown — all issues collected", () => {
    let err: unknown;
    try {
      validateParams(defs, { count: 11, ratio: "no", flag: 1, mode: "c", extra: true });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ValidationError);
    const issues = (err as ValidationError).issues;
    expect(issues.length).toBe(6); // required name, max, ratio type, flag type, enum, unknown
    expect(issues.join("\n")).toContain("name: required");
    expect(issues.join("\n")).toContain("extra: unknown");
    expect(() => validateParams(defs, { name: "x", count: 1.5 })).toThrow(/integer/);
    expect(() => validateParams(defs, { name: "x", count: -1 })).toThrow(/below min/);
    expect(() => validateParams(undefined, { stray: 1 })).toThrow(ValidationError);
  });
});

describe("Instance", () => {
  test("dispatch mutates state, validates params, snapshot is a copy", async () => {
    const inst = new Instance(makeCounter(), { start: 10 }, { params: { step: 2 } });
    expect(inst.props).toEqual({ label: "Count", start: 10 });
    expect(inst.params).toEqual({ step: 2, mode: "up" });
    expect(await inst.dispatch("inc")).toBe(11);
    expect(await inst.dispatch("inc", { by: 4 })).toBe(15);
    expect(textOf(inst.view())).toBe("Count: 15");
    const snap = inst.snapshot();
    expect(snap).toEqual({
      component: "Counter",
      props: { label: "Count", start: 10 },
      params: { step: 2, mode: "up" },
      state: { count: 15 },
    });
    snap.state.count = 999;
    expect(inst.state.count).toBe(15);
  });

  test("unknown action and bad props/params/action-params throw", async () => {
    const inst = new Instance(makeCounter());
    await expect(inst.dispatch("nope")).rejects.toThrow(/Unknown action/);
    await expect(inst.dispatch("inc", { by: 0 })).rejects.toThrow(ValidationError);
    expect(() => new Instance(makeCounter(), { start: -1 })).toThrow(ValidationError);
    expect(() => new Instance(makeCounter(), {}, { params: { bogus: 1 } })).toThrow(/unknown/);
  });

  test("async actions and ctx.state replacement work", async () => {
    const def = defineComponent<number>({
      name: "Async",
      initialState: () => 1,
      actions: {
        double: {
          run: async (ctx) => {
            ctx.state = ctx.state * 2;
            return ctx.state;
          },
        },
      },
      view: ({ state }) => h("span", null, state),
    });
    const inst = new Instance(def);
    expect(await inst.dispatch("double")).toBe(2);
    expect(inst.state).toBe(2);
  });
});

describe("Registry", () => {
  test("manifest is JSON-serializable with actions/tests/functions", () => {
    const registry = new Registry()
      .registerComponent(makeCounter())
      .registerFunction(defineRustFunction({ name: "clamp", params: { v: { type: "number" } }, returns: "number" }));
    expect(registry.components().map((c) => c.name)).toEqual(["Counter"]);
    expect(registry.functions().map((f) => f.name)).toEqual(["clamp"]);
    const manifest = JSON.parse(JSON.stringify(registry.manifest())) as {
      components: Record<string, any>[];
      functions: Record<string, any>[];
    };
    expect(manifest.components[0]!.name).toBe("Counter");
    expect(manifest.components[0]!.props.label).toEqual({ type: "string", default: "Count" });
    expect(manifest.components[0]!.params.step.min).toBe(1);
    expect(manifest.components[0]!.actions.inc.params.by.default).toBe(1);
    expect(manifest.components[0]!.tests).toEqual(["increments"]);
    expect(manifest.functions[0]).toEqual({
      name: "clamp",
      description: undefined,
      params: { v: { type: "number" } },
      returns: "number",
    });
  });

  test("duplicate registration throws", () => {
    const registry = new Registry().registerComponent(makeCounter());
    expect(() => registry.registerComponent(makeCounter())).toThrow(/duplicate component/);
    registry.registerFunction({ name: "f" });
    expect(() => registry.registerFunction({ name: "f" })).toThrow(/duplicate function/);
  });
});

describe("df", () => {
  const text = [
    "# global comment",
    "[Counter]",
    "step = 2",
    'mode = "down" # trailing comment',
    "label = bare words here",
    "ratio = -1.5e2",
    "enabled = true",
    "quoted = 'it''s #1'",
    "",
    "[Other]",
    "x = 1",
  ].join("\n");

  test("parses sections, types, comments, quoted strings", () => {
    expect(parseDf(text)).toEqual({
      Counter: { step: 2, mode: "down", label: "bare words here", ratio: -150, enabled: true, quoted: "it's #1" },
      Other: { x: 1 },
    });
    expect(parseDf("")).toEqual({});
  });

  test("malformed lines throw with line numbers", () => {
    expect(() => parseDf("key = 1")).toThrow(/outside/);
    expect(() => parseDf("[A]\nnot a pair")).toThrow(/line 2/);
    expect(() => parseDf('[A]\nk = "unterminated')).toThrow(/line 2/);
  });

  test("dead params and section extraction", () => {
    const def = makeCounter();
    const df = parseDf("[Counter]\nstep = 2\nbogus = 1\nalsoDead = true\n[Other]\nstep = 9\n");
    expect(checkDeadParams(def, df)).toEqual(["bogus", "alsoDead"]);
    expect(dfParamsFor(def, df)).toEqual({ step: 2, bogus: 1, alsoDead: true });
    expect(checkDeadParams(def, {})).toEqual([]);
    expect(dfParamsFor(def, {})).toEqual({});
    // Extracted params feed straight into an Instance.
    const inst = new Instance(def, {}, { params: dfParamsFor(def, parseDf("[Counter]\nstep = 5\n")) });
    expect(inst.params.step).toBe(5);
  });
});

describe("runDefinitionTests", () => {
  test("passing tests pass, fresh instance per test", async () => {
    const def = makeCounter({
      tests: [
        { name: "a", steps: [{ action: "inc", expectResult: 1 }] },
        { name: "b", steps: [{ action: "inc", expectResult: 1, expectViewContains: "Count: 1" }] },
      ],
    });
    expect(await runDefinitionTests(def)).toEqual([
      { name: "a", pass: true },
      { name: "b", pass: true },
    ]);
  });

  test("failures are detected per-expectation and do not stop other tests", async () => {
    const def = makeCounter();
    // defineComponent rejects unknown test actions, so attach tests raw.
    const raw: ComponentDef<CounterState> = {
      ...def,
      tests: [
        { name: "bad result", steps: [{ action: "inc", expectResult: 99 }] },
        { name: "bad state", steps: [{ action: "inc", expectState: { count: 99 } }] },
        { name: "bad view", steps: [{ action: "inc", expectViewContains: "nope" }] },
        { name: "bad action", steps: [{ action: "explode" }] },
        { name: "still runs", steps: [{ action: "inc", expectResult: 1 }] },
      ],
    };
    const results = await runDefinitionTests(raw);
    expect(results.map((r) => r.pass)).toEqual([false, false, false, false, true]);
    expect(results[0]!.error).toContain("expected 99, got 1");
    expect(results[2]!.error).toContain("view");
    expect(results[3]!.error).toContain("Unknown action");
  });

  test("no tests -> empty result", async () => {
    expect(await runDefinitionTests(makeCounter({ tests: undefined }))).toEqual([]);
  });
});

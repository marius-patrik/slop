import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { Instance, tsHost, s } from "../src/v2/core.ts";
import { validate, toJsonSchema, SchemaError, type Infer } from "../src/v2/schema.ts";
import { wasmHost } from "../src/v2/hosts.ts";
import { renderHtml, renderText } from "../src/v2/jsx-runtime.ts";
import { genRustCrate, rustType } from "../src/v2/codegen.ts";
import { Counter } from "../examples/counter-v2/Counter.tsx";

// compile-time: schema infers real types (checked by tsc in CI step)
const _schema = s.object({ a: s.integer(), b: s.optional(s.string()), c: s.array(s.enum(["x", "y"])) });
type _T = Infer<typeof _schema>;
const _typed: _T = { a: 1, c: ["x"] };
// @ts-expect-error a must be number
const _bad: _T = { a: "no", c: [] };

test("schema: defaults, nested validation, path errors, unknown fields", () => {
  expect(validate(_schema, { a: 2, c: ["y"] })).toEqual({ a: 2, c: ["y"] });
  expect(() => validate(_schema, { a: 1.5, c: [] })).toThrow("a: expected integer");
  expect(() => validate(_schema, { a: 1, c: ["z"] })).toThrow("c[0]: expected one of x|y");
  expect(() => validate(_schema, { a: 1, c: [], nope: 1 })).toThrow("nope: unknown field");
  expect(toJsonSchema(Counter.actions.add.input)).toMatchObject({
    type: "object", required: ["amount"], additionalProperties: false,
  });
});

test("codegen: rust types + signatures from same schema", () => {
  expect(rustType(s.array(s.optional(s.string())))).toBe("Vec<Option<String>>");
  const { libRs, functionsStub } = genRustCrate(Counter);
  expect(functionsStub).toContain("pub fn counter_increment(value: i64, amount: i64) -> i64");
  expect(libRs).toContain('"counter_increment" =>');
  expect(libRs).toContain("dispatch_wasm");
});

async function sequence(host: any) {
  const inst = new Instance(Counter, host, { props: { label: "Hits", initial: 10 } });
  let notified = 0;
  inst.subscribe(() => notified++);
  await inst.dispatch("increment", {});
  await inst.dispatch("increment", { amount: 5 });
  await inst.dispatch("add", { amount: -6 });
  expect(inst.state).toEqual({ count: 10 });
  await inst.dispatch("reset", {});
  expect(inst.state.count).toBe(0);
  expect(notified).toBe(4);
  expect(inst.events.map((e) => e.action)).toEqual(["increment", "increment", "add", "reset"]);
  return inst;
}

test("parity: TS fallback host", async () => { await sequence(tsHost([Counter])); });

test("parity: real Rust via WASM (compiled on Mac, counter.wasm committed)", async () => {
  const wasm = readFileSync(new URL("../examples/counter-v2/counter.wasm", import.meta.url));
  const inst = await sequence(await wasmHost(wasm));
  // real TSX view -> HTML + text renderers, composition resolved
  const html = renderHtml(inst.view());
  expect(html).toContain("<h2>Hits</h2>");
  expect(html).toContain("<output>0</output>");
  expect(renderText(inst.view())).toContain("[increment]");
  // MCP/API tools projection from same schemas
  expect(inst.tools().map((t) => t.name)).toEqual(["Counter.increment", "Counter.add", "Counter.reset"]);
});

test("concurrent dispatches serialize (no lost updates)", async () => {
  const inst = new Instance(Counter, tsHost([Counter]));
  await Promise.all(Array.from({ length: 20 }, () => inst.dispatch("increment", {})));
  expect(inst.state.count).toBe(20);
});

test("invalid input rejected before Rust call, state untouched", async () => {
  const inst = new Instance(Counter, tsHost([Counter]));
  await expect(inst.dispatch("increment", { amount: 0 })).rejects.toThrow(SchemaError);
  expect(inst.state.count).toBe(0);
  expect(inst.events.length).toBe(0);
});

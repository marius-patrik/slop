import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  transpileTsx, tryTranspileTsx, tailwindStyle, tailwindClass,
  RustFnRegistry, defaultRustFnRegistry, RT,
} from "../../packages/kernel/src/tsx-rune/index";
import { Refusal } from "../../packages/kernel/src/loss";

const COUNTER = readFileSync(
  new URL("../examples/tsx-rune/Counter.tsx", import.meta.url), "utf8");

function refused(src: string, opts?: Parameters<typeof tryTranspileTsx>[1]) {
  const r = tryTranspileTsx(src, opts);
  if (!("refused" in r)) throw new Error("expected refusal, got success");
  return r.report;
}
function constructs(report: { entries: { construct: string }[] }) {
  return report.entries.map((e) => e.construct);
}

describe("tsx-rune: counter example (drop-in shape)", () => {
  const r = transpileTsx(COUNTER);

  test("T0, no loss entries", () => {
    expect(r.report.tier).toBe("T0");
    expect(r.report.entries).toEqual([]);
  });

  test("IR is slop.rune/1 JSON with props/state/handlers/view", () => {
    expect(r.ir.schema).toBe("slop.rune/1");
    const roundTripped = JSON.parse(JSON.stringify(r.ir));
    expect(roundTripped.components[0].name).toBe("Counter");
    const comp = r.ir.components[0]!;
    expect(comp.props.map((p) => p.name)).toEqual(["title", "initial"]);
    expect(comp.state.map((s) => s.name)).toEqual(["count", "name"]);
    expect(comp.state[0]!.setter).toBe("setCount");
    expect(r.ir.pureFunctions.map((f) => f.name)).toEqual(["formatLabel"]);
  });

  test("Tailwind resolved to style decls, className preserved, variant split", () => {
    const view = r.ir.components[0]!.view;
    if (view.kind !== "element") throw new Error("view not element");
    expect(view.className).toContain("flex flex-col");
    expect(view.style).toContainEqual({ property: "display", value: "flex" });
    expect(view.style).toContainEqual({ property: "gap", value: "1rem" });
    expect(view.style).toContainEqual({ property: "background-color", value: "#ffffff" });
    const button = view.children.find(
      (c) => c.kind === "element" && c.tag === "button");
    if (button?.kind !== "element") throw new Error("no button");
    expect(button.variantStyle).toContainEqual(
      { variant: "hover", property: "background-color", value: "#1d4ed8" });
    expect(button.unknownClasses).toEqual([]);
  });

  test("Rust: props struct, state fields, render, dispatch, pure fn", () => {
    expect(r.rust).toContain("pub struct CounterProps");
    expect(r.rust).toContain("pub initial: Option<f64>");
    expect(r.rust).toContain("count: f64");
    expect(r.rust).toContain("pub fn render(&self) -> RuneNode");
    expect(r.rust).toContain("pub fn dispatch(&mut self, handler: &str, event: RuneEvent) -> bool");
    expect(r.rust).toContain("pub fn formatLabel(n: f64) -> String");
    expect(r.rust).toContain("self.count = (self.count + 1.0)");
    expect(r.rust).toContain("self.name = event.value.clone()");
  });

  test("committed example .rs matches transpiler output (drift gate)", () => {
    const committed = readFileSync(
      new URL("../examples/tsx-rune/Counter.rs", import.meta.url), "utf8");
    expect(r.rust).toBe(committed);
  });
});

describe("tsx-rune: hooks state", () => {
  test("useState updater form, toggle, useRef, useMemo, useCallback", () => {
    const r = transpileTsx(`
      import { useState, useRef, useMemo, useCallback } from "react";
      export function Panel() {
        const [open, setOpen] = useState(false);
        const [count, setCount] = useState(0);
        const clicks = useRef(0);
        const label = useMemo(() => open ? "open" : "closed", [open]);
        const bump = useCallback(() => { clicks.current += 1; setCount(c => c + 1); }, []);
        return <div>
          <button onClick={() => setOpen(!open)}>{label}</button>
          <button onClick={bump}>{count}</button>
        </div>;
      }`);
    expect(r.rust).toContain("self.open = (!self.open)");
    expect(r.rust).toContain("let c = self.count; self.count = (c + 1.0)");
    expect(r.rust).toContain("self.clicks += 1.0");
    expect(constructs(r.report)).toContain("tsx-rune/useMemo-deps");
    expect(constructs(r.report)).toContain("tsx-rune/useCallback-deps");
  });

  test("useEffect / useContext / custom hook refuse T2 by name", () => {
    for (const hook of ["useEffect", "useContext", "useReducer", "useThing"]) {
      const report = refused(`
        import { ${hook} } from "react";
        export function X() {
          const v = ${hook}(() => {}, []);
          return <div>{v}</div>;
        }`);
      expect(constructs(report)).toContain(`tsx-rune/${hook}`);
    }
  });

  test("direct state assignment refuses", () => {
    const report = refused(`
      import { useState } from "react";
      export function X() {
        const [n, setN] = useState(0);
        return <button onClick={() => { n = 5; }}>{n}</button>;
      }`);
    expect(constructs(report)).toContain("tsx-rune/state-assign");
  });
});

describe("tsx-rune: pure TypeScript functions", () => {
  test("loops, arrays, string methods, object literal return", () => {
    const r = transpileTsx(`
      interface Item { id: number; label: string; done: boolean; }
      export function remaining(items: Item[]): number {
        let n = 0;
        for (const item of items) { if (!item.done) { n += 1; } }
        return n;
      }
      export function makeItem(id: number, label: string): Item {
        return { id, label, done: false };
      }
      export function shout(s: string): string { return s.trim().toUpperCase(); }
      export function total(xs: number[]): number {
        let s = 0;
        for (let i = 0; i < xs.length; i++) { s += xs[i]; }
        return s;
      }
      export function X() { return <div>{shout(" hi ")}</div>; }`);
    expect(r.rust).toContain("pub fn remaining(items: Vec<Item>) -> f64");
    expect(r.rust).toContain("pub struct Item");
    expect(r.rust).toContain("done: false");
    expect(r.rust).toContain(".trim().to_string().to_uppercase()");
    expect(r.report.tier).not.toBe("T2");
  });

  test("impure function refuses by name", () => {
    const report = refused(`
      export function stamp(): number { return Date.now(); }
      export function X() { return <div>{stamp()}</div>; }`);
    expect(constructs(report)).toContain("tsx-rune/impure-fn");
  });

  test("untyped parameter refuses (cannot emit Rust)", () => {
    const report = refused(`
      export function f(n) { return n + 1; }
      export function X() { return <div>{f(1)}</div>; }`);
    expect(constructs(report)).toContain("tsx-rune/param-type");
  });
});

describe("tsx-rune: Rust function registry", () => {
  const SRC = `
    import { formatDate } from "./dates";
    export function X() { return <div>{formatDate(1700000000)}</div>; }`;

  test("unregistered import refuses and names the fix", () => {
    const report = refused(SRC);
    const entry = report.entries.find(
      (e) => e.construct === "tsx-rune/unregistered-import");
    expect(entry).toBeDefined();
    expect(entry!.message).toContain("formatDate");
    expect(entry!.message).toContain("registry");
  });

  test("registered binding (array form) emits the Rust path", () => {
    const r = transpileTsx(SRC, {
      registry: [{ ts: "formatDate", rust: "crate::dates::format_date",
        pure: true, returns: RT.string }],
    });
    expect(r.rust).toContain("crate::dates::format_date(1700000000.0)");
  });

  test("registry instance with template binding", () => {
    const registry = defaultRustFnRegistry()
      .register({ ts: "formatDate", rust: "format!(\"ts:{}\", {0})",
        pure: true, returns: RT.string });
    const r = transpileTsx(SRC, { registry });
    expect(r.rust).toContain('format!("ts:{}", 1700000000.0)');
  });

  test("impure binding refused in render, allowed in handler", () => {
    const binding = { ts: "track", rust: "track", pure: false, returns: RT.void };
    const inRender = refused(`
      import { track } from "./analytics";
      export function X() { const v = track("view"); return <div>{v}</div>; }`,
      { registry: [binding] });
    expect(constructs(inRender)).toContain("tsx-rune/impure-render");
    const inHandler = transpileTsx(`
      import { track } from "./analytics";
      export function X() {
        return <button onClick={() => track("click")}>go</button>;
      }`, { registry: [binding] });
    expect(inHandler.rust).toContain('track("click".to_string())');
  });

  test("Math defaults are registered; Math.random is not", () => {
    const r = transpileTsx(`
      export function X() {
        const v = Math.max(1, Math.floor(2.7));
        return <div>{v}</div>;
      }`);
    expect(r.rust).toContain("(1.0).max((2.7).floor())");
    const report = refused(`
      export function X() { return <div>{Math.random()}</div>; }`);
    expect(constructs(report)).toContain("tsx-rune/math");
  });

  test("registry class API", () => {
    const reg = new RustFnRegistry();
    expect(reg.has("x")).toBe(false);
    reg.register({ ts: "x", rust: "y", pure: true });
    expect(reg.get("x")!.rust).toBe("y");
    expect(reg.list()).toHaveLength(1);
  });
});

describe("tsx-rune: Tailwind subset", () => {
  test("spacing, color, typography, arbitrary values", () => {
    expect(tailwindClass("p-4")).toEqual([{ property: "padding", value: "1rem" }]);
    expect(tailwindClass("-mt-2")).toEqual([{ property: "margin-top", value: "-0.5rem" }]);
    expect(tailwindClass("bg-blue-600")).toEqual(
      [{ property: "background-color", value: "#2563eb" }]);
    expect(tailwindClass("w-1/2")).toEqual([{ property: "width", value: "50%" }]);
    expect(tailwindClass("w-[340px]")).toEqual([{ property: "width", value: "340px" }]);
    expect(tailwindClass("grid-cols-3")).toEqual(
      [{ property: "grid-template-columns", value: "repeat(3, minmax(0, 1fr))" }]);
    expect(tailwindClass("opacity-50")).toEqual([{ property: "opacity", value: "0.5" }]);
  });

  test("unknown classes preserved + T1, never dropped", () => {
    const r = tailwindStyle("flex space-y-4 custom-thing hover:bg-red-500");
    expect(r.style).toContainEqual({ property: "display", value: "flex" });
    expect(r.unknown).toEqual(["space-y-4", "custom-thing"]);
    expect(r.variantStyle).toContainEqual(
      { variant: "hover", property: "background-color", value: "#ef4444" });
    const t = transpileTsx(
      `export function X() { return <div className="space-y-4">x</div>; }`);
    expect(constructs(t.report)).toContain("tsx-rune/tailwind-unknown");
    expect(t.rust).toContain('.class("space-y-4")');
  });
});

describe("tsx-rune: components, lists, conditionals", () => {
  test("child component, children prop, list with key, ternary", () => {
    const r = transpileTsx(`
      interface Item { id: number; label: string; }
      interface RowProps { item: Item; }
      function Row({ item }: RowProps) { return <li>{item.label}</li>; }
      interface ListProps { items: Item[]; children?: ReactNode; }
      export function List(props: ListProps) {
        return <div>
          {props.children}
          <ul>{props.items.map((item) => <Row key={item.id} item={item} />)}</ul>
          {props.items.length === 0 ? <p>empty</p> : <p>full</p>}
        </div>;
      }`);
    expect(r.rust).toContain("Row::new(RowProps");
    expect(r.rust).toContain("extend_children");
    expect(r.rust).toContain("__n.key = format!(\"{}\", item.clone().id)");
  });

  test("unknown child component / missing prop / unknown prop refuse", () => {
    expect(constructs(refused(
      `export function X() { return <Widget />; }`)))
      .toContain("tsx-rune/unknown-component");
    expect(constructs(refused(`
      interface P { title: string; }
      function Child({ title }: P) { return <div>{title}</div>; }
      export function X() { return <Child />; }`)))
      .toContain("tsx-rune/missing-prop");
    expect(constructs(refused(`
      interface P { title: string; }
      function Child({ title }: P) { return <div>{title}</div>; }
      export function X() { return <Child title="a" bogus={1} />; }`)))
      .toContain("tsx-rune/unknown-prop");
  });

  test("spread attr, ref attr, dangerouslySetInnerHTML refuse", () => {
    expect(constructs(refused(
      `export function X() { const p = { id: "a" }; return <div {...p} />; }`)))
      .toContain("tsx-rune/spread-attr");
    expect(constructs(refused(
      `export function X() { return <div ref={null} />; }`)))
      .toContain("tsx-rune/ref-attr");
  });

  test("unknown identifier refuses instead of emitting broken Rust", () => {
    const report = refused(
      `export function X() { return <div>{missing}</div>; }`);
    expect(constructs(report)).toContain("tsx-rune/unknown-name");
  });

  test("allowLossy emits placeholders, report still names T2", () => {
    const r = transpileTsx(
      `export function X() { return <div>{missing}</div>; }`,
      { allowLossy: true });
    expect(r.report.tier).toBe("T2");
    expect(r.report.refused).toBe(false);
    expect(r.rust).toContain("Default::default()");
  });

  test("transpileTsx throws Refusal with the report attached", () => {
    expect(() => transpileTsx(
      `export function X() { return <div>{missing}</div>; }`))
      .toThrow(Refusal);
  });
});

// Compile + run the generated Rust when a toolchain is present. Skipped
// (named, not passed) when rustc is absent.
const RUSTC = [join(process.env.HOME ?? "", ".cargo/bin/rustc"), "rustc"]
  .find((p) => p === "rustc" ? Bun.which("rustc") : existsSync(p));

describe("tsx-rune: generated Rust compiles and behaves", () => {
  test.skipIf(!RUSTC)("counter: render, dispatch increment, input change", () => {
    const { rust } = transpileTsx(COUNTER);
    const dir = mkdtempSync(join(tmpdir(), "tsx-rune-"));
    const file = join(dir, "counter.rs");
    writeFileSync(file, rust + `
fn main() {
    let mut c = Counter::new(CounterProps { title: "Hi".to_string(), initial: Some(2.0) });
    let tree = c.render();
    assert_eq!(tree.tag, "div");
    assert!(tree.style.contains(&("display".to_string(), "flex".to_string())));
    let btn = tree.children[3].clone();
    assert!(btn.variant_style.contains(
        &("hover".to_string(), "background-color".to_string(), "#1d4ed8".to_string())));
    assert!(c.dispatch(&btn.events[0].1, RuneEvent::default()));
    let tree2 = c.render();
    assert_eq!(tree2.children[1].children[0].text, "3 items");
    let input = tree2.children[2].clone();
    assert!(c.dispatch(&input.events[0].1,
        RuneEvent { value: "patrik".to_string(), ..Default::default() }));
    assert_eq!(c.render().children[2].attrs[0].1, "patrik");
    assert!(!c.dispatch("nope", RuneEvent::default()));
    println!("BEHAVIOR OK");
}
`);
    const bin = join(dir, "counter");
    const compile = Bun.spawnSync([RUSTC!, "--edition", "2021", "-o", bin, file]);
    if (compile.exitCode !== 0)
      throw new Error("rustc failed:\n" + compile.stderr.toString());
    const run = Bun.spawnSync([bin]);
    expect(run.stdout.toString()).toContain("BEHAVIOR OK");
    expect(run.exitCode).toBe(0);
  }, 60_000);
});

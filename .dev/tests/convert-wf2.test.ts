import { describe, expect, test } from "bun:test";
import { convertSource } from "../../packages/kernel/src/convert/frontend/project";
import { emitComponent } from "../../packages/kernel/src/convert/aot-components/component";
import { lossSummary } from "../../packages/kernel/src/convert/aot-components/emit";

function emit(src: string, name: string) {
  const r = convertSource("test.tsx", src);
  const comp = r.components.find((c) => c.name === name)!;
  return emitComponent(r.module, comp, new Set(r.components.map((c) => c.id)));
}

describe("wf2 component emission", () => {
  test("counter: state slot, handler method, dispatch", () => {
    const out = emit(`
      import { useState } from "react";
      export function Counter({ label }: { label: string }) {
        const [count, setCount] = useState(0);
        return <button className="flex gap-2 px-3" onClick={() => setCount(count + 1)}>
          {label}: {count}
        </button>;
      }`, "Counter");
    expect(out.structName).toBe("Counter");
    expect(out.stateSlots).toBe(1);
    expect(out.handlers).toEqual(["counter_h0"]);
    expect(out.code).toContain("pub struct Counter");
    expect(out.code).toContain("Kind::Button");
    expect(out.code).toContain("fn counter_h0");
    expect(out.code).toContain("pub fn dispatch");
  });

  test("effect registration + run_effects", () => {
    const out = emit(`
      import { useEffect, useState } from "react";
      export function Timer() {
        const [slow, setSlow] = useState(false);
        useEffect(() => { const t = setTimeout(() => setSlow(true), 100);
          return () => clearTimeout(t); }, []);
        return <div>{slow ? "slow" : "fast"}</div>;
      }`, "Timer");
    expect(out.effects).toBe(1);
    expect(out.code).toContain("register_effect(0");
    expect(out.code).toContain("fn effect_0");
    expect(out.code).toContain("pub fn run_effects");
  });

  test("child component + icon + host losses are named", () => {
    const out = emit(`
      import { Star } from "lucide-react";
      import { Widget } from "./widget";
      export function Panel({ title }: { title: string }) {
        return <div className="flex flex-col"><Star className="size-4" />
          <Widget title={title} /></div>;
      }`, "Panel");
    expect(out.code).toContain("Kind::Icon");
    expect(out.code).toContain("Kind::Custom");
    expect(out.losses.some((l) => l.construct ===
      "wf2/child-component-not-emitted")).toBe(true);
  });

  test("wf1 function call by module path", () => {
    const r = convertSource("a.tsx", `
      import { formatDate } from "./dates";
      export function When({ ts }: { ts: number }) {
        return <span>{formatDate(ts)}</span>;
      }`);
    // convertSource resolver marks everything host; wf1 path needs resolved
    // import, covered by proof crate. Here host loss must be named.
    const comp = r.components.find((c) => c.name === "When")!;
    const out = emitComponent(r.module, comp, new Set());
    expect(out.losses.some((l) => l.construct === "wf2/host-binding"))
      .toBe(true);
  });

  test("style fidelity: inset/line-height/white-space/flex-wrap/variants/vars", () => {
    const out = emit(`
      export function Card() {
        return <div className="absolute top-2 left-4 flex flex-wrap leading-5 whitespace-nowrap text-ellipsis hover:bg-red-500 dark:text-white md:p-4"
          style={{ fontSize: "var(--text-caption)", color: "currentColor",
                   maxWidth: "none", width: "max-content" }}>
          <span className="truncate">hello</span>
        </div>;
      }`, "Card");
    const styleLosses = out.losses.filter((l) =>
      l.construct.startsWith("wf2/style"));
    expect(styleLosses).toEqual([]);
    expect(out.code).toContain(".inset.get_or_insert_with");
    expect(out.code).toContain("line_height");
    expect(out.code).toContain('white_space = Some("nowrap"');
    expect(out.code).toContain('flex_wrap = Some("wrap"');
    expect(out.code).toContain('variants.insert("hover"');
    expect(out.code).toContain('variants.insert("dark"');
    expect(out.code).toContain("font_size = Some(11");
    expect(out.code).toContain("Color::current()");
    expect(out.code).toContain("Length::MaxContent");
  });

  test("loss summary aggregates", () => {
    const s = lossSummary([
      { tier: "T1", construct: "x", file: "a", line: 1, message: "" },
      { tier: "T1", construct: "x", file: "b", line: 1, message: "" },
    ]);
    expect(s[0]).toEqual({ construct: "x", tier: "T1", files: 2,
      occurrences: 2 });
  });
});

describe("handler capture + compile-error classes (issue #111 fix track)", () => {
  test("render local captured by handler is snapshotted, no loss", () => {
    const out = emit(`
      export function List({ items, onPick }: any) {
        return <div>{items.map((item: any) => {
          const label = item.name + "!";
          return <button onClick={() => onPick(label)}>{label}</button>;
        })}</div>;
      }`, "List");
    expect(out.losses.some((l) => l.construct === "wf2/handler-capture"))
      .toBe(false);
    expect(out.code).toContain("captures.lock().unwrap().insert");
    expect(out.code).toContain(':label"');
    expect(out.code).toContain("self.captures.lock().unwrap()");
  });

  test("effect capture snapshotted; local fn receives captures", () => {
    const out = emit(`
      import { useEffect } from "react";
      export function Panel({ id, save }: any) {
        const key = "panel:" + id;
        const persist = () => save(key);
        useEffect(() => { persist(); }, [key]);
        return <button onClick={() => persist()}>Save</button>;
      }`, "Panel");
    expect(out.losses.some((l) => l.construct === "wf2/handler-capture"))
      .toBe(false);
    expect(out.code).toContain("__caps");
    expect(out.code).toContain("effect_0:key");
  });

  test("JSX inside handler registers a generated method (no E0599)", () => {
    const out = emit(`
      export function Nest({ show }: any) {
        return <div onClick={() => show(
          <button onClick={() => show("inner")}>x</button>)}>outer</div>;
      }`, "Nest");
    for (const h of out.handlers)
      expect(out.code).toContain(`fn ${h}(`);
  });

  test("Box/Value component structs renamed, std Box qualified", () => {
    const box = emit(`
      export function Box({ children }: any) {
        return <div>{children}</div>;
      }`, "Box");
    expect(box.structName).toBe("BoxComponent");
    expect(box.code).toContain("pub struct BoxComponent");
    expect(box.code).not.toContain("Value::Node(Box::new");
    const val = emit(`
      export function Value({ v }: any) { return <span>{v}</span>; }`, "Value");
    expect(val.structName).toBe("ValueComponent");
    expect(val.code).toContain("pub props: Value");
  });

  test("local named add does not shadow __rt_add helper (no E0618)", () => {
    const out = emit(`
      export function Calc({ a, b }: any) {
        const add = (x: any, y: any) => x + y;
        return <button onClick={() => add(a + b, 1)}>{a + b}</button>;
      }`, "Calc");
    expect(out.code).toContain("__rt_add");
    expect(out.code).not.toMatch(/[^_]v_add\(/);
  });

  test("switch break inside closure targets labeled block (no E0267)", () => {
    const out = emit(`
      export function Keys({ onKey }: any) {
        const handle = (e: any) => {
          switch (e.key) {
            case "Enter": if (e.shift) { break; } onKey("enter"); break;
            default: onKey("other");
          }
        };
        return <div onKeyDown={handle}>x</div>;
      }`, "Keys");
    expect(out.code).toContain("break '__switch");
    expect(out.code).not.toContain("\nbreak; }");
  });

  test("closure declaring y does not self-clone capture (no E0425)", () => {
    const out = emit(`
      export function Chart({ points }: any) {
        const scale = (y: any) => { const y2 = y * 2; return y2; };
        return <div onClick={() => scale(points)}>{points}</div>;
      }`, "Chart");
    expect(out.code).not.toContain("let mut v_y = v_y.clone()");
  });

  test("non-finite style values become losses, never NaN in Rust", () => {
    const out = emit(`
      export function Fade() {
        return <div className="opacity-[var(--fade)]">x</div>;
      }`, "Fade");
    expect(out.code).not.toContain("NaN");
  });
});

describe("transitive capture through local fn in map closure", () => {
  test("setter referenced only via local fn is cloned into map closure", () => {
    const out = emit(`
      export function Shell({ groups }: any) {
        const [tip, setTip] = useThing();
        const hideTip = () => setTip(0);
        return <div>{groups.map((g: any) => (
          <button onMouseLeave={() => hideTip()}>{g.label}</button>
        ))}</div>;
      }`, "Shell");
    // snapshot inside map closure references v_setTip; closure must clone it
    expect(out.code).toContain("let mut v_setTip = v_setTip.clone();");
    expect(out.losses.some((l) => l.construct === "wf2/handler-capture"))
      .toBe(false);
  });
});

describe("nested destructuring defaults (integrate2 chunk check)", () => {
  test("default-pattern temp is cloned, not moved (no E0382)", () => {
    const out = emit(`
      export function Bar(props: any) {
        const { side: sideProp = {}, show = true } = props;
        return <div>{show ? "x" : "y"}</div>;
      }`, "Bar");
    expect(out.code).toContain(").clone(); if __v.is_nullish()");
    expect(out.code).not.toContain("let __v = __d");
  });
});

describe("param shadowing local fn (integrate2 chunk 6)", () => {
  test("param named like a local fn does not pull its captures", () => {
    const out = emit(`
      export function Chart(props: any) {
        const { to } = props.frame;
        const snap = () => to;
        const ticks = (snap: any) =>
          snap.buckets.filter((i: any) => i % 2 === 0);
        const other = () => to;
        return <div>{ticks(props.snap)}{other()}{snap()}</div>;
      }`, "Chart");
    // ticks closure must not clone-capture v_to (spurious move, E0382)
    const ticksAt = out.code.indexOf("v_ticks");
    expect(out.code.slice(Math.max(0, ticksAt - 600), ticksAt))
      .not.toContain("let mut v_to = v_to.clone()");
  });
});

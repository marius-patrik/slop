import { describe, expect, test } from "bun:test";
import { convertSource } from "../src/convert/frontend/project";
import { emitComponent } from "../src/convert/aot-components/component";
import { lossSummary } from "../src/convert/aot-components/emit";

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

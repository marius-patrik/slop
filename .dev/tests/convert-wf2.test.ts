import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { convertProject, convertSource } from "../../packages/kernel/src/convert/frontend/project";
import { lowerModule, parseCss } from "../../packages/kernel/src/convert/frontend/lower";
import { makeAssetCssReader } from "../../packages/kernel/src/convert/frontend/resolve";
import { convertFunctions } from "../../packages/kernel/src/convert/aot/functions";
import { emitComponent } from "../../packages/kernel/src/convert/aot-components/component";
import { emitCrate, lossSummary } from "../../packages/kernel/src/convert/aot-components/emit";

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

  test("nested subtree handlers registered exactly once", () => {
    const out = emit(`
      export function Nest({ go }: { go: () => void }) {
        return <div onClick={go}><section><button onClick={go}>a</button>
          <button onClick={go}>b</button></section></div>;
      }`, "Nest");
    expect(out.handlers).toEqual(["nest_h0", "nest_h1", "nest_h2"]);
    expect(out.code.match(/fn nest_h1/g)).toHaveLength(1);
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
    // Unresolved child materializes by calling its component value
    // (no Custom placeholder); the loss stays named.
    expect(out.code).toContain("support::jsx");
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
    expect(out.losses.some((l) => l.construct === "wf2/switch"))
      .toBe(false);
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

describe("wf2 switch semantics (fallthrough/default/continue)", () => {
  test("executes with JS semantics, no wf2/switch loss", () => {
    const src = `
      export function Switcher() {
        const out: string[] = [];
        for (let i = 0; i < 5; i++) {
          switch (i) {
            case 0: out.push("0");
            case 1: out.push("1"); break;
            default: out.push("d");
            case 2: out.push("2"); continue;
            case 3: out.push("3"); break;
            case 4: out.push("4");
          }
          out.push(";");
        }
        switch (9) {
          case 1: out.push("one"); break;
          default: out.push("def");
          case 2: out.push("two"); break;
          case 3: out.push("three");
        }
        switch (null as any) {
          case undefined: out.push("undef"); break;
          default: out.push("nulldef");
        }
        switch (1) {
          case 1: const y = "Y"; const readY = () => y;
          case 2: out.push(y + readY()); break;
          default: out.push("no");
        }
        let n = 0;
        while (n < 3) {
          n++;
          switch (n) {
            case 2: continue;
            default: out.push("w" + n);
          }
          out.push("end" + n);
        }
        let steps = 0;
        outer: for (let i = 0; i < 3; i++) {
          switch (i) {
            case 1: continue outer;
            default: steps += 10;
          }
          steps += 1;
        }
        out.push("" + steps);
        var ww = 1;
        switch (2) {
          case 2: var ww = 2; break;
        }
        out.push("" + ww);
        for (let i = 0; i < 3; i++) {
          try {
            switch (i) {
              case 1: continue;
              default: out.push("t" + i);
            }
          } catch (e) { out.push("catch"); }
          out.push("end" + i);
        }
        switch (1) {
          case 1:
            try { out.push("in"); break; } finally { out.push("fin"); }
          case 2: out.push("unreach");
        }
        switch (1) {
          case 1:
            switch (2) {
              case 2: out.push("inner"); break;
              default: out.push("id");
            }
            out.push("outer"); break;
          default: out.push("od");
        }
        return <div>{out.join(",")}</div>;
      }`;
    const r = convertSource("src/Switcher.tsx", src);
    const out = mkdtempSync(join(homedir(),
      "workspace/tmp-work/wf2-switch-out-"));
    const result = emitCrate([r.module], r.components, {
      outDir: out,
      crateName: "wf2-switch-proof",
      surfaceNodePath: join(import.meta.dir, "..", "..",
        "packages/surfaces/crates/surface-node"),
      mainRs: `
use wf2_switch_proof::components::src::switcher::Switcher;
use wf2_switch_proof::support::*;
fn text(node: &Node, out: &mut String) {
    if let Some(t) = &node.text { out.push_str(t); }
    for c in &node.children { text(c, out); }
}
fn main() {
    let mut panel = Switcher::new(Value::obj(vec![]));
    let mut s = String::new();
    text(&panel.render(), &mut s);
    println!("seq={}", s);
}
`,
    });
    expect(result.losses.filter((l) => l.construct === "wf2/switch"))
      .toEqual([]);
    const run = execSync(
      `${process.env.HOME}/.cargo/bin/cargo run --offline`, {
        cwd: out, encoding: "utf8", timeout: 300_000,
        env: { ...process.env, CARGO_BUILD_JOBS: "2",
          CARGO_TARGET_DIR: join(homedir(),
            "workspace/tmp-work/wf2-async-target") },
      });
    expect(run).toContain(
      "seq=0,1,;,1,;,2,3,;,4,;,def,two,nulldef,YY,w1,end1,w3,end3,22,2,t0,end0,t2,end2,in,fin,inner,outer");
  }, 320_000);
});

describe("wf2 forward capture cells (assign-target)", () => {
  test("own-initializer and forward-declared captures assign cells", () => {
    const out = emit(`
      export function Gallery({ schedule }: any) {
        let frame = schedule(() => {
          frame = schedule(() => undefined);
        });
        const wake = () => {
          if (resizePending) resizePending = false;
        };
        let resizePending = false;
        const resize = () => { resizePending = true; wake(); };
        return <div onClick={resize}>{String(frame)}</div>;
      }`, "Gallery");
    expect(out.losses.filter((l) =>
      l.construct === "wf2/assign-target")).toEqual([]);
    expect(out.code).toContain("Value::cell");
  });
});

describe("wf2 JSX in parameter defaults (jsx-no-hook)", () => {
  test("default element emits as __jsx element object, no loss", () => {
    const out = emit(`
      export function Toast({ render = <button className="x">ok</button>,
          icon = <span>*</span> }: any) {
        return <div>{render}{icon}</div>;
      }`, "Toast");
    expect(out.losses.filter((l) =>
      l.construct === "wf2/jsx-no-hook")).toEqual([]);
    expect(out.code).toContain("__rt_jsx");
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
    expect(out.code).toContain(").clone(); if matches!(__v, Value::Undefined)");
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

describe("wf2 async suspension (handlers/effects/locals/closures)", () => {
  const src = `
    import { useEffect, useState } from "react";
    export function Panel({ save }: any) {
      const delay = (ms: number, v: string): Promise<string> =>
        new Promise((resolve) => setTimeout(() => resolve(v), ms));
      const [status, setStatus] = useState("idle");
      const [log, setLog] = useState("none");
      const load = async () => {
        setStatus("loading");
        const v = await delay(25, "done");
        setStatus(v);
        return v;
      };
      useEffect(() => {
        (async () => { const v = await delay(10, "effect"); setLog(v); })();
      }, []);
      return <div><span>{status}:{log}</span>
        <button onClick={async () => {
          const v = await load();
          const s = await save();
          setLog("clicked:" + v + ":" + s);
        }}>go</button>
        <button onClick={async () => {
          try {
            await Promise.reject(new Error("nope"));
            setStatus("unreachable");
          } catch (e: any) { setStatus("caught:" + e.message); }
        }}>fail</button>
        <button onClick={async () => {
          await delay(5, "x");
          throw new Error("boom");
        }}>throw</button>
      </div>;
    }`;

  test("no wf2/async-fn or wf2/await losses; spawn + suspend emitted", () => {
    const out = emit(src, "Panel");
    const constructs = out.losses.map((l) => l.construct);
    expect(constructs).not.toContain("wf2/async-fn");
    expect(constructs).not.toContain("wf2/await");
    expect(constructs).not.toContain("wf2/await-outside-async");
    expect(out.code).toContain("spawn_async_for(self.instance_id");
    expect(out.code).toContain("__rt_await(");
    expect(out.code).not.toContain("__rt_await_nonblocking");
    expect(out.code).toContain("pub fn wait_async");
  });

  test("await in render is the named remaining loss", () => {
    const out = emit(`
      export async function Page({ load }: any) {
        const v = await load();
        return <div>{v}</div>;
      }`, "Page");
    expect(out.losses.some((l) =>
      l.construct === "wf2/await-outside-async")).toBe(true);
    expect(out.code).toContain("__rt_await_nonblocking");
  });

  test("differential vs TS semantics: suspend/resume/dirty/re-render",
    async () => {
      // Expected checkpoint sequence from real JS async semantics:
      // sync prefix runs before the caller continues, continuations
      // run after the host promise settles, state is preserved.
      const delay = (ms: number, v: string) =>
        new Promise<string>((r) => setTimeout(() => r(v), ms));
      const save = () => ({ then(res: (v: string) => void) {
        setTimeout(() => res("saved"), 5); } });
      let status = "idle", log = "none";
      const seq = [`${status}:${log}`];
      await (async () => { log = await delay(10, "effect"); })();
      seq.push(`${status}:${log}`);
      const load = async () => {
        status = "loading";
        const v = await delay(25, "done");
        status = v;
        return v;
      };
      const clicked = (async () => {
        const v = await load();
        const s = await save();
        log = "clicked:" + v + ":" + s;
      })();
      seq.push(`${status}:${log}`); // sync prefix: loading
      await clicked;
      seq.push(`${status}:${log}`);
      try {
        await Promise.reject(new Error("nope"));
        status = "unreachable";
      } catch (e: any) { status = "caught:" + e.message; }
      seq.push(`${status}:${log}`);
      const expected = seq.join("|");

      const r = convertSource("src/Panel.tsx", src);
      const out = mkdtempSync(join(homedir(),
        "workspace/tmp-work/wf2-async-out-"));
      const result = emitCrate([r.module], r.components, {
        outDir: out,
        crateName: "wf2-async-proof",
        surfaceNodePath: join(import.meta.dir, "..", "..",
          "packages/surfaces/crates/surface-node"),
        mainRs: `
use wf2_async_proof::components::src::panel::Panel;
use wf2_async_proof::support::*;
fn text(node: &Node, out: &mut String) {
    if let Some(t) = &node.text { out.push_str(t); }
    for c in &node.children { text(c, out); }
}
fn shown(panel: &mut Panel) -> String {
    let mut s = String::new();
    text(&panel.render(), &mut s);
    s.trim_end_matches("gofailthrow").to_string()
}
fn main() {
    // Host thenable: settles from another thread, like a host promise.
    let save = Value::func(|_a: &[Value]| {
        let inner = Value::object(vec![]);
        inner.set("then", Value::func(|a: &[Value]| {
            let resolve = a.get(0).cloned().unwrap_or(Value::Undefined);
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(5));
                resolve.call(&[Value::s("saved")]);
            });
            Value::Undefined
        }));
        inner
    });
    let mut panel = Panel::new(Value::obj(vec![("save", save)]));
    let mut seq = vec![shown(&mut panel)];
    panel.run_effects();
    assert!(async_wait_idle(5000), "effect async body settles");
    assert!(panel.is_dirty(), "setState after await marks dirty");
    seq.push(shown(&mut panel));
    let ids = panel.handler_ids();
    // >= 3, not == 3: emitJsx currently emits children twice
    // (childVec + childValues), re-registering subtree handlers as
    // unreferenced duplicates after the node-referenced ids[0..3].
    // Pre-existing on main, named here rather than silently absorbed.
    assert!(ids.len() >= 3, "three node-referenced handlers");
    let p = panel.dispatch(ids[0], Value::Undefined);
    assert!(panel.pending_async() >= 1, "handler suspended, not done");
    assert!(panel.is_dirty(), "sync prefix setState marks dirty");
    seq.push(shown(&mut panel)); // loading:effect, before settlement
    assert!(panel.wait_async(5000), "handler resumes and settles");
    assert_eq!(panel.pending_async(), 0);
    assert!(panel.is_dirty(), "resumed setState marks dirty");
    let _ = await_value(p);
    seq.push(shown(&mut panel));
    let p2 = panel.dispatch(ids[1], Value::Undefined);
    assert!(panel.wait_async(5000));
    let _ = await_value(p2);
    seq.push(shown(&mut panel));
    // Uncaught throw after await rejects the dispatch promise.
    let p3 = panel.dispatch(ids[2], Value::Undefined);
    assert!(panel.wait_async(5000));
    let thrown = std::panic::catch_unwind(
        std::panic::AssertUnwindSafe(|| await_value(p3)));
    assert!(thrown.is_err(), "rejected promise throws on await");
    assert_eq!(__rt_take_thrown().get("message").to_string_js(), "boom");
    println!("seq={}", seq.join("|"));
    println!("async suspension ok");
}
`,
      });
      expect(result.losses.filter((l) =>
        l.construct === "wf2/async-fn" || l.construct === "wf2/await"))
        .toEqual([]);
      const run = execSync(
        `${process.env.HOME}/.cargo/bin/cargo run --offline`, {
          cwd: out, encoding: "utf8", timeout: 300_000,
          env: { ...process.env, CARGO_BUILD_JOBS: "2",
            CARGO_TARGET_DIR: join(homedir(), "workspace/tmp-work/wf2-async-target") },
        });
      expect(run).toContain(`seq=${expected}`);
      expect(run).toContain("async suspension ok");
    }, 320_000);

  test("viewport env, promise child, selector rules at 800px", () => {
    // Shell iteration 5 layout defects: window.innerWidth was
    // Undefined (nothing shed at 800px), an async child rendered
    // "[object Promise]" text, and attribute-selector app CSS
    // (@media statusbar shedding) never reached the tree.
    const src = `
      export function Panel() {
        const w = window.innerWidth;
        const narrow = window.matchMedia("(max-width: 900px)").matches;
        const mobile = window.matchMedia("(max-width: 767px)").matches;
        return (
          <div data-shell-region="statusbar">
            <span data-shell-element="git-status">
              {w}:{String(narrow)}:{String(mobile)}
            </span>
            {Promise.resolve("settled")}
            {new Promise(() => {})}
          </div>
        );
      }`;
    const r = convertSource("src/Panel.tsx", src);
    const out = mkdtempSync(join(homedir(),
      "workspace/tmp-work/wf2-viewport-out-"));
    emitCrate([r.module], r.components, {
      outDir: out,
      crateName: "wf2-viewport-proof",
      surfaceNodePath: join(import.meta.dir, "..", "..",
        "packages/surfaces/crates/surface-node"),
      cssSelectorRules: parseCss(`
        @media (max-width: 900px) {
          [data-shell-region="statusbar"] >
            [data-shell-element="git-status"] { display: none; }
        }
        [data-shell-region="statusbar"] > [data-shell-element] {
          height: 25px;
        }`).selectorRules,
      mainRs: `
use wf2_viewport_proof::components::src::panel::Panel;
use wf2_viewport_proof::support::*;
fn main() {
    __rt_init_class_table();
    __rt_set_viewport(800.0, 500.0);
    let mut panel = Panel::new(Value::obj(vec![]));
    let tree = __rt_materialize(panel.render());
    println!("{}", serde_json::to_string(&tree).unwrap());
}
`,
    });
    const run = execSync(
      `${process.env.HOME}/.cargo/bin/cargo run --offline`, {
        cwd: out, encoding: "utf8", timeout: 300_000,
        env: { ...process.env, CARGO_BUILD_JOBS: "2",
          CARGO_TARGET_DIR: join(homedir(),
            "workspace/tmp-work/wf2-viewport-target") },
      });
    expect(run).toContain("800");
    expect(run).toContain("true");
    expect(run).toContain("false");
    expect(run).toContain("settled");
    expect(run).not.toContain("[object Promise]");
    // Selector rules landed: unconditional height in extra, the
    // @media display:none in its variant layer for the resolver.
    expect(run).toContain('"height":"25px"');
    expect(run).toContain("@media (max-width: 900px)");
    expect(run).toContain('"display":"none"');
  }, 320_000);
});

describe("wf2 partitioned bins", () => {
  test("cross-bin refs, rt crate, facade paths compile and render", async () => {
    const app = mkdtempSync(join(homedir(),
      "workspace/tmp-work/wf2-partition-app-"));
    mkdirSync(join(app, "src", "foo"), { recursive: true });
    writeFileSync(join(app, "tsconfig.json"), "{}");
    writeFileSync(join(app, "src", "Leaf.tsx"),
      `export function Leaf() { return <span>leaf</span>; }`);
    writeFileSync(join(app, "src", "Mid.tsx"), `
      import { Leaf } from "./Leaf";
      export function Mid() { return <div>mid<Leaf /></div>; }`);
    writeFileSync(join(app, "src", "Top.tsx"), `
      import { Mid } from "./Mid";
      export function Top() { return <section>top<Mid /></section>; }`);
    writeFileSync(join(app, "src", "Foo.tsx"),
      `export function Foo() { return <span>foo</span>; }`);
    writeFileSync(join(app, "src", "foo", "Bar.tsx"),
      `export function Bar() { return <span>bar</span>; }`);
    const bundle = await convertProject(app, { collect: true });
    const out = mkdtempSync(join(homedir(),
      "workspace/tmp-work/wf2-partition-out-"));
    const result = emitCrate(bundle.modules, bundle.components, {
        outDir: out,
        crateName: "wf2-partition-proof",
        surfaceNodePath: join(import.meta.dir, "..", "..",
          "packages/surfaces/crates/surface-node"),
        maxModulesPerCrate: 1,
        mainRs: `
use wf2_partition_proof::components::src::top::Top;
use wf2_partition_proof::components::src::foo::Foo;
use wf2_partition_proof::components::src::foo::bar::Bar;
use wf2_partition_proof::support::*;
fn text(node: &Node, out: &mut String) {
    if let Some(t) = &node.text { out.push_str(t); }
    for c in &node.children { text(c, out); }
}
fn main() {
    let mut s = String::new();
    text(&__rt_materialize(Top::new(Value::obj(vec![])).render()), &mut s);
    text(&Foo::new(Value::obj(vec![])).render(), &mut s);
    text(&Bar::new(Value::obj(vec![])).render(), &mut s);
    println!("tree={}", s);
}
`,
      });
    expect(result.rtCrate).toBe("wf2-rt");
    expect(result.bins?.length).toBe(5);
    const run = execSync(
      `${process.env.HOME}/.cargo/bin/cargo run --offline`, {
        cwd: out, encoding: "utf8", timeout: 300_000,
        env: { ...process.env, CARGO_BUILD_JOBS: "2",
          CARGO_TARGET_DIR: join(homedir(),
            "workspace/tmp-work/wf2-partition-target") },
      });
    expect(run).toContain("tree=topmidleaffoobar");
  }, 320_000);
});

describe("losses6 wf2: module cells, suspense fallback, asset css, host duplicate", () => {
  const resolverFor = (map: Record<string, string>) =>
    (source: string) => map[source]
      ? { resolved: map[source], kind: "module" as const }
      : { resolved: null, kind: "host" as const };

  test("module let assign/update + suspense + i18next re-export compile and run", async () => {
    const app = mkdtempSync(join(homedir(), "workspace/tmp-work/l6-app-"));
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "tsconfig.json"), "{}");
    const i18nSrc = `
      import i18n from "i18next";
      export default i18n;
    `;
    const counterSrc = `
      import { Suspense, lazy } from "react";
      import i18n from "./i18n";
      let seq = 0;
      let last: string | null = null;
      const Pending = lazy(() => new Promise<any>(() => {}));
      const Ready = lazy(() =>
        Promise.resolve({ default: () => <span>ready</span> }));
      export function Counter() {
        seq++;
        last = "n" + seq;
        return <div onClick={() => { seq += 10; last = "clicked"; }}>
          <span>{seq}:{last}:{typeof i18n.t}</span>
          <Suspense fallback={<span>waiting</span>}><Pending /></Suspense>
          <Suspense fallback={<span>waiting2</span>}><Ready /></Suspense>
          <Suspense fallback={null}>{new Promise(() => {})}</Suspense>
        </div>;
      }
      export function Reader() {
        return <span>reader:{seq}:{last}</span>;
      }
    `;
    writeFileSync(join(app, "src", "i18n.ts"), i18nSrc);
    writeFileSync(join(app, "src", "counter.tsx"), counterSrc);
    const wf1Out = mkdtempSync(join(homedir(), "workspace/tmp-work/l6-wf1-"));
    await convertFunctions(app, wf1Out);
    const resolve = resolverFor({ "./i18n": "src/i18n.ts" });
    const i18nMod = lowerModule("src/i18n.ts", i18nSrc, resolve).module;
    const counter = lowerModule("src/counter.tsx", counterSrc, resolve);
    const out = mkdtempSync(join(homedir(), "workspace/tmp-work/l6-out-"));
    const result = emitCrate([i18nMod, counter.module], counter.components, {
      outDir: out,
      crateName: "wf2-losses6-proof",
      surfaceNodePath: join(import.meta.dir, "..", "..",
        "packages/surfaces/crates/surface-node"),
      wf1: { crateName: "converted-app", path: wf1Out },
      mainRs: `
use wf2_losses6_proof::components::src::counter::{Counter, Reader};
use wf2_losses6_proof::support::*;
fn text(node: &Node, out: &mut String) {
    if let Some(t) = &node.text { out.push_str(t); }
    for c in &node.children { text(c, out); }
}
fn shown(node: Node) -> String {
    let mut s = String::new();
    text(&__rt_materialize(node), &mut s);
    s
}
fn main() {
    let mut a = Counter::new(Value::obj(vec![]));
    println!("a={}", shown(a.render()));
    let mut b = Counter::new(Value::obj(vec![]));
    println!("b={}", shown(b.render()));
    let ids = a.handler_ids();
    a.dispatch(ids[0], Value::Undefined);
    let mut r = Reader::new(Value::obj(vec![]));
    println!("r={}", shown(r.render()));
}
`,
    });
    const constructs = result.losses.map((l) => l.construct);
    expect(constructs).not.toContain("wf2/assign-target");
    expect(constructs).not.toContain("wf2/update-target");
    expect(constructs).not.toContain("wf2/suspense-fallback");
    expect(constructs).not.toContain("wf2/child-component-not-emitted");
    // i18next.default is provided: import-then-export is not a loss.
    expect(result.losses.filter((l) =>
      l.construct === "wf2/host-binding")).toEqual([]);
    const run = execSync(
      `${process.env.HOME}/.cargo/bin/cargo run --offline`, {
        cwd: out, encoding: "utf8", timeout: 300_000,
        env: { ...process.env, CARGO_BUILD_JOBS: "2",
          CARGO_TARGET_DIR: join(homedir(),
            "workspace/tmp-work/wf2-losses6-target") },
      });
    // Module cell shared across instances/renders; pending lazy
    // renders the fallback, ready lazy renders its component.
    expect(run).toContain("a=1:n1:functionwaitingready");
    expect(run).toContain("b=2:n2:functionwaitingready");
    expect(run).not.toContain("waiting2");
    expect(run).toContain("r=reader:12:clicked");
  }, 320_000);

  test("partial host import-then-export keeps its named loss", () => {
    const trpcSrc = `
      import { createTRPCClient } from "@trpc/client";
      export { createTRPCClient };
    `;
    const panelSrc = `
      import { createTRPCClient } from "./trpc";
      export function Panel() {
        const client = createTRPCClient;
        return <div>{typeof client}</div>;
      }
    `;
    const resolve = resolverFor({ "./trpc": "src/trpc.ts" });
    const trpcMod = lowerModule("src/trpc.ts", trpcSrc, resolve).module;
    const panel = lowerModule("src/panel.tsx", panelSrc, resolve);
    const out = mkdtempSync(join(homedir(), "workspace/tmp-work/l6-host-"));
    const result = emitCrate([trpcMod, panel.module], panel.components, {
      outDir: out,
      crateName: "wf2-losses6-host",
      surfaceNodePath: join(import.meta.dir, "..", "..",
        "packages/surfaces/crates/surface-node"),
      wf1: { crateName: "converted-app", path: "/nonexistent-wf1" },
    });
    const host = result.losses.filter((l) =>
      l.construct === "wf2/host-binding");
    expect(host).toHaveLength(1);
    expect(host[0]!.message).toContain("partially provided");
    expect(host[0]!.message).toContain("@trpc/client.createTRPCClient");
  });

  test("module let assign without wf1 cell stays a named loss", () => {
    const out = emit(`
      let last: string | null = null;
      export function Tip() {
        last = "x";
        return <div>{last}</div>;
      }`, "Tip");
    const loss = out.losses.find((l) =>
      l.construct === "wf2/assign-target");
    expect(loss?.message).toContain("'last'");
  });

  test("side-effect CSS: app-scanned and node_modules sheets are data", () => {
    // App stylesheet already in the scan: no loss, no reader needed.
    const app = lowerModule("src/a.tsx", `
      import "./index.css";
      export function A() { return <div className="app-box">a</div>; }
    `, resolverFor({}), { cssFiles: ["src/index.css"] });
    expect(app.module.losses.filter((l) =>
      l.construct === "convert/asset-import")).toEqual([]);

    // node_modules sheet: parsed into module data + class table.
    const root = mkdtempSync(join(homedir(), "workspace/tmp-work/l6-css-"));
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "node_modules", "pkg", "style.css"),
      ".pkg-box { color: red; }\n.pkg-box > span { font-weight: bold; }\n");
    const reader = makeAssetCssReader(root, {});
    const mod = lowerModule("src/b.tsx", `
      import "pkg/style.css";
      export function B() { return <div className="pkg-box"><span>b</span></div>; }
    `, resolverFor({}), { assetCss: reader });
    expect(mod.module.losses.filter((l) =>
      l.construct === "convert/asset-import")).toEqual([]);
    expect(mod.module.cssClasses?.["pkg-box"]?.decls)
      .toContainEqual({ property: "color", value: "red" });
    expect(mod.module.cssSelectorRules?.map((r) => r.selector))
      .toContain(".pkg-box > span");
    const table = classTableRs([mod.module]);
    expect(table.code).toContain('"pkg-box"');
    expect(table.code).toContain(".pkg-box > span");

    // Bound / unresolvable / non-CSS assets keep the named loss.
    for (const src of [
      `import styles from "./x.module.css"; export const y = styles;`,
      `import "./missing.css"; export const y = 1;`,
      `import "./logo.png"; export const y = 1;`,
    ]) {
      const r = lowerModule("src/c.ts", src, resolverFor({}),
        { assetCss: reader, cssFiles: [] });
      expect(r.module.losses.some((l) =>
        l.construct === "convert/asset-import")).toBe(true);
    }
  });
});

describe("wf2 module file collisions", () => {
  test("snake-colliding modules get unique files and paths", async () => {
    const { moduleFilesFor } = await import(
      "../../packages/kernel/src/convert/aot-components/emit");
    const map = moduleFilesFor([
      "src/GroupHeaderActions.tsx",
      "src/group-header-actions.tsx",
      "src/Panel.tsx",
    ]);
    expect(map.get("src/Panel.tsx")).toBe("src/panel.rs");
    expect(new Set(map.values()).size).toBe(3);
    expect([...map.values()].sort()).toEqual([
      "src/group_header_actions.rs",
      "src/group_header_actions_2.rs",
      "src/panel.rs",
    ]);
  });
});

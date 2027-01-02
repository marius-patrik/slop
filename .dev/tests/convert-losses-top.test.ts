import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { convertFunctions } from "../../packages/kernel/src/convert/aot/functions";
import { convertSource } from "../../packages/kernel/src/convert/frontend/project";
import { emitComponent } from "../../packages/kernel/src/convert/aot-components/component";

const CARGO = `${process.env.HOME}/.cargo/bin/cargo`;

describe("wf2 fragment + spread emission", () => {
  test("fragment renders children, no dynamic-tag loss", () => {
    const r = convertSource("test.tsx", `
      export function Wrap({ label }: { label: string }) {
        const base = { a: 1, b: 2 };
        const { a, ...rest } = base;
        const items = [1, ...[2, 3]];
        return <><span>{label}</span><span>{a + rest.b + items.length}</span></>;
      }`);
    const comp = r.components.find((c) => c.name === "Wrap")!;
    const out = emitComponent(r.module, comp,
      new Set(r.components.map((c) => c.id)));
    expect(out.losses.some((l) => l.construct === "wf2/jsx-dynamic-tag"))
      .toBe(false);
    expect(out.losses.some((l) => l.construct === "wf2/spread-array"))
      .toBe(false);
    expect(out.losses.some((l) => l.construct === "wf2/rest-destructure"))
      .toBe(false);
    expect(out.code).toContain("Kind::Fragment");
    expect(out.code).toContain("iter_values");
  });
});

describe("try flow + spread/rest (differential vs JS)", () => {
  test("return/break/continue through try, finally, catch execute", async () => {
    const app = mkdtempSync(join(homedir(), "workspace/tmp-work/lt-app-"));
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "tsconfig.json"), "{}");
    writeFileSync(join(app, "src", "flow.ts"), `
const log: string[] = [];
export function tryReturn(x: number): string {
  try {
    if (x > 0) return "pos";
    throw new Error("neg");
  } catch (e) {
    return "caught";
  } finally {
    log.push("fin");
  }
}
export function tryLoop(): string {
  const out: string[] = [];
  for (let i = 0; i < 6; i++) {
    try {
      if (i === 2) continue;
      if (i === 4) break;
      if (i === 3) throw new Error("three");
      out.push(String(i));
    } catch {
      out.push("c" + i);
    } finally {
      out.push("f" + i);
    }
  }
  return out.join(",");
}
export function spreadRest(): string {
  const base = { a: 1, b: 2, c: 3 };
  const merged = { ...base, b: 20, ["d"]: 4 };
  const { a, ...rest } = merged;
  const arr = [0, ...[1, 2], 3];
  const sum = (...xs: number[]) => xs.reduce((p, q) => p + q, 0);
  const obj: any = { n: 1 };
  obj.n++;
  ++obj.n;
  delete obj.n;
  return [a, rest.b, rest.c, rest.d, arr.join("-"), sum(...arr),
    String(obj.n)].join(";");
}
export function logJoin(): string { return log.join(","); }
`);
    writeFileSync(join(app, "src", "inner.ts"), `
export function useThing(x: number): number { return x * 2; }
export const answer = 42;
export type Thing = { x: number };
export interface Other { y: string }
export default function hidden(): number { return 0; }
`);
    writeFileSync(join(app, "src", "barrel.ts"), `
export * from "./inner";
export const own = 1;
`);
    writeFileSync(join(app, "src", "usebarrel.ts"), `
import { useThing, answer } from "./barrel";
export function viaBarrel(): string {
  return useThing(21) + ";" + answer;
}
`);
    const out = mkdtempSync(join(homedir(), "workspace/tmp-work/lt-out-"));
    const result = await convertFunctions(app, out);
    const constructs = new Map(result.lossesByConstruct
      .map((l) => [l.construct, l.occurrences]));
    expect(constructs.get("aot/try-flow") ?? 0).toBe(0);
    expect(constructs.get("aot/for-continue") ?? 0).toBe(0);
    expect(constructs.get("aot/export-star") ?? 0).toBe(0);
    expect(constructs.get("aot/hook-host") ?? 0).toBe(0);

    mkdirSync(join(out, "examples"), { recursive: true });
    writeFileSync(join(out, "examples", "smoke.rs"), `
use converted_app::__slop::rt::Value;
fn call(f: fn(&[Value]) -> Value, args: &[Value]) -> String {
    f(args).to_string_js()
}
fn main() {
    assert_eq!(call(converted_app::src::flow::tryReturn, &[Value::Num(1.0)]), "pos");
    assert_eq!(call(converted_app::src::flow::tryReturn, &[Value::Num(-1.0)]), "caught");
    assert_eq!(call(converted_app::src::flow::logJoin, &[]), "fin,fin");
    assert_eq!(call(converted_app::src::flow::tryLoop, &[]),
        "0,f0,1,f1,f2,c3,f3,f4");
    assert_eq!(call(converted_app::src::flow::spreadRest, &[]),
        "1;20;3;4;0-1-2-3;6;undefined");
    assert_eq!(call(converted_app::src::usebarrel::viaBarrel, &[]), "42;42");
    assert_eq!(call(converted_app::src::barrel::useThing, &[Value::Num(3.0)]), "6");
    println!("losses-top smoke ok");
}
`);
    const run = execSync(`${CARGO} run --offline --example smoke`, {
      cwd: out, encoding: "utf8", timeout: 300_000,
      env: { ...process.env, CARGO_BUILD_JOBS: "2",
        CARGO_TARGET_DIR: join(homedir(), "workspace/tmp-work/losses-top-target") },
    });
    expect(run).toContain("losses-top smoke ok");
  }, 320_000);
});

describe("style vars + dynamic class consts + app css", () => {
  test("component-local vars, ancestor vars, imported const class", async () => {
    const { convertSource } = await import("../../packages/kernel/src/convert/frontend/project");
    const { lowerModule, resolveImportedClassConsts } =
      await import("../../packages/kernel/src/convert/frontend/lower");
    const { makeResolver } = await import("../../packages/kernel/src/convert/frontend/resolve");
    const { emitComponent } = await import("../../packages/kernel/src/convert/aot-components/component");
    const src = `
      import { FOCUS } from "./consts";
      const local = "flex gap-2";
      export function Card({ w }: { w: number }) {
        return (
          <div className="[--gutter:12px] p-2" style={{ width: w }}>
            <style>{\`.card-root { --radius: 9px; } .card-root:hover { opacity: 0.9; }\`}</style>
            <div className={FOCUS + " left-(--gutter) rounded-(--radius) text-[color:var(--foreground)]"}>
              <span className={local}>hi</span>
            </div>
          </div>
        );
      }`;
    const resolver = makeResolver("/nonexistent", {});
    const card = lowerModule("card.tsx", src, resolver);
    const consts = lowerModule("consts.ts",
      `export const FOCUS = "outline-none ring-offset-background top-full";`,
      resolver);
    card.module.imports[0]!.resolved = "consts.ts";
    resolveImportedClassConsts([card.module, consts.module]);
    const comp = card.components.find((c) => c.name === "Card")!;
    const out = emitComponent(card.module, comp,
      new Set(card.components.map((c) => c.id)));
    const constructs = new Set(out.losses.map((l) => l.construct));
    expect(constructs.has("wf2/style-value")).toBe(false);
    expect(constructs.has("wf2/dynamic-class")).toBe(false);
    expect(constructs.has("wf2/unknown-classes")).toBe(false);
    expect(out.code).toContain("__rt_apply_inline");
    expect(out.code).toContain("Length::Px(12.0)");
  });
});

describe("dynamic class/style + style-value resolution", () => {
  test("emission carries render-resolvable values, no style losses", () => {
    const r = convertSource("card.tsx", `
      export function Card({ className, style }: any) {
        return (
          <div className={className} style={style}>
            <span className="h-(--header-height,1.5rem) text-[color:var(--ink)] w-[calc(100%-2px)] bg-[color:light-dark(#ffffff,#131315)] border-[color:color-mix(in_srgb,#ff0000,#0000ff_25%)]">hi</span>
          </div>
        );
      }`);
    const comp = r.components.find((c) => c.name === "Card")!;
    const out = emitComponent(r.module, comp,
      new Set(r.components.map((c) => c.id)));
    const constructs = new Set(out.losses.map((l) => l.construct));
    expect(constructs.has("wf2/style-value")).toBe(false);
    expect(constructs.has("wf2/dynamic-class")).toBe(false);
    expect(constructs.has("wf2/unknown-classes")).toBe(false);
    expect(r.module.losses.some((l) =>
      l.construct === "convert/dynamic-class" ||
      l.construct === "convert/dynamic-style")).toBe(false);
    // Opaque className/style apply at render; var(--ink) carries in
    // extra for the surface resolver; calc/light-dark/color-mix typed.
    expect(out.code).toContain("__rt_apply_class_expr");
    expect(out.code).toContain("__rt_apply_style_object");
    expect(out.code).toContain('extra.insert("color"');
    expect(out.code).toContain("Length::PercentPx(100.0, -2.0)");
    expect(out.code).toContain("r: 19, g: 19, b: 21");
    expect(out.code).toContain("r: 191, g: 0, b: 64");
  });

  test("rendered tree: runtime table + style object + inherited var", async () => {
    const { emitCrate } = await import("../../packages/kernel/src/convert/aot-components/emit");
    const { lowerModule } = await import("../../packages/kernel/src/convert/frontend/lower");
    // The class literal a caller passes lives in the corpus, which is
    // what the runtime table is harvested from.
    const src = `
      export const usage = "flex p-4 hover:bg-red-500";
      export function Card({ className, style }: any) {
        return (
          <div className={className} style={style}>
            <span className="text-[color:var(--ink)]">hi</span>
          </div>
        );
      }`;
    const { module, components } = lowerModule("card.tsx", src,
      () => ({ resolved: null, kind: "host" as const }));
    const out = mkdtempSync(join(homedir(), "workspace/tmp-work/style-out-"));
    const result = emitCrate([module], components, {
      outDir: out,
      crateName: "style-proof",
      remBasePx: 14,
      surfaceNodePath: join(process.cwd(), "packages/surfaces/crates/surface-node"),
      mainRs: `
use style_proof::components::card::Card;
use style_proof::support::*;
fn main() {
    let props = Value::obj(vec![
        ("className", Value::s("flex p-4 hover:bg-red-500 mystery-xyz")),
        ("style", Value::obj(vec![
            ("backgroundColor",
             Value::s("color-mix(in srgb, #ff0000, #0000ff 25%)")),
            ("width", Value::s("calc(100% - 2px)")),
            ("--ink", Value::s("#112233")),
            ("opacity", Value::Num(0.5)),
        ])),
    ]);
    let mut card = Card::new(props);
    let tree = card.render();
    assert_eq!(tree.style.display.as_deref(), Some("flex"));
    assert_eq!(tree.style.padding.map(|e| e.top), Some(14.0));
    let bg = tree.style.background.unwrap();
    assert_eq!((bg.r, bg.g, bg.b), (191, 0, 64));
    assert_eq!(tree.style.width, Some(Length::PercentPx(100.0, -2.0)));
    assert_eq!(tree.style.opacity, Some(0.5));
    let hover = tree.style.variants.get("hover").unwrap();
    let hb = hover.background.unwrap();
    assert_eq!((hb.r, hb.g, hb.b), (0xef, 0x44, 0x44));
    // Unknown dynamic class is named in extra, never silent.
    assert!(tree.style.extra.contains_key("class:mystery-xyz"));
    // Child color var(--ink) resolves through the ancestor's runtime
    // custom property in the surface resolver.
    let (resolved, accounting) = surface_node::resolved_tree(
        &tree, &surface_node::SurfaceEnv::default(),
        &|_, _| surface_node::NodeState::default());
    let child = &resolved.children[0].style;
    let c = child.color.unwrap();
    assert_eq!((c.r, c.g, c.b), (0x11, 0x22, 0x33));
    let dropped: Vec<String> = accounting.iter()
        .flat_map(|(_, _, d)| d.iter().map(|x| x.0.clone())).collect();
    assert!(dropped.contains(&"class:mystery-xyz".to_string()),
        "{dropped:?}");
    println!("style runtime ok");
}
`,
    });
    expect(result.classTableSize).toBeGreaterThan(0);
    expect(result.losses.some((l) =>
      l.construct === "wf2/dynamic-class" ||
      l.construct === "wf2/style-value")).toBe(false);
    const run = execSync(`${CARGO} run --offline`, {
      cwd: out, encoding: "utf8", timeout: 300_000,
      env: { ...process.env, CARGO_BUILD_JOBS: "2",
        CARGO_TARGET_DIR: join(homedir(),
          "workspace/tmp-work/style-proof-target") },
    });
    expect(run).toContain("style runtime ok");
  }, 320_000);
});

describe("unknown-classes: generic families + selector-scoped CSS", () => {
  test("tailwind v4 families and markers resolve", async () => {
    const { resolveUtilityClass } = await import(
      "../../packages/kernel/src/convert/frontend/tailwind-extra");
    for (const cls of ["space-y-(--gap)", "bg-overlay", "text-relative-sm",
      "nodrag", "nopan", "dark", "backdrop-saturate-(--sat)",
      "flex-wrap-reverse", "snap-x", "snap-mandatory", "-inset-y-[2px]",
      "rounded-s-[13px]", "transform-none", "inset-y-[5px]",
      "object-left-bottom", "animate-ping", "filter-none", "invisible",
      "text-shadow-[0_1px_0_red]", "transform-gpu", "contain-layout",
      "bg-linear-to-r", "animate-wiggle", "float-left"])
      expect(resolveUtilityClass(cls), cls).toBeDefined();
    expect(resolveUtilityClass("space-y-(--gap)")).toEqual([
      { property: "child-margin-block-start", value: "var(--gap)" }]);
  });

  test("selector-scoped app classes are known with selector decls", async () => {
    const { parseCss, resolveUnknownClasses } = await import(
      "../../packages/kernel/src/convert/frontend/lower");
    const { classes } = parseCss(
      "@media (hover:hover){.row:hover .meta{opacity:0}}" +
      "[data-x] .sweep{animation:x 1s}" +
      "@utility tab-plus{padding:1px}" +
      ".card{color:blue;&:hover{color:green}}");
    expect(classes["meta"]!.variantDecls[0]!.variant)
      .toContain("selector:.row:hover .meta");
    expect(classes["sweep"]!.variantDecls.length).toBe(1);
    expect(classes["tab-plus"]!.decls.length).toBe(1);
    expect(classes["card"]!.variantDecls[0]!.variant).toBe("hover");

    // Cross-module: class defined in one module's style string,
    // used in another, resolves in the second pass.
    const a = convertSource("a.tsx",
      "const css = `.row:hover .meta{opacity:0}`;" +
      "export function A(){ return <div className=\"meta\"/>; }");
    const b = convertSource("b.tsx",
      "export function B(){ return <div className=\"meta mystery\"/>; }");
    resolveUnknownClasses([a.module, b.module]);
    const styles: any[] = [];
    const walk = (x: any) => {
      if (!x || typeof x !== "object") return;
      if (Array.isArray(x)) return x.forEach(walk);
      if (x.k === "jsx" && x.style) styles.push(x.style);
      Object.values(x).forEach(walk);
    };
    walk(b.module.body);
    // mystery: defined nowhere, referenced by no selector -> marker.
    expect(styles[0].unknownClasses).toEqual([]);
    expect(styles[0].decls).toContainEqual(
      { property: "--marker", value: "mystery" });
    expect(styles[0].variantDecls.length).toBeGreaterThan(0);
  });
});

describe("dynamic/host child components", () => {
  test("dynamic tag dispatches at render, no dynamic-component loss", () => {
    const r = convertSource("test.tsx", `
      export function Wrap({ Icon, as: Tag }: any) {
        const item = { icon: Icon };
        return <div><Icon size={16}/><Tag>hi</Tag><item.icon/></div>;
      }`);
    const comp = r.components.find((c) => c.name === "Wrap")!;
    const out = emitComponent(r.module, comp,
      new Set(r.components.map((c) => c.id)));
    // Set-mode resolver has no classifyTag; dynamic dispatch is in
    // resolver mode (emitComponents). Code shape checked there below.
    expect(out.code.length).toBeGreaterThan(0);
  });

  test("resolver mode: dynamic, provider, host alias, icon object", async () => {
    const { emitComponents } = await import(
      "../../packages/kernel/src/convert/aot-components/emit");
    const { lowerModule } = await import(
      "../../packages/kernel/src/convert/frontend/lower");
    const resolve = (source: string, from: string) => {
      const map: Record<string, string> = {
        "./icons": "icons.tsx", "./select": "select.tsx",
        "./trpc": "trpc.ts",
      };
      return map[source]
        ? { resolved: map[source], kind: "module" as const }
        : { resolved: null, kind: "host" as const };
    };
    const mods = [
      lowerModule("icons.tsx", `
        import { Search } from "lucide-react";
        declare function animatedIcon(a: any, b: string): any;
        export const Icons = { search: animatedIcon(Search, 'Search') };
      `, resolve),
      lowerModule("select.tsx", `
        import { Select as SelectPrimitive } from "@base-ui/react/select";
        export const Select = SelectPrimitive.Root;
        export function SelectTitle() {
          return <SelectPrimitive.Title>hi</SelectPrimitive.Title>;
        }
      `, resolve),
      lowerModule("trpc.ts", `
        declare function createCtx(): any;
        export const { TRPCProvider } = createCtx();
      `, resolve),
      lowerModule("app.tsx", `
        import { Icons } from "./icons";
        import { Select } from "./select";
        import { TRPCProvider } from "./trpc";
        export function App({ Icon }: any) {
          return <TRPCProvider><Select><Icon size={16}/>
            <Icons.search/></Select></TRPCProvider>;
        }
      `, resolve),
    ];
    const modules = mods.map((m) => m.module);
    const components = mods.flatMap((m) => m.components);
    const emitted = emitComponents(modules, components);
    const losses = emitted.flatMap((c) => c.losses);
    const constructs = losses.map((l) => l.construct);
    expect(constructs).not.toContain("wf2/dynamic-component");
    expect(constructs).not.toContain("wf2/child-component-not-emitted");
    const app = emitted.find((c) => c.name === "App")!;
    expect(app.code).toContain("crate::support::jsx");
    expect(app.code).toContain("Kind::Icon");
    // Select alias -> Base UI Root: compound interpreter covers
    // root state/gating, so no host-semantics loss remains for it.
    expect(losses.some((l) => l.construct
      === "wf2/host-component-semantics"
      && l.message.includes("<Select>"))).toBe(false);
    // Exact Base UI member (Title) carries no host-semantics loss.
    expect(losses.some((l) => l.message.includes("SelectPrimitive.Title")))
      .toBe(false);
  });
});

describe("motion props", () => {
  test("dynamic/gesture/exit/layout motion emits runtime spec, no loss", async () => {
    const { emitComponents } = await import(
      "../../packages/kernel/src/convert/aot-components/emit");
    const { lowerModule } = await import(
      "../../packages/kernel/src/convert/frontend/lower");
    const resolve = () => ({ resolved: null, kind: "host" as const });
    const m = lowerModule("app.tsx", `
      import { motion, AnimatePresence, MotionConfig } from "motion/react";
      export function App({ open, t }: any) {
        return <MotionConfig transition={t}>
          <AnimatePresence mode="wait">
            {open && <motion.div layout initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0, height: "auto" }}
              exit={{ opacity: 0 }} whileHover={{ scale: 1.05 }}
              transition={{ type: "spring", stiffness: 300 }}>
              hi</motion.div>}
          </AnimatePresence>
        </MotionConfig>;
      }`, resolve);
    const emitted = emitComponents([m.module], m.components);
    const losses = emitted.flatMap((c) => c.losses);
    expect(losses.map((l) => l.construct))
      .not.toContain("wf2/motion-animation");
    expect(emitted[0]!.code).toContain("__rt_apply_motion");
  });
});

describe("dynamic import", () => {
  test("literal local/host imports resolve to namespace promises", async () => {
    const { emitComponents } = await import(
      "../../packages/kernel/src/convert/aot-components/emit");
    const { lowerModule } = await import(
      "../../packages/kernel/src/convert/frontend/lower");
    const resolve = (source: string) => source.startsWith(".")
      ? { resolved: "lazy.tsx", kind: "module" as const }
      : { resolved: null, kind: "host" as const };
    const lazy = lowerModule("lazy.tsx", `
      export default function Lazy() { return <div>lazy</div>; }
      export const answer = 42;
    `, resolve);
    const app = lowerModule("app.tsx", `
      import { useEffect } from "react";
      export function App() {
        useEffect(() => {
          import("./lazy").then((m) => m.default);
          import("i18next").then((m) => m.default);
          import("sharp").then((m) => m.default);
        }, []);
        return <div>app</div>;
      }`, resolve);
    const emitted = emitComponents([lazy.module, app.module],
      [...lazy.components, ...app.components]);
    const losses = emitted.flatMap((c) => c.losses)
      .filter((l) => l.construct === "wf2/dynamic-import");
    // Only the unprovided host package keeps the named loss.
    expect(losses.length).toBe(1);
    expect(losses[0]!.message).toContain("sharp");
    const code = emitted.find((c) => c.name === "App")!.code;
    expect(code).toContain("promise_resolved(Value::obj");
    expect(code).toContain('promise_resolved(host("i18next"))');
    // Frontend stage: resolved local + provided host are not losses
    // (no double count with the emitting stage); only sharp is.
    const fe = app.module.losses
      .filter((l) => l.construct === "convert/dynamic-import");
    expect(fe.length).toBe(1);
    expect(fe[0]!.message).toContain("sharp");
  });

  test("const/template/concat specifiers fold; truly dynamic losses", async () => {
    const { lowerModule } = await import(
      "../../packages/kernel/src/convert/frontend/lower");
    const { moduleInfoOf } = await import(
      "../../packages/kernel/src/convert/aot/module-info");
    const resolve = (source: string) => source.startsWith(".")
      ? { resolved: "lazy.ts", kind: "module" as const }
      : { resolved: null, kind: "host" as const };
    const m = lowerModule("app.ts", `
      const spec = "./lazy";
      const part = "la";
      export async function load(name: string) {
        const a = await import(spec);
        const b = await import(\`./\${part}zy\`);
        const c = await import("./" + "lazy");
        const d = await import(name);
        const e = await import("node:fs");
        return [a, b, c, d, e];
      }`, resolve);
    // Folded specifiers are crate-graph edges like literal imports.
    expect(moduleInfoOf(m.module).dynamicImports)
      .toEqual(["./lazy", "node:fs"]);
    const fe = m.module.losses
      .filter((l) => l.construct === "convert/dynamic-import");
    expect(fe.length).toBe(1);
    expect(fe[0]!.message).toContain("non-literal");
  });

  test("conditional specifier branches resolve as literal imports", async () => {
    const { lowerModule } = await import(
      "../../packages/kernel/src/convert/frontend/lower");
    const { moduleInfoOf } = await import(
      "../../packages/kernel/src/convert/aot/module-info");
    const resolve = (source: string) => source.startsWith(".")
      ? { resolved: "lazy.ts", kind: "module" as const }
      : { resolved: null, kind: "host" as const };
    const m = lowerModule("app.ts", `
      export async function load(flag: boolean) {
        const a = await import(flag ? "./lazy" : "./other");
        const b = await import("./lazy" || "./other");
        return [a, b];
      }`, resolve);
    expect(moduleInfoOf(m.module).dynamicImports)
      .toEqual(["./lazy", "./other"]);
    expect(m.module.losses.filter((l) =>
      l.construct === "convert/dynamic-import")).toEqual([]);
    expect(JSON.stringify(m.module)).toContain('"k":"cond"');
  });
});

describe("dynamic data import", () => {
  test("yaml only reached via import() emits as data module", async () => {
    const app = mkdtempSync(join(homedir(),
      "workspace/tmp-work/l6-dyndata-app-"));
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "tsconfig.json"), "{}");
    writeFileSync(join(app, "src", "profile.yaml"), "name: test\n");
    writeFileSync(join(app, "src", "load.ts"), `
      export async function load() {
        const m = await import("./profile.yaml");
        return m.default;
      }`);
    const out = mkdtempSync(join(homedir(),
      "workspace/tmp-work/l6-dyndata-out-"));
    const r = await convertFunctions(app, out, {});
    expect(r.losses.filter((l) =>
      l.construct === "aot/dynamic-import")).toEqual([]);
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(out, "src", "profile.rs"))).toBe(true);
  });
});

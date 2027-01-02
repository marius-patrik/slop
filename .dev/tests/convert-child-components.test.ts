import { describe, expect, test } from "bun:test";
import { lowerModule } from "../../packages/kernel/src/convert/frontend/lower";
import { emitComponents } from "../../packages/kernel/src/convert/aot-components/emit";
import { buildComponentResolver } from "../../packages/kernel/src/convert/aot-components/resolve-components";

// Fake resolver: specifier -> module id map supplied per test.
function project(files: Record<string, string>,
    resolveMap: Record<string, string>) {
  const modules = [], components = [];
  for (const [id, src] of Object.entries(files)) {
    const r = lowerModule(id, src, (source) =>
      resolveMap[source]
        ? { resolved: resolveMap[source], kind: "module" as const }
        : { resolved: null, kind: "host" as const });
    modules.push(r.module); components.push(...r.components);
  }
  return { modules, components };
}

const childLosses = (emitted: ReturnType<typeof emitComponents>) =>
  emitted.flatMap((c) => c.losses)
    .filter((l) => l.construct === "wf2/child-component-not-emitted");

describe("child component resolution", () => {
  test("star re-export barrel (PanelLoading Skeleton/Button shape)", () => {
    const { modules, components } = project({
      "app/panel.tsx": `
        import { Skeleton } from "@/components/ui/skeleton";
        import { Button } from "@/components/ui/button";
        export function Panel() {
          return <div><Skeleton className="h-8 w-56" />
            <Button variant="outline" onClick={() => {}}>Cancel</Button></div>;
        }`,
      "packages/client/src/components/ui/skeleton.tsx":
        `export * from '@dockflow/lib/components/ui/skeleton';`,
      "packages/client/src/components/ui/button.tsx":
        `export * from '@dockflow/lib/components/ui/button';`,
      "packages/lib/src/components/ui/skeleton.tsx": `
        export function Skeleton({ className }: { className?: string }) {
          return <div className="animate-pulse rounded-md" />;
        }`,
      "packages/lib/src/components/ui/button.tsx": `
        export function Button({ children }: { children?: unknown }) {
          return <button>{children}</button>;
        }`,
    }, {
      "@/components/ui/skeleton": "packages/client/src/components/ui/skeleton.tsx",
      "@/components/ui/button": "packages/client/src/components/ui/button.tsx",
    });
    const emitted = emitComponents(modules, components);
    expect(childLosses(emitted)).toEqual([]);
    const panel = emitted.find((c) => c.name === "Panel")!;
    expect(panel.code).toContain(
      "crate::components::packages::lib::src::components::ui::skeleton::Skeleton::new_with_state");
    expect(panel.code).toContain(
      "crate::components::packages::lib::src::components::ui::button::Button::new_with_state");
    // handler prop forwarded to child, state keyed by tree path
    expect(panel.code).toContain('set_member("onClick"');
    expect(panel.code).toContain("crate::child_entry(");
    expect(panel.code).toContain("crate::store_child_entry(");
  });

  test("default export (named + anonymous) and alias import", () => {
    const { modules, components } = project({
      "app/a.tsx": `
        import Widget from "./widget";
        import { Thing as Renamed } from "./thing";
        export function A() { return <div><Widget /><Renamed /></div>; }`,
      "app/widget.tsx": `
        export default function Widget() { return <span>w</span>; }`,
      "app/thing.tsx": `
        function Inner() { return <span>t</span>; }
        export { Inner as Thing };`,
    }, { "./widget": "app/widget.tsx", "./thing": "app/thing.tsx" });
    const emitted = emitComponents(modules, components);
    expect(childLosses(emitted)).toEqual([]);
    const a = emitted.find((c) => c.name === "A")!;
    expect(a.code).toContain("::Widget::new_with_state");
    expect(a.code).toContain("::Inner::new_with_state");
  });

  test("named re-export chain + import-then-export", () => {
    const { modules, components } = project({
      "app/a.tsx": `
        import { Deep } from "./barrel";
        export function A() { return <Deep />; }`,
      "app/barrel.tsx": `export { Deep } from "./deep";`,
      "app/deep.tsx": `
        export function Deep() { return <span>d</span>; }`,
    }, { "./barrel": "app/barrel.tsx", "./deep": "app/deep.tsx" });
    expect(childLosses(emitComponents(modules, components))).toEqual([]);
  });

  test("same-file child, namespace member, memo-wrapped", () => {
    const { modules, components } = project({
      "app/a.tsx": `
        import { memo } from "react";
        import * as UI from "./ui";
        function Local() { return <span>l</span>; }
        export const Wrapped = memo(function Wrapped() {
          return <span>w</span>;
        });
        export function A() {
          return <div><Local /><UI.Card /><Wrapped /></div>;
        }`,
      "app/ui.tsx": `
        export function Card() { return <div>c</div>; }`,
    }, { "./ui": "app/ui.tsx" });
    const emitted = emitComponents(modules, components);
    expect(childLosses(emitted)).toEqual([]);
    expect(components.some((c) => c.name === "Wrapped")).toBe(true);
  });

  test("base-ui primitives render as real node structure, not placeholders", () => {
    const { modules, components } = project({
      "app/a.tsx": `
        import { Button } from "@base-ui/react/button";
        import { Menu } from "@base-ui/react/menu";
        import { Dialog } from "@base-ui/react/dialog";
        import { Select } from "@base-ui/react/select";
        import { Toast } from "@base-ui/react/toast";
        export function A() {
          return <div>
            <Button>hi</Button>
            <Menu.Root><Menu.Trigger>open</Menu.Trigger>
              <Menu.Portal><Menu.Positioner><Menu.Popup>
                <Menu.Item>one</Menu.Item><Menu.Separator />
              </Menu.Popup></Menu.Positioner></Menu.Portal></Menu.Root>
            <Dialog.Root><Dialog.Trigger>dlg</Dialog.Trigger>
              <Dialog.Portal><Dialog.Backdrop /><Dialog.Popup>
                <Dialog.Title>t</Dialog.Title><Dialog.Close>x</Dialog.Close>
              </Dialog.Popup></Dialog.Portal></Dialog.Root>
            <Select.Root><Select.Trigger><Select.Value /></Select.Trigger>
              <Select.Portal><Select.Positioner><Select.Popup>
                <Select.Item><Select.ItemText>i</Select.ItemText></Select.Item>
              </Select.Popup></Select.Positioner></Select.Portal></Select.Root>
            <Toast.Provider><Toast.Root><Toast.Title>saved</Toast.Title>
              <Toast.Action>undo</Toast.Action><Toast.Close>x</Toast.Close>
            </Toast.Root><Toast.Viewport /></Toast.Provider>
          </div>;
        }`,
    }, {});
    const emitted = emitComponents(modules, components);
    // No placeholders: every base-ui node has host semantics.
    expect(childLosses(emitted)).toEqual([]);
    const code = emitted.map((c) => c.code).join("\n");
    expect(code).not.toContain("Kind::Custom");
    for (const kind of ["Kind::Button", "Kind::Overlay", "Kind::Fragment",
                        "Kind::Box"])
      expect(code).toContain(kind);
    const losses = emitted.flatMap((c) => c.losses)
      .filter((l) => l.construct === "wf2/host-component-semantics");
    // Menu/Dialog/Select/Toast members are fully covered by the
    // compound interpreter (placement, focus trap, dismiss, roving
    // highlight, typeahead, toast timer/swipe/stacking), so no
    // host-component-semantics loss remains for this fixture.
    expect(losses).toEqual([]);
  });

  test("base-ui direct root primitives carry kind + element tag", () => {
    // @base-ui/react/button exports Button itself (no .Root member);
    // matching only "Root" emitted a tagless Box (round-3 DIFF defect).
    const { modules, components } = project({
      "app/b.tsx": `
        import { Button as ButtonPrimitive } from "@base-ui/react/button";
        import { Input as InputPrimitive } from "@base-ui/react/input";
        import { Separator as SeparatorPrimitive } from "@base-ui/react/separator";
        import { Menu } from "@base-ui/react/menu";
        export function B() {
          return <div><ButtonPrimitive>Cancel</ButtonPrimitive>
            <InputPrimitive /><SeparatorPrimitive />
            <Menu.Root><Menu.Trigger>open</Menu.Trigger>
            <Menu.Item>item</Menu.Item></Menu.Root></div>;
        }`,
    }, {});
    const emitted = emitComponents(modules, components);
    expect(childLosses(emitted)).toEqual([]);
    const code = emitted.map((c) => c.code).join("\n");
    expect(code).toContain("Kind::Button");
    expect(code).toContain('"tag".to_string(), serde_json::json!("button")');
    expect(code).toContain("Kind::Input");
    expect(code).toContain('"tag".to_string(), serde_json::json!("input")');
    // Separator + Menu.Item render divs, not guessed elements.
    expect(code).toContain('"tag".to_string(), serde_json::json!("div")');
    expect(code).not.toContain("Kind::Custom");
  });

  test("base-ui render prop materializes the render element", () => {
    // PopoverTrigger render={<button/>} with trigger children, and
    // render={trigger} with none: the render element replaces the
    // primitive's default element (__rt_render_prop merges host
    // props + children onto it). Synthesizing the default node
    // dropped the button and column-stacked its children.
    const { modules, components } = project({
      "app/r.tsx": `
        import { Popover } from "@base-ui/react/popover";
        import { Tooltip } from "@base-ui/react/tooltip";
        export function R({ trigger }: any) {
          return <div>
            <Popover.Root>
              <Popover.Trigger data-slot="popover-trigger"
                render={<button className="flex gap-1" />}>
                <span>Workspace</span>
              </Popover.Trigger>
            </Popover.Root>
            <Tooltip.Root>
              <Tooltip.Trigger render={trigger} />
            </Tooltip.Root>
          </div>;
        }
        // ui wrapper shape: render forwarded through {...props}.
        export function Trigger({ ...props }: any) {
          return <Popover.Trigger data-slot="popover-trigger"
            {...props} />;
        }`,
    }, {});
    const emitted = emitComponents(modules, components);
    const code = emitted.map((c) => c.code).join("\n");
    expect(code.match(/__rt_render_prop/g)).toHaveLength(2);
    expect(code).toContain("__rt_host_render");
    // The render element is not also parked in attrs as JSON.
    expect(code).not.toContain('"render".to_string()');
    // data-slot is set by the primitive and wins over the
    // render element's own.
    expect(code).toContain(
      '__n.attrs.insert("data-slot".to_string()');
  });

  test("motion/react props emit runtime motion spec, static and dynamic", () => {
    const { modules, components } = project({
      "app/m.tsx": `
        import { motion } from "motion/react";
        export function M({ open }: { open: boolean }) {
          return <div>
            <motion.div initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }} />
            <motion.span initial={false}
              animate={{ rotate: open ? 0 : -5 }} transition={spring} />
          </div>;
        }`,
    }, {});
    const emitted = emitComponents(modules, components);
    const code = emitted.map((c) => c.code).join("\n");
    // Props evaluate at render; __rt_apply_motion derives the enter
    // spec (180ms cubic-bezier), rest style and gesture variants.
    expect(code).toContain("__rt_apply_motion");
    expect(code).toContain('"tag".to_string(), serde_json::json!("div")');
    const losses = emitted.flatMap((c) => c.losses)
      .filter((l) => l.construct === "wf2/motion-animation");
    expect(losses.length).toBe(0);
  });

  test("resolver: export * does not re-export default", () => {
    const { modules, components } = project({
      "app/barrel.tsx": `export * from "./deep";`,
      "app/deep.tsx": `
        export default function Deep() { return <span>d</span>; }`,
    }, { "./deep": "app/deep.tsx" });
    const r = buildComponentResolver(modules, components);
    expect(r.resolveExport("app/barrel.tsx", "default")).toBeNull();
    expect(r.resolveExport("app/deep.tsx", "default")?.name).toBe("Deep");
  });
});

describe("canonical component identity + animated icons", () => {
  test("named + default export of one fn emits once, no duplicate loss", () => {
    const { modules, components } = project({
      "app/widget.tsx": `
        export function Widget() { return <div>w</div>; }
        export default Widget;`,
      "app/page.tsx": `
        import Widget from "./widget";
        import { Widget as Named } from "./widget";
        export function Page() {
          return <main><Widget /><Named /></main>;
        }`,
    }, { "./widget": "app/widget.tsx" });
    const emitted = emitComponents(modules, components);
    const losses = emitted.flatMap((c) => c.losses);
    expect(losses.filter((l) =>
      l.construct === "wf2/duplicate-component")).toEqual([]);
    const widgetDefs = emitted.filter((c) =>
      c.code.includes("pub struct Widget"));
    expect(widgetDefs.length).toBe(1);
    const page = emitted.find((c) => c.name === "Page")!;
    // Both import forms instantiate the one canonical struct.
    expect(page.code.split("widget::Widget::new_with_state").length - 1)
      .toBe(2);
  });

  test("memo alias is a type alias of the canonical emission", () => {
    const { modules, components } = project({
      "app/card.tsx": `
        import { memo } from "react";
        export function Card() { return <div>c</div>; }
        export const MemoCard = memo(Card);`,
    }, {});
    const emitted = emitComponents(modules, components);
    expect(emitted.flatMap((c) => c.losses).filter((l) =>
      l.construct === "wf2/duplicate-component")).toEqual([]);
    expect(emitted.map((c) => c.code).join("\n"))
      .toContain("pub type MemoCard = Card;");
    expect(emitted.filter((c) =>
      c.code.includes("pub struct Card")).length).toBe(1);
  });

  test("animated icon factory: glyph + motion spec on Icon node", () => {
    const { modules, components } = project({
      "app/icons.tsx": `
        declare const lazyAnimatedIcon: any;
        declare const StaticArrowDown: any;
        export const ArrowDown = lazyAnimatedIcon(
          'ArrowDown', StaticArrowDown, 'ArrowDown');
        export const Search = lazyAnimatedIcon('Search', null, 'Search');`,
      "app/bar.tsx": `
        import { ArrowDown, Search } from "./icons";
        export function Bar() {
          return <div><ArrowDown className="size-4" />
            <Search animateOnHover={false} /></div>;
        }`,
    }, { "./icons": "app/icons.tsx" });
    const emitted = emitComponents(modules, components);
    const bar = emitted.find((c) => c.name === "Bar")!;
    expect(bar.losses.filter((l) =>
      l.construct === "wf2/animated-icon-static")).toEqual([]);
    expect(bar.code).toContain('serde_json::json!("ArrowDown")');
    expect(bar.code).toContain("animated-icon");
    expect(bar.code).toContain("hover-ancestor");
    expect(bar.code).toContain('serde_json::json!(true)');
    // animateOnHover={false} is exact static
    expect(bar.code).toContain('serde_json::json!(false)');
    expect(bar.code).toContain('crate::icons::icon("ArrowDown")');
  });
});

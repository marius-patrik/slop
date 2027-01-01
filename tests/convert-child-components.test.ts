import { describe, expect, test } from "bun:test";
import { lowerModule } from "../src/convert/frontend/lower";
import { emitComponents } from "../src/convert/aot-components/emit";
import { buildComponentResolver } from "../src/convert/aot-components/resolve-components";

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

  test("host component loss names the package and reason", () => {
    const { modules, components } = project({
      "app/a.tsx": `
        import { Button } from "@base-ui/react/button";
        export function A() { return <Button>hi</Button>; }`,
    }, {});
    const losses = childLosses(emitComponents(modules, components));
    expect(losses.length).toBe(1);
    expect(losses[0]!.message).toContain("@base-ui/react/button");
    expect(losses[0]!.message).toContain("host component");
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

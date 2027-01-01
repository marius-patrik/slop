import { describe, expect, test } from "bun:test";
import { lowerModule } from "../../packages/kernel/src/convert/frontend/lower";

const SRC = `
import { cva } from "class-variance-authority";
import { cn } from "cn";
const buttonVariants = cva("inline-flex items-center rounded-md", {
  variants: {
    variant: { default: "bg-primary", ghost: "bg-transparent" },
    size: { default: "h-8 px-2", sm: "h-7 px-1" },
  },
  defaultVariants: { variant: "default", size: "default" },
});
export function Button({ variant = "default", size = "default", className }: any) {
  return <button className={cn(buttonVariants({ variant, size, className }))} />;
}
export function Chip({ active }: any) {
  return <span className={cn("px-2", active && "bg-primary")} />;
}`;

describe("cva / cn className expansion", () => {
  const m: any = lowerModule("button.tsx", SRC,
    () => ({ resolved: null, kind: "host" as const }));
  const json = JSON.stringify(m);
  test("variant axes become conditional decls, base static", () => {
    expect(json).toContain("conditionalDecls");
    expect(json).toContain('"op":"==="');
    expect(json).toContain("ghost");
  });
  test("opaque className prop is kept for the runtime class table", () => {
    const losses = m.module?.losses ?? m.losses ?? [];
    // Chip cn(cond && "x") fully resolves; Button's forwarded className
    // prop is opaque at this module and kept as a classExpr, resolved
    // at render against the emitted utility table — not a loss.
    expect(losses.filter((l: any) =>
      l.construct === "convert/dynamic-class").length).toBe(0);
    expect(json).toContain("classExpr");
  });
});

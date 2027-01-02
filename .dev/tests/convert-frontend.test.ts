import { describe, expect, test } from "bun:test";
import { convertProject, convertSource } from "../../packages/kernel/src/convert/frontend";
import { EXPR_TAGS, STMT_TAGS } from "../../packages/kernel/src/convert/ir";

const SAMPLE = `
import { useState, useEffect } from "react";
import { helper } from "./helper";
interface Props { title?: string; items: { id: number; label: string }[] }
export function Panel({ title = "hi", items, ...rest }: Props) {
  const [n, setN] = useState(0);
  useEffect(() => { setN(helper(n)); }, [n]);
  const label = \`count \${n}\`;
  return (
    <section className="flex flex-col gap-2 p-4 hover:bg-slate-100 made-up-class"
             style={{ width: 340, color: n > 0 ? "red" : "blue" }} {...rest}>
      <h1>{title}</h1>
      {items.map((it) => <span key={it.id}>{it.label}</span>)}
      {n > 0 && <button onClick={() => setN(n + 1)}>{label}</button>}
    </section>
  );
}
export async function load(id: string) {
  const r = await fetch(\`/x/\${id}\`);
  return r?.json() ?? null;
}
`;

describe("convert frontend", () => {
  test("lowers component, hooks, jsx, styles with named losses only", () => {
    const { module, components } = convertSource("Panel.tsx", SAMPLE);
    expect(module.losses.filter((l) => l.tier === "T2")).toEqual([]);
    expect(components.map((c) => c.name)).toContain("Panel");
    expect(components[0]!.hooks).toEqual(["useState", "useEffect"]);
    const text = JSON.stringify(module.body);
    expect(text).toContain('"k":"jsx"');
    expect(text).toContain('"k":"hook"');
    expect(text).toContain("flex-direction"); // tailwind resolved
    expect(text).toContain("made-up-class"); // unknown preserved
    expect(module.losses.some((l) => l.construct === "convert/tailwind-unknown")).toBe(true);
    expect(module.types.map((t) => t.name)).toContain("Props");
  });

  test("unsupported constructs are named T2 losses with line", () => {
    const { module } = convertSource("x.ts", "with (obj) { y(); }\n");
    const loss = module.losses.find((l) => l.construct === "convert/with");
    expect(loss?.tier).toBe("T2");
    expect(loss?.line).toBe(1);
  });

  test("every emitted tag is in the canonical tag set", () => {
    const { module } = convertSource("Panel.tsx", SAMPLE);
    const tags = new Set<string>();
    const walk = (v: any) => {
      if (!v || typeof v !== "object") return;
      if (typeof v.k === "string") tags.add(v.k);
      Object.values(v).forEach(walk);
    };
    walk(module.body);
    for (const t of tags)
      expect([...EXPR_TAGS, ...STMT_TAGS, "name", "object", "array", "default", "rest"])
        .toContain(t as any);
  });

  test("overload signatures are type-only, implementation binds once", () => {
    const { module } = convertSource("x.ts",
      "export function f(): number;\nexport function f(x: string): number;\n" +
      "export function f(x?: string) { return 1; }\n");
    const decls = module.body.filter((s: any) =>
      (s.k === "fnDecl" && s.name === "f") ||
      (s.k === "var" && s.decls?.some((d: any) => d.pattern?.name === "f")));
    expect(decls).toHaveLength(1);
    expect(module.losses.some((l) =>
      l.construct === "convert/ambient-declare")).toBe(false);
  });

  test("convertProject over a temp tree with watchdog pool", async () => {
    const dir = `${import.meta.dir}/../examples/tsx-rune`;
    const bundle = await convertProject(dir, { collect: true, trackedOnly: false });
    expect(bundle.schema).toBe("slop.convert/1");
    expect(bundle.stats.files).toBeGreaterThan(0);
    expect(bundle.components.map((c) => c.name)).toContain("Counter");
  });
});

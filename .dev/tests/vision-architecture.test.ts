import { test, expect } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { ARCHITECTURE, CORE_MODULES } from "../../packages/kernel/src/core/architecture";

test("architecture map enumerates real paths", () => {
  for (const e of ARCHITECTURE) expect(existsSync(e.path)).toBe(true);
});

test("core never imports a workload", () => {
  for (const p of CORE_MODULES) {
    const src = readFileSync(p, "utf8");
    expect(src).not.toMatch(/from\s+["'][^"']*(convert|tsx-rune)/);
  }
  for (const f of readdirSync("packages/kernel/src/core")) {
    const src = readFileSync(`packages/kernel/src/core/${f}`, "utf8");
    expect(src).not.toMatch(/from\s+["'][^"']*(convert|tsx-rune)/);
  }
});

test("no DockFlow-specific naming in generic code paths", () => {
  const generic = ["packages/kernel/src/core", "packages/surfaces/crates/surface-rune/examples", "packages/kernel/src/convert/server"];
  for (const dir of generic) {
    for (const f of readdirSync(dir)) {
      expect(f.toLowerCase()).not.toContain("dockflow");
    }
  }
});

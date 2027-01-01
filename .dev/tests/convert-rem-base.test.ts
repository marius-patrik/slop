import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveRemBase } from "../../packages/kernel/src/convert/aot-components/rem-base";

function app(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "rembase-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

describe("deriveRemBase", () => {
  test("html font-size in CSS wins", () => {
    const dir = app({ "src/index.css": "html { font-size: 14px; }" });
    expect(deriveRemBase(dir).px).toBe(14);
  });
  test("custom properties named *-font-size do not count", () => {
    const dir = app({
      "src/theme.css": ":root { --sidebar-header-font-size: 12px; }",
      "packages/lib/src/settings-defaults.generated.ts":
        "export const d = { 'appearance.fontSize': 14 };",
    });
    const r = deriveRemBase(dir);
    expect(r.px).toBe(14);
    expect(r.source).toContain("appearance.fontSize");
  });
  test("browser default fallback is named", () => {
    const r = deriveRemBase(app({ "src/index.css": "body { margin: 0; }" }));
    expect(r.px).toBe(16);
    expect(r.source).toContain("browser default");
  });
});

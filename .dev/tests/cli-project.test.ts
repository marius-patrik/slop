import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readZip } from "../../packages/kernel/src/zip";

const CLI = join(import.meta.dir, "..", "..", "packages", "kernel", "src", "cli.ts");
function run(args: string[]) {
  const p = Bun.spawnSync(["bun", CLI, ...args]);
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "slop-proj-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
  writeFileSync(join(dir, "src", "add.py"), "def add(a, b):\n    return a + b\n\nprint(add(1, 2))\n");
  writeFileSync(join(dir, "README.md"), "# hi\n");
  writeFileSync(join(dir, "node_modules", "x", "y.py"), "print(1)\n");
  writeFileSync(join(dir, ".gitignore"), "ignored.py\n");
  writeFileSync(join(dir, "ignored.py"), "print(1)\n");
  return dir;
}

describe("cli project inputs", () => {
  test("folder -> folder, ignore rules, rename", () => {
    const dir = fixture();
    const out = join(dir, "..", `out-${Date.now()}`);
    const r = run(["translate", "--to", "typescript", dir, "--out", out]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("1 translated");
    expect(readFileSync(join(out, "src", "add.ts"), "utf8")).toContain("function add");
    expect(existsSync(join(out, "README.md"))).toBe(true);
    expect(existsSync(join(out, "ignored.py"))).toBe(false);
    expect(existsSync(join(out, "node_modules"))).toBe(false);
  });
  test("folder -> zip -> folder", () => {
    const dir = fixture();
    const zip = join(dir, "..", `out-${Date.now()}.zip`);
    expect(run(["translate", "--to", "go", dir, "--out", zip]).code).toBe(0);
    const names = readZip(new Uint8Array(readFileSync(zip))).map((e) => e.path);
    expect(names).toContain("src/add.go");
    const out2 = join(dir, "..", `out2-${Date.now()}`);
    expect(run(["translate", "--to", "rust", zip, "--out", out2]).code).toBe(0);
    expect(existsSync(join(out2, "src", "add.rs"))).toBe(true);
  });
  test("refused file: copied, report, exit 2", () => {
    const dir = fixture();
    writeFileSync(join(dir, "src", "bad.py"), "print(eval('1'))\n");
    const out = join(dir, "..", `out3-${Date.now()}`);
    const r = run(["translate", "--to", "typescript", dir, "--out", out]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("slop.project/1");
    expect(existsSync(join(out, "src", "bad.py"))).toBe(true);
  });
  test("single file still stdout", () => {
    const dir = fixture();
    const r = run(["translate", "--to", "typescript", join(dir, "src", "add.py")]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("function add");
  });
});

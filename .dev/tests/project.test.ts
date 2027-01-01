// Project tree translation: walk -> translateTree -> writeTree.
// Run: bun test tests/project.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  matchGlob, presetForPath, translateTree, walkDirectory, writeTree,
  type TreeFile,
} from "../../packages/kernel/src/project";

const PY_ADD = `def add(a: int, b: int) -> int:\n    return a + b\n`;
const PY_EVAL = `def run(code: str) -> int:\n    return eval(code)\n`;

const tmpRoots: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "slop-project-"));
  tmpRoots.push(dir);
  return dir;
}
function put(root: string, rel: string, content: string | Uint8Array) {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
}
afterAll(() => { for (const d of tmpRoots) rmSync(d, { recursive: true, force: true }); });

describe("matchGlob", () => {
  test("segment, **, basename, dir, braces, classes", () => {
    expect(matchGlob("*.py", "src/a.py")).toBe(true);
    expect(matchGlob("*.py", "src/a.pyx")).toBe(false);
    expect(matchGlob("src/*.py", "src/a.py")).toBe(true);
    expect(matchGlob("src/*.py", "src/deep/a.py")).toBe(false);
    expect(matchGlob("src/**/*.py", "src/a.py")).toBe(true);
    expect(matchGlob("src/**/*.py", "src/deep/a.py")).toBe(true);
    expect(matchGlob("**/test_*.py", "test_a.py")).toBe(true);
    expect(matchGlob("dist/", "dist/bundle.js")).toBe(true);
    expect(matchGlob("dist/", "src/dist")).toBe(true);
    expect(matchGlob("/dist/", "src/dist/x.js")).toBe(false);
    expect(matchGlob("**/*.{ts,tsx}", "src/app.tsx")).toBe(true);
    expect(matchGlob("file?.txt", "file1.txt")).toBe(true);
    expect(matchGlob("file[0-9].txt", "file7.txt")).toBe(true);
    expect(matchGlob("node_modules", "node_modules/pkg/index.js")).toBe(false); // basename only
  });
  test("presetForPath detects by extension, dotfiles have none", () => {
    expect(presetForPath("a/b.PY")?.id).toBe("lang/python");
    expect(presetForPath(".gitignore")).toBeUndefined();
    expect(presetForPath("README.md")?.id).toBe("lang/markdown");
  });
});

describe("translateTree (pure)", () => {
  test("py -> ts: renamed, dirs preserved, content translated", () => {
    const { files, report } = translateTree(
      [{ path: "src/pkg/mod.py", content: PY_ADD }], { to: "ts" });
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe("src/pkg/mod.ts");
    expect(files[0].content).toContain("export function add(a: number, b: number): number {");
    expect(report.schema).toBe("slop.project/1");
    expect(report.to).toBe("lang/typescript");
    expect(report.files[0]).toMatchObject({
      path: "src/pkg/mod.py", outPath: "src/pkg/mod.ts",
      status: "translated", from: "lang/python",
    });
    expect(report.counts).toEqual({ total: 1, translated: 1, copied: 0, refused: 0, skipped: 0 });
  });

  test("unknown + binary copied unchanged; copyUntranslated=false skips", () => {
    const input: TreeFile[] = [
      { path: "README.md", content: "# hi\n" },
      { path: "assets/logo.bin", content: new Uint8Array([0, 1, 2, 0]) },
      { path: "src/a.py", content: PY_ADD },
    ];
    const kept = translateTree(input, { to: "typescript" });
    expect(kept.files.map((f) => f.path)).toEqual(["README.md", "assets/logo.bin", "src/a.ts"]);
    expect(kept.files[1].content).toEqual(new Uint8Array([0, 1, 2, 0]));
    expect(kept.report.counts).toMatchObject({ copied: 2, translated: 1 });

    const dropped = translateTree(input, { to: "typescript", copyUntranslated: false });
    expect(dropped.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(dropped.report.files.map((f) => f.status)).toEqual(["skipped", "skipped", "translated"]);
    expect(dropped.report.files[0].outPath).toBeUndefined();
  });

  test("same-language files copied, not re-emitted", () => {
    const ts = "export const x = 1;\n";
    const { files, report } = translateTree([{ path: "src/a.ts", content: ts }], { to: "ts" });
    expect(files).toEqual([{ path: "src/a.ts", content: ts }]);
    expect(report.files[0]).toMatchObject({ status: "copied", tier: "T0" });
  });

  test("T2 refusal: recorded, original copied, rest of tree still translates", () => {
    const { files, report } = translateTree([
      { path: "src/bad.py", content: PY_EVAL },
      { path: "src/good.py", content: PY_ADD },
    ], { to: "ts" });
    expect(files.map((f) => f.path)).toEqual(["src/bad.py", "src/good.ts"]);
    expect(files[0].content).toBe(PY_EVAL);
    const refused = report.files[0];
    expect(refused.status).toBe("refused");
    expect(refused.tier).toBe("T2");
    expect(refused.reason).toContain("python/eval");
    expect(refused.losses?.some((l) => l.construct === "python/eval")).toBe(true);
    expect(report.counts).toMatchObject({ refused: 1, translated: 1 });
  });

  test("allowLossy translates T2 with losses still reported", () => {
    const { files, report } = translateTree(
      [{ path: "bad.py", content: PY_EVAL }], { to: "ts", allowLossy: true });
    expect(files[0].path).toBe("bad.ts");
    expect(report.files[0]).toMatchObject({ status: "translated", tier: "T2" });
    expect(report.files[0].losses?.length).toBeGreaterThan(0);
  });

  test("include/exclude/maxFileBytes/from filter per file", () => {
    const input: TreeFile[] = [
      { path: "src/a.py", content: PY_ADD },
      { path: "src/b.rb", content: "def add(a, b)\n  a + b\nend\n" },
      { path: "vendor/c.py", content: PY_ADD },
      { path: "src/big.py", content: PY_ADD + "#".repeat(500) },
    ];
    const { report } = translateTree(input, {
      to: "ts", from: "python", exclude: ["vendor/**"], maxFileBytes: 200,
    });
    expect(report.files.map((f) => [f.path, f.status])).toEqual([
      ["src/a.py", "translated"],
      ["src/b.rb", "copied"],       // other known language, from=python
      ["vendor/c.py", "skipped"],   // exclude
      ["src/big.py", "skipped"],    // size cap
    ]);
    const included = translateTree(input, { to: "ts", include: ["src/**/*.py"] });
    expect(included.files.map((f) => f.path)).toEqual(["src/a.ts", "src/big.ts"]);
  });

  test("output collision never overwrites: later file refused, original kept", () => {
    const { files, report } = translateTree([
      { path: "a.py", content: PY_ADD },
      { path: "a.rb", content: "def add(a, b)\n  a + b\nend\n" },
    ], { to: "ts" });
    expect(files.map((f) => f.path)).toEqual(["a.ts", "a.rb"]);
    expect(report.files[1].status).toBe("refused");
    expect(report.files[1].reason).toContain("collision");
  });

  test("unknown target language throws", () => {
    expect(() => translateTree([], { to: "cobol-ish" })).toThrow(/unknown language/);
  });
});

describe("walkDirectory", () => {
  function fixture(): string {
    const root = tmp();
    put(root, ".gitignore", "*.log\nbuild-output/\n!important.log\n");
    put(root, ".slopignore", "secret.txt\n");
    put(root, "src/main.py", PY_ADD);
    put(root, "src/util/helper.py", PY_ADD);
    put(root, "src/debug.log", "noise\n");
    put(root, "important.log", "keep\n");
    put(root, "secret.txt", "shh\n");
    put(root, "build-output/app.js", "x\n");
    put(root, "node_modules/pkg/index.js", "x\n");
    put(root, "dist/bundle.js", "x\n");
    put(root, ".git/config", "[core]\n");
    put(root, "assets/blob.bin", new Uint8Array([9, 0, 9]));
    symlinkSync(join(root, "src/main.py"), join(root, "link.py"));
    return root;
  }

  test("nested tree, gitignore+slopignore, defaults, symlink, binary", () => {
    const { files, ignored, errors } = walkDirectory(fixture());
    const paths = files.map((f) => f.path);
    expect(errors).toEqual([]);
    expect(paths).toContain("src/main.py");
    expect(paths).toContain("src/util/helper.py");
    expect(paths).toContain("important.log");        // negation re-includes
    expect(paths).toContain("assets/blob.bin");
    expect(paths).not.toContain("src/debug.log");    // *.log
    expect(paths).not.toContain("secret.txt");       // .slopignore
    expect(paths).not.toContain("link.py");          // symlink not followed
    for (const dir of ["node_modules", "dist", "build-output", ".git"])
      expect(ignored).toContain(dir);
    expect(ignored).toContain("src/debug.log");
    const blob = files.find((f) => f.path === "assets/blob.bin")!;
    expect(blob.content).toEqual(new Uint8Array([9, 0, 9]));
    const main = files.find((f) => f.path === "src/main.py")!;
    expect(main.content).toBe(PY_ADD);
  });

  test("size cap + include filter land in ignored", () => {
    const root = tmp();
    put(root, "small.py", "x = 1\n");
    put(root, "big.py", "x = 1\n" + "#".repeat(100));
    put(root, "notes.md", "# hi\n");
    const capped = walkDirectory(root, { maxFileBytes: 50 });
    expect(capped.files.map((f) => f.path)).toEqual(["notes.md", "small.py"]);
    expect(capped.ignored).toContain("big.py");
    const included = walkDirectory(root, { include: ["**/*.py"] });
    expect(included.files.map((f) => f.path)).toEqual(["big.py", "small.py"]);
    expect(included.ignored).toContain("notes.md");
  });
});

describe("writeTree", () => {
  test("writes nested files, creating dirs", () => {
    const out = join(tmp(), "out");
    const written = writeTree(out, [
      { path: "src/pkg/mod.ts", content: "export {};\n" },
      { path: "assets/blob.bin", content: new Uint8Array([0, 1]) },
    ]);
    expect(written).toEqual(["src/pkg/mod.ts", "assets/blob.bin"]);
    expect(readFileSync(join(out, "src/pkg/mod.ts"), "utf8")).toBe("export {};\n");
    expect([...readFileSync(join(out, "assets/blob.bin"))]).toEqual([0, 1]);
  });

  test("refuses traversal and absolute paths, writing nothing", () => {
    const root = tmp();
    const out = join(root, "out");
    for (const bad of ["../evil.txt", "a/../../evil.txt", "/tmp/evil.txt", "C:\\evil.txt", ""])
      expect(() => writeTree(out, [{ path: bad, content: "x" }])).toThrow(/refusing/);
    expect(() => writeTree(out, [
      { path: "ok.txt", content: "x" },
      { path: "../evil.txt", content: "x" },
    ])).toThrow(/refusing/);
    expect(existsSync(join(root, "evil.txt"))).toBe(false);
    expect(existsSync(join(out, "ok.txt"))).toBe(false); // validated before writing
    expect(() => writeTree(out, [
      { path: "a.txt", content: "1" }, { path: "a.txt", content: "2" },
    ])).toThrow(/duplicate/);
  });

  test("refuses symlink escape", () => {
    const root = tmp();
    const out = join(root, "out");
    const outside = join(root, "outside");
    mkdirSync(out, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(out, "link"));
    expect(() => writeTree(out, [{ path: "link/evil.txt", content: "x" }]))
      .toThrow(/symlink/);
    expect(existsSync(join(outside, "evil.txt"))).toBe(false);
  });
});

describe("end to end", () => {
  test("walk -> translate -> write a nested project", () => {
    const root = tmp();
    put(root, "src/main.py", PY_ADD);
    put(root, "src/bad.py", PY_EVAL);
    put(root, "README.md", "# demo\n");
    put(root, "node_modules/junk/index.js", "x\n");
    const walked = walkDirectory(root);
    const { files, report } = translateTree(walked.files, { to: "ts" });
    const out = join(tmp(), "translated");
    writeTree(out, files);
    expect(readFileSync(join(out, "src/main.ts"), "utf8"))
      .toContain("export function add");
    expect(readFileSync(join(out, "src/bad.py"), "utf8")).toBe(PY_EVAL); // refused, kept
    expect(readFileSync(join(out, "README.md"), "utf8")).toBe("# demo\n");
    expect(existsSync(join(out, "node_modules"))).toBe(false);
    expect(report.counts).toMatchObject({ translated: 1, refused: 1, copied: 1 });
  });
});

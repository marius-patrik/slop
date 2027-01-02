// Live LSP-bootstrap proof (§7A.3 / §7A.6 spike measurement):
// harvest Rust from rust-analyzer, Blood from `blood lsp`, and
// TypeScript from typescript-language-server (pinned, via bun x),
// with only the declarative definitions in src/preset-definitions.ts
// as hand-written input. Prints JSON: proposals by classification,
// capabilities, diagnostics-oracle verdicts, the draft definition
// derived from the harvest, hand-written size.
//
//   bun .dev/scripts/lsp-bootstrap-proof.ts [rust|blood|ts|all]
//
// Requires: rust-analyzer on PATH (or ~/.cargo/bin), blood installed
// (~/.blood/bin/blood), bun (fetches the pinned TS server). Missing
// server = named skip, exit 2.
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnLspServer, checkWithLsp } from "../../packages/kernel/src/lsp-client";
import { definitionFromHarvest, harvestViaTransport } from "../../packages/kernel/src/lsp-bootstrap";
import { definitionSize, isDraft } from "../../packages/kernel/src/preset-definition";
import { rustDefinition, bloodDefinition, typescriptDefinition } from "../../packages/kernel/src/preset-definitions";
import type { LanguageDefinition } from "../../packages/kernel/src/preset-definition";

const ROOT = join(process.env.HOME!, "workspace/tmp-work/lsp-proof");
const RUST_SRC = `pub struct Point { pub x: i64, pub y: i64 }
pub enum Shape { Dot, Line { a: Point, b: Point } }
pub fn area(s: &Shape) -> i64 {
    match s {
        Shape::Line { a, b } => (b.x - a.x) * (b.y - a.y),
        Shape::Dot => 0,
    }
}
fn main() { println!("{}", area(&Shape::Dot)); }
`;
const BLOOD_SRC = `namespace app
@derive(Copy)
pub struct Point { x: i64, y: i64 }
@derive(Copy)
pub enum Shape { Dot, Line { a: Point, b: Point } }
pub fn area(s: Shape) -> i64 {
    match s {
        Shape.Line { a, b } => (b.x - a.x) * (b.y - a.y),
        Shape.Dot => 0,
    }
}
test "shapes" {
    assert area(Shape.Dot) == 0
}
`;
const TS_SRC = `export interface Point {
  x: number; y: number; label: string; visible: boolean;
}
export enum ShapeKind { Dot, Line }
export class Segment {
  constructor(public a: Point, public b: Point) {}
  span(): number { return this.b.x - this.a.x; }
}
export function area(p: Point): number { return p.x * p.y; }
const kind: ShapeKind = ShapeKind.Line;
console.log(area({ x: 2, y: 3, label: "p", visible: true }), kind);
`;

function findBin(candidates: string[]): string | null {
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

function onPath(bin: string): boolean {
  return (process.env.PATH ?? "").split(":")
    .some((dir) => dir && existsSync(join(dir, bin)));
}

async function prove(
  def: LanguageDefinition, command: string, args: string[],
  dir: string, file: string, source: string, broken: string,
  probe: { line: number; character: number },
) {
  mkdirSync(join(dir, "src"), { recursive: true });
  if (def.id === "lang/rust")
    writeFileSync(join(dir, "Cargo.toml"),
      `[package]\nname = "lsp-proof"\nversion = "0.1.0"\nedition = "2021"\n`);
  if (def.id === "lang/blood")
    writeFileSync(join(dir, "package.blood"), `Package { name: "app" }\n`);
  if (def.id === "lang/typescript")
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
      compilerOptions: { target: "ES2022", module: "commonjs",
        strict: true, noEmit: true },
      include: ["src"],
    }) + "\n");
  const path = join(dir, "src", file);
  writeFileSync(path, source);
  const uri = `file://${path}`;
  const client = spawnLspServer(command, args,
    { cwd: dir, timeoutMs: 60_000 });
  try {
    const result = await harvestViaTransport(client, {
      language: { id: def.id, name: def.name,
                  extensions: def.identity.extensions },
      uri, source, languageId: def.identity.lsp?.languageId,
      rootUri: `file://${dir}`,
      probePositions: [probe],
      completionPosition: probe,
      diagnosticsWaitMs: 8_000,
      server: { command: [command, ...args].join(" ") },
    });
    // Clean verdict = diagnostics for the harvested file itself
    // (a second copy would duplicate definitions in Blood's namespace).
    const clean = await client.waitDiagnostics(uri, 8_000);
    // Broken verdict: some servers publish [] first, then errors after
    // a check pass (rust-analyzer flycheck). Poll until severity-1
    // appears or the budget runs out; report what actually arrived.
    // Edit the harvested file itself: servers ignore files outside the
    // project (rust-analyzer diagnostics only cover crate modules).
    client.notify("textDocument/didChange", {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: broken }] });
    let brokenDiags = client.diagnostics(uri);
    for (let i = 0; i < 25 && !brokenDiags.some((d) => d.severity === 1); i++) {
      await new Promise((r) => setTimeout(r, 1_000));
      brokenDiags = client.diagnostics(uri);
      if (!brokenDiags.length && i % 5 === 4) {
        // Pull-model diagnostics (rust-analyzer): publish may stay empty.
        const pulled = await client.request("textDocument/diagnostic",
          { textDocument: { uri } }).catch(() => null) as
          { items?: typeof brokenDiags } | null;
        if (pulled?.items?.length) brokenDiags = pulled.items;
      }
    }
    client.notify("textDocument/didChange", {
      textDocument: { uri, version: 3 },
      contentChanges: [{ text: source }] });
    const byClass: Record<string, number> = {};
    for (const p of result.proposals)
      byClass[p.classification] = (byClass[p.classification] ?? 0) + 1;
    // The default add-a-language path, measured: what definition the
    // harvest alone derives (no author semantics => draft: true).
    const harvested = definitionFromHarvest(result, {
      lsp: { command, args, pin: def.identity.lsp?.pin,
             languageId: def.identity.lsp?.languageId },
    });
    return {
      language: def.id, server: result.server,
      capabilities: Object.entries(result.capabilities)
        .filter(([, v]) => v).map(([k]) => k),
      proposals: result.proposals.length, byClass,
      proposalKeys: result.proposals.map((p) => p.key),
      specDraft: result.specDraft, specMissing: result.specMissing,
      warnings: result.warnings.map((w) => `${w.code} ${w.message}`),
      serverRequests: client.serverRequests,
      oracle: {
        cleanErrors: clean.filter((d) => d.severity === 1).length,
        cleanDiagnostics: clean.map((d) => d.message),
        brokenErrors: brokenDiags.filter((d) => d.severity === 1)
          .map((d) => `${d.code ?? ""} ${d.message}`),
      },
      harvestedDefinition: { ...definitionSize(harvested),
        draft: isDraft(harvested),
        calls: harvested.idioms.calls ?? {} },
      handDefinition: definitionSize(def),
    };
  } finally {
    await client.dispose();
  }
}

const which = process.argv[2] ?? "all";
const out: Record<string, unknown> = {};
let skipped = false;

if (which === "all" || which === "rust") {
  const bin = findBin([join(process.env.HOME!, ".cargo/bin/rust-analyzer")]);
  if (!bin) { out.rust = "SKIP rust-analyzer not found"; skipped = true; }
  else out.rust = await prove(rustDefinition, bin, [],
    join(ROOT, "rust"), "main.rs", RUST_SRC,
    "fn main() { let x: i64 = ; }\n",
    { line: 2, character: 8 });
}
if (which === "all" || which === "blood") {
  const bin = findBin([join(process.env.HOME!, ".blood/bin/blood")]);
  if (!bin) { out.blood = "SKIP blood not installed"; skipped = true; }
  else out.blood = await prove(bloodDefinition, bin, ["lsp", "--stdio"],
    join(ROOT, "blood"), "app.blood", BLOOD_SRC,
    "namespace app\npub fn broken() -> i64 { undefined_name }\n",
    { line: 5, character: 8 });
}
if (which === "all" || which === "ts") {
  if (!onPath("bun")) { out.ts = "SKIP bun not on PATH"; skipped = true; }
  else {
    // typescript-language-server refuses to initialize without a
    // typescript installation in the workspace; pin one into the
    // proof workspace (cached after first run).
    const dir = join(ROOT, "typescript");
    mkdirSync(dir, { recursive: true });
    if (!existsSync(join(dir, "node_modules/typescript/package.json"))) {
      writeFileSync(join(dir, "package.json"), JSON.stringify({
        name: "lsp-proof-typescript", private: true,
        dependencies: { typescript: "5.9.3" },
      }) + "\n");
      const install = Bun.spawnSync(["bun", "install"], { cwd: dir });
      if (install.exitCode !== 0)
        throw new Error(`bun install typescript@5.9.3 in ${dir} failed ` +
          `(exit ${install.exitCode}): ${install.stderr.toString().slice(-500)}`);
    }
    out.ts = await prove(typescriptDefinition, "bun",
      ["x", "typescript-language-server@6.1.0", "--stdio"],
      dir, "main.ts", TS_SRC,
      "export function broken(): number { return undefinedName; }\n",
      { line: 10, character: 18 });
  }
}
// Hand-written definition lines (the authoring cost being measured).
const defsSource = readFileSync(
  join(import.meta.dir, "../../packages/kernel/src/preset-definitions.ts"), "utf8");
out.handWritten = {
  presetDefinitionsLines: defsSource.split("\n").length,
  note: "5 languages (rust/blood/typescript/kotlin/swift), data only; compare src/langs/*.ts hand presets + src/convert/frontend+ aot hand code",
};
console.log(JSON.stringify(out, null, 2));
process.exit(skipped ? 2 : 0);

// Crate assembly for Workflow 2: emitted components + support + wf1 stubs
// -> a cargo-checkable Rust crate. wf1 function bodies are stubs here
// (named loss wf2/wf1-stub) until Workflow 1 lands; integration replaces
// the stub tree with real wf1 emission at the same module paths.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ComponentIndex, Loss, Module } from "../ir";
import {
  emitComponent, moduleFile, type EmittedComponent, type Wf1Ref,
} from "./component";
import { rustStr, snake } from "../aot/expr";
import { buildComponentResolver } from "./resolve-components";

export type EmitCrateOptions = {
  outDir: string;
  crateName?: string;
  /** path to surface-node crate (surfaces track) */
  surfaceNodePath: string;
  mainRs?: string;
  extraDeps?: Record<string, string>; // name -> toml value
};

export type EmitCrateResult = {
  components: EmittedComponent[];
  losses: Loss[];
  wf1Stubs: Wf1Ref[];
  files: string[];
};

const supportRs = () => readFileSync(
  join(import.meta.dir, "..", "aot", "support.rs"), "utf8");

function writeModTree(root: string, files: Map<string, string>,
    written: string[]) {
  // files: relative path -> content; generate mod.rs chain
  const dirs = new Set<string>();
  for (const [rel, content] of files) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    written.push(full);
    let d = dirname(rel);
    while (d !== ".") { dirs.add(d); d = dirname(d); }
  }
  const children = new Map<string, Set<string>>();
  const addChild = (dir: string, name: string) => {
    if (!children.has(dir)) children.set(dir, new Set());
    children.get(dir)!.add(name);
  };
  for (const rel of files.keys()) {
    const d = dirname(rel);
    addChild(d === "." ? "" : d, rel.split("/").pop()!.replace(/\.rs$/, ""));
  }
  for (const d of dirs) addChild(dirname(d) === "." ? "" : dirname(d),
    d.split("/").pop()!);
  for (const [dir, names] of children) {
    const rel = dir === "" ? "mod.rs" : `${dir}/mod.rs`;
    if (files.has(rel)) continue;
    // foo.rs + foo/ collision: declare child modules inside foo.rs
    const sibling = dir === "" ? null : `${dir}.rs`;
    if (sibling && files.has(sibling)) {
      const full = join(root, sibling);
      const decls = [...names].sort()
        .map((n) => `pub mod ${n};`).join("\n") + "\n";
      writeFileSync(full, readFileSync(full, "utf8") + "\n" + decls);
      continue;
    }
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, [...names].sort()
      .map((n) => `pub mod ${n};`).join("\n") + "\n");
    written.push(full);
  }
}

export function emitComponents(modules: Module[],
    components: ComponentIndex[]): EmittedComponent[] {
  const known = buildComponentResolver(modules, components);
  const byModule = new Map(modules.map((m) => [m.id, m]));
  const out: EmittedComponent[] = [];
  const seen = new Set<string>();
  for (const comp of components) {
    const mod = byModule.get(comp.module);
    if (!mod) continue;
    const emitted = emitComponent(mod, comp, known);
    const key = `${emitted.rustModule}::${emitted.structName}`;
    if (seen.has(key)) {
      emitted.losses.push({ tier: "T1", construct: "wf2/duplicate-component",
        file: comp.module, line: 1,
        message: `duplicate component ${key} in same module; first emission kept` });
      out.push({ ...emitted, code: "" });
      continue;
    }
    seen.add(key);
    out.push(emitted);
  }
  return out;
}

export function emitCrate(modules: Module[], components: ComponentIndex[],
    opts: EmitCrateOptions): EmitCrateResult {
  const emitted = emitComponents(modules, components);
  const losses = emitted.flatMap((c) => c.losses);
  const wf1Map = new Map<string, Wf1Ref>();
  for (const c of emitted) for (const r of c.wf1Refs)
    wf1Map.set(`${r.module}#${r.name}`, r);
  const stubSeen = new Set<string>();
  const wf1Stubs = [...wf1Map.values()].filter((r) => {
    const key = `${moduleFile(r.module)}#${snake(r.name === "default" ? "default" : r.name)}`;
    if (stubSeen.has(key)) {
      losses.push({ tier: "T1", construct: "wf2/duplicate-stub", file: r.module,
        line: 1, message: `wf1 stub ${key} collides after snake_case; first kept` });
      return false;
    }
    stubSeen.add(key);
    return true;
  });
  for (const r of wf1Stubs)
    losses.push({ tier: "T1", construct: "wf2/wf1-stub", file: r.module,
      line: 1, message: `wf1 function ${r.name} stubbed until Workflow 1 lands` });

  const written: string[] = [];
  const src = join(opts.outDir, "src");
  rmSync(src, { recursive: true, force: true }); // no stale modules
  mkdirSync(src, { recursive: true });

  // components grouped by module file (multiple components per file merge)
  const compFiles = new Map<string, string[]>();
  for (const c of emitted) {
    const rel = moduleFile(c.module);
    if (!compFiles.has(rel)) compFiles.set(rel, []);
    compFiles.get(rel)!.push(c.code);
  }
  const header = "#[allow(unused_imports)]\nuse crate::support::*;\n" +
    "use std::cell::RefCell;\nuse std::rc::Rc;\n\n";
  writeModTree(join(src, "components"),
    new Map([...compFiles].map(([k, v]) => [k, header + v.join("\n")])),
    written);

  // wf1 stubs grouped by module
  const wf1Files = new Map<string, string[]>();
  for (const r of wf1Stubs) {
    const rel = moduleFile(r.module);
    if (!wf1Files.has(rel)) wf1Files.set(rel, [
      "use crate::support::*;\n"]);
    wf1Files.get(rel)!.push(
      `pub fn ${snake(r.name === "default" ? "default" : r.name)}` +
      `(args: &[Value]) -> Value { let _ = args; ` +
      `host(${rustStr("wf1:" + r.module + "#" + r.name)}).call(args) }`);
  }
  writeModTree(join(src, "wf1"),
    new Map([...wf1Files].map(([k, v]) => [k, v.join("\n") + "\n"])),
    written);

  writeFileSync(join(src, "support.rs"), supportRs());
  written.push(join(src, "support.rs"));
  writeFileSync(join(src, "lib.rs"),
    "pub mod support;\npub mod components;\npub mod wf1;\n\n" +
    "/// Child component instance state keyed by tree path, recursive so\n" +
    "/// grandchildren persist across parent re-renders too.\n" +
    "pub type ChildEntry = (std::rc::Rc<std::cell::RefCell<Vec<support::Value>>>,\n" +
    "    ChildStates);\n" +
    "pub type ChildStates = std::rc::Rc<std::cell::RefCell<\n" +
    "    std::collections::HashMap<String, ChildEntry>>>;\n");
  written.push(join(src, "lib.rs"));
  if (opts.mainRs) {
    writeFileSync(join(src, "main.rs"), opts.mainRs);
    written.push(join(src, "main.rs"));
  }
  const deps = [
    `surface-node = { path = ${rustStr(opts.surfaceNodePath)} }`,
    `serde_json = "1"`,
    ...Object.entries(opts.extraDeps ?? {}).map(([k, v]) => `${k} = ${v}`),
  ];
  writeFileSync(join(opts.outDir, "Cargo.toml"),
    `[package]\nname = ${rustStr(opts.crateName ?? "wf2-components")}\n` +
    `version = "0.1.0"\nedition = "2021"\n\n[dependencies]\n` +
    deps.join("\n") + "\n\n[workspace]\n");
  written.push(join(opts.outDir, "Cargo.toml"));
  return { components: emitted, losses, wf1Stubs, files: written };
}

export function lossSummary(losses: Loss[]) {
  const by = new Map<string, { construct: string; tier: string;
    files: Set<string>; occurrences: number }>();
  for (const l of losses) {
    const e = by.get(l.construct) ?? { construct: l.construct, tier: l.tier,
      files: new Set<string>(), occurrences: 0 };
    e.files.add(l.file); e.occurrences++;
    by.set(l.construct, e);
  }
  return [...by.values()]
    .map((e) => ({ construct: e.construct, tier: e.tier,
      files: e.files.size, occurrences: e.occurrences }))
    .sort((a, b) => b.occurrences - a.occurrences);
}

// Full-shell emitter: convert DockFlow's App root (whole shell
// component closure) to a Rust crate that renders the shell tree,
// snapshots it in ratatui, and (feature `rune-shell`) in Rune.
// Usage: bun src/convert/aot-components/shell.ts [outDir] [entryFile]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { componentClosure } from "./closure";
import { emitCrate, lossSummary } from "./emit";
import { deriveRemBase } from "./rem-base";
import { scanAppCss } from "../frontend/project";

const DOCKFLOW = process.env.SLOP_SHELL_APP ?? "/home/hatch/workspace/dockflow";
const SURFACES = join(import.meta.dir, "..", "..", "..", "..", "surfaces");
const tomlPath = (p: string) => p.replace(/\\/g, "/");
export const SHELL_ENTRY = "packages/client/src/App.tsx";

const mainRs = `
use std::collections::BTreeMap;
use dockflow_shell::components::packages::client::src::app::App;
use dockflow_shell::support::*;

fn count(node: &Node, kinds: &mut BTreeMap<String, usize>,
         texts: &mut Vec<String>) {
    *kinds.entry(format!("{:?}", node.kind)).or_default() += 1;
    if let Some(t) = &node.text {
        if !t.trim().is_empty() { texts.push(t.trim().to_string()); }
    }
    for c in &node.children { count(c, kinds, texts); }
}

fn main() {
    // Deep component trees recurse per level; default 8MB stack
    // overflows on the full shell.
    std::thread::Builder::new().stack_size(512 << 20)
        .spawn(run).unwrap().join().unwrap();
}
fn run() {
    __rt_init_class_table();
    // Same 800x500 the surface env renders at: JS breakpoint logic
    // (sidebar auto-collapse, chrome plan) must shed identically.
    __rt_set_viewport(800.0, 500.0);
    let out = std::env::args().nth(1)
        .unwrap_or_else(|| ".".to_string());
    let rendered = std::panic::catch_unwind(|| {
        // Entry point awaits i18nReady before first render
        // (packages/client/src/index.tsx); do the same here or
        // every translated string renders as its raw key.
        eprintln!("stage: i18n");
        let _ = await_value(
            converted_app::packages::client::src::i18n::index::ensureLanguage(
                &[Value::s("en")]));
        let mut app = App::new(Value::obj(vec![]));
        eprintln!("stage: first render");
        let tree = __rt_materialize(app.render());
        eprintln!("stage: effects");
        app.run_effects();
        eprintln!("stage: settle renders");
        // Effects/async (i18n bundle registration, layout ready,
        // lazy panels) settle asynchronously; render until the
        // tree is stable so the snapshot is the settled shell.
        let mut prev = String::new();
        let mut tree = __rt_materialize(app.render());
        for _ in 0..60 {
            let cur = serde_json::to_string(&tree).unwrap_or_default();
            if cur == prev { break; }
            prev = cur;
            std::thread::sleep(std::time::Duration::from_millis(50));
            app.run_effects();
            tree = __rt_materialize(app.render());
        }
        tree
    });
    let tree = match rendered {
        Ok(t) => t,
        Err(e) => {
            let msg = e.downcast_ref::<&str>().map(|s| s.to_string())
                .or_else(|| e.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown panic".to_string());
            eprintln!("SHELL RENDER PANIC: {msg}");
            std::process::exit(3);
        }
    };
    let (mut kinds, mut texts) = (BTreeMap::new(), Vec::new());
    count(&tree, &mut kinds, &mut texts);
    let total: usize = kinds.values().sum();
    println!("shell tree: {total} nodes, {} text nodes", texts.len());
    for (k, n) in &kinds { println!("  kind {k}: {n}"); }
    println!("texts: {:?}", &texts[..texts.len().min(60)]);
    std::fs::write(format!("{out}/shell.tree.json"),
        serde_json::to_string_pretty(&tree).unwrap()).unwrap();
    eprintln!("stage: tui snapshot");
    let state = surface_tui::TuiState {
        env: __rt_surface_env(), ..Default::default() };
    std::fs::write(format!("{out}/tui-shell.txt"),
        surface_tui::snapshot_text(&tree, 200, 50, &state)).unwrap();
    eprintln!("stage: tui losses");
    let losses = surface_tui::losses_with(&tree, &state);
    println!("TUI losses: {}", losses.len());
    let mut by: BTreeMap<String, usize> = BTreeMap::new();
    for l in &losses { *by.entry(l.construct.clone()).or_default() += 1; }
    for (k, n) in &by { println!("  tui loss {k}: {n}"); }
    println!("host log: {:?}", host_log());
}
`;

const runeExample = `
use rune::{AppSpec, Cx, El};
use surface_node::{DispatchEvent, Node};
use surface_rune::{losses_with, to_el_with, Dispatch, RuneState};
use dockflow_shell::components::packages::client::src::app::App;
use dockflow_shell::support::*;

struct State { tree: Node }
impl Dispatch for State {
    fn dispatch(&mut self, ev: DispatchEvent) { eprintln!("dispatch: {ev:?}"); }
}
fn view(s: &State, _: &mut Cx<State>) -> El {
    to_el_with::<State>(&s.tree, &RuneState {
        env: __rt_surface_env(), ..Default::default() })
}
static TREE: std::sync::OnceLock<Node> = std::sync::OnceLock::new();
fn init() -> State {
    __rt_init_class_table();
    __rt_set_viewport(800.0, 500.0);
    if let Some(tree) = TREE.get() { return State { tree: tree.clone() }; }
    let _ = await_value(
        converted_app::packages::client::src::i18n::index::ensureLanguage(
            &[Value::s("en")]));
    let mut app = App::new(Value::obj(vec![]));
    let _ = __rt_materialize(app.render());
    app.run_effects();
    let mut prev = String::new();
    let mut tree = __rt_materialize(app.render());
    for _ in 0..60 {
        let json = serde_json::to_string(&tree).unwrap_or_default();
        if json == prev { break; }
        prev = json;
        std::thread::sleep(std::time::Duration::from_millis(50));
        app.run_effects();
        tree = __rt_materialize(app.render());
    }
    State { tree }
}
fn main() {
    // Render on a big-stack thread (deep tree recursion), then run
    // the window on the main thread with the settled tree.
    let tree = std::thread::Builder::new().stack_size(512 << 20)
        .spawn(|| init().tree).unwrap().join().unwrap();
    let _ = TREE.set(tree.clone());
    let losses = losses_with(&tree, &RuneState {
        env: __rt_surface_env(), ..Default::default() });
    eprintln!("{} named Rune losses", losses.len());
    let mut by: std::collections::BTreeMap<String, usize> =
        std::collections::BTreeMap::new();
    for l in &losses { *by.entry(l.construct.clone()).or_default() += 1; }
    for (k, n) in &by { eprintln!("  loss {k}: {n}"); }
    // 800x500 logical = 1600x1000 PNG, same as the React shell reference.
    // View conversion recurses per tree level too: big-stack thread.
    std::thread::Builder::new().stack_size(512 << 20).spawn(|| {
        rune::run(AppSpec::<State>::new(
            "DockFlow shell (converted)", (800.0, 500.0), init, view));
    }).unwrap().join().unwrap();
}
`;

if (import.meta.main) { await (async () => {
  const outDir = process.argv[2]
    ?? "/home/hatch/workspace/tmp-work/dockflow-shell-crate";
  const entry = process.argv[3] ?? SHELL_ENTRY;
  // App stylesheet: custom classes (.skip-link) and custom
  // properties (--panel-menu-row-height, --titlebar-height-px)
  // resolve from the app's own CSS, same as the driver path.
  // Without this they silently dropped and the shell layout
  // collapsed (visible skip link, zero-height bars, tall rows).
  const appCss = scanAppCss(DOCKFLOW);
  console.log(`app css: ${Object.keys(appCss.cssClasses).length} classes, ` +
    `${Object.keys(appCss.cssVars).length} vars`);
  const closure = componentClosure(DOCKFLOW, [entry], 4000, appCss);
  console.log(`closure: ${closure.files.length} modules, ` +
    `${closure.components.length} components, capped=${closure.capped}, ` +
    `missing=${closure.missing.length}`);
  const remBase = deriveRemBase(DOCKFLOW);
  console.log(`rem base: ${remBase.px}px (${remBase.source})`);
  // Real Workflow 1 functions for everything the shell closure
  // imports (store, settings, layout resolution are data logic, not
  // host stubs): transitive import closure over .ts/.tsx, converted
  // as one functions crate the components crate depends on.
  const { convertFunctions } = await import("../aot/functions");
  const { loadAliases, makeAssetCssReader, makeResolver } =
    await import("../frontend/resolve");
  const { lowerModule } = await import("../frontend/lower");
  const aliases = loadAliases(DOCKFLOW);
  const resolver = makeResolver(DOCKFLOW, aliases);
  const lowerOpts = { ...appCss,
    assetCss: makeAssetCssReader(DOCKFLOW, aliases) };
  // Data-logic scope only: following every barrel import pulls the
  // whole app (6,000+ files). Store/settings/layout live in
  // client+lib; plugin component/function modules already in the
  // shell closure stay, their deeper imports host-stub by name.
  const inScope = (f: string) =>
    f.startsWith("packages/client/src/") ||
    f.startsWith("packages/lib/src/") ||
    f.startsWith("plugins/preferences/") ||
    /^plugins\/[^/]+\/functions\//.test(f) ||
    // JSON imports are data wherever they live (package.json
    // version readout rendered as "[function]" when stubbed).
    /\.(json|ya?ml|toml|md|txt)$/.test(f);
  const wf1Files = new Set<string>(closure.files);
  const wf1Modules = new Map(closure.modules.map((m) => [m.id, m]));
  const queue = [...closure.files];
  while (queue.length && wf1Files.size < 6000) {
    const f = queue.shift()!;
    let src: string;
    try { src = readFileSync(join(DOCKFLOW, f), "utf8"); }
    catch { continue; }
    const { module } = lowerModule(f, src, resolver, lowerOpts);
    wf1Modules.set(f, module);
    for (const imp of module.imports)
      if (imp.resolved && inScope(imp.resolved) && !wf1Files.has(imp.resolved)) {
        wf1Files.add(imp.resolved); queue.push(imp.resolved);
      }
    // Dynamic import() literals (locale bundles, lazy panels) are
    // real dependencies: follow them into the closure or the
    // resolved namespace has nothing to resolve to. Followed even
    // out of static scope (React.lazy targets live in plugin
    // components/; widening static scope to all plugin components
    // blew the closure to the 6000 cap) — their own static imports
    // still obey inScope.
    const dynSpecs = [...src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)]
      .map((m) => m[1]!);
    for (const spec of dynSpecs) {
      const t = resolver(spec, f);
      // Only lazy UI/locale targets: following every dynamic
      // import pulls server/plugin function trees into the shell
      // crate (3288 files, converted-app OOM) for code the shell
      // never renders.
      const lazyUi = t.resolved && (t.resolved.endsWith(".tsx") ||
        /\/(components|i18n|locales?)\//.test(t.resolved) ||
        /\.(json|ya?ml)$/.test(t.resolved));
      if (t.resolved && (inScope(t.resolved) || lazyUi) &&
          !wf1Files.has(t.resolved)) {
        wf1Files.add(t.resolved); queue.push(t.resolved);
      }
    }
    for (const e of module.exports)
      if (e.from) {
        const t = resolver(e.from, f);
        if (t.resolved && inScope(t.resolved) && !wf1Files.has(t.resolved)) {
          wf1Files.add(t.resolved); queue.push(t.resolved);
        }
      }
  }
  console.log(`wf1 closure: ${wf1Files.size} files`);
  const wf1Dir = join(dirname(outDir), "dockflow-shell-functions");
  const wf1 = await convertFunctions(DOCKFLOW, wf1Dir, {
    includeFiles: wf1Files,
    // Split + cap bins: one 3,240-module converted-app crate
    // OOM-kills rustc in the VM (SIGKILL at the 6GB cap).
    splitCrates: true,
    maxModulesPerCrate: 800,
    maxSourceBytesPerCrate: 8_000_000,
    surfaceNodePath: tomlPath(join(SURFACES, "crates/surface-node")),
  });
  console.log(`wf1: ${wf1.modulesEmitted} modules, ` +
    `${wf1.functionsRegistered} registered, ${wf1.losses.length} losses`);
  const result = emitCrate([...wf1Modules.values()], closure.components, {
    appPath: DOCKFLOW,
    remBasePx: remBase.px,
    cssVars: appCss.cssVars,
    cssClasses: appCss.cssClasses,
    cssSelectorRules: appCss.cssSelectorRules,
    outDir, crateName: "dockflow-shell",
    surfaceNodePath: tomlPath(join(SURFACES, "crates/surface-node")),
    wf1: { crateName: "converted-app", path: "../dockflow-shell-functions" },
    mainRs,
    extraDeps: {
      "surface-tui": `{ path = "${tomlPath(join(SURFACES, "crates/surface-tui"))}" }`,
    },
  });
  const cargoToml = join(outDir, "Cargo.toml");
  const toml = readFileSync(cargoToml, "utf8");
  const extra =
    `surface-rune = { path = "${tomlPath(join(SURFACES, "crates/surface-rune"))}", optional = true }\n` +
    `rune = { git = "https://github.com/anomalyco/rune", rev = "ec612a2eae9ed1c13a577b1124bf7c8a426ab6bc", features = ["tooling"], optional = true }\n` +
    `\n[features]\nrune-shell = ["dep:surface-rune", "dep:rune"]\n` +
    `\n[[example]]\nname = "rune_shell"\nrequired-features = ["rune-shell"]\n`;
  writeFileSync(cargoToml, toml.includes("\n[profile.dev]\n")
    ? toml.replace("\n[profile.dev]\n", `\n${extra}\n[profile.dev]\n`)
    : toml.replace("\n[workspace]\n", `\n${extra}\n[workspace]\n`));
  mkdirSync(join(outDir, "examples"), { recursive: true });
  writeFileSync(join(outDir, "examples/rune_shell.rs"), runeExample);
  console.log(`emitted ${result.components.length} components, ` +
    `${result.wf1Stubs.length} wf1 stubs, ${result.losses.length} losses -> ${outDir}`);
  console.log("loss summary:", JSON.stringify(lossSummary(result.losses), null, 1));
})();
}

// Full-shell emitter: convert DockFlow's App root (whole shell
// component closure) to a Rust crate that renders the shell tree,
// snapshots it in ratatui, and (feature `rune-shell`) in Rune.
// Usage: bun src/convert/aot-components/shell.ts [outDir] [entryFile]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { componentClosure } from "./closure";
import { emitCrate, lossSummary } from "./emit";
import { deriveRemBase } from "./rem-base";

const DOCKFLOW = "/home/hatch/workspace/dockflow";
const SURFACES = join(import.meta.dir, "..", "..", "..", "surfaces");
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
    let out = std::env::args().nth(1)
        .unwrap_or_else(|| ".".to_string());
    let rendered = std::panic::catch_unwind(|| {
        let mut app = App::new(Value::obj(vec![]));
        eprintln!("stage: first render");
        let tree = app.render();
        eprintln!("stage: effects");
        app.run_effects();
        eprintln!("stage: second render");
        // Effects may set state (session/layout); render once more so
        // the snapshot is the settled shell, not first paint.
        app.render()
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
    let state = surface_tui::TuiState::default();
    std::fs::write(format!("{out}/tui-shell.txt"),
        surface_tui::snapshot_text(&tree, 200, 50, &state)).unwrap();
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
use surface_rune::{losses, to_el, Dispatch};
use dockflow_shell::components::packages::client::src::app::App;
use dockflow_shell::support::*;

struct State { tree: Node }
impl Dispatch for State {
    fn dispatch(&mut self, ev: DispatchEvent) { eprintln!("dispatch: {ev:?}"); }
}
fn view(s: &State, _: &mut Cx<State>) -> El { to_el::<State>(&s.tree) }
fn init() -> State {
    let mut app = App::new(Value::obj(vec![]));
    let _ = app.render();
    app.run_effects();
    State { tree: app.render() }
}
fn main() {
    let tree = init().tree;
    let losses = losses(&tree);
    eprintln!("{} named Rune losses", losses.len());
    let mut by: std::collections::BTreeMap<String, usize> =
        std::collections::BTreeMap::new();
    for l in &losses { *by.entry(l.construct.clone()).or_default() += 1; }
    for (k, n) in &by { eprintln!("  loss {k}: {n}"); }
    // 800x500 logical = 1600x1000 PNG, same as the React shell reference.
    rune::run(AppSpec::<State>::new("DockFlow shell (converted)", (800.0, 500.0), init, view));
}
`;

if (import.meta.main) {
  const outDir = process.argv[2]
    ?? "/home/hatch/workspace/tmp-work/dockflow-shell-crate";
  const entry = process.argv[3] ?? SHELL_ENTRY;
  const closure = componentClosure(DOCKFLOW, [entry], 4000);
  console.log(`closure: ${closure.files.length} modules, ` +
    `${closure.components.length} components, capped=${closure.capped}, ` +
    `missing=${closure.missing.length}`);
  const remBase = deriveRemBase(DOCKFLOW);
  console.log(`rem base: ${remBase.px}px (${remBase.source})`);
  const result = emitCrate(closure.modules, closure.components, {
    appPath: DOCKFLOW,
    remBasePx: remBase.px,
    outDir, crateName: "dockflow-shell",
    surfaceNodePath: join(SURFACES, "crates/surface-node"),
    mainRs,
    extraDeps: {
      "surface-tui": `{ path = "${join(SURFACES, "crates/surface-tui")}" }`,
    },
  });
  const cargoToml = join(outDir, "Cargo.toml");
  writeFileSync(cargoToml, readFileSync(cargoToml, "utf8")
    .replace("\n[workspace]\n",
      `surface-rune = { path = "${join(SURFACES, "crates/surface-rune")}", optional = true }\n` +
      `rune = { git = "https://github.com/anomalyco/rune", rev = "ec612a2eae9ed1c13a577b1124bf7c8a426ab6bc", features = ["tooling"], optional = true }\n` +
      `\n[features]\nrune-shell = ["dep:surface-rune", "dep:rune"]\n` +
      `\n[[example]]\nname = "rune_shell"\nrequired-features = ["rune-shell"]\n` +
      `\n[workspace]\n`));
  mkdirSync(join(outDir, "examples"), { recursive: true });
  writeFileSync(join(outDir, "examples/rune_shell.rs"), runeExample);
  console.log(`emitted ${result.components.length} components, ` +
    `${result.wf1Stubs.length} wf1 stubs, ${result.losses.length} losses -> ${outDir}`);
  console.log("loss summary:", JSON.stringify(lossSummary(result.losses), null, 1));
}

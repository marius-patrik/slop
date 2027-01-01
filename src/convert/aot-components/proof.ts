// Proof runner: emit real DockFlow components to a Rust crate.
// Usage: bun src/convert/aot-components/proof.ts [outDir] [file...]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAliases, makeResolver } from "../frontend/resolve";
import { lowerModule } from "../frontend/lower";
import { emitCrate, lossSummary } from "./emit";

const DOCKFLOW = "/home/hatch/workspace/dockflow";
const SURFACES = "/home/hatch/workspace/tmp-work/slop-convert-surfaces/surfaces";
export const PROOF_FILES = [
  "packages/client/src/components/panel-empty.tsx",
  "packages/client/src/components/ClipboardButton.tsx",
  "packages/client/src/components/WindowModeIndicator.tsx",
  "packages/client/src/components/PanelStates-error-details.tsx",
  "packages/client/src/components/panel-loading.tsx",
];

const mainRs = `
use wf2_proof::components::packages::client::src::components::{
    panel_loading::PanelLoading,
    panel_states_error_details::ErrorDetails,
};
use wf2_proof::support::*;

fn main() {
    // PanelLoading: props + i18n fallback + effect registration
    let mut loading = PanelLoading::new(Value::obj(vec![
        ("stage", Value::s("Converting pages 3 of 12")),
        ("onCancel", Value::func(|_| { println!("onCancel called"); Value::Undefined })),
    ]));
    let tree = loading.render();
    loading.run_effects();
    println!("=== PanelLoading tree JSON ===");
    println!("{}", serde_json::to_string_pretty(&tree).unwrap());
    println!("=== PanelLoading TUI snapshot (ratatui) ===");
    println!("{}", surface_tui::snapshot_text(&tree, 80, 24,
        &surface_tui::TuiState::default()));
    println!("TUI losses: {}", surface_tui::losses(&tree).len());

    // ErrorDetails: useState + async handler + dispatch -> re-render
    let mut details = ErrorDetails::new(Value::obj(vec![
        ("title", Value::s("Boom")),
        ("message", Value::s("something failed")),
    ]));
    let before = details.render();
    println!("=== ErrorDetails before dispatch ===");
    println!("{}", surface_tui::snapshot_text(&before, 80, 12,
        &surface_tui::TuiState::default()));
    let handlers = details.handler_ids();
    println!("handlers: {:?}", handlers);
    details.dispatch(handlers[0], Value::obj(vec![]));
    let after = details.render();
    println!("=== ErrorDetails after dispatch (state change) ===");
    println!("{}", surface_tui::snapshot_text(&after, 80, 12,
        &surface_tui::TuiState::default()));
    let after_json = serde_json::to_string(&after).unwrap();
    println!("after tree contains 'Copied': {}", after_json.contains("Copied"));
    println!("after tree contains 'Copy report': {}", after_json.contains("Copy report"));
    println!("host log: {:?}", host_log());
}
`;

const runeExample = `
use rune::{AppSpec, Cx, El};
use surface_node::{DispatchEvent, Node};
use surface_rune::{to_el, Dispatch};
use wf2_proof::components::packages::client::src::components::panel_loading::PanelLoading;
use wf2_proof::support::*;

struct State { tree: Node }
impl Dispatch for State {
    fn dispatch(&mut self, ev: DispatchEvent) { eprintln!("dispatch: {ev:?}"); }
}
fn view(s: &State, _: &mut Cx<State>) -> El { to_el::<State>(&s.tree) }
fn init() -> State {
    let mut loading = PanelLoading::new(Value::obj(vec![
        ("stage", Value::s("Converting pages 3 of 12")),
    ]));
    State { tree: loading.render() }
}
fn main() {
    let losses = surface_rune::losses(&init().tree);
    eprintln!("{} named Rune losses", losses.len());
    for l in &losses { eprintln!("  loss {} {:?}: {}", l.construct, l.node_key, l.message); }
    rune::run(AppSpec::<State>::new("DockFlow PanelLoading (Workflow 2)", (800.0, 500.0), init, view));
}
`;

if (import.meta.main) {
  const outDir = process.argv[2] ?? "/home/hatch/workspace/tmp-work/wf2-proof";
  const files = process.argv.slice(3).length ? process.argv.slice(3) : PROOF_FILES;
  const resolver = makeResolver(DOCKFLOW, loadAliases(DOCKFLOW));
  const modules = [], components = [];
  for (const f of files) {
    const r = lowerModule(f, readFileSync(join(DOCKFLOW, f), "utf8"), resolver);
    modules.push(r.module); components.push(...r.components);
  }
  const result = emitCrate(modules, components, {
    outDir, crateName: "wf2-proof",
    surfaceNodePath: join(SURFACES, "crates/surface-node"),
    mainRs,
    extraDeps: {
      "surface-tui": `{ path = "${join(SURFACES, "crates/surface-tui")}" }`,
    },
  });
  // Rune only for the example, behind a feature so bin/lib checks stay fast.
  const cargoToml = join(outDir, "Cargo.toml");
  writeFileSync(cargoToml, readFileSync(cargoToml, "utf8")
    .replace("\n[workspace]\n",
      `surface-rune = { path = "${join(SURFACES, "crates/surface-rune")}", optional = true }\n` +
      `rune = { git = "https://github.com/anomalyco/rune", rev = "ec612a2eae9ed1c13a577b1124bf7c8a426ab6bc", features = ["tooling"], optional = true }\n` +
      `\n[features]\nrune-proof = ["dep:surface-rune", "dep:rune"]\n` +
      `\n[[example]]\nname = "rune_proof"\nrequired-features = ["rune-proof"]\n` +
      `\n[workspace]\n`));
  mkdirSync(join(outDir, "examples"), { recursive: true });
  writeFileSync(join(outDir, "examples/rune_proof.rs"), runeExample);
  console.log(`emitted ${result.components.length} components, ` +
    `${result.wf1Stubs.length} wf1 stubs, ${result.losses.length} losses -> ${outDir}`);
  for (const c of result.components)
    console.log(`  ${c.id}: handlers=[${c.handlers}] effects=${c.effects} ` +
      `stateSlots=${c.stateSlots} losses=${c.losses.length}`);
  console.log("loss summary:", JSON.stringify(lossSummary(result.losses), null, 1));
}

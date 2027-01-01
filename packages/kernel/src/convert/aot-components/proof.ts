// Proof runner: emit real DockFlow components to a Rust crate.
// Usage: bun src/convert/aot-components/proof.ts [outDir] [file...]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAliases, makeResolver } from "../frontend/resolve";
import { lowerModule } from "../frontend/lower";
import { emitCrate, lossSummary } from "./emit";
import { deriveRemBase } from "./rem-base";

const DOCKFLOW = "/home/hatch/workspace/dockflow";
const SURFACES = join(import.meta.dir, "..", "..", "..", "..", "..", "packages", "surfaces");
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
    // Proof harness: force the slow-loading state (useState slot 1, after useTranslation) that
    // the 10s effect timer would set, so the Cancel Button renders.
    loading.state.lock().unwrap()[1] = Value::Bool(true);
    let tree = loading.render();
    loading.run_effects();
    println!("=== PanelLoading tree JSON ===");
    println!("{}", serde_json::to_string_pretty(&tree).unwrap());
    println!("=== PanelLoading TUI snapshot (ratatui) ===");
    println!("{}", surface_tui::snapshot_text(&tree, 80, 24,
        &surface_tui::TuiState::default()));
    println!("TUI losses: {}", surface_tui::losses(&tree).len());
    for l in surface_tui::losses(&tree) {
        println!("  tui loss {} {:?}: {}", l.construct, l.node_key, l.message);
    }
    // Hover/focus state: Cancel Button focused + hovered, variant layers
    // (hover bg, focus-visible ring) resolve into the snapshot.
    let lay = surface_tui::layout(&tree, surface_tui::TuiRect::new(0, 0, 80, 24));
    let btn = lay.focusables.iter().position(|f| f.handler.is_some());
    let state = surface_tui::TuiState { focused: btn, hovered: btn,
        ..surface_tui::TuiState::default() };
    println!("=== PanelLoading TUI snapshot (Cancel focused+hovered) ===");
    println!("{}", surface_tui::snapshot_text(&tree, 80, 24, &state));
    println!("TUI losses (focused+hovered): {}",
        surface_tui::losses_with(&tree, &state).len());
    // Motion frame stepping: skeleton pulse at mid-cycle (t=1000ms of
    // the 2s pulse -> opacity 0.5, colours scaled in cells).
    let mid = surface_tui::TuiState { time_ms: 1000.0,
        ..surface_tui::TuiState::default() };
    println!("=== PanelLoading TUI snapshot (pulse t=1000ms) ===");
    println!("{}", surface_tui::snapshot_text(&tree, 80, 24, &mid));
    let (animated, motion_losses) =
        surface_node::animated_tree(&tree, 1000.0, false);
    println!("animated skeleton opacity at t=1000: {:?}",
        animated.children[0].style.opacity);
    println!("motion losses: {motion_losses:?}");
    // Hover transition interpolation: rest -> hover background at
    // half of the Button's 120ms transition spec.
    let (rest, _) = surface_node::resolved_tree(&tree,
        &surface_node::SurfaceEnv::default(),
        &|_, _| surface_node::NodeState::default());
    let (hover, _) = surface_node::resolved_tree(&tree,
        &surface_node::SurfaceEnv::default(),
        &|_, n| surface_node::NodeState {
            hover: n.attr_str("component") == Some("Button"),
            ..surface_node::NodeState::default() });
    let (mid_hover, _) = surface_node::transition_tree(&rest, &hover, 60.0, false);
    let btn = mid_hover.children.iter()
        .find(|n| n.attr_str("component") == Some("Button")).unwrap();
    println!("button tag/kind: {:?}/{:?} hover-transition bg at 60ms: {:?}",
        btn.attr_str("tag"), btn.kind, btn.style.background);

    // ErrorDetails: useState + async handler + dispatch -> re-render
    let mut details = ErrorDetails::new(Value::obj(vec![
        ("title", Value::s("Boom")),
        ("message", Value::s("something failed")),
    ]));
    let before = details.render();
    println!("=== ErrorDetails tree JSON ===");
    println!("{}", serde_json::to_string_pretty(&before).unwrap());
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
use surface_rune::{losses_with, to_el_with, Dispatch, RuneState};
use wf2_proof::components::packages::client::src::components::panel_loading::PanelLoading;
use wf2_proof::support::*;

struct State { tree: Node }
impl Dispatch for State {
    fn dispatch(&mut self, ev: DispatchEvent) { eprintln!("dispatch: {ev:?}"); }
}
fn view(s: &State, _: &mut Cx<State>) -> El {
    // Cancel Button forced hover+focus: hover/focus-visible variant
    // layers resolve into the snapshot (identical-to-React state proof).
    // SLOP_TIME_MS pins the animation clock (pulse frame stepping);
    // SLOP_TRANSITION_MS reaches hover through the transition spec.
    let env_f32 = |k: &str| std::env::var(k).ok()
        .and_then(|v| v.parse::<f32>().ok());
    let rest = std::env::var("SLOP_REST").is_ok();
    to_el_with::<State>(&s.tree, &RuneState {
        hovered_key: if rest { None } else { Some("Button".to_string()) },
        focused_key: if rest { None } else { Some("Button".to_string()) },
        time_ms: env_f32("SLOP_TIME_MS").unwrap_or(0.0),
        transition_ms: env_f32("SLOP_TRANSITION_MS"),
        ..RuneState::default()
    })
}
fn init() -> State {
    let mut loading = PanelLoading::new(Value::obj(vec![
        ("stage", Value::s("Converting pages 3 of 12")),
        ("onCancel", Value::func(|_| Value::Undefined)),
    ]));
    loading.state.lock().unwrap()[1] = Value::Bool(true);
    State { tree: loading.render() }
}
fn main() {
    let losses = losses_with(&init().tree, &RuneState {
        hovered_key: Some("Button".to_string()),
        focused_key: Some("Button".to_string()),
        ..RuneState::default()
    });
    eprintln!("{} named Rune losses", losses.len());
    for l in &losses { eprintln!("  loss {} {:?}: {}", l.construct, l.node_key, l.message); }
    rune::run(AppSpec::<State>::new("DockFlow PanelLoading (Workflow 2)", (800.0, 500.0), init, view));
}
`;

if (import.meta.main) {
  const outDir = process.argv[2] ?? "/home/hatch/workspace/tmp-work/wf2-proof";
  const files = process.argv.slice(3).length ? process.argv.slice(3) : PROOF_FILES;
  const resolver = makeResolver(DOCKFLOW, loadAliases(DOCKFLOW));
  // Transitive closure: child components (Skeleton/Button via barrel
  // shims) must be in the emission set or they render as placeholders.
  const modules = [], components = [];
  const seen = new Set<string>();
  const queue = [...files];
  while (queue.length && seen.size < 600) {
    const f = queue.shift()!;
    if (seen.has(f)) continue;
    seen.add(f);
    let src: string;
    try { src = readFileSync(join(DOCKFLOW, f), "utf8"); }
    catch { continue; }
    const r = lowerModule(f, src, resolver);
    modules.push(r.module); components.push(...r.components);
    // Only follow imports actually used as JSX tags (child components),
    // plus re-export chains from included barrel modules. Following every
    // import pulls unrelated modules into the proof crate.
    const tags = new Set<string>();
    const scan = (x: any) => {
      if (!x || typeof x !== "object") return;
      if (x.k === "jsx") {
        const t = typeof x.tag === "string" ? x.tag
          : x.tag?.k === "member" && x.tag.object?.k === "name"
            ? x.tag.object.name : null;
        if (t) tags.add(t);
      }
      for (const v of Object.values(x))
        if (Array.isArray(v)) v.forEach(scan); else scan(v);
    };
    scan(r.module.body);
    for (const imp of r.module.imports)
      if (imp.resolved && imp.bindings.some((b) => tags.has(b.local))
          && !seen.has(imp.resolved)) queue.push(imp.resolved);
    for (const e of r.module.exports)
      if (e.from) {
        const t = resolver(e.from, f);
        if (t.resolved && !seen.has(t.resolved)) queue.push(t.resolved);
      }
  }
  console.log(`closure: ${seen.size} modules, ${components.length} components`);
  const remBase = deriveRemBase(DOCKFLOW);
  console.log(`rem base: ${remBase.px}px (${remBase.source})`);
  const result = emitCrate(modules, components, {
    appPath: DOCKFLOW,
    remBasePx: remBase.px,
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

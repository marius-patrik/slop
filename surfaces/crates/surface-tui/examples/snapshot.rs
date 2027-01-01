//! Writes surfaces/snapshots/tui-dockflow-like.txt (run from surfaces/).
use surface_tui::{dockflow_like_tree, losses, snapshot_text, TuiState};

fn main() {
    let tree = dockflow_like_tree();
    let snap = snapshot_text(&tree, 100, 30, &TuiState { focused: Some(0), ..TuiState::default() });
    std::fs::create_dir_all("snapshots").unwrap();
    std::fs::write("snapshots/tui-dockflow-like.txt", &snap).unwrap();
    let ls = losses(&tree);
    let report = serde_json::to_string_pretty(&ls).unwrap();
    std::fs::write("snapshots/tui-dockflow-like.losses.json", report).unwrap();
    print!("{snap}");
    println!("{} named TUI losses", ls.len());
}

//! Writes surfaces/snapshots/tui-app-shell.txt (run from surfaces/).
use surface_tui::{dockflow_like_tree, losses, snapshot_text, TuiState};

fn main() {
    let tree = dockflow_like_tree();
    let snap = snapshot_text(&tree, 100, 30, &TuiState { focused: Some(0), ..TuiState::default() });
    std::fs::create_dir_all("snapshots").unwrap();
    std::fs::write("snapshots/tui-app-shell.txt", &snap).unwrap();
    let ls = losses(&tree);
    let report = serde_json::to_string_pretty(&ls).unwrap();
    std::fs::write("snapshots/tui-app-shell.losses.json", report).unwrap();
    print!("{snap}");
    println!("{} named TUI losses", ls.len());
}

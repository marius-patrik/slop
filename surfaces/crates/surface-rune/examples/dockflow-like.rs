//! Minimal Rune app rendering the DockFlow-like fixture tree through the
//! adapter. Headless: `-- --snap out.png --tree out.json` (debug build).
use rune::{AppSpec, Cx, El};
use surface_node::{DispatchEvent, Node};
use surface_rune::{to_el, Dispatch};

struct State {
    tree: Node,
    log: Vec<DispatchEvent>,
}

impl Dispatch for State {
    fn dispatch(&mut self, ev: DispatchEvent) {
        eprintln!("dispatch: {ev:?}");
        self.log.push(ev);
    }
}

fn view(s: &State, _: &mut Cx<State>) -> El {
    to_el::<State>(&s.tree)
}

fn fixture() -> Node {
    serde_json::from_str(include_str!("../../surface-tui/fixtures/dockflow-like.json"))
        .expect("fixture parses")
}

fn init() -> State {
    State { tree: fixture(), log: Vec::new() }
}

fn main() {
    let losses = surface_rune::losses(&fixture());
    eprintln!("{} named Rune losses", losses.len());
    for l in &losses {
        eprintln!("  loss {} {:?}: {}", l.construct, l.node_key, l.message);
    }
    rune::run(AppSpec::<State>::new(
        "DockFlow (converted surface)",
        (1000.0, 700.0),
        init,
        view,
    ));
}

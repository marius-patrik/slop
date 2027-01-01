//! Demo: load a slop.convert/1 bundle, render its tree as JSON to stdout,
//! dispatch the first onClick handler found, render again.
//! Usage: slop-demo [bundle.json]   (default: embedded Counter bundle)

use slop_runtime::Runtime;
use std::process::ExitCode;

fn main() -> ExitCode {
    let text = match std::env::args().nth(1) {
        Some(path) => match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) => {
                eprintln!("cannot read {path}: {e}");
                return ExitCode::FAILURE;
            }
        },
        None => include_str!("../../examples/counter.json").to_string(),
    };
    let mut rt = match Runtime::from_json(&text) {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };
    for e in &rt.module_errors {
        eprintln!("module error: {e}");
    }
    let tree = match rt.render() {
        Ok(t) => t,
        Err(e) => {
            eprintln!("render: {e}");
            return ExitCode::FAILURE;
        }
    };
    println!("{}", serde_json::to_string_pretty(&tree.to_json()).unwrap());

    // Dispatch first onClick handler in the tree, if any.
    fn first_click(node: &slop_runtime::Node) -> Option<String> {
        if let Some(id) = node.handlers.get("onClick") {
            return Some(id.clone());
        }
        node.children.iter().find_map(first_click)
    }
    if let Some(handler) = first_click(&tree) {
        match rt.dispatch(&handler, serde_json::json!({ "type": "click" })) {
            Ok(tree2) => {
                println!("--- after dispatch {handler} ---");
                println!("{}", serde_json::to_string_pretty(&tree2.to_json()).unwrap());
            }
            Err(e) => {
                eprintln!("dispatch: {e}");
                return ExitCode::FAILURE;
            }
        }
    }
    ExitCode::SUCCESS
}

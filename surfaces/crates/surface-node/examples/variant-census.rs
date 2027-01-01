//! Variant/extra applied counts from a whole-tree census JSON
//! ({variantKeys: {key: occurrences}, extraProps: {prop: occurrences}})
//! produced by emitting every component and counting
//! `variants.insert(...)` / `extra.insert(...)` in the generated Rust.
//! Each key is classified by the canonical resolver under the default
//! env (dark, 1280px viewport, no container) and rest state, plus a
//! hover+focus state pass for state variants. Inactive-in-env is correct
//! CSS behaviour, counted separately from dropped-by-name.
//!
//! Usage: cargo run -p surface-node --example variant-census -- census.json

use surface_node::{resolve_style, Node, NodeState, Style, SurfaceEnv};

fn classify_variant(key: &str, env: &SurfaceEnv, st: &NodeState) -> &'static str {
    let mut node = Node::new(surface_node::Kind::Box);
    node.style.variants.insert(key.to_string(), Box::new(Style::default()));
    // Descendant layers need a matching descendant to land on.
    node.children.push(Node::new(surface_node::Kind::Icon));
    let (_, accounting) = surface_node::resolved_tree(&node, env, &|_, _| st.clone());
    let mut applied = false;
    let mut dropped = false;
    for (_, a, d) in &accounting {
        if a.iter().any(|x| x == key || x == &format!("descendant:{key}")) {
            applied = true;
        }
        if d.iter().any(|(x, _)| x == key) {
            dropped = true;
        }
    }
    if applied { "applied" } else if dropped { "dropped" } else { "inactive" }
}

fn main() {
    let path = std::env::args().nth(1).expect("census.json path");
    let census: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let env = SurfaceEnv::default();
    let rest = NodeState {
        sibling_index: Some(0), sibling_count: Some(2),
        ..NodeState::default()
    };
    let active = NodeState {
        hover: true, focus: true, focus_visible: true, active: true,
        group_hover: true, group_focus: true, peer_hover: true,
        peer_focus: true, peer_checked: true, focus_within: true,
        ..rest.clone()
    };
    let (mut va, mut vi, mut vd) = (0usize, 0usize, 0usize);
    let mut dropped_keys: Vec<(String, usize)> = Vec::new();
    if let Some(keys) = census["variantKeys"].as_object() {
        for (key, count) in keys {
            let n = count.as_u64().unwrap_or(0) as usize;
            // A layer counts applied if it applies in rest OR in the
            // hover/focus state (state variants are applied by surfaces
            // when the state occurs; inactive at rest is not a loss).
            let c = classify_variant(key, &env, &rest);
            let c = if c == "applied" { c }
                else { classify_variant(key, &env, &active) };
            match c {
                "applied" => va += n,
                "inactive" => vi += n,
                _ => { vd += n; dropped_keys.push((key.clone(), n)); }
            }
        }
    }
    let (mut ea, mut ed) = (0usize, 0usize);
    let mut dropped_props: Vec<(String, usize)> = Vec::new();
    if let Some(props) = census["extraProps"].as_object() {
        for (prop, count) in props {
            let n = count.as_u64().unwrap_or(0) as usize;
            let mut node = Node::new(surface_node::Kind::Box);
            // Representative value: length-ish; classification is by
            // property, value only matters for clip/custom props.
            let value = if prop.starts_with("--") { "1px" }
                else if prop == "clip" { "rect(0 0 0 0)" }
                else { "1px" };
            node.style.extra.insert(prop.clone(), value.to_string());
            node.style.transform = Some(format!("translateX(var({prop}, 0))"));
            let r = resolve_style(&node, &env, &rest);
            if r.applied.contains(prop) { ea += n; }
            else { ed += n; dropped_props.push((prop.clone(), n)); }
        }
    }
    dropped_keys.sort_by(|a, b| b.1.cmp(&a.1));
    dropped_props.sort_by(|a, b| b.1.cmp(&a.1));
    println!("variant layers: applied {va}, inactive-in-default-env {vi}, dropped-by-name {vd}");
    println!("extra declarations: applied {ea}, dropped-by-name {ed}");
    println!("top dropped variant keys: {:?}", &dropped_keys[..dropped_keys.len().min(20)]);
    println!("top dropped extra props: {:?}", &dropped_props[..dropped_props.len().min(20)]);
}

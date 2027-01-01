// Converted-side benchmarks. Copied by run.py into the generated proof
// crate as src/bin/bench.rs (real converted PanelLoading/ErrorDetails).
// Usage: bench [--once]
use std::time::Instant;
use wf2_proof::components::packages::client::src::components::{
    panel_loading::PanelLoading, panel_states_error_details::ErrorDetails,
};
use wf2_proof::support::*;

fn stats(mut xs: Vec<f64>) -> String {
    xs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = xs.len();
    format!(
        "{{\"n\":{},\"median\":{:.3},\"p95\":{:.3},\"min\":{:.3},\"max\":{:.3}}}",
        n,
        xs[n / 2],
        xs[((n as f64 * 0.95) as usize).min(n - 1)],
        xs[0],
        xs[n - 1]
    )
}

fn loop_bench(label: &str, iters: usize, batches: usize, mut f: impl FnMut(usize) -> usize) -> String {
    let mut sink = 0usize;
    for i in 0..50 {
        sink += f(i);
    }
    let mut per = Vec::new();
    for _ in 0..batches {
        let t0 = Instant::now();
        for i in 0..iters {
            sink += f(i);
        }
        per.push(t0.elapsed().as_secs_f64() * 1e6 / iters as f64);
    }
    format!(
        "{{\"label\":\"{}\",\"iters\":{},\"batches\":{},\"usPerIter\":{},\"sink\":{}}}",
        label,
        iters,
        batches,
        stats(per),
        sink
    )
}

fn make_loading() -> PanelLoading {
    let mut loading = PanelLoading::new(Value::obj(vec![
        ("stage", Value::s("Converting pages 3 of 12")),
        ("onCancel", Value::func(|_| Value::Undefined)),
    ]));
    loading.state.lock().unwrap()[1] = Value::Bool(true);
    loading
}

fn main() {
    if std::env::args().any(|a| a == "--once") {
        let mut loading = make_loading();
        let tree = loading.render();
        println!("nodes:{}", tree.children.len());
        return;
    }
    let mut out = Vec::new();
    // Render: same component instance re-rendered (React side re-renders
    // same element via renderToString; both exclude mount/paint).
    let mut loading = make_loading();
    out.push(loop_bench("panelLoadingRender", 500, 10, |_| {
        loading.render().children.len()
    }));
    let tree = loading.render();
    out.push(loop_bench("panelLoadingTreeJson", 500, 10, |_| {
        serde_json::to_string(&tree).unwrap().len()
    }));
    out.push(loop_bench("panelLoadingTuiSnapshot80x24", 200, 10, |_| {
        surface_tui::snapshot_text(&tree, 80, 24, &surface_tui::TuiState::default()).len()
    }));
    let mut details = ErrorDetails::new(Value::obj(vec![
        ("title", Value::s("Boom")),
        ("message", Value::s("something failed")),
    ]));
    out.push(loop_bench("errorDetailsRender", 500, 10, |_| {
        details.render().children.len()
    }));
    // Interaction: dispatch handler -> state change -> re-render.
    let handlers = details.handler_ids();
    out.push(loop_bench("errorDetailsDispatchRender", 200, 10, |_| {
        details.dispatch(handlers[0], Value::obj(vec![]));
        details.render().children.len()
    }));
    out.push(loop_bench("jsonRoundTrip1k", 2000, 10, |_| {
        let items: Vec<serde_json::Value> = (0..50)
            .map(|i| serde_json::json!({"id": i, "name": format!("f{i}"), "size": i * 7}))
            .collect();
        let s = serde_json::to_string(&serde_json::json!({"items": items})).unwrap();
        serde_json::from_str::<serde_json::Value>(&s).unwrap()["items"]
            .as_array()
            .unwrap()
            .len()
    }));
    let rss_kb = std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("VmHWM:"))
                .and_then(|l| l.split_whitespace().nth(1).map(|v| v.to_string()))
        })
        .unwrap_or_else(|| "0".into());
    println!(
        "{{\"renders\":[{}],\"peakRssKb\":{}}}",
        out.join(","),
        rss_kb
    );
}

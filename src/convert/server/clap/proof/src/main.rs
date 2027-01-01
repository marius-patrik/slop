// Proof binary: generic builder + registry data + stub dispatch.
// SLOP_CLI_REGISTRY=/path/to/cli-registry.json loads full data instead
// of the embedded fixture; SLOP_CLI_TIMING=1 prints parse/build times.

#[path = "../../builder.rs"]
mod builder;

use builder::{build_cli, build_cli_for_path, run_with, CallOptions, CliData, CliProcedure, DispatchError};
use serde_json::{json, Value};
use std::time::Instant;

fn main() {
    let t0 = Instant::now();
    let text = match std::env::var("SLOP_CLI_REGISTRY") {
        Ok(path) => std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("read {path}: {e}")),
        Err(_) => include_str!("../data.json").to_string(),
    };
    let data: CliData = serde_json::from_str(&text).expect("registry data parses");
    let parse_ms = t0.elapsed().as_secs_f64() * 1000.0;

    if std::env::var("SLOP_CLI_TIMING").is_ok() {
        let segs: Vec<String> = std::env::args().skip(1)
            .take_while(|a| !a.starts_with('-')).collect();
        let t1 = Instant::now();
        let cmd = build_cli_for_path(&data, &segs);
        let lazy_ms = t1.elapsed().as_secs_f64() * 1000.0;
        let t2 = Instant::now();
        let full = build_cli(&data);
        let full_ms = t2.elapsed().as_secs_f64() * 1000.0;
        eprintln!(
            "timing: {} procedures, data parse {parse_ms:.1} ms, lazy tree build {lazy_ms:.1} ms, full tree build {full_ms:.1} ms ({} top-level commands)",
            data.procedures.len(),
            full.get_subcommands().count()
        );
        drop(cmd);
    }

    let mut dispatch = |p: &CliProcedure,
                        input: Value,
                        options: &CallOptions|
     -> Result<Value, DispatchError> {
        if p.id == "files.delete"
            && input.get("path").and_then(|v| v.as_str()) == Some("/protected")
        {
            return Err(DispatchError::new("auth", "host auth required to delete /protected"));
        }
        if p.id == "files.list" {
            return Ok(json!([
                {"name": "main.ts", "type": "file", "size": 4211},
                {"name": "README.md", "type": "file", "size": 812},
                {"name": "src", "type": "directory", "size": 0}
            ]));
        }
        Ok(json!({
            "ok": true,
            "procedure": p.id,
            "kind": p.kind,
            "input": input,
            "remote": options.remote,
            "idempotencyKey": options.idempotency_key,
        }))
    };
    std::process::exit(run_with(&data, &mut dispatch, std::env::args_os()));
}

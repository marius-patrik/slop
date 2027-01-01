// Generic table-driven clap builder for the canonical procedure registry.
//
// This file is hand-written ONCE and emitted verbatim by slop convert.
// It contains no per-procedure code: the whole command tree is built at
// startup from registry data (schema `slop.convert.cli/1`, produced by
// registry-data.ts). Adding a procedure changes data, never this file.
//
// The same pattern applies to the axum surface: PROCEDURES as data plus
// one generic router/handler, instead of one generated route per
// procedure. See .agents/PRD.md §8.

use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::io::Read;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliData {
    pub schema: String,
    #[serde(default)]
    pub schemas: Vec<Value>,
    pub procedures: Vec<CliProcedure>,
    #[serde(default)]
    pub namespaces: Vec<CliNamespace>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliProcedure {
    pub id: String,
    pub path: Vec<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub kind: String,
    pub auth: String,
    #[serde(default)]
    pub effects: Vec<String>,
    #[serde(default)]
    pub about: String,
    #[serde(default)]
    pub long_about: String,
    #[serde(default)]
    pub args: Vec<CliArg>,
    #[serde(default)]
    pub input_schema: Option<usize>,
    #[serde(default)]
    pub source: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliArg {
    pub name: String,
    pub long: String,
    #[serde(rename = "type")]
    pub arg_type: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub help: String,
    #[serde(default)]
    pub value_name: String,
    #[serde(default)]
    pub possible_values: Option<Vec<String>>,
    #[serde(default)]
    pub item_type: Option<String>,
    #[serde(default)]
    pub default_value: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliNamespace {
    pub path: Vec<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub procedures: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    Table,
    Json,
}

#[derive(Debug, Clone)]
pub struct CallOptions {
    pub remote: Option<String>,
    pub idempotency_key: Option<String>,
    pub output: OutputFormat,
}

#[derive(Debug, Clone)]
pub struct DispatchError {
    /// One of: validation, not-found, auth, conflict, gated, remote,
    /// internal. Unknown kinds map to exit code 1.
    pub kind: String,
    pub message: String,
}

impl DispatchError {
    pub fn new(kind: &str, message: impl Into<String>) -> Self {
        Self { kind: kind.to_string(), message: message.into() }
    }
    pub fn exit_code(&self) -> i32 {
        match self.kind.as_str() {
            "validation" => 6,
            "not-found" => 3,
            "auth" => 4,
            "conflict" => 5,
            "gated" => 8,
            "remote" => 7,
            _ => 1,
        }
    }
}

pub type Dispatch<'a> =
    &'a mut dyn FnMut(&CliProcedure, Value, &CallOptions) -> Result<Value, DispatchError>;

// ---------- command tree construction ----------

/// clap's builder wants &'static str; registry data is process-lifetime
/// anyway, so leak each distinct string once at startup. Bounded by
/// registry size (a few MB), never per invocation of a procedure.
fn leak(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

#[derive(Default)]
struct Node {
    children: BTreeMap<String, Node>,
    procedure: Option<usize>,
    aliases: Vec<String>,
    count: usize,
}

fn build_tree(data: &CliData) -> Node {
    let mut root = Node::default();
    for (i, p) in data.procedures.iter().enumerate() {
        let mut node = &mut root;
        for seg in &p.path {
            node.count += 1;
            node = node.children.entry(seg.clone()).or_default();
        }
        node.count += 1;
        node.procedure = Some(i);
        node.aliases = p.aliases.clone();
    }
    for ns in &data.namespaces {
        let mut node = &mut root;
        for seg in &ns.path {
            node = node.children.entry(seg.clone()).or_default();
        }
        if node.procedure.is_none() {
            node.aliases = ns.aliases.clone();
        }
    }
    root
}

fn value_parser_for(arg: &CliArg) -> clap::builder::ValueParser {
    let t = if arg.arg_type == "array" {
        arg.item_type.as_deref().unwrap_or("string")
    } else {
        arg.arg_type.as_str()
    };
    match t {
        "integer" => clap::value_parser!(i64).into(),
        "number" => clap::value_parser!(f64).into(),
        "enum" => clap::builder::PossibleValuesParser::new(
            arg.possible_values.clone().unwrap_or_default().into_iter().map(leak).collect::<Vec<_>>(),
        )
        .into(),
        _ => clap::value_parser!(String).into(),
    }
}

fn humanize(seg: &str) -> String {
    let text = seg.replace('-', " ");
    let mut chars = text.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
        None => text,
    }
}

fn build_arg(arg: &CliArg) -> clap::Arg {
    let help = if arg.help.is_empty() { humanize(&arg.long) } else { arg.help.clone() };
    let mut a = clap::Arg::new(leak(arg.name.clone()))
        .long(leak(arg.long.clone()))
        .help(leak(help.clone()));
    if arg.arg_type == "boolean" {
        a = if arg.default_value.as_deref() == Some("true") {
            a.action(clap::ArgAction::SetFalse)
                .help(leak(format!("{} (default: true; flag sets false)", help)))
        } else {
            a.action(clap::ArgAction::SetTrue)
        };
        return a;
    }
    a = a.value_name(leak(if arg.value_name.is_empty() {
        arg.long.to_uppercase().replace('-', "_")
    } else {
        arg.value_name.clone()
    }));
    a = a.value_parser(value_parser_for(arg));
    if arg.arg_type == "array" {
        a = a.action(clap::ArgAction::Append);
    }
    // Required-ness is applied in procedure_args as
    // required_unless_present_any(["json", "stdin"]).
    if let Some(default) = &arg.default_value {
        a = a.default_value(leak(default.clone()));
    }
    a
}

fn procedure_args(p: &CliProcedure) -> Vec<clap::Arg> {
    // Typed flags are required unless the whole input arrives as JSON.
    let mut args: Vec<clap::Arg> = p
        .args
        .iter()
        .map(|a| {
            let arg = build_arg(a);
            if a.required {
                arg.required_unless_present_any(["json", "stdin"])
            } else {
                arg
            }
        })
        .collect();
    args.push(
        clap::Arg::new("json")
            .long("json")
            .value_name("JSON")
            .help("Full procedure input as JSON (or - for stdin); overrides typed flags"),
    );
    args.push(
        clap::Arg::new("stdin")
            .long("stdin")
            .action(clap::ArgAction::SetTrue)
            .help("Read procedure input JSON from stdin"),
    );
    if p.kind == "mutation" {
        args.push(
            clap::Arg::new("idempotency-key")
                .long("idempotency-key")
                .value_name("KEY")
                .help("Idempotency key: an identical retry returns the stored result"),
        );
    }
    args
}

#[derive(Clone, Copy, PartialEq)]
enum BuildMode<'a> {
    /// Whole tree with args/help (completions, library use).
    Full,
    /// Name + about only: sibling stub for help listings/suggestions.
    Stub,
    /// Full args only along this remaining target path; siblings stubbed.
    /// Keeps startup proportional to one command, not 3,297 procedures.
    Path(&'a [String]),
}

fn build_node(data: &CliData, name: &str, node: &Node, mode: BuildMode) -> clap::Command {
    let mut cmd = clap::Command::new(leak(name.to_string()));
    if !node.aliases.is_empty() {
        cmd = cmd.visible_aliases(node.aliases.iter().cloned().map(leak).collect::<Vec<_>>());
    }
    if let Some(i) = node.procedure {
        let p = &data.procedures[i];
        // Fallback help is derived here, not stored per procedure:
        // data carries doc text only where source had a doc comment.
        let meta = format!(
            "Procedure {} ({}, {} auth). Source: {}.",
            p.id, p.kind, p.auth, p.source
        );
        let (about, long_about) = if p.about.is_empty() {
            let leaf = humanize(p.path.last().map(|s| s.as_str()).unwrap_or(""));
            let ns = p.path[..p.path.len().saturating_sub(1)].join(" ");
            let about = if ns.is_empty() {
                format!("{leaf} ({})", p.kind)
            } else {
                format!("{leaf} ({ns} {})", p.kind)
            };
            let long = format!(
                "{about}. No doc comment in source; description derived \
                 from the procedure id.\n\n{meta}"
            );
            (about, long)
        } else {
            let long = if p.long_about.is_empty() {
                format!("{}\n\n{meta}", p.about)
            } else {
                format!("{}\n\n{meta}", p.long_about)
            };
            (p.about.clone(), long)
        };
        cmd = cmd.about(leak(about)).long_about(leak(long_about));
        let required: Vec<String> = p
            .args
            .iter()
            .filter(|a| a.required)
            .map(|a| {
                if a.arg_type == "boolean" {
                    format!("--{}", a.long)
                } else {
                    format!(
                        "--{} <{}>",
                        a.long,
                        if a.value_name.is_empty() {
                            a.long.to_uppercase().replace('-', "_")
                        } else {
                            a.value_name.clone()
                        }
                    )
                }
            })
            .collect();
        if !required.is_empty() {
            cmd = cmd.override_usage(leak(format!(
                "dockflow {} {} [OPTIONS]",
                p.path.join(" "),
                required.join(" ")
            )));
        }
        if mode != BuildMode::Stub {
            cmd = cmd.args(procedure_args(p));
        }
    } else if !node.children.is_empty() {
        cmd = cmd.about(leak(format!("{} procedures", node.count)));
    }
    if mode != BuildMode::Stub {
        for (child_name, child) in &node.children {
            let child_mode = match mode {
                BuildMode::Full => BuildMode::Full,
                BuildMode::Stub => BuildMode::Stub,
                BuildMode::Path([next, rest @ ..]) => {
                    if next == child_name
                        || child.aliases.iter().any(|a| a == next)
                    {
                        BuildMode::Path(rest)
                    } else {
                        BuildMode::Stub
                    }
                }
                BuildMode::Path([]) => BuildMode::Stub,
            };
            cmd = cmd.subcommand(build_node(data, child_name, child, child_mode));
        }
    }
    if !node.children.is_empty() && mode != BuildMode::Stub {
        cmd = cmd.subcommand_required(node.procedure.is_none()).arg_required_else_help(true);
    }
    cmd
}

/// Build the full clap command tree from registry data.
pub fn build_cli(data: &CliData) -> clap::Command {
    build_root(data, BuildMode::Full)
}

/// Build only the subtree needed to run/help `path` (aliases allowed):
/// full args on the target, name+about stubs for siblings.
pub fn build_cli_for_path(data: &CliData, path: &[String]) -> clap::Command {
    build_root(data, BuildMode::Path(path))
}

fn build_root(data: &CliData, mode: BuildMode) -> clap::Command {
    let tree = build_tree(data);
    let mut cmd = clap::Command::new("dockflow")
        .about("DockFlow procedure CLI")
        .long_about(leak(format!(
            "Every DockFlow procedure as a subcommand, derived from the \
             canonical registry ({} procedures). Typed flags come from each \
             procedure's input schema; --json accepts the full input, \
             --output json prints machine-readable output.",
            data.procedures.len()
        )))
        .arg(
            clap::Arg::new("remote")
                .long("remote")
                .value_name("URL")
                .help("Call a remote DockFlow server instead of the local runtime")
                .global(true),
        )
        .arg(
            clap::Arg::new("output")
                .long("output")
                .value_name("FORMAT")
                .value_parser(["table", "json"])
                .default_value("table")
                .help("Output format")
                .global(true),
        )
        .subcommand_required(true)
        .arg_required_else_help(true);
    for (name, child) in &tree.children {
        let child_mode = match mode {
            BuildMode::Full => BuildMode::Full,
            BuildMode::Stub => BuildMode::Stub,
            BuildMode::Path([next, rest @ ..]) => {
                if next == name || child.aliases.iter().any(|a| a == next) {
                    BuildMode::Path(rest)
                } else {
                    BuildMode::Stub
                }
            }
            BuildMode::Path([]) => BuildMode::Stub,
        };
        cmd = cmd.subcommand(build_node(data, name, child, child_mode));
    }
    if !tree.children.contains_key("completions") {
        cmd = cmd.subcommand(
            clap::Command::new("completions")
                .about("Generate shell completions")
                .arg(
                    clap::Arg::new("shell")
                        .value_name("SHELL")
                        .value_parser(["bash", "zsh", "fish", "powershell", "elvish"])
                        .required(true)
                        .help("Shell to generate completions for"),
                ),
        );
    }
    cmd
}

// ---------- dispatch ----------

fn canonical_segment(data: &CliData, parent: &[String], segment: &str) -> String {
    // Resolve an alias invocation back to the canonical path segment.
    for p in &data.procedures {
        if p.path.len() == parent.len() + 1
            && p.path[..parent.len()] == *parent
            && p.aliases.iter().any(|a| a == segment)
        {
            return p.path[parent.len()].clone();
        }
    }
    for ns in &data.namespaces {
        if ns.path.len() == parent.len() + 1
            && ns.path[..parent.len()] == *parent
            && ns.aliases.iter().any(|a| a == segment)
        {
            return ns.path[parent.len()].clone();
        }
    }
    segment.to_string()
}

fn typed_value(matches: &clap::ArgMatches, arg: &CliArg) -> Option<Result<Value, DispatchError>> {
    use clap::parser::ValueSource;
    let source = matches.value_source(&arg.name);
    if source.is_none() {
        return None;
    }
    if arg.arg_type == "boolean" {
        if source == Some(ValueSource::CommandLine) || arg.default_value.is_some() {
            return Some(Ok(Value::Bool(matches.get_flag(&arg.name))));
        }
        return None;
    }
    if source != Some(ValueSource::CommandLine) && source != Some(ValueSource::DefaultValue) {
        return None;
    }
    let parse_json = |s: &String| {
        serde_json::from_str::<Value>(s).map_err(|e| {
            DispatchError::new("validation", format!("--{}: invalid JSON: {e}", arg.long))
        })
    };
    let value = match arg.arg_type.as_str() {
        "integer" => matches.get_one::<i64>(&arg.name).map(|v| Ok(Value::from(*v))),
        "number" => matches
            .get_one::<f64>(&arg.name)
            .map(|v| Ok(serde_json::Number::from_f64(*v).map_or(Value::Null, Value::Number))),
        "array" => {
            let item = arg.item_type.as_deref().unwrap_or("string");
            let items: Vec<Value> = match item {
                "integer" => matches
                    .get_many::<i64>(&arg.name)
                    .map(|vs| vs.map(|v| Value::from(*v)).collect())
                    .unwrap_or_default(),
                "number" => matches
                    .get_many::<f64>(&arg.name)
                    .map(|vs| {
                        vs.map(|v| {
                            serde_json::Number::from_f64(*v).map_or(Value::Null, Value::Number)
                        })
                        .collect()
                    })
                    .unwrap_or_default(),
                _ => matches
                    .get_many::<String>(&arg.name)
                    .map(|vs| vs.map(|v| Value::String(v.clone())).collect())
                    .unwrap_or_default(),
            };
            if items.is_empty() { None } else { Some(Ok(Value::Array(items))) }
        }
        "json" => matches.get_one::<String>(&arg.name).map(parse_json),
        _ => matches
            .get_one::<String>(&arg.name)
            .map(|v| Ok(Value::String(v.clone()))),
    };
    value
}

fn collect_input(
    p: &CliProcedure,
    matches: &clap::ArgMatches,
) -> Result<Value, DispatchError> {
    let mut input = Map::new();
    for arg in &p.args {
        if let Some(v) = typed_value(matches, arg) {
            input.insert(arg.name.clone(), v?);
        }
    }
    let mut whole: Option<Value> = None;
    if let Some(json) = matches.get_one::<String>("json") {
        let text = if json == "-" {
            let mut buf = String::new();
            std::io::stdin().read_to_string(&mut buf).map_err(|e| {
                DispatchError::new("validation", format!("reading stdin: {e}"))
            })?;
            buf
        } else {
            json.clone()
        };
        whole = Some(serde_json::from_str(&text).map_err(|e| {
            DispatchError::new("validation", format!("--json: invalid JSON: {e}"))
        })?);
    } else if matches.get_flag("stdin") {
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| DispatchError::new("validation", format!("reading stdin: {e}")))?;
        if !buf.trim().is_empty() {
            whole = Some(serde_json::from_str(&buf).map_err(|e| {
                DispatchError::new("validation", format!("stdin: invalid JSON: {e}"))
            })?);
        }
    }
    match whole {
        Some(Value::Object(obj)) => {
            // --json overrides typed flags field by field.
            for (k, v) in obj {
                input.insert(k, v);
            }
            Ok(Value::Object(input))
        }
        Some(other) => {
            if p.args.len() == 1 && p.args[0].name == "value" && input.is_empty() {
                Ok(other)
            } else if input.is_empty() {
                Ok(other)
            } else {
                Err(DispatchError::new(
                    "validation",
                    "--json must be an object when combined with typed flags",
                ))
            }
        }
        None => Ok(Value::Object(input)),
    }
}

/// Render a procedure result as table (default) or JSON.
pub fn render_output(value: &Value, format: OutputFormat) -> String {
    if format == OutputFormat::Json {
        return serde_json::to_string_pretty(value).unwrap_or_else(|_| "null".into());
    }
    match value {
        Value::Null => "(no output)".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(rows) if rows.iter().all(|r| r.is_object()) && !rows.is_empty() => {
            let mut cols: Vec<String> = Vec::new();
            for row in rows {
                for k in row.as_object().unwrap().keys() {
                    if !cols.contains(k) {
                        cols.push(k.clone());
                    }
                }
            }
            let cell = |v: Option<&Value>| -> String {
                let s = match v {
                    None | Some(Value::Null) => String::new(),
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                };
                if s.chars().count() > 40 {
                    format!("{}...", s.chars().take(37).collect::<String>())
                } else {
                    s
                }
            };
            let widths: Vec<usize> = cols
                .iter()
                .map(|c| {
                    rows.iter()
                        .map(|r| cell(r.get(c)).chars().count())
                        .max()
                        .unwrap_or(0)
                        .max(c.chars().count())
                })
                .collect();
            let mut out = String::new();
            let line = |cells: &[String]| -> String {
                cells
                    .iter()
                    .zip(&widths)
                    .map(|(c, w)| format!("{c:<w$}"))
                    .collect::<Vec<_>>()
                    .join("  ")
                    .trim_end()
                    .to_string()
            };
            out.push_str(&line(&cols));
            out.push('\n');
            out.push_str(&line(&widths.iter().map(|w| "-".repeat(*w)).collect::<Vec<_>>()));
            for row in rows {
                out.push('\n');
                out.push_str(&line(
                    &cols.iter().map(|c| cell(row.get(c))).collect::<Vec<_>>(),
                ));
            }
            out
        }
        Value::Array(items) => items
            .iter()
            .map(|i| render_output(i, OutputFormat::Table))
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(obj) => obj
            .iter()
            .map(|(k, v)| {
                let s = match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                format!("{k}: {s}")
            })
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

/// Positional command segments from argv, skipping global flag values.
/// Stops at the first leaf flag; unknown shapes yield what was found and
/// clap produces the error from the stubbed sibling tree.
fn invoked_segments(argv: &[std::ffi::OsString]) -> Vec<String> {
    let mut segments = Vec::new();
    let mut i = 1;
    while i < argv.len() {
        let tok = argv[i].to_string_lossy();
        if tok == "--remote" || tok == "--output" {
            i += 2;
            continue;
        }
        if tok.starts_with('-') {
            break;
        }
        segments.push(tok.into_owned());
        i += 1;
        if segments.len() >= 6 {
            break;
        }
    }
    segments
}

/// Parse argv, dispatch to the resolved procedure, print output.
/// Returns the process exit code (clap usage errors: 2, help: 0,
/// dispatch errors mapped by kind — see DispatchError::exit_code).
pub fn run(data: &CliData, dispatch: Dispatch) -> i32 {
    run_with(data, dispatch, std::env::args_os())
}

pub fn run_with<I, T>(data: &CliData, dispatch: Dispatch, argv: I) -> i32
where
    I: IntoIterator<Item = T>,
    T: Into<std::ffi::OsString> + Clone,
{
    let argv: Vec<std::ffi::OsString> = argv.into_iter().map(|a| a.into()).collect();
    // Lazy tree: full build only for completions (needs every command);
    // otherwise full args only along the invoked path.
    let segments = invoked_segments(&argv);
    let mut cmd = if segments.first().map(|s| s.as_str()) == Some("completions") {
        build_cli(data)
    } else {
        build_cli_for_path(data, &segments)
    };
    let matches = match cmd.try_get_matches_from_mut(argv) {
        Ok(m) => m,
        Err(e) => {
            let _ = e.print();
            return e.exit_code();
        }
    };
    if let Some(("completions", sub)) = matches.subcommand() {
        let shell = sub.get_one::<String>("shell").unwrap().as_str();
        let shell = match shell {
            "bash" => clap_complete::Shell::Bash,
            "zsh" => clap_complete::Shell::Zsh,
            "fish" => clap_complete::Shell::Fish,
            "powershell" => clap_complete::Shell::PowerShell,
            _ => clap_complete::Shell::Elvish,
        };
        clap_complete::generate(shell, &mut cmd, "dockflow", &mut std::io::stdout());
        return 0;
    }
    // Walk the subcommand chain to the leaf procedure.
    let mut path: Vec<String> = Vec::new();
    let mut current = &matches;
    while let Some((name, sub)) = current.subcommand() {
        path.push(canonical_segment(data, &path, name));
        current = sub;
    }
    let Some(p) = data.procedures.iter().find(|p| p.path == path) else {
        eprintln!("error: no procedure at `{}`", path.join(" "));
        return 2;
    };
    let output = match current.get_one::<String>("output").map(|s| s.as_str()) {
        Some("json") => OutputFormat::Json,
        _ => OutputFormat::Table,
    };
    let options = CallOptions {
        remote: current.get_one::<String>("remote").cloned(),
        idempotency_key: if p.kind == "mutation" {
            current.get_one::<String>("idempotency-key").cloned()
        } else {
            None
        },
        output,
    };
    let input = match collect_input(p, current) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("error: {}", e.message);
            return e.exit_code();
        }
    };
    match dispatch(p, input, &options) {
        Ok(value) => {
            println!("{}", render_output(&value, output));
            0
        }
        Err(e) => {
            eprintln!("error: {} ({})", e.message, e.kind);
            e.exit_code()
        }
    }
}

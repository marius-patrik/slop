//! slop-sdk: std-only function registry + JSON-lines stdio server.
//!
//! A server registers its functions in a [`Registry`] (see
//! [`slop_function!`]), keeps state in a handler closure, and calls
//! [`serve_stdio`]. Protocol: one JSON object per line in each direction.
//!
//! ```text
//! -> {"id":1,"method":"manifest","params":{}}
//! <- {"id":1,"result":[{"name":"counter_get","description":"...","params":[]}]}
//! -> {"id":2,"method":"counter_add","params":{"amount":5}}
//! <- {"id":2,"result":{"count":5}}
//! -> {"id":3,"method":"nope","params":{}}
//! <- {"id":3,"error":"unknown method: nope"}
//! ```
//!
//! The built-in `manifest` method returns the registered functions list.
//! No external crates, no network.

pub mod json;

pub use json::Json;

/// `#[slop::function]` (with `use slop_sdk as slop;`): declare a fn once,
/// get `<NAME>_SLOP_DEF` signature metadata plus a `<name>_slop_dispatch`
/// JSON dispatcher generated from the signature. See the `slop-macros`
/// crate docs for supported types.
pub use slop_macros::function;

/// Convert a JSON value into a typed parameter. Implemented for the types
/// `#[slop::function]` supports; `KIND` is the manifest kind tag.
pub trait FromJson: Sized {
    const KIND: &'static str;
    fn from_json(value: &Json) -> Option<Self>;
}

/// Convert a return value into JSON. Implemented for the types
/// `#[slop::function]` supports as returns.
pub trait IntoJson {
    fn into_json(self) -> Json;
}

macro_rules! from_json_int {
    ($($ty:ty),* $(,)?) => {$(
        impl FromJson for $ty {
            const KIND: &'static str = "number";
            fn from_json(value: &Json) -> Option<Self> {
                value.as_i64().and_then(|n| <$ty>::try_from(n).ok())
            }
        }
        impl IntoJson for $ty {
            fn into_json(self) -> Json {
                match i64::try_from(self) {
                    Ok(n) => Json::Int(n),
                    // Only reachable for u64/usize above i64::MAX: degrade
                    // to f64 rather than wrapping.
                    Err(_) => Json::Num(self as f64),
                }
            }
        }
    )*};
}
from_json_int!(i64, i32, u64, u32, usize);

impl FromJson for f64 {
    const KIND: &'static str = "number";
    fn from_json(value: &Json) -> Option<Self> {
        value.as_f64()
    }
}
impl IntoJson for f64 {
    fn into_json(self) -> Json {
        Json::Num(self)
    }
}

impl FromJson for bool {
    const KIND: &'static str = "boolean";
    fn from_json(value: &Json) -> Option<Self> {
        match value {
            Json::Bool(flag) => Some(*flag),
            _ => None,
        }
    }
}
impl IntoJson for bool {
    fn into_json(self) -> Json {
        Json::Bool(self)
    }
}

impl FromJson for String {
    const KIND: &'static str = "string";
    fn from_json(value: &Json) -> Option<Self> {
        value.as_str().map(str::to_string)
    }
}
impl IntoJson for String {
    fn into_json(self) -> Json {
        Json::Str(self)
    }
}
impl IntoJson for &str {
    fn into_json(self) -> Json {
        Json::Str(self.to_string())
    }
}

impl FromJson for Json {
    const KIND: &'static str = "any";
    fn from_json(value: &Json) -> Option<Self> {
        Some(value.clone())
    }
}
impl IntoJson for Json {
    fn into_json(self) -> Json {
        self
    }
}

impl IntoJson for () {
    fn into_json(self) -> Json {
        Json::Null
    }
}

impl<T: IntoJson> IntoJson for Option<T> {
    fn into_json(self) -> Json {
        match self {
            Some(value) => value.into_json(),
            None => Json::Null,
        }
    }
}

use std::io::{self, BufRead, Write};

/// One declared parameter of a function.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParamDef {
    pub name: &'static str,
    /// Free-form kind tag, e.g. `"number"`, `"string"`, `"boolean"`.
    pub kind: &'static str,
    pub required: bool,
}

/// One registered function.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FunctionDef {
    pub name: &'static str,
    pub description: &'static str,
    pub params: &'static [ParamDef],
}

/// The set of functions a server exposes.
#[derive(Debug, Clone, Default)]
pub struct Registry {
    pub functions: Vec<FunctionDef>,
}

impl Registry {
    pub fn new() -> Registry {
        Registry {
            functions: Vec::new(),
        }
    }

    pub fn register(&mut self, function: FunctionDef) {
        self.functions.push(function);
    }

    pub fn find(&self, name: &str) -> Option<&FunctionDef> {
        self.functions.iter().find(|function| function.name == name)
    }

    /// The `manifest` result: `[{name, description, params: [{name, kind, required}]}]`.
    pub fn manifest_json(&self) -> Json {
        Json::Arr(
            self.functions
                .iter()
                .map(|function| {
                    Json::obj(vec![
                        (
                            "name".to_string(),
                            Json::Str(function.name.to_string()),
                        ),
                        (
                            "description".to_string(),
                            Json::Str(function.description.to_string()),
                        ),
                        (
                            "params".to_string(),
                            Json::Arr(
                                function
                                    .params
                                    .iter()
                                    .map(|param| {
                                        Json::obj(vec![
                                            (
                                                "name".to_string(),
                                                Json::Str(
                                                    param.name.to_string(),
                                                ),
                                            ),
                                            (
                                                "kind".to_string(),
                                                Json::Str(
                                                    param.kind.to_string(),
                                                ),
                                            ),
                                            (
                                                "required".to_string(),
                                                Json::Bool(param.required),
                                            ),
                                        ])
                                    })
                                    .collect(),
                            ),
                        ),
                    ])
                })
                .collect(),
        )
    }
}

/// Register a function on a registry.
///
/// ```ignore
/// slop_function!(registry, "counter_add", "Add amount to the count",
///                [("amount", "number", true)]);
/// slop_function!(registry, "counter_get", "Return the current count");
/// ```
#[macro_export]
macro_rules! slop_function {
    ($registry:expr, $name:expr, $description:expr) => {
        $crate::slop_function!($registry, $name, $description, [])
    };
    ($registry:expr, $name:expr, $description:expr,
     [$(($param_name:expr, $param_kind:expr, $param_required:expr)),* $(,)?]) => {{
        static PARAMS: &[$crate::ParamDef] = &[$(
            $crate::ParamDef {
                name: $param_name,
                kind: $param_kind,
                required: $param_required,
            }
        ),*];
        $registry.register($crate::FunctionDef {
            name: $name,
            description: $description,
            params: PARAMS,
        });
    }};
}

/// Server handler: `(method, params) -> result`. State lives in the closure.
pub type Handler = Box<dyn FnMut(&str, &Json) -> Result<Json, String>>;

fn ok_response(id: Json, result: Json) -> Json {
    Json::obj(vec![
        ("id".to_string(), id),
        ("result".to_string(), result),
    ])
}

fn error_response(id: Json, message: &str) -> Json {
    Json::obj(vec![
        ("id".to_string(), id),
        ("error".to_string(), Json::Str(message.to_string())),
    ])
}

/// Dispatch one parsed request `{id, method, params}` to a response
/// `{id, result}` or `{id, error}`. Handles the built-in `manifest`
/// method and rejects methods that are not in the registry before the
/// handler ever sees them.
pub fn dispatch(
    registry: &Registry,
    handler: &mut dyn FnMut(&str, &Json) -> Result<Json, String>,
    request: &Json,
) -> Json {
    let id = request.get("id").cloned().unwrap_or(Json::Null);
    let method = match request.get("method").and_then(Json::as_str) {
        Some(method) => method.to_string(),
        None => return error_response(id, "missing or invalid method"),
    };
    if method == "manifest" {
        return ok_response(id, registry.manifest_json());
    }
    if registry.find(&method).is_none() {
        return error_response(id, &format!("unknown method: {method}"));
    }
    let params = request
        .get("params")
        .cloned()
        .unwrap_or_else(|| Json::obj(Vec::new()));
    match handler(&method, &params) {
        Ok(result) => ok_response(id, result),
        Err(message) => error_response(id, &message),
    }
}

/// Serve JSON-lines requests on stdin until EOF, writing one JSON-lines
/// response per request to stdout (flushed per line). Blank lines are
/// skipped; malformed JSON gets `{id: null, error: ...}` and serving
/// continues.
pub fn serve_stdio(
    registry: &Registry,
    handler: &mut dyn FnMut(&str, &Json) -> Result<Json, String>,
) -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut lines = stdin.lock().lines();
    let mut out = stdout.lock();
    while let Some(line) = lines.next() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let response = match Json::parse(&line) {
            Ok(request) => dispatch(registry, handler, &request),
            Err(message) => {
                error_response(Json::Null, &format!("invalid JSON: {message}"))
            }
        };
        writeln!(out, "{}", response.stringify())?;
        out.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counter_registry() -> Registry {
        let mut registry = Registry::new();
        slop_function!(
            registry,
            "counter_add",
            "Add amount to the count",
            [("amount", "number", true)]
        );
        slop_function!(registry, "counter_get", "Return the current count");
        registry
    }

    fn request(text: &str) -> Json {
        Json::parse(text).expect("request json")
    }

    #[test]
    fn manifest_lists_registered_functions() {
        let registry = counter_registry();
        let mut handler = |_: &str, _: &Json| -> Result<Json, String> {
            Err("handler must not run for manifest".to_string())
        };
        let response = dispatch(
            &registry,
            &mut handler,
            &request(r#"{"id":1,"method":"manifest","params":{}}"#),
        );
        assert_eq!(response.get("id"), Some(&Json::Int(1)));
        let result = response.get("result").expect("result");
        match result {
            Json::Arr(functions) => {
                assert_eq!(functions.len(), 2);
                assert_eq!(
                    functions[0].get("name").and_then(Json::as_str),
                    Some("counter_add")
                );
                match functions[0].get("params") {
                    Some(Json::Arr(params)) => {
                        assert_eq!(params.len(), 1);
                        assert_eq!(
                            params[0].get("name").and_then(Json::as_str),
                            Some("amount")
                        );
                        assert_eq!(
                            params[0].get("required"),
                            Some(&Json::Bool(true))
                        );
                    }
                    other => panic!("expected params array, got {other:?}"),
                }
            }
            other => panic!("expected manifest array, got {other:?}"),
        }
    }

    #[test]
    fn dispatch_calls_handler_with_state() {
        let registry = counter_registry();
        let mut count: i64 = 0;
        let mut handler = move |method: &str,
                                params: &Json|
              -> Result<Json, String> {
            match method {
                "counter_add" => {
                    let amount = params
                        .get("amount")
                        .and_then(Json::as_i64)
                        .ok_or_else(|| {
                            "missing required param: amount".to_string()
                        })?;
                    count += amount;
                    Ok(Json::obj(vec![(
                        "count".to_string(),
                        Json::Int(count),
                    )]))
                }
                "counter_get" => Ok(Json::obj(vec![(
                    "count".to_string(),
                    Json::Int(count),
                )])),
                other => Err(format!("unknown method: {other}")),
            }
        };
        let added = dispatch(
            &registry,
            &mut handler,
            &request(r#"{"id":"a","method":"counter_add","params":{"amount":5}}"#),
        );
        assert_eq!(added.get("id").and_then(Json::as_str), Some("a"));
        assert_eq!(
            added
                .get("result")
                .and_then(|result| result.get("count"))
                .and_then(Json::as_i64),
            Some(5)
        );
        let got = dispatch(
            &registry,
            &mut handler,
            &request(r#"{"id":2,"method":"counter_get","params":{}}"#),
        );
        assert_eq!(
            got.get("result")
                .and_then(|result| result.get("count"))
                .and_then(Json::as_i64),
            Some(5)
        );
    }

    #[test]
    fn dispatch_unknown_method_and_handler_error() {
        let registry = counter_registry();
        let mut handler = |_: &str, _: &Json| -> Result<Json, String> {
            Err("missing required param: amount".to_string())
        };
        let unknown = dispatch(
            &registry,
            &mut handler,
            &request(r#"{"id":3,"method":"nope","params":{}}"#),
        );
        assert_eq!(
            unknown.get("error").and_then(Json::as_str),
            Some("unknown method: nope")
        );
        let failed = dispatch(
            &registry,
            &mut handler,
            &request(r#"{"id":4,"method":"counter_add","params":{}}"#),
        );
        assert_eq!(
            failed.get("error").and_then(Json::as_str),
            Some("missing required param: amount")
        );
        let malformed = dispatch(
            &registry,
            &mut handler,
            &request(r#"{"id":5,"params":{}}"#),
        );
        assert_eq!(
            malformed.get("error").and_then(Json::as_str),
            Some("missing or invalid method")
        );
    }
}

//! `#[slop::function]` end to end: metadata const + generated dispatch,
//! for free fns and for stateful methods.

use slop_sdk as slop;
use slop_sdk::{Json, Registry};

/// Add two numbers.
#[slop::function]
fn add(a: i64, b: i64) -> i64 {
    a + b
}

#[slop::function(name = "greet", description = "Greet someone")]
fn greet_impl(name: &str, shout: Option<bool>) -> String {
    if shout.unwrap_or(false) {
        format!("HELLO {name}")
    } else {
        format!("hello {name}")
    }
}

#[slop::function(description = "Divide, or error on zero")]
fn divide(a: f64, b: f64) -> Result<f64, String> {
    if b == 0.0 {
        Err("division by zero".to_string())
    } else {
        Ok(a / b)
    }
}

#[derive(Default)]
struct Counter {
    count: i64,
}

impl Counter {
    #[slop::function(name = "counter_add", description = "Add amount to the count")]
    fn add(&mut self, amount: i64) -> Json {
        self.count += amount;
        Json::obj(vec![("count".to_string(), Json::Int(self.count))])
    }

    #[slop::function(name = "counter_get", description = "Return the current count")]
    fn get(&self) -> i64 {
        self.count
    }
}

fn params(text: &str) -> Json {
    Json::parse(text).expect("params json")
}

#[test]
fn metadata_comes_from_the_signature() {
    assert_eq!(ADD_SLOP_DEF.name, "add");
    // Description defaults to the first doc-comment line.
    assert_eq!(ADD_SLOP_DEF.description, "Add two numbers.");
    assert_eq!(ADD_SLOP_DEF.params.len(), 2);
    assert_eq!(ADD_SLOP_DEF.params[0].name, "a");
    assert_eq!(ADD_SLOP_DEF.params[0].kind, "number");
    assert!(ADD_SLOP_DEF.params[0].required);

    // name = "..." overrides the exposed name; Option<T> is not required.
    assert_eq!(GREET_IMPL_SLOP_DEF.name, "greet");
    assert_eq!(GREET_IMPL_SLOP_DEF.params[0].kind, "string");
    assert!(GREET_IMPL_SLOP_DEF.params[0].required);
    assert_eq!(GREET_IMPL_SLOP_DEF.params[1].kind, "boolean");
    assert!(!GREET_IMPL_SLOP_DEF.params[1].required);

    assert_eq!(Counter::ADD_SLOP_DEF.name, "counter_add");
    assert_eq!(Counter::GET_SLOP_DEF.params.len(), 0);
}

#[test]
fn dispatch_extracts_calls_and_converts() {
    assert_eq!(
        add_slop_dispatch(&params(r#"{"a":2,"b":40}"#)),
        Ok(Json::Int(42))
    );
    // Optional param absent, present, and explicitly null.
    assert_eq!(
        greet_impl_slop_dispatch(&params(r#"{"name":"patrik"}"#)),
        Ok(Json::Str("hello patrik".to_string()))
    );
    assert_eq!(
        greet_impl_slop_dispatch(&params(r#"{"name":"patrik","shout":true}"#)),
        Ok(Json::Str("HELLO patrik".to_string()))
    );
    assert_eq!(
        greet_impl_slop_dispatch(&params(r#"{"name":"patrik","shout":null}"#)),
        Ok(Json::Str("hello patrik".to_string()))
    );
    // Result<T, String> return: value and error both pass through.
    assert_eq!(
        divide_slop_dispatch(&params(r#"{"a":7,"b":2}"#)),
        Ok(Json::Num(3.5))
    );
    assert_eq!(
        divide_slop_dispatch(&params(r#"{"a":7,"b":0}"#)),
        Err("division by zero".to_string())
    );
}

#[test]
fn dispatch_errors_name_the_param() {
    assert_eq!(
        add_slop_dispatch(&params(r#"{"a":2}"#)),
        Err("missing required param: b".to_string())
    );
    assert_eq!(
        add_slop_dispatch(&params(r#"{"a":"two","b":40}"#)),
        Err("invalid param: a (expected number)".to_string())
    );
    assert_eq!(
        greet_impl_slop_dispatch(&params(r#"{"name":"x","shout":"yes"}"#)),
        Err("invalid param: shout (expected boolean)".to_string())
    );
}

#[test]
fn method_dispatch_keeps_state_in_self() {
    let mut counter = Counter::default();
    let added = counter
        .add_slop_dispatch(&params(r#"{"amount":5}"#))
        .expect("add");
    assert_eq!(added.get("count").and_then(Json::as_i64), Some(5));
    assert_eq!(counter.get_slop_dispatch(&params("{}")), Ok(Json::Int(5)));
}

#[test]
fn generated_defs_feed_the_registry_manifest() {
    let mut registry = Registry::new();
    registry.register(ADD_SLOP_DEF);
    registry.register(Counter::ADD_SLOP_DEF);
    let manifest = registry.manifest_json();
    match &manifest {
        Json::Arr(functions) => {
            assert_eq!(functions.len(), 2);
            assert_eq!(
                functions[1].get("name").and_then(Json::as_str),
                Some("counter_add")
            );
        }
        other => panic!("expected manifest array, got {other:?}"),
    }
}

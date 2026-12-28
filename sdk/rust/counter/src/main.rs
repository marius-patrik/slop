//! Example slop-sdk server: a stateful counter over JSON-lines stdio.
//!
//! Each function is declared once with `#[slop::function]`; the macro
//! generates its signature metadata (`Counter::ADD_SLOP_DEF` etc.) and its
//! JSON dispatch (`counter.add_slop_dispatch(params)`). The registry and
//! the method match below are the only hand wiring left — there is no
//! auto-registration yet (that needs an impl-level macro or inventory).
//!
//! Functions (all return `{count}`):
//! - `counter_increment{amount?}` — default amount 1
//! - `counter_decrement{amount?}` — default amount 1
//! - `counter_add{amount}` — amount required
//! - `counter_reset`
//! - `counter_get`
//!
//! Plus the built-in `manifest` method from slop-sdk.

use slop_sdk as slop;
use slop_sdk::{serve_stdio, Handler, Json, Registry};

#[derive(Debug, Default)]
struct Counter {
    count: i64,
}

impl Counter {
    #[slop::function(
        name = "counter_increment",
        description = "Increment the count by amount (default 1)"
    )]
    fn increment(&mut self, amount: Option<i64>) -> Result<Json, String> {
        self.count = self
            .count
            .checked_add(amount.unwrap_or(1))
            .ok_or_else(|| "counter overflow".to_string())?;
        Ok(self.result())
    }

    #[slop::function(
        name = "counter_decrement",
        description = "Decrement the count by amount (default 1)"
    )]
    fn decrement(&mut self, amount: Option<i64>) -> Result<Json, String> {
        self.count = self
            .count
            .checked_sub(amount.unwrap_or(1))
            .ok_or_else(|| "counter overflow".to_string())?;
        Ok(self.result())
    }

    #[slop::function(name = "counter_add", description = "Add amount to the count")]
    fn add(&mut self, amount: i64) -> Result<Json, String> {
        self.count = self
            .count
            .checked_add(amount)
            .ok_or_else(|| "counter overflow".to_string())?;
        Ok(self.result())
    }

    #[slop::function(name = "counter_reset", description = "Reset the count to 0")]
    fn reset(&mut self) -> Json {
        self.count = 0;
        self.result()
    }

    #[slop::function(name = "counter_get", description = "Return the current count")]
    fn get(&self) -> Json {
        self.result()
    }

    fn result(&self) -> Json {
        Json::obj(vec![("count".to_string(), Json::Int(self.count))])
    }

    /// Route a method name to the generated dispatch for that function.
    fn handle(&mut self, method: &str, params: &Json) -> Result<Json, String> {
        match method {
            "counter_increment" => self.increment_slop_dispatch(params),
            "counter_decrement" => self.decrement_slop_dispatch(params),
            "counter_add" => self.add_slop_dispatch(params),
            "counter_reset" => self.reset_slop_dispatch(params),
            "counter_get" => self.get_slop_dispatch(params),
            other => Err(format!("unknown method: {other}")),
        }
    }
}

fn registry() -> Registry {
    let mut registry = Registry::new();
    registry.register(Counter::INCREMENT_SLOP_DEF);
    registry.register(Counter::DECREMENT_SLOP_DEF);
    registry.register(Counter::ADD_SLOP_DEF);
    registry.register(Counter::RESET_SLOP_DEF);
    registry.register(Counter::GET_SLOP_DEF);
    registry
}

fn main() {
    let registry = registry();
    // State lives in the handler closure.
    let mut counter = Counter::default();
    let mut handler: Handler = Box::new(move |method, params| counter.handle(method, params));
    if let Err(err) = serve_stdio(&registry, &mut *handler) {
        eprintln!("counter-server: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use slop_sdk::dispatch;

    fn call(counter: &mut Counter, method: &str, params: &str) -> Json {
        let registry = registry();
        let request = Json::parse(&format!(
            r#"{{"id":1,"method":"{method}","params":{params}}}"#
        ))
        .expect("request json");
        let mut handler = |name: &str, args: &Json| counter.handle(name, args);
        dispatch(&registry, &mut handler, &request)
    }

    fn count_of(response: &Json) -> Option<i64> {
        response
            .get("result")
            .and_then(|result| result.get("count"))
            .and_then(Json::as_i64)
    }

    #[test]
    fn add_increment_decrement_get_reset() {
        let mut counter = Counter::default();
        assert_eq!(count_of(&call(&mut counter, "counter_get", "{}")), Some(0));
        assert_eq!(
            count_of(&call(&mut counter, "counter_increment", "{}")),
            Some(1)
        );
        assert_eq!(
            count_of(&call(&mut counter, "counter_add", r#"{"amount":41}"#)),
            Some(42)
        );
        assert_eq!(
            count_of(&call(&mut counter, "counter_decrement", r#"{"amount":2}"#)),
            Some(40)
        );
        assert_eq!(
            count_of(&call(&mut counter, "counter_reset", "{}")),
            Some(0)
        );
    }

    #[test]
    fn errors_unknown_method_and_missing_amount() {
        let mut counter = Counter::default();
        let unknown = call(&mut counter, "nope", "{}");
        assert_eq!(
            unknown.get("error").and_then(Json::as_str),
            Some("unknown method: nope")
        );
        let missing = call(&mut counter, "counter_add", "{}");
        assert_eq!(
            missing.get("error").and_then(Json::as_str),
            Some("missing required param: amount")
        );
        let invalid = call(&mut counter, "counter_add", r#"{"amount":"lots"}"#);
        assert_eq!(
            invalid.get("error").and_then(Json::as_str),
            Some("invalid param: amount (expected number)")
        );
        // Failed calls do not mutate state.
        assert_eq!(count_of(&call(&mut counter, "counter_get", "{}")), Some(0));
    }

    #[test]
    fn manifest_lists_all_counter_functions() {
        let mut counter = Counter::default();
        let response = call(&mut counter, "manifest", "{}");
        match response.get("result") {
            Some(Json::Arr(functions)) => {
                let names: Vec<&str> = functions
                    .iter()
                    .filter_map(|function| function.get("name").and_then(Json::as_str))
                    .collect();
                assert_eq!(
                    names,
                    vec![
                        "counter_increment",
                        "counter_decrement",
                        "counter_add",
                        "counter_reset",
                        "counter_get",
                    ]
                );
                // Metadata is generated from the signatures: increment's
                // amount is optional, add's is required.
                let required = |index: usize| match functions[index].get("params") {
                    Some(Json::Arr(params)) => params[0].get("required").cloned(),
                    _ => None,
                };
                assert_eq!(required(0), Some(Json::Bool(false)));
                assert_eq!(required(2), Some(Json::Bool(true)));
            }
            other => panic!("expected manifest array, got {other:?}"),
        }
    }
}

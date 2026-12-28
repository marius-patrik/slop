//! Example slop-sdk server: a stateful counter over JSON-lines stdio.
//!
//! Functions (all return `{count}`):
//! - `counter_increment{amount?}` — default amount 1
//! - `counter_decrement{amount?}` — default amount 1
//! - `counter_add{amount}` — amount required
//! - `counter_reset`
//! - `counter_get`
//!
//! Plus the built-in `manifest` method from slop-sdk.

use slop_sdk::{serve_stdio, slop_function, Handler, Json, Registry};

#[derive(Debug, Default)]
struct Counter {
    count: i64,
}

impl Counter {
    fn handle(
        &mut self,
        method: &str,
        params: &Json,
    ) -> Result<Json, String> {
        match method {
            "counter_increment" => {
                let amount = amount_param(params, false)?;
                self.count = self
                    .count
                    .checked_add(amount)
                    .ok_or_else(|| "counter overflow".to_string())?;
                Ok(self.result())
            }
            "counter_decrement" => {
                let amount = amount_param(params, false)?;
                self.count = self
                    .count
                    .checked_sub(amount)
                    .ok_or_else(|| "counter overflow".to_string())?;
                Ok(self.result())
            }
            "counter_add" => {
                let amount = amount_param(params, true)?;
                self.count = self
                    .count
                    .checked_add(amount)
                    .ok_or_else(|| "counter overflow".to_string())?;
                Ok(self.result())
            }
            "counter_reset" => {
                self.count = 0;
                Ok(self.result())
            }
            "counter_get" => Ok(self.result()),
            other => Err(format!("unknown method: {other}")),
        }
    }

    fn result(&self) -> Json {
        Json::obj(vec![("count".to_string(), Json::Int(self.count))])
    }
}

/// `amount` param: required for `counter_add`, defaults to 1 otherwise.
fn amount_param(params: &Json, required: bool) -> Result<i64, String> {
    match params.get("amount") {
        None if required => {
            Err("missing required param: amount".to_string())
        }
        None => Ok(1),
        Some(value) => value
            .as_i64()
            .ok_or_else(|| "param amount must be an integer".to_string()),
    }
}

fn registry() -> Registry {
    let mut registry = Registry::new();
    slop_function!(
        registry,
        "counter_increment",
        "Increment the count by amount (default 1)",
        [("amount", "number", false)]
    );
    slop_function!(
        registry,
        "counter_decrement",
        "Decrement the count by amount (default 1)",
        [("amount", "number", false)]
    );
    slop_function!(
        registry,
        "counter_add",
        "Add amount to the count",
        [("amount", "number", true)]
    );
    slop_function!(registry, "counter_reset", "Reset the count to 0");
    slop_function!(registry, "counter_get", "Return the current count");
    registry
}

fn main() {
    let registry = registry();
    // State lives in the handler closure.
    let mut counter = Counter::default();
    let mut handler: Handler =
        Box::new(move |method, params| counter.handle(method, params));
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
            count_of(&call(
                &mut counter,
                "counter_add",
                r#"{"amount":41}"#
            )),
            Some(42)
        );
        assert_eq!(
            count_of(&call(
                &mut counter,
                "counter_decrement",
                r#"{"amount":2}"#
            )),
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
                    .filter_map(|function| {
                        function.get("name").and_then(Json::as_str)
                    })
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
            }
            other => panic!("expected manifest array, got {other:?}"),
        }
    }
}

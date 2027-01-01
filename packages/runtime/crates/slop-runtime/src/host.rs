//! Host binding trait: the only hand-written Rust surface a converted app
//! needs. Stores, i18n, icons, embeds, timers/clock, fetch and the query
//! (tRPC procedure) transport live behind this trait. Interfaces + an
//! in-memory test double; real surfaces/server implement it for real.

use crate::value::Value;
use std::collections::HashMap;

pub trait Host {
    fn log(&mut self, _level: &str, _msg: &str) {}
    /// i18n translation. Default: echo the key.
    fn translate(&mut self, key: &str, _args: &Value) -> String {
        key.to_string()
    }
    /// External store read (zustand-like). Default: undefined.
    fn store_get(&mut self, _store: &str) -> Value {
        Value::Undefined
    }
    fn store_set(&mut self, _store: &str, _value: Value) {}
    /// Fetch transport. Err = network failure message.
    fn fetch(&mut self, _url: &str, _opts: &Value) -> Result<Value, String> {
        Err("fetch: no host transport".into())
    }
    /// Procedure transport for the query cache. Ok(None) = still pending;
    /// the surface later calls Runtime::resolve_query. Ok(Some(v)) = data.
    fn query(&mut self, _procedure: &str, _args: &Value) -> Result<Option<Value>, String> {
        Ok(None)
    }
    /// Monotonic clock in ms (timers, Date.now).
    fn now_ms(&mut self) -> f64 {
        0.0
    }
}

/// In-memory host for tests and the demo.
#[derive(Default)]
pub struct MemoryHost {
    pub logs: Vec<String>,
    pub translations: HashMap<String, String>,
    pub stores: HashMap<String, Value>,
    pub fetch_responses: HashMap<String, Value>,
    /// procedure id -> immediate result. Absent = pending.
    pub query_responses: HashMap<String, Value>,
    pub clock_ms: f64,
}

impl Host for MemoryHost {
    fn log(&mut self, level: &str, msg: &str) {
        self.logs.push(format!("{level}: {msg}"));
    }
    fn translate(&mut self, key: &str, _args: &Value) -> String {
        self.translations
            .get(key)
            .cloned()
            .unwrap_or_else(|| key.to_string())
    }
    fn store_get(&mut self, store: &str) -> Value {
        self.stores.get(store).cloned().unwrap_or(Value::Undefined)
    }
    fn store_set(&mut self, store: &str, value: Value) {
        self.stores.insert(store.to_string(), value);
    }
    fn fetch(&mut self, url: &str, _opts: &Value) -> Result<Value, String> {
        self.fetch_responses
            .get(url)
            .cloned()
            .ok_or_else(|| format!("fetch: no stub for {url}"))
    }
    fn query(&mut self, procedure: &str, _args: &Value) -> Result<Option<Value>, String> {
        Ok(self.query_responses.get(procedure).cloned())
    }
    fn now_ms(&mut self) -> f64 {
        self.clock_ms
    }
}

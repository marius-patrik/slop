// Handwritten once: the actual logic. Signatures generated from schema.
// This is the ONLY implementation — GUI (wasm), CLI/MCP/API/TUI (native
// stdio) all execute these functions. TS fallback is parity-tested.
pub fn counter_increment(value: i64, amount: i64) -> i64 { value + amount }
pub fn counter_add(value: i64, amount: i64) -> i64 { value + amount }
pub fn counter_reset(_value: i64) -> i64 { 0 }

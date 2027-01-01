//! slop-runtime: executes `slop.convert/1` IR bundles.
//! See docs/ONE-CONVERSION.md in the slop repo for the contract.

pub mod eval;
pub mod host;
pub mod ir;
pub mod node;
pub mod runtime;
pub mod value;

pub use host::{Host, MemoryHost};
pub use ir::Bundle;
pub use node::Node;
pub use runtime::Runtime;
pub use value::Value;

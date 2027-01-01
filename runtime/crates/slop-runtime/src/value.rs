//! Dynamic value model + lexical environments with captured bindings.

use crate::ir::{Expr, Param, Stmt};
use crate::runtime::Runtime;
use serde_json::{json, Value as Json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Clone)]
pub enum Value {
    Undefined,
    Null,
    Bool(bool),
    Num(f64),
    Str(Rc<str>),
    Array(Rc<RefCell<Vec<Value>>>),
    /// Insertion-ordered object.
    Object(Rc<RefCell<Vec<(String, Value)>>>),
    Function(Rc<Closure>),
    Builtin(Rc<Builtin>),
    /// Opaque host object (store handle, embed handle, context, ...).
    Host(Rc<HostObject>),
    Promise(Rc<RefCell<PromiseState>>),
    /// A rendered node tree value (JSX result before surface consumption).
    Node(Rc<crate::node::Node>),
}

pub struct Closure {
    pub name: Option<String>,
    pub params: Vec<Param>,
    pub body: Vec<Stmt>,
    pub expr_body: Option<Box<Expr>>,
    pub env: Env,
    pub is_async: bool,
}

pub struct Builtin {
    pub name: String,
    pub func: Rc<dyn Fn(&mut Runtime, Vec<Value>) -> Result<Value, String>>,
}

pub struct HostObject {
    pub kind: String,
    pub id: String,
    pub data: RefCell<HashMap<String, Value>>,
}

pub enum PromiseState {
    Pending {
        then: Vec<Value>,  // callbacks
        catch: Vec<Value>,
    },
    Resolved(Value),
    Rejected(Value),
}

impl Value {
    pub fn s(s: impl Into<String>) -> Value {
        Value::Str(Rc::from(s.into().as_str()))
    }
    pub fn array(items: Vec<Value>) -> Value {
        Value::Array(Rc::new(RefCell::new(items)))
    }
    pub fn object(pairs: Vec<(String, Value)>) -> Value {
        Value::Object(Rc::new(RefCell::new(pairs)))
    }
    pub fn builtin<F>(name: &str, f: F) -> Value
    where
        F: Fn(&mut Runtime, Vec<Value>) -> Result<Value, String> + 'static,
    {
        Value::Builtin(Rc::new(Builtin {
            name: name.to_string(),
            func: Rc::new(f),
        }))
    }

    pub fn type_name(&self) -> &'static str {
        match self {
            Value::Undefined => "undefined",
            Value::Null | Value::Array(_) | Value::Object(_) | Value::Host(_) | Value::Promise(_) | Value::Node(_) => "object",
            Value::Bool(_) => "boolean",
            Value::Num(_) => "number",
            Value::Str(_) => "string",
            Value::Function(_) | Value::Builtin(_) => "function",
        }
    }

    pub fn truthy(&self) -> bool {
        match self {
            Value::Undefined | Value::Null => false,
            Value::Bool(b) => *b,
            Value::Num(n) => *n != 0.0 && !n.is_nan(),
            Value::Str(s) => !s.is_empty(),
            _ => true,
        }
    }

    pub fn to_number(&self) -> f64 {
        match self {
            Value::Num(n) => *n,
            Value::Bool(b) => if *b { 1.0 } else { 0.0 },
            Value::Null => 0.0,
            Value::Str(s) => s.trim().parse().unwrap_or(f64::NAN),
            _ => f64::NAN,
        }
    }

    pub fn to_display(&self) -> String {
        match self {
            Value::Undefined => "undefined".into(),
            Value::Null => "null".into(),
            Value::Bool(b) => b.to_string(),
            Value::Num(n) => fmt_num(*n),
            Value::Str(s) => s.to_string(),
            Value::Array(a) => a
                .borrow()
                .iter()
                .map(|v| match v {
                    Value::Null | Value::Undefined => String::new(),
                    other => other.to_display(),
                })
                .collect::<Vec<_>>()
                .join(","),
            Value::Function(c) => format!("function {}() {{}}", c.name.clone().unwrap_or_default()),
            Value::Builtin(b) => format!("function {}() {{ [native] }}", b.name),
            _ => "[object Object]".into(),
        }
    }

    /// Strict equality (===): primitives by value, reference types by identity.
    pub fn strict_eq(&self, other: &Value) -> bool {
        match (self, other) {
            (Value::Undefined, Value::Undefined) => true,
            (Value::Null, Value::Null) => true,
            (Value::Bool(a), Value::Bool(b)) => a == b,
            (Value::Num(a), Value::Num(b)) => a == b,
            (Value::Str(a), Value::Str(b)) => a == b,
            (Value::Array(a), Value::Array(b)) => Rc::ptr_eq(a, b),
            (Value::Object(a), Value::Object(b)) => Rc::ptr_eq(a, b),
            (Value::Function(a), Value::Function(b)) => Rc::ptr_eq(a, b),
            (Value::Builtin(a), Value::Builtin(b)) => Rc::ptr_eq(a, b),
            (Value::Host(a), Value::Host(b)) => Rc::ptr_eq(a, b),
            (Value::Node(a), Value::Node(b)) => Rc::ptr_eq(a, b),
            _ => false,
        }
    }

    /// Loose equality (==) for the common JS coercions.
    pub fn loose_eq(&self, other: &Value) -> bool {
        if self.strict_eq(other) {
            return true;
        }
        match (self, other) {
            (Value::Null, Value::Undefined) | (Value::Undefined, Value::Null) => true,
            (Value::Num(_), Value::Str(_)) | (Value::Str(_), Value::Num(_))
            | (Value::Bool(_), _) | (_, Value::Bool(_)) => {
                let a = self.to_number();
                let b = other.to_number();
                !a.is_nan() && a == b
            }
            _ => false,
        }
    }

    pub fn get_prop(&self, key: &str) -> Value {
        match self {
            Value::Object(o) => o
                .borrow()
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.clone())
                .unwrap_or(Value::Undefined),
            Value::Array(a) => {
                if key == "length" {
                    Value::Num(a.borrow().len() as f64)
                } else if let Ok(i) = key.parse::<usize>() {
                    a.borrow().get(i).cloned().unwrap_or(Value::Undefined)
                } else {
                    Value::Undefined
                }
            }
            Value::Str(s) => {
                if key == "length" {
                    Value::Num(s.chars().count() as f64)
                } else {
                    Value::Undefined
                }
            }
            Value::Host(h) => h
                .data
                .borrow()
                .get(key)
                .cloned()
                .unwrap_or(Value::Undefined),
            _ => Value::Undefined,
        }
    }

    pub fn set_prop(&self, key: &str, val: Value) {
        match self {
            Value::Object(o) => {
                let mut o = o.borrow_mut();
                if let Some(slot) = o.iter_mut().find(|(k, _)| k == key) {
                    slot.1 = val;
                } else {
                    o.push((key.to_string(), val));
                }
            }
            Value::Array(a) => {
                if let Ok(i) = key.parse::<usize>() {
                    let mut a = a.borrow_mut();
                    if i >= a.len() {
                        a.resize(i + 1, Value::Undefined);
                    }
                    a[i] = val;
                }
            }
            Value::Host(h) => {
                h.data.borrow_mut().insert(key.to_string(), val);
            }
            _ => {}
        }
    }

    pub fn to_json(&self) -> Json {
        match self {
            Value::Undefined => Json::Null,
            Value::Null => Json::Null,
            Value::Bool(b) => json!(*b),
            Value::Num(n) => {
                if n.is_finite() {
                    json!(*n)
                } else {
                    Json::Null
                }
            }
            Value::Str(s) => json!(s.as_ref()),
            Value::Array(a) => Json::Array(a.borrow().iter().map(|v| v.to_json()).collect()),
            Value::Object(o) => {
                let mut m = serde_json::Map::new();
                for (k, v) in o.borrow().iter() {
                    m.insert(k.clone(), v.to_json());
                }
                Json::Object(m)
            }
            Value::Node(n) => serde_json::to_value(n.as_ref()).unwrap_or(Json::Null),
            _ => Json::Null,
        }
    }

    pub fn from_json(j: &Json) -> Value {
        match j {
            Json::Null => Value::Null,
            Json::Bool(b) => Value::Bool(*b),
            Json::Number(n) => Value::Num(n.as_f64().unwrap_or(0.0)),
            Json::String(s) => Value::s(s.clone()),
            Json::Array(a) => Value::array(a.iter().map(Value::from_json).collect()),
            Json::Object(o) => Value::object(
                o.iter()
                    .map(|(k, v)| (k.clone(), Value::from_json(v)))
                    .collect(),
            ),
        }
    }
}

pub fn fmt_num(n: f64) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if n == n.trunc() && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        let s = format!("{}", n);
        s
    }
}

impl std::fmt::Debug for Value {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Value::Function(c) => write!(f, "<fn {}>", c.name.clone().unwrap_or_default()),
            Value::Builtin(b) => write!(f, "<builtin {}>", b.name),
            Value::Host(h) => write!(f, "<host {}:{}>", h.kind, h.id),
            Value::Promise(_) => write!(f, "<promise>"),
            Value::Node(n) => write!(f, "<node {}>", n.kind),
            other => write!(f, "{}", other.to_json()),
        }
    }
}

/// Lexical environment: chain of scopes, captured by closures by reference.
#[derive(Clone)]
pub struct Env(pub Rc<RefCell<EnvInner>>);

pub struct EnvInner {
    pub vars: HashMap<String, Value>,
    pub parent: Option<Env>,
}

impl Env {
    pub fn root() -> Env {
        Env(Rc::new(RefCell::new(EnvInner {
            vars: HashMap::new(),
            parent: None,
        })))
    }
    pub fn child(&self) -> Env {
        Env(Rc::new(RefCell::new(EnvInner {
            vars: HashMap::new(),
            parent: Some(self.clone()),
        })))
    }
    pub fn declare(&self, name: &str, val: Value) {
        self.0.borrow_mut().vars.insert(name.to_string(), val);
    }
    pub fn get(&self, name: &str) -> Option<Value> {
        if let Some(v) = self.0.borrow().vars.get(name) {
            return Some(v.clone());
        }
        let parent = self.0.borrow().parent.clone();
        parent.and_then(|p| p.get(name))
    }
    /// Assign to nearest existing binding; declare in current scope if none.
    pub fn set(&self, name: &str, val: Value) {
        if self.0.borrow().vars.contains_key(name) {
            self.0.borrow_mut().vars.insert(name.to_string(), val);
            return;
        }
        let parent = self.0.borrow().parent.clone();
        match parent {
            Some(p) if p.get(name).is_some() => p.set(name, val),
            _ => self.declare(name, val),
        }
    }
}

// Support runtime for AOT-emitted component Rust (Workflow 2).
// Emitted verbatim into every generated crate as `support.rs`.
// This is NOT an interpreter: component bodies are emitted as native Rust
// statements operating on `Value`. `Value` is the dynamic type used where
// TS types do not map to a concrete Rust type yet; wf1 typed emission
// narrows this over time. Host calls are named losses at emission time and
// resolve through `host()` so missing bindings are visible, never silent.
#![allow(dead_code, unused_variables, unused_mut, unused_parens)]
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;

pub use surface_node::{Color, Edges, Handler, Inset, Kind, Length, Node, Style};

#[derive(Clone)]
pub enum Value {
    Null,
    Undefined,
    Bool(bool),
    Num(f64),
    Str(String),
    Array(Rc<RefCell<Vec<Value>>>),
    Object(Rc<RefCell<BTreeMap<String, Value>>>),
    Func(Rc<dyn Fn(&[Value]) -> Value>),
    FuncMut(Rc<RefCell<dyn FnMut(&[Value]) -> Value>>),
    Node(Box<Node>),
    Host(String),
}

impl std::fmt::Debug for Value {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "{}", self.to_js_string())
    }
}

impl Value {
    pub fn s(v: &str) -> Value { Value::Str(v.to_string()) }
    pub fn n(v: f64) -> Value { Value::Num(v) }
    pub fn b(v: bool) -> Value { Value::Bool(v) }
    pub fn arr(v: Vec<Value>) -> Value { Value::Array(Rc::new(RefCell::new(v))) }
    pub fn obj(v: Vec<(&str, Value)>) -> Value {
        Value::Object(Rc::new(RefCell::new(
            v.into_iter().map(|(k, x)| (k.to_string(), x)).collect())))
    }
    pub fn func<F: Fn(&[Value]) -> Value + 'static>(f: F) -> Value {
        Value::Func(Rc::new(f))
    }
    pub fn func_mut<F: FnMut(&[Value]) -> Value + 'static>(f: F) -> Value {
        Value::FuncMut(Rc::new(RefCell::new(f)))
    }
    pub fn truthy(&self) -> bool {
        match self {
            Value::Null | Value::Undefined => false,
            Value::Bool(b) => *b,
            Value::Num(n) => *n != 0.0 && !n.is_nan(),
            Value::Str(s) => !s.is_empty(),
            _ => true,
        }
    }
    pub fn is_nullish(&self) -> bool {
        matches!(self, Value::Null | Value::Undefined)
    }
    pub fn to_js_string(&self) -> String {
        match self {
            Value::Null => "null".into(),
            Value::Undefined => "undefined".into(),
            Value::Bool(b) => b.to_string(),
            Value::Num(n) => {
                if n.fract() == 0.0 && n.abs() < 1e15 { format!("{}", *n as i64) }
                else { format!("{}", n) }
            }
            Value::Str(s) => s.clone(),
            Value::Array(a) => a.borrow().iter()
                .map(|v| if v.is_nullish() { String::new() } else { v.to_js_string() })
                .collect::<Vec<_>>().join(","),
            Value::Object(_) => "[object Object]".into(),
            Value::Func(_) | Value::FuncMut(_) => "[function]".into(),
            Value::Node(_) => "[node]".into(),
            Value::Host(name) => format!("[host:{}]", name),
        }
    }
    pub fn to_num(&self) -> f64 {
        match self {
            Value::Num(n) => *n,
            Value::Bool(b) => if *b { 1.0 } else { 0.0 },
            Value::Null => 0.0,
            Value::Str(s) => s.trim().parse().unwrap_or(f64::NAN),
            _ => f64::NAN,
        }
    }
    pub fn member(&self, name: &str) -> Value {
        match self {
            Value::Object(o) => o.borrow().get(name).cloned().unwrap_or(Value::Undefined),
            Value::Array(a) => match name {
                "length" => Value::Num(a.borrow().len() as f64),
                _ => Value::Undefined,
            },
            Value::Str(s) => match name {
                "length" => Value::Num(s.chars().count() as f64),
                _ => Value::Undefined,
            },
            Value::Host(h) => Value::Host(format!("{}.{}", h, name)),
            _ => Value::Undefined,
        }
    }
    pub fn index(&self, i: &Value) -> Value {
        match (self, i) {
            (Value::Array(a), Value::Num(n)) => {
                let a = a.borrow();
                if *n >= 0.0 && (*n as usize) < a.len() { a[*n as usize].clone() }
                else { Value::Undefined }
            }
            (Value::Object(o), _) => o.borrow().get(&i.to_js_string())
                .cloned().unwrap_or(Value::Undefined),
            (Value::Str(s), Value::Num(n)) => s.chars().nth(*n as usize)
                .map(|c| Value::Str(c.to_string())).unwrap_or(Value::Undefined),
            _ => self.member(&i.to_js_string()),
        }
    }
    pub fn set_member(&self, name: &str, v: Value) -> Value {
        if let Value::Object(o) = self {
            o.borrow_mut().insert(name.to_string(), v.clone());
        }
        v
    }
    pub fn set_index(&self, i: &Value, v: Value) -> Value {
        match (self, i) {
            (Value::Array(a), Value::Num(n)) if *n >= 0.0 => {
                let mut a = a.borrow_mut();
                let idx = *n as usize;
                if idx >= a.len() { a.resize(idx + 1, Value::Undefined); }
                a[idx] = v.clone();
            }
            (Value::Object(o), _) => {
                o.borrow_mut().insert(i.to_js_string(), v.clone());
            }
            _ => {}
        }
        v
    }
    pub fn call(&self, args: &[Value]) -> Value {
        match self {
            Value::Func(f) => f(args),
            Value::FuncMut(f) => f.borrow_mut()(args),
            Value::Host(name) => host_call(name, args),
            _ => Value::Undefined,
        }
    }
    pub fn to_json(&self) -> serde_json::Value {
        match self {
            Value::Null | Value::Undefined => serde_json::Value::Null,
            Value::Bool(b) => serde_json::Value::Bool(*b),
            Value::Num(n) => serde_json::Number::from_f64(*n)
                .map(serde_json::Value::Number).unwrap_or(serde_json::Value::Null),
            Value::Str(s) => serde_json::Value::String(s.clone()),
            Value::Array(a) => serde_json::Value::Array(
                a.borrow().iter().map(|v| v.to_json()).collect()),
            Value::Object(o) => serde_json::Value::Object(
                o.borrow().iter().map(|(k, v)| (k.clone(), v.to_json())).collect()),
            _ => serde_json::Value::String(self.to_js_string()),
        }
    }
    pub fn to_node(&self) -> Node {
        match self {
            Value::Node(n) => (**n).clone(),
            Value::Null | Value::Undefined | Value::Bool(_) => Node::new(Kind::Fragment),
            Value::Array(a) => {
                let mut frag = Node::new(Kind::Fragment);
                frag.children = a.borrow().iter().map(|v| v.to_node()).collect();
                frag
            }
            Value::Str(s) => Node::text(s.clone()),
            Value::Num(n) => Node::text(Value::Num(*n).to_js_string()),
            other => Node::text(other.to_js_string()),
        }
    }
}

/// Host binding registry: external packages / browser APIs the conversion
/// named as losses. A host object member/call that has no binding returns
/// Undefined/Null and is recorded in HOST_LOG so proof runs can print
/// exactly which bindings were exercised.
thread_local! {
    pub static HOST_LOG: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}
pub fn host(name: &str) -> Value { Value::Host(name.to_string()) }
pub fn host_call(name: &str, args: &[Value]) -> Value {
    HOST_LOG.with(|l| l.borrow_mut().push(name.to_string()));
    // i18n: t(key, {defaultValue}) -> defaultValue or key. This mirrors the
    // real react-i18next fallback semantics for untranslated keys.
    if name == "t" || name.ends_with(".t") {
        if let Some(opts) = args.get(1) {
            let d = opts.member("defaultValue");
            if !d.is_nullish() { return d; }
        }
        if let Some(k) = args.get(0) { return k.clone(); }
    }
    Value::Undefined
}
pub fn host_log() -> Vec<String> {
    HOST_LOG.with(|l| l.borrow().clone())
}

// JS operator semantics over Value.
pub fn __rt_add(a: &Value, b: &Value) -> Value {
    if matches!(a, Value::Str(_)) || matches!(b, Value::Str(_)) {
        Value::Str(format!("{}{}", a.to_js_string(), b.to_js_string()))
    } else {
        Value::Num(a.to_num() + b.to_num())
    }
}
pub fn __rt_sub(a: &Value, b: &Value) -> Value { Value::Num(a.to_num() - b.to_num()) }
pub fn __rt_mul(a: &Value, b: &Value) -> Value { Value::Num(a.to_num() * b.to_num()) }
pub fn __rt_div(a: &Value, b: &Value) -> Value { Value::Num(a.to_num() / b.to_num()) }
pub fn __rt_mod(a: &Value, b: &Value) -> Value { Value::Num(a.to_num() % b.to_num()) }
pub fn __rt_pow(a: &Value, b: &Value) -> Value { Value::Num(a.to_num().powf(b.to_num())) }
pub fn __rt_eq(a: &Value, b: &Value) -> Value {
    Value::Bool(match (a, b) {
        (Value::Null | Value::Undefined, Value::Null | Value::Undefined) => true,
        (Value::Str(x), Value::Str(y)) => x == y,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Num(x), Value::Num(y)) => x == y,
        _ => a.to_js_string() == b.to_js_string()
            && std::mem::discriminant(a) == std::mem::discriminant(b),
    })
}
pub fn __rt_lt(a: &Value, b: &Value) -> Value {
    Value::Bool(match (a, b) {
        (Value::Str(x), Value::Str(y)) => x < y,
        _ => a.to_num() < b.to_num(),
    })
}
pub fn __rt_le(a: &Value, b: &Value) -> Value {
    Value::Bool(__rt_lt(a, b).truthy() || __rt_eq(a, b).truthy())
}
pub fn __rt_gt(a: &Value, b: &Value) -> Value { __rt_lt(b, a) }
pub fn __rt_ge(a: &Value, b: &Value) -> Value { __rt_le(b, a) }
pub fn __rt_typeof(a: &Value) -> Value {
    Value::s(match a {
        Value::Undefined => "undefined",
        Value::Bool(_) => "boolean",
        Value::Num(_) => "number",
        Value::Str(_) => "string",
        Value::Func(_) | Value::FuncMut(_) => "function",
        _ => "object",
    })
}

/// Method call dispatch: `recv.name(args)` with JS builtin semantics for
/// the common array/string/object methods; unknown methods on host objects
/// route to host_call; anything else is Undefined (named at emission when
/// the method is statically known to be outside this set).
pub fn __rt_method(recv: &Value, name: &str, args: &[Value]) -> Value {
    match recv {
        Value::Array(a) => {
            let items = a.borrow().clone();
            match name {
                "map" => Value::arr(items.iter().enumerate()
                    .map(|(i, v)| args[0].call(&[v.clone(), Value::Num(i as f64)]))
                    .collect()),
                "filter" => Value::arr(items.iter().enumerate()
                    .filter(|(i, v)| args[0]
                        .call(&[(**v).clone(), Value::Num(*i as f64)]).truthy())
                    .map(|(_, v)| v.clone()).collect()),
                "find" => items.iter().enumerate()
                    .find(|(i, v)| args[0]
                        .call(&[(**v).clone(), Value::Num(*i as f64)]).truthy())
                    .map(|(_, v)| v.clone()).unwrap_or(Value::Undefined),
                "some" => Value::Bool(items.iter().enumerate()
                    .any(|(i, v)| args[0]
                        .call(&[v.clone(), Value::Num(i as f64)]).truthy())),
                "every" => Value::Bool(items.iter().enumerate()
                    .all(|(i, v)| args[0]
                        .call(&[v.clone(), Value::Num(i as f64)]).truthy())),
                "forEach" => {
                    for (i, v) in items.iter().enumerate() {
                        args[0].call(&[v.clone(), Value::Num(i as f64)]);
                    }
                    Value::Undefined
                }
                "reduce" => {
                    let mut acc = if args.len() > 1 { args[1].clone() }
                        else { items.first().cloned().unwrap_or(Value::Undefined) };
                    let start = if args.len() > 1 { 0 } else { 1 };
                    for (i, v) in items.iter().enumerate().skip(start) {
                        acc = args[0].call(&[acc, v.clone(), Value::Num(i as f64)]);
                    }
                    acc
                }
                "includes" => Value::Bool(items.iter()
                    .any(|v| __rt_eq(v, &args[0]).truthy())),
                "indexOf" => Value::Num(items.iter()
                    .position(|v| __rt_eq(v, &args[0]).truthy())
                    .map(|i| i as f64).unwrap_or(-1.0)),
                "join" => Value::Str(items.iter().map(|v| v.to_js_string())
                    .collect::<Vec<_>>()
                    .join(&args.get(0).map(|v| v.to_js_string())
                        .unwrap_or_else(|| ",".into()))),
                "slice" => {
                    let len = items.len() as i64;
                    let norm = |v: Option<&Value>, d: i64| -> usize {
                        let n = v.map(|x| x.to_num() as i64).unwrap_or(d);
                        if n < 0 { (len + n).max(0) as usize }
                        else { (n.min(len)) as usize }
                    };
                    let (s, e) = (norm(args.get(0), 0), norm(args.get(1), len));
                    Value::arr(if s <= e { items[s..e].to_vec() } else { vec![] })
                }
                "concat" => {
                    let mut out = items.clone();
                    for arg in args {
                        if let Value::Array(b) = arg { out.extend(b.borrow().clone()); }
                        else { out.push(arg.clone()); }
                    }
                    Value::arr(out)
                }
                "push" => {
                    let mut b = a.borrow_mut();
                    for arg in args { b.push(arg.clone()); }
                    Value::Num(b.len() as f64)
                }
                "flat" => {
                    let mut out = Vec::new();
                    for v in items {
                        if let Value::Array(b) = &v { out.extend(b.borrow().clone()); }
                        else { out.push(v); }
                    }
                    Value::arr(out)
                }
                "flatMap" => {
                    let mapped = __rt_method(recv, "map", args);
                    __rt_method(&mapped, "flat", &[])
                }
                "sort" => {
                    let mut out = items.clone();
                    if let Some(cmp) = args.get(0) {
                        out.sort_by(|x, y| {
                            let r = cmp.call(&[x.clone(), y.clone()]).to_num();
                            r.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
                        });
                    } else {
                        out.sort_by_key(|v| v.to_js_string());
                    }
                    Value::arr(out)
                }
                "reverse" => {
                    let mut out = items.clone();
                    out.reverse();
                    Value::arr(out)
                }
                "at" => {
                    let n = args[0].to_num() as i64;
                    let idx = if n < 0 { items.len() as i64 + n } else { n };
                    if idx >= 0 && (idx as usize) < items.len() {
                        items[idx as usize].clone()
                    } else { Value::Undefined }
                }
                _ => Value::Undefined,
            }
        }
        Value::Str(s) => match name {
            "trim" => Value::Str(s.trim().to_string()),
            "trimStart" => Value::Str(s.trim_start().to_string()),
            "trimEnd" => Value::Str(s.trim_end().to_string()),
            "toLowerCase" => Value::Str(s.to_lowercase()),
            "toUpperCase" => Value::Str(s.to_uppercase()),
            "includes" => Value::Bool(s.contains(&args[0].to_js_string())),
            "startsWith" => Value::Bool(s.starts_with(&args[0].to_js_string())),
            "endsWith" => Value::Bool(s.ends_with(&args[0].to_js_string())),
            "split" => Value::arr(s.split(&args[0].to_js_string())
                .map(|p| Value::Str(p.to_string())).collect()),
            "replace" | "replaceAll" => {
                let from = args[0].to_js_string();
                let to = args.get(1).map(|v| v.to_js_string()).unwrap_or_default();
                Value::Str(if name == "replace" {
                    s.replacen(&from, &to, 1)
                } else { s.replace(&from, &to) })
            }
            "slice" | "substring" => {
                let chars: Vec<char> = s.chars().collect();
                let len = chars.len() as i64;
                let norm = |v: Option<&Value>, d: i64| -> usize {
                    let n = v.map(|x| x.to_num() as i64).unwrap_or(d);
                    if n < 0 { (len + n).max(0) as usize }
                    else { n.min(len) as usize }
                };
                let (a, b) = (norm(args.get(0), 0), norm(args.get(1), len));
                Value::Str(if a <= b { chars[a..b].iter().collect() }
                    else { String::new() })
            }
            "indexOf" => Value::Num(s.find(&args[0].to_js_string())
                .map(|i| s[..i].chars().count() as f64).unwrap_or(-1.0)),
            "repeat" => Value::Str(s.repeat(args[0].to_num().max(0.0) as usize)),
            "padStart" | "padEnd" => {
                let target = args[0].to_num() as usize;
                let pad = args.get(1).map(|v| v.to_js_string())
                    .unwrap_or_else(|| " ".into());
                let mut out = s.clone();
                while out.chars().count() < target {
                    out = if name == "padStart" {
                        format!("{}{}", pad, out)
                    } else { format!("{}{}", out, pad) };
                }
                Value::Str(out.chars().take(target.max(s.chars().count())).collect())
            }
            "toString" => Value::Str(s.clone()),
            _ => Value::Undefined,
        },
        Value::Num(n) => match name {
            "toFixed" => Value::Str(format!("{:.*}",
                args.get(0).map(|v| v.to_num() as usize).unwrap_or(0), n)),
            "toString" => Value::Str(Value::Num(*n).to_js_string()),
            _ => Value::Undefined,
        },
        Value::Object(o) => {
            let m = o.borrow().get(name).cloned().unwrap_or(Value::Undefined);
            m.call(args)
        }
        Value::Host(h) => host_call(&format!("{}.{}", h, name), args),
        _ => Value::Undefined,
    }
}

/// Globals the emitter resolves to support functions.
pub fn __rt_global(name: &str) -> Value {
    match name {
        "undefined" => Value::Undefined,
        "NaN" => Value::Num(f64::NAN),
        "Infinity" => Value::Num(f64::INFINITY),
        _ => host(name),
    }
}
pub fn __rt_new(callee: &Value, args: &[Value]) -> Value {
    // Date/Map/Set/Error/RegExp and host constructors: represented as host
    // objects with the constructor name; method calls route to host_call.
    // Named as a loss at emission time when statically known.
    match callee {
        Value::Host(name) => {
            HOST_LOG.with(|l| l.borrow_mut().push(format!("new {}", name)));
            if name == "Date" && args.is_empty() {
                // epoch ms as a number-valued host is wrong; keep object shape
                return Value::obj(vec![("__date_ms",
                    Value::Num(0.0))]);
            }
            Value::Host(name.clone())
        }
        Value::Func(_) | Value::FuncMut(_) => {
            let obj = Value::obj(vec![]);
            callee.call(&[obj.clone()]);
            obj
        }
        _ => Value::Undefined,
    }
}

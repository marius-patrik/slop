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
    /// Shared capture cell (Rc object): mutation propagates both ways.
    pub fn cell(v: Value) -> Value { Value::obj(vec![("__cell", v)]) }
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
            "split" => {
                if matches!(&args[0], Value::Object(o) if o.borrow().contains_key("__regex")) {
                    __rt_regex_split(s, &args[0],
                        args.get(1).map(|v| v.to_num().max(0.0) as usize))
                } else if args[0].is_nullish() {
                    Value::arr(vec![Value::Str(s.to_string())])
                } else {
                    let sep = args[0].to_js_string();
                    let mut parts: Vec<Value> = if sep.is_empty() {
                        s.chars().map(|c| Value::Str(c.to_string())).collect()
                    } else {
                        s.split(&sep).map(|p| Value::Str(p.to_string())).collect()
                    };
                    if let Some(l) = args.get(1) {
                        parts.truncate(l.to_num().max(0.0) as usize);
                    }
                    Value::arr(parts)
                }
            }
            "replace" | "replaceAll" => {
                let to = args.get(1).cloned().unwrap_or(Value::Undefined);
                if matches!(&args[0], Value::Object(o) if o.borrow().contains_key("__regex")) {
                    Value::Str(__rt_regex_replace(s, &args[0], &to,
                        name == "replaceAll"))
                } else {
                    let needle = args[0].to_js_string();
                    let fake = |start: usize| (start, start + needle.len(),
                        vec![Some(needle.clone())], Vec::new());
                    if name == "replace" {
                        match s.find(&needle) {
                            Some(pos) => {
                                let m = fake(pos);
                                Value::Str(format!("{}{}{}", &s[..pos],
                                    __rt_replacer(&to, &m, s),
                                    &s[pos + needle.len()..]))
                            }
                            None => Value::Str(s.to_string()),
                        }
                    } else if needle.is_empty() {
                        Value::Str(s.to_string())
                    } else {
                        let mut out = String::new();
                        let mut pos = 0;
                        while let Some(rel) = s[pos..].find(&needle) {
                            let at = pos + rel;
                            out.push_str(&s[pos..at]);
                            out.push_str(&__rt_replacer(&to, &fake(at), s));
                            pos = at + needle.len();
                        }
                        out.push_str(&s[pos..]);
                        Value::Str(out)
                    }
                }
            }
            "match" => __rt_regex_match(s, &args[0], false),
            "matchAll" => __rt_regex_match(s, &args[0], true),
            "search" => {
                let obj = __rt_regex_coerce(&args[0], "");
                match __rt_regex_find(&obj, s, 0) {
                    Some((start, _, _, _)) =>
                        Value::Num(s[..start].chars().count() as f64),
                    None => Value::Num(-1.0),
                }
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
            if o.borrow().contains_key("__regex") {
                return __rt_regex_method(recv, name, args);
            }
            if o.borrow().contains_key("__promise") {
                return __rt_promise_method(recv, name, args);
            }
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
        "RegExp" => Value::func(|a| {
            let first = a.get(0).cloned().unwrap_or(Value::Undefined);
            if matches!(&first, Value::Object(o) if o.borrow().contains_key("__regex")) {
                let flags = a.get(1).map(|v| v.to_js_string())
                    .unwrap_or_else(|| first.member("flags").to_js_string());
                __rt_regex(&first.member("__regex").to_js_string(), &flags)
            } else {
                __rt_regex(&first.to_js_string(),
                    &a.get(1).map(|v| v.to_js_string()).unwrap_or_default())
            }
        }),
        "Promise" => Value::obj(vec![("__promise_ctor", Value::Bool(true))]),
        _ => host(name),
    }
}
thread_local! {
    static THROWN: RefCell<Option<Value>> = const { RefCell::new(None) };
}
pub fn __rt_throw(v: Value) -> ! {
    THROWN.with(|t| *t.borrow_mut() = Some(v));
    panic!("slop throw");
}
pub fn __rt_take_thrown() -> Value {
    THROWN.with(|t| t.borrow_mut().take()).unwrap_or_else(|| Value::obj(vec![
        ("message", Value::s("thrown value"))]))
}
/// Resolved-promise value for async closures (body already ran).
pub fn __rt_promise_resolved(v: Value) -> Value {
    match v {
        Value::Object(ref o) if o.borrow().contains_key("__promise") => v,
        _ => Value::obj(vec![("__promise", Value::s("fulfilled")),
            ("__value", v)]),
    }
}
pub fn __rt_promise_rejected(v: Value) -> Value {
    Value::obj(vec![("__promise", Value::s("rejected")), ("__value", v)])
}
/// await in component Rust: unwrap resolved, pending host -> Undefined
/// (named loss at emission; Rc values cannot suspend a thread).
pub fn __rt_await(v: Value) -> Value {
    match &v {
        Value::Object(o) if o.borrow().contains_key("__promise") => {
            match o.borrow().get("__promise").map(|x| x.to_js_string()).as_deref() {
                Some("fulfilled") => v.member("__value"),
                Some("rejected") => __rt_throw(v.member("__value")),
                _ => Value::Undefined,
            }
        }
        _ => v,
    }
}
fn __rt_promise_method(recv: &Value, name: &str, args: &[Value]) -> Value {
    let state = recv.member("__promise").to_js_string();
    let value = recv.member("__value");
    match name {
        "then" => {
            let handler = match state.as_str() {
                "fulfilled" => args.get(0),
                "rejected" => args.get(1),
                _ => return Value::obj(vec![("__promise", Value::s("pending"))]),
            };
            match handler {
                Some(h) if matches!(h, Value::Func(_) | Value::FuncMut(_)) => {
                    let h = h.clone();
                    match std::panic::catch_unwind(
                        std::panic::AssertUnwindSafe(|| h.call(&[value]))) {
                        Ok(r) => __rt_promise_resolved(r),
                        Err(_) => __rt_promise_rejected(__rt_take_thrown()),
                    }
                }
                _ => recv.clone(),
            }
        }
        "catch" => __rt_promise_method(recv, "then",
            &[Value::Undefined, args.get(0).cloned().unwrap_or(Value::Undefined)]),
        "finally" => {
            if let Some(h) = args.get(0) { h.call(&[]); }
            recv.clone()
        }
        _ => Value::Undefined,
    }
}

// ---- RegExp via the Rust `regex` crate (same translation as wf1 rt) ----
pub fn __rt_regex(pattern: &str, flags: &str) -> Value {
    Value::obj(vec![
        ("__regex", Value::Str(pattern.to_string())),
        ("source", Value::Str(pattern.to_string())),
        ("flags", Value::Str(flags.to_string())),
        ("lastIndex", Value::Num(0.0)),
        ("global", Value::Bool(flags.contains('g'))),
        ("sticky", Value::Bool(flags.contains('y'))),
        ("ignoreCase", Value::Bool(flags.contains('i'))),
        ("multiline", Value::Bool(flags.contains('m'))),
        ("dotAll", Value::Bool(flags.contains('s'))),
        ("unicode", Value::Bool(flags.contains('u'))),
    ])
}
fn __rt_regex_coerce(v: &Value, flags: &str) -> Value {
    if matches!(v, Value::Object(o) if o.borrow().contains_key("__regex")) {
        v.clone()
    } else {
        __rt_regex(&v.to_js_string(), flags)
    }
}
fn __rt_translate_regex(pattern: &str, flags: &str) -> String {
    let mut out = String::new();
    let mut inline = String::new();
    if flags.contains('i') { inline.push('i'); }
    if flags.contains('m') { inline.push('m'); }
    if flags.contains('s') { inline.push('s'); }
    if !inline.is_empty() { out.push_str(&format!("(?{})", inline)); }
    let chars: Vec<char> = pattern.chars().collect();
    let mut i = 0;
    let mut in_class = false;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() {
            let n = chars[i + 1];
            match n {
                '/' | ' ' | ',' | '-' if !in_class => out.push(n),
                'c' if i + 2 < chars.len() && chars[i + 2].is_ascii_alphabetic() => {
                    out.push_str(&format!("\\x{:02x}", (chars[i + 2] as u32) % 32));
                    i += 1;
                }
                _ => { out.push('\\'); out.push(n); }
            }
            i += 2;
            continue;
        }
        if c == '[' { in_class = true; }
        if c == ']' { in_class = false; }
        if c == '(' && i + 3 < chars.len() && chars[i + 1] == '?'
            && chars[i + 2] == '<' && chars[i + 3] != '=' && chars[i + 3] != '!' {
            out.push_str("(?P<");
            i += 3;
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}
type RegexMatch = (usize, usize, Vec<Option<String>>, Vec<(String, Value)>);
fn __rt_regex_compile(obj: &Value) -> Option<regex::Regex> {
    let pat = obj.member("__regex").to_js_string();
    let flags = obj.member("flags").to_js_string();
    regex::RegexBuilder::new(&__rt_translate_regex(&pat, &flags))
        .size_limit(10 << 20).build().ok()
}
fn __rt_regex_find(obj: &Value, text: &str, from: usize) -> Option<RegexMatch> {
    let re = __rt_regex_compile(obj)?;
    let flags = obj.member("flags").to_js_string();
    let caps = re.captures_at(text, from)?;
    let whole = caps.get(0)?;
    if flags.contains('y') && whole.start() != from { return None; }
    let groups = (0..caps.len()).map(|i| caps.get(i)
        .map(|m| m.as_str().to_string())).collect();
    let named = re.capture_names().flatten().map(|name| {
        (name.to_string(), caps.name(name)
            .map(|m| Value::Str(m.as_str().to_string()))
            .unwrap_or(Value::Undefined))
    }).collect();
    Some((whole.start(), whole.end(), groups, named))
}
fn __rt_exec_result(m: &RegexMatch, text: &str) -> Value {
    let mut pairs: Vec<(&str, Value)> = Vec::new();
    let owned: Vec<(String, Value)> = m.2.iter().enumerate()
        .map(|(i, g)| (i.to_string(), g.clone().map(Value::Str)
            .unwrap_or(Value::Undefined))).collect();
    let mut obj = BTreeMap::new();
    for (k, v) in owned { obj.insert(k, v); }
    obj.insert("length".into(), Value::Num(m.2.len() as f64));
    obj.insert("index".into(),
        Value::Num(text[..m.0].chars().count() as f64));
    obj.insert("input".into(), Value::Str(text.to_string()));
    obj.insert("groups".into(), if m.3.is_empty() { Value::Undefined }
        else { Value::Object(Rc::new(RefCell::new(
            m.3.iter().cloned().collect()))) });
    let _ = &mut pairs;
    Value::Object(Rc::new(RefCell::new(obj)))
}
fn __rt_regex_exec(obj: &Value, text: &str) -> Option<RegexMatch> {
    let flags = obj.member("flags").to_js_string();
    let stateful = flags.contains('g') || flags.contains('y');
    let from = if stateful {
        let idx = obj.member("lastIndex").to_num().max(0.0) as usize;
        text.char_indices().nth(idx).map(|(b, _)| b).unwrap_or(text.len())
    } else { 0 };
    let found = __rt_regex_find(obj, text, from);
    if stateful {
        let next = match &found {
            Some(m) => {
                let end = if m.1 == m.0 {
                    m.1 + text[m.1..].chars().next()
                        .map(|c| c.len_utf8()).unwrap_or(0)
                } else { m.1 };
                text[..end].chars().count() as f64
            }
            None => 0.0,
        };
        obj.set_member("lastIndex", Value::Num(next));
    }
    found
}
fn __rt_regex_method(obj: &Value, name: &str, args: &[Value]) -> Value {
    match name {
        "test" => Value::Bool(
            __rt_regex_exec(obj, &args[0].to_js_string()).is_some()),
        "exec" => {
            let text = args[0].to_js_string();
            match __rt_regex_exec(obj, &text) {
                Some(m) => __rt_exec_result(&m, &text),
                None => Value::Null,
            }
        }
        "toString" => Value::Str(format!("/{}/{}",
            obj.member("__regex").to_js_string(),
            obj.member("flags").to_js_string())),
        _ => Value::Undefined,
    }
}
fn __rt_replacer(replacer: &Value, m: &RegexMatch, text: &str) -> String {
    if matches!(replacer, Value::Func(_) | Value::FuncMut(_)) {
        let mut call_args: Vec<Value> = m.2.iter()
            .map(|g| g.clone().map(Value::Str).unwrap_or(Value::Undefined))
            .collect();
        call_args.push(Value::Num(text[..m.0].chars().count() as f64));
        call_args.push(Value::Str(text.to_string()));
        if !m.3.is_empty() {
            call_args.push(Value::Object(Rc::new(RefCell::new(
                m.3.iter().cloned().collect()))));
        }
        return replacer.call(&call_args).to_js_string();
    }
    let template = replacer.to_js_string();
    let mut out = String::new();
    let chars: Vec<char> = template.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '$' && i + 1 < chars.len() {
            let n = chars[i + 1];
            match n {
                '$' => { out.push('$'); i += 2; continue; }
                '&' => { out.push_str(m.2[0].as_deref().unwrap_or("")); i += 2; continue; }
                '`' => { out.push_str(&text[..m.0]); i += 2; continue; }
                '\'' => { out.push_str(&text[m.1..]); i += 2; continue; }
                '<' => {
                    if let Some(close) = chars[i + 2..].iter().position(|c| *c == '>') {
                        let name: String = chars[i + 2..i + 2 + close].iter().collect();
                        if let Some((_, v)) = m.3.iter().find(|(k, _)| *k == name) {
                            out.push_str(&v.to_js_string());
                        }
                        i += 2 + close + 1;
                        continue;
                    }
                }
                '0'..='9' => {
                    let two = if i + 2 < chars.len() && chars[i + 2].is_ascii_digit() {
                        Some((n as usize - '0' as usize) * 10
                            + (chars[i + 2] as usize - '0' as usize))
                    } else { None };
                    let (idx, width) = match two {
                        Some(t) if t >= 1 && t < m.2.len() => (t, 3),
                        _ => (n as usize - '0' as usize, 2),
                    };
                    if idx >= 1 && idx < m.2.len() {
                        out.push_str(m.2[idx].as_deref().unwrap_or(""));
                        i += width;
                        continue;
                    }
                }
                _ => {}
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}
fn __rt_regex_replace(text: &str, obj: &Value, replacer: &Value,
                      all: bool) -> String {
    let flags = obj.member("flags").to_js_string();
    let global = all || flags.contains('g');
    let mut out = String::new();
    let mut pos = 0usize;
    loop {
        let m = match __rt_regex_find(obj, text, pos) {
            Some(m) => m,
            None => break,
        };
        out.push_str(&text[pos..m.0]);
        out.push_str(&__rt_replacer(replacer, &m, text));
        pos = m.1;
        if !global { break; }
        if m.1 == m.0 {
            if pos >= text.len() { break; }
            let ch_len = text[pos..].chars().next().unwrap().len_utf8();
            out.push_str(&text[pos..pos + ch_len]);
            pos += ch_len;
        }
    }
    out.push_str(&text[pos..]);
    obj.set_member("lastIndex", Value::Num(0.0));
    out
}
fn __rt_regex_split(text: &str, obj: &Value, limit: Option<usize>) -> Value {
    let mut parts: Vec<Value> = Vec::new();
    let mut pos = 0usize;
    loop {
        if limit.map(|l| parts.len() >= l).unwrap_or(false) { break; }
        let m = match __rt_regex_find(obj, text, pos) {
            Some(m) => m,
            None => break,
        };
        if m.0 == m.1 && m.0 == pos && pos > 0 {
            if pos >= text.len() { break; }
            pos += text[pos..].chars().next().unwrap().len_utf8();
            continue;
        }
        parts.push(Value::Str(text[pos..m.0].to_string()));
        for g in m.2.iter().skip(1) {
            parts.push(g.clone().map(Value::Str).unwrap_or(Value::Undefined));
        }
        pos = m.1;
        if pos > text.len() { break; }
    }
    if limit.map(|l| parts.len() < l).unwrap_or(true) {
        parts.push(Value::Str(text[pos.min(text.len())..].to_string()));
    }
    if let Some(l) = limit { parts.truncate(l); }
    Value::arr(parts)
}
fn __rt_regex_match(text: &str, arg: &Value, all: bool) -> Value {
    let obj = __rt_regex_coerce(arg, if all { "g" } else { "" });
    let flags = obj.member("flags").to_js_string();
    if all || flags.contains('g') {
        let mut out = Vec::new();
        let mut pos = 0usize;
        while let Some(m) = __rt_regex_find(&obj, text, pos) {
            out.push(if all { __rt_exec_result(&m, text) }
                else { Value::Str(m.2[0].clone().unwrap_or_default()) });
            pos = if m.1 == m.0 {
                m.1 + text[m.1..].chars().next()
                    .map(|c| c.len_utf8()).unwrap_or(1)
            } else { m.1 };
            if pos > text.len() { break; }
        }
        if out.is_empty() && !all { Value::Null } else { Value::arr(out) }
    } else {
        match __rt_regex_exec(&obj, text) {
            Some(m) => __rt_exec_result(&m, text),
            None => Value::Null,
        }
    }
}
pub fn __rt_new(callee: &Value, args: &[Value]) -> Value {
    // Date/Map/Set/Error/RegExp and host constructors: represented as host
    // objects with the constructor name; method calls route to host_call.
    // Named as a loss at emission time when statically known.
    match callee {
        Value::Object(o) if o.borrow().contains_key("__promise_ctor") => {
            // new Promise(executor): run executor with resolve/reject
            let cell = Value::obj(vec![("__promise", Value::s("pending"))]);
            let c1 = cell.clone();
            let resolve = Value::func_mut(move |a: &[Value]| {
                c1.set_member("__promise", Value::s("fulfilled"));
                c1.set_member("__value", a.get(0).cloned()
                    .unwrap_or(Value::Undefined));
                Value::Undefined
            });
            let c2 = cell.clone();
            let reject = Value::func_mut(move |a: &[Value]| {
                c2.set_member("__promise", Value::s("rejected"));
                c2.set_member("__value", a.get(0).cloned()
                    .unwrap_or(Value::Undefined));
                Value::Undefined
            });
            if let Some(exec) = args.get(0) {
                let exec = exec.clone();
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    exec.call(&[resolve, reject]);
                })).is_err() {
                    cell.set_member("__promise", Value::s("rejected"));
                    cell.set_member("__value", __rt_take_thrown());
                }
            }
            cell
        }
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

pub fn __rt_instanceof(v: &Value, name: &str) -> Value {
    let yes = match name {
        "Error" | "TypeError" | "RangeError" | "SyntaxError"
        | "ReferenceError" => matches!(v, Value::Object(_))
            && !v.member("message").is_nullish(),
        "RegExp" => matches!(v, Value::Object(o) if o.borrow().contains_key("__regex")),
        "Promise" => matches!(v, Value::Object(o) if o.borrow().contains_key("__promise")),
        "Array" => matches!(v, Value::Array(_)),
        "Date" => matches!(v, Value::Object(o) if o.borrow().contains_key("__date_ms")),
        "Object" => matches!(v, Value::Object(_) | Value::Array(_)
            | Value::Func(_) | Value::FuncMut(_)),
        "Function" => matches!(v, Value::Func(_) | Value::FuncMut(_)),
        other => v.member("__class").to_js_string() == other,
    };
    Value::Bool(yes)
}

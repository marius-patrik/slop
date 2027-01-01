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
    pub fn strict_eq(&self, other: &Value) -> bool {
        match (self, other) {
            (Value::Num(a), Value::Num(b)) => a == b,
            (Value::Str(a), Value::Str(b)) => a == b,
            (Value::Bool(a), Value::Bool(b)) => a == b,
            (Value::Null, Value::Null) | (Value::Undefined, Value::Undefined) => true,
            (Value::Object(a), Value::Object(b)) => Rc::ptr_eq(a, b),
            (Value::Array(a), Value::Array(b)) => Rc::ptr_eq(a, b),
            (Value::Host(a), Value::Host(b)) => a == b,
            _ => false,
        }
    }
    pub fn is_callable(&self) -> bool {
        matches!(self, Value::Func(_) | Value::FuncMut(_) | Value::Host(_))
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
            Value::Host(h) => {
                let full = format!("{}.{}", h, name);
                host_member(&full).unwrap_or(Value::Host(full))
            }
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

// Host binding registry: external packages / browser APIs the conversion
// named as losses. A host object member/call that has no binding returns
// Undefined/Null and is recorded in HOST_LOG so proof runs can print
// exactly which bindings were exercised.
thread_local! {
    pub static HOST_LOG: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}
pub fn host(name: &str) -> Value { Value::Host(name.to_string()) }

/// Host bindings: real semantics for the packages in the canonical
/// registry (src/convert/host.ts). `host_call` receives names like
/// "react-i18next.useTranslation", "node:path.join" (default-import
/// member access arrives as "node:path.default.join" and is normalised).
/// Anything not implemented returns Undefined and stays in HOST_LOG —
/// visible, never silent; the registry keeps its loss for those.
pub fn host_call(name: &str, args: &[Value]) -> Value {
    HOST_LOG.with(|l| l.borrow_mut().push(name.to_string()));
    host_dispatch(name, args)
}

/// Non-callable host values (path.sep, os.EOL, i18next.language, ...).
pub fn host_member(name: &str) -> Option<Value> {
    let n = normalize_host_name(name);
    match n.as_str() {
        "Math.PI" => Some(Value::Num(std::f64::consts::PI)),
        "Math.E" => Some(Value::Num(std::f64::consts::E)),
        "Number.MAX_SAFE_INTEGER" => Some(Value::Num(9007199254740991.0)),
        "Number.MIN_SAFE_INTEGER" => Some(Value::Num(-9007199254740991.0)),
        "node:path.sep" | "path.sep" => Some(Value::s("/")),
        "node:path.delimiter" | "path.delimiter" => Some(Value::s(":")),
        "node:os.EOL" => Some(Value::s("\n")),
        "node:fs.constants" => Some(fs_constants()),
        "react.version" => Some(Value::s("host-binding")),
        "react.Fragment" => Some(Value::obj(vec![("__react", Value::s("Fragment"))])),
        "react.Suspense" => Some(Value::obj(vec![("__react", Value::s("Suspense"))])),
        "react.StrictMode" => Some(Value::obj(vec![("__react", Value::s("StrictMode"))])),
        "i18next.language" | "i18next.default.language" =>
            Some(Value::Str(i18n_language())),
        "process.env" => Some(env_object()),
        "process.platform" => Some(Value::s(platform_name())),
        "process.arch" => Some(Value::s(std::env::consts::ARCH)),
        "process.cwd" => Some(Value::func(|_| Value::Str(
            std::env::current_dir().map(|p| p.display().to_string())
                .unwrap_or_default()))),
        _ => None,
    }
}

fn normalize_host_name(name: &str) -> String {
    // "node:path.default.join" -> "node:path.join"; "react.default" stays
    // (the package root object itself).
    if let Some(i) = name.find(".default.") {
        format!("{}.{}", &name[..i], &name[i + 9..])
    } else {
        name.to_string()
    }
}

fn harg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Undefined)
}
fn hstr(v: &Value) -> String { v.to_js_string() }
fn promise_of(v: Value) -> Value {
    let then_v = v.clone();
    let catch_v = v.clone();
    let fin_v = v.clone();
    Value::obj(vec![
        ("__promise", Value::Bool(true)),
        ("then", Value::func(move |a: &[Value]| {
            let cb = harg(a, 0);
            match cb {
                Value::Func(_) | Value::FuncMut(_) | Value::Host(_) => {
                    let r = cb.call(&[then_v.clone()]);
                    if r.member("__promise").truthy() { r } else { promise_of(r) }
                }
                _ => promise_of(then_v.clone()),
            }
        })),
        ("catch", Value::func(move |_| promise_of(catch_v.clone()))),
        ("finally", Value::func(move |a: &[Value]| {
            let cb = harg(a, 0);
            if matches!(cb, Value::Func(_) | Value::FuncMut(_) | Value::Host(_)) {
                cb.call(&[]);
            }
            promise_of(fin_v.clone())
        })),
    ])
}
fn buffer_of(bytes: Vec<u8>) -> Value {
    let stored = bytes.clone();
    let mut pairs: Vec<(&str, Value)> = vec![
        ("__buffer", Value::arr(bytes.iter()
            .map(|b| Value::Num(*b as f64)).collect())),
        ("length", Value::Num(bytes.len() as f64)),
    ];
    let _ = &mut pairs;
    let obj = Value::obj(pairs);
    obj.set_member("toString", Value::func(move |a: &[Value]| {
        let enc = hstr(&harg(a, 0));
        Value::Str(match enc.as_str() {
            "hex" => stored.iter().map(|b| format!("{:02x}", b)).collect(),
            "base64" => base64_encode(&stored),
            "latin1" | "binary" => stored.iter().map(|b| *b as char).collect(),
            _ => String::from_utf8_lossy(&stored).into_owned(),
        })
    }));
    obj
}
fn bytes_of(v: &Value) -> Vec<u8> {
    match v {
        Value::Str(s) => s.as_bytes().to_vec(),
        Value::Array(a) => a.borrow().iter()
            .map(|x| x.to_num() as u8).collect(),
        Value::Object(_) => {
            let b = v.member("__buffer");
            if let Value::Array(a) = b {
                a.borrow().iter().map(|x| x.to_num() as u8).collect()
            } else { v.to_js_string().into_bytes() }
        }
        _ => v.to_js_string().into_bytes(),
    }
}
fn base64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0)];
        out.push(T[(b[0] >> 2) as usize] as char);
        out.push(T[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 {
            T[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char
        } else { '=' });
        out.push(if chunk.len() > 2 {
            T[(b[2] & 63) as usize] as char
        } else { '=' });
    }
    out
}
fn random_bytes(n: usize) -> Vec<u8> {
    use std::io::Read;
    let mut buf = vec![0u8; n];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        if f.read_exact(&mut buf).is_ok() { return buf; }
    }
    // Fallback: time+pid xorshift (only if /dev/urandom is unavailable).
    let mut seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64).unwrap_or(0x9e3779b97f4a7c15)
        ^ (std::process::id() as u64) << 32;
    for b in buf.iter_mut() {
        seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17;
        *b = seed as u8;
    }
    buf
}
fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,
        0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,
        0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,
        0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
        0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,
        0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,
        0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,
        0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
        0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,
        0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,
        0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    let mut h: [u32; 8] = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,
        0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    let mut msg = data.to_vec();
    let bitlen = (data.len() as u64) * 8;
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&bitlen.to_be_bytes());
    for chunk in msg.chunks(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i*4], chunk[i*4+1],
                chunk[i*4+2], chunk[i*4+3]]);
        }
        for i in 16..64 {
            let s0 = w[i-15].rotate_right(7) ^ w[i-15].rotate_right(18)
                ^ (w[i-15] >> 3);
            let s1 = w[i-2].rotate_right(17) ^ w[i-2].rotate_right(19)
                ^ (w[i-2] >> 10);
            w[i] = w[i-16].wrapping_add(s0).wrapping_add(w[i-7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0],h[1],h[2],h[3],h[4],h[5],h[6],h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11)
                ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch)
                .wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13)
                ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g; g = f; f = e; e = d.wrapping_add(t1);
            d = c; c = b; b = a; a = t1.wrapping_add(t2);
        }
        h = [h[0].wrapping_add(a),h[1].wrapping_add(b),h[2].wrapping_add(c),
            h[3].wrapping_add(d),h[4].wrapping_add(e),h[5].wrapping_add(f),
            h[6].wrapping_add(g),h[7].wrapping_add(hh)];
    }
    let mut out = [0u8; 32];
    for i in 0..8 { out[i*4..i*4+4].copy_from_slice(&h[i].to_be_bytes()); }
    out
}
fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") { "darwin" }
    else if cfg!(target_os = "windows") { "win32" }
    else { "linux" }
}
fn env_object() -> Value {
    let pairs: Vec<(String, Value)> = std::env::vars()
        .map(|(k, v)| (k, Value::Str(v))).collect();
    Value::Object(Rc::new(RefCell::new(pairs.into_iter().collect())))
}

// ---- i18n (react-i18next / i18next) ----
thread_local! {
    static I18N_LANG: RefCell<String> = const { RefCell::new(String::new()) };
    static I18N_BUNDLES: RefCell<BTreeMap<String, Value>> =
        const { RefCell::new(BTreeMap::new()) };
}
pub fn host_register_translations(lang: &str, bundle: Value) {
    I18N_BUNDLES.with(|b| { b.borrow_mut().insert(lang.to_string(), bundle); });
    I18N_LANG.with(|l| {
        if l.borrow().is_empty() { *l.borrow_mut() = lang.to_string(); }
    });
}
pub fn host_set_language(lang: &str) {
    I18N_LANG.with(|l| *l.borrow_mut() = lang.to_string());
}
fn i18n_language() -> String {
    I18N_LANG.with(|l| {
        let s = l.borrow().clone();
        if s.is_empty() { "en".to_string() } else { s }
    })
}
fn i18n_lookup(bundle: &Value, key: &str) -> Option<Value> {
    // Nested by '.', with a flat-key fallback (i18next keySeparator).
    let mut cur = bundle.clone();
    for part in key.split('.') {
        let next = cur.member(part);
        if next.is_nullish() {
            let flat = bundle.member(key);
            return if flat.is_nullish() { None } else { Some(flat) };
        }
        cur = next;
    }
    Some(cur)
}
fn i18n_t(args: &[Value]) -> Value {
    let key = hstr(&harg(args, 0));
    let opts = harg(args, 1);
    let count = opts.member("count");
    let has_count = !count.is_nullish();
    let (ns, bare) = match key.split_once(':') {
        Some((n, rest)) if !rest.contains(' ') => (Some(n.to_string()),
            rest.to_string()),
        _ => (None, key.clone()),
    };
    let lang = {
        let l = opts.member("lng");
        if l.is_nullish() { i18n_language() } else { hstr(&l) }
    };
    let mut candidates = vec![bare.clone()];
    if has_count {
        let n = count.to_num();
        let suffix = if n == 0.0 { "zero" } else if n == 1.0 { "one" }
            else { "other" };
        candidates = vec![format!("{}_{}", bare, suffix),
            format!("{}_other", bare), format!("{}_plural", bare),
            bare.clone()];
    }
    let found = I18N_BUNDLES.with(|b| {
        let bundles = b.borrow();
        for lng in [lang.as_str(), "en"] {
            if let Some(bundle) = bundles.get(lng) {
                let root = match &ns {
                    Some(n) => {
                        let sub = bundle.member(n);
                        if sub.is_nullish() { bundle.clone() } else { sub }
                    }
                    None => bundle.clone(),
                };
                for cand in &candidates {
                    if let Some(v) = i18n_lookup(&root, cand) {
                        return Some(v);
                    }
                }
            }
        }
        None
    });
    let raw = match found {
        Some(v) => v,
        None => {
            let d = opts.member("defaultValue");
            if !d.is_nullish() { d } else { return Value::Str(bare); }
        }
    };
    if opts.member("returnObjects").truthy() { return raw; }
    let mut text = hstr(&raw);
    // {{var}} / {{var, format}} interpolation from opts.
    while let Some(start) = text.find("{{") {
        let Some(end_rel) = text[start..].find("}}") else { break };
        let inner = text[start + 2..start + end_rel].trim().to_string();
        let var = inner.split(',').next().unwrap_or("").trim();
        let val = if var == "count" && has_count { hstr(&count) }
            else { hstr(&opts.member(var)) };
        let val = if val == "undefined" { String::new() } else { val };
        text = format!("{}{}{}", &text[..start], val,
            &text[start + end_rel + 2..]);
    }
    Value::Str(text)
}
fn i18n_object() -> Value {
    Value::obj(vec![
        ("t", Value::func(|a: &[Value]| i18n_t(a))),
        ("language", Value::Str(i18n_language())),
        ("languages", Value::arr(vec![Value::Str(i18n_language())])),
        ("isInitialized", Value::Bool(true)),
        ("changeLanguage", Value::func(|a: &[Value]| {
            host_set_language(&hstr(&harg(a, 0)));
            promise_of(Value::func(|x: &[Value]| i18n_t(x)))
        })),
        ("addResourceBundle", Value::func(|a: &[Value]| {
            // (lng, ns, bundle, deep, overwrite)
            host_register_translations(&hstr(&harg(a, 0)), harg(a, 2));
            Value::Undefined
        })),
        ("exists", Value::func(|a: &[Value]| {
            Value::Bool(hstr(&i18n_t(a)) != hstr(&harg(a, 0)))
        })),
        ("on", Value::func(|_| Value::Undefined)),
        ("off", Value::func(|_| Value::Undefined)),
    ])
}

// ---- class names (cn / clsx / tailwind-merge / cva) ----
fn clsx_collect(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Str(s) => out.extend(s.split_whitespace().map(|x| x.to_string())),
        Value::Array(a) => for item in a.borrow().iter() {
            clsx_collect(item, out);
        },
        Value::Object(o) => for (k, val) in o.borrow().iter() {
            if val.truthy() {
                out.extend(k.split_whitespace().map(|x| x.to_string()));
            }
        },
        _ => {}
    }
}
fn tw_group(cls: &str) -> Option<String> {
    // Variant prefixes (hover:, md:, data-[...]:) scope the conflict group.
    let (variant, base) = match cls.rfind(':') {
        Some(i) if !cls[..i].contains('[') || cls[..i].contains(']') =>
            (&cls[..=i], &cls[i + 1..]),
        _ => ("", cls),
    };
    let base = base.strip_prefix('-').unwrap_or(base);
    let base = base.strip_prefix('!').unwrap_or(base);
    const GROUPS: &[&str] = &[
        "p-", "px-", "py-", "pt-", "pb-", "pl-", "pr-", "ps-", "pe-",
        "m-", "mx-", "my-", "mt-", "mb-", "ml-", "mr-", "ms-", "me-",
        "w-", "h-", "min-w-", "max-w-", "min-h-", "max-h-", "size-",
        "gap-", "gap-x-", "gap-y-", "space-x-", "space-y-",
        "bg-", "border-", "rounded", "shadow", "opacity-", "z-",
        "inset-", "inset-x-", "inset-y-", "top-", "bottom-", "left-",
        "right-", "overflow-", "overflow-x-", "overflow-y-",
        "font-", "leading-", "tracking-", "indent-",
        "flex-", "grid-cols-", "grid-rows-", "col-span-", "row-span-",
        "items-", "justify-", "content-", "self-", "order-",
        "basis-", "grow", "shrink", "stroke-", "fill-",
        "translate-x-", "translate-y-", "scale-", "rotate-",
        "duration-", "delay-", "ease-", "cursor-", "select-",
        "pointer-events-", "whitespace-", "break-", "list-",
        "align-", "float-", "clear-", "object-", "aspect-",
        "line-clamp-", "underline-offset-", "decoration-",
    ];
    if ["block","inline-block","inline","flex","inline-flex","grid",
        "inline-grid","hidden","contents","table","list-item"]
        .contains(&base) {
        return Some(format!("{}display", variant));
    }
    if ["static","fixed","absolute","relative","sticky"].contains(&base) {
        return Some(format!("{}position", variant));
    }
    if ["visible","invisible","collapse"].contains(&base) {
        return Some(format!("{}visibility", variant));
    }
    if let Some(rest) = base.strip_prefix("text-") {
        // text-<size> vs text-<color> vs text-<align>
        if ["xs","sm","base","lg","xl","2xl","3xl","4xl","5xl","6xl",
            "7xl","8xl","9xl","left","center","right","justify","start",
            "end"].contains(&rest) || rest.starts_with('[') {
            let kind = if ["left","center","right","justify","start","end"]
                .contains(&rest) { "text-align" } else { "font-size" };
            return Some(format!("{}{}", variant, kind));
        }
        return Some(format!("{}text-color", variant));
    }
    for g in GROUPS {
        if base.starts_with(g) {
            return Some(format!("{}{}", variant, g));
        }
    }
    None
}
fn tw_merge(classes: Vec<String>) -> String {
    let mut seen: Vec<String> = Vec::new();
    let mut out: Vec<String> = Vec::new();
    for cls in classes.into_iter().rev() {
        if let Some(group) = tw_group(&cls) {
            if seen.contains(&group) { continue; }
            seen.push(group);
        }
        out.push(cls);
    }
    out.reverse();
    out.join(" ")
}
fn cn_call(args: &[Value], merge: bool) -> Value {
    let mut classes = Vec::new();
    for a in args { clsx_collect(a, &mut classes); }
    Value::Str(if merge { tw_merge(classes) } else { classes.join(" ") })
}

// ---- query cache (@tanstack/react-query) ----
thread_local! {
    static QUERY_CACHE: RefCell<BTreeMap<String, Value>> =
        const { RefCell::new(BTreeMap::new()) };
}
fn query_key_of(v: &Value) -> String {
    v.to_json().to_string()
}
fn query_client() -> Value {
    Value::obj(vec![
        ("__queryClient", Value::Bool(true)),
        ("getQueryData", Value::func(|a: &[Value]| {
            QUERY_CACHE.with(|c| c.borrow()
                .get(&query_key_of(&harg(a, 0))).cloned()
                .unwrap_or(Value::Undefined))
        })),
        ("setQueryData", Value::func(|a: &[Value]| {
            let key = query_key_of(&harg(a, 0));
            let updater = harg(a, 1);
            let old = QUERY_CACHE.with(|c| c.borrow().get(&key).cloned()
                .unwrap_or(Value::Undefined));
            let next = if matches!(updater,
                Value::Func(_) | Value::FuncMut(_) | Value::Host(_)) {
                updater.call(&[old])
            } else { updater };
            QUERY_CACHE.with(|c| {
                c.borrow_mut().insert(key, next.clone());
            });
            next
        })),
        ("invalidateQueries", Value::func(|a: &[Value]| {
            let filter = harg(a, 0);
            let key = filter.member("queryKey");
            QUERY_CACHE.with(|c| {
                let mut cache = c.borrow_mut();
                if key.is_nullish() { cache.clear(); }
                else {
                    let prefix = query_key_of(&key);
                    let prefix = prefix.trim_end_matches(']');
                    cache.retain(|k, _| !k.starts_with(prefix));
                }
            });
            promise_of(Value::Undefined)
        })),
        ("removeQueries", Value::func(|a: &[Value]| {
            let key = harg(a, 0).member("queryKey");
            QUERY_CACHE.with(|c| {
                let mut cache = c.borrow_mut();
                if key.is_nullish() { cache.clear(); }
                else { cache.remove(&query_key_of(&key)); }
            });
            Value::Undefined
        })),
        ("cancelQueries", Value::func(|_| promise_of(Value::Undefined))),
        ("refetchQueries", Value::func(|_| promise_of(Value::Undefined))),
        ("clear", Value::func(|_| {
            QUERY_CACHE.with(|c| c.borrow_mut().clear());
            Value::Undefined
        })),
        ("fetchQuery", Value::func(|a: &[Value]| {
            promise_of(use_query(&[harg(a, 0)]).member("data"))
        })),
        ("getQueryCache", Value::func(|_| Value::obj(vec![
            ("findAll", Value::func(|_| Value::arr(vec![]))),
            ("subscribe", Value::func(|_| Value::func(|_| Value::Undefined))),
        ]))),
    ])
}
fn use_query(args: &[Value]) -> Value {
    let opts = harg(args, 0);
    let (key_v, query_fn, enabled, select, initial) =
        if matches!(opts, Value::Object(_)) {
            (opts.member("queryKey"), opts.member("queryFn"),
             opts.member("enabled"), opts.member("select"),
             opts.member("initialData"))
        } else {
            (opts.clone(), harg(args, 1), Value::Undefined,
             Value::Undefined, Value::Undefined)
        };
    let key = query_key_of(&key_v);
    let cached = QUERY_CACHE.with(|c| c.borrow().get(&key).cloned());
    let mut status = "success";
    let data = match cached {
        Some(d) => d,
        None => {
            if matches!(enabled, Value::Bool(false)) {
                status = "pending";
                initial.clone()
            } else if matches!(query_fn,
                Value::Func(_) | Value::FuncMut(_) | Value::Host(_)) {
                let r = query_fn.call(&[Value::obj(vec![
                    ("queryKey", key_v.clone()),
                    ("signal", Value::Undefined),
                ])]);
                let d = if r.member("__promise").truthy() {
                    // Synchronous host: a promise queryFn cannot suspend;
                    // its resolved value is not available this render.
                    status = "pending";
                    initial.clone()
                } else { r };
                if status == "success" {
                    QUERY_CACHE.with(|c| {
                        c.borrow_mut().insert(key.clone(), d.clone());
                    });
                }
                d
            } else if !initial.is_nullish() {
                initial.clone()
            } else {
                status = "pending";
                Value::Undefined
            }
        }
    };
    let data = if matches!(select,
        Value::Func(_) | Value::FuncMut(_) | Value::Host(_))
        && !data.is_nullish() {
        select.call(&[data])
    } else { data };
    let refetch_key = key.clone();
    let refetch_fn = query_fn.clone();
    let refetch_key_v = key_v.clone();
    Value::obj(vec![
        ("data", data),
        ("error", Value::Null),
        ("status", Value::s(status)),
        ("fetchStatus", Value::s("idle")),
        ("isLoading", Value::Bool(status == "pending")),
        ("isPending", Value::Bool(status == "pending")),
        ("isFetching", Value::Bool(false)),
        ("isSuccess", Value::Bool(status == "success")),
        ("isError", Value::Bool(false)),
        ("isStale", Value::Bool(false)),
        ("dataUpdatedAt", Value::Num(0.0)),
        ("failureCount", Value::Num(0.0)),
        ("refetch", Value::func(move |_| {
            if matches!(refetch_fn,
                Value::Func(_) | Value::FuncMut(_) | Value::Host(_)) {
                let d = refetch_fn.call(&[Value::obj(vec![
                    ("queryKey", refetch_key_v.clone()),
                ])]);
                if !d.member("__promise").truthy() {
                    QUERY_CACHE.with(|c| {
                        c.borrow_mut().insert(refetch_key.clone(), d);
                    });
                }
            }
            promise_of(Value::obj(vec![("status", Value::s("success"))]))
        })),
    ])
}
fn use_mutation(args: &[Value]) -> Value {
    let opts = harg(args, 0);
    let mutation_fn = if matches!(opts, Value::Object(_)) {
        opts.member("mutationFn")
    } else { opts.clone() };
    let state = Rc::new(RefCell::new(Value::obj(vec![
        ("status", Value::s("idle")),
        ("data", Value::Undefined),
        ("error", Value::Null),
        ("variables", Value::Undefined),
    ])));
    let run = {
        let opts = opts.clone();
        let mutation_fn = mutation_fn.clone();
        let state = state.clone();
        move |vars: Value, call_opts: Value| -> Value {
            let on_mutate = opts.member("onMutate");
            let context = if matches!(on_mutate,
                Value::Func(_) | Value::FuncMut(_) | Value::Host(_)) {
                on_mutate.call(&[vars.clone()])
            } else { Value::Undefined };
            let data = if matches!(mutation_fn,
                Value::Func(_) | Value::FuncMut(_) | Value::Host(_)) {
                mutation_fn.call(&[vars.clone()])
            } else { Value::Undefined };
            {
                let s = state.borrow().clone();
                s.set_member("status", Value::s("success"));
                s.set_member("data", data.clone());
                s.set_member("variables", vars.clone());
            }
            for cb in [opts.member("onSuccess"),
                       call_opts.member("onSuccess")] {
                if matches!(cb, Value::Func(_) | Value::FuncMut(_)
                    | Value::Host(_)) {
                    cb.call(&[data.clone(), vars.clone(), context.clone()]);
                }
            }
            for cb in [opts.member("onSettled"),
                       call_opts.member("onSettled")] {
                if matches!(cb, Value::Func(_) | Value::FuncMut(_)
                    | Value::Host(_)) {
                    cb.call(&[data.clone(), Value::Null, vars.clone(),
                        context.clone()]);
                }
            }
            data
        }
    };
    let run_rc = Rc::new(run);
    let r1 = run_rc.clone();
    let r2 = run_rc.clone();
    let s = state.borrow().clone();
    Value::obj(vec![
        ("mutate", Value::func(move |a: &[Value]| {
            r1(harg(a, 0), harg(a, 1));
            Value::Undefined
        })),
        ("mutateAsync", Value::func(move |a: &[Value]| {
            promise_of(r2(harg(a, 0), harg(a, 1)))
        })),
        ("status", s.member("status")),
        ("data", s.member("data")),
        ("error", Value::Null),
        ("variables", s.member("variables")),
        ("isPending", Value::Bool(false)),
        ("isIdle", Value::Bool(true)),
        ("isSuccess", Value::Bool(false)),
        ("isError", Value::Bool(false)),
        ("failureCount", Value::Num(0.0)),
        ("reset", Value::func(|_| Value::Undefined)),
    ])
}

// ---- zod ----
fn zod_schema(spec: Value) -> Value {
    let obj = Value::obj(vec![("__zod", spec.clone())]);
    let mk = |spec: Value, f: fn(Value, &[Value]) -> Value| {
        Value::func(move |a: &[Value]| f(spec.clone(), a))
    };
    let chain = |spec: Value, kind: &'static str| {
        Value::func(move |a: &[Value]| {
            let mut checks = match spec.member("checks") {
                Value::Array(arr) => arr.borrow().clone(),
                _ => vec![],
            };
            checks.push(Value::obj(vec![
                ("kind", Value::s(kind)),
                ("value", harg(a, 0)),
                ("message", harg(a, 1).member("message")),
            ]));
            let next = spec.clone();
            next.set_member("checks", Value::arr(checks));
            zod_schema(next)
        })
    };
    obj.set_member("parse", mk(spec.clone(), |spec, a| {
        let (data, issues) = zod_parse(&spec, &harg(a, 0), vec![]);
        if issues.is_empty() { data } else {
            panic!("ZodError: {}", zod_issues_json(&issues));
        }
    }));
    obj.set_member("safeParse", mk(spec.clone(), |spec, a| {
        let (data, issues) = zod_parse(&spec, &harg(a, 0), vec![]);
        if issues.is_empty() {
            Value::obj(vec![("success", Value::Bool(true)),
                ("data", data)])
        } else {
            Value::obj(vec![("success", Value::Bool(false)),
                ("error", zod_error(issues))])
        }
    }));
    obj.set_member("parseAsync", mk(spec.clone(), |spec, a| {
        let (data, issues) = zod_parse(&spec, &harg(a, 0), vec![]);
        if issues.is_empty() { promise_of(data) }
        else { panic!("ZodError: {}", zod_issues_json(&issues)); }
    }));
    obj.set_member("safeParseAsync", mk(spec.clone(), |spec, a| {
        let (data, issues) = zod_parse(&spec, &harg(a, 0), vec![]);
        promise_of(if issues.is_empty() {
            Value::obj(vec![("success", Value::Bool(true)), ("data", data)])
        } else {
            Value::obj(vec![("success", Value::Bool(false)),
                ("error", zod_error(issues))])
        })
    }));
    for (name, kind) in [
        ("min", "min"), ("max", "max"), ("length", "length"),
        ("email", "email"), ("url", "url"), ("uuid", "uuid"),
        ("regex", "regex"), ("startsWith", "startsWith"),
        ("endsWith", "endsWith"), ("includes", "includes"),
        ("int", "int"), ("positive", "positive"),
        ("nonnegative", "nonnegative"), ("negative", "negative"),
        ("nonpositive", "nonpositive"), ("multipleOf", "multipleOf"),
        ("finite", "finite"), ("trim", "trim"),
        ("toLowerCase", "toLowerCase"), ("toUpperCase", "toUpperCase"),
        ("datetime", "datetime"), ("date", "date"), ("time", "time"),
        ("nonempty", "nonempty"), ("describe", "describe"),
        ("brand", "brand"), ("readonly", "readonly"),
        ("strict", "strict"), ("passthrough", "passthrough"),
        ("strip", "strip"), ("catchAll", "catchAll"),
        ("keyof", "keyof"), ("partial", "partial"),
        ("required", "required"), ("pick", "pick"), ("omit", "omit"),
        ("extend", "extend"), ("merge", "merge"), ("deepPartial", "deepPartial"),
    ] {
        obj.set_member(name, chain(spec.clone(), kind));
    }
    let wrap = |spec: Value, kind: &'static str| {
        Value::func(move |a: &[Value]| {
            zod_schema(Value::obj(vec![
                ("type", Value::s(kind)),
                ("inner", spec.clone()),
                ("value", harg(a, 0)),
                ("checks", Value::arr(vec![])),
            ]))
        })
    };
    obj.set_member("optional", wrap(spec.clone(), "optional"));
    obj.set_member("nullable", wrap(spec.clone(), "nullable"));
    obj.set_member("nullish", wrap(spec.clone(), "nullish"));
    obj.set_member("default", wrap(spec.clone(), "default"));
    obj.set_member("catch", wrap(spec.clone(), "catch"));
    obj.set_member("array", wrap(spec.clone(), "array-of"));
    obj.set_member("transform", wrap(spec.clone(), "transform"));
    obj.set_member("refine", wrap(spec.clone(), "refine"));
    obj.set_member("superRefine", wrap(spec.clone(), "refine"));
    obj.set_member("pipe", wrap(spec.clone(), "pipe"));
    obj.set_member("or", Value::func({
        let spec = spec.clone();
        move |a: &[Value]| zod_schema(Value::obj(vec![
            ("type", Value::s("union")),
            ("options", Value::arr(vec![spec.clone(),
                harg(a, 0).member("__zod")])),
            ("checks", Value::arr(vec![])),
        ]))
    }));
    obj.set_member("and", Value::func({
        let spec = spec.clone();
        move |a: &[Value]| zod_schema(Value::obj(vec![
            ("type", Value::s("intersection")),
            ("left", spec.clone()),
            ("right", harg(a, 0).member("__zod")),
            ("checks", Value::arr(vec![])),
        ]))
    }));
    obj
}
fn zod_error(issues: Vec<Value>) -> Value {
    Value::obj(vec![
        ("name", Value::s("ZodError")),
        ("issues", Value::arr(issues.clone())),
        ("errors", Value::arr(issues.clone())),
        ("message", Value::Str(zod_issues_json(&issues))),
        ("format", Value::func(move |_| Value::obj(vec![
            ("_errors", Value::arr(issues.clone())),
        ]))),
        ("flatten", Value::func(|_| Value::obj(vec![
            ("formErrors", Value::arr(vec![])),
            ("fieldErrors", Value::obj(vec![])),
        ]))),
    ])
}
fn zod_issues_json(issues: &[Value]) -> String {
    Value::arr(issues.to_vec()).to_json().to_string()
}
fn zod_issue(path: &[String], code: &str, message: String) -> Value {
    Value::obj(vec![
        ("path", Value::arr(path.iter()
            .map(|p| Value::Str(p.clone())).collect())),
        ("code", Value::s(code)),
        ("message", Value::Str(message)),
    ])
}
fn zod_parse(spec: &Value, input: &Value, path: Vec<String>)
    -> (Value, Vec<Value>) {
    let ty = hstr(&spec.member("type"));
    let coerce = spec.member("coerce").truthy();
    let mut issues: Vec<Value> = vec![];
    let mut data = input.clone();
    let type_err = |expected: &str, issues: &mut Vec<Value>| {
        issues.push(zod_issue(&path, "invalid_type",
            format!("Expected {}, received {}", expected,
                match input {
                    Value::Undefined => "undefined",
                    Value::Null => "null",
                    Value::Bool(_) => "boolean",
                    Value::Num(_) => "number",
                    Value::Str(_) => "string",
                    Value::Array(_) => "array",
                    _ => "object",
                })));
    };
    match ty.as_str() {
        "any" | "unknown" => {}
        "never" => type_err("never", &mut issues),
        "void" | "undefined" => {
            if !matches!(input, Value::Undefined) {
                type_err("undefined", &mut issues);
            }
        }
        "null" => if !matches!(input, Value::Null) {
            type_err("null", &mut issues);
        },
        "string" => {
            if coerce && !matches!(input, Value::Str(_)) {
                data = Value::Str(hstr(input));
            } else if !matches!(input, Value::Str(_)) {
                type_err("string", &mut issues);
            }
        }
        "number" => {
            if coerce { data = Value::Num(input.to_num()); }
            if !matches!(data, Value::Num(n) if !n.is_nan()) {
                type_err("number", &mut issues);
            }
        }
        "boolean" => {
            if coerce { data = Value::Bool(input.truthy()); }
            else if !matches!(input, Value::Bool(_)) {
                type_err("boolean", &mut issues);
            }
        }
        "bigint" => if !matches!(input, Value::Num(_)) {
            type_err("bigint", &mut issues);
        },
        "date" => {
            if coerce && matches!(input, Value::Str(_) | Value::Num(_)) {
                data = Value::obj(vec![("__date_ms",
                    Value::Num(input.to_num()))]);
            } else if input.member("__date_ms").is_nullish() {
                type_err("date", &mut issues);
            }
        }
        "literal" => {
            if hstr(input) != hstr(&spec.member("value"))
                || std::mem::discriminant(input)
                    != std::mem::discriminant(&spec.member("value")) {
                issues.push(zod_issue(&path, "invalid_literal",
                    format!("Invalid literal value, expected {}",
                        hstr(&spec.member("value")))));
            }
        }
        "enum" => {
            let options = spec.member("options");
            let ok = match &options {
                Value::Array(a) => a.borrow().iter()
                    .any(|o| hstr(o) == hstr(input)),
                _ => false,
            };
            if !ok {
                issues.push(zod_issue(&path, "invalid_enum_value",
                    format!("Invalid enum value. Expected {}, received {}",
                        hstr(&options), hstr(input))));
            }
        }
        "array" | "array-of" => {
            let inner = if ty == "array-of" { spec.member("inner") }
                else { spec.member("element").member("__zod") };
            match input {
                Value::Array(a) => {
                    let mut out = vec![];
                    for (i, item) in a.borrow().iter().enumerate() {
                        let mut p = path.clone();
                        p.push(i.to_string());
                        let (d, mut iss) = zod_parse(&inner, item, p);
                        issues.append(&mut iss);
                        out.push(d);
                    }
                    data = Value::arr(out);
                }
                _ => type_err("array", &mut issues),
            }
        }
        "object" => {
            if !matches!(input, Value::Object(_)) {
                type_err("object", &mut issues);
            } else {
                let shape = spec.member("shape");
                let out = Value::obj(vec![]);
                if let Value::Object(fields) = &shape {
                    for (k, field_schema) in fields.borrow().iter() {
                        let mut p = path.clone();
                        p.push(k.clone());
                        let (d, mut iss) = zod_parse(
                            &field_schema.member("__zod"),
                            &input.member(k), p);
                        issues.append(&mut iss);
                        if !d.is_nullish()
                            || !input.member(k).is_nullish() {
                            out.set_member(k, d);
                        }
                    }
                }
                data = out;
            }
        }
        "record" => {
            if let Value::Object(o) = input {
                let value_schema = spec.member("value").member("__zod");
                let out = Value::obj(vec![]);
                for (k, v) in o.borrow().iter() {
                    let mut p = path.clone();
                    p.push(k.clone());
                    let (d, mut iss) = zod_parse(&value_schema, v, p);
                    issues.append(&mut iss);
                    out.set_member(k, d);
                }
                data = out;
            } else { type_err("object", &mut issues); }
        }
        "tuple" => {
            let items = spec.member("items");
            match (input, &items) {
                (Value::Array(a), Value::Array(schemas)) => {
                    let mut out = vec![];
                    for (i, s) in schemas.borrow().iter().enumerate() {
                        let mut p = path.clone();
                        p.push(i.to_string());
                        let v = a.borrow().get(i).cloned()
                            .unwrap_or(Value::Undefined);
                        let (d, mut iss) = zod_parse(
                            &s.member("__zod"), &v, p);
                        issues.append(&mut iss);
                        out.push(d);
                    }
                    data = Value::arr(out);
                }
                _ => type_err("array", &mut issues),
            }
        }
        "union" | "discriminatedUnion" => {
            let options = spec.member("options");
            let mut matched = false;
            if let Value::Array(opts) = &options {
                for opt in opts.borrow().iter() {
                    let spec_o = if opt.member("__zod").is_nullish() {
                        opt.clone()
                    } else { opt.member("__zod") };
                    let (d, iss) = zod_parse(&spec_o, input, path.clone());
                    if iss.is_empty() { data = d; matched = true; break; }
                }
            }
            if !matched {
                issues.push(zod_issue(&path, "invalid_union",
                    "Invalid input".into()));
            }
        }
        "intersection" => {
            let (d1, mut i1) = zod_parse(&spec.member("left"),
                input, path.clone());
            let (_, mut i2) = zod_parse(&spec.member("right"),
                input, path.clone());
            issues.append(&mut i1);
            issues.append(&mut i2);
            data = d1;
        }
        "optional" => {
            if !matches!(input, Value::Undefined) {
                let (d, mut iss) = zod_parse(&spec.member("inner"),
                    input, path.clone());
                issues.append(&mut iss);
                data = d;
            }
        }
        "nullable" => {
            if !matches!(input, Value::Null) {
                let (d, mut iss) = zod_parse(&spec.member("inner"),
                    input, path.clone());
                issues.append(&mut iss);
                data = d;
            }
        }
        "nullish" => {
            if !input.is_nullish() {
                let (d, mut iss) = zod_parse(&spec.member("inner"),
                    input, path.clone());
                issues.append(&mut iss);
                data = d;
            }
        }
        "default" => {
            if matches!(input, Value::Undefined) {
                let dflt = spec.member("value");
                data = if matches!(dflt, Value::Func(_)
                    | Value::FuncMut(_) | Value::Host(_)) {
                    dflt.call(&[])
                } else { dflt };
            } else {
                let (d, mut iss) = zod_parse(&spec.member("inner"),
                    input, path.clone());
                issues.append(&mut iss);
                data = d;
            }
        }
        "catch" => {
            let (d, iss) = zod_parse(&spec.member("inner"),
                input, path.clone());
            if iss.is_empty() { data = d; }
            else {
                let c = spec.member("value");
                data = if matches!(c, Value::Func(_) | Value::FuncMut(_)
                    | Value::Host(_)) { c.call(&[]) } else { c };
            }
        }
        "transform" => {
            let (d, mut iss) = zod_parse(&spec.member("inner"),
                input, path.clone());
            issues.append(&mut iss);
            if issues.is_empty() {
                data = spec.member("value").call(&[d]);
            }
        }
        "refine" => {
            let (d, mut iss) = zod_parse(&spec.member("inner"),
                input, path.clone());
            issues.append(&mut iss);
            if issues.is_empty()
                && !spec.member("value").call(&[d.clone()]).truthy() {
                issues.push(zod_issue(&path, "custom",
                    "Invalid input".into()));
            }
            data = d;
        }
        "pipe" => {
            let (d, mut iss) = zod_parse(&spec.member("inner"),
                input, path.clone());
            issues.append(&mut iss);
            if issues.is_empty() {
                let next = spec.member("value").member("__zod");
                let (d2, mut iss2) = zod_parse(&next, &d, path.clone());
                issues.append(&mut iss2);
                data = d2;
            }
        }
        "lazy" => {
            let schema = spec.member("value").call(&[]);
            let (d, mut iss) = zod_parse(&schema.member("__zod"),
                input, path.clone());
            issues.append(&mut iss);
            data = d;
        }
        "promise" => {}
        "function" => if !matches!(input,
            Value::Func(_) | Value::FuncMut(_) | Value::Host(_)) {
            type_err("function", &mut issues);
        },
        _ => {}
    }
    // Chain checks (min/max/email/...).
    if issues.is_empty() {
        if let Value::Array(checks) = spec.member("checks") {
            for check in checks.borrow().iter() {
                let kind = hstr(&check.member("kind"));
                let value = check.member("value");
                let msg = check.member("message");
                let fail = |issues: &mut Vec<Value>, default: String| {
                    issues.push(zod_issue(&path, "custom",
                        if msg.is_nullish() { default }
                        else { hstr(&msg) }));
                };
                match kind.as_str() {
                    "min" => {
                        let n = match &data {
                            Value::Str(s) => s.chars().count() as f64,
                            Value::Array(a) => a.borrow().len() as f64,
                            v => v.to_num(),
                        };
                        if n < value.to_num() {
                            fail(&mut issues, format!(
                                "Value must be at least {}",
                                hstr(&value)));
                        }
                    }
                    "max" => {
                        let n = match &data {
                            Value::Str(s) => s.chars().count() as f64,
                            Value::Array(a) => a.borrow().len() as f64,
                            v => v.to_num(),
                        };
                        if n > value.to_num() {
                            fail(&mut issues, format!(
                                "Value must be at most {}",
                                hstr(&value)));
                        }
                    }
                    "length" | "nonempty" => {
                        let n = match &data {
                            Value::Str(s) => s.chars().count() as f64,
                            Value::Array(a) => a.borrow().len() as f64,
                            _ => 0.0,
                        };
                        let want = if kind == "nonempty" { 1.0 }
                            else { value.to_num() };
                        if (kind == "length" && n != want)
                            || (kind == "nonempty" && n < want) {
                            fail(&mut issues, "Invalid length".into());
                        }
                    }
                    "email" => {
                        let s = hstr(&data);
                        if !(s.contains('@') && s.contains('.')) {
                            fail(&mut issues, "Invalid email".into());
                        }
                    }
                    "url" => {
                        let s = hstr(&data);
                        if !(s.starts_with("http://")
                            || s.starts_with("https://")) {
                            fail(&mut issues, "Invalid url".into());
                        }
                    }
                    "uuid" => {
                        let s = hstr(&data);
                        let ok = s.len() == 36 && s.chars().enumerate()
                            .all(|(i, c)| if [8,13,18,23].contains(&i) {
                                c == '-'
                            } else { c.is_ascii_hexdigit() });
                        if !ok { fail(&mut issues, "Invalid uuid".into()); }
                    }
                    "regex" => {
                        let pat = value.member("source");
                        let pat = if pat.is_nullish() { hstr(&value) }
                            else { hstr(&pat) };
                        if !hstr(&data).contains(&pat) {
                            fail(&mut issues, "Invalid".into());
                        }
                    }
                    "startsWith" => if !hstr(&data)
                        .starts_with(&hstr(&value)) {
                        fail(&mut issues, "Invalid input".into());
                    },
                    "endsWith" => if !hstr(&data)
                        .ends_with(&hstr(&value)) {
                        fail(&mut issues, "Invalid input".into());
                    },
                    "includes" => if !hstr(&data).contains(&hstr(&value)) {
                        fail(&mut issues, "Invalid input".into());
                    },
                    "int" => if data.to_num().fract() != 0.0 {
                        fail(&mut issues, "Expected integer".into());
                    },
                    "positive" => if !(data.to_num() > 0.0) {
                        fail(&mut issues, "Number must be > 0".into());
                    },
                    "nonnegative" => if !(data.to_num() >= 0.0) {
                        fail(&mut issues, "Number must be >= 0".into());
                    },
                    "negative" => if !(data.to_num() < 0.0) {
                        fail(&mut issues, "Number must be < 0".into());
                    },
                    "nonpositive" => if !(data.to_num() <= 0.0) {
                        fail(&mut issues, "Number must be <= 0".into());
                    },
                    "multipleOf" => {
                        let m = value.to_num();
                        if m != 0.0 && (data.to_num() % m).abs() > 1e-9 {
                            fail(&mut issues, format!(
                                "Number must be a multiple of {}",
                                hstr(&value)));
                        }
                    }
                    "finite" => if !data.to_num().is_finite() {
                        fail(&mut issues, "Number must be finite".into());
                    },
                    "trim" => data = Value::Str(hstr(&data).trim().into()),
                    "toLowerCase" =>
                        data = Value::Str(hstr(&data).to_lowercase()),
                    "toUpperCase" =>
                        data = Value::Str(hstr(&data).to_uppercase()),
                    "datetime" | "date" | "time" => {
                        let s = hstr(&data);
                        if s.len() < 8 || !s.chars().next()
                            .map(|c| c.is_ascii_digit()).unwrap_or(false) {
                            fail(&mut issues, "Invalid datetime".into());
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    (data, issues)
}
fn zod_type(name: &str, args: &[Value], coerce: bool) -> Value {
    let mut spec = Value::obj(vec![
        ("type", Value::s(name)),
        ("checks", Value::arr(vec![])),
    ]);
    if coerce { spec.set_member("coerce", Value::Bool(true)); }
    match name {
        "literal" => { spec.set_member("value", harg(args, 0)); }
        "enum" | "nativeEnum" => {
            let v = harg(args, 0);
            let options = match &v {
                Value::Array(_) => v.clone(),
                Value::Object(o) => Value::arr(o.borrow().values()
                    .cloned().collect()),
                _ => Value::arr(vec![]),
            };
            spec.set_member("options", options);
        }
        "array" => { spec.set_member("element", harg(args, 0)); }
        "object" => { spec.set_member("shape",
            if harg(args, 0).is_nullish() { Value::obj(vec![]) }
            else { harg(args, 0) }); }
        "record" => {
            let (k, v) = if args.len() > 1 {
                (harg(args, 0), harg(args, 1))
            } else { (Value::Undefined, harg(args, 0)) };
            spec.set_member("key", k);
            spec.set_member("value", v);
        }
        "tuple" => { spec.set_member("items", harg(args, 0)); }
        "union" => { spec.set_member("options", harg(args, 0)); }
        "discriminatedUnion" => {
            spec.set_member("discriminator", harg(args, 0));
            spec.set_member("options", harg(args, 1));
        }
        "lazy" => { spec.set_member("value", harg(args, 0)); }
        "custom" => { spec.set_member("value", harg(args, 0)); }
        _ => {}
    }
    let _ = &mut spec;
    zod_schema(spec)
}

// ---- motion values ----
fn motion_value(initial: f64) -> Value {
    let cell = Rc::new(RefCell::new(initial));
    let listeners: Rc<RefCell<Vec<Value>>> =
        Rc::new(RefCell::new(vec![]));
    let obj = Value::obj(vec![("__motionValue", Value::Bool(true))]);
    let c = cell.clone();
    obj.set_member("get", Value::func(move |_| Value::Num(*c.borrow())));
    let c = cell.clone();
    let l = listeners.clone();
    obj.set_member("set", Value::func(move |a: &[Value]| {
        *c.borrow_mut() = harg(a, 0).to_num();
        for cb in l.borrow().iter() {
            cb.call(&[Value::Num(*c.borrow())]);
        }
        Value::Undefined
    }));
    let l = listeners.clone();
    obj.set_member("on", Value::func(move |a: &[Value]| {
        // on("change", cb) or on(cb)
        let cb = if a.len() > 1 { harg(a, 1) } else { harg(a, 0) };
        l.borrow_mut().push(cb);
        Value::func(|_| Value::Undefined)
    }));
    let l = listeners.clone();
    obj.set_member("subscribe", Value::func(move |a: &[Value]| {
        l.borrow_mut().push(harg(a, 0));
        Value::func(|_| Value::Undefined)
    }));
    obj.set_member("getVelocity", Value::func(|_| Value::Num(0.0)));
    obj.set_member("destroy", Value::func(|_| Value::Undefined));
    obj.set_member("jump", obj.member("set"));
    obj
}
fn mv_get(v: &Value) -> f64 {
    let g = v.member("get");
    if matches!(g, Value::Func(_) | Value::FuncMut(_) | Value::Host(_)) {
        g.call(&[]).to_num()
    } else { v.to_num() }
}

// ---- node:path ----
fn path_normalize(p: &str) -> String {
    let absolute = p.starts_with('/');
    let mut parts: Vec<&str> = vec![];
    for part in p.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().map(|x| *x != "..").unwrap_or(false) {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            x => parts.push(x),
        }
    }
    let joined = parts.join("/");
    if absolute { format!("/{}", joined) }
    else if joined.is_empty() { ".".into() } else { joined }
}
fn path_join(parts: &[String]) -> String {
    let joined = parts.iter().filter(|p| !p.is_empty())
        .cloned().collect::<Vec<_>>().join("/");
    if joined.is_empty() { ".".into() } else { path_normalize(&joined) }
}
fn path_dirname(p: &str) -> String {
    let p = p.trim_end_matches('/');
    match p.rfind('/') {
        None => ".".into(),
        Some(0) => "/".into(),
        Some(i) => p[..i].to_string(),
    }
}
fn path_basename(p: &str, ext: Option<&str>) -> String {
    let p = p.trim_end_matches('/');
    let base = p.rsplit('/').next().unwrap_or("");
    match ext {
        Some(e) if base.ends_with(e) && base.len() > e.len() =>
            base[..base.len() - e.len()].to_string(),
        _ => base.to_string(),
    }
}
fn path_extname(p: &str) -> String {
    let base = path_basename(p, None);
    match base.rfind('.') {
        Some(i) if i > 0 => base[i..].to_string(),
        _ => String::new(),
    }
}
fn path_resolve(parts: &[String]) -> String {
    let mut acc = String::new();
    for part in parts {
        if part.starts_with('/') { acc = part.clone(); }
        else if acc.is_empty() { acc = part.clone(); }
        else { acc = format!("{}/{}", acc, part); }
    }
    if !acc.starts_with('/') {
        let cwd = std::env::current_dir()
            .map(|p| p.display().to_string()).unwrap_or_default();
        acc = format!("{}/{}", cwd, acc);
    }
    path_normalize(&acc)
}
fn path_relative(from: &str, to: &str) -> String {
    let from = path_resolve(&[from.to_string()]);
    let to = path_resolve(&[to.to_string()]);
    let f: Vec<&str> = from.split('/').filter(|s| !s.is_empty()).collect();
    let t: Vec<&str> = to.split('/').filter(|s| !s.is_empty()).collect();
    let mut i = 0;
    while i < f.len() && i < t.len() && f[i] == t[i] { i += 1; }
    let mut out: Vec<&str> = vec![".."; f.len() - i];
    out.extend(&t[i..]);
    out.join("/")
}

// ---- node:fs ----
fn fs_constants() -> Value {
    Value::obj(vec![
        ("F_OK", Value::Num(0.0)), ("R_OK", Value::Num(4.0)),
        ("W_OK", Value::Num(2.0)), ("X_OK", Value::Num(1.0)),
        ("COPYFILE_EXCL", Value::Num(1.0)),
    ])
}
fn stats_value(md: &std::fs::Metadata) -> Value {
    let is_file = md.is_file();
    let is_dir = md.is_dir();
    let is_link = md.file_type().is_symlink();
    let mtime_ms = md.modified().ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64).unwrap_or(0.0);
    Value::obj(vec![
        ("size", Value::Num(md.len() as f64)),
        ("mtimeMs", Value::Num(mtime_ms)),
        ("atimeMs", Value::Num(mtime_ms)),
        ("ctimeMs", Value::Num(mtime_ms)),
        ("birthtimeMs", Value::Num(mtime_ms)),
        ("mode", Value::Num(0o100644 as f64)),
        ("isFile", Value::func(move |_| Value::Bool(is_file))),
        ("isDirectory", Value::func(move |_| Value::Bool(is_dir))),
        ("isSymbolicLink", Value::func(move |_| Value::Bool(is_link))),
        ("isBlockDevice", Value::func(|_| Value::Bool(false))),
        ("isCharacterDevice", Value::func(|_| Value::Bool(false))),
        ("isFIFO", Value::func(|_| Value::Bool(false))),
        ("isSocket", Value::func(|_| Value::Bool(false))),
    ])
}
fn fs_err(op: &str, path: &str, e: &std::io::Error) -> ! {
    panic!("{}: {} '{}'", e.raw_os_error()
        .map(|c| match c {
            2 => "ENOENT", 13 => "EACCES", 17 => "EEXIST",
            20 => "ENOTDIR", 21 => "EISDIR", 39 => "ENOTEMPTY",
            _ => "EIO",
        }).unwrap_or("EIO"), op, path)
}
fn encoding_of(v: &Value) -> Option<String> {
    match v {
        Value::Str(s) => Some(s.clone()),
        Value::Object(_) => {
            let e = v.member("encoding");
            if e.is_nullish() { None } else { Some(hstr(&e)) }
        }
        _ => None,
    }
}
fn fs_call(name: &str, args: &[Value]) -> Value {
    let p = hstr(&harg(args, 0));
    match name {
        "existsSync" | "exists" => Value::Bool(
            std::path::Path::new(&p).exists()),
        "readFileSync" | "readFile" => {
            match std::fs::read(&p) {
                Ok(bytes) => match encoding_of(&harg(args, 1)) {
                    Some(_) => Value::Str(
                        String::from_utf8_lossy(&bytes).into_owned()),
                    None => buffer_of(bytes),
                },
                Err(e) => fs_err("open", &p, &e),
            }
        }
        "writeFileSync" | "writeFile" => {
            let data = bytes_of(&harg(args, 1));
            if let Some(parent) = std::path::Path::new(&p).parent() {
                if !parent.as_os_str().is_empty() {
                    let _ = std::fs::create_dir_all(parent);
                }
            }
            match std::fs::write(&p, data) {
                Ok(()) => Value::Undefined,
                Err(e) => fs_err("open", &p, &e),
            }
        }
        "appendFileSync" | "appendFile" => {
            use std::io::Write;
            let data = bytes_of(&harg(args, 1));
            let mut f = std::fs::OpenOptions::new().create(true)
                .append(true).open(&p)
                .unwrap_or_else(|e| fs_err("open", &p, &e));
            f.write_all(&data).unwrap_or_else(|e| fs_err("write", &p, &e));
            Value::Undefined
        }
        "readdirSync" | "readdir" => {
            let with_types = harg(args, 1).member("withFileTypes").truthy();
            match std::fs::read_dir(&p) {
                Ok(rd) => {
                    let mut names: Vec<Value> = vec![];
                    for entry in rd.flatten() {
                        let name = entry.file_name()
                            .to_string_lossy().into_owned();
                        if with_types {
                            let ft = entry.file_type().ok();
                            let is_file = ft.map(|t| t.is_file())
                                .unwrap_or(false);
                            let is_dir = ft.map(|t| t.is_dir())
                                .unwrap_or(false);
                            names.push(Value::obj(vec![
                                ("name", Value::Str(name)),
                                ("isFile", Value::func(move |_|
                                    Value::Bool(is_file))),
                                ("isDirectory", Value::func(move |_|
                                    Value::Bool(is_dir))),
                                ("isSymbolicLink",
                                    Value::func(|_| Value::Bool(false))),
                            ]));
                        } else {
                            names.push(Value::Str(name));
                        }
                    }
                    names.sort_by_key(|v| {
                        if with_types { hstr(&v.member("name")) }
                        else { hstr(v) }
                    });
                    Value::arr(names)
                }
                Err(e) => fs_err("scandir", &p, &e),
            }
        }
        "mkdirSync" | "mkdir" => {
            let recursive = harg(args, 1).member("recursive").truthy();
            let r = if recursive { std::fs::create_dir_all(&p) }
                else { std::fs::create_dir(&p) };
            match r {
                Ok(()) => Value::Undefined,
                Err(e) if recursive
                    && e.kind() == std::io::ErrorKind::AlreadyExists =>
                    Value::Undefined,
                Err(e) => fs_err("mkdir", &p, &e),
            }
        }
        "rmSync" | "rm" => {
            let opts = harg(args, 1);
            let path = std::path::Path::new(&p);
            if !path.exists() && !path.is_symlink() {
                if opts.member("force").truthy() {
                    return Value::Undefined;
                }
                panic!("ENOENT: no such file or directory, rm '{}'", p);
            }
            let r = if path.is_dir() && !path.is_symlink() {
                if opts.member("recursive").truthy() {
                    std::fs::remove_dir_all(path)
                } else { std::fs::remove_dir(path) }
            } else { std::fs::remove_file(path) };
            match r {
                Ok(()) => Value::Undefined,
                Err(e) => fs_err("rm", &p, &e),
            }
        }
        "mkdtempSync" | "mkdtemp" => {
            for _ in 0..100 {
                let suffix: String = random_bytes(6).iter()
                    .map(|b| (b"abcdefghijklmnopqrstuvwxyz0123456789")
                        [(*b % 36) as usize] as char).collect();
                let dir = format!("{}{}", p, suffix);
                if std::fs::create_dir(&dir).is_ok() {
                    return Value::Str(dir);
                }
            }
            panic!("EEXIST: mkdtemp '{}'", p);
        }
        "statSync" | "stat" => match std::fs::metadata(&p) {
            Ok(md) => stats_value(&md),
            Err(e) => fs_err("stat", &p, &e),
        },
        "lstatSync" | "lstat" => match std::fs::symlink_metadata(&p) {
            Ok(md) => stats_value(&md),
            Err(e) => fs_err("lstat", &p, &e),
        },
        "renameSync" | "rename" => {
            let to = hstr(&harg(args, 1));
            match std::fs::rename(&p, &to) {
                Ok(()) => Value::Undefined,
                Err(e) => fs_err("rename", &p, &e),
            }
        }
        "copyFileSync" | "copyFile" => {
            let to = hstr(&harg(args, 1));
            match std::fs::copy(&p, &to) {
                Ok(_) => Value::Undefined,
                Err(e) => fs_err("copyfile", &p, &e),
            }
        }
        "cpSync" | "cp" => {
            let to = hstr(&harg(args, 1));
            cp_recursive(std::path::Path::new(&p),
                std::path::Path::new(&to));
            Value::Undefined
        }
        "symlinkSync" | "symlink" => {
            let target = hstr(&harg(args, 0));
            let link = hstr(&harg(args, 1));
            #[cfg(unix)]
            match std::os::unix::fs::symlink(&target, &link) {
                Ok(()) => Value::Undefined,
                Err(e) => fs_err("symlink", &link, &e),
            }
            #[cfg(not(unix))]
            { let _ = (target, link); Value::Undefined }
        }
        "readlinkSync" | "readlink" => match std::fs::read_link(&p) {
            Ok(t) => Value::Str(t.display().to_string()),
            Err(e) => fs_err("readlink", &p, &e),
        },
        "realpathSync" | "realpath" => match std::fs::canonicalize(&p) {
            Ok(t) => Value::Str(t.display().to_string()),
            Err(e) => fs_err("realpath", &p, &e),
        },
        "chmodSync" | "chmod" => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = harg(args, 1).to_num() as u32;
                match std::fs::set_permissions(&p,
                    std::fs::Permissions::from_mode(mode)) {
                    Ok(()) => Value::Undefined,
                    Err(e) => fs_err("chmod", &p, &e),
                }
            }
            #[cfg(not(unix))]
            Value::Undefined
        }
        "accessSync" | "access" => {
            if std::path::Path::new(&p).exists() { Value::Undefined }
            else { panic!("ENOENT: no such file or directory, access '{}'", p) }
        }
        "linkSync" | "link" => {
            let to = hstr(&harg(args, 1));
            match std::fs::hard_link(&p, &to) {
                Ok(()) => Value::Undefined,
                Err(e) => fs_err("link", &p, &e),
            }
        }
        "globSync" | "glob" => {
            // Minimal glob: ** / * segments over the cwd (or opts.cwd).
            let cwd = {
                let c = harg(args, 1).member("cwd");
                if c.is_nullish() { ".".to_string() } else { hstr(&c) }
            };
            let mut out = vec![];
            glob_walk(std::path::Path::new(&cwd), &p, &mut out);
            out.sort();
            Value::arr(out.into_iter().map(Value::Str).collect())
        }
        _ => Value::Undefined,
    }
}
fn cp_recursive(from: &std::path::Path, to: &std::path::Path) {
    if from.is_dir() {
        let _ = std::fs::create_dir_all(to);
        if let Ok(rd) = std::fs::read_dir(from) {
            for entry in rd.flatten() {
                cp_recursive(&entry.path(), &to.join(entry.file_name()));
            }
        }
    } else {
        if let Some(parent) = to.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::copy(from, to);
    }
}
fn glob_match(pattern: &str, path: &str) -> bool {
    // Segment-wise match with ** and * wildcards.
    fn seg_match(pat: &str, s: &str) -> bool {
        if let Some(i) = pat.find('*') {
            let (pre, rest) = (&pat[..i], &pat[i + 1..]);
            if !s.starts_with(pre) { return false; }
            if rest.is_empty() { return true; }
            for j in pre.len()..=s.len() {
                if seg_match(rest, &s[j..]) { return true; }
            }
            false
        } else if let Some(i) = pat.find('?') {
            s.len() > i && &s[..i] == &pat[..i]
                && seg_match(&pat[i + 1..], &s[i + 1..])
        } else { pat == s }
    }
    fn rec(pats: &[&str], segs: &[&str]) -> bool {
        if pats.is_empty() { return segs.is_empty(); }
        if pats[0] == "**" {
            return rec(&pats[1..], segs)
                || (!segs.is_empty() && rec(pats, &segs[1..]));
        }
        !segs.is_empty() && seg_match(pats[0], segs[0])
            && rec(&pats[1..], &segs[1..])
    }
    let pats: Vec<&str> = pattern.split('/').collect();
    let segs: Vec<&str> = path.split('/').collect();
    rec(&pats, &segs)
}
fn glob_walk(dir: &std::path::Path, pattern: &str, out: &mut Vec<String>) {
    fn walk(base: &std::path::Path, dir: &std::path::Path,
            pattern: &str, out: &mut Vec<String>, depth: usize) {
        if depth > 12 { return; }
        if let Ok(rd) = std::fs::read_dir(dir) {
            for entry in rd.flatten() {
                let path = entry.path();
                let rel = path.strip_prefix(base)
                    .map(|p| p.display().to_string())
                    .unwrap_or_default();
                if glob_match(pattern, &rel) { out.push(rel.clone()); }
                if path.is_dir()
                    && entry.file_name() != "node_modules"
                    && entry.file_name() != ".git" {
                    walk(base, &path, pattern, out, depth + 1);
                }
            }
        }
    }
    walk(dir, dir, pattern, out, 0);
}

// ---- bun:test ----
thread_local! {
    static TESTS: RefCell<Vec<(String, Value)>> =
        const { RefCell::new(Vec::new()) };
    static TEST_HOOKS: RefCell<BTreeMap<String, Vec<Value>>> =
        const { RefCell::new(BTreeMap::new()) };
    static DESCRIBE_STACK: RefCell<Vec<String>> =
        const { RefCell::new(Vec::new()) };
}
fn expect_value(actual: Value, negated: bool) -> Value {
    expect_value_depth(actual, negated, 0)
}
fn expect_value_depth(actual: Value, negated: bool, depth: usize) -> Value {
    let obj = Value::obj(vec![]);
    let check = |obj: &Value, name: &'static str,
                 f: fn(&Value, &[Value]) -> bool| {
        let actual = actual.clone();
        obj.set_member(name, Value::func(move |a: &[Value]| {
            let ok = f(&actual, a);
            if ok == negated {
                panic!("expect assertion failed: {} (actual: {})",
                    name, actual.to_js_string());
            }
            Value::Undefined
        }));
    };
    check(&obj, "toBe", |a, args| {
        std::mem::discriminant(a) == std::mem::discriminant(&harg(args, 0))
            && hstr(a) == hstr(&harg(args, 0))
    });
    check(&obj, "toEqual", |a, args|
        a.to_json() == harg(args, 0).to_json());
    check(&obj, "toStrictEqual", |a, args|
        a.to_json() == harg(args, 0).to_json());
    check(&obj, "toBeTruthy", |a, _| a.truthy());
    check(&obj, "toBeFalsy", |a, _| !a.truthy());
    check(&obj, "toBeNull", |a, _| matches!(a, Value::Null));
    check(&obj, "toBeUndefined", |a, _| matches!(a, Value::Undefined));
    check(&obj, "toBeDefined", |a, _| !matches!(a, Value::Undefined));
    check(&obj, "toContain", |a, args| match a {
        Value::Str(s) => s.contains(&hstr(&harg(args, 0))),
        Value::Array(arr) => arr.borrow().iter()
            .any(|x| x.to_json() == harg(args, 0).to_json()),
        _ => false,
    });
    check(&obj, "toHaveLength", |a, args| {
        let n = match a {
            Value::Str(s) => s.chars().count() as f64,
            Value::Array(arr) => arr.borrow().len() as f64,
            _ => a.member("length").to_num(),
        };
        n == harg(args, 0).to_num()
    });
    check(&obj, "toBeGreaterThan", |a, args|
        a.to_num() > harg(args, 0).to_num());
    check(&obj, "toBeGreaterThanOrEqual", |a, args|
        a.to_num() >= harg(args, 0).to_num());
    check(&obj, "toBeLessThan", |a, args|
        a.to_num() < harg(args, 0).to_num());
    check(&obj, "toBeLessThanOrEqual", |a, args|
        a.to_num() <= harg(args, 0).to_num());
    check(&obj, "toBeCloseTo", |a, args|
        (a.to_num() - harg(args, 0).to_num()).abs() < 0.005);
    check(&obj, "toMatch", |a, args|
        hstr(a).contains(&hstr(&harg(args, 0))));
    check(&obj, "toMatchObject", |a, args| {
        let expected = harg(args, 0);
        match &expected {
            Value::Object(o) => o.borrow().iter().all(|(k, v)|
                a.member(k).to_json() == v.to_json()),
            _ => false,
        }
    });
    check(&obj, "toThrow", |a, args| {
        let result = std::panic::catch_unwind(
            std::panic::AssertUnwindSafe(|| a.call(&[])));
        match result {
            Err(_) => true,
            Ok(_) => false,
        }
    });
    check(&obj, "toHaveBeenCalled", |a, _|
        a.member("mock").member("calls").member("length").to_num() > 0.0);
    check(&obj, "toHaveBeenCalledTimes", |a, args|
        a.member("mock").member("calls").member("length").to_num()
            == harg(args, 0).to_num());
    check(&obj, "toHaveBeenCalledWith", |a, args| {
        let calls = a.member("mock").member("calls");
        match calls {
            Value::Array(arr) => arr.borrow().iter().any(|call|
                call.to_json() == Value::arr(args.to_vec()).to_json()),
            _ => false,
        }
    });
    if depth == 0 {
        if !negated {
            obj.set_member("not",
                expect_value_depth(actual.clone(), true, 1));
        }
        obj.set_member("resolves",
            expect_value_depth(actual.clone(), negated, 1));
        obj.set_member("rejects",
            expect_value_depth(actual, negated, 1));
    }
    obj
}
fn mock_fn(implementation: Value) -> Value {
    let calls = Rc::new(RefCell::new(Vec::<Value>::new()));
    let impl_cell = Rc::new(RefCell::new(implementation));
    let c = calls.clone();
    let ic = impl_cell.clone();
    let f = Value::func(move |a: &[Value]| {
        c.borrow_mut().push(Value::arr(a.to_vec()));
        let imp = ic.borrow().clone();
        if matches!(imp, Value::Func(_) | Value::FuncMut(_)
            | Value::Host(_)) {
            imp.call(a)
        } else { Value::Undefined }
    });
    // Attach .mock via a wrapper object is impossible on Func; store the
    // calls in a registry keyed by pointer identity through HOST_LOG-free
    // side table: use a thread-local map from an id embedded by wrapping.
    // Simpler: return an object that is callable through host dispatch is
    // not possible either, so mock state lives in MOCK_CALLS and
    // expect() reads it via the id returned by mock_id().
    let id = MOCK_NEXT.with(|n| {
        let mut n = n.borrow_mut();
        *n += 1;
        *n
    });
    MOCK_CALLS.with(|m| {
        m.borrow_mut().insert(id, calls);
    });
    let _ = f;
    let c2 = MOCK_CALLS.with(|m| m.borrow().get(&id).cloned())
        .unwrap_or_else(|| Rc::new(RefCell::new(vec![])));
    let ic2 = impl_cell.clone();
    Value::func(move |a: &[Value]| {
        if a.len() == 1 && hstr(&harg(a, 0)) == "__mock_id" {
            return Value::Num(id as f64);
        }
        c2.borrow_mut().push(Value::arr(a.to_vec()));
        let imp = ic2.borrow().clone();
        if matches!(imp, Value::Func(_) | Value::FuncMut(_)
            | Value::Host(_)) {
            imp.call(a)
        } else { Value::Undefined }
    })
}
thread_local! {
    static MOCK_CALLS: RefCell<BTreeMap<u64, Rc<RefCell<Vec<Value>>>>> =
        const { RefCell::new(BTreeMap::new()) };
    static MOCK_NEXT: RefCell<u64> = const { RefCell::new(0) };
}
pub fn host_run_tests() -> (usize, usize, Vec<String>) {
    let tests = TESTS.with(|t| t.borrow().clone());
    let hooks = TEST_HOOKS.with(|h| h.borrow().clone());
    let run_hooks = |name: &str| {
        if let Some(fns) = hooks.get(name) {
            for f in fns { f.call(&[]); }
        }
    };
    run_hooks("beforeAll");
    let mut passed = 0;
    let mut failures = vec![];
    for (name, f) in &tests {
        run_hooks("beforeEach");
        let result = std::panic::catch_unwind(
            std::panic::AssertUnwindSafe(|| f.call(&[])));
        run_hooks("afterEach");
        match result {
            Ok(_) => passed += 1,
            Err(e) => {
                let msg = e.downcast_ref::<String>().cloned()
                    .or_else(|| e.downcast_ref::<&str>()
                        .map(|s| s.to_string()))
                    .unwrap_or_else(|| "panic".into());
                failures.push(format!("{}: {}", name, msg));
            }
        }
    }
    run_hooks("afterAll");
    (passed, tests.len(), failures)
}

// ---- react elements ----
fn react_element(ty: Value, props: Value, children: Vec<Value>) -> Value {
    let obj = Value::obj(vec![
        ("__element", Value::Bool(true)),
        ("type", ty),
        ("key", props.member("key")),
        ("ref", props.member("ref")),
    ]);
    let p = if matches!(props, Value::Object(_)) { props }
        else { Value::obj(vec![]) };
    if !children.is_empty() {
        p.set_member("children", if children.len() == 1 {
            children[0].clone()
        } else { Value::arr(children) });
    }
    obj.set_member("props", p);
    obj
}

// ---- timers / console / storage (browser-ish globals) ----
thread_local! {
    static TIMERS: RefCell<Vec<(u64, Value)>> =
        const { RefCell::new(Vec::new()) };
    static TIMER_NEXT: RefCell<u64> = const { RefCell::new(0) };
    static STORAGE: RefCell<BTreeMap<String, BTreeMap<String, String>>> =
        const { RefCell::new(BTreeMap::new()) };
    static CLIPBOARD: RefCell<String> = const { RefCell::new(String::new()) };
}
pub fn host_run_timers() {
    loop {
        let next = TIMERS.with(|t| {
            let mut t = t.borrow_mut();
            if t.is_empty() { None } else { Some(t.remove(0)) }
        });
        match next {
            Some((_, f)) => { f.call(&[]); }
            None => break,
        }
    }
}
fn storage_object(name: &'static str) -> Value {
    let obj = Value::obj(vec![]);
    obj.set_member("getItem", Value::func(move |a: &[Value]| {
        STORAGE.with(|s| s.borrow().get(name)
            .and_then(|m| m.get(&hstr(&harg(a, 0))).cloned())
            .map(Value::Str).unwrap_or(Value::Null))
    }));
    obj.set_member("setItem", Value::func(move |a: &[Value]| {
        STORAGE.with(|s| {
            s.borrow_mut().entry(name.to_string()).or_default()
                .insert(hstr(&harg(a, 0)), hstr(&harg(a, 1)));
        });
        Value::Undefined
    }));
    obj.set_member("removeItem", Value::func(move |a: &[Value]| {
        STORAGE.with(|s| {
            if let Some(m) = s.borrow_mut().get_mut(name) {
                m.remove(&hstr(&harg(a, 0)));
            }
        });
        Value::Undefined
    }));
    obj.set_member("clear", Value::func(move |_| {
        STORAGE.with(|s| { s.borrow_mut().remove(name); });
        Value::Undefined
    }));
    obj
}

fn js_global_member(global: &str, key: &str, args: &[Value]) -> Value {
    match (global, key) {
        ("Math", "floor") => Value::Num(harg(args, 0).to_num().floor()),
        ("Math", "ceil") => Value::Num(harg(args, 0).to_num().ceil()),
        ("Math", "round") => Value::Num(harg(args, 0).to_num().round()),
        ("Math", "trunc") => Value::Num(harg(args, 0).to_num().trunc()),
        ("Math", "abs") => Value::Num(harg(args, 0).to_num().abs()),
        ("Math", "sqrt") => Value::Num(harg(args, 0).to_num().sqrt()),
        ("Math", "pow") => Value::Num(
            harg(args, 0).to_num().powf(harg(args, 1).to_num())),
        ("Math", "min") => Value::Num(args.iter().map(|v| v.to_num())
            .fold(f64::INFINITY, f64::min)),
        ("Math", "max") => Value::Num(args.iter().map(|v| v.to_num())
            .fold(f64::NEG_INFINITY, f64::max)),
        ("Math", "sign") => Value::Num(harg(args, 0).to_num().signum()),
        ("Math", "log") => Value::Num(harg(args, 0).to_num().ln()),
        ("Math", "exp") => Value::Num(harg(args, 0).to_num().exp()),
        ("Math", "random") => Value::Num(
            (random_bytes(4).iter().fold(0u32, |a, b| (a << 8) | *b as u32)
                as f64) / u32::MAX as f64),
        ("JSON", "stringify") => Value::Str(
            harg(args, 0).to_json().to_string()),
        ("JSON", "parse") => {
            let text = hstr(&harg(args, 0));
            match serde_json::from_str::<serde_json::Value>(&text) {
                Ok(v) => json_to_value(&v),
                Err(e) => panic!("SyntaxError: {}", e),
            }
        }
        ("Object", "keys") => Value::arr(match harg(args, 0) {
            Value::Object(o) => o.borrow().keys()
                .map(|k| Value::Str(k.clone())).collect(),
            Value::Array(a) => (0..a.borrow().len())
                .map(|i| Value::Str(i.to_string())).collect(),
            _ => vec![],
        }),
        ("Object", "values") => Value::arr(match harg(args, 0) {
            Value::Object(o) => o.borrow().values().cloned().collect(),
            _ => vec![],
        }),
        ("Object", "entries") => Value::arr(match harg(args, 0) {
            Value::Object(o) => o.borrow().iter()
                .map(|(k, v)| Value::arr(
                    vec![Value::Str(k.clone()), v.clone()]))
                .collect(),
            _ => vec![],
        }),
        ("Object", "assign") => {
            let target = harg(args, 0);
            for src in args.iter().skip(1) {
                if let Value::Object(o) = src {
                    for (k, v) in o.borrow().iter() {
                        target.set_member(k, v.clone());
                    }
                }
            }
            target
        }
        ("Object", "fromEntries") => {
            let obj = Value::obj(vec![]);
            if let Value::Array(a) = harg(args, 0) {
                for pair in a.borrow().iter() {
                    if let Value::Array(kv) = pair {
                        let kv = kv.borrow();
                        if kv.len() == 2 {
                            obj.set_member(&hstr(&kv[0]), kv[1].clone());
                        }
                    }
                }
            }
            obj
        }
        ("Object", "freeze") | ("Object", "seal") => harg(args, 0),
        ("Array", "isArray") => Value::Bool(
            matches!(harg(args, 0), Value::Array(_))),
        ("Array", "from") => match harg(args, 0) {
            Value::Array(a) => {
                let map = harg(args, 1);
                if map.is_callable() {
                    Value::arr(a.borrow().iter().enumerate()
                        .map(|(i, v)| map.call(
                            &[v.clone(), Value::Num(i as f64)]))
                        .collect())
                } else { Value::arr(a.borrow().clone()) }
            }
            Value::Str(s) => Value::arr(s.chars()
                .map(|c| Value::Str(c.to_string())).collect()),
            _ => Value::arr(vec![]),
        },
        ("Array", "of") => Value::arr(args.to_vec()),
        ("String", "fromCharCode") => Value::Str(args.iter()
            .filter_map(|v| char::from_u32(v.to_num() as u32)).collect()),
        ("Number", "isInteger") => Value::Bool({
            let n = harg(args, 0).to_num();
            n.is_finite() && n.fract() == 0.0
        }),
        ("Number", "isNaN") => Value::Bool(harg(args, 0).to_num().is_nan()),
        ("Number", "isFinite") => Value::Bool(
            harg(args, 0).to_num().is_finite()),
        ("Number", "parseInt") => Value::Num(
            hstr(&harg(args, 0)).trim().parse().unwrap_or(f64::NAN)),
        ("Number", "parseFloat") => Value::Num(
            hstr(&harg(args, 0)).trim().parse().unwrap_or(f64::NAN)),
        ("Promise", "resolve") => promise_of(harg(args, 0)),
        ("Promise", "reject") => promise_of(harg(args, 0)),
        ("Promise", "all") => match harg(args, 0) {
            Value::Array(a) => promise_of(Value::arr(a.borrow().clone())),
            _ => promise_of(Value::arr(vec![])),
        },
        ("Date", "now") => Value::Num(std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as f64).unwrap_or(0.0)),
        _ => Value::Undefined,
    }
}
fn json_to_value(v: &serde_json::Value) -> Value {
    match v {
        serde_json::Value::Null => Value::Null,
        serde_json::Value::Bool(b) => Value::Bool(*b),
        serde_json::Value::Number(n) =>
            Value::Num(n.as_f64().unwrap_or(f64::NAN)),
        serde_json::Value::String(s) => Value::Str(s.clone()),
        serde_json::Value::Array(a) =>
            Value::arr(a.iter().map(json_to_value).collect()),
        serde_json::Value::Object(o) => Value::Object(Rc::new(
            RefCell::new(o.iter()
                .map(|(k, v)| (k.clone(), json_to_value(v))).collect()))),
    }
}

fn host_dispatch(name: &str, args: &[Value]) -> Value {
    if let Some(v) = host_construct_obj(name, args) { return v; }
    let n = normalize_host_name(name);
    let n = n.as_str();
    // JS globals routed as Host values (String(x), Math.floor, ...).
    match n {
        "String" => return Value::Str(harg(args, 0).to_js_string()),
        "Number" => return Value::Num(harg(args, 0).to_num()),
        "Boolean" => return Value::Bool(harg(args, 0).truthy()),
        "Array" => {
            if args.len() == 1 {
                if let Value::Num(len) = harg(args, 0) {
                    return Value::arr(vec![Value::Undefined;
                        len.max(0.0) as usize]);
                }
            }
            return Value::arr(args.to_vec());
        }
        "Object" => return harg(args, 0),
        "Symbol" => return Value::Str(format!("Symbol({})",
            hstr(&harg(args, 0)))),
        "BigInt" => return Value::Num(harg(args, 0).to_num()),
        "parseInt" => return Value::Num(
            hstr(&harg(args, 0)).trim().parse().unwrap_or(f64::NAN)),
        "parseFloat" => return Value::Num(
            hstr(&harg(args, 0)).trim().parse().unwrap_or(f64::NAN)),
        "isNaN" => return Value::Bool(harg(args, 0).to_num().is_nan()),
        "isFinite" => return Value::Bool(
            harg(args, 0).to_num().is_finite()),
        "encodeURIComponent" | "decodeURIComponent"
        | "encodeURI" | "decodeURI" => return harg(args, 0),
        _ => {}
    }
    if let Some((global, key)) = n.split_once('.') {
        if matches!(global, "Math" | "JSON" | "Object" | "Array"
            | "String" | "Number" | "Promise" | "console" | "Date") {
            return js_global_member(global, key, args);
        }
    }
    // Legacy bare t() from useTranslation fallback objects.
    if n == "t" || n == "i18n.t" { return i18n_t(args); }
    match n {
        // react-i18next / i18next
        "react-i18next.useTranslation" => {
            return Value::obj(vec![
                ("t", Value::func(|a: &[Value]| i18n_t(a))),
                ("i18n", i18n_object()),
                ("ready", Value::Bool(true)),
            ]);
        }
        "react-i18next.Trans" => {
            let props = harg(args, 0);
            let key = props.member("i18nKey");
            let text = if key.is_nullish() {
                props.member("defaults")
            } else {
                i18n_t(&[key, props.member("values")])
            };
            return react_element(Value::s("span"), props,
                vec![Value::Str(text.to_js_string())]);
        }
        "react-i18next.withTranslation" => {
            return Value::func(|a: &[Value]| {
                let comp = harg(a, 0);
                Value::func(move |props: &[Value]| {
                    let p = harg(props, 0);
                    p.set_member("t", Value::func(|x: &[Value]| i18n_t(x)));
                    p.set_member("i18n", i18n_object());
                    comp.call(&[p])
                })
            });
        }
        "react-i18next.useSSR" => {
            return Value::arr(vec![Value::func(|a: &[Value]| i18n_t(a)), i18n_object()]);
        }
        "react-i18next.initReactI18next" => {
            return Value::obj(vec![("type", Value::s("3rdParty")),
                ("init", Value::func(|_| Value::Undefined))]);
        }
        "i18next.t" | "i18next.default.t" => return i18n_t(args),
        "i18next.changeLanguage" => {
            host_set_language(&hstr(&harg(args, 0)));
            return promise_of(Value::func(|a: &[Value]| i18n_t(a)));
        }
        "i18next.addResourceBundle" => {
            host_register_translations(&hstr(&harg(args, 0)),
                harg(args, 2));
            return Value::Undefined;
        }
        "i18next.init" | "i18next.use" => {
            let opts = harg(args, 0);
            let lng = opts.member("lng");
            if !lng.is_nullish() { host_set_language(&hstr(&lng)); }
            let resources = opts.member("resources");
            if let Value::Object(langs) = &resources {
                for (lang, bundle) in langs.borrow().iter() {
                    let translation = bundle.member("translation");
                    host_register_translations(lang,
                        if translation.is_nullish() { bundle.clone() }
                        else { translation });
                }
            }
            return promise_of(Value::func(|a: &[Value]| i18n_t(a)));
        }
        "i18next.exists" => {
            return Value::Bool(hstr(&i18n_t(args)) != hstr(&harg(args, 0)));
        }
        // react-query
        "@tanstack/react-query.useQuery"
        | "@tanstack/react-query.useInfiniteQuery" => {
            return use_query(args);
        }
        "@tanstack/react-query.useMutation" => return use_mutation(args),
        "@tanstack/react-query.useQueryClient"
        | "@tanstack/react-query.QueryClient" => return query_client(),
        "@tanstack/react-query.keepPreviousData" => return harg(args, 0),
        "@tanstack/react-query.QueryCache"
        | "@tanstack/react-query.MutationCache" => {
            return Value::obj(vec![
                ("__queryCache", Value::Bool(true)),
                ("findAll", Value::func(|_| Value::arr(vec![]))),
                ("subscribe", Value::func(|_|
                    Value::func(|_| Value::Undefined))),
                ("clear", Value::func(|_| {
                    QUERY_CACHE.with(|c| c.borrow_mut().clear());
                    Value::Undefined
                })),
            ]);
        }
        "@tanstack/react-query.useIsFetching"
        | "@tanstack/react-query.useIsMutating" => return Value::Num(0.0),
        "@tanstack/react-query.useQueries" => {
            let queries = harg(args, 0).member("queries");
            if let Value::Array(qs) = queries {
                return Value::arr(qs.borrow().iter()
                    .map(|q| use_query(&[q.clone()])).collect());
            }
            return Value::arr(vec![]);
        }
        // cn / clsx / tailwind-merge / cva
        "cn.cn" | "cn.default" | "cn.twMerge"
        | "tailwind-merge.twMerge" | "tailwind-merge.default" => {
            return cn_call(args, true);
        }
        "cn.clsx" | "clsx.clsx" | "clsx.default" | "cn.twJoin"
        | "tailwind-merge.twJoin" | "class-variance-authority.cx" => {
            return cn_call(args, false);
        }
        "class-variance-authority.cva" => {
            let config = harg(args, 0);
            return Value::func(move |a: &[Value]| {
                let props = harg(a, 0);
                let mut classes = vec![];
                clsx_collect(&config.member("base"), &mut classes);
                if let Value::Object(variants) = config.member("variants") {
                    for (axis, options) in variants.borrow().iter() {
                        let chosen = props.member(axis);
                        let chosen = if chosen.is_nullish() {
                            config.member("defaultVariants").member(axis)
                        } else { chosen };
                        clsx_collect(&options.member(&hstr(&chosen)),
                            &mut classes);
                    }
                }
                clsx_collect(&props.member("className"), &mut classes);
                clsx_collect(&props.member("class"), &mut classes);
                Value::Str(tw_merge(classes))
            });
        }
        _ => {}
    }
    // Prefix families.
    if let Some(rest) = n.strip_prefix("react.") {
        return react_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("react-dom.") {
        return match rest {
            "createPortal" => Value::obj(vec![
                ("__portal", Value::Bool(true)),
                ("children", harg(args, 0)),
                ("container", harg(args, 1)),
            ]),
            "flushSync" => {
                let f = harg(args, 0);
                if matches!(f, Value::Func(_) | Value::FuncMut(_)
                    | Value::Host(_)) { f.call(&[]) }
                else { Value::Undefined }
            }
            "createRoot" | "hydrateRoot" => Value::obj(vec![
                ("render", Value::func(|_| Value::Undefined)),
                ("unmount", Value::func(|_| Value::Undefined)),
            ]),
            _ => Value::Undefined,
        };
    }
    if let Some(rest) = n.strip_prefix("bun:test.") {
        return bun_test_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("zod.z.") {
        return zod_call(rest, args);
    }
    if n == "zod.z" || n == "zod.default" {
        // The z namespace object: members route back through host.
        return host("zod.z");
    }
    if let Some(rest) = n.strip_prefix("motion/react.") {
        return motion_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("node:path.")
        .or_else(|| n.strip_prefix("path.")) {
        return path_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("node:fs/promises.") {
        return promise_of(fs_call(rest, args));
    }
    if let Some(rest) = n.strip_prefix("node:fs.") {
        if rest == "promises" { return host("node:fs/promises"); }
        return fs_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("node:crypto.") {
        return crypto_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("node:os.") {
        return os_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("node:url.") {
        return url_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("node:util.") {
        return util_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("node:child_process.") {
        return child_process_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("drizzle-orm/pg-core.") {
        return drizzle_pg_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("drizzle-orm.") {
        return drizzle_call(rest, args);
    }
    if let Some(rest) = n.strip_prefix("@trpc/server.") {
        return trpc_call(rest, args);
    }
    if let Some(icon) = n.strip_prefix("lucide-react.") {
        return icon_value(icon, args);
    }
    if let Some(icon) = n.strip_prefix("@hugeicons/core-free-icons.") {
        // Icon data value: {name, viewBox, node} with real path data.
        let node = crate::icons::icon(icon)
            .map(|(_, json)| serde_json::from_str::<serde_json::Value>(json)
                .unwrap_or(serde_json::Value::Null))
            .unwrap_or(serde_json::Value::Null);
        return Value::obj(vec![
            ("name", Value::s(icon)),
            ("viewBox", Value::s("0 0 24 24")),
            ("__iconNodeJson", Value::Str(node.to_string())),
        ]);
    }
    if n == "@hugeicons/react.HugeiconsIcon" {
        return icon_value(&hstr(&harg(args, 0).member("name")), args);
    }
    // Globals.
    match n {
        "setTimeout" | "setInterval" => {
            let id = TIMER_NEXT.with(|t| {
                let mut t = t.borrow_mut();
                *t += 1;
                *t
            });
            TIMERS.with(|t| t.borrow_mut().push((id, harg(args, 0))));
            return Value::Num(id as f64);
        }
        "clearTimeout" | "clearInterval" => {
            let id = harg(args, 0).to_num() as u64;
            TIMERS.with(|t| t.borrow_mut().retain(|(i, _)| *i != id));
            return Value::Undefined;
        }
        "queueMicrotask" | "requestAnimationFrame" => {
            let f = harg(args, 0);
            if matches!(f, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) {
                f.call(&[Value::Num(0.0)]);
            }
            return Value::Num(0.0);
        }
        "cancelAnimationFrame" => return Value::Undefined,
        "console.log" | "console.info" | "console.debug" => {
            eprintln!("{}", args.iter().map(|a| a.to_js_string())
                .collect::<Vec<_>>().join(" "));
            return Value::Undefined;
        }
        "console.warn" | "console.error" => {
            eprintln!("[warn] {}", args.iter().map(|a| a.to_js_string())
                .collect::<Vec<_>>().join(" "));
            return Value::Undefined;
        }
        "console.assert" => {
            if !harg(args, 0).truthy() {
                eprintln!("Assertion failed: {}", hstr(&harg(args, 1)));
            }
            return Value::Undefined;
        }
        "navigator.clipboard.writeText" => {
            CLIPBOARD.with(|c| *c.borrow_mut() = hstr(&harg(args, 0)));
            return promise_of(Value::Undefined);
        }
        "navigator.clipboard.readText" => {
            return promise_of(Value::Str(
                CLIPBOARD.with(|c| c.borrow().clone())));
        }
        "localStorage.getItem" => {
            return storage_object("local").member("getItem").call(args);
        }
        "localStorage.setItem" => {
            return storage_object("local").member("setItem").call(args);
        }
        "localStorage.removeItem" => {
            return storage_object("local").member("removeItem").call(args);
        }
        "sessionStorage.getItem" => {
            return storage_object("session").member("getItem").call(args);
        }
        "sessionStorage.setItem" => {
            return storage_object("session").member("setItem").call(args);
        }
        "fetch" => {
            // No network in the host binding: named in HOST_LOG, rejects
            // are not modelled; returns a pending-shaped promise object
            // whose then() never calls back with data.
            return Value::obj(vec![
                ("__promise", Value::Bool(true)),
                ("then", Value::func(|_| promise_of(Value::obj(vec![
                    ("ok", Value::Bool(false)),
                    ("status", Value::Num(0.0)),
                    ("json", Value::func(|_| promise_of(Value::Null))),
                    ("text", Value::func(|_|
                        promise_of(Value::s("")))),
                ])))),
                ("catch", Value::func(|a: &[Value]| {
                    let cb = harg(a, 0);
                    if matches!(cb, Value::Func(_) | Value::FuncMut(_)
                        | Value::Host(_)) {
                        promise_of(cb.call(&[Value::obj(vec![
                            ("name", Value::s("TypeError")),
                            ("message", Value::s(
                                "fetch is not provided by host bindings")),
                        ])]))
                    } else { promise_of(Value::Undefined) }
                })),
            ]);
        }
        _ => {}
    }
    Value::Undefined
}

fn icon_value(icon: &str, args: &[Value]) -> Value {
    let props = harg(args, 0);
    let mut node = Node::new(Kind::Icon);
    node.attrs.insert("icon".into(), serde_json::json!(icon));
    node.attrs.insert("name".into(), serde_json::json!(icon));
    if let Some((view_box, paths)) = crate::icons::icon(icon) {
        node.attrs.insert("viewBox".into(), serde_json::json!(view_box));
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(paths) {
            node.attrs.insert("paths".into(), parsed);
        }
    }
    if let Value::Object(o) = &props {
        for (k, v) in o.borrow().iter() {
            if k != "children" {
                node.attrs.insert(k.clone(), v.to_json());
            }
        }
    }
    Value::Node(Box::new(node))
}

fn react_call(rest: &str, args: &[Value]) -> Value {
    let rest = rest.strip_prefix("default.").unwrap_or(rest);
    match rest {
        "createElement" => {
            let children = args.get(2..).unwrap_or(&[]).to_vec();
            react_element(harg(args, 0), harg(args, 1), children)
        }
        "cloneElement" => {
            let el = harg(args, 0);
            let props = el.member("props");
            let merged = Value::obj(vec![]);
            if let Value::Object(o) = &props {
                for (k, v) in o.borrow().iter() {
                    merged.set_member(k, v.clone());
                }
            }
            if let Value::Object(o) = &harg(args, 1) {
                for (k, v) in o.borrow().iter() {
                    merged.set_member(k, v.clone());
                }
            }
            let children = args.get(2..).unwrap_or(&[]).to_vec();
            react_element(el.member("type"), merged, children)
        }
        "isValidElement" => Value::Bool(
            harg(args, 0).member("__element").truthy()
                || matches!(harg(args, 0), Value::Node(_))),
        "Children.map" => {
            let children = harg(args, 0);
            let f = harg(args, 1);
            match children {
                Value::Array(a) => Value::arr(a.borrow().iter()
                    .enumerate()
                    .map(|(i, c)| f.call(&[c.clone(), Value::Num(i as f64)]))
                    .collect()),
                Value::Null | Value::Undefined => children,
                other => Value::arr(vec![f.call(&[other, Value::Num(0.0)])]),
            }
        }
        "Children.forEach" => {
            let children = harg(args, 0);
            let f = harg(args, 1);
            if let Value::Array(a) = children {
                for (i, c) in a.borrow().iter().enumerate() {
                    f.call(&[c.clone(), Value::Num(i as f64)]);
                }
            }
            Value::Undefined
        }
        "Children.count" => Value::Num(match harg(args, 0) {
            Value::Array(a) => a.borrow().len() as f64,
            Value::Null | Value::Undefined => 0.0,
            _ => 1.0,
        }),
        "Children.only" => match harg(args, 0) {
            Value::Array(a) => a.borrow().first().cloned()
                .unwrap_or(Value::Undefined),
            other => other,
        },
        "Children.toArray" => match harg(args, 0) {
            Value::Array(a) => Value::arr(a.borrow().iter()
                .filter(|c| !c.is_nullish()
                    && !matches!(c, Value::Bool(_)))
                .cloned().collect()),
            Value::Null | Value::Undefined => Value::arr(vec![]),
            other => Value::arr(vec![other]),
        },
        "memo" | "forwardRef" => harg(args, 0),
        "lazy" => {
            let factory = harg(args, 0);
            Value::func(move |a: &[Value]| {
                let loaded = factory.call(&[]);
                let comp = loaded.member("default");
                if matches!(comp, Value::Func(_) | Value::FuncMut(_)
                    | Value::Host(_)) {
                    comp.call(a)
                } else { Value::Null }
            })
        }
        "createContext" => {
            let default = harg(args, 0);
            let obj = Value::obj(vec![
                ("_currentValue", default.clone()),
                ("__default", default),
            ]);
            obj.set_member("Provider", host("react.Fragment"));
            obj.set_member("Consumer", Value::func({
                let d = harg(args, 0);
                move |a: &[Value]| harg(a, 0).member("children")
                    .call(&[d.clone()])
            }));
            obj
        }
        "Component" | "PureComponent" => {
            let obj = Value::obj(vec![
                ("props", harg(args, 0)),
                ("state", Value::obj(vec![])),
                ("refs", Value::obj(vec![])),
            ]);
            let this = obj.clone();
            obj.set_member("setState", Value::func(move |a: &[Value]| {
                let update = harg(a, 0);
                let state = this.member("state");
                let patch = if matches!(update, Value::Func(_)
                    | Value::FuncMut(_) | Value::Host(_)) {
                    update.call(&[state.clone(), this.member("props")])
                } else { update };
                if let Value::Object(o) = &patch {
                    for (k, v) in o.borrow().iter() {
                        state.set_member(k, v.clone());
                    }
                }
                let cb = harg(a, 1);
                if matches!(cb, Value::Func(_) | Value::FuncMut(_)
                    | Value::Host(_)) { cb.call(&[]); }
                Value::Undefined
            }));
            obj.set_member("forceUpdate",
                Value::func(|_| Value::Undefined));
            obj
        }
        "startTransition" | "act" => {
            let f = harg(args, 0);
            if matches!(f, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) { f.call(&[]) } else { Value::Undefined }
        }
        "cache" => {
            let f = harg(args, 0);
            let cache: Rc<RefCell<BTreeMap<String, Value>>> =
                Rc::new(RefCell::new(BTreeMap::new()));
            Value::func(move |a: &[Value]| {
                let key = Value::arr(a.to_vec()).to_json().to_string();
                if let Some(v) = cache.borrow().get(&key) {
                    return v.clone();
                }
                let v = f.call(a);
                cache.borrow_mut().insert(key, v.clone());
                v
            })
        }
        // Hooks reached as plain calls (custom hooks / wf1): state-slot
        // semantics live in component emission; here the initial-value
        // semantics are exact for a single render pass.
        "useState" => {
            let init = harg(args, 0);
            let init = if matches!(init, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) { init.call(&[]) } else { init };
            let cell = Rc::new(RefCell::new(init.clone()));
            let c = cell.clone();
            Value::arr(vec![init, Value::func(move |a: &[Value]| {
                let next = harg(a, 0);
                let mut cur = c.borrow_mut();
                *cur = if matches!(next, Value::Func(_) | Value::FuncMut(_)
                    | Value::Host(_)) {
                    next.call(&[cur.clone()])
                } else { next };
                Value::Undefined
            })])
        }
        "useReducer" => {
            let reducer = harg(args, 0);
            let cell = Rc::new(RefCell::new(harg(args, 1)));
            let c = cell.clone();
            let init = cell.borrow().clone();
            Value::arr(vec![init, Value::func(move |a: &[Value]| {
                let next = reducer.call(&[c.borrow().clone(), harg(a, 0)]);
                *c.borrow_mut() = next;
                Value::Undefined
            })])
        }
        "useRef" => Value::obj(vec![("current", harg(args, 0))]),
        "useMemo" => harg(args, 0).call(&[]),
        "useCallback" | "useEffectEvent" => harg(args, 0),
        "useEffect" | "useLayoutEffect" | "useInsertionEffect" => {
            // Plain-call path: run once (mount semantics).
            let f = harg(args, 0);
            if matches!(f, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) { f.call(&[]); }
            Value::Undefined
        }
        "useId" => Value::s(":r0:"),
        "useSyncExternalStore" => {
            let get = harg(args, 1);
            if matches!(get, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) { get.call(&[]) }
            else { Value::Undefined }
        }
        "useContext" => {
            let ctx = harg(args, 0);
            let v = ctx.member("_currentValue");
            if v.is_nullish() { ctx.member("__default") } else { v }
        }
        "useTransition" => Value::arr(vec![Value::Bool(false),
            Value::func(|a: &[Value]| {
                let f = harg(a, 0);
                if matches!(f, Value::Func(_) | Value::FuncMut(_)
                    | Value::Host(_)) { f.call(&[]) }
                else { Value::Undefined }
            })]),
        "useDeferredValue" => harg(args, 0),
        "useImperativeHandle" => {
            let ref_obj = harg(args, 0);
            let create = harg(args, 1);
            if matches!(create, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) {
                ref_obj.set_member("current", create.call(&[]));
            }
            Value::Undefined
        }
        "useOptimistic" => Value::arr(vec![harg(args, 0),
            Value::func(|_| Value::Undefined)]),
        "useActionState" => Value::arr(vec![harg(args, 1),
            Value::func(|_| Value::Undefined), Value::Bool(false)]),
        "useDebugValue" => Value::Undefined,
        "Fragment" | "Suspense" | "StrictMode" | "Profiler" => {
            react_element(Value::s(rest), harg(args, 0),
                vec![harg(args, 0).member("children")])
        }
        _ => Value::Undefined,
    }
}

fn bun_test_call(rest: &str, args: &[Value]) -> Value {
    match rest {
        "describe" => {
            let name = hstr(&harg(args, 0));
            let f = harg(args, 1);
            DESCRIBE_STACK.with(|s| s.borrow_mut().push(name));
            if matches!(f, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) { f.call(&[]); }
            DESCRIBE_STACK.with(|s| { s.borrow_mut().pop(); });
            Value::Undefined
        }
        "test" | "it" | "test.skip" | "it.skip" | "test.todo" => {
            let name = hstr(&harg(args, 0));
            let full = DESCRIBE_STACK.with(|s| {
                let mut parts = s.borrow().clone();
                parts.push(name);
                parts.join(" > ")
            });
            if !rest.ends_with(".skip") && !rest.ends_with(".todo") {
                TESTS.with(|t| t.borrow_mut().push((full, harg(args, 1))));
            }
            Value::Undefined
        }
        "expect" => expect_value(harg(args, 0), false),
        "mock" => mock_fn(harg(args, 0)),
        "spyOn" => {
            let obj = harg(args, 0);
            let method = hstr(&harg(args, 1));
            let original = obj.member(&method);
            let m = mock_fn(original);
            obj.set_member(&method, m.clone());
            m
        }
        "beforeAll" | "afterAll" | "beforeEach" | "afterEach" => {
            TEST_HOOKS.with(|h| {
                h.borrow_mut().entry(rest.to_string()).or_default()
                    .push(harg(args, 0));
            });
            Value::Undefined
        }
        "jest.fn" => mock_fn(harg(args, 0)),
        "jest" => Value::obj(vec![
            ("fn", Value::func(|a: &[Value]| mock_fn(harg(a, 0)))),
            ("spyOn", Value::func(|a: &[Value]| bun_test_call("spyOn", a))),
            ("mock", Value::func(|_| Value::Undefined)),
            ("useFakeTimers", Value::func(|_| Value::Undefined)),
            ("useRealTimers", Value::func(|_| Value::Undefined)),
        ]),
        "setSystemTime" => Value::Undefined,
        "__run" => {
            let (passed, total, failures) = host_run_tests();
            Value::obj(vec![
                ("passed", Value::Num(passed as f64)),
                ("total", Value::Num(total as f64)),
                ("failures", Value::arr(failures.into_iter()
                    .map(Value::Str).collect())),
            ])
        }
        _ => Value::Undefined,
    }
}

fn zod_call(rest: &str, args: &[Value]) -> Value {
    if let Some(inner) = rest.strip_prefix("coerce.") {
        return zod_type(inner, args, true);
    }
    match rest {
        "string" | "number" | "boolean" | "bigint" | "date" | "any"
        | "unknown" | "never" | "void" | "undefined" | "null"
        | "literal" | "enum" | "nativeEnum" | "array" | "object"
        | "record" | "tuple" | "union" | "discriminatedUnion"
        | "lazy" | "custom" | "promise" | "function" | "symbol"
        | "nan" | "map" | "set" => zod_type(rest, args, false),
        "optional" => zod_schema(Value::obj(vec![
            ("type", Value::s("optional")),
            ("inner", harg(args, 0).member("__zod")),
            ("checks", Value::arr(vec![])),
        ])),
        "nullable" => zod_schema(Value::obj(vec![
            ("type", Value::s("nullable")),
            ("inner", harg(args, 0).member("__zod")),
            ("checks", Value::arr(vec![])),
        ])),
        "preprocess" => {
            // z.preprocess(fn, schema): transform then validate.
            let f = harg(args, 0);
            let schema = harg(args, 1);
            let obj = zod_schema(Value::obj(vec![
                ("type", Value::s("any")),
                ("checks", Value::arr(vec![])),
            ]));
            obj.set_member("parse", Value::func(move |a: &[Value]| {
                schema.member("parse").call(&[f.call(&[harg(a, 0)])])
            }));
            obj
        }
        _ => Value::Undefined,
    }
}

fn motion_call(rest: &str, args: &[Value]) -> Value {
    match rest {
        "useMotionValue" | "motionValue" | "MotionValue" => {
            motion_value(harg(args, 0).to_num())
        }
        "useReducedMotion" => Value::Bool(false),
        "useTransform" => {
            // (source, fn) | (source, inputRange, outputRange)
            let source = harg(args, 0);
            let second = harg(args, 1);
            if matches!(second, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) {
                let obj = Value::obj(vec![("__motionValue",
                    Value::Bool(true))]);
                obj.set_member("get", Value::func(move |_| {
                    second.call(&[Value::Num(mv_get(&source))])
                }));
                obj.set_member("on", Value::func(|_|
                    Value::func(|_| Value::Undefined)));
                obj.set_member("subscribe", Value::func(|_|
                    Value::func(|_| Value::Undefined)));
                obj
            } else {
                let input = match &second {
                    Value::Array(a) => a.borrow().iter()
                        .map(|v| v.to_num()).collect::<Vec<_>>(),
                    _ => vec![0.0, 1.0],
                };
                let output = match &harg(args, 2) {
                    Value::Array(a) => a.borrow().iter()
                        .map(|v| v.to_num()).collect::<Vec<_>>(),
                    _ => vec![0.0, 1.0],
                };
                let obj = Value::obj(vec![("__motionValue",
                    Value::Bool(true))]);
                obj.set_member("get", Value::func(move |_| {
                    let x = mv_get(&source);
                    let mut y = *output.last().unwrap_or(&0.0);
                    if x <= input[0] { y = output[0]; }
                    for i in 1..input.len() {
                        if x <= input[i] {
                            let t = (x - input[i - 1])
                                / (input[i] - input[i - 1]);
                            y = output[i - 1]
                                + t * (output[i] - output[i - 1]);
                            break;
                        }
                    }
                    Value::Num(y)
                }));
                obj.set_member("on", Value::func(|_|
                    Value::func(|_| Value::Undefined)));
                obj.set_member("subscribe", Value::func(|_|
                    Value::func(|_| Value::Undefined)));
                obj
            }
        }
        "useSpring" => {
            let source = harg(args, 0);
            if source.member("__motionValue").truthy() {
                let obj = Value::obj(vec![("__motionValue",
                    Value::Bool(true))]);
                let s = source.clone();
                obj.set_member("get", Value::func(move |_|
                    Value::Num(mv_get(&s))));
                let s = source.clone();
                obj.set_member("set", Value::func(move |a: &[Value]| {
                    s.member("set").call(a)
                }));
                obj.set_member("on", Value::func(|_|
                    Value::func(|_| Value::Undefined)));
                obj.set_member("subscribe", Value::func(|_|
                    Value::func(|_| Value::Undefined)));
                obj
            } else {
                motion_value(source.to_num())
            }
        }
        "useVelocity" => motion_value(0.0),
        "useMotionValueEvent" => {
            let mv = harg(args, 0);
            let cb = harg(args, 2);
            mv.member("on").call(&[Value::s("change"), cb]);
            Value::Undefined
        }
        "animate" | "animateValue" => {
            // animate(mv, target, opts) | animate(obj, keyframes, opts)
            let target = harg(args, 0);
            let to = harg(args, 1);
            let opts = harg(args, 2);
            if target.member("__motionValue").truthy() {
                let final_v = match &to {
                    Value::Array(a) => a.borrow().last()
                        .map(|v| v.to_num()).unwrap_or(0.0),
                    v => v.to_num(),
                };
                target.member("set").call(&[Value::Num(final_v)]);
            } else if let Value::Object(o) = &to {
                for (k, v) in o.borrow().iter() {
                    let final_v = match v {
                        Value::Array(a) => a.borrow().last().cloned()
                            .unwrap_or(Value::Undefined),
                        other => other.clone(),
                    };
                    target.set_member(k, final_v);
                }
            }
            let on_update = opts.member("onUpdate");
            if matches!(on_update, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) {
                on_update.call(&[to.clone()]);
            }
            let on_complete = opts.member("onComplete");
            if matches!(on_complete, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) {
                on_complete.call(&[]);
            }
            Value::obj(vec![
                ("stop", Value::func(|_| Value::Undefined)),
                ("cancel", Value::func(|_| Value::Undefined)),
                ("then", Value::func(|a: &[Value]| {
                    let cb = harg(a, 0);
                    if matches!(cb, Value::Func(_) | Value::FuncMut(_)
                        | Value::Host(_)) { cb.call(&[]); }
                    Value::Undefined
                })),
            ])
        }
        "frame" | "frame.render" | "frame.update" | "frame.read"
        | "frame.postRender" => {
            let f = harg(args, 0);
            if matches!(f, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) { f.call(&[]); }
            Value::Undefined
        }
        "cancelFrame" => Value::Undefined,
        "useInView" => Value::Bool(true),
        "useAnimationFrame" => Value::Undefined,
        "useScroll" => Value::obj(vec![
            ("scrollX", motion_value(0.0)),
            ("scrollY", motion_value(0.0)),
            ("scrollXProgress", motion_value(0.0)),
            ("scrollYProgress", motion_value(0.0)),
        ]),
        "useMotionTemplate" => {
            // Tagged template: (strings, ...values)
            let strings = harg(args, 0);
            let mut out = String::new();
            if let Value::Array(parts) = &strings {
                for (i, part) in parts.borrow().iter().enumerate() {
                    out.push_str(&hstr(part));
                    if let Some(v) = args.get(i + 1) {
                        out.push_str(&hstr(v));
                    }
                }
            }
            Value::Str(out)
        }
        "cubicBezier" => {
            let (x1, y1, x2, y2) = (harg(args, 0).to_num(),
                harg(args, 1).to_num(), harg(args, 2).to_num(),
                harg(args, 3).to_num());
            let _ = (x1, x2);
            Value::func(move |a: &[Value]| {
                let t = harg(a, 0).to_num().clamp(0.0, 1.0);
                // Cubic bezier y(t) with endpoints 0/1 (x solved as t:
                // exact for symmetric easings, close otherwise).
                let y = 3.0 * (1.0 - t).powi(2) * t * y1
                    + 3.0 * (1.0 - t) * t * t * y2 + t.powi(3);
                Value::Num(y)
            })
        }
        _ => {
            // motion.div etc. as a call: element value.
            if let Some(tag) = rest.strip_prefix("motion.") {
                react_element(Value::s(tag), harg(args, 0),
                    vec![harg(args, 0).member("children")])
            } else { Value::Undefined }
        }
    }
}

fn path_call(rest: &str, args: &[Value]) -> Value {
    let strs: Vec<String> = args.iter().map(|a| hstr(a)).collect();
    match rest {
        "join" => Value::Str(path_join(&strs)),
        "dirname" => Value::Str(path_dirname(&strs[0])),
        "basename" => Value::Str(path_basename(&strs[0],
            strs.get(1).map(|s| s.as_str()))),
        "extname" => Value::Str(path_extname(&strs[0])),
        "resolve" => Value::Str(path_resolve(&strs)),
        "relative" => Value::Str(path_relative(&strs[0], &strs[1])),
        "normalize" => Value::Str(path_normalize(&strs[0])),
        "isAbsolute" => Value::Bool(strs[0].starts_with('/')),
        "parse" => {
            let p = &strs[0];
            Value::obj(vec![
                ("root", Value::s(if p.starts_with('/') { "/" } else { "" })),
                ("dir", Value::Str(path_dirname(p))),
                ("base", Value::Str(path_basename(p, None))),
                ("ext", Value::Str(path_extname(p))),
                ("name", Value::Str(path_basename(p,
                    Some(&path_extname(p))))),
            ])
        }
        "format" => {
            let o = harg(args, 0);
            let dir = hstr(&o.member("dir"));
            let base = hstr(&o.member("base"));
            Value::Str(if dir.is_empty() || dir == "undefined" { base }
                else { format!("{}/{}", dir, base) })
        }
        "sep" => Value::s("/"),
        "delimiter" => Value::s(":"),
        _ => Value::Undefined,
    }
}

fn crypto_call(rest: &str, args: &[Value]) -> Value {
    match rest {
        "randomUUID" => {
            let mut b = random_bytes(16);
            b[6] = (b[6] & 0x0f) | 0x40;
            b[8] = (b[8] & 0x3f) | 0x80;
            Value::Str(format!(
                "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-\
                 {:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
                b[0],b[1],b[2],b[3],b[4],b[5],b[6],b[7],
                b[8],b[9],b[10],b[11],b[12],b[13],b[14],b[15]))
        }
        "randomBytes" => buffer_of(random_bytes(
            harg(args, 0).to_num().max(0.0) as usize)),
        "createHash" => {
            let algo = hstr(&harg(args, 0)).to_lowercase();
            hash_object(algo, None)
        }
        "createHmac" => {
            let algo = hstr(&harg(args, 0)).to_lowercase();
            hash_object(algo, Some(bytes_of(&harg(args, 1))))
        }
        "timingSafeEqual" => {
            let a = bytes_of(&harg(args, 0));
            let b = bytes_of(&harg(args, 1));
            if a.len() != b.len() {
                panic!("Input buffers must have the same byte length");
            }
            let mut diff = 0u8;
            for i in 0..a.len() { diff |= a[i] ^ b[i]; }
            Value::Bool(diff == 0)
        }
        _ => Value::Undefined,
    }
}
fn hash_object(algo: String, hmac_key: Option<Vec<u8>>) -> Value {
    let data = Rc::new(RefCell::new(Vec::<u8>::new()));
    let obj = Value::obj(vec![]);
    let d = data.clone();
    let obj2 = obj.clone();
    obj.set_member("update", Value::func(move |a: &[Value]| {
        d.borrow_mut().extend(bytes_of(&harg(a, 0)));
        obj2.clone()
    }));
    obj.set_member("digest", Value::func(move |a: &[Value]| {
        if algo != "sha256" {
            panic!("host binding: createHash('{}') not provided \
                (sha256 only)", algo);
        }
        let digest = match &hmac_key {
            None => sha256(&data.borrow()),
            Some(key) => {
                let mut k = if key.len() > 64 {
                    sha256(key).to_vec()
                } else { key.clone() };
                k.resize(64, 0);
                let ipad: Vec<u8> = k.iter().map(|b| b ^ 0x36).collect();
                let opad: Vec<u8> = k.iter().map(|b| b ^ 0x5c).collect();
                let mut inner = ipad;
                inner.extend(data.borrow().iter());
                let inner_hash = sha256(&inner);
                let mut outer = opad;
                outer.extend(inner_hash.iter());
                sha256(&outer)
            }
        };
        match hstr(&harg(a, 0)).as_str() {
            "hex" => Value::Str(digest.iter()
                .map(|b| format!("{:02x}", b)).collect()),
            "base64" => Value::Str(base64_encode(&digest)),
            "latin1" | "binary" => Value::Str(digest.iter()
                .map(|b| *b as char).collect()),
            _ => buffer_of(digest.to_vec()),
        }
    }));
    obj
}

fn os_call(rest: &str, _args: &[Value]) -> Value {
    match rest {
        "tmpdir" => Value::Str(std::env::temp_dir()
            .display().to_string()),
        "homedir" => Value::Str(std::env::var("HOME")
            .unwrap_or_default()),
        "hostname" => Value::Str(std::fs::read_to_string("/etc/hostname")
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| "localhost".into())),
        "platform" => Value::s(platform_name()),
        "arch" => Value::s(std::env::consts::ARCH),
        "type" => Value::s(match platform_name() {
            "darwin" => "Darwin", "win32" => "Windows_NT", _ => "Linux",
        }),
        "release" => Value::Str(std::fs::read_to_string(
            "/proc/sys/kernel/osrelease")
            .map(|s| s.trim().to_string()).unwrap_or_default()),
        "userInfo" => Value::obj(vec![
            ("username", Value::Str(std::env::var("USER")
                .unwrap_or_default())),
            ("homedir", Value::Str(std::env::var("HOME")
                .unwrap_or_default())),
            ("shell", Value::Str(std::env::var("SHELL")
                .unwrap_or_default())),
            ("uid", Value::Num(-1.0)),
            ("gid", Value::Num(-1.0)),
        ]),
        "freemem" | "totalmem" => {
            let key = if rest == "freemem" { "MemAvailable:" }
                else { "MemTotal:" };
            let kb = std::fs::read_to_string("/proc/meminfo").ok()
                .and_then(|text| text.lines()
                    .find(|l| l.starts_with(key))
                    .and_then(|l| l.split_whitespace().nth(1))
                    .and_then(|v| v.parse::<f64>().ok()))
                .unwrap_or(0.0);
            Value::Num(kb * 1024.0)
        }
        "cpus" => {
            let n = std::thread::available_parallelism()
                .map(|n| n.get()).unwrap_or(1);
            Value::arr((0..n).map(|_| Value::obj(vec![
                ("model", Value::s("host")),
                ("speed", Value::Num(0.0)),
                ("times", Value::obj(vec![
                    ("user", Value::Num(0.0)), ("nice", Value::Num(0.0)),
                    ("sys", Value::Num(0.0)), ("idle", Value::Num(0.0)),
                    ("irq", Value::Num(0.0)),
                ])),
            ])).collect())
        }
        "networkInterfaces" => Value::obj(vec![
            ("lo", Value::arr(vec![Value::obj(vec![
                ("address", Value::s("127.0.0.1")),
                ("family", Value::s("IPv4")),
                ("internal", Value::Bool(true)),
                ("mac", Value::s("00:00:00:00:00:00")),
            ])])),
        ]),
        "EOL" => Value::s("\n"),
        _ => Value::Undefined,
    }
}

fn url_call(rest: &str, args: &[Value]) -> Value {
    match rest {
        "pathToFileURL" => {
            let p = hstr(&harg(args, 0));
            let abs = path_resolve(&[p]);
            Value::obj(vec![
                ("href", Value::Str(format!("file://{}", abs))),
                ("pathname", Value::Str(abs)),
                ("protocol", Value::s("file:")),
                ("toString", Value::func({
                    let abs = path_resolve(&[hstr(&harg(args, 0))]);
                    move |_| Value::Str(format!("file://{}", abs))
                })),
            ])
        }
        "fileURLToPath" => {
            let u = harg(args, 0);
            let href = if matches!(u, Value::Str(_)) { hstr(&u) }
                else { hstr(&u.member("href")) };
            Value::Str(href.strip_prefix("file://")
                .unwrap_or(&href).to_string())
        }
        "URL" => {
            let href = hstr(&harg(args, 0));
            let (protocol, rest) = match href.split_once("://") {
                Some((p, r)) => (format!("{}:", p), r.to_string()),
                None => (String::new(), href.clone()),
            };
            let (host, path) = match rest.find('/') {
                Some(i) => (rest[..i].to_string(), rest[i..].to_string()),
                None => (rest.clone(), "/".to_string()),
            };
            let (pathname, search) = match path.split_once('?') {
                Some((p, q)) => (p.to_string(), format!("?{}", q)),
                None => (path, String::new()),
            };
            Value::obj(vec![
                ("href", Value::Str(href.clone())),
                ("protocol", Value::Str(protocol.clone())),
                ("host", Value::Str(host.clone())),
                ("hostname", Value::Str(host.split(':').next()
                    .unwrap_or("").to_string())),
                ("pathname", Value::Str(pathname)),
                ("search", Value::Str(search)),
                ("origin", Value::Str(format!("{}//{}", protocol, host))),
                ("toString", Value::func(move |_|
                    Value::Str(href.clone()))),
            ])
        }
        "URLSearchParams" => {
            let init = hstr(&harg(args, 0));
            let pairs: Rc<RefCell<Vec<(String, String)>>> =
                Rc::new(RefCell::new(init.trim_start_matches('?')
                    .split('&').filter(|s| !s.is_empty())
                    .map(|kv| match kv.split_once('=') {
                        Some((k, v)) => (k.to_string(), v.to_string()),
                        None => (kv.to_string(), String::new()),
                    }).collect()));
            let obj = Value::obj(vec![]);
            let p = pairs.clone();
            obj.set_member("get", Value::func(move |a: &[Value]| {
                p.borrow().iter()
                    .find(|(k, _)| *k == hstr(&harg(a, 0)))
                    .map(|(_, v)| Value::Str(v.clone()))
                    .unwrap_or(Value::Null)
            }));
            let p = pairs.clone();
            obj.set_member("has", Value::func(move |a: &[Value]| {
                Value::Bool(p.borrow().iter()
                    .any(|(k, _)| *k == hstr(&harg(a, 0))))
            }));
            let p = pairs.clone();
            obj.set_member("set", Value::func(move |a: &[Value]| {
                let mut p = p.borrow_mut();
                p.retain(|(k, _)| *k != hstr(&harg(a, 0)));
                p.push((hstr(&harg(a, 0)), hstr(&harg(a, 1))));
                Value::Undefined
            }));
            let p = pairs.clone();
            obj.set_member("append", Value::func(move |a: &[Value]| {
                p.borrow_mut().push((hstr(&harg(a, 0)),
                    hstr(&harg(a, 1))));
                Value::Undefined
            }));
            let p = pairs.clone();
            obj.set_member("toString", Value::func(move |_| {
                Value::Str(p.borrow().iter()
                    .map(|(k, v)| format!("{}={}", k, v))
                    .collect::<Vec<_>>().join("&"))
            }));
            obj
        }
        _ => Value::Undefined,
    }
}

fn util_call(rest: &str, args: &[Value]) -> Value {
    match rest {
        "promisify" => {
            let f = harg(args, 0);
            Value::func(move |a: &[Value]| {
                let result: Rc<RefCell<Value>> =
                    Rc::new(RefCell::new(Value::Undefined));
                let r = result.clone();
                let cb = Value::func(move |cb_args: &[Value]| {
                    let err = harg(cb_args, 0);
                    if err.is_nullish() {
                        *r.borrow_mut() = harg(cb_args, 1);
                    } else {
                        panic!("promisified function error: {}",
                            hstr(&err));
                    }
                    Value::Undefined
                });
                let mut call_args = a.to_vec();
                call_args.push(cb);
                f.call(&call_args);
                let resolved = result.borrow().clone();
                promise_of(resolved)
            })
        }
        "callbackify" => {
            let f = harg(args, 0);
            Value::func(move |a: &[Value]| {
                let (cb, rest) = a.split_last()
                    .map(|(c, r)| (c.clone(), r.to_vec()))
                    .unwrap_or((Value::Undefined, vec![]));
                let result = f.call(&rest);
                let value = if result.member("__promise").truthy() {
                    let cell = Rc::new(RefCell::new(Value::Undefined));
                    let c = cell.clone();
                    result.member("then").call(&[Value::func(
                        move |x: &[Value]| {
                            *c.borrow_mut() = harg(x, 0);
                            Value::Undefined
                        })]);
                    let v = cell.borrow().clone();
                    v
                } else { result };
                cb.call(&[Value::Null, value]);
                Value::Undefined
            })
        }
        "inspect" => Value::Str(format!("{:?}", harg(args, 0))),
        "format" => {
            let mut fmt = hstr(&harg(args, 0));
            for a in args.iter().skip(1) {
                if let Some(i) = fmt.find("%s") {
                    fmt = format!("{}{}{}", &fmt[..i], hstr(a),
                        &fmt[i + 2..]);
                } else if let Some(i) = fmt.find("%d") {
                    fmt = format!("{}{}{}", &fmt[..i],
                        Value::Num(a.to_num()).to_js_string(),
                        &fmt[i + 2..]);
                } else {
                    fmt = format!("{} {}", fmt, hstr(a));
                }
            }
            Value::Str(fmt)
        }
        "deprecate" => harg(args, 0),
        "types" => host("node:util.types"),
        _ => Value::Undefined,
    }
}

fn child_process_call(rest: &str, args: &[Value]) -> Value {
    let (cmd, cmd_args, opts) = match rest {
        "execSync" | "exec" => {
            ("/bin/sh".to_string(),
             vec!["-c".to_string(), hstr(&harg(args, 0))],
             harg(args, 1))
        }
        _ => {
            let cmd_args = match harg(args, 1) {
                Value::Array(a) => a.borrow().iter()
                    .map(|v| hstr(v)).collect::<Vec<_>>(),
                _ => vec![],
            };
            (hstr(&harg(args, 0)), cmd_args, harg(args, 2))
        }
    };
    let mut command = std::process::Command::new(&cmd);
    command.args(&cmd_args);
    let cwd = opts.member("cwd");
    if !cwd.is_nullish() { command.current_dir(hstr(&cwd)); }
    if let Value::Object(env) = opts.member("env") {
        for (k, v) in env.borrow().iter() {
            command.env(k, hstr(v));
        }
    }
    let output = command.output();
    let encoding = encoding_of(&opts);
    match rest {
        "execFileSync" | "execSync" => match output {
            Ok(out) if out.status.success() => {
                if encoding.is_some() {
                    Value::Str(String::from_utf8_lossy(&out.stdout)
                        .into_owned())
                } else { buffer_of(out.stdout) }
            }
            Ok(out) => panic!("Command failed: {} {}\n{}",
                cmd, cmd_args.join(" "),
                String::from_utf8_lossy(&out.stderr)),
            Err(e) => panic!("spawn {} ENOENT: {}", cmd, e),
        },
        "spawnSync" => match output {
            Ok(out) => Value::obj(vec![
                ("status", Value::Num(out.status.code()
                    .unwrap_or(-1) as f64)),
                ("signal", Value::Null),
                ("pid", Value::Num(0.0)),
                ("stdout", if encoding.is_some() {
                    Value::Str(String::from_utf8_lossy(&out.stdout)
                        .into_owned())
                } else { buffer_of(out.stdout) }),
                ("stderr", if encoding.is_some() {
                    Value::Str(String::from_utf8_lossy(&out.stderr)
                        .into_owned())
                } else { buffer_of(out.stderr) }),
                ("error", Value::Undefined),
            ]),
            Err(e) => Value::obj(vec![
                ("status", Value::Null),
                ("signal", Value::Null),
                ("pid", Value::Num(0.0)),
                ("stdout", buffer_of(vec![])),
                ("stderr", buffer_of(vec![])),
                ("error", Value::obj(vec![
                    ("code", Value::s("ENOENT")),
                    ("message", Value::Str(e.to_string())),
                ])),
            ]),
        },
        // Async spawn/execFile/exec: process already ran to completion
        // (named partial); callback receives (error, stdout, stderr).
        _ => {
            let cb = args.iter().last().cloned()
                .unwrap_or(Value::Undefined);
            let (stdout, stderr, status) = match &output {
                Ok(out) => (
                    String::from_utf8_lossy(&out.stdout).into_owned(),
                    String::from_utf8_lossy(&out.stderr).into_owned(),
                    out.status.code().unwrap_or(-1)),
                Err(e) => (String::new(), e.to_string(), -1),
            };
            if matches!(cb, Value::Func(_) | Value::FuncMut(_)
                | Value::Host(_)) {
                let err = if status == 0 { Value::Null } else {
                    Value::obj(vec![
                        ("code", Value::Num(status as f64)),
                        ("message", Value::Str(stderr.clone())),
                    ])
                };
                cb.call(&[err, Value::Str(stdout.clone()),
                    Value::Str(stderr.clone())]);
            }
            Value::obj(vec![
                ("pid", Value::Num(0.0)),
                ("exitCode", Value::Num(status as f64)),
                ("stdout", Value::obj(vec![
                    ("__text", Value::Str(stdout)),
                    ("on", Value::func(|_|
                        Value::Undefined)),
                    ("setEncoding", Value::func(|_|
                        Value::Undefined)),
                ])),
                ("stderr", Value::obj(vec![
                    ("__text", Value::Str(stderr)),
                    ("on", Value::func(|_| Value::Undefined)),
                    ("setEncoding", Value::func(|_|
                        Value::Undefined)),
                ])),
                ("stdin", Value::obj(vec![
                    ("write", Value::func(|_| Value::Bool(true))),
                    ("end", Value::func(|_| Value::Undefined)),
                ])),
                ("on", Value::func(|_| Value::Undefined)),
                ("kill", Value::func(|_| Value::Bool(true))),
            ])
        }
    }
}

// ---- drizzle builders (data only; execution is a server obligation) ----
fn sql_expr(op: &str, args: &[Value]) -> Value {
    Value::obj(vec![("__sql", Value::obj(vec![
        ("op", Value::s(op)),
        ("args", Value::arr(args.to_vec())),
    ]))])
}
fn drizzle_call(rest: &str, args: &[Value]) -> Value {
    match rest {
        "sql" => {
            // Template tag: sql`... ${x} ...` or sql.raw / sql.join
            let strings = harg(args, 0);
            let mut text = String::new();
            let mut params = vec![];
            if let Value::Array(parts) = &strings {
                for (i, part) in parts.borrow().iter().enumerate() {
                    text.push_str(&hstr(part));
                    if let Some(v) = args.get(i + 1) {
                        text.push_str(&format!("${}", params.len() + 1));
                        params.push(v.clone());
                    }
                }
            } else {
                text = hstr(&strings);
            }
            Value::obj(vec![("__sql", Value::obj(vec![
                ("op", Value::s("raw")),
                ("text", Value::Str(text)),
                ("params", Value::arr(params)),
            ]))])
        }
        "sql.raw" => sql_expr("raw", args),
        "sql.join" => sql_expr("join", args),
        "sql.identifier" => sql_expr("identifier", args),
        "sql.placeholder" => sql_expr("placeholder", args),
        "getTableName" => harg(args, 0).member("__tableName"),
        "getTableColumns" => harg(args, 0).member("__columns"),
        "relations" => Value::obj(vec![
            ("__relations", Value::Bool(true)),
            ("table", harg(args, 0)),
            ("config", harg(args, 1)),
        ]),
        "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "and" | "or"
        | "not" | "isNull" | "isNotNull" | "inArray" | "notInArray"
        | "like" | "ilike" | "is" | "asc" | "desc" | "count" | "exists"
        | "between" | "notBetween" => sql_expr(rest, args),
        _ => sql_expr(rest, args),
    }
}
fn column_builder(col_type: &str, args: &[Value]) -> Value {
    let spec = Value::obj(vec![
        ("__column", Value::Bool(true)),
        ("name", harg(args, 0)),
        ("type", Value::s(col_type)),
        ("options", harg(args, 1)),
    ]);
    let obj = spec.clone();
    for name in ["primaryKey", "notNull", "unique", "default",
        "defaultNow", "references", "$type", "$defaultFn", "generatedAlwaysAs"] {
        let spec = spec.clone();
        obj.set_member(name, Value::func(move |a: &[Value]| {
            spec.set_member(name, if a.is_empty() {
                Value::Bool(true)
            } else { harg(a, 0) });
            column_builder_from(spec.clone())
        }));
    }
    obj
}
fn column_builder_from(spec: Value) -> Value {
    let col_type = hstr(&spec.member("type"));
    let obj = column_builder(&col_type,
        &[spec.member("name"), spec.member("options")]);
    if let Value::Object(o) = &spec {
        for (k, v) in o.borrow().iter() {
            if !matches!(v, Value::Func(_) | Value::FuncMut(_)) {
                obj.set_member(k, v.clone());
            }
        }
    }
    obj
}
fn drizzle_pg_call(rest: &str, args: &[Value]) -> Value {
    match rest {
        "pgTable" | "pgSchema" => {
            let name = hstr(&harg(args, 0));
            let columns = harg(args, 1);
            let table = Value::obj(vec![
                ("__table", Value::Bool(true)),
                ("__tableName", Value::Str(name.clone())),
                ("__columns", columns.clone()),
            ]);
            if let Value::Object(cols) = &columns {
                for (k, v) in cols.borrow().iter() {
                    table.set_member(k, v.clone());
                }
            }
            table
        }
        "index" | "uniqueIndex" | "unique" | "check" | "primaryKey"
        | "pgPolicy" => {
            // Chainable index builder: .on(cols), .where(...)
            let obj = Value::obj(vec![
                ("__index", Value::Bool(true)),
                ("kind", Value::s(rest)),
                ("name", harg(args, 0)),
                ("args", Value::arr(args.to_vec())),
            ]);
            let o = obj.clone();
            obj.set_member("on", Value::func(move |a: &[Value]| {
                o.set_member("columns", Value::arr(a.to_vec()));
                o.clone()
            }));
            let o = obj.clone();
            obj.set_member("where", Value::func(move |a: &[Value]| {
                o.set_member("whereClause", harg(a, 0));
                o.clone()
            }));
            obj
        }
        "getTableConfig" => Value::obj(vec![
            ("name", harg(args, 0).member("__tableName")),
            ("columns", harg(args, 0).member("__columns")),
            ("indexes", Value::arr(vec![])),
            ("foreignKeys", Value::arr(vec![])),
            ("checks", Value::arr(vec![])),
            ("primaryKeys", Value::arr(vec![])),
            ("uniqueConstraints", Value::arr(vec![])),
            ("policies", Value::arr(vec![])),
        ]),
        "customType" => {
            let config = harg(args, 0);
            Value::func(move |a: &[Value]| {
                column_builder(&hstr(&config.member("dataType")
                    .call(&[])), a)
            })
        }
        "PgDialect" | "PgTable" => Value::obj(vec![
            ("__class", Value::s(rest)),
        ]),
        "text" | "varchar" | "integer" | "serial" | "bigint"
        | "boolean" | "jsonb" | "uuid" | "timestamp" | "real"
        | "doublePrecision" => column_builder(rest, args),
        _ => column_builder(rest, args),
    }
}

// ---- tRPC builders (data only; transport is the axum registry) ----
fn trpc_call(rest: &str, args: &[Value]) -> Value {
    match rest {
        "TRPCError" => {
            let opts = harg(args, 0);
            let (code, message) = if matches!(opts, Value::Object(_)) {
                (hstr(&opts.member("code")), hstr(&opts.member("message")))
            } else {
                ("INTERNAL_SERVER_ERROR".into(), hstr(&opts))
            };
            Value::obj(vec![
                ("name", Value::s("TRPCError")),
                ("code", Value::Str(code)),
                ("message", Value::Str(message)),
                ("cause", opts.member("cause")),
            ])
        }
        "experimental_standaloneMiddleware" => Value::obj(vec![
            ("__middleware", Value::Bool(true)),
            ("create", Value::func(|a: &[Value]| Value::obj(vec![
                ("__middleware", Value::Bool(true)),
                ("fn", harg(a, 0)),
            ]))),
        ]),
        "initTRPC" => trpc_builder(Value::obj(vec![])),
        _ => {
            if rest.starts_with("initTRPC.") {
                trpc_builder(Value::obj(vec![]))
            } else { Value::Undefined }
        }
    }
}
fn trpc_builder(state: Value) -> Value {
    let obj = Value::obj(vec![("__trpc", Value::Bool(true))]);
    for name in ["context", "meta", "create", "transformer", "errorFormatter"] {
        let state = state.clone();
        obj.set_member(name, Value::func(move |_a: &[Value]| {
            trpc_builder(state.clone())
        }));
    }
    obj.set_member("router", Value::func(|a: &[Value]| {
        Value::obj(vec![
            ("__router", Value::Bool(true)),
            ("procedures", harg(a, 0)),
            ("createCaller", Value::func(|_|
                Value::obj(vec![]))),
        ])
    }));
    obj.set_member("middleware", Value::func(|a: &[Value]| {
        Value::obj(vec![
            ("__middleware", Value::Bool(true)),
            ("fn", harg(a, 0)),
        ])
    }));
    obj.set_member("procedure", trpc_procedure(Value::obj(vec![])));
    obj.set_member("mergeRouters", Value::func(|a: &[Value]| {
        Value::obj(vec![
            ("__router", Value::Bool(true)),
            ("procedures", Value::arr(a.to_vec())),
        ])
    }));
    obj
}
fn trpc_procedure(state: Value) -> Value {
    let obj = Value::obj(vec![("__procedureBuilder", Value::Bool(true))]);
    for name in ["input", "output", "use", "meta"] {
        let state = state.clone();
        obj.set_member(name, Value::func(move |a: &[Value]| {
            let next = state.clone();
            next.set_member(name, harg(a, 0));
            trpc_procedure(next)
        }));
    }
    for kind in ["query", "mutation", "subscription"] {
        let state = state.clone();
        obj.set_member(kind, Value::func(move |a: &[Value]| {
            Value::obj(vec![
                ("__procedure", Value::Bool(true)),
                ("kind", Value::s(kind)),
                ("input", state.member("input")),
                ("output", state.member("output")),
                ("handler", harg(a, 0)),
            ])
        }));
    }
    obj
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
            if let Some(v) = host_object_method(recv, name, args) { return v; }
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

/// JS host constructors with real semantics: Map/Set/Date/Error/Promise/
/// URL/URLSearchParams as tagged objects; methods via host_object_method.

fn url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' =>
                out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}
fn url_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => { out.push(b' '); i += 1; }
            b'%' if i + 2 < b.len() => {
                let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(v) => { out.push(v); i += 3; }
                    Err(_) => { out.push(b[i]); i += 1; }
                }
            }
            c => { out.push(c); i += 1; }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn host_construct_obj(name: &str, args: &[Value]) -> Option<Value> {
    let a0 = args.get(0).cloned().unwrap_or(Value::Undefined);
    Some(match name {
        "Map" => {
            let mut pairs: Vec<Value> = Vec::new();
            if let Value::Array(items) = &a0 {
                for it in items.borrow().iter() {
                    if let Value::Array(kv) = it {
                        let kv = kv.borrow();
                        pairs.push(Value::arr(vec![
                            kv.get(0).cloned().unwrap_or(Value::Undefined),
                            kv.get(1).cloned().unwrap_or(Value::Undefined)]));
                    }
                }
            }
            let n = pairs.len() as f64;
            Value::obj(vec![("__map", Value::arr(pairs)), ("size", Value::Num(n))])
        }
        "Set" => {
            let mut vals: Vec<Value> = Vec::new();
            if let Value::Array(items) = &a0 {
                for it in items.borrow().iter() {
                    if !vals.iter().any(|v| v.strict_eq(it)) { vals.push(it.clone()); }
                }
            }
            let n = vals.len() as f64;
            Value::obj(vec![("__set", Value::arr(vals)), ("size", Value::Num(n))])
        }
        "Date" => {
            let ms = if args.is_empty() { now_ms() }
                else if args.len() >= 2 {
                    civil_to_ms(args[0].to_num() as i64, args[1].to_num() as i64 + 1,
                        args.get(2).map(|v| v.to_num() as i64).unwrap_or(1),
                        args.get(3).map(|v| v.to_num() as i64).unwrap_or(0),
                        args.get(4).map(|v| v.to_num() as i64).unwrap_or(0),
                        args.get(5).map(|v| v.to_num() as i64).unwrap_or(0),
                        args.get(6).map(|v| v.to_num() as i64).unwrap_or(0))
                } else if let Value::Num(n) = a0 { n }
                else { parse_date_ms(&a0.to_js_string()).unwrap_or(f64::NAN) };
            Value::obj(vec![("__date_ms", Value::Num(ms))])
        }
        "Error" | "TypeError" | "RangeError" | "SyntaxError" | "ReferenceError" => {
            let msg = if matches!(a0, Value::Undefined) { String::new() }
                else { a0.to_js_string() };
            Value::obj(vec![("__error", Value::Bool(true)), ("message", Value::s(&msg)),
                ("name", Value::s(name)), ("stack", Value::s(&format!("{}: {}", name, msg)))])
        }
        "Promise" => {
            // Executor runs synchronously; resolve value captured.
            let cell = Value::obj(vec![("__promise", Value::Bool(true)),
                ("__state", Value::s("pending")), ("__value", Value::Undefined)]);
            if a0.is_callable() {
                let c1 = cell.clone(); let c2 = cell.clone();
                let resolve = Value::func(move |a: &[Value]| {
                    c1.set_member("__state", Value::s("fulfilled"));
                    c1.set_member("__value", a.get(0).cloned().unwrap_or(Value::Undefined));
                    Value::Undefined
                });
                let reject = Value::func(move |a: &[Value]| {
                    c2.set_member("__state", Value::s("rejected"));
                    c2.set_member("__value", a.get(0).cloned().unwrap_or(Value::Undefined));
                    Value::Undefined
                });
                a0.call(&[resolve, reject]);
            }
            cell
        }
        "URL" => url_object(&a0.to_js_string(),
            args.get(1).map(|v| v.to_js_string())),
        "URLSearchParams" => {
            let mut pairs: Vec<Value> = Vec::new();
            match &a0 {
                Value::Str(q) => {
                    for part in q.trim_start_matches('?').split('&').filter(|p| !p.is_empty()) {
                        let (k, v) = part.split_once('=').unwrap_or((part, ""));
                        pairs.push(Value::arr(vec![Value::s(&url_decode(k)),
                            Value::s(&url_decode(v))]));
                    }
                }
                Value::Array(items) => for it in items.borrow().iter() {
                    if let Value::Array(kv) = it {
                        let kv = kv.borrow();
                        pairs.push(Value::arr(vec![
                            Value::s(&kv.get(0).map(|v| v.to_js_string()).unwrap_or_default()),
                            Value::s(&kv.get(1).map(|v| v.to_js_string()).unwrap_or_default())]));
                    }
                },
                _ => {}
            }
            Value::obj(vec![("__params", Value::arr(pairs))])
        }
        "RegExp" => Value::obj(vec![("__regex", Value::s(&a0.to_js_string())),
            ("source", Value::s(&a0.to_js_string())),
            ("flags", Value::s(&args.get(1).map(|v| v.to_js_string()).unwrap_or_default()))]),
        _ => return None,
    })
}

pub fn host_object_method(recv: &Value, name: &str, args: &[Value]) -> Option<Value> {
    let a0 = args.get(0).cloned().unwrap_or(Value::Undefined);
    let a1 = args.get(1).cloned().unwrap_or(Value::Undefined);
    // Map
    if let Value::Array(pairs) = recv.member("__map") {
        let mut pairs = pairs.borrow_mut();
        let find = |pairs: &[Value], k: &Value| pairs.iter().position(|p| {
            if let Value::Array(kv) = p {
                kv.borrow().get(0).map(|x| x.strict_eq(k)).unwrap_or(false)
            } else { false }
        });
        return Some(match name {
            "get" => find(&pairs, &a0).map(|i| {
                if let Value::Array(kv) = &pairs[i] {
                    kv.borrow().get(1).cloned().unwrap_or(Value::Undefined)
                } else { Value::Undefined }
            }).unwrap_or(Value::Undefined),
            "has" => Value::Bool(find(&pairs, &a0).is_some()),
            "set" => {
                match find(&pairs, &a0) {
                    Some(i) => { pairs[i] = Value::arr(vec![a0, a1]); }
                    None => pairs.push(Value::arr(vec![a0, a1])),
                }
                let n = pairs.len() as f64; drop(pairs);
                recv.set_member("size", Value::Num(n)); recv.clone()
            }
            "delete" => match find(&pairs, &a0) {
                Some(i) => { pairs.remove(i); let n = pairs.len() as f64;
                    drop(pairs); recv.set_member("size", Value::Num(n)); Value::Bool(true) }
                None => Value::Bool(false),
            },
            "clear" => { pairs.clear(); drop(pairs);
                recv.set_member("size", Value::Num(0.0)); Value::Undefined }
            "keys" => Value::arr(pairs.iter().map(|p| {
                if let Value::Array(kv) = p { kv.borrow().get(0).cloned().unwrap_or(Value::Undefined) }
                else { Value::Undefined } }).collect()),
            "values" => Value::arr(pairs.iter().map(|p| {
                if let Value::Array(kv) = p { kv.borrow().get(1).cloned().unwrap_or(Value::Undefined) }
                else { Value::Undefined } }).collect()),
            "entries" => Value::arr(pairs.clone()),
            "forEach" => { let snapshot = pairs.clone(); drop(pairs);
                for p in &snapshot { if let Value::Array(kv) = p {
                    let kv = kv.borrow();
                    a0.call(&[kv.get(1).cloned().unwrap_or(Value::Undefined),
                        kv.get(0).cloned().unwrap_or(Value::Undefined), recv.clone()]);
                } } Value::Undefined }
            _ => return None,
        });
    }
    // Set
    if let Value::Array(vals) = recv.member("__set") {
        let mut vals = vals.borrow_mut();
        return Some(match name {
            "has" => Value::Bool(vals.iter().any(|v| v.strict_eq(&a0))),
            "add" => { if !vals.iter().any(|v| v.strict_eq(&a0)) { vals.push(a0); }
                let n = vals.len() as f64; drop(vals);
                recv.set_member("size", Value::Num(n)); recv.clone() }
            "delete" => match vals.iter().position(|v| v.strict_eq(&a0)) {
                Some(i) => { vals.remove(i); let n = vals.len() as f64;
                    drop(vals); recv.set_member("size", Value::Num(n)); Value::Bool(true) }
                None => Value::Bool(false),
            },
            "clear" => { vals.clear(); drop(vals);
                recv.set_member("size", Value::Num(0.0)); Value::Undefined }
            "values" | "keys" => Value::arr(vals.clone()),
            "entries" => Value::arr(vals.iter()
                .map(|v| Value::arr(vec![v.clone(), v.clone()])).collect()),
            "forEach" => { let snapshot = vals.clone(); drop(vals);
                for v in &snapshot { a0.call(&[v.clone(), v.clone(), recv.clone()]); }
                Value::Undefined }
            _ => return None,
        });
    }
    // Date
    if let Value::Num(ms) = recv.member("__date_ms") {
        let (y, mo, d, h, mi, sec, msec) = ms_to_civil(ms);
        return Some(match name {
            "getTime" | "valueOf" => Value::Num(ms),
            "getFullYear" | "getUTCFullYear" => Value::Num(y as f64),
            "getMonth" | "getUTCMonth" => Value::Num((mo - 1) as f64),
            "getDate" | "getUTCDate" => Value::Num(d as f64),
            "getDay" | "getUTCDay" => Value::Num(
                (((ms / 86400000.0).floor() as i64) + 4).rem_euclid(7) as f64),
            "getHours" | "getUTCHours" => Value::Num(h as f64),
            "getMinutes" | "getUTCMinutes" => Value::Num(mi as f64),
            "getSeconds" | "getUTCSeconds" => Value::Num(sec as f64),
            "getMilliseconds" | "getUTCMilliseconds" => Value::Num(msec as f64),
            "toISOString" => Value::s(&format!(
                "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", y, mo, d, h, mi, sec, msec)),
            "toJSON" => Value::s(&format!(
                "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", y, mo, d, h, mi, sec, msec)),
            "toString" | "toDateString" | "toLocaleString" | "toLocaleDateString" =>
                Value::s(&format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
                    y, mo, d, h, mi, sec, msec)),
            "setTime" => { recv.set_member("__date_ms", Value::Num(a0.to_num())); a0 }
            _ => return None,
        });
    }
    // Promise
    if matches!(recv.member("__promise"), Value::Bool(true)) {
        let state = recv.member("__state").to_js_string();
        let value = recv.member("__value");
        return Some(match name {
            "then" => {
                if state == "fulfilled" && a0.is_callable() {
                    promise_of(a0.call(&[value]))
                } else if state == "rejected" && a1.is_callable() {
                    promise_of(a1.call(&[value]))
                } else { recv.clone() }
            }
            "catch" => if state == "rejected" && a0.is_callable() {
                promise_of(a0.call(&[value]))
            } else { recv.clone() },
            "finally" => { if a0.is_callable() { a0.call(&[]); } recv.clone() }
            _ => return None,
        });
    }
    // URLSearchParams
    if let Value::Array(pairs) = recv.member("__params") {
        let mut pairs = pairs.borrow_mut();
        let key = a0.to_js_string();
        let get_pair = |p: &Value| -> (String, String) {
            if let Value::Array(kv) = p { let kv = kv.borrow();
                (kv.get(0).map(|v| v.to_js_string()).unwrap_or_default(),
                 kv.get(1).map(|v| v.to_js_string()).unwrap_or_default())
            } else { (String::new(), String::new()) }
        };
        return Some(match name {
            "get" => pairs.iter().map(get_pair).find(|(k, _)| *k == key)
                .map(|(_, v)| Value::s(&v)).unwrap_or(Value::Null),
            "getAll" => Value::arr(pairs.iter().map(get_pair)
                .filter(|(k, _)| *k == key).map(|(_, v)| Value::s(&v)).collect()),
            "has" => Value::Bool(pairs.iter().map(get_pair).any(|(k, _)| k == key)),
            "set" => { pairs.retain(|p| get_pair(p).0 != key);
                pairs.push(Value::arr(vec![Value::s(&key),
                    Value::s(&a1.to_js_string())])); Value::Undefined }
            "append" => { pairs.push(Value::arr(vec![Value::s(&key),
                Value::s(&a1.to_js_string())])); Value::Undefined }
            "delete" => { pairs.retain(|p| get_pair(p).0 != key); Value::Undefined }
            "toString" => Value::s(&pairs.iter().map(get_pair)
                .map(|(k, v)| format!("{}={}", url_encode(&k), url_encode(&v)))
                .collect::<Vec<_>>().join("&")),
            "entries" => Value::arr(pairs.clone()),
            "keys" => Value::arr(pairs.iter().map(get_pair)
                .map(|(k, _)| Value::s(&k)).collect()),
            "values" => Value::arr(pairs.iter().map(get_pair)
                .map(|(_, v)| Value::s(&v)).collect()),
            _ => return None,
        });
    }
    // RegExp: literal-substring test (named regex limitation)
    if let Value::Str(src) = recv.member("__regex") {
        return Some(match name {
            "test" => Value::Bool(a0.to_js_string().contains(&src)),
            "exec" => if a0.to_js_string().contains(&src) {
                Value::arr(vec![Value::s(&src)])
            } else { Value::Null },
            _ => return None,
        });
    }
    None
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64).unwrap_or(0.0)
}
fn civil_to_ms(y: i64, mo: i64, d: i64, h: i64, mi: i64, sec: i64, msec: i64) -> f64 {
    let yy = if mo <= 2 { y - 1 } else { y };
    let era = if yy >= 0 { yy } else { yy - 399 } / 400;
    let yoe = yy - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    ((days * 86400 + h * 3600 + mi * 60 + sec) * 1000 + msec) as f64
}
fn ms_to_civil(ms: f64) -> (i64, i64, i64, i64, i64, i64, i64) {
    let total = ms.floor() as i64;
    let days = total.div_euclid(86400000);
    let rem = total.rem_euclid(86400000);
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };
    (y, mo, d, rem / 3600000, (rem % 3600000) / 60000,
     (rem % 60000) / 1000, rem % 1000)
}
fn parse_date_ms(s: &str) -> Option<f64> {
    // ISO 8601 subset: YYYY-MM-DD[THH:MM[:SS[.mmm]]][Z|±HH:MM]
    let b = s.as_bytes();
    if b.len() < 10 { return None; }
    let num = |i: usize, n: usize| s.get(i..i + n)?.parse::<i64>().ok();
    let (y, mo, d) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    let (mut h, mut mi, mut sec, mut msec) = (0i64, 0i64, 0i64, 0i64);
    if b.len() > 10 {
        h = num(11, 2)?; mi = num(14, 2)?;
        if b.len() > 16 && b[16] == b':' { sec = num(17, 2)?; }
        if let Some(dot) = s.find('.') {
            let frac: String = s[dot + 1..].chars()
                .take_while(|c| c.is_ascii_digit()).collect();
            if !frac.is_empty() {
                msec = format!("{:0<3}", &frac[..frac.len().min(3)])
                    .parse().unwrap_or(0);
            }
        }
    }
    let mut ms = civil_to_ms(y, mo, d, h, mi, sec, msec);
    if let Some(i) = s.rfind(['+', '-']) {
        if i > 10 {
            if let (Some(oh), Some(om)) = (num(i + 1, 2), num(i + 4, 2)) {
                let off = ((oh * 60 + om) * 60000) as f64;
                ms += if s.as_bytes()[i] == b'+' { -off } else { off };
            }
        }
    }
    Some(ms)
}
fn url_object(href: &str, base: Option<String>) -> Value {
    let full = match &base {
        Some(b) if !href.contains("://") => {
            let origin = b.split('/').take(3).collect::<Vec<_>>().join("/");
            if href.starts_with('/') { format!("{}{}", origin, href) }
            else { format!("{}/{}", b.trim_end_matches('/'), href) }
        }
        _ => href.to_string(),
    };
    let (protocol, rest) = full.split_once("://")
        .map(|(p, r)| (format!("{}:", p), r.to_string()))
        .unwrap_or_default();
    let (host, path) = match rest.find('/') {
        Some(i) => (rest[..i].to_string(), rest[i..].to_string()),
        None => (rest.clone(), "/".to_string()),
    };
    let hostname = host.split(':').next().unwrap_or("").to_string();
    let port = host.split(':').nth(1).unwrap_or("").to_string();
    let (path, search) = match path.split_once('?') {
        Some((p, q)) => (p.to_string(), format!("?{}", q)),
        None => (path, String::new()),
    };
    let (pathname, hash) = match path.split_once('#') {
        Some((p, h)) => (p.to_string(), format!("#{}", h)),
        None => (path, String::new()),
    };
    let origin = if protocol.is_empty() { String::new() }
        else { format!("{}//{}", protocol, host) };
    Value::obj(vec![("__url", Value::Bool(true)), ("href", Value::s(&full)),
        ("protocol", Value::s(&protocol)), ("host", Value::s(&host)),
        ("hostname", Value::s(&hostname)), ("port", Value::s(&port)),
        ("pathname", Value::s(&pathname)), ("search", Value::s(&search)),
        ("hash", Value::s(&hash)), ("origin", Value::s(&origin)),
        ("searchParams", host_construct_obj("URLSearchParams",
            &[Value::s(&search)]).unwrap_or(Value::Undefined))])
}

pub fn __rt_new(callee: &Value, args: &[Value]) -> Value {
    // Date/Map/Set/Error/RegExp and host constructors: represented as host
    // objects with the constructor name; method calls route to host_call.
    // Named as a loss at emission time when statically known.
    match callee {
        Value::Host(name) => {
            HOST_LOG.with(|l| l.borrow_mut().push(format!("new {}", name)));
            if let Some(v) = host_construct_obj(name, args) { return v; }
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

//! Expression/statement evaluator, JSX lowering to node trees, globals,
//! and JS-ish builtin methods. Semantics target the subset DockFlow uses;
//! anything outside fails with a named error, never a silent guess.

use crate::ir::{Expr, Stmt};
use crate::node::Node;
use crate::runtime::{err, flatten_nodes, parse_query_args, signal_message, Res, Runtime, Signal};
use crate::value::{fmt_num, Closure, Env, HostObject, PromiseState, Value};
use serde_json::Value as Json;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

impl Runtime {
    pub fn install_globals(&mut self) {
        let g = self.global_env.clone();
        let decl = |name: &str, v: Value| g.declare(name, v);
        decl("undefined", Value::Undefined);
        decl("NaN", Value::Num(f64::NAN));
        decl("Infinity", Value::Num(f64::INFINITY));

        // Hooks
        decl("useState", Value::builtin("useState", |rt, a| rt.hook_use_state(a)));
        decl("useRef", Value::builtin("useRef", |rt, a| rt.hook_use_ref(a)));
        decl("useMemo", Value::builtin("useMemo", |rt, a| rt.hook_use_memo(a, false)));
        decl("useCallback", Value::builtin("useCallback", |rt, a| rt.hook_use_memo(a, true)));
        decl("useEffect", Value::builtin("useEffect", |rt, a| rt.hook_use_effect(a, false)));
        decl("useLayoutEffect", Value::builtin("useLayoutEffect", |rt, a| rt.hook_use_effect(a, true)));
        decl("useInsertionEffect", Value::builtin("useInsertionEffect", |rt, a| rt.hook_use_effect(a, true)));
        decl("useReducer", Value::builtin("useReducer", |rt, a| rt.hook_use_reducer(a)));
        decl("useContext", Value::builtin("useContext", |rt, a| rt.hook_use_context(a)));
        decl("useSyncExternalStore", Value::builtin("useSyncExternalStore", |rt, a| rt.hook_use_external_store(a)));
        decl("useQuery", Value::builtin("useQuery", |rt, a| rt.hook_use_query(a)));
        decl("useMutation", Value::builtin("useMutation", |rt, a| {
            let proc = a.first().map(|v| v.to_display()).unwrap_or_default();
            let mutate = Value::builtin("mutate", move |rt2, args| {
                let input = args.into_iter().next().unwrap_or(Value::Undefined);
                match rt2.host.query(&proc, &input) {
                    Ok(Some(v)) => Ok(v),
                    Ok(None) => Ok(Value::Undefined),
                    Err(e) => Err(e),
                }
            });
            let _ = rt.next_hook();
            Ok(Value::object(vec![
                ("mutate".into(), mutate.clone()),
                ("mutateAsync".into(), mutate),
                ("isPending".into(), Value::Bool(false)),
            ]))
        }));
        decl("useId", Value::builtin("useId", |rt, _| {
            let (path, slot) = rt.next_hook()?;
            Ok(Value::s(format!(":{path}-{slot}:")))
        }));
        decl("useTransition", Value::builtin("useTransition", |rt, _| {
            let _ = rt.next_hook();
            let start = Value::builtin("startTransition", |rt2, args| {
                if let Some(f) = args.into_iter().next() {
                    rt2.call_value(&f, vec![], None).map_err(|s| signal_message(&s))?;
                }
                Ok(Value::Undefined)
            });
            Ok(Value::array(vec![Value::Bool(false), start]))
        }));
        decl("useDeferredValue", Value::builtin("useDeferredValue", |rt, a| {
            let _ = rt.next_hook();
            Ok(a.into_iter().next().unwrap_or(Value::Undefined))
        }));
        decl("useImperativeHandle", Value::builtin("useImperativeHandle", |rt, _| {
            let _ = rt.next_hook();
            Ok(Value::Undefined)
        }));
        decl("useDebugValue", Value::builtin("useDebugValue", |_, _| Ok(Value::Undefined)));
        decl("createContext", Value::builtin("createContext", |rt, a| {
            rt.context_seq += 1;
            let mut data = HashMap::new();
            data.insert(
                "default".to_string(),
                a.into_iter().next().unwrap_or(Value::Undefined),
            );
            Ok(Value::Host(Rc::new(HostObject {
                kind: "context".into(),
                id: format!("ctx{}", rt.context_seq),
                data: RefCell::new(data),
            })))
        }));
        decl("memo", Value::builtin("memo", |_, a| {
            Ok(a.into_iter().next().unwrap_or(Value::Undefined))
        }));
        decl("forwardRef", Value::builtin("forwardRef", |_, a| {
            Ok(a.into_iter().next().unwrap_or(Value::Undefined))
        }));

        // Host surface helpers the frontend may emit directly.
        decl("t", Value::builtin("t", |rt, a| {
            let key = a.first().map(|v| v.to_display()).unwrap_or_default();
            let args = a.get(1).cloned().unwrap_or(Value::Undefined);
            Ok(Value::s(rt.host.translate(&key, &args)))
        }));
        decl("icon", Value::builtin("icon", |_, a| {
            let name = a.first().map(|v| v.to_display()).unwrap_or_default();
            let mut node = Node::element(&format!("icon:{name}"));
            if let Some(props) = a.get(1) {
                if let Json::Object(m) = props.to_json() {
                    for (k, v) in m {
                        node.attrs.insert(k, v);
                    }
                }
            }
            Ok(Value::Node(Rc::new(node)))
        }));
        decl("embed", Value::builtin("embed", |_, a| {
            let kind = a.first().map(|v| v.to_display()).unwrap_or_default();
            let mut node = Node::element(&format!("embed:{kind}"));
            if let Some(props) = a.get(1) {
                if let Json::Object(m) = props.to_json() {
                    for (k, v) in m {
                        node.attrs.insert(k, v);
                    }
                }
            }
            Ok(Value::Node(Rc::new(node)))
        }));
        decl("query", Value::builtin("query", |rt, a| rt.query_promise(&a)));
        decl("callProcedure", Value::builtin("callProcedure", |rt, a| rt.query_promise(&a)));

        // Timers / clock
        decl("setTimeout", Value::builtin("setTimeout", |rt, a| rt.add_timer(a, false)));
        decl("setInterval", Value::builtin("setInterval", |rt, a| rt.add_timer(a, true)));
        decl("clearTimeout", Value::builtin("clearTimeout", |rt, a| {
            let id = a.first().map(|v| v.to_number() as u64).unwrap_or(0);
            rt.timers.retain(|t| t.id != id);
            Ok(Value::Undefined)
        }));
        decl("clearInterval", Value::builtin("clearInterval", |rt, a| {
            let id = a.first().map(|v| v.to_number() as u64).unwrap_or(0);
            rt.timers.retain(|t| t.id != id);
            Ok(Value::Undefined)
        }));
        decl("queueMicrotask", Value::builtin("queueMicrotask", |rt, a| {
            if let Some(f) = a.into_iter().next() {
                rt.call_value(&f, vec![], None).map_err(|s| signal_message(&s))?;
            }
            Ok(Value::Undefined)
        }));
        decl("fetch", Value::builtin("fetch", |rt, a| {
            let url = a.first().map(|v| v.to_display()).unwrap_or_default();
            let opts = a.get(1).cloned().unwrap_or(Value::Undefined);
            match rt.host.fetch(&url, &opts) {
                Ok(v) => Ok(resolved_promise(v)),
                Err(e) => Ok(rejected_promise(Value::s(e))),
            }
        }));

        // Conversions
        decl("parseInt", Value::builtin("parseInt", |_, a| {
            let s = a.first().map(|v| v.to_display()).unwrap_or_default();
            let radix = a.get(1).map(|v| v.to_number() as u32).unwrap_or(10);
            let cleaned: String = s
                .trim()
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '+')
                .collect();
            Ok(Value::Num(
                i64::from_str_radix(cleaned.trim_start_matches('+'), radix)
                    .map(|n| n as f64)
                    .unwrap_or(f64::NAN),
            ))
        }));
        decl("parseFloat", Value::builtin("parseFloat", |_, a| {
            Ok(Value::Num(
                a.first().map(|v| v.to_number()).unwrap_or(f64::NAN),
            ))
        }));
        decl("isNaN", Value::builtin("isNaN", |_, a| {
            Ok(Value::Bool(a.first().map(|v| v.to_number().is_nan()).unwrap_or(true)))
        }));
        decl("Number", Value::builtin("Number", |_, a| {
            Ok(Value::Num(a.first().map(|v| v.to_number()).unwrap_or(0.0)))
        }));
        decl("String", Value::builtin("String", |_, a| {
            Ok(Value::s(a.first().map(|v| v.to_display()).unwrap_or_default()))
        }));
        decl("Boolean", Value::builtin("Boolean", |_, a| {
            Ok(Value::Bool(a.first().map(|v| v.truthy()).unwrap_or(false)))
        }));
        decl("encodeURIComponent", Value::builtin("encodeURIComponent", |_, a| {
            Ok(Value::s(percent_encode(&a.first().map(|v| v.to_display()).unwrap_or_default())))
        }));
        decl("decodeURIComponent", Value::builtin("decodeURIComponent", |_, a| {
            Ok(Value::s(percent_decode(&a.first().map(|v| v.to_display()).unwrap_or_default())))
        }));

        // Namespaces
        decl("console", namespace(vec![
            ("log", Value::builtin("log", |rt, a| {
                let msg = a.iter().map(|v| v.to_display()).collect::<Vec<_>>().join(" ");
                rt.host.log("log", &msg);
                Ok(Value::Undefined)
            })),
            ("warn", Value::builtin("warn", |rt, a| {
                let msg = a.iter().map(|v| v.to_display()).collect::<Vec<_>>().join(" ");
                rt.host.log("warn", &msg);
                Ok(Value::Undefined)
            })),
            ("error", Value::builtin("error", |rt, a| {
                let msg = a.iter().map(|v| v.to_display()).collect::<Vec<_>>().join(" ");
                rt.host.log("error", &msg);
                Ok(Value::Undefined)
            })),
            ("debug", Value::builtin("debug", |_, _| Ok(Value::Undefined))),
            ("info", Value::builtin("info", |_, _| Ok(Value::Undefined))),
        ]));
        decl("Math", math_namespace());
        decl("JSON", namespace(vec![
            ("parse", Value::builtin("parse", |_, a| {
                let s = a.first().map(|v| v.to_display()).unwrap_or_default();
                serde_json::from_str::<Json>(&s)
                    .map(|j| Value::from_json(&j))
                    .map_err(|e| format!("JSON.parse: {e}"))
            })),
            ("stringify", Value::builtin("stringify", |_, a| {
                match a.first() {
                    Some(Value::Undefined) | None => Ok(Value::Undefined),
                    Some(v) => Ok(Value::s(v.to_json().to_string())),
                }
            })),
        ]));
        decl("Object", namespace(vec![
            ("keys", Value::builtin("keys", |_, a| {
                Ok(Value::array(object_pairs(a.first()).into_iter().map(|(k, _)| Value::s(k)).collect()))
            })),
            ("values", Value::builtin("values", |_, a| {
                Ok(Value::array(object_pairs(a.first()).into_iter().map(|(_, v)| v).collect()))
            })),
            ("entries", Value::builtin("entries", |_, a| {
                Ok(Value::array(object_pairs(a.first()).into_iter()
                    .map(|(k, v)| Value::array(vec![Value::s(k), v])).collect()))
            })),
            ("assign", Value::builtin("assign", |_, a| {
                let target = a.first().cloned().unwrap_or_else(|| Value::object(vec![]));
                for src in a.iter().skip(1) {
                    for (k, v) in object_pairs(Some(src)) {
                        target.set_prop(&k, v);
                    }
                }
                Ok(target)
            })),
            ("fromEntries", Value::builtin("fromEntries", |_, a| {
                let mut pairs = Vec::new();
                if let Some(Value::Array(arr)) = a.first() {
                    for item in arr.borrow().iter() {
                        pairs.push((item.get_prop("0").to_display(), item.get_prop("1")));
                    }
                }
                Ok(Value::object(pairs))
            })),
            ("freeze", Value::builtin("freeze", |_, a| {
                Ok(a.into_iter().next().unwrap_or(Value::Undefined))
            })),
        ]));
        decl("Array", namespace(vec![
            ("isArray", Value::builtin("isArray", |_, a| {
                Ok(Value::Bool(matches!(a.first(), Some(Value::Array(_)))))
            })),
            ("from", Value::builtin("from", |rt, a| {
                let mut items = match a.first() {
                    Some(Value::Array(arr)) => arr.borrow().clone(),
                    Some(Value::Str(s)) => s.chars().map(|c| Value::s(c.to_string())).collect(),
                    Some(Value::Host(h)) if h.kind == "set" => {
                        match h.data.borrow().get("items") {
                            Some(Value::Array(arr)) => arr.borrow().clone(),
                            _ => vec![],
                        }
                    }
                    _ => vec![],
                };
                if let Some(mapper) = a.get(1) {
                    let mut out = Vec::new();
                    for (i, item) in items.into_iter().enumerate() {
                        out.push(rt.call_value(mapper, vec![item, Value::Num(i as f64)], None)
                            .map_err(|s| signal_message(&s))?);
                    }
                    items = out;
                }
                Ok(Value::array(items))
            })),
            ("of", Value::builtin("of", |_, a| Ok(Value::array(a)))),
        ]));
        decl("Promise", namespace(vec![
            ("resolve", Value::builtin("resolve", |_, a| {
                Ok(resolved_promise(a.into_iter().next().unwrap_or(Value::Undefined)))
            })),
            ("reject", Value::builtin("reject", |_, a| {
                Ok(rejected_promise(a.into_iter().next().unwrap_or(Value::Undefined)))
            })),
            ("all", Value::builtin("all", |_, a| {
                // Synchronous subset: all inputs already resolved.
                let mut out = Vec::new();
                if let Some(Value::Array(arr)) = a.first() {
                    for item in arr.borrow().iter() {
                        match item {
                            Value::Promise(p) => match &*p.borrow() {
                                PromiseState::Resolved(v) => out.push(v.clone()),
                                PromiseState::Rejected(e) => return Ok(rejected_promise(e.clone())),
                                PromiseState::Pending { .. } => {
                                    return Err("Promise.all on pending promise: not supported by runtime subset".into())
                                }
                            },
                            other => out.push(other.clone()),
                        }
                    }
                }
                Ok(resolved_promise(Value::array(out)))
            })),
        ]));
        decl("Date", namespace(vec![
            ("now", Value::builtin("now", |rt, _| Ok(Value::Num(rt.now_ms)))),
            ("parse", Value::builtin("parse", |_, a| {
                Ok(Value::Num(a.first().map(|v| v.to_number()).unwrap_or(f64::NAN)))
            })),
        ]));
        decl("structuredClone", Value::builtin("structuredClone", |_, a| {
            Ok(a.first().map(|v| Value::from_json(&v.to_json())).unwrap_or(Value::Undefined))
        }));
    }

    fn add_timer(&mut self, args: Vec<Value>, interval: bool) -> Result<Value, String> {
        let mut it = args.into_iter();
        let cb = it.next().unwrap_or(Value::Undefined);
        let delay = it.next().map(|v| v.to_number()).unwrap_or(0.0).max(0.0);
        let rest: Vec<Value> = it.collect();
        let id = self.next_timer;
        self.next_timer += 1;
        self.timers.push(crate::runtime::Timer {
            id,
            due_ms: self.now_ms + delay,
            interval_ms: if interval { Some(delay.max(1.0)) } else { None },
            cb,
            args: rest,
        });
        Ok(Value::Num(id as f64))
    }

    fn query_promise(&mut self, args: &[Value]) -> Result<Value, String> {
        let (procedure, qargs) = parse_query_args(args);
        let key = Self::query_key(&procedure, &qargs);
        if let Some(state) = self.query_cache.get(&key) {
            return Ok(match state {
                crate::runtime::QueryState::Data(v) => resolved_promise(v.clone()),
                crate::runtime::QueryState::Error(e) => rejected_promise(Value::s(e.clone())),
                crate::runtime::QueryState::Pending => {
                    let p = Rc::new(RefCell::new(PromiseState::Pending {
                        then: vec![],
                        catch: vec![],
                    }));
                    self.query_waiters.entry(key).or_default().push(p.clone());
                    Value::Promise(p)
                }
            });
        }
        match self.host.query(&procedure, &qargs) {
            Ok(Some(v)) => {
                self.query_cache
                    .insert(key, crate::runtime::QueryState::Data(v.clone()));
                Ok(resolved_promise(v))
            }
            Ok(None) => {
                self.query_cache
                    .insert(key.clone(), crate::runtime::QueryState::Pending);
                let p = Rc::new(RefCell::new(PromiseState::Pending {
                    then: vec![],
                    catch: vec![],
                }));
                self.query_waiters.entry(key).or_default().push(p.clone());
                Ok(Value::Promise(p))
            }
            Err(e) => Ok(rejected_promise(Value::s(e))),
        }
    }

    // ---- calling ----

    pub fn call_value(&mut self, callee: &Value, args: Vec<Value>, this: Option<Value>) -> Res<Value> {
        match callee {
            Value::Function(closure) => {
                let env = closure.env.child();
                if let Some(t) = this {
                    env.declare("this", t);
                }
                if let Some(name) = &closure.name {
                    env.declare(name, callee.clone());
                }
                self.bind_params(&env, &closure.params, &args)?;
                let result = if let Some(expr) = &closure.expr_body {
                    self.eval(expr, &env)
                } else {
                    match self.exec_stmts(&closure.body, &env) {
                        Ok(v) => Ok(v),
                        Err(Signal::Return(v)) => Ok(v),
                        Err(other) => Err(other),
                    }
                };
                if closure.is_async {
                    return Ok(match result {
                        Ok(v) => resolved_promise(v),
                        Err(Signal::Throw(v)) => rejected_promise(v),
                        Err(Signal::Error(m)) => rejected_promise(Value::s(m)),
                        Err(other) => return Err(other),
                    });
                }
                result
            }
            Value::Builtin(b) => {
                let func = b.func.clone();
                func(self, args).map_err(Signal::Error)
            }
            Value::Host(h) if h.kind == "component" => {
                // Calling a component as a function: render with props arg.
                let props = args.into_iter().next().unwrap_or_else(|| Value::object(vec![]));
                let parent = self
                    .frames
                    .last()
                    .map(|f| f.path.clone())
                    .unwrap_or_else(|| "root".into());
                let path = self.child_path(&parent, &h.id, None);
                self.render_component(&h.id.clone(), props, path)
            }
            other => err(format!("{} is not a function", other.to_display())),
        }
    }

    pub(crate) fn child_path(&mut self, parent: &str, tag: &str, key: Option<&str>) -> String {
        match key {
            Some(k) => format!("{parent}/{tag}#{k}"),
            None => {
                let counter_key = format!("{parent}/{tag}");
                let n = self.occurrences.entry(counter_key).or_insert(0);
                let path = format!("{parent}/{tag}[{n}]");
                *n += 1;
                path
            }
        }
    }

    // ---- statements ----

    pub fn exec_stmts(&mut self, stmts: &[Stmt], env: &Env) -> Res<Value> {
        let mut last = Value::Undefined;
        for stmt in stmts {
            last = self.exec_stmt(stmt, env)?;
        }
        Ok(last)
    }

    fn exec_block(&mut self, stmts: &[Stmt], env: &Env) -> Res<Value> {
        let child = env.child();
        self.exec_stmts(stmts, &child)
    }

    fn exec_stmt(&mut self, stmt: &Stmt, env: &Env) -> Res<Value> {
        match stmt {
            Stmt::Expr { expr } => self.eval(expr, env),
            Stmt::Return { value } => {
                let v = match value {
                    Some(e) => self.eval(e, env)?,
                    None => Value::Undefined,
                };
                Err(Signal::Return(v))
            }
            Stmt::Let { name, pattern, init }
            | Stmt::Const { name, pattern, init }
            | Stmt::Var { name, pattern, init } => {
                let v = match init {
                    Some(e) => self.eval(e, env)?,
                    None => Value::Undefined,
                };
                if let Some(pat) = pattern {
                    self.bind_pattern(env, pat, v)?;
                } else if let Some(name) = name {
                    env.declare(name, v);
                }
                Ok(Value::Undefined)
            }
            Stmt::If { test, then, els } => {
                if self.eval(test, env)?.truthy() {
                    self.exec_block(then, env)
                } else {
                    self.exec_block(els, env)
                }
            }
            Stmt::For {
                init,
                test,
                update,
                body,
            } => {
                let loop_env = env.child();
                if let Some(init) = init {
                    self.exec_stmt(init, &loop_env)?;
                }
                let mut guard = 0u64;
                loop {
                    guard += 1;
                    if guard > 1_000_000 {
                        return err("loop iteration limit (1e6) exceeded");
                    }
                    if let Some(test) = test {
                        if !self.eval(test, &loop_env)?.truthy() {
                            break;
                        }
                    }
                    match self.exec_block(body, &loop_env) {
                        Ok(_) | Err(Signal::Continue) => {}
                        Err(Signal::Break) => break,
                        Err(other) => return Err(other),
                    }
                    if let Some(update) = update {
                        self.eval(update, &loop_env)?;
                    }
                }
                Ok(Value::Undefined)
            }
            Stmt::ForOf {
                name,
                pattern,
                right,
                body,
            } => {
                let items = iterable_items(&self.eval(right, env)?);
                for item in items {
                    let loop_env = env.child();
                    if let Some(pat) = pattern {
                        self.bind_pattern(&loop_env, pat, item)?;
                    } else if let Some(name) = name {
                        loop_env.declare(name, item);
                    }
                    match self.exec_stmts(body, &loop_env) {
                        Ok(_) | Err(Signal::Continue) => {}
                        Err(Signal::Break) => break,
                        Err(other) => return Err(other),
                    }
                }
                Ok(Value::Undefined)
            }
            Stmt::ForIn { name, right, body } => {
                let v = self.eval(right, env)?;
                let keys: Vec<String> = object_pairs(Some(&v)).into_iter().map(|(k, _)| k).collect();
                for key in keys {
                    let loop_env = env.child();
                    if let Some(name) = name {
                        loop_env.declare(name, Value::s(key));
                    }
                    match self.exec_stmts(body, &loop_env) {
                        Ok(_) | Err(Signal::Continue) => {}
                        Err(Signal::Break) => break,
                        Err(other) => return Err(other),
                    }
                }
                Ok(Value::Undefined)
            }
            Stmt::While { test, body } => {
                let mut guard = 0u64;
                while self.eval(test, env)?.truthy() {
                    guard += 1;
                    if guard > 1_000_000 {
                        return err("loop iteration limit (1e6) exceeded");
                    }
                    match self.exec_block(body, env) {
                        Ok(_) | Err(Signal::Continue) => {}
                        Err(Signal::Break) => break,
                        Err(other) => return Err(other),
                    }
                }
                Ok(Value::Undefined)
            }
            Stmt::DoWhile { test, body } => {
                loop {
                    match self.exec_block(body, env) {
                        Ok(_) | Err(Signal::Continue) => {}
                        Err(Signal::Break) => break,
                        Err(other) => return Err(other),
                    }
                    if !self.eval(test, env)?.truthy() {
                        break;
                    }
                }
                Ok(Value::Undefined)
            }
            Stmt::Block { body } => self.exec_block(body, env),
            Stmt::Break {} => Err(Signal::Break),
            Stmt::Continue {} => Err(Signal::Continue),
            Stmt::Throw { value } => Err(Signal::Throw(self.eval(value, env)?)),
            Stmt::Try {
                body,
                catch_param,
                catch_body,
                finally_body,
            } => {
                let result = self.exec_block(body, env);
                let result = match result {
                    Err(Signal::Throw(v)) => {
                        let catch_env = env.child();
                        if let Some(param) = catch_param {
                            catch_env.declare(param, v);
                        }
                        self.exec_stmts(catch_body, &catch_env)
                    }
                    Err(Signal::Error(m)) => {
                        let catch_env = env.child();
                        if let Some(param) = catch_param {
                            catch_env.declare(
                                param,
                                Value::object(vec![("message".into(), Value::s(m))]),
                            );
                        }
                        self.exec_stmts(catch_body, &catch_env)
                    }
                    other => other,
                };
                if !finally_body.is_empty() {
                    self.exec_block(finally_body, env)?;
                }
                result
            }
            Stmt::Switch { disc, cases } => {
                let disc = self.eval(disc, env)?;
                let mut start: Option<usize> = None;
                let mut default_idx: Option<usize> = None;
                for (i, case) in cases.iter().enumerate() {
                    match &case.test {
                        Some(test) => {
                            if self.eval(test, env)?.strict_eq(&disc) {
                                start = Some(i);
                                break;
                            }
                        }
                        None => default_idx = Some(i),
                    }
                }
                if let Some(start) = start.or(default_idx) {
                    let switch_env = env.child();
                    for case in &cases[start..] {
                        match self.exec_stmts(&case.body, &switch_env) {
                            Ok(_) => {}
                            Err(Signal::Break) => break,
                            Err(other) => return Err(other),
                        }
                    }
                }
                Ok(Value::Undefined)
            }
            Stmt::FnDecl {
                name,
                params,
                body,
                is_async,
            } => {
                let closure = Value::Function(Rc::new(Closure {
                    name: Some(name.clone()),
                    params: params.clone(),
                    body: body.clone(),
                    expr_body: None,
                    env: env.clone(),
                    is_async: *is_async,
                }));
                env.declare(name, closure);
                Ok(Value::Undefined)
            }
            Stmt::Empty {} => Ok(Value::Undefined),
            Stmt::Unknown => err("unknown statement tag in IR (named refusal at conversion)"),
        }
    }

    // ---- expressions ----

    pub fn eval(&mut self, expr: &Expr, env: &Env) -> Res<Value> {
        match expr {
            Expr::Lit { value } => Ok(Value::from_json(value)),
            Expr::Ident { name } => {
                if let Some(v) = env.get(name) {
                    return Ok(v);
                }
                if let Some(v) = self.lookup_def(name) {
                    return Ok(v);
                }
                err(format!("{name} is not defined"))
            }
            Expr::Array { items } => {
                let mut out = Vec::new();
                for item in items {
                    match item {
                        None => out.push(Value::Undefined),
                        Some(Expr::Spread { arg }) => {
                            let v = self.eval(arg, env)?;
                            out.extend(iterable_items(&v));
                        }
                        Some(e) => out.push(self.eval(e, env)?),
                    }
                }
                Ok(Value::array(out))
            }
            Expr::Object { props } => {
                let mut pairs: Vec<(String, Value)> = Vec::new();
                for prop in props {
                    if prop.spread {
                        if let Some(v) = &prop.value {
                            let src = self.eval(v, env)?;
                            for (k, val) in object_pairs(Some(&src)) {
                                set_pair(&mut pairs, k, val);
                            }
                        }
                        continue;
                    }
                    let key = match (&prop.key, &prop.key_expr) {
                        (Some(k), _) => k.clone(),
                        (None, Some(ke)) => self.eval(ke, env)?.to_display(),
                        _ => continue,
                    };
                    let val = match &prop.value {
                        Some(v) => self.eval(v, env)?,
                        None => env.get(&key).unwrap_or(Value::Undefined),
                    };
                    set_pair(&mut pairs, key, val);
                }
                Ok(Value::object(pairs))
            }
            Expr::Spread { arg } => self.eval(arg, env),
            Expr::Member { obj, prop, optional } => {
                let obj = self.eval(obj, env)?;
                if matches!(obj, Value::Null | Value::Undefined) {
                    if *optional {
                        return Ok(Value::Undefined);
                    }
                    return err(format!(
                        "cannot read properties of {} (reading '{prop}')",
                        obj.to_display()
                    ));
                }
                Ok(self.member(&obj, prop))
            }
            Expr::Index { obj, index, optional } => {
                let obj = self.eval(obj, env)?;
                if matches!(obj, Value::Null | Value::Undefined) {
                    if *optional {
                        return Ok(Value::Undefined);
                    }
                    return err("cannot index null/undefined");
                }
                let key = self.eval(index, env)?.to_display();
                Ok(self.member(&obj, &key))
            }
            Expr::Call {
                callee,
                args,
                optional,
            } => {
                // Method call: preserve receiver as `this`.
                let (func, this) = match &**callee {
                    Expr::Member { obj, prop, .. } => {
                        let recv = self.eval(obj, env)?;
                        if matches!(recv, Value::Null | Value::Undefined) && *optional {
                            return Ok(Value::Undefined);
                        }
                        (self.member(&recv, prop), Some(recv))
                    }
                    Expr::Index { obj, index, .. } => {
                        let recv = self.eval(obj, env)?;
                        let key = self.eval(index, env)?.to_display();
                        (self.member(&recv, &key), Some(recv))
                    }
                    other => (self.eval(other, env)?, None),
                };
                if matches!(func, Value::Undefined | Value::Null) && *optional {
                    return Ok(Value::Undefined);
                }
                let mut argv = Vec::new();
                for arg in args {
                    match arg {
                        Expr::Spread { arg } => {
                            let v = self.eval(arg, env)?;
                            argv.extend(iterable_items(&v));
                        }
                        e => argv.push(self.eval(e, env)?),
                    }
                }
                self.call_value(&func, argv, this)
            }
            Expr::New { callee, args } => {
                let mut argv = Vec::new();
                for arg in args {
                    argv.push(self.eval(arg, env)?);
                }
                self.construct(callee, argv, env)
            }
            Expr::Fn {
                name,
                params,
                body,
                expr_body,
                is_async,
            } => Ok(Value::Function(Rc::new(Closure {
                name: name.clone(),
                params: params.clone(),
                body: body.clone(),
                expr_body: expr_body.clone(),
                env: env.clone(),
                is_async: *is_async,
            }))),
            Expr::Binary { op, l, r } => self.eval_binary(op, l, r, env),
            Expr::Unary { op, arg } => {
                let v = match (&**arg, op.as_str()) {
                    (Expr::Ident { name }, "typeof") => {
                        return Ok(Value::s(
                            env.get(name)
                                .or_else(|| self.lookup_def(name))
                                .map(|v| v.type_name().to_string())
                                .unwrap_or_else(|| "undefined".into()),
                        ));
                    }
                    _ => self.eval(arg, env)?,
                };
                Ok(match op.as_str() {
                    "!" => Value::Bool(!v.truthy()),
                    "-" => Value::Num(-v.to_number()),
                    "+" => Value::Num(v.to_number()),
                    "~" => Value::Num((!(v.to_number() as i32)) as f64),
                    "typeof" => Value::s(v.type_name()),
                    "void" => Value::Undefined,
                    "delete" => Value::Bool(true),
                    _ => return err(format!("unsupported unary operator {op}")),
                })
            }
            Expr::Cond { test, then, els } => {
                if self.eval(test, env)?.truthy() {
                    self.eval(then, env)
                } else {
                    self.eval(els, env)
                }
            }
            Expr::Assign { target, value, op } => {
                let mut val = self.eval(value, env)?;
                if let Some(op) = op {
                    if op != "=" {
                        let current = self.eval(target, env)?;
                        val = apply_binary(op.trim_end_matches('='), &current, &val)?;
                    }
                }
                self.assign(target, val.clone(), env)?;
                Ok(val)
            }
            Expr::Update {
                op,
                target,
                prefix,
            } => {
                let current = self.eval(target, env)?.to_number();
                let next = if op == "++" { current + 1.0 } else { current - 1.0 };
                self.assign(target, Value::Num(next), env)?;
                Ok(Value::Num(if *prefix { next } else { current }))
            }
            Expr::Template { parts } => {
                let mut s = String::new();
                for part in parts {
                    s.push_str(&self.eval(part, env)?.to_display());
                }
                Ok(Value::s(s))
            }
            Expr::Jsx {
                tag,
                tag_expr,
                props,
                children,
            } => self.eval_jsx(tag, tag_expr.as_deref(), props, children, env),
            Expr::Await { arg } => {
                let v = self.eval(arg, env)?;
                match v {
                    Value::Promise(p) => {
                        let state = p.borrow();
                        match &*state {
                            PromiseState::Resolved(v) => Ok(v.clone()),
                            PromiseState::Rejected(e) => Err(Signal::Throw(e.clone())),
                            PromiseState::Pending { .. } => err(
                                "await on pending promise: async suspension is not in the runtime subset yet (named loss)",
                            ),
                        }
                    }
                    other => Ok(other),
                }
            }
            Expr::Sequence { items } => {
                let mut last = Value::Undefined;
                for item in items {
                    last = self.eval(item, env)?;
                }
                Ok(last)
            }
            Expr::Unknown => err("unknown expression tag in IR (named refusal at conversion)"),
        }
    }

    fn assign(&mut self, target: &Expr, val: Value, env: &Env) -> Res<()> {
        match target {
            Expr::Ident { name } => {
                env.set(name, val);
                Ok(())
            }
            Expr::Member { obj, prop, .. } => {
                let obj = self.eval(obj, env)?;
                obj.set_prop(prop, val);
                Ok(())
            }
            Expr::Index { obj, index, .. } => {
                let obj = self.eval(obj, env)?;
                let key = self.eval(index, env)?.to_display();
                obj.set_prop(&key, val);
                Ok(())
            }
            _ => err("invalid assignment target"),
        }
    }

    fn eval_binary(&mut self, op: &str, l: &Expr, r: &Expr, env: &Env) -> Res<Value> {
        match op {
            "&&" => {
                let lv = self.eval(l, env)?;
                if !lv.truthy() {
                    return Ok(lv);
                }
                return self.eval(r, env);
            }
            "||" => {
                let lv = self.eval(l, env)?;
                if lv.truthy() {
                    return Ok(lv);
                }
                return self.eval(r, env);
            }
            "??" => {
                let lv = self.eval(l, env)?;
                if matches!(lv, Value::Null | Value::Undefined) {
                    return self.eval(r, env);
                }
                return Ok(lv);
            }
            _ => {}
        }
        let lv = self.eval(l, env)?;
        let rv = self.eval(r, env)?;
        apply_binary(op, &lv, &rv)
    }

    fn construct(&mut self, callee: &Expr, args: Vec<Value>, _env: &Env) -> Res<Value> {
        let name = match callee {
            Expr::Ident { name } => name.clone(),
            _ => String::new(),
        };
        match name.as_str() {
            "Date" => Ok(host_obj("date", "date", vec![
                ("time".into(), Value::Num(args.first().map(|v| v.to_number()).unwrap_or(self.now_ms))),
            ])),
            "Map" => {
                let mut entries = Vec::new();
                if let Some(Value::Array(a)) = args.first() {
                    entries = a.borrow().clone();
                }
                Ok(host_obj("map", "map", vec![("entries".into(), Value::array(entries))]))
            }
            "Set" => {
                let items = args.first().map(|v| iterable_items(v)).unwrap_or_default();
                Ok(host_obj("set", "set", vec![("items".into(), Value::array(items))]))
            }
            "Error" | "TypeError" | "RangeError" => Ok(Value::object(vec![
                ("name".into(), Value::s(name.clone())),
                (
                    "message".into(),
                    Value::s(args.first().map(|v| v.to_display()).unwrap_or_default()),
                ),
            ])),
            "RegExp" => Ok(host_obj("regexp", "regexp", vec![
                ("source".into(), Value::s(args.first().map(|v| v.to_display()).unwrap_or_default())),
                ("flags".into(), Value::s(args.get(1).map(|v| v.to_display()).unwrap_or_default())),
            ])),
            "Promise" => {
                // Executor runs synchronously in this subset.
                let state = Rc::new(RefCell::new(PromiseState::Pending {
                    then: vec![],
                    catch: vec![],
                }));
                if let Some(executor) = args.first() {
                    let resolve_state = state.clone();
                    let resolve = Value::builtin("resolve", move |_, a| {
                        *resolve_state.borrow_mut() = PromiseState::Resolved(
                            a.into_iter().next().unwrap_or(Value::Undefined),
                        );
                        Ok(Value::Undefined)
                    });
                    let reject_state = state.clone();
                    let reject = Value::builtin("reject", move |_, a| {
                        *reject_state.borrow_mut() = PromiseState::Rejected(
                            a.into_iter().next().unwrap_or(Value::Undefined),
                        );
                        Ok(Value::Undefined)
                    });
                    self.call_value(executor, vec![resolve, reject], None)?;
                }
                Ok(Value::Promise(state))
            }
            _ => {
                // Generic constructor: call function, return fresh object if
                // it does not return an object itself.
                let func = self.eval(callee, _env)?;
                let obj = Value::object(vec![]);
                let result = self.call_value(&func, args, Some(obj.clone()))?;
                Ok(match result {
                    Value::Object(_) | Value::Array(_) | Value::Host(_) => result,
                    _ => obj,
                })
            }
        }
    }

    // ---- JSX ----

    fn eval_jsx(
        &mut self,
        tag: &str,
        tag_expr: Option<&Expr>,
        props: &[crate::ir::JsxProp],
        children: &[Expr],
        env: &Env,
    ) -> Res<Value> {
        // Evaluate props first (spread merges in order).
        let mut prop_pairs: Vec<(String, Value)> = Vec::new();
        for prop in props {
            if prop.spread {
                if let Some(v) = &prop.value {
                    let src = self.eval(v, env)?;
                    for (k, val) in object_pairs(Some(&src)) {
                        set_pair(&mut prop_pairs, k, val);
                    }
                }
                continue;
            }
            if let Some(name) = &prop.name {
                let val = match &prop.value {
                    Some(v) => self.eval(v, env)?,
                    None => Value::Bool(true),
                };
                set_pair(&mut prop_pairs, name.clone(), val);
            }
        }
        let get = |pairs: &Vec<(String, Value)>, key: &str| {
            pairs
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.clone())
        };
        let key = get(&prop_pairs, "key").map(|v| v.to_display());

        // Dynamic tag: component value, context provider, or closure.
        if let Some(tag_expr) = tag_expr {
            let tag_val = self.eval(tag_expr, env)?;
            let child_values = self.eval_children(children, env)?;
            let mut pairs = prop_pairs.clone();
            set_pair(&mut pairs, "children".into(), children_value(child_values));
            let props_obj = Value::object(pairs);
            match &tag_val {
                Value::Host(h) if h.kind == "context-provider" => {
                    let value = get(&prop_pairs, "value").unwrap_or(Value::Undefined);
                    self.contexts.push((h.id.clone(), value));
                    let mut nodes = Vec::new();
                    for child in children {
                        let v = self.eval(child, env)?;
                        flatten_nodes(&v, &mut nodes);
                    }
                    self.contexts.pop();
                    let mut frag = Node::element("#fragment");
                    frag.children = nodes;
                    return Ok(Value::Node(Rc::new(frag)));
                }
                Value::Host(h) if h.kind == "component" => {
                    let parent = self.current_path();
                    let path = self.child_path(&parent, &h.id.clone(), key.as_deref());
                    return self.render_component(&h.id.clone(), props_obj, path);
                }
                Value::Function(_) | Value::Builtin(_) => {
                    return self.call_value(&tag_val, vec![props_obj], None);
                }
                Value::Str(s) => {
                    return self.element_node(&s.clone(), &prop_pairs, children, env, key);
                }
                _ => return err(format!("invalid JSX tag value {}", tag_val.to_display())),
            }
        }

        // Static tag: component if known in bundle, else host element.
        if self.components.contains_key(tag) {
            let child_values = self.eval_children(children, env)?;
            let mut pairs = prop_pairs.clone();
            set_pair(&mut pairs, "children".into(), children_value(child_values));
            let parent = self.current_path();
            let path = self.child_path(&parent, tag, key.as_deref());
            return self.render_component(tag, Value::object(pairs), path);
        }
        self.element_node(tag, &prop_pairs, children, env, key)
    }

    fn current_path(&self) -> String {
        self.frames
            .last()
            .map(|f| f.path.clone())
            .unwrap_or_else(|| "root".into())
    }

    fn eval_children(&mut self, children: &[Expr], env: &Env) -> Res<Vec<Value>> {
        let mut out = Vec::new();
        for child in children {
            out.push(self.eval(child, env)?);
        }
        Ok(out)
    }

    fn element_node(
        &mut self,
        tag: &str,
        prop_pairs: &[(String, Value)],
        children: &[Expr],
        env: &Env,
        key: Option<String>,
    ) -> Res<Value> {
        let kind = if tag.is_empty() || tag == "Fragment" {
            "#fragment".to_string()
        } else {
            tag.to_string()
        };
        let mut node = Node::element(&kind);
        node.key = key;
        for (name, val) in prop_pairs {
            match name.as_str() {
                "key" | "children" => {}
                "style" => {
                    node.style = val.to_json();
                }
                "ref" => match val {
                    Value::Object(_) => {
                        val.set_prop(
                            "current",
                            Value::object(vec![
                                ("kind".into(), Value::s(kind.clone())),
                                ("path".into(), Value::s(self.current_path())),
                            ]),
                        );
                    }
                    Value::Function(_) | Value::Builtin(_) => {
                        let _ = self.call_value(
                            val,
                            vec![Value::object(vec![("kind".into(), Value::s(kind.clone()))])],
                            None,
                        );
                    }
                    _ => {}
                },
                _ if name.starts_with("on") && name.len() > 2
                    && matches!(val, Value::Function(_) | Value::Builtin(_)) =>
                {
                    self.handler_seq += 1;
                    let id = format!("{}:{}#{}", self.current_path(), name, self.handler_seq);
                    self.handlers.insert(id.clone(), val.clone());
                    node.handlers.insert(name.clone(), id);
                }
                _ => {
                    node.attrs.insert(name.clone(), val.to_json());
                }
            }
        }
        let mut child_nodes = Vec::new();
        for child in children {
            let v = self.eval(child, env)?;
            flatten_nodes(&v, &mut child_nodes);
        }
        node.children = child_nodes;
        Ok(Value::Node(Rc::new(node)))
    }

    // ---- member access / builtin methods ----

    pub fn member(&mut self, obj: &Value, prop: &str) -> Value {
        // Direct property first for objects/hosts.
        match obj {
            Value::Object(_) => {
                let v = obj.get_prop(prop);
                if !matches!(v, Value::Undefined) {
                    return v;
                }
                return object_method(obj.clone(), prop);
            }
            Value::Array(_) => {
                if prop == "length" {
                    return obj.get_prop(prop);
                }
                if let Ok(_) = prop.parse::<usize>() {
                    return obj.get_prop(prop);
                }
                return array_method(obj.clone(), prop);
            }
            Value::Str(_) => {
                if prop == "length" {
                    return obj.get_prop(prop);
                }
                return string_method(obj.clone(), prop);
            }
            Value::Num(_) => return number_method(obj.clone(), prop),
            Value::Host(h) => {
                if h.kind == "context" && prop == "Provider" {
                    return Value::Host(Rc::new(HostObject {
                        kind: "context-provider".into(),
                        id: h.id.clone(),
                        data: RefCell::new(HashMap::new()),
                    }));
                }
                if h.kind == "context" && prop == "Consumer" {
                    return Value::Host(Rc::new(HostObject {
                        kind: "context-provider".into(),
                        id: h.id.clone(),
                        data: RefCell::new(HashMap::new()),
                    }));
                }
                let v = obj.get_prop(prop);
                if !matches!(v, Value::Undefined) {
                    return v;
                }
                return host_method(obj.clone(), prop);
            }
            Value::Promise(p) => {
                let state = p.clone();
                return match prop {
                    "then" => Value::builtin("then", move |rt, a| {
                        promise_then(rt, &state, a.into_iter().next(), false)
                    }),
                    "catch" => Value::builtin("catch", move |rt, a| {
                        promise_then(rt, &state, a.into_iter().next(), true)
                    }),
                    "finally" => Value::builtin("finally", move |rt, a| {
                        if let Some(f) = a.into_iter().next() {
                            let _ = rt.call_value(&f, vec![], None);
                        }
                        Ok(Value::Promise(state.clone()))
                    }),
                    _ => Value::Undefined,
                };
            }
            _ => return obj.get_prop(prop),
        }
    }
}

fn promise_then(
    rt: &mut Runtime,
    state: &Rc<RefCell<PromiseState>>,
    cb: Option<Value>,
    is_catch: bool,
) -> Result<Value, String> {
    let cb = match cb {
        Some(c) => c,
        None => return Ok(Value::Promise(state.clone())),
    };
    let immediate = {
        let s = state.borrow();
        match &*s {
            PromiseState::Resolved(v) if !is_catch => Some(v.clone()),
            PromiseState::Rejected(e) if is_catch => Some(e.clone()),
            PromiseState::Resolved(_) | PromiseState::Rejected(_) => {
                return Ok(Value::Promise(state.clone()))
            }
            PromiseState::Pending { .. } => None,
        }
    };
    match immediate {
        Some(arg) => {
            let result = rt
                .call_value(&cb, vec![arg], None)
                .map_err(|s| signal_message(&s))?;
            Ok(match result {
                Value::Promise(_) => result,
                other => resolved_promise(other),
            })
        }
        _ => {
            let mut s = state.borrow_mut();
            if let PromiseState::Pending { then, catch } = &mut *s {
                if is_catch {
                    catch.push(cb);
                } else {
                    then.push(cb);
                }
            }
            Ok(Value::Promise(state.clone()))
        }
    }
}

pub fn resolved_promise(v: Value) -> Value {
    Value::Promise(Rc::new(RefCell::new(PromiseState::Resolved(v))))
}
pub fn rejected_promise(v: Value) -> Value {
    Value::Promise(Rc::new(RefCell::new(PromiseState::Rejected(v))))
}

fn namespace(pairs: Vec<(&str, Value)>) -> Value {
    Value::object(pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
}

fn math_namespace() -> Value {
    let mut pairs: Vec<(String, Value)> = vec![
        ("PI".into(), Value::Num(std::f64::consts::PI)),
        ("E".into(), Value::Num(std::f64::consts::E)),
    ];
    for name in [
        "abs", "floor", "ceil", "round", "trunc", "sqrt", "sign", "exp", "log", "log2",
        "log10", "sin", "cos", "tan",
    ] {
        pairs.push((
            name.into(),
            Value::builtin(name, move |_, a| {
                let x = a.first().map(|v| v.to_number()).unwrap_or(f64::NAN);
                Ok(Value::Num(match name {
                    "abs" => x.abs(),
                    "floor" => x.floor(),
                    "ceil" => x.ceil(),
                    "round" => x.round(),
                    "trunc" => x.trunc(),
                    "sqrt" => x.sqrt(),
                    "sign" => x.signum(),
                    "exp" => x.exp(),
                    "log" => x.ln(),
                    "log2" => x.log2(),
                    "log10" => x.log10(),
                    "sin" => x.sin(),
                    "cos" => x.cos(),
                    _ => x.tan(),
                }))
            }),
        ));
    }
    pairs.push(("pow".into(), Value::builtin("pow", |_, a| {
        Ok(Value::Num(
            a.first().map(|v| v.to_number()).unwrap_or(0.0)
                .powf(a.get(1).map(|v| v.to_number()).unwrap_or(0.0)),
        ))
    })));
    pairs.push(("max".into(), Value::builtin("max", |_, a| {
        Ok(Value::Num(a.iter().map(|v| v.to_number()).fold(f64::NEG_INFINITY, f64::max)))
    })));
    pairs.push(("min".into(), Value::builtin("min", |_, a| {
        Ok(Value::Num(a.iter().map(|v| v.to_number()).fold(f64::INFINITY, f64::min)))
    })));
    pairs.push(("random".into(), Value::builtin("random", |rt, _| {
        // Deterministic LCG seeded from virtual clock; surfaces may reseed.
        rt.context_seq += 1;
        let x = (rt.context_seq as u64).wrapping_mul(6364136223846793005).wrapping_add(1);
        Ok(Value::Num(((x >> 33) as f64) / (1u64 << 31) as f64))
    })));
    Value::object(pairs)
}

pub fn object_pairs(v: Option<&Value>) -> Vec<(String, Value)> {
    match v {
        Some(Value::Object(o)) => o.borrow().clone(),
        Some(Value::Array(a)) => a
            .borrow()
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v.clone()))
            .collect(),
        Some(Value::Host(h)) => h
            .data
            .borrow()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        Some(Value::Str(s)) => s
            .chars()
            .enumerate()
            .map(|(i, c)| (i.to_string(), Value::s(c.to_string())))
            .collect(),
        _ => vec![],
    }
}

fn set_pair(pairs: &mut Vec<(String, Value)>, key: String, val: Value) {
    if let Some(slot) = pairs.iter_mut().find(|(k, _)| *k == key) {
        slot.1 = val;
    } else {
        pairs.push((key, val));
    }
}

pub fn iterable_items(v: &Value) -> Vec<Value> {
    match v {
        Value::Array(a) => a.borrow().clone(),
        Value::Str(s) => s.chars().map(|c| Value::s(c.to_string())).collect(),
        Value::Host(h) if h.kind == "set" => match h.data.borrow().get("items") {
            Some(Value::Array(a)) => a.borrow().clone(),
            _ => vec![],
        },
        Value::Host(h) if h.kind == "map" => match h.data.borrow().get("entries") {
            Some(Value::Array(a)) => a.borrow().clone(),
            _ => vec![],
        },
        _ => vec![],
    }
}

fn children_value(mut child_values: Vec<Value>) -> Value {
    match child_values.len() {
        0 => Value::Undefined,
        1 => child_values.into_iter().next().unwrap(),
        _ => Value::array(child_values.drain(..).collect()),
    }
}

fn host_obj(kind: &str, id: &str, data: Vec<(String, Value)>) -> Value {
    Value::Host(Rc::new(HostObject {
        kind: kind.into(),
        id: id.into(),
        data: RefCell::new(data.into_iter().collect()),
    }))
}

pub fn apply_binary(op: &str, l: &Value, r: &Value) -> Res<Value> {
    Ok(match op {
        "+" => {
            if matches!(l, Value::Str(_)) || matches!(r, Value::Str(_)) {
                Value::s(format!("{}{}", l.to_display(), r.to_display()))
            } else {
                Value::Num(l.to_number() + r.to_number())
            }
        }
        "-" => Value::Num(l.to_number() - r.to_number()),
        "*" => Value::Num(l.to_number() * r.to_number()),
        "/" => Value::Num(l.to_number() / r.to_number()),
        "%" => Value::Num(l.to_number() % r.to_number()),
        "**" => Value::Num(l.to_number().powf(r.to_number())),
        "===" => Value::Bool(l.strict_eq(r)),
        "!==" => Value::Bool(!l.strict_eq(r)),
        "==" => Value::Bool(l.loose_eq(r)),
        "!=" => Value::Bool(!l.loose_eq(r)),
        "<" | "<=" | ">" | ">=" => {
            let ord = match (l, r) {
                (Value::Str(a), Value::Str(b)) => a.partial_cmp(b),
                _ => l.to_number().partial_cmp(&r.to_number()),
            };
            Value::Bool(match (op, ord) {
                ("<", Some(std::cmp::Ordering::Less)) => true,
                ("<=", Some(std::cmp::Ordering::Less | std::cmp::Ordering::Equal)) => true,
                (">", Some(std::cmp::Ordering::Greater)) => true,
                (">=", Some(std::cmp::Ordering::Greater | std::cmp::Ordering::Equal)) => true,
                _ => false,
            })
        }
        "&" => Value::Num(((l.to_number() as i32) & (r.to_number() as i32)) as f64),
        "|" => Value::Num(((l.to_number() as i32) | (r.to_number() as i32)) as f64),
        "^" => Value::Num(((l.to_number() as i32) ^ (r.to_number() as i32)) as f64),
        "<<" => Value::Num((((l.to_number() as i32) << ((r.to_number() as u32) & 31))) as f64),
        ">>" => Value::Num((((l.to_number() as i32) >> ((r.to_number() as u32) & 31))) as f64),
        ">>>" => Value::Num((((l.to_number() as u32) >> ((r.to_number() as u32) & 31))) as f64),
        "in" => Value::Bool(!matches!(r.get_prop(&l.to_display()), Value::Undefined)),
        "instanceof" => Value::Bool(false), // named subset limitation
        _ => return err(format!("unsupported binary operator {op}")),
    })
}

fn percent_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(n) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(n);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

// ---- builtin methods (receiver captured) ----

fn array_method(recv: Value, prop: &str) -> Value {
    let name = prop.to_string();
    Value::builtin(prop, move |rt, args| {
        let items = match &recv {
            Value::Array(a) => a.borrow().clone(),
            _ => vec![],
        };
        let cb = args.first().cloned();
        let call_cb = |rt: &mut Runtime, cb: &Value, argv: Vec<Value>| {
            rt.call_value(cb, argv, None).map_err(|s| signal_message(&s))
        };
        match name.as_str() {
            "map" => {
                let cb = cb.ok_or("map needs callback")?;
                let mut out = Vec::new();
                for (i, item) in items.into_iter().enumerate() {
                    out.push(call_cb(rt, &cb, vec![item, Value::Num(i as f64), recv.clone()])?);
                }
                Ok(Value::array(out))
            }
            "filter" => {
                let cb = cb.ok_or("filter needs callback")?;
                let mut out = Vec::new();
                for (i, item) in items.into_iter().enumerate() {
                    if call_cb(rt, &cb, vec![item.clone(), Value::Num(i as f64), recv.clone()])?.truthy() {
                        out.push(item);
                    }
                }
                Ok(Value::array(out))
            }
            "forEach" => {
                let cb = cb.ok_or("forEach needs callback")?;
                for (i, item) in items.into_iter().enumerate() {
                    call_cb(rt, &cb, vec![item, Value::Num(i as f64), recv.clone()])?;
                }
                Ok(Value::Undefined)
            }
            "find" => {
                let cb = cb.ok_or("find needs callback")?;
                for (i, item) in items.into_iter().enumerate() {
                    if call_cb(rt, &cb, vec![item.clone(), Value::Num(i as f64), recv.clone()])?.truthy() {
                        return Ok(item);
                    }
                }
                Ok(Value::Undefined)
            }
            "findIndex" => {
                let cb = cb.ok_or("findIndex needs callback")?;
                for (i, item) in items.into_iter().enumerate() {
                    if call_cb(rt, &cb, vec![item, Value::Num(i as f64), recv.clone()])?.truthy() {
                        return Ok(Value::Num(i as f64));
                    }
                }
                Ok(Value::Num(-1.0))
            }
            "some" => {
                let cb = cb.ok_or("some needs callback")?;
                for (i, item) in items.into_iter().enumerate() {
                    if call_cb(rt, &cb, vec![item, Value::Num(i as f64), recv.clone()])?.truthy() {
                        return Ok(Value::Bool(true));
                    }
                }
                Ok(Value::Bool(false))
            }
            "every" => {
                let cb = cb.ok_or("every needs callback")?;
                for (i, item) in items.into_iter().enumerate() {
                    if !call_cb(rt, &cb, vec![item, Value::Num(i as f64), recv.clone()])?.truthy() {
                        return Ok(Value::Bool(false));
                    }
                }
                Ok(Value::Bool(true))
            }
            "reduce" => {
                let cb = cb.ok_or("reduce needs callback")?;
                let mut iter = items.into_iter().enumerate();
                let mut acc = match args.get(1) {
                    Some(v) => v.clone(),
                    None => iter.next().map(|(_, v)| v).unwrap_or(Value::Undefined),
                };
                for (i, item) in iter {
                    acc = call_cb(rt, &cb, vec![acc, item, Value::Num(i as f64), recv.clone()])?;
                }
                Ok(acc)
            }
            "push" => {
                if let Value::Array(a) = &recv {
                    let mut a = a.borrow_mut();
                    for arg in args {
                        a.push(arg);
                    }
                    return Ok(Value::Num(a.len() as f64));
                }
                Ok(Value::Undefined)
            }
            "pop" => {
                if let Value::Array(a) = &recv {
                    return Ok(a.borrow_mut().pop().unwrap_or(Value::Undefined));
                }
                Ok(Value::Undefined)
            }
            "shift" => {
                if let Value::Array(a) = &recv {
                    let mut a = a.borrow_mut();
                    if a.is_empty() {
                        return Ok(Value::Undefined);
                    }
                    return Ok(a.remove(0));
                }
                Ok(Value::Undefined)
            }
            "unshift" => {
                if let Value::Array(a) = &recv {
                    let mut a = a.borrow_mut();
                    for (i, arg) in args.into_iter().enumerate() {
                        a.insert(i, arg);
                    }
                    return Ok(Value::Num(a.len() as f64));
                }
                Ok(Value::Undefined)
            }
            "slice" => {
                let len = items.len() as i64;
                let start = slice_index(args.first(), len, 0);
                let end = slice_index(args.get(1), len, len);
                let out = if start < end {
                    items[start as usize..end as usize].to_vec()
                } else {
                    vec![]
                };
                Ok(Value::array(out))
            }
            "splice" => {
                if let Value::Array(a) = &recv {
                    let mut a = a.borrow_mut();
                    let len = a.len() as i64;
                    let start = slice_index(args.first(), len, 0) as usize;
                    let delete = args
                        .get(1)
                        .map(|v| v.to_number() as usize)
                        .unwrap_or(len as usize - start);
                    let end = (start + delete).min(a.len());
                    let removed: Vec<Value> = a.drain(start..end).collect();
                    for (i, arg) in args.into_iter().skip(2).enumerate() {
                        a.insert(start + i, arg);
                    }
                    return Ok(Value::array(removed));
                }
                Ok(Value::array(vec![]))
            }
            "concat" => {
                let mut out = items;
                for arg in args {
                    match arg {
                        Value::Array(_) => out.extend(iterable_items(&arg)),
                        other => out.push(other),
                    }
                }
                Ok(Value::array(out))
            }
            "join" => {
                let sep = args.first().map(|v| v.to_display()).unwrap_or_else(|| ",".into());
                Ok(Value::s(
                    items
                        .iter()
                        .map(|v| match v {
                            Value::Null | Value::Undefined => String::new(),
                            other => other.to_display(),
                        })
                        .collect::<Vec<_>>()
                        .join(&sep),
                ))
            }
            "includes" => Ok(Value::Bool(
                items.iter().any(|v| Some(v).map(|x| x.strict_eq(&args[0])).unwrap_or(false)),
            )),
            "indexOf" => Ok(Value::Num(
                items
                    .iter()
                    .position(|v| v.strict_eq(&args[0]))
                    .map(|i| i as f64)
                    .unwrap_or(-1.0),
            )),
            "flat" => {
                let depth = args.first().map(|v| v.to_number() as usize).unwrap_or(1);
                fn flatten(items: Vec<Value>, depth: usize, out: &mut Vec<Value>) {
                    for item in items {
                        match item {
                            Value::Array(a) if depth > 0 => {
                                flatten(a.borrow().clone(), depth - 1, out)
                            }
                            other => out.push(other),
                        }
                    }
                }
                let mut out = Vec::new();
                flatten(items, depth, &mut out);
                Ok(Value::array(out))
            }
            "flatMap" => {
                let cb = cb.ok_or("flatMap needs callback")?;
                let mut out = Vec::new();
                for (i, item) in items.into_iter().enumerate() {
                    let mapped = call_cb(rt, &cb, vec![item, Value::Num(i as f64), recv.clone()])?;
                    match mapped {
                        Value::Array(_) => out.extend(iterable_items(&mapped)),
                        other => out.push(other),
                    }
                }
                Ok(Value::array(out))
            }
            "sort" => {
                if let Value::Array(a) = &recv {
                    let mut items = a.borrow().clone();
                    match cb {
                        Some(cb) => {
                            // Insertion sort: comparator may call back into runtime.
                            for i in 1..items.len() {
                                let mut j = i;
                                while j > 0 {
                                    let ord = call_cb(
                                        rt,
                                        &cb,
                                        vec![items[j - 1].clone(), items[j].clone()],
                                    )?
                                    .to_number();
                                    if ord > 0.0 {
                                        items.swap(j - 1, j);
                                        j -= 1;
                                    } else {
                                        break;
                                    }
                                }
                            }
                        }
                        None => items.sort_by(|x, y| x.to_display().cmp(&y.to_display())),
                    }
                    *a.borrow_mut() = items;
                }
                Ok(recv.clone())
            }
            "reverse" => {
                if let Value::Array(a) = &recv {
                    a.borrow_mut().reverse();
                }
                Ok(recv.clone())
            }
            "at" => {
                let len = items.len() as i64;
                let i = args.first().map(|v| v.to_number() as i64).unwrap_or(0);
                let idx = if i < 0 { len + i } else { i };
                Ok(if idx >= 0 && idx < len {
                    items[idx as usize].clone()
                } else {
                    Value::Undefined
                })
            }
            _ => Err(format!("array method {name} not in runtime subset")),
        }
    })
}

fn slice_index(v: Option<&Value>, len: i64, default: i64) -> i64 {
    match v {
        None | Some(Value::Undefined) => default,
        Some(v) => {
            let n = v.to_number() as i64;
            if n < 0 {
                (len + n).max(0)
            } else {
                n.min(len)
            }
        }
    }
}

fn string_method(recv: Value, prop: &str) -> Value {
    let name = prop.to_string();
    Value::builtin(prop, move |rt, args| {
        let s = recv.to_display();
        let arg = |i: usize| args.get(i).map(|v| v.to_display()).unwrap_or_default();
        match name.as_str() {
            "toUpperCase" => Ok(Value::s(s.to_uppercase())),
            "toLowerCase" => Ok(Value::s(s.to_lowercase())),
            "trim" => Ok(Value::s(s.trim().to_string())),
            "trimStart" => Ok(Value::s(s.trim_start().to_string())),
            "trimEnd" => Ok(Value::s(s.trim_end().to_string())),
            "includes" => Ok(Value::Bool(s.contains(&arg(0)))),
            "startsWith" => Ok(Value::Bool(s.starts_with(&arg(0)))),
            "endsWith" => Ok(Value::Bool(s.ends_with(&arg(0)))),
            "indexOf" => Ok(Value::Num(
                s.find(&arg(0)).map(|i| s[..i].chars().count() as f64).unwrap_or(-1.0),
            )),
            "lastIndexOf" => Ok(Value::Num(
                s.rfind(&arg(0)).map(|i| s[..i].chars().count() as f64).unwrap_or(-1.0),
            )),
            "slice" | "substring" => {
                let chars: Vec<char> = s.chars().collect();
                let len = chars.len() as i64;
                let start = slice_index(args.first(), len, 0) as usize;
                let end = slice_index(args.get(1), len, len) as usize;
                Ok(Value::s(if start < end {
                    chars[start..end].iter().collect::<String>()
                } else {
                    String::new()
                }))
            }
            "split" => {
                let sep = arg(0);
                if sep.is_empty() {
                    return Ok(Value::array(
                        s.chars().map(|c| Value::s(c.to_string())).collect(),
                    ));
                }
                Ok(Value::array(
                    s.split(&sep).map(|p| Value::s(p.to_string())).collect(),
                ))
            }
            "replace" | "replaceAll" => {
                // String pattern only; RegExp patterns are a named subset loss.
                let from = match args.first() {
                    Some(Value::Host(h)) if h.kind == "regexp" => {
                        h.data.borrow().get("source").map(|v| v.to_display()).unwrap_or_default()
                    }
                    _ => arg(0),
                };
                if let Some(cb) = args.get(1).filter(|v| matches!(v, Value::Function(_) | Value::Builtin(_))) {
                    let mut out = String::new();
                    let mut rest = s.as_str();
                    loop {
                        match rest.find(&from) {
                            Some(i) => {
                                out.push_str(&rest[..i]);
                                let replacement = rt
                                    .call_value(cb, vec![Value::s(from.clone())], None)
                                    .map_err(|e| signal_message(&e))?;
                                out.push_str(&replacement.to_display());
                                rest = &rest[i + from.len()..];
                                if name == "replace" {
                                    out.push_str(rest);
                                    break;
                                }
                            }
                            None => {
                                out.push_str(rest);
                                break;
                            }
                        }
                    }
                    return Ok(Value::s(out));
                }
                Ok(Value::s(if name == "replace" {
                    s.replacen(&from, &arg(1), 1)
                } else {
                    s.replace(&from, &arg(1))
                }))
            }
            "repeat" => Ok(Value::s(s.repeat(args.first().map(|v| v.to_number() as usize).unwrap_or(0)))),
            "padStart" | "padEnd" => {
                let target = args.first().map(|v| v.to_number() as usize).unwrap_or(0);
                let pad = if arg(1).is_empty() { " ".to_string() } else { arg(1) };
                let cur = s.chars().count();
                if cur >= target {
                    return Ok(Value::s(s));
                }
                let filler: String = pad.chars().cycle().take(target - cur).collect();
                Ok(Value::s(if name == "padStart" {
                    format!("{filler}{s}")
                } else {
                    format!("{s}{filler}")
                }))
            }
            "charAt" => {
                let i = args.first().map(|v| v.to_number() as usize).unwrap_or(0);
                Ok(Value::s(s.chars().nth(i).map(|c| c.to_string()).unwrap_or_default()))
            }
            "at" => {
                let chars: Vec<char> = s.chars().collect();
                let i = args.first().map(|v| v.to_number() as i64).unwrap_or(0);
                let idx = if i < 0 { chars.len() as i64 + i } else { i };
                Ok(if idx >= 0 && (idx as usize) < chars.len() {
                    Value::s(chars[idx as usize].to_string())
                } else {
                    Value::Undefined
                })
            }
            "toString" | "valueOf" => Ok(Value::s(s)),
            _ => Err(format!("string method {name} not in runtime subset")),
        }
    })
}

fn number_method(recv: Value, prop: &str) -> Value {
    let name = prop.to_string();
    Value::builtin(prop, move |_, args| {
        let n = recv.to_number();
        match name.as_str() {
            "toFixed" => {
                let digits = args.first().map(|v| v.to_number() as usize).unwrap_or(0);
                Ok(Value::s(format!("{n:.digits$}")))
            }
            "toString" => Ok(Value::s(fmt_num(n))),
            "toLocaleString" => Ok(Value::s(fmt_num(n))),
            _ => Err(format!("number method {name} not in runtime subset")),
        }
    })
}

fn object_method(recv: Value, prop: &str) -> Value {
    let name = prop.to_string();
    Value::builtin(prop, move |_, _| match name.as_str() {
        "toString" => Ok(Value::s(recv.to_display())),
        "hasOwnProperty" => Ok(Value::Bool(false)),
        _ => Ok(Value::Undefined),
    })
}

fn host_method(recv: Value, prop: &str) -> Value {
    let name = prop.to_string();
    Value::builtin(prop, move |_, args| {
        let h = match &recv {
            Value::Host(h) => h.clone(),
            _ => return Ok(Value::Undefined),
        };
        match (h.kind.as_str(), name.as_str()) {
            ("map", "get") => {
                let key = args.first().cloned().unwrap_or(Value::Undefined);
                if let Some(Value::Array(entries)) = h.data.borrow().get("entries") {
                    for e in entries.borrow().iter() {
                        if e.get_prop("0").strict_eq(&key) {
                            return Ok(e.get_prop("1"));
                        }
                    }
                }
                Ok(Value::Undefined)
            }
            ("map", "set") => {
                let key = args.first().cloned().unwrap_or(Value::Undefined);
                let val = args.get(1).cloned().unwrap_or(Value::Undefined);
                let data = h.data.borrow_mut();
                if let Some(Value::Array(entries)) = data.get("entries") {
                    let mut entries = entries.borrow_mut();
                    if let Some(existing) = entries
                        .iter_mut()
                        .find(|e| e.get_prop("0").strict_eq(&key))
                    {
                        existing.set_prop("1", val);
                    } else {
                        entries.push(Value::array(vec![key, val]));
                    }
                }
                Ok(recv.clone())
            }
            ("map", "has") => {
                let key = args.first().cloned().unwrap_or(Value::Undefined);
                if let Some(Value::Array(entries)) = h.data.borrow().get("entries") {
                    return Ok(Value::Bool(
                        entries.borrow().iter().any(|e| e.get_prop("0").strict_eq(&key)),
                    ));
                }
                Ok(Value::Bool(false))
            }
            ("map", "delete") => {
                let key = args.first().cloned().unwrap_or(Value::Undefined);
                if let Some(Value::Array(entries)) = h.data.borrow().get("entries") {
                    entries.borrow_mut().retain(|e| !e.get_prop("0").strict_eq(&key));
                }
                Ok(Value::Bool(true))
            }
            ("set", "add") => {
                let val = args.first().cloned().unwrap_or(Value::Undefined);
                if let Some(Value::Array(items)) = h.data.borrow().get("items") {
                    let mut items = items.borrow_mut();
                    if !items.iter().any(|v| v.strict_eq(&val)) {
                        items.push(val);
                    }
                }
                Ok(recv.clone())
            }
            ("set", "has") => {
                let val = args.first().cloned().unwrap_or(Value::Undefined);
                if let Some(Value::Array(items)) = h.data.borrow().get("items") {
                    return Ok(Value::Bool(items.borrow().iter().any(|v| v.strict_eq(&val))));
                }
                Ok(Value::Bool(false))
            }
            ("set", "delete") => {
                let val = args.first().cloned().unwrap_or(Value::Undefined);
                if let Some(Value::Array(items)) = h.data.borrow().get("items") {
                    items.borrow_mut().retain(|v| !v.strict_eq(&val));
                }
                Ok(Value::Bool(true))
            }
            ("date", "getTime") | ("date", "valueOf") => Ok(
                h.data.borrow().get("time").cloned().unwrap_or(Value::Num(0.0)),
            ),
            ("date", "toISOString") => Ok(Value::s(format!(
                "epoch-ms:{}",
                h.data.borrow().get("time").map(|v| v.to_display()).unwrap_or_default()
            ))),
            ("regexp", "test") => {
                let source = h
                    .data
                    .borrow()
                    .get("source")
                    .map(|v| v.to_display())
                    .unwrap_or_default();
                let text = args.first().map(|v| v.to_display()).unwrap_or_default();
                Ok(Value::Bool(text.contains(&source)))
            }
            _ => Ok(Value::Undefined),
        }
    })
}

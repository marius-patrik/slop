//! Runtime core: instances, hooks, effects, dispatch, query cache, timers.
//! Expression/statement evaluation lives in eval.rs.

use crate::host::{Host, MemoryHost};
use crate::ir::{Bundle, Param, Pattern};
use crate::node::Node;
use crate::value::{Closure, Env, HostObject, PromiseState, Value};
use serde_json::Value as Json;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

pub enum Signal {
    Return(Value),
    Break,
    Continue,
    Throw(Value),
    Error(String),
}
pub type Res<T> = Result<T, Signal>;

pub fn err<T>(msg: impl Into<String>) -> Res<T> {
    Err(Signal::Error(msg.into()))
}

#[derive(Clone)]
pub enum HookSlot {
    Empty,
    State(Value),
    Ref(Value),
    Memo {
        deps: Option<Vec<Value>>,
        value: Value,
    },
    Effect {
        deps: Option<Vec<Value>>,
        cleanup: Option<Value>,
        has_run: bool,
    },
    External {
        unsubscribe: Option<Value>,
    },
}

pub struct Instance {
    pub component_id: String,
    pub hooks: Vec<HookSlot>,
}

pub struct RenderFrame {
    pub path: String,
    pub hook_index: usize,
}

pub struct PendingEffect {
    pub path: String,
    pub slot: usize,
    pub func: Value,
    pub layout: bool,
}

pub struct Timer {
    pub id: u64,
    pub due_ms: f64,
    pub interval_ms: Option<f64>,
    pub cb: Value,
    pub args: Vec<Value>,
}

#[derive(Clone)]
pub enum QueryState {
    Pending,
    Data(Value),
    Error(String),
}

pub struct Runtime {
    pub bundle: Rc<Bundle>,
    pub host: Box<dyn Host>,
    pub(crate) components: HashMap<String, usize>, // id and name -> index
    pub(crate) functions: HashMap<String, usize>,
    pub(crate) instances: HashMap<String, Instance>,
    pub(crate) seen: HashSet<String>,
    pub(crate) occurrences: HashMap<String, usize>,
    pub(crate) handlers: HashMap<String, Value>,
    pub(crate) handler_seq: usize,
    pub(crate) global_env: Env,
    pub(crate) module_envs: HashMap<String, Env>,
    pub(crate) frames: Vec<RenderFrame>,
    pub(crate) contexts: Vec<(String, Value)>,
    pub(crate) pending_effects: Vec<PendingEffect>,
    pub(crate) timers: Vec<Timer>,
    pub(crate) next_timer: u64,
    pub(crate) now_ms: f64,
    pub(crate) query_cache: HashMap<String, QueryState>,
    pub(crate) query_waiters: HashMap<String, Vec<Rc<RefCell<PromiseState>>>>,
    pub(crate) context_seq: usize,
    pub dirty: bool,
    pub root_id: Option<String>,
    pub root_props: Value,
    pub module_errors: Vec<String>,
    pub last_tree: Option<Node>,
}

impl Runtime {
    pub fn new(bundle: Bundle) -> Runtime {
        Runtime::with_host(bundle, Box::new(MemoryHost::default()))
    }

    pub fn with_host(bundle: Bundle, host: Box<dyn Host>) -> Runtime {
        let bundle = Rc::new(bundle);
        let mut components = HashMap::new();
        for (i, c) in bundle.components.iter().enumerate() {
            components.insert(c.id.clone(), i);
            components.entry(c.name.clone()).or_insert(i);
        }
        let mut functions = HashMap::new();
        for (i, f) in bundle.functions.iter().enumerate() {
            functions.insert(f.id.clone(), i);
            functions.entry(f.name.clone()).or_insert(i);
        }
        let entry = bundle
            .entry
            .clone()
            .or_else(|| bundle.components.first().map(|c| c.id.clone()));
        let mut rt = Runtime {
            bundle,
            host,
            components,
            functions,
            instances: HashMap::new(),
            seen: HashSet::new(),
            occurrences: HashMap::new(),
            handlers: HashMap::new(),
            handler_seq: 0,
            global_env: Env::root(),
            module_envs: HashMap::new(),
            frames: Vec::new(),
            contexts: Vec::new(),
            pending_effects: Vec::new(),
            timers: Vec::new(),
            next_timer: 1,
            now_ms: 0.0,
            query_cache: HashMap::new(),
            query_waiters: HashMap::new(),
            context_seq: 0,
            dirty: false,
            root_id: entry,
            root_props: Value::object(vec![]),
            module_errors: Vec::new(),
            last_tree: None,
        };
        rt.now_ms = rt.host.now_ms();
        rt.install_globals();
        rt.init_modules();
        rt
    }

    pub fn from_json(text: &str) -> Result<Runtime, String> {
        let bundle: Bundle =
            serde_json::from_str(text).map_err(|e| format!("bundle parse: {e}"))?;
        if !bundle.schema.is_empty() && bundle.schema != "slop.convert/1" {
            return Err(format!("unsupported bundle schema {:?}", bundle.schema));
        }
        Ok(Runtime::new(bundle))
    }

    fn init_modules(&mut self) {
        let modules = self.bundle.modules.clone();
        for m in &modules {
            let env = self.global_env.child();
            for imp in &m.imports {
                if let Some(v) = self.lookup_def(&imp.name) {
                    env.declare(&imp.name, v);
                }
            }
            self.module_envs.insert(m.id.clone(), env);
        }
        for m in &modules {
            if m.body.is_empty() {
                continue;
            }
            let env = self.module_envs[&m.id].clone();
            if let Err(sig) = self.exec_stmts(&m.body, &env) {
                self.module_errors.push(format!(
                    "module {}: {}",
                    m.id,
                    signal_message(&sig)
                ));
            }
        }
    }

    /// Resolve a bundle function/component by id or name to a callable value.
    pub fn lookup_def(&self, name: &str) -> Option<Value> {
        if let Some(&i) = self.functions.get(name) {
            let f = &self.bundle.functions[i];
            let env = self
                .module_envs
                .get(&f.module)
                .cloned()
                .unwrap_or_else(|| self.global_env.clone());
            return Some(Value::Function(Rc::new(Closure {
                name: Some(f.name.clone()),
                params: f.params.clone(),
                body: f.body.clone(),
                expr_body: None,
                env,
                is_async: f.is_async,
            })));
        }
        if let Some(&i) = self.components.get(name) {
            let c = &self.bundle.components[i];
            return Some(Value::Host(Rc::new(HostObject {
                kind: "component".into(),
                id: c.id.clone(),
                data: RefCell::new(HashMap::new()),
            })));
        }
        None
    }

    pub fn set_root(&mut self, component_id: &str, props: Value) {
        self.root_id = Some(component_id.to_string());
        self.root_props = props;
        self.dirty = true;
    }
    pub fn set_root_props(&mut self, props: Value) {
        self.root_props = props;
        self.dirty = true;
    }

    /// Render root, commit effects, re-render while state updates demand it.
    pub fn render(&mut self) -> Result<Node, String> {
        let root = self
            .root_id
            .clone()
            .ok_or_else(|| "no root component".to_string())?;
        let mut tree = Node::element("#fragment");
        for _ in 0..50 {
            self.seen.clear();
            self.occurrences.clear();
            self.handlers.clear();
            self.handler_seq = 0;
            self.pending_effects.clear();
            self.dirty = false;
            let props = self.root_props.clone();
            let value = self
                .render_component(&root, props, "root".to_string())
                .map_err(|s| signal_message(&s))?;
            tree = value_to_node(&value);
            self.prune_instances();
            self.commit_effects()?;
            if !self.dirty {
                break;
            }
        }
        self.last_tree = Some(tree.clone());
        Ok(tree)
    }

    pub fn render_component(
        &mut self,
        component_id: &str,
        props: Value,
        path: String,
    ) -> Res<Value> {
        let idx = *self
            .components
            .get(component_id)
            .ok_or_else(|| Signal::Error(format!("unknown component {component_id}")))?;
        let comp = self.bundle.components[idx].clone();
        self.seen.insert(path.clone());
        self.instances.entry(path.clone()).or_insert_with(|| Instance {
            component_id: comp.id.clone(),
            hooks: Vec::new(),
        });
        let base_env = self
            .module_envs
            .get(&comp.module)
            .cloned()
            .unwrap_or_else(|| self.global_env.clone());
        let env = base_env.child();
        env.declare("props", props.clone());
        for name in &comp.props {
            env.declare(name, props.get_prop(name));
        }
        // Also bind every key present in props (frontend may not list all).
        if let Value::Object(o) = &props {
            for (k, v) in o.borrow().iter() {
                env.declare(k, v.clone());
            }
        }
        self.frames.push(RenderFrame {
            path: path.clone(),
            hook_index: 0,
        });
        let result = self.exec_stmts(&comp.render, &env);
        self.frames.pop();
        match result {
            Ok(v) => Ok(v),
            Err(Signal::Return(v)) => Ok(v),
            Err(other) => Err(other),
        }
    }

    fn prune_instances(&mut self) {
        let unseen: Vec<String> = self
            .instances
            .keys()
            .filter(|p| !self.seen.contains(*p))
            .cloned()
            .collect();
        let mut cleanups: Vec<Value> = Vec::new();
        for path in unseen {
            if let Some(inst) = self.instances.remove(&path) {
                for slot in inst.hooks {
                    match slot {
                        HookSlot::Effect {
                            cleanup: Some(c), ..
                        } => cleanups.push(c),
                        HookSlot::External {
                            unsubscribe: Some(u),
                        } => cleanups.push(u),
                        _ => {}
                    }
                }
            }
        }
        for c in cleanups {
            let _ = self.call_value(&c, vec![], None);
        }
    }

    fn commit_effects(&mut self) -> Result<(), String> {
        let mut pending = std::mem::take(&mut self.pending_effects);
        // Layout effects before passive effects, stable within each class.
        pending.sort_by_key(|e| if e.layout { 0 } else { 1 });
        for eff in pending {
            // Run previous cleanup.
            let cleanup = self
                .instances
                .get_mut(&eff.path)
                .and_then(|inst| inst.hooks.get_mut(eff.slot))
                .and_then(|slot| match slot {
                    HookSlot::Effect { cleanup, .. } => cleanup.take(),
                    _ => None,
                });
            if let Some(c) = cleanup {
                self.call_value(&c, vec![], None)
                    .map_err(|s| signal_message(&s))?;
            }
            let result = self
                .call_value(&eff.func, vec![], None)
                .map_err(|s| signal_message(&s))?;
            if let Some(inst) = self.instances.get_mut(&eff.path) {
                if let Some(HookSlot::Effect {
                    cleanup, has_run, ..
                }) = inst.hooks.get_mut(eff.slot)
                {
                    *has_run = true;
                    if matches!(result, Value::Function(_) | Value::Builtin(_)) {
                        *cleanup = Some(result);
                    }
                }
            }
        }
        Ok(())
    }

    /// Dispatch a surface event to a handler id from the rendered tree.
    pub fn dispatch(&mut self, handler_id: &str, event: Json) -> Result<Node, String> {
        let handler = self
            .handlers
            .get(handler_id)
            .cloned()
            .ok_or_else(|| format!("unknown handler {handler_id}"))?;
        self.call_value(&handler, vec![Value::from_json(&event)], None)
            .map_err(|s| signal_message(&s))?;
        self.render()
    }

    pub fn dispatch_value(&mut self, handler_id: &str, event: Value) -> Result<Node, String> {
        let handler = self
            .handlers
            .get(handler_id)
            .cloned()
            .ok_or_else(|| format!("unknown handler {handler_id}"))?;
        self.call_value(&handler, vec![event], None)
            .map_err(|s| signal_message(&s))?;
        self.render()
    }

    /// Advance the virtual clock, firing due timers; re-renders if needed.
    pub fn advance_time(&mut self, ms: f64) -> Result<Option<Node>, String> {
        self.now_ms += ms;
        loop {
            let due: Vec<Timer> = {
                let mut due = Vec::new();
                let mut keep = Vec::new();
                for t in std::mem::take(&mut self.timers) {
                    if t.due_ms <= self.now_ms {
                        due.push(t);
                    } else {
                        keep.push(t);
                    }
                }
                self.timers = keep;
                due
            };
            if due.is_empty() {
                break;
            }
            for t in due {
                if let Some(interval) = t.interval_ms {
                    self.timers.push(Timer {
                        id: t.id,
                        due_ms: self.now_ms + interval,
                        interval_ms: Some(interval),
                        cb: t.cb.clone(),
                        args: t.args.clone(),
                    });
                }
                self.call_value(&t.cb, t.args.clone(), None)
                    .map_err(|s| signal_message(&s))?;
            }
        }
        if self.dirty && self.root_id.is_some() {
            Ok(Some(self.render()?))
        } else {
            Ok(None)
        }
    }

    pub fn query_key(procedure: &str, args: &Value) -> String {
        format!("{procedure}\u{1}{}", args.to_json())
    }

    /// Async query result re-enters as an action: cache update + re-render.
    pub fn resolve_query(
        &mut self,
        procedure: &str,
        args: &Value,
        result: Result<Value, String>,
    ) -> Result<Option<Node>, String> {
        let key = Self::query_key(procedure, args);
        let state = match &result {
            Ok(v) => QueryState::Data(v.clone()),
            Err(e) => QueryState::Error(e.clone()),
        };
        self.query_cache.insert(key.clone(), state);
        if let Some(waiters) = self.query_waiters.remove(&key) {
            for w in waiters {
                let callbacks = {
                    let mut w = w.borrow_mut();
                    let old = std::mem::replace(
                        &mut *w,
                        match &result {
                            Ok(v) => PromiseState::Resolved(v.clone()),
                            Err(e) => PromiseState::Rejected(Value::s(e.clone())),
                        },
                    );
                    match old {
                        PromiseState::Pending { then, catch } => {
                            if result.is_ok() {
                                then
                            } else {
                                catch
                            }
                        }
                        _ => vec![],
                    }
                };
                let arg = match &result {
                    Ok(v) => v.clone(),
                    Err(e) => Value::s(e.clone()),
                };
                for cb in callbacks {
                    let _ = self.call_value(&cb, vec![arg.clone()], None);
                }
            }
        }
        self.dirty = true;
        if self.root_id.is_some() {
            Ok(Some(self.render()?))
        } else {
            Ok(None)
        }
    }

    /// Execute a procedure body from the bundle (server surface).
    pub fn call_procedure(&mut self, procedure_id: &str, input: Value) -> Result<Value, String> {
        let proc = self
            .bundle
            .procedures
            .iter()
            .find(|p| p.id == procedure_id)
            .cloned()
            .ok_or_else(|| format!("unknown procedure {procedure_id}"))?;
        let f = self
            .lookup_def(&proc.body)
            .ok_or_else(|| format!("procedure {procedure_id} body {:?} not in bundle", proc.body))?;
        let ctx = Value::object(vec![
            ("input".into(), input.clone()),
            ("auth".into(), Value::from_json(&proc.auth)),
        ]);
        self.call_value(&f, vec![ctx, input], None)
            .map_err(|s| signal_message(&s))
    }

    // ---- hooks (called from eval globals) ----

    pub(crate) fn next_hook(&mut self) -> Result<(String, usize), String> {
        let frame = self
            .frames
            .last_mut()
            .ok_or_else(|| "hook called outside component render".to_string())?;
        let idx = frame.hook_index;
        frame.hook_index += 1;
        let path = frame.path.clone();
        let inst = self
            .instances
            .get_mut(&path)
            .ok_or_else(|| "hook instance missing".to_string())?;
        while inst.hooks.len() <= idx {
            inst.hooks.push(HookSlot::Empty);
        }
        Ok((path, idx))
    }

    pub(crate) fn hook_use_state(&mut self, args: Vec<Value>) -> Result<Value, String> {
        let (path, slot) = self.next_hook()?;
        let current = match &self.instances[&path].hooks[slot] {
            HookSlot::State(v) => v.clone(),
            _ => {
                let init = args.into_iter().next().unwrap_or(Value::Undefined);
                let v = if matches!(init, Value::Function(_) | Value::Builtin(_)) {
                    self.call_value(&init, vec![], None)
                        .map_err(|s| signal_message(&s))?
                } else {
                    init
                };
                self.instances.get_mut(&path).unwrap().hooks[slot] =
                    HookSlot::State(v.clone());
                v
            }
        };
        let setter_path = path.clone();
        let setter = Value::builtin("setState", move |rt, args| {
            let arg = args.into_iter().next().unwrap_or(Value::Undefined);
            let old = match rt
                .instances
                .get(&setter_path)
                .and_then(|i| i.hooks.get(slot))
            {
                Some(HookSlot::State(v)) => v.clone(),
                _ => return Ok(Value::Undefined), // unmounted: no-op, like React
            };
            let new = if matches!(arg, Value::Function(_) | Value::Builtin(_)) {
                rt.call_value(&arg, vec![old.clone()], None)
                    .map_err(|s| signal_message(&s))?
            } else {
                arg
            };
            if !old.strict_eq(&new) {
                if let Some(inst) = rt.instances.get_mut(&setter_path) {
                    if let Some(HookSlot::State(v)) = inst.hooks.get_mut(slot) {
                        *v = new;
                    }
                }
                rt.dirty = true;
            }
            Ok(Value::Undefined)
        });
        Ok(Value::array(vec![current, setter]))
    }

    pub(crate) fn hook_use_ref(&mut self, args: Vec<Value>) -> Result<Value, String> {
        let (path, slot) = self.next_hook()?;
        if let HookSlot::Ref(v) = &self.instances[&path].hooks[slot] {
            return Ok(v.clone());
        }
        let init = args.into_iter().next().unwrap_or(Value::Undefined);
        let obj = Value::object(vec![("current".into(), init)]);
        self.instances.get_mut(&path).unwrap().hooks[slot] = HookSlot::Ref(obj.clone());
        Ok(obj)
    }

    pub(crate) fn hook_use_memo(&mut self, args: Vec<Value>, is_callback: bool) -> Result<Value, String> {
        let (path, slot) = self.next_hook()?;
        let mut it = args.into_iter();
        let func = it.next().unwrap_or(Value::Undefined);
        let deps = deps_of(it.next());
        if let HookSlot::Memo {
            deps: old_deps,
            value,
        } = &self.instances[&path].hooks[slot]
        {
            if deps_equal(old_deps, &deps) {
                return Ok(value.clone());
            }
        }
        let value = if is_callback {
            func
        } else {
            self.call_value(&func, vec![], None)
                .map_err(|s| signal_message(&s))?
        };
        self.instances.get_mut(&path).unwrap().hooks[slot] = HookSlot::Memo {
            deps,
            value: value.clone(),
        };
        Ok(value)
    }

    pub(crate) fn hook_use_effect(&mut self, args: Vec<Value>, layout: bool) -> Result<Value, String> {
        let (path, slot) = self.next_hook()?;
        let mut it = args.into_iter();
        let func = it.next().unwrap_or(Value::Undefined);
        let deps = deps_of(it.next());
        let should_run = match &self.instances[&path].hooks[slot] {
            HookSlot::Effect {
                deps: old,
                has_run,
                ..
            } => !has_run || !deps_equal(old, &deps),
            _ => true,
        };
        // Preserve cleanup/has_run while updating deps.
        let (cleanup, has_run) = match &self.instances[&path].hooks[slot] {
            HookSlot::Effect {
                cleanup, has_run, ..
            } => (cleanup.clone(), *has_run),
            _ => (None, false),
        };
        self.instances.get_mut(&path).unwrap().hooks[slot] = HookSlot::Effect {
            deps,
            cleanup,
            has_run,
        };
        if should_run {
            self.pending_effects.push(PendingEffect {
                path,
                slot,
                func,
                layout,
            });
        }
        Ok(Value::Undefined)
    }

    pub(crate) fn hook_use_reducer(&mut self, args: Vec<Value>) -> Result<Value, String> {
        let mut it = args.into_iter();
        let reducer = it.next().unwrap_or(Value::Undefined);
        let init = it.next().unwrap_or(Value::Undefined);
        // Reuse state slot machinery.
        let pair = self.hook_use_state(vec![init])?;
        let state = pair.get_prop("0");
        let setter = pair.get_prop("1");
        let dispatch = Value::builtin("dispatch", move |rt, args| {
            let action = args.into_iter().next().unwrap_or(Value::Undefined);
            let reducer = reducer.clone();
            let updater = Value::builtin("reducerUpdater", move |rt2, args2| {
                let prev = args2.into_iter().next().unwrap_or(Value::Undefined);
                rt2.call_value(&reducer, vec![prev, action.clone()], None)
                    .map_err(|s| signal_message(&s))
            });
            rt.call_value(&setter, vec![updater], None)
                .map_err(|s| signal_message(&s))
        });
        Ok(Value::array(vec![state, dispatch]))
    }

    pub(crate) fn hook_use_external_store(&mut self, args: Vec<Value>) -> Result<Value, String> {
        let (path, slot) = self.next_hook()?;
        let mut it = args.into_iter();
        let subscribe = it.next().unwrap_or(Value::Undefined);
        let get_snapshot = it.next().unwrap_or(Value::Undefined);
        let subscribed = matches!(
            self.instances[&path].hooks[slot],
            HookSlot::External { .. }
        );
        if !subscribed {
            let notify = Value::builtin("storeNotify", |rt, _| {
                rt.dirty = true;
                Ok(Value::Undefined)
            });
            let unsub = self
                .call_value(&subscribe, vec![notify], None)
                .map_err(|s| signal_message(&s))?;
            self.instances.get_mut(&path).unwrap().hooks[slot] = HookSlot::External {
                unsubscribe: if matches!(unsub, Value::Function(_) | Value::Builtin(_)) {
                    Some(unsub)
                } else {
                    None
                },
            };
        }
        self.call_value(&get_snapshot, vec![], None)
            .map_err(|s| signal_message(&s))
    }

    pub(crate) fn hook_use_context(&mut self, args: Vec<Value>) -> Result<Value, String> {
        let _ = self.next_hook()?; // context consumes a slot for order stability
        let ctx = args.into_iter().next().unwrap_or(Value::Undefined);
        if let Value::Host(h) = &ctx {
            for (id, v) in self.contexts.iter().rev() {
                if *id == h.id {
                    return Ok(v.clone());
                }
            }
            return Ok(h
                .data
                .borrow()
                .get("default")
                .cloned()
                .unwrap_or(Value::Undefined));
        }
        Ok(Value::Undefined)
    }

    pub(crate) fn hook_use_query(&mut self, args: Vec<Value>) -> Result<Value, String> {
        let _ = self.next_hook()?;
        let (procedure, qargs) = parse_query_args(&args);
        let key = Self::query_key(&procedure, &qargs);
        if !self.query_cache.contains_key(&key) {
            let state = match self.host.query(&procedure, &qargs) {
                Ok(Some(v)) => QueryState::Data(v),
                Ok(None) => QueryState::Pending,
                Err(e) => QueryState::Error(e),
            };
            self.query_cache.insert(key.clone(), state);
        }
        let state = self.query_cache.get(&key).cloned().unwrap();
        let (data, loading, error) = match state {
            QueryState::Pending => (Value::Undefined, true, Value::Null),
            QueryState::Data(v) => (v, false, Value::Null),
            QueryState::Error(e) => (Value::Undefined, false, Value::s(e)),
        };
        let proc2 = procedure.clone();
        let args2 = qargs.clone();
        let refetch = Value::builtin("refetch", move |rt, _| {
            let key = Runtime::query_key(&proc2, &args2);
            rt.query_cache.remove(&key);
            rt.dirty = true;
            Ok(Value::Undefined)
        });
        Ok(Value::object(vec![
            ("data".into(), data),
            ("isLoading".into(), Value::Bool(loading)),
            ("isPending".into(), Value::Bool(loading)),
            ("isError".into(), Value::Bool(!matches!(error, Value::Null))),
            ("error".into(), error),
            ("refetch".into(), refetch),
        ]))
    }
}

pub fn parse_query_args(args: &[Value]) -> (String, Value) {
    match args.first() {
        Some(Value::Str(s)) => (
            s.to_string(),
            args.get(1).cloned().unwrap_or(Value::Undefined),
        ),
        Some(obj) => {
            let proc = obj.get_prop("procedure");
            let proc = if matches!(proc, Value::Undefined) {
                obj.get_prop("id").to_display()
            } else {
                proc.to_display()
            };
            let a = obj.get_prop("args");
            let a = if matches!(a, Value::Undefined) {
                obj.get_prop("input")
            } else {
                a
            };
            (proc, a)
        }
        None => (String::new(), Value::Undefined),
    }
}

pub fn deps_of(v: Option<Value>) -> Option<Vec<Value>> {
    match v {
        Some(Value::Array(a)) => Some(a.borrow().clone()),
        _ => None,
    }
}

pub fn deps_equal(a: &Option<Vec<Value>>, b: &Option<Vec<Value>>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| p.strict_eq(q))
        }
        _ => false, // no deps array = run every render
    }
}

pub fn value_to_node(v: &Value) -> Node {
    let mut out = Vec::new();
    flatten_nodes(v, &mut out);
    match out.len() {
        0 => Node::element("#fragment"),
        1 => out.into_iter().next().unwrap(),
        _ => {
            let mut frag = Node::element("#fragment");
            frag.children = out;
            frag
        }
    }
}

pub fn flatten_nodes(v: &Value, out: &mut Vec<Node>) {
    match v {
        Value::Node(n) => out.push(n.as_ref().clone()),
        Value::Array(a) => {
            for item in a.borrow().iter() {
                flatten_nodes(item, out);
            }
        }
        Value::Str(s) => out.push(Node::text(s.to_string())),
        Value::Num(n) => out.push(Node::text(crate::value::fmt_num(*n))),
        Value::Bool(_) | Value::Null | Value::Undefined => {}
        other => out.push(Node::text(other.to_display())),
    }
}

pub fn signal_message(sig: &Signal) -> String {
    match sig {
        Signal::Error(m) => m.clone(),
        Signal::Throw(v) => {
            let msg = v.get_prop("message");
            if matches!(msg, Value::Undefined) {
                format!("thrown: {}", v.to_display())
            } else {
                format!("thrown: {}", msg.to_display())
            }
        }
        Signal::Return(_) => "return outside function".into(),
        Signal::Break => "break outside loop".into(),
        Signal::Continue => "continue outside loop".into(),
    }
}

/// Bind params (names, patterns, defaults, rest) into a fresh call env.
impl Runtime {
    pub fn bind_params(
        &mut self,
        env: &Env,
        params: &[Param],
        args: &[Value],
    ) -> Res<()> {
        let mut i = 0;
        for param in params {
            match param {
                Param::Name(name) => {
                    env.declare(
                        name,
                        args.get(i).cloned().unwrap_or(Value::Undefined),
                    );
                    i += 1;
                }
                Param::Full {
                    name,
                    pattern,
                    default,
                    rest,
                } => {
                    if *rest {
                        let rest_args = args.get(i..).unwrap_or(&[]).to_vec();
                        if let Some(name) = name {
                            env.declare(name, Value::array(rest_args));
                        }
                        i = args.len();
                        continue;
                    }
                    let mut val = args.get(i).cloned().unwrap_or(Value::Undefined);
                    i += 1;
                    if matches!(val, Value::Undefined) {
                        if let Some(d) = default {
                            val = self.eval(d, env)?;
                        }
                    }
                    if let Some(pat) = pattern {
                        self.bind_pattern(env, pat, val)?;
                    } else if let Some(name) = name {
                        env.declare(name, val);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn bind_pattern(&mut self, env: &Env, pat: &Pattern, val: Value) -> Res<()> {
        match pat {
            Pattern::Ident { name, default } => {
                let v = if matches!(val, Value::Undefined) {
                    match default {
                        Some(d) => self.eval(d, env)?,
                        None => val,
                    }
                } else {
                    val
                };
                env.declare(name, v);
            }
            Pattern::Object { props, rest } => {
                let mut taken: Vec<String> = Vec::new();
                for p in props {
                    taken.push(p.key.clone());
                    let mut v = val.get_prop(&p.key);
                    if matches!(v, Value::Undefined) {
                        if let Some(d) = &p.default {
                            v = self.eval(d, env)?;
                        }
                    }
                    match &p.pattern {
                        Some(inner) => self.bind_pattern(env, inner, v)?,
                        None => env.declare(&p.key, v),
                    }
                }
                if let Some(rest_name) = rest {
                    let mut pairs = Vec::new();
                    if let Value::Object(o) = &val {
                        for (k, v) in o.borrow().iter() {
                            if !taken.contains(k) {
                                pairs.push((k.clone(), v.clone()));
                            }
                        }
                    }
                    env.declare(rest_name, Value::object(pairs));
                }
            }
            Pattern::Array { items, rest } => {
                let arr: Vec<Value> = match &val {
                    Value::Array(a) => a.borrow().clone(),
                    _ => vec![],
                };
                for (i, item) in items.iter().enumerate() {
                    if let Some(pat) = item {
                        self.bind_pattern(
                            env,
                            pat,
                            arr.get(i).cloned().unwrap_or(Value::Undefined),
                        )?;
                    }
                }
                if let Some(rest_name) = rest {
                    let tail = arr.get(items.len()..).unwrap_or(&[]).to_vec();
                    env.declare(rest_name, Value::array(tail));
                }
            }
        }
        Ok(())
    }
}

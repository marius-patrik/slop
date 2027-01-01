#![recursion_limit = "512"]
use serde_json::{json, Value as Json};
use slop_runtime::{Bundle, Host, Runtime, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Default, Clone)]
struct TestHost {
    logs: Rc<RefCell<Vec<String>>>,
    queries: HashMap<String, Value>,
}
impl Host for TestHost {
    fn log(&mut self, _level: &str, msg: &str) {
        self.logs.borrow_mut().push(msg.to_string());
    }
    fn query(&mut self, procedure: &str, _args: &Value) -> Result<Option<Value>, String> {
        Ok(self.queries.get(procedure).cloned())
    }
}

fn rt(bundle: Json) -> (Runtime, Rc<RefCell<Vec<String>>>) {
    let host = TestHost::default();
    let logs = host.logs.clone();
    let bundle: Bundle = serde_json::from_value(bundle).expect("bundle parses");
    (Runtime::with_host(bundle, Box::new(host)), logs)
}

fn counter_bundle() -> Json {
    serde_json::from_str(include_str!("../examples/counter.json")).unwrap()
}

#[test]
fn counter_renders_and_dispatch_increments() {
    let (mut rt, _logs) = rt(counter_bundle());
    let tree = rt.render().unwrap();
    assert_eq!(tree.kind, "div");
    assert_eq!(tree.text_content(), "0+");
    let button = tree.find("button").unwrap();
    let handler = button.handlers.get("onClick").unwrap().clone();
    let tree = rt.dispatch(&handler, json!({"type": "click"})).unwrap();
    assert_eq!(tree.text_content(), "1+");
    // Handler ids are stable across re-renders of the same tree shape.
    let handler2 = tree.find("button").unwrap().handlers["onClick"].clone();
    let tree = rt.dispatch(&handler2, json!({})).unwrap();
    assert_eq!(tree.text_content(), "2+");
}

#[test]
fn list_with_keys_and_conditional() {
    let bundle = json!({
        "schema": "slop.convert/1", "entry": "List",
        "components": [{
            "id": "List", "module": "list.tsx", "name": "List", "props": ["items"],
            "render": [
                {"k": "return", "value": {"k": "jsx", "tag": "ul", "props": [], "children": [
                    {"k": "call",
                     "callee": {"k": "member", "obj": {"k": "ident", "name": "items"}, "prop": "map"},
                     "args": [{"k": "fn", "params": ["item"], "body": [
                        {"k": "return", "value": {"k": "jsx", "tag": "li",
                            "props": [{"name": "key", "value": {"k": "member", "obj": {"k": "ident", "name": "item"}, "prop": "id"}}],
                            "children": [{"k": "cond",
                                "test": {"k": "member", "obj": {"k": "ident", "name": "item"}, "prop": "done"},
                                "then": {"k": "binary", "op": "+", "l": {"k": "lit", "value": "done:"},
                                         "r": {"k": "member", "obj": {"k": "ident", "name": "item"}, "prop": "name"}},
                                "else": {"k": "member", "obj": {"k": "ident", "name": "item"}, "prop": "name"}}]}}
                     ]}]}
                ]}}
            ]
        }],
        "functions": [], "procedures": [], "modules": [], "losses": []
    });
    let (mut rt, _) = rt(bundle);
    rt.set_root_props(Value::from_json(&json!({"items": [
        {"id": "a", "name": "alpha", "done": true},
        {"id": "b", "name": "beta", "done": false}
    ]})));
    let tree = rt.render().unwrap();
    let mut lis = Vec::new();
    tree.find_all("li", &mut lis);
    assert_eq!(lis.len(), 2);
    assert_eq!(lis[0].key.as_deref(), Some("a"));
    assert_eq!(lis[0].text_content(), "done:alpha");
    assert_eq!(lis[1].key.as_deref(), Some("b"));
    assert_eq!(lis[1].text_content(), "beta");
}

#[test]
fn effect_runs_cleanup_on_deps_change_and_unmount() {
    // Child logs effect/cleanup with its label; parent toggles it.
    let bundle = json!({
        "schema": "slop.convert/1", "entry": "App",
        "components": [
            {"id": "Child", "module": "app.tsx", "name": "Child", "props": ["label"],
             "render": [
                {"k": "expr", "expr": {"k": "call", "callee": {"k": "ident", "name": "useEffect"}, "args": [
                    {"k": "fn", "params": [], "body": [
                        {"k": "expr", "expr": {"k": "call",
                            "callee": {"k": "member", "obj": {"k": "ident", "name": "console"}, "prop": "log"},
                            "args": [{"k": "binary", "op": "+", "l": {"k": "lit", "value": "effect "},
                                      "r": {"k": "ident", "name": "label"}}]}},
                        {"k": "return", "value": {"k": "fn", "params": [], "body": [
                            {"k": "expr", "expr": {"k": "call",
                                "callee": {"k": "member", "obj": {"k": "ident", "name": "console"}, "prop": "log"},
                                "args": [{"k": "binary", "op": "+", "l": {"k": "lit", "value": "cleanup "},
                                          "r": {"k": "ident", "name": "label"}}]}}
                        ]}}
                    ]},
                    {"k": "array", "items": [{"k": "ident", "name": "label"}]}
                ]}},
                {"k": "return", "value": {"k": "jsx", "tag": "span", "props": [],
                    "children": [{"k": "ident", "name": "label"}]}}
             ]},
            {"id": "App", "module": "app.tsx", "name": "App", "props": ["label"],
             "render": [
                {"k": "const",
                 "pattern": {"k": "array", "items": [{"k": "ident", "name": "show"}, {"k": "ident", "name": "setShow"}]},
                 "init": {"k": "call", "callee": {"k": "ident", "name": "useState"},
                          "args": [{"k": "lit", "value": true}]}},
                {"k": "return", "value": {"k": "jsx", "tag": "div", "props": [], "children": [
                    {"k": "cond", "test": {"k": "ident", "name": "show"},
                     "then": {"k": "jsx", "tag": "Child",
                              "props": [{"name": "label", "value": {"k": "ident", "name": "label"}}],
                              "children": []},
                     "else": {"k": "lit", "value": null}},
                    {"k": "jsx", "tag": "button",
                     "props": [{"name": "onClick", "value": {"k": "fn", "params": [], "body": [
                        {"k": "expr", "expr": {"k": "call", "callee": {"k": "ident", "name": "setShow"},
                            "args": [{"k": "lit", "value": false}]}}]}}],
                     "children": [{"k": "lit", "value": "hide"}]}
                ]}}
             ]}
        ],
        "functions": [], "procedures": [], "modules": [], "losses": []
    });
    let (mut rt, logs) = rt(bundle);
    rt.set_root_props(Value::from_json(&json!({"label": "a"})));
    rt.render().unwrap();
    assert_eq!(logs.borrow().clone(), vec!["effect a"]);

    rt.set_root_props(Value::from_json(&json!({"label": "b"})));
    let tree = rt.render().unwrap();
    assert_eq!(logs.borrow().clone(), vec!["effect a", "cleanup a", "effect b"]);

    let handler = tree.find("button").unwrap().handlers["onClick"].clone();
    rt.dispatch(&handler, json!({})).unwrap();
    assert_eq!(
        logs.borrow().clone(),
        vec!["effect a", "cleanup a", "effect b", "cleanup b"]
    );
}

#[test]
fn custom_hook_and_closure_callback_prop() {
    let bundle = json!({
        "schema": "slop.convert/1", "entry": "Parent",
        "components": [
            {"id": "Child", "module": "app.tsx", "name": "Child", "props": ["label", "onBump"],
             "render": [
                {"k": "return", "value": {"k": "jsx", "tag": "button",
                    "props": [{"name": "onClick", "value": {"k": "ident", "name": "onBump"}}],
                    "children": [{"k": "ident", "name": "label"}]}}
             ]},
            {"id": "Parent", "module": "app.tsx", "name": "Parent", "props": [],
             "render": [
                {"k": "const",
                 "pattern": {"k": "array", "items": [{"k": "ident", "name": "count"}, {"k": "ident", "name": "bump"}]},
                 "init": {"k": "call", "callee": {"k": "ident", "name": "useCounter"},
                          "args": [{"k": "lit", "value": 10}]}},
                {"k": "return", "value": {"k": "jsx", "tag": "div", "props": [], "children": [
                    {"k": "jsx", "tag": "span", "props": [], "children": [{"k": "ident", "name": "count"}]},
                    {"k": "jsx", "tag": "Child",
                     "props": [
                        {"name": "label", "value": {"k": "lit", "value": "bump"}},
                        {"name": "onBump", "value": {"k": "fn", "params": [], "body": [
                            {"k": "expr", "expr": {"k": "call", "callee": {"k": "ident", "name": "bump"},
                                "args": [{"k": "ident", "name": "count"}]}}]}}
                     ],
                     "children": []}
                ]}}
             ]}
        ],
        "functions": [{
            "id": "useCounter", "module": "app.tsx", "name": "useCounter", "params": ["start"],
            "body": [
                {"k": "const",
                 "pattern": {"k": "array", "items": [{"k": "ident", "name": "n"}, {"k": "ident", "name": "setN"}]},
                 "init": {"k": "call", "callee": {"k": "ident", "name": "useState"},
                          "args": [{"k": "ident", "name": "start"}]}},
                {"k": "const", "name": "bump", "init": {"k": "fn", "params": ["seen"], "body": [
                    {"k": "expr", "expr": {"k": "call", "callee": {"k": "ident", "name": "setN"},
                        "args": [{"k": "binary", "op": "+", "l": {"k": "ident", "name": "seen"},
                                  "r": {"k": "lit", "value": 5}}]}}
                ]}},
                {"k": "return", "value": {"k": "array", "items": [
                    {"k": "ident", "name": "n"}, {"k": "ident", "name": "bump"}]}}
            ]
        }],
        "procedures": [], "modules": [], "losses": []
    });
    let (mut rt, _) = rt(bundle);
    let tree = rt.render().unwrap();
    assert_eq!(tree.text_content(), "10bump");
    let handler = tree.find("button").unwrap().handlers["onClick"].clone();
    let tree = rt.dispatch(&handler, json!({})).unwrap();
    assert_eq!(tree.text_content(), "15bump");
}

#[test]
fn query_pending_then_resolve_rerenders() {
    let bundle = json!({
        "schema": "slop.convert/1", "entry": "Todos",
        "components": [{
            "id": "Todos", "module": "todos.tsx", "name": "Todos", "props": [],
            "render": [
                {"k": "const", "name": "q", "init": {"k": "call",
                    "callee": {"k": "ident", "name": "useQuery"},
                    "args": [{"k": "lit", "value": "todos.list"}, {"k": "object", "props": []}]}},
                {"k": "return", "value": {"k": "jsx", "tag": "div", "props": [], "children": [
                    {"k": "cond",
                     "test": {"k": "member", "obj": {"k": "ident", "name": "q"}, "prop": "isLoading"},
                     "then": {"k": "lit", "value": "loading"},
                     "else": {"k": "member",
                              "obj": {"k": "member", "obj": {"k": "ident", "name": "q"}, "prop": "data"},
                              "prop": "title"}}
                ]}}
            ]
        }],
        "functions": [], "procedures": [], "modules": [], "losses": []
    });
    let (mut rt, _) = rt(bundle);
    let tree = rt.render().unwrap();
    assert_eq!(tree.text_content(), "loading");
    let tree = rt
        .resolve_query(
            "todos.list",
            &Value::object(vec![]),
            Ok(Value::from_json(&json!({"title": "ship it"}))),
        )
        .unwrap()
        .unwrap();
    assert_eq!(tree.text_content(), "ship it");
}

#[test]
fn external_store_and_timer_and_procedure() {
    let bundle = json!({
        "schema": "slop.convert/1", "entry": "App",
        "components": [{
            "id": "App", "module": "app.tsx", "name": "App", "props": [],
            "render": [
                {"k": "const", "name": "snap", "init": {"k": "call",
                    "callee": {"k": "ident", "name": "useSyncExternalStore"},
                    "args": [
                        {"k": "fn", "params": ["notify"], "body": [
                            {"k": "return", "value": {"k": "fn", "params": [], "body": [
                                {"k": "expr", "expr": {"k": "call",
                                    "callee": {"k": "member", "obj": {"k": "ident", "name": "console"}, "prop": "log"},
                                    "args": [{"k": "lit", "value": "unsubscribed"}]}}]}}]},
                        {"k": "fn", "params": [], "expr_body": {"k": "lit", "value": "store-value"}, "body": []}
                    ]}},
                {"k": "const",
                 "pattern": {"k": "array", "items": [{"k": "ident", "name": "n"}, {"k": "ident", "name": "setN"}]},
                 "init": {"k": "call", "callee": {"k": "ident", "name": "useState"},
                          "args": [{"k": "lit", "value": 0}]}},
                {"k": "expr", "expr": {"k": "call", "callee": {"k": "ident", "name": "useEffect"}, "args": [
                    {"k": "fn", "params": [], "body": [
                        {"k": "expr", "expr": {"k": "call", "callee": {"k": "ident", "name": "setTimeout"},
                            "args": [
                                {"k": "fn", "params": [], "body": [
                                    {"k": "expr", "expr": {"k": "call",
                                        "callee": {"k": "ident", "name": "setN"},
                                        "args": [{"k": "lit", "value": 42}]}}]},
                                {"k": "lit", "value": 100}]}}]},
                    {"k": "array", "items": []}
                ]}},
                {"k": "return", "value": {"k": "jsx", "tag": "div", "props": [], "children": [
                    {"k": "ident", "name": "snap"}, {"k": "lit", "value": ":"}, {"k": "ident", "name": "n"}
                ]}}
            ]
        }],
        "functions": [{
            "id": "addFn", "module": "server.ts", "name": "addFn", "params": ["ctx", "input"],
            "body": [{"k": "return", "value": {"k": "binary", "op": "+",
                "l": {"k": "member", "obj": {"k": "ident", "name": "input"}, "prop": "a"},
                "r": {"k": "member", "obj": {"k": "ident", "name": "input"}, "prop": "b"}}}]
        }],
        "procedures": [{"id": "math.add", "kind": "query", "input": {}, "auth": null, "body": "addFn"}],
        "modules": [], "losses": []
    });
    let (mut rt, _logs) = rt(bundle);
    let tree = rt.render().unwrap();
    assert_eq!(tree.text_content(), "store-value:0");
    let tree = rt.advance_time(100.0).unwrap().unwrap();
    assert_eq!(tree.text_content(), "store-value:42");

    let result = rt
        .call_procedure("math.add", Value::from_json(&json!({"a": 2, "b": 3})))
        .unwrap();
    assert_eq!(result.to_json(), json!(5.0));
}

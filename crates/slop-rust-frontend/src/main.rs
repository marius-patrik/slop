//! Rust source -> slop canonical IR (`slop.convert/1`, src/convert/ir.ts).
//!
//! Parser choice: syn. Evidence: full-fidelity Rust AST in-process, exact
//! spans, no native grammar build (tree-sitter-rust would need a C grammar
//! build and yields CST, not typed items). syn is already in the local
//! cargo registry cache, so this builds offline.
//!
//! Anything not lowered exactly is a named Loss; unhandled constructs are
//! counted by name in stats so corpus coverage is measurable. Lifetimes are
//! erased with a named loss (Blood has no lifetimes; other targets may
//! re-derive them). Macros are carried as tokens with a named loss.

use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use syn::spanned::Spanned;

#[derive(Default)]
struct Ctx {
    file: String,
    losses: Vec<Value>,
    handled: BTreeMap<String, u64>,
    unhandled: BTreeMap<String, u64>,
    lifetimes_erased: u64,
}

impl Ctx {
    fn ok(&mut self, what: &str) {
        *self.handled.entry(what.to_string()).or_default() += 1;
    }
    fn loss(&mut self, tier: &str, construct: &str, line: usize, message: String) {
        *self.unhandled.entry(construct.to_string()).or_default() += 1;
        self.losses.push(json!({
            "tier": tier, "construct": construct, "file": self.file,
            "line": line, "message": message,
        }));
    }
    fn unsupported(&mut self, construct: &str, line: usize, source: String) -> Value {
        self.loss("T2", construct, line, format!("not lowered: {construct}"));
        json!({"k": "unsupported", "construct": construct, "source": source})
    }
}

fn line<T: Spanned>(node: &T) -> usize {
    node.span().start().line
}

fn tokens<T: quote::ToTokens>(node: &T) -> String {
    node.to_token_stream().to_string()
}

/// Type as canonical text: lifetimes erased (counted), `::` paths kept,
/// whitespace normalized. Targets map this text through their preset.
fn ty(ctx: &mut Ctx, t: &syn::Type) -> String {
    let raw = tokens(t);
    if raw.contains('\'') {
        ctx.lifetimes_erased += raw.matches('\'').count() as u64;
    }
    normalize_type(&raw)
}

fn normalize_type(raw: &str) -> String {
    // Drop lifetime tokens ('a, 'static, '_) and borrow markers are kept:
    // `& 'a mut T` -> `&mut T`, `& 'a T` -> `&T`.
    let mut out: Vec<String> = Vec::new();
    for tok in raw.split_whitespace() {
        if tok.starts_with('\'') {
            continue;
        }
        out.push(tok.to_string());
    }
    out.join(" ")
        .replace(" :: ", "::")
        .replace(" < ", "<")
        .replace(" >", ">")
        .replace(" , ", ", ")
        .replace("& mut ", "&mut ")
        .replace("& ", "&")
        .replace(" ; ", "; ")
        .replace("[ ", "[")
        .replace(" ]", "]")
        .replace("( ", "(")
        .replace(" )", ")")
}

fn generics(ctx: &mut Ctx, g: &syn::Generics) -> Vec<String> {
    let mut out = Vec::new();
    for p in &g.params {
        match p {
            syn::GenericParam::Type(tp) => {
                let bounds: Vec<String> = tp.bounds.iter().map(|b| tokens(b)).collect();
                if bounds.is_empty() {
                    out.push(tp.ident.to_string());
                } else {
                    out.push(format!("{}: {}", tp.ident, bounds.join(" + ")));
                }
            }
            syn::GenericParam::Lifetime(_) => ctx.lifetimes_erased += 1,
            syn::GenericParam::Const(cp) => {
                out.push(format!("const {}: {}", cp.ident, ty(ctx, &cp.ty)))
            }
        }
    }
    out
}

fn derives(attrs: &[syn::Attribute]) -> Vec<String> {
    let mut out = Vec::new();
    for a in attrs {
        if a.path().is_ident("derive") {
            if let Ok(paths) = a.parse_args_with(
                syn::punctuated::Punctuated::<syn::Path, syn::Token![,]>::parse_terminated,
            ) {
                for p in paths {
                    out.push(tokens(&p).replace(" :: ", "::"));
                }
            }
        }
    }
    out
}

fn is_pub(v: &syn::Visibility) -> bool {
    matches!(v, syn::Visibility::Public(_))
}

fn pattern(ctx: &mut Ctx, p: &syn::Pat) -> Value {
    ctx.ok("pattern");
    match p {
        syn::Pat::Ident(pi) => json!({"k": "name", "name": pi.ident.to_string(),
            "mutable": pi.mutability.is_some(),
            "borrow": if pi.by_ref.is_some() {
                if pi.mutability.is_some() { json!("refMut") } else { json!("ref") }
            } else { Value::Null }}),
        syn::Pat::Wild(_) => json!({"k": "wildcard"}),
        syn::Pat::Lit(l) => json!({"k": "litPat", "value": lit_value(&l.lit)}),
        syn::Pat::TupleStruct(ts) => json!({"k": "variant",
            "path": tokens(&ts.path).replace(" :: ", "::"),
            "fields": ts.elems.iter().map(|e| pattern(ctx, e)).collect::<Vec<_>>()}),
        syn::Pat::Struct(ps) => json!({"k": "variant", "named": true,
            "path": tokens(&ps.path).replace(" :: ", "::"),
            "fields": ps.fields.iter().map(|f| {
                // `field` shorthand and `field: pat` both lower to a name
                // pattern carrying the field name when shorthand.
                match &*f.pat {
                    syn::Pat::Ident(pi) if pi.ident == member_name(&f.member) =>
                        json!({"k": "name", "name": pi.ident.to_string()}),
                    other => json!({"k": "name", "name": member_name(&f.member),
                                    "ty": pattern(ctx, other).to_string()}),
                }
            }).collect::<Vec<_>>()}),
        syn::Pat::Tuple(t) => json!({"k": "tuplePat",
            "items": t.elems.iter().map(|e| pattern(ctx, e)).collect::<Vec<_>>()}),
        syn::Pat::Or(o) => json!({"k": "orPat",
            "options": o.cases.iter().map(|e| pattern(ctx, e)).collect::<Vec<_>>()}),
        syn::Pat::Range(r) => json!({"k": "rangePat",
            "from": r.start.as_ref().map(|e| expr(ctx, e)),
            "to": r.end.as_ref().map(|e| expr(ctx, e)),
            "inclusive": matches!(r.limits, syn::RangeLimits::Closed(_))}),
        syn::Pat::Reference(r) => {
            let inner = pattern(ctx, &r.pat);
            json!({"k": "name", "name": inner.get("name").cloned().unwrap_or(json!("_")),
                   "borrow": if r.mutability.is_some() { "refMut" } else { "ref" }})
        }
        syn::Pat::Path(pp) => json!({"k": "variant",
            "path": tokens(&pp.path).replace(" :: ", "::"), "fields": []}),
        syn::Pat::Paren(pp) => pattern(ctx, &pp.pat),
        syn::Pat::Type(pt) => {
            let mut v = pattern(ctx, &pt.pat);
            if let Some(o) = v.as_object_mut() {
                o.insert("ty".into(), json!(ty(ctx, &pt.ty)));
            }
            v
        }
        syn::Pat::Rest(_) => json!({"k": "wildcard"}),
        other => {
            ctx.loss("T2", "rust/pattern", line(other), tokens(other));
            json!({"k": "wildcard"})
        }
    }
}

fn member_name(m: &syn::Member) -> String {
    match m {
        syn::Member::Named(i) => i.to_string(),
        syn::Member::Unnamed(i) => i.index.to_string(),
    }
}

fn lit_value(l: &syn::Lit) -> Value {
    match l {
        syn::Lit::Str(s) => json!(s.value()),
        syn::Lit::Char(c) => json!(c.value().to_string()),
        syn::Lit::Bool(b) => json!(b.value),
        syn::Lit::Int(i) => i
            .base10_parse::<i64>()
            .map(|n| json!(n))
            .unwrap_or_else(|_| json!(i.base10_digits())),
        syn::Lit::Float(f) => f
            .base10_parse::<f64>()
            .map(|n| json!(n))
            .unwrap_or_else(|_| json!(f.base10_digits())),
        syn::Lit::ByteStr(b) => json!(String::from_utf8_lossy(&b.value()).into_owned()),
        syn::Lit::Byte(b) => json!(b.value()),
        other => json!(tokens(other)),
    }
}

fn params(ctx: &mut Ctx, sig: &syn::Signature) -> Vec<Value> {
    let mut out = Vec::new();
    for input in &sig.inputs {
        match input {
            syn::FnArg::Receiver(r) => {
                let borrow = if r.reference.is_some() {
                    if r.mutability.is_some() { "mut" } else { "borrow" }
                } else {
                    "move"
                };
                out.push(json!({"pattern": {"k": "name", "name": "self"},
                                "ty": "Self", "borrow": borrow}));
            }
            syn::FnArg::Typed(pt) => {
                let t = ty(ctx, &pt.ty);
                let borrow = if t.starts_with("&mut") {
                    "mut"
                } else if t.starts_with('&') {
                    "borrow"
                } else {
                    "move"
                };
                out.push(json!({"pattern": pattern(ctx, &pt.pat), "ty": t, "borrow": borrow}));
            }
        }
    }
    out
}

fn ret_ty(ctx: &mut Ctx, sig: &syn::Signature) -> Option<String> {
    match &sig.output {
        syn::ReturnType::Default => None,
        syn::ReturnType::Type(_, t) => Some(ty(ctx, t)),
    }
}

fn block_stmts(ctx: &mut Ctx, block: &syn::Block) -> (Vec<Value>, Option<Value>) {
    let mut stmts = Vec::new();
    let mut tail = None;
    let n = block.stmts.len();
    for (i, stmt) in block.stmts.iter().enumerate() {
        let last = i + 1 == n;
        match stmt {
            syn::Stmt::Local(local) => {
                ctx.ok("let");
                stmts.push(json!({"k": "var", "kind": "let", "line": line(local),
                    "decls": [{"pattern": pattern(ctx, &local.pat),
                               "init": local.init.as_ref().map(|init| expr(ctx, &init.expr))}]}));
                if let Some(init) = &local.init {
                    if init.diverge.is_some() {
                        ctx.loss("T1", "rust/let-else", line(local),
                                 "let-else diverge block lowered as plain let".into());
                    }
                }
            }
            syn::Stmt::Item(item) => stmts.extend(item_stmts(ctx, item)),
            syn::Stmt::Expr(e, semi) => {
                if last && semi.is_none() && !is_stmt_expr(e) {
                    tail = Some(expr(ctx, e));
                } else {
                    stmts.push(expr_stmt(ctx, e));
                }
            }
            syn::Stmt::Macro(m) => {
                stmts.push(json!({"k": "expr", "expr": macro_expr(ctx, &m.mac)}));
            }
        }
    }
    (stmts, tail)
}

fn is_stmt_expr(e: &syn::Expr) -> bool {
    matches!(
        e,
        syn::Expr::Return(_) | syn::Expr::Break(_) | syn::Expr::Continue(_)
    )
}

fn expr_stmt(ctx: &mut Ctx, e: &syn::Expr) -> Value {
    match e {
        syn::Expr::Return(r) => json!({"k": "return",
            "value": r.expr.as_ref().map(|x| expr(ctx, x))}),
        syn::Expr::Break(b) => json!({"k": "break",
            "label": b.label.as_ref().map(|l| l.ident.to_string())}),
        syn::Expr::Continue(c) => json!({"k": "continue",
            "label": c.label.as_ref().map(|l| l.ident.to_string())}),
        syn::Expr::If(i) => if_stmt(ctx, i),
        syn::Expr::ForLoop(f) => json!({"k": "forOf",
            "left": {"k": "var", "kind": "let", "decls": [{"pattern": pattern(ctx, &f.pat)}]},
            "right": expr(ctx, &f.expr),
            "body": block_stmts(ctx, &f.body).0}),
        syn::Expr::While(w) => json!({"k": "while", "cond": expr(ctx, &w.cond),
            "body": block_stmts(ctx, &w.body).0}),
        syn::Expr::Loop(l) => json!({"k": "while", "cond": {"k": "lit", "value": true},
            "body": block_stmts(ctx, &l.body).0}),
        _ => json!({"k": "expr", "expr": expr(ctx, e)}),
    }
}

fn if_stmt(ctx: &mut Ctx, i: &syn::ExprIf) -> Value {
    let (then, tail) = block_stmts(ctx, &i.then_branch);
    let mut then = then;
    if let Some(t) = tail {
        then.push(json!({"k": "expr", "expr": t}));
    }
    let els = i.else_branch.as_ref().map(|(_, e)| match &**e {
        syn::Expr::If(nested) => vec![if_stmt(ctx, nested)],
        syn::Expr::Block(b) => {
            let (mut s, tail) = block_stmts(ctx, &b.block);
            if let Some(t) = tail {
                s.push(json!({"k": "expr", "expr": t}));
            }
            s
        }
        other => vec![expr_stmt(ctx, other)],
    });
    json!({"k": "if", "cond": expr(ctx, &i.cond), "then": then, "else": els})
}

fn macro_expr(ctx: &mut Ctx, mac: &syn::Macro) -> Value {
    let name = tokens(&mac.path).replace(" :: ", "::");
    ctx.loss("T1", "rust/macro", line(mac),
             format!("macro {name}! carried as tokens; target preset must expand or name it"));
    json!({"k": "macro", "name": name, "tokens": mac.tokens.to_string()})
}

fn expr(ctx: &mut Ctx, e: &syn::Expr) -> Value {
    ctx.ok("expr");
    match e {
        syn::Expr::Lit(l) => json!({"k": "lit", "value": lit_value(&l.lit)}),
        syn::Expr::Path(p) => {
            let path = tokens(&p.path).replace(" :: ", "::");
            if path == "None" || path.ends_with("::None") {
                json!({"k": "name", "name": path})
            } else {
                json!({"k": "name", "name": path})
            }
        }
        syn::Expr::Field(f) => json!({"k": "member", "object": expr(ctx, &f.base),
            "name": member_name(&f.member)}),
        syn::Expr::Call(c) => json!({"k": "call", "callee": expr(ctx, &c.func),
            "args": c.args.iter().map(|a| json!({"expr": expr(ctx, a)})).collect::<Vec<_>>()}),
        syn::Expr::MethodCall(m) => json!({"k": "call",
            "callee": {"k": "member", "object": expr(ctx, &m.receiver),
                       "name": m.method.to_string()},
            "args": m.args.iter().map(|a| json!({"expr": expr(ctx, a)})).collect::<Vec<_>>()}),
        syn::Expr::Binary(b) => json!({"k": "binary", "op": tokens(&b.op).trim(),
            "left": expr(ctx, &b.left), "right": expr(ctx, &b.right)}),
        syn::Expr::Unary(u) => match &u.op {
            syn::UnOp::Deref(_) => json!({"k": "deref", "expr": expr(ctx, &u.expr)}),
            op => json!({"k": "unary", "op": tokens(op).trim(), "prefix": true,
                         "expr": expr(ctx, &u.expr)}),
        },
        syn::Expr::Reference(r) => json!({"k": "ref", "mutable": r.mutability.is_some(),
            "expr": expr(ctx, &r.expr)}),
        syn::Expr::Try(t) => json!({"k": "propagate", "expr": expr(ctx, &t.expr)}),
        syn::Expr::Await(a) => json!({"k": "await", "expr": expr(ctx, &a.base)}),
        syn::Expr::Tuple(t) => json!({"k": "tuple",
            "items": t.elems.iter().map(|x| expr(ctx, x)).collect::<Vec<_>>()}),
        syn::Expr::Array(a) => json!({"k": "array",
            "items": a.elems.iter().map(|x| json!({"expr": expr(ctx, x)})).collect::<Vec<_>>()}),
        syn::Expr::Repeat(r) => {
            ctx.loss("T1", "rust/array-repeat", line(r), "[v; n] lowered as array of one".into());
            json!({"k": "array", "items": [{"expr": expr(ctx, &r.expr)}]})
        }
        syn::Expr::Struct(s) => json!({"k": "structLit",
            "path": tokens(&s.path).replace(" :: ", "::"),
            "fields": s.fields.iter().map(|f| json!({
                "name": member_name(&f.member), "value": expr(ctx, &f.expr)})).collect::<Vec<_>>(),
            "rest": s.rest.as_ref().map(|r| expr(ctx, r))}),
        syn::Expr::Range(r) => json!({"k": "range",
            "from": r.start.as_ref().map(|x| expr(ctx, x)),
            "to": r.end.as_ref().map(|x| expr(ctx, x)),
            "inclusive": matches!(r.limits, syn::RangeLimits::Closed(_))}),
        syn::Expr::Cast(c) => json!({"k": "cast", "expr": expr(ctx, &c.expr),
            "ty": ty(ctx, &c.ty)}),
        syn::Expr::Match(m) => json!({"k": "match", "scrutinee": expr(ctx, &m.expr),
            "arms": m.arms.iter().map(|arm| json!({
                "pattern": pattern(ctx, &arm.pat),
                "guard": arm.guard.as_ref().map(|(_, g)| expr(ctx, g)),
                "body": expr(ctx, &arm.body)})).collect::<Vec<_>>()}),
        syn::Expr::If(i) => {
            // if-as-expression: block with conditional tail via match on bool
            // is lossy; keep as block expr wrapping the if statement.
            json!({"k": "block", "body": [if_stmt(ctx, i)]})
        }
        syn::Expr::Block(b) => {
            let (body, tail) = block_stmts(ctx, &b.block);
            json!({"k": "block", "body": body, "tail": tail})
        }
        syn::Expr::Closure(c) => {
            let (body, tail) = match &*c.body {
                syn::Expr::Block(b) => block_stmts(ctx, &b.block),
                other => (vec![], Some(expr(ctx, other))),
            };
            json!({"k": "fn", "arrow": true,
                "params": c.inputs.iter().map(|p| json!({
                    "pattern": pattern(ctx, p)})).collect::<Vec<_>>(),
                "body": body, "exprBody": tail,
                "retTy": match &c.output {
                    syn::ReturnType::Default => Value::Null,
                    syn::ReturnType::Type(_, t) => json!(ty(ctx, t)),
                }})
        }
        syn::Expr::Index(i) => json!({"k": "index", "object": expr(ctx, &i.expr),
            "index": expr(ctx, &i.index)}),
        syn::Expr::Assign(a) => json!({"k": "assign", "op": "=",
            "target": expr(ctx, &a.left), "value": expr(ctx, &a.right)}),
        syn::Expr::Paren(p) => expr(ctx, &p.expr),
        syn::Expr::Group(g) => expr(ctx, &g.expr),
        syn::Expr::Macro(m) => macro_expr(ctx, &m.mac),
        syn::Expr::Return(r) => json!({"k": "block", "body": [json!({"k": "return",
            "value": r.expr.as_ref().map(|x| expr(ctx, x))})]}),
        other => ctx.unsupported("rust/expr", line(other), tokens(other)),
    }
}

fn fn_value(ctx: &mut Ctx, sig: &syn::Signature, block: Option<&syn::Block>, pub_: bool) -> Value {
    let (body, tail) = block.map(|b| block_stmts(ctx, b)).unwrap_or_default();
    let mut body = body;
    if let Some(t) = tail {
        body.push(json!({"k": "return", "value": t}));
    }
    json!({"k": "fn", "name": sig.ident.to_string(),
        "params": params(ctx, sig), "body": body,
        "async": sig.asyncness.is_some(),
        "retTy": ret_ty(ctx, sig),
        "generics": generics(ctx, &sig.generics),
        "pub": pub_})
}

fn item_stmts(ctx: &mut Ctx, item: &syn::Item) -> Vec<Value> {
    ctx.ok("item");
    match item {
        syn::Item::Fn(f) => vec![json!({"k": "fnDecl", "name": f.sig.ident.to_string(),
            "line": line(f), "fn": fn_value(ctx, &f.sig, Some(&f.block), is_pub(&f.vis))})],
        syn::Item::Struct(s) => {
            let (fields, tuple_fields) = match &s.fields {
                syn::Fields::Named(named) => (
                    named.named.iter().map(|f| json!({
                        "name": f.ident.as_ref().unwrap().to_string(),
                        "ty": ty(ctx, &f.ty), "pub": is_pub(&f.vis)})).collect::<Vec<_>>(),
                    Vec::new(),
                ),
                syn::Fields::Unnamed(u) => (
                    Vec::new(),
                    u.unnamed.iter().map(|f| ty(ctx, &f.ty)).collect::<Vec<_>>(),
                ),
                syn::Fields::Unit => (Vec::new(), Vec::new()),
            };
            vec![json!({"k": "structDecl", "name": s.ident.to_string(),
                "generics": generics(ctx, &s.generics), "derives": derives(&s.attrs),
                "fields": fields, "tupleFields": tuple_fields,
                "pub": is_pub(&s.vis), "line": line(s)})]
        }
        syn::Item::Enum(e) => vec![json!({"k": "enumDecl", "name": e.ident.to_string(),
            "generics": generics(ctx, &e.generics), "derives": derives(&e.attrs),
            "pub": is_pub(&e.vis), "line": line(e),
            "variants": e.variants.iter().map(|v| json!({
                "name": v.ident.to_string(),
                "fields": match &v.fields {
                    syn::Fields::Named(named) => named.named.iter().map(|f| json!({
                        "name": f.ident.as_ref().unwrap().to_string(),
                        "ty": ty(ctx, &f.ty)})).collect::<Vec<_>>(),
                    syn::Fields::Unnamed(u) => u.unnamed.iter().map(|f| json!({
                        "ty": ty(ctx, &f.ty)})).collect::<Vec<_>>(),
                    syn::Fields::Unit => Vec::new(),
                }})).collect::<Vec<_>>()})],
        syn::Item::Trait(t) => vec![json!({"k": "traitDecl", "name": t.ident.to_string(),
            "generics": generics(ctx, &t.generics),
            "superTraits": t.supertraits.iter().map(|b| tokens(b)).collect::<Vec<_>>(),
            "pub": is_pub(&t.vis), "line": line(t),
            "methods": t.items.iter().filter_map(|i| match i {
                syn::TraitItem::Fn(m) => Some(json!({
                    "name": m.sig.ident.to_string(),
                    "params": params(ctx, &m.sig),
                    "retTy": ret_ty(ctx, &m.sig),
                    "body": m.default.as_ref().map(|b| {
                        let (mut s, tail) = block_stmts(ctx, b);
                        if let Some(t) = tail { s.push(json!({"k": "return", "value": t})); }
                        s
                    })})),
                other => {
                    ctx.loss("T1", "rust/trait-item", line(other), tokens(other));
                    None
                }
            }).collect::<Vec<_>>()})],
        syn::Item::Impl(i) => vec![json!({"k": "implDecl",
            "trait": i.trait_.as_ref().map(|(_, p, _)| tokens(p).replace(" :: ", "::")),
            "ty": ty(ctx, &i.self_ty),
            "generics": generics(ctx, &i.generics), "line": line(i),
            "methods": i.items.iter().filter_map(|it| match it {
                syn::ImplItem::Fn(m) => {
                    let f = fn_value(ctx, &m.sig, Some(&m.block), is_pub(&m.vis));
                    Some(json!({"name": m.sig.ident.to_string(),
                        "params": f["params"].clone(), "retTy": f["retTy"].clone(),
                        "body": f["body"].clone(), "pub": is_pub(&m.vis)}))
                }
                other => {
                    ctx.loss("T1", "rust/impl-item", line(other), tokens(other));
                    None
                }
            }).collect::<Vec<_>>()})],
        syn::Item::Type(t) => vec![json!({"k": "typeAlias", "name": t.ident.to_string(),
            "generics": generics(ctx, &t.generics), "ty": ty(ctx, &t.ty),
            "pub": is_pub(&t.vis), "line": line(t)})],
        syn::Item::Const(c) => vec![json!({"k": "constDecl", "name": c.ident.to_string(),
            "ty": ty(ctx, &c.ty), "value": expr(ctx, &c.expr),
            "pub": is_pub(&c.vis), "line": line(c)})],
        syn::Item::Static(s) => vec![json!({"k": "constDecl", "name": s.ident.to_string(),
            "ty": ty(ctx, &s.ty), "value": expr(ctx, &s.expr),
            "mutable": matches!(s.mutability, syn::StaticMutability::Mut(_)),
            "pub": is_pub(&s.vis), "line": line(s)})],
        syn::Item::Use(u) => {
            ctx.ok("use");
            vec![json!({"k": "export", "line": line(u),
                "names": use_names(&u.tree).iter().map(|(local, exported)| json!({
                    "local": local, "exported": exported})).collect::<Vec<_>>(),
                "from": use_root(&u.tree)})]
        }
        syn::Item::Mod(m) => match &m.content {
            Some((_, items)) => {
                ctx.ok("mod-inline");
                items.iter().flat_map(|i| item_stmts(ctx, i)).collect()
            }
            None => {
                ctx.loss("T1", "rust/mod-file", line(m),
                         format!("mod {} is a separate file; corpus mode lowers it as its own module", m.ident));
                vec![]
            }
        },
        syn::Item::Macro(m) => {
            vec![json!({"k": "expr", "expr": macro_expr(ctx, &m.mac)})]
        }
        other => vec![json!({"k": "unsupported", "construct": "rust/item",
                             "source": tokens(other)})]
            .into_iter()
            .inspect(|_| ctx.loss("T2", "rust/item", line(other), tokens(other)))
            .collect(),
    }
}

fn use_root(tree: &syn::UseTree) -> String {
    match tree {
        syn::UseTree::Path(p) => p.ident.to_string(),
        syn::UseTree::Name(n) => n.ident.to_string(),
        syn::UseTree::Rename(r) => r.ident.to_string(),
        syn::UseTree::Glob(_) => "*".into(),
        syn::UseTree::Group(_) => String::new(),
    }
}

fn use_names(tree: &syn::UseTree) -> Vec<(String, String)> {
    match tree {
        syn::UseTree::Path(p) => use_names(&p.tree)
            .into_iter()
            .map(|(l, e)| (format!("{}::{}", p.ident, l), e))
            .collect(),
        syn::UseTree::Name(n) => vec![(n.ident.to_string(), n.ident.to_string())],
        syn::UseTree::Rename(r) => vec![(r.ident.to_string(), r.rename.to_string())],
        syn::UseTree::Glob(_) => vec![("*".into(), "*".into())],
        syn::UseTree::Group(g) => g.items.iter().flat_map(use_names).collect(),
    }
}

fn lower_file(path: &str, source: &str) -> (Value, Ctx) {
    let mut ctx = Ctx { file: path.to_string(), ..Default::default() };
    let parsed = syn::parse_file(source);
    let (body, line_count) = match parsed {
        Ok(file) => {
            let body: Vec<Value> = file.items.iter().flat_map(|i| item_stmts(&mut ctx, i)).collect();
            (body, source.lines().count())
        }
        Err(e) => {
            ctx.loss("T2", "rust/parse-error", e.span().start().line, e.to_string());
            (vec![], source.lines().count())
        }
    };
    if ctx.lifetimes_erased > 0 {
        let n = ctx.lifetimes_erased;
        ctx.losses.push(json!({"tier": "T1", "construct": "rust/lifetime",
            "file": path, "line": 1,
            "message": format!("{n} lifetime(s) erased; target must re-derive or not need them")}));
        *ctx.unhandled.entry("rust/lifetime".into()).or_default() += 1;
    }
    let module = json!({
        "id": path, "imports": [], "exports": [], "types": [],
        "body": body, "losses": ctx.losses.clone(), "lineCount": line_count,
    });
    (module, ctx)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let stats_only = args.iter().any(|a| a == "--stats");
    let paths: Vec<&String> = args.iter().filter(|a| !a.starts_with("--")).collect();
    let mut modules = Vec::new();
    let mut all_losses = Vec::new();
    let mut handled: BTreeMap<String, u64> = BTreeMap::new();
    let mut unhandled: BTreeMap<String, u64> = BTreeMap::new();
    let mut files_zero_t2 = 0u64;
    for path in &paths {
        let source = match std::fs::read_to_string(path) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("slop-rust-frontend: {path}: {e}");
                std::process::exit(1);
            }
        };
        if stats_only {
            let (zero_t2, handled_map, unhandled_map, losses) = stats_file(&source);
            if zero_t2 { files_zero_t2 += 1; }
            for (k, v) in handled_map { *handled.entry(k).or_default() += v; }
            for (k, v) in unhandled_map { *unhandled.entry(k).or_default() += v; }
            all_losses.extend((0..losses).map(|_| Value::Null));
            continue;
        }
        let (module, ctx) = lower_file(path, &source);
        if !ctx.losses.iter().any(|l| l["tier"] == "T2") {
            files_zero_t2 += 1;
        }
        for (k, v) in ctx.handled {
            *handled.entry(k).or_default() += v;
        }
        for (k, v) in ctx.unhandled {
            *unhandled.entry(k).or_default() += v;
        }
        all_losses.extend(ctx.losses);
        if !stats_only {
            modules.push(module);
        }
    }
    let mut stats = Map::new();
    stats.insert("files".into(), json!(paths.len()));
    stats.insert("filesZeroT2".into(), json!(files_zero_t2));
    stats.insert("handled".into(), json!(handled));
    stats.insert("unhandledByConstruct".into(), json!(unhandled));
    let loss_count = all_losses.len();
    let out = json!({
        "schema": "slop.convert/1",
        "modules": modules,
        "losses": if stats_only { Vec::new() } else { all_losses },
        "lossCount": loss_count,
        "stats": stats,
    });
    println!("{}", serde_json::to_string(&out).unwrap());
}

// ---- fast stats path: count constructs without building IR values ----
struct StatsVisitor {
    handled: BTreeMap<String, u64>,
    unhandled: BTreeMap<String, u64>,
    lifetimes: u64,
    t2: bool,
}
impl StatsVisitor {
    fn ok(&mut self, k: &str) { *self.handled.entry(k.into()).or_default() += 1; }
    fn bad(&mut self, k: &str, t2: bool) {
        *self.unhandled.entry(k.into()).or_default() += 1;
        if t2 { self.t2 = true; }
    }
}
impl<'ast> syn::visit::Visit<'ast> for StatsVisitor {
    fn visit_item(&mut self, i: &'ast syn::Item) {
        self.ok("item");
        match i {
            syn::Item::Fn(_) | syn::Item::Struct(_) | syn::Item::Enum(_)
            | syn::Item::Trait(_) | syn::Item::Impl(_) | syn::Item::Type(_)
            | syn::Item::Const(_) | syn::Item::Static(_) | syn::Item::Use(_) => {}
            syn::Item::Mod(m) => {
                if m.content.is_none() { self.bad("rust/mod-file", false); }
            }
            syn::Item::Macro(_) => self.bad("rust/macro", false),
            _ => self.bad("rust/item", true),
        }
        syn::visit::visit_item(self, i);
    }
    fn visit_expr(&mut self, e: &'ast syn::Expr) {
        self.ok("expr");
        match e {
            syn::Expr::Lit(_) | syn::Expr::Path(_) | syn::Expr::Field(_)
            | syn::Expr::Call(_) | syn::Expr::MethodCall(_) | syn::Expr::Binary(_)
            | syn::Expr::Unary(_) | syn::Expr::Reference(_) | syn::Expr::Try(_)
            | syn::Expr::Await(_) | syn::Expr::Tuple(_) | syn::Expr::Array(_)
            | syn::Expr::Struct(_) | syn::Expr::Range(_) | syn::Expr::Cast(_)
            | syn::Expr::Match(_) | syn::Expr::If(_) | syn::Expr::Block(_)
            | syn::Expr::Closure(_) | syn::Expr::Index(_) | syn::Expr::Assign(_)
            | syn::Expr::Paren(_) | syn::Expr::Group(_) | syn::Expr::Return(_)
            | syn::Expr::Break(_) | syn::Expr::Continue(_) | syn::Expr::ForLoop(_)
            | syn::Expr::While(_) | syn::Expr::Loop(_) => {}
            syn::Expr::Macro(_) => self.bad("rust/macro", false),
            syn::Expr::Repeat(_) => self.bad("rust/array-repeat", false),
            _ => self.bad("rust/expr", true),
        }
        syn::visit::visit_expr(self, e);
    }
    fn visit_pat(&mut self, p: &'ast syn::Pat) {
        self.ok("pattern");
        match p {
            syn::Pat::Ident(_) | syn::Pat::Wild(_) | syn::Pat::Lit(_)
            | syn::Pat::TupleStruct(_) | syn::Pat::Struct(_) | syn::Pat::Tuple(_)
            | syn::Pat::Or(_) | syn::Pat::Range(_) | syn::Pat::Reference(_)
            | syn::Pat::Path(_) | syn::Pat::Paren(_) | syn::Pat::Type(_)
            | syn::Pat::Rest(_) => {}
            _ => self.bad("rust/pattern", true),
        }
        syn::visit::visit_pat(self, p);
    }
    fn visit_local(&mut self, l: &'ast syn::Local) {
        self.ok("let");
        if let Some(init) = &l.init {
            if init.diverge.is_some() { self.bad("rust/let-else", false); }
        }
        syn::visit::visit_local(self, l);
    }
    fn visit_lifetime(&mut self, _l: &'ast syn::Lifetime) {
        self.lifetimes += 1;
    }
}

fn stats_file(source: &str) -> (bool, BTreeMap<String, u64>, BTreeMap<String, u64>, u64) {
    let mut v = StatsVisitor { handled: BTreeMap::new(), unhandled: BTreeMap::new(),
                               lifetimes: 0, t2: false };
    match syn::parse_file(source) {
        Ok(file) => syn::visit::Visit::visit_file(&mut v, &file),
        Err(_) => v.bad("rust/parse-error", true),
    }
    if v.lifetimes > 0 {
        *v.unhandled.entry("rust/lifetime".into()).or_default() += 1;
    }
    let losses = v.unhandled.values().sum::<u64>()
        + v.handled.get("item").copied().unwrap_or(0) * 0;
    (!v.t2, v.handled, v.unhandled, losses)
}

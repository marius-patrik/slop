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
//! re-derive them). Common declarative macros expand to neutral IR
//! (vec!/matches!/format!) or carry parsed args for preset templates
//! (panic!/assert family); every other macro is classified by name
//! (`rust/macro-<name>`, T1) so corpus counts name the actual blocker.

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
        let snippet: String = source.chars().take(120).collect();
        self.loss("T2", construct, line,
                  format!("not lowered: {construct}: {snippet}"));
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
        syn::Pat::Slice(ps) => json!({"k": "array",
            "items": ps.elems.iter().map(|e| match e {
                syn::Pat::Rest(_) => Value::Null,
                other => pattern(ctx, other),
            }).collect::<Vec<_>>()}),
        syn::Pat::Const(pc) => {
            // const { .. } pattern: single tail literal/path only
            match pc.block.stmts.as_slice() {
                [syn::Stmt::Expr(syn::Expr::Lit(l), None)] =>
                    json!({"k": "litPat", "value": lit_value(&l.lit)}),
                [syn::Stmt::Expr(other, None)] => json!({"k": "variant",
                    "path": tokens(other).replace(" :: ", "::"), "fields": []}),
                _ => {
                    ctx.loss("T1", "rust/pattern-const", line(pc), tokens(pc));
                    json!({"k": "wildcard"})
                }
            }
        }
        syn::Pat::Macro(pm) => {
            let name = macro_leaf(&pm.mac);
            ctx.loss("T1", &format!("rust/pattern-macro-{name}"), line(pm),
                     format!("pattern macro {name}! not expanded; wildcard emitted"));
            json!({"k": "wildcard"})
        }
        other => {
            ctx.loss("T2", "rust/pattern-verbatim", line(other), tokens(other));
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
                if matches!(e, syn::Expr::Verbatim(v)
                    if v.to_string().trim().trim_matches(';').is_empty()) {
                    // empty statement: no IR node
                } else if last && semi.is_none() && !is_stmt_expr(e) {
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
            "label": b.label.as_ref().map(|l| l.ident.to_string()),
            "value": b.expr.as_ref().map(|x| expr(ctx, x))}),
        syn::Expr::Continue(c) => json!({"k": "continue",
            "label": c.label.as_ref().map(|l| l.ident.to_string())}),
        syn::Expr::If(i) => if_stmt(ctx, i),
        syn::Expr::ForLoop(f) => json!({"k": "forOf",
            "left": {"k": "var", "kind": "let", "decls": [{"pattern": pattern(ctx, &f.pat)}]},
            "right": expr(ctx, &f.expr),
            "body": block_stmts(ctx, &f.body).0}),
        syn::Expr::While(w) => match &*w.cond {
            // while let pat = scrut { body } == loop { match scrut {
            //   pat => body, _ => break } }
            syn::Expr::Let(l) => {
                let (body, tail) = block_stmts(ctx, &w.body);
                let mut body = body;
                if let Some(t) = tail { body.push(json!({"k": "expr", "expr": t})); }
                json!({"k": "while", "cond": {"k": "lit", "value": true},
                    "body": [json!({"k": "expr", "expr": {"k": "match",
                        "scrutinee": expr(ctx, &l.expr),
                        "arms": [
                            {"pattern": pattern(ctx, &l.pat), "guard": Value::Null,
                             "body": {"k": "block", "body": body, "tail": Value::Null}},
                            {"pattern": {"k": "wildcard"}, "guard": Value::Null,
                             "body": {"k": "block", "body": [
                                 {"k": "break", "label": Value::Null, "value": Value::Null}],
                                 "tail": Value::Null}},
                        ]}})]})
            }
            _ => json!({"k": "while", "cond": expr(ctx, &w.cond),
                "body": block_stmts(ctx, &w.body).0}),
        },
        syn::Expr::Loop(l) => json!({"k": "while", "cond": {"k": "lit", "value": true},
            "body": block_stmts(ctx, &l.body).0}),
        _ => json!({"k": "expr", "expr": expr(ctx, e)}),
    }
}

fn if_stmt(ctx: &mut Ctx, i: &syn::ExprIf) -> Value {
    // if let pat = scrut { then } else { els } and let-chains
    // (if let .. && cond) desugar to match, the one neutral form every
    // preset emits; bindings stay scoped to the then arm.
    if let syn::Expr::Let(l) = &*i.cond {
        return let_match_stmt(ctx, l, i);
    }
    if let syn::Expr::Binary(b) = &*i.cond {
        if matches!(b.op, syn::BinOp::And(_)) {
            if let syn::Expr::Let(l) = &*b.left {
                let inner = syn::ExprIf {
                    attrs: vec![], if_token: i.if_token, cond: b.right.clone(),
                    then_branch: i.then_branch.clone(),
                    else_branch: i.else_branch.clone(),
                };
                let outer = syn::ExprIf {
                    attrs: vec![], if_token: i.if_token,
                    cond: b.left.clone(),
                    then_branch: syn::Block {
                        brace_token: i.then_branch.brace_token,
                        stmts: vec![syn::Stmt::Expr(
                            syn::Expr::If(inner), None)],
                    },
                    else_branch: i.else_branch.clone(),
                };
                return let_match_stmt(ctx, l, &outer);
            }
        }
    }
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

fn let_match_stmt(ctx: &mut Ctx, l: &syn::ExprLet, i: &syn::ExprIf) -> Value {
    // Arm bodies keep their tail as the block tail: if-let in value
    // position must carry the branch value through the match.
    let (then, then_tail) = block_stmts(ctx, &i.then_branch);
    let (els, els_tail): (Vec<Value>, Option<Value>) = match &i.else_branch {
        Some((_, e)) => match &**e {
            syn::Expr::If(nested) => (vec![if_stmt(ctx, nested)], None),
            syn::Expr::Block(b) => block_stmts(ctx, &b.block),
            other => (vec![expr_stmt(ctx, other)], None),
        },
        None => (vec![], None),
    };
    json!({"k": "expr", "expr": {"k": "match",
        "scrutinee": expr(ctx, &l.expr),
        "arms": [
            {"pattern": pattern(ctx, &l.pat), "guard": Value::Null,
             "body": {"k": "block", "body": then, "tail": then_tail}},
            {"pattern": {"k": "wildcard"}, "guard": Value::Null,
             "body": {"k": "block", "body": els, "tail": els_tail}},
        ]}})
}

/// Leaf name of a macro path (`std::vec` -> `vec`).
fn macro_leaf(mac: &syn::Macro) -> String {
    mac.path.segments.last()
        .map(|s| s.ident.to_string()).unwrap_or_default()
}

/// Macros whose expansion is neutral IR (vec/matches/format) or parsed
/// args a preset template renders (panic/assert family). Everything
/// else is classified `rust/macro-<name>` (T1) — named, counted, never
/// silently dropped. Shared by lowering and the stats visitor so the
/// corpus numbers describe the same classification the IR carries.
const TEMPLATED_MACROS: &[&str] = &[
    "panic", "todo", "unimplemented", "unreachable",
    "assert", "assert_eq", "assert_ne",
    "debug_assert", "debug_assert_eq", "debug_assert_ne",
];

fn split_top_level(tokens: &proc_macro2::TokenStream, sep: char)
    -> Vec<proc_macro2::TokenStream>
{
    let mut parts: Vec<proc_macro2::TokenStream> = vec![Default::default()];
    for tt in tokens.clone() {
        match &tt {
            proc_macro2::TokenTree::Punct(p) if p.as_char() == sep => {
                parts.push(Default::default());
            }
            _ => parts.last_mut().unwrap().extend([tt]),
        }
    }
    parts
}

fn parse_expr_tokens(ts: proc_macro2::TokenStream) -> Option<syn::Expr> {
    syn::parse2::<syn::Expr>(raw_keyword_segments(ts)).ok()
}

/// rustc accepts keyword path segments (`crate::box::r#box` in
/// generated code); syn's expression parser rejects a bare `box`
/// segment. Rewrite bare keyword idents to raw idents token-wise —
/// inside macro tokens a bare `box` is a path segment, never a value.
fn raw_keyword_segments(ts: proc_macro2::TokenStream)
    -> proc_macro2::TokenStream
{
    ts.into_iter().map(|tt| match tt {
        proc_macro2::TokenTree::Ident(id) if id == "box" =>
            proc_macro2::TokenTree::Ident(
                proc_macro2::Ident::new_raw("box", id.span())),
        proc_macro2::TokenTree::Group(g) =>
            proc_macro2::TokenTree::Group(proc_macro2::Group::new(
                g.delimiter(), raw_keyword_segments(g.stream()))),
        other => other,
    }).collect()
}

fn parse_macro_args(mac: &syn::Macro) -> Option<Vec<syn::Expr>> {
    if mac.tokens.is_empty() { return Some(vec![]); }
    let mut out = Vec::new();
    for part in split_top_level(&mac.tokens, ',') {
        if part.is_empty() { continue; } // trailing comma
        out.push(parse_expr_tokens(part)?);
    }
    Some(out)
}

struct MatchesArgs {
    scrutinee: syn::Expr,
    pat: syn::Pat,
    guard: Option<syn::Expr>,
}
struct MatchesRest { pat: syn::Pat, guard: Option<syn::Expr> }
impl syn::parse::Parse for MatchesRest {
    fn parse(input: syn::parse::ParseStream) -> syn::Result<Self> {
        let pat = syn::Pat::parse_multi_with_leading_vert(input)?;
        let guard = if input.peek(syn::Token![if]) {
            input.parse::<syn::Token![if]>()?;
            Some(input.parse::<syn::Expr>()?)
        } else { None };
        Ok(MatchesRest { pat, guard })
    }
}
fn parse_matches(mac: &syn::Macro) -> Option<MatchesArgs> {
    let parts = split_top_level(&mac.tokens, ',');
    let (first, rest) = parts.split_first()?;
    if rest.is_empty() { return None; }
    let scrutinee = parse_expr_tokens(first.clone())?;
    let mut rest_ts = proc_macro2::TokenStream::new();
    for (i, part) in rest.iter().enumerate() {
        if i > 0 {
            rest_ts.extend([proc_macro2::TokenTree::Punct(
                proc_macro2::Punct::new(',', proc_macro2::Spacing::Alone))]);
        }
        rest_ts.extend(part.clone());
    }
    let rest = syn::parse2::<MatchesRest>(rest_ts).ok()?;
    Some(MatchesArgs { scrutinee, pat: rest.pat, guard: rest.guard })
}

struct VecRepeat { value: syn::Expr, count: syn::Expr }
fn parse_vec_repeat(mac: &syn::Macro) -> Option<VecRepeat> {
    let parts = split_top_level(&mac.tokens, ';');
    if parts.len() != 2 { return None; }
    Some(VecRepeat {
        value: parse_expr_tokens(parts[0].clone())?,
        count: parse_expr_tokens(parts[1].clone())?,
    })
}

/// format!("lit {} {name} {0:?}", args..) -> IR template parts.
/// Literal args inline as text (Blood interpolation of an untyped
/// literal does not check); a non-empty format spec is a named T1
/// (`rust/format-spec`): Display/Debug distinction is not in the IR.
fn format_template(ctx: &mut Ctx, mac: &syn::Macro) -> Option<Value> {
    let args = parse_macro_args(mac)?;
    let (first, rest) = args.split_first()?;
    let fmt = match first {
        syn::Expr::Lit(l) => match &l.lit {
            syn::Lit::Str(s) => s.value(),
            _ => return None,
        },
        _ => return None,
    };
    let mut positional: Vec<&syn::Expr> = Vec::new();
    let mut named: std::collections::BTreeMap<String, &syn::Expr> =
        std::collections::BTreeMap::new();
    for a in rest {
        match a {
            syn::Expr::Assign(asg) => match &*asg.left {
                syn::Expr::Path(p) if p.path.segments.len() == 1 => {
                    named.insert(p.path.segments[0].ident.to_string(),
                                 &asg.right);
                }
                _ => positional.push(a),
            },
            _ => positional.push(a),
        }
    }
    let mut parts: Vec<Value> = Vec::new();
    let mut text = String::new();
    let mut next_pos = 0usize;
    let chars: Vec<char> = fmt.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '{' if chars.get(i + 1) == Some(&'{') => { text.push('{'); i += 2; }
            '}' if chars.get(i + 1) == Some(&'}') => { text.push('}'); i += 2; }
            '{' => {
                let close = chars[i..].iter().position(|c| *c == '}')? + i;
                let hole: String = chars[i + 1..close].iter().collect();
                let (selector, spec) = match hole.split_once(':') {
                    Some((sel, spec)) => (sel, spec),
                    None => (hole.as_str(), ""),
                };
                if !spec.is_empty() {
                    ctx.loss("T1", "rust/format-spec", line(mac),
                        format!("format spec :{spec} not in IR; value interpolated plain"));
                }
                let arg: Option<&syn::Expr> = if selector.is_empty() {
                    let a = positional.get(next_pos).copied();
                    next_pos += 1;
                    a
                } else if let Ok(idx) = selector.parse::<usize>() {
                    positional.get(idx).copied()
                } else {
                    named.get(selector).copied()
                };
                if !text.is_empty() {
                    parts.push(json!(std::mem::take(&mut text)));
                }
                match arg {
                    Some(syn::Expr::Lit(l)) => {
                        parts.push(json!(match &l.lit {
                            syn::Lit::Str(s) => s.value(),
                            other => tokens(other),
                        }));
                    }
                    Some(e) => parts.push(expr(ctx, e)),
                    None if !selector.is_empty()
                        && selector.parse::<usize>().is_err() => {
                        // captured identifier {name} with no argument
                        parts.push(json!({"k": "name", "name": selector}));
                    }
                    None => return None,
                }
                i = close + 1;
            }
            c => { text.push(c); i += 1; }
        }
    }
    if !text.is_empty() || parts.is_empty() {
        parts.push(json!(text));
    }
    Some(json!({"k": "template", "parts": parts}))
}

fn macro_expr(ctx: &mut Ctx, mac: &syn::Macro) -> Value {
    let name = macro_leaf(mac);
    let expanded = match name.as_str() {
        "vec" => {
            if let Some(rep) = parse_vec_repeat(mac) {
                Some(json!({"k": "array", "list": true,
                    "items": [{"expr": expr(ctx, &rep.value)}],
                    "repeat": expr(ctx, &rep.count)}))
            } else {
                parse_macro_args(mac).map(|args| json!({
                    "k": "array", "list": true,
                    "items": args.iter()
                        .map(|a| json!({"expr": expr(ctx, a)}))
                        .collect::<Vec<_>>()}))
            }
        }
        "matches" => parse_matches(mac)
            .map(|m| json!({"k": "match",
                "scrutinee": expr(ctx, &m.scrutinee),
                "arms": [
                    {"pattern": pattern(ctx, &m.pat),
                     "guard": m.guard.as_ref().map(|g| expr(ctx, g)),
                     "body": {"k": "lit", "value": true}},
                    {"pattern": {"k": "wildcard"}, "guard": Value::Null,
                     "body": {"k": "lit", "value": false}},
                ]})),
        "format" => format_template(ctx, mac),
        _ => None,
    };
    if let Some(v) = expanded {
        ctx.ok(&format!("macro-{name}"));
        return v;
    }
    if TEMPLATED_MACROS.contains(&name.as_str()) {
        if let Some(args) = parse_macro_args(mac) {
            ctx.ok(&format!("macro-{name}"));
            return json!({"k": "macro", "name": name,
                "tokens": mac.tokens.to_string(),
                "args": args.iter().map(|a| expr(ctx, a)).collect::<Vec<_>>()});
        }
    }
    let full = tokens(&mac.path).replace(" :: ", "::");
    let snippet: String = mac.tokens.to_string().chars().take(160).collect();
    ctx.loss("T1", &format!("rust/macro-{name}"), line(mac),
             format!("macro {full}! not expanded; carried as tokens, target preset must name it: {snippet}"));
    json!({"k": "macro", "name": full, "tokens": mac.tokens.to_string()})
}

fn expr(ctx: &mut Ctx, e: &syn::Expr) -> Value {
    ctx.ok("expr");
    match e {
        syn::Expr::Lit(l) => json!({"k": "lit", "value": lit_value(&l.lit),
            "float": matches!(l.lit, syn::Lit::Float(_))}),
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
            // if-as-expression: IR cond when both branches are a single
            // tail expression and the condition is not a let; otherwise
            // a block wrapping the if statement (value not carried).
            fn tail_of<'a>(b: &'a syn::Block) -> Option<&'a syn::Expr> {
                match b.stmts.as_slice() {
                    [syn::Stmt::Expr(e, None)] => Some(e),
                    _ => None,
                }
            }
            let els_tail = i.else_branch.as_ref().and_then(|(_, e)| match &**e {
                syn::Expr::Block(b) => tail_of(&b.block),
                syn::Expr::If(_) => Some(&**e),
                _ => None,
            });
            // if-let in value position: the desugared match IS the
            // value; wrapping it in a block statement would drop it.
            let let_cond = matches!(&*i.cond, syn::Expr::Let(_))
                || matches!(&*i.cond, syn::Expr::Binary(b)
                    if matches!(b.op, syn::BinOp::And(_))
                    && matches!(&*b.left, syn::Expr::Let(_)));
            if let_cond {
                return if_stmt(ctx, i)["expr"].clone();
            }
            match (tail_of(&i.then_branch), els_tail) {
                (Some(then), Some(els))
                    if !matches!(&*i.cond, syn::Expr::Let(_)) =>
                    json!({"k": "cond", "cond": expr(ctx, &i.cond),
                        "then": expr(ctx, then), "else": expr(ctx, els)}),
                _ => json!({"k": "block", "body": [if_stmt(ctx, i)],
                            "tail": Value::Null}),
            }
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
        // Control-flow expressions lower to a block wrapping the same
        // statement form; break values ride the break statement.
        syn::Expr::Loop(_) | syn::Expr::While(_) | syn::Expr::ForLoop(_)
        | syn::Expr::Break(_) | syn::Expr::Continue(_) =>
            json!({"k": "block", "body": [expr_stmt(ctx, e)], "tail": Value::Null}),
        syn::Expr::Const(c) => {
            let (body, tail) = block_stmts(ctx, &c.block);
            json!({"k": "block", "body": body, "tail": tail})
        }
        syn::Expr::Async(a) => {
            ctx.loss("T1", "rust/async-block", line(a),
                "async block lowered as plain block; future/task semantics are the target's".into());
            let (body, tail) = block_stmts(ctx, &a.block);
            json!({"k": "block", "body": body, "tail": tail})
        }
        syn::Expr::Unsafe(u) => {
            ctx.loss("T1", "rust/unsafe", line(u),
                "unsafe block lowered as plain block; unsafe obligations named, not checked".into());
            let (body, tail) = block_stmts(ctx, &u.block);
            json!({"k": "block", "body": body, "tail": tail})
        }
        syn::Expr::TryBlock(t) => {
            ctx.loss("T1", "rust/try-block", line(t),
                "try block lowered as plain block; Result wrapping is the target's".into());
            let (body, tail) = block_stmts(ctx, &t.block);
            json!({"k": "block", "body": body, "tail": tail})
        }
        syn::Expr::Let(l) => {
            // let in value position (if/while-let desugar in stmt
            // position); bindings do not escape this match.
            ctx.loss("T1", "rust/let-expr", line(l),
                "let expression lowered to match bool; bindings scoped to the arm".into());
            json!({"k": "match", "scrutinee": expr(ctx, &l.expr),
                "arms": [
                    {"pattern": pattern(ctx, &l.pat), "guard": Value::Null,
                     "body": {"k": "lit", "value": true}},
                    {"pattern": {"k": "wildcard"}, "guard": Value::Null,
                     "body": {"k": "lit", "value": false}},
                ]})
        }
        syn::Expr::Yield(y) => {
            ctx.loss("T1", "rust/yield", line(y),
                "yield lowered to its value; generator semantics named".into());
            y.expr.as_ref().map(|x| expr(ctx, x))
                .unwrap_or_else(|| json!({"k": "tuple", "items": []}))
        }
        syn::Expr::Infer(_) => {
            ctx.loss("T1", "rust/infer", line(e),
                "inferred placeholder lowered to _".into());
            json!({"k": "name", "name": "_"})
        }
        syn::Expr::RawAddr(r) => {
            ctx.loss("T1", "rust/raw-addr", line(r),
                "raw address lowered to reference".into());
            json!({"k": "ref", "mutable": matches!(r.mutability,
                syn::PointerMutability::Mut(_)), "expr": expr(ctx, &r.expr)})
        }
        syn::Expr::Verbatim(v) if v.to_string().trim().trim_matches(';').is_empty() =>
            // empty statement (`;;` in generated code): no semantics
            json!({"k": "tuple", "items": []}),
        other => ctx.unsupported("rust/expr-verbatim", line(other), tokens(other)),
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
                    "async": m.sig.asyncness.is_some(),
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
                        "async": f["async"].clone(),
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
            if let Some(ident) = &m.ident {
                // macro_rules! definition: named, not expanded; call
                // sites of the defined macro classify by their name.
                ctx.loss("T1", "rust/macro-rules", line(m),
                    format!("macro_rules! {ident} definition not expanded"));
                vec![]
            } else {
                vec![json!({"k": "expr", "expr": macro_expr(ctx, &m.mac)})]
            }
        }
        syn::Item::Union(u) => {
            ctx.loss("T1", "rust/union", line(u),
                "union lowered as struct; overlapping fields named".into());
            vec![json!({"k": "structDecl", "name": u.ident.to_string(),
                "generics": generics(ctx, &u.generics), "derives": derives(&u.attrs),
                "fields": u.fields.named.iter().map(|f| json!({
                    "name": f.ident.as_ref().unwrap().to_string(),
                    "ty": ty(ctx, &f.ty), "pub": is_pub(&f.vis)})).collect::<Vec<_>>(),
                "tupleFields": [], "pub": is_pub(&u.vis), "line": line(u)})]
        }
        syn::Item::ExternCrate(ec) => {
            ctx.loss("T1", "rust/extern-crate", line(ec),
                format!("extern crate {} has no IR form; paths must qualify", ec.ident));
            vec![]
        }
        syn::Item::TraitAlias(ta) => {
            ctx.loss("T1", "rust/trait-alias", line(ta),
                "trait alias lowered as type alias over its bounds".into());
            vec![json!({"k": "typeAlias", "name": ta.ident.to_string(),
                "generics": generics(ctx, &ta.generics),
                "ty": ta.bounds.iter().map(|b| tokens(b)).collect::<Vec<_>>().join(" + "),
                "pub": is_pub(&ta.vis), "line": line(ta)})]
        }
        syn::Item::ForeignMod(fm) => {
            ctx.loss("T2", "rust/foreign-mod", line(fm),
                "extern block not lowered; FFI surface named".into());
            vec![json!({"k": "unsupported", "construct": "rust/foreign-mod",
                         "source": tokens(fm)})]
        }
        other => vec![json!({"k": "unsupported", "construct": "rust/item-verbatim",
                             "source": tokens(other)})]
            .into_iter()
            .inspect(|_| ctx.loss("T2", "rust/item-verbatim", line(other), tokens(other)))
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
impl StatsVisitor {
    /// Mirror of macro_expr classification: expanded/templated macros
    /// count handled by name and their argument expressions are
    /// visited; anything else is `rust/macro-<name>` (T1).
    fn macro_class(&mut self, mac: &syn::Macro) {
        let name = macro_leaf(mac);
        let visit_args = |v: &mut Self, args: &[syn::Expr]| {
            for a in args { syn::visit::Visit::visit_expr(v, a); }
        };
        match name.as_str() {
            "vec" => {
                if let Some(rep) = parse_vec_repeat(mac) {
                    self.ok("macro-vec");
                    visit_args(self, &[rep.value, rep.count]);
                } else if let Some(args) = parse_macro_args(mac) {
                    self.ok("macro-vec");
                    visit_args(self, &args);
                } else { self.bad("rust/macro-vec", false); }
            }
            "matches" => {
                if let Some(m) = parse_matches(mac) {
                    self.ok("macro-matches");
                    syn::visit::Visit::visit_expr(self, &m.scrutinee);
                    syn::visit::Visit::visit_pat(self, &m.pat);
                    if let Some(g) = &m.guard {
                        syn::visit::Visit::visit_expr(self, g);
                    }
                } else { self.bad("rust/macro-matches", false); }
            }
            "format" => {
                // format_template also records format-spec losses in
                // lowering; stats counts the macro handled and visits
                // args (spec losses are per-hole, lowering-only).
                if let Some(args) = parse_macro_args(mac) {
                    let is_str = matches!(args.first(),
                        Some(syn::Expr::Lit(l)) if matches!(l.lit, syn::Lit::Str(_)));
                    if is_str {
                        self.ok("macro-format");
                        visit_args(self, &args[1..]);
                    } else { self.bad("rust/macro-format", false); }
                } else { self.bad("rust/macro-format", false); }
            }
            _ if TEMPLATED_MACROS.contains(&name.as_str()) => {
                if let Some(args) = parse_macro_args(mac) {
                    self.ok(&format!("macro-{name}"));
                    visit_args(self, &args);
                } else {
                    self.bad(&format!("rust/macro-{name}"), false);
                }
            }
            _ => self.bad(&format!("rust/macro-{name}"), false),
        }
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
            syn::Item::Macro(m) => {
                if m.ident.is_some() {
                    self.bad("rust/macro-rules", false);
                    return;
                }
                self.macro_class(&m.mac);
                return;
            }
            syn::Item::Union(_) => self.bad("rust/union", false),
            syn::Item::ExternCrate(_) => self.bad("rust/extern-crate", false),
            syn::Item::TraitAlias(_) => self.bad("rust/trait-alias", false),
            syn::Item::ForeignMod(_) => self.bad("rust/foreign-mod", true),
            _ => self.bad("rust/item-verbatim", true),
        }
        syn::visit::visit_item(self, i);
    }
    fn visit_stmt_macro(&mut self, m: &'ast syn::StmtMacro) {
        self.macro_class(&m.mac);
    }
    fn visit_expr(&mut self, e: &'ast syn::Expr) {
        self.ok("expr");
        match e {
            syn::Expr::Macro(m) => {
                self.macro_class(&m.mac);
                return;
            }
            syn::Expr::Lit(_) | syn::Expr::Path(_) | syn::Expr::Field(_)
            | syn::Expr::Call(_) | syn::Expr::MethodCall(_) | syn::Expr::Binary(_)
            | syn::Expr::Unary(_) | syn::Expr::Reference(_) | syn::Expr::Try(_)
            | syn::Expr::Await(_) | syn::Expr::Tuple(_) | syn::Expr::Array(_)
            | syn::Expr::Struct(_) | syn::Expr::Range(_) | syn::Expr::Cast(_)
            | syn::Expr::Match(_) | syn::Expr::If(_) | syn::Expr::Block(_)
            | syn::Expr::Closure(_) | syn::Expr::Index(_) | syn::Expr::Assign(_)
            | syn::Expr::Paren(_) | syn::Expr::Group(_) | syn::Expr::Return(_)
            | syn::Expr::Break(_) | syn::Expr::Continue(_) | syn::Expr::ForLoop(_)
            | syn::Expr::While(_) | syn::Expr::Loop(_) | syn::Expr::Const(_) => {}
            syn::Expr::Repeat(_) => self.bad("rust/array-repeat", false),
            syn::Expr::Async(_) => self.bad("rust/async-block", false),
            syn::Expr::Unsafe(_) => self.bad("rust/unsafe", false),
            syn::Expr::TryBlock(_) => self.bad("rust/try-block", false),
            syn::Expr::Let(_) => {
                // if/while-let desugar exactly in stmt position; the
                // visitor cannot see position, so let counts handled
                // here and lowering names value-position lets T1.
            }
            syn::Expr::Verbatim(v) if v.to_string().trim().trim_matches(';').is_empty() => {}
            syn::Expr::Yield(_) => self.bad("rust/yield", false),
            syn::Expr::Infer(_) => self.bad("rust/infer", false),
            syn::Expr::RawAddr(_) => self.bad("rust/raw-addr", false),
            _ => self.bad("rust/expr-verbatim", true),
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
            | syn::Pat::Rest(_) | syn::Pat::Slice(_) | syn::Pat::Const(_) => {}
            syn::Pat::Macro(pm) => {
                self.bad(&format!("rust/pattern-macro-{}", macro_leaf(&pm.mac)), false);
                return;
            }
            _ => self.bad("rust/pattern-verbatim", true),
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

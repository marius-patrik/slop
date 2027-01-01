//! Mirror of the canonical `slop.convert/1` IR defined in
//! `src/convert/ir.ts` (frontend track) per docs/ONE-CONVERSION.md.
//! This is the ONLY module that should change when tag names align.
//!
//! Tags implemented (expression `k`): lit, ident, array, object, spread,
//! member, index, call, new, fn, binary, unary, cond, assign, update,
//! template, jsx, await, sequence, typeof (as unary op).
//! Tags implemented (statement `k`): expr, return, let/const/var, if, for,
//! forOf, forIn, while, doWhile, block, break, continue, throw, try, switch,
//! fnDecl, empty.
//! Tags this runtime NEEDS that ONE-CONVERSION.md does not yet name:
//!   - `jsx` with `tagExpr` (dynamic component / context provider tags)
//!   - destructuring `pattern` on let/const/var and fn params
//!   - `spread` in array/object/call argument position
//!   - optional chaining flag `optional: true` on member/index/call
//!   - labels are NOT supported (named loss at conversion time)
//! Unknown tags deserialize as `Expr::Unknown`/`Stmt::Unknown` and fail at
//! evaluation with a named error — never silently skipped.

use serde::Deserialize;
use serde_json::Value as Json;

#[derive(Debug, Clone, Deserialize, Default)]
pub struct Bundle {
    pub schema: String,
    #[serde(default)]
    pub modules: Vec<Module>,
    #[serde(default)]
    pub components: Vec<Component>,
    #[serde(default)]
    pub functions: Vec<FunctionDef>,
    #[serde(default)]
    pub procedures: Vec<Procedure>,
    #[serde(default)]
    pub styles: Json,
    #[serde(default)]
    pub losses: Vec<Loss>,
    /// Entry component id; falls back to first component.
    #[serde(default)]
    pub entry: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct Module {
    pub id: String,
    #[serde(default)]
    pub imports: Vec<Import>,
    #[serde(default)]
    pub exports: Vec<String>,
    #[serde(default)]
    pub body: Vec<Stmt>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct Import {
    pub name: String,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub kind: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct Component {
    pub id: String,
    #[serde(default)]
    pub module: String,
    pub name: String,
    #[serde(default)]
    pub props: Vec<String>,
    /// Statement tree; must `return` a JSX tree (or null).
    #[serde(default, alias = "body")]
    pub render: Vec<Stmt>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct FunctionDef {
    pub id: String,
    #[serde(default)]
    pub module: String,
    pub name: String,
    #[serde(default)]
    pub params: Vec<Param>,
    #[serde(default)]
    pub body: Vec<Stmt>,
    #[serde(default, rename = "async")]
    pub is_async: bool,
    #[serde(default)]
    pub generator: bool,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct Procedure {
    pub id: String,
    #[serde(default)]
    pub kind: String, // query | mutation
    #[serde(default)]
    pub input: Json,
    #[serde(default)]
    pub auth: Json,
    /// Id into `functions`.
    #[serde(default)]
    pub body: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct Loss {
    #[serde(default)]
    pub tier: String,
    #[serde(default)]
    pub construct: String,
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub line: u64,
    #[serde(default)]
    pub message: String,
}

/// A parameter: either a plain name string or an object with pattern/default.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Param {
    Name(String),
    Full {
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        pattern: Option<Pattern>,
        #[serde(default)]
        default: Option<Box<Expr>>,
        #[serde(default)]
        rest: bool,
    },
}

impl Param {
    pub fn plain(name: &str) -> Param {
        Param::Name(name.to_string())
    }
}

/// Destructuring pattern for declarations and parameters.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "k", rename_all = "camelCase")]
pub enum Pattern {
    Ident {
        name: String,
        #[serde(default)]
        default: Option<Box<Expr>>,
    },
    Object {
        #[serde(default)]
        props: Vec<ObjectPatternProp>,
        #[serde(default)]
        rest: Option<String>,
    },
    Array {
        #[serde(default)]
        items: Vec<Option<Pattern>>,
        #[serde(default)]
        rest: Option<String>,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct ObjectPatternProp {
    pub key: String,
    #[serde(default)]
    pub pattern: Option<Pattern>,
    #[serde(default)]
    pub default: Option<Expr>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "k", rename_all = "camelCase")]
pub enum Expr {
    Lit {
        #[serde(default)]
        value: Json,
    },
    Ident {
        name: String,
    },
    Array {
        #[serde(default)]
        items: Vec<Option<Expr>>,
    },
    Object {
        #[serde(default)]
        props: Vec<ObjectProp>,
    },
    Spread {
        arg: Box<Expr>,
    },
    Member {
        obj: Box<Expr>,
        prop: String,
        #[serde(default)]
        optional: bool,
    },
    Index {
        obj: Box<Expr>,
        index: Box<Expr>,
        #[serde(default)]
        optional: bool,
    },
    Call {
        callee: Box<Expr>,
        #[serde(default)]
        args: Vec<Expr>,
        #[serde(default)]
        optional: bool,
    },
    New {
        callee: Box<Expr>,
        #[serde(default)]
        args: Vec<Expr>,
    },
    Fn {
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        params: Vec<Param>,
        #[serde(default)]
        body: Vec<Stmt>,
        /// Expression-bodied arrow: `() => expr`.
        #[serde(default)]
        expr_body: Option<Box<Expr>>,
        #[serde(default, rename = "async")]
        is_async: bool,
    },
    Binary {
        op: String,
        l: Box<Expr>,
        r: Box<Expr>,
    },
    Unary {
        op: String,
        arg: Box<Expr>,
    },
    Cond {
        test: Box<Expr>,
        then: Box<Expr>,
        #[serde(rename = "else")]
        els: Box<Expr>,
    },
    Assign {
        target: Box<Expr>,
        value: Box<Expr>,
        #[serde(default)]
        op: Option<String>,
    },
    Update {
        op: String, // ++ | --
        target: Box<Expr>,
        #[serde(default)]
        prefix: bool,
    },
    Template {
        /// Alternating literal strings and expressions, already flattened
        /// by the frontend into expression list (literals as `lit` strings).
        #[serde(default)]
        parts: Vec<Expr>,
    },
    Jsx {
        #[serde(default)]
        tag: String,
        #[serde(default)]
        tag_expr: Option<Box<Expr>>,
        #[serde(default)]
        props: Vec<JsxProp>,
        #[serde(default)]
        children: Vec<Expr>,
    },
    Await {
        arg: Box<Expr>,
    },
    Sequence {
        #[serde(default)]
        items: Vec<Expr>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ObjectProp {
    #[serde(default)]
    pub key: Option<String>,
    /// Computed key expression.
    #[serde(default)]
    pub key_expr: Option<Expr>,
    #[serde(default)]
    pub value: Option<Expr>,
    #[serde(default)]
    pub spread: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct JsxProp {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub value: Option<Expr>,
    /// `{...expr}` spread props.
    #[serde(default)]
    pub spread: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "k", rename_all = "camelCase")]
pub enum Stmt {
    Expr {
        expr: Expr,
    },
    Return {
        #[serde(default)]
        value: Option<Expr>,
    },
    Let {
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        pattern: Option<Pattern>,
        #[serde(default)]
        init: Option<Expr>,
    },
    Const {
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        pattern: Option<Pattern>,
        #[serde(default)]
        init: Option<Expr>,
    },
    Var {
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        pattern: Option<Pattern>,
        #[serde(default)]
        init: Option<Expr>,
    },
    If {
        test: Expr,
        #[serde(default)]
        then: Vec<Stmt>,
        #[serde(default, rename = "else")]
        els: Vec<Stmt>,
    },
    For {
        #[serde(default)]
        init: Option<Box<Stmt>>,
        #[serde(default)]
        test: Option<Expr>,
        #[serde(default)]
        update: Option<Expr>,
        #[serde(default)]
        body: Vec<Stmt>,
    },
    ForOf {
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        pattern: Option<Pattern>,
        right: Expr,
        #[serde(default)]
        body: Vec<Stmt>,
    },
    ForIn {
        #[serde(default)]
        name: Option<String>,
        right: Expr,
        #[serde(default)]
        body: Vec<Stmt>,
    },
    While {
        test: Expr,
        #[serde(default)]
        body: Vec<Stmt>,
    },
    DoWhile {
        test: Expr,
        #[serde(default)]
        body: Vec<Stmt>,
    },
    Block {
        #[serde(default)]
        body: Vec<Stmt>,
    },
    Break {},
    Continue {},
    Throw {
        value: Expr,
    },
    Try {
        #[serde(default)]
        body: Vec<Stmt>,
        #[serde(default)]
        catch_param: Option<String>,
        #[serde(default)]
        catch_body: Vec<Stmt>,
        #[serde(default)]
        finally_body: Vec<Stmt>,
    },
    Switch {
        disc: Expr,
        #[serde(default)]
        cases: Vec<SwitchCase>,
    },
    FnDecl {
        name: String,
        #[serde(default)]
        params: Vec<Param>,
        #[serde(default)]
        body: Vec<Stmt>,
        #[serde(default, rename = "async")]
        is_async: bool,
    },
    Empty {},
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SwitchCase {
    /// None = default.
    #[serde(default)]
    pub test: Option<Expr>,
    #[serde(default)]
    pub body: Vec<Stmt>,
}

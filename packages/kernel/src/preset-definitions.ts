// Hand-authored language definitions — data only, no lift/emit code.
// These are the "minimal hand definition" side of the LSP-bootstrap
// measurement: everything not in here (symbol surface, stdlib
// signatures, diagnostics vocabulary, token classification) is
// harvested from the language's own LSP at bootstrap time.
//
// Semantics are author-declared and reviewed like a contract
// (docs/ADDING-A-LANGUAGE.md); LSP harvest never supplies them.

import type { LanguageDefinition } from "./preset-definition";

export const rustDefinition: LanguageDefinition = {
  schema: "slop.language-definition/1",
  id: "lang/rust", name: "Rust", version: "0.1.0",
  identity: {
    extensions: ["rs"],
    lsp: { command: "rust-analyzer", pin: "1.101.0", languageId: "rust" },
  },
  syntax: {
    grammar: "tree-sitter:rust",
    unmappedDefault: "refuse",
    nodeMap: {
      function_item: { to: "ir:fn", fields: { name: "name", parameters: "params", body: "body" } },
      struct_item: { to: "ir:struct" },
      enum_item: { to: "ir:enum" },
      trait_item: { to: "ir:native", tier: "T1", note: "traits bridge via vtable/adapter; no IR trait construct yet" },
      impl_item: { to: "ir:native", tier: "T1", note: "methods lift as fns; impl coherence stays native" },
      macro_invocation: { to: null, refuse: "macro expansion is procedural; stitch as native or expand first" },
      unsafe_block: { to: null, refuse: "unsafe code is T2 native-only" },
      match_expression: { to: "ir:match" },
      closure_expression: { to: "ir:closure" },
      await_expression: { to: "ir:await" },
    },
  },
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf8", async: "future", memory: "ownership" },
  semanticsExtra: { intOverflowDebug: "panic (debug builds); release wraps",
    lifetimes: "explicit; erased only where borrow checker proves it" },
  types: { i64: "ir:i64", i32: "ir:i32", f64: "ir:f64", bool: "ir:bool",
    String: "ir:string", "&str": { to: "ir:string", tier: "T1", note: "borrowed view; ownership at seam" },
    "Vec<T>": "ir:list<T>", "Option<T>": "ir:option<T>",
    "Result<T,E>": "ir:result<T,E>" },
  effects: { "std::fs::": "fs", "std::net::": "net", "std::env::": "env.read",
    "std::process::": "process" },
  idioms: {
    naming: "snake_case", errorStyle: "result",
    templates: {
      "ir:fn": "fn {name}({params}) -> {ret} {\n{body}\n}",
      "ir:struct": "struct {name} {\n{fields}\n}",
      "ir:let": "let {name} = {value};",
      "ir:return": "return {value};",
    },
    calls: { print: "println!" },
  },
  seams: ["ffi-c", "wasm-component"],
  hooks: [{ name: "macro-expansion", why: "proc macros are arbitrary compile-time code" },
          { name: "borrow-check", why: "ownership validity is rustc's verdict, not a table" }],
  verifiedAgainst: "rustc 1.101.0",
  emit: {
    syntax: {
      pathSep: "::",
      stmtTerminator: ";",
      indent: "    ",
      lineComment: "//",
      pub: "pub ",
      fn: "fn",
      let: "let",
      letMut: "let mut",
      struct: "struct",
      enum: "enum",
      trait: "trait",
      impl: "impl",
      match: "match",
      matchArm: "{pattern}{guard} => {body},",
      closure: "|{params}| {body}",
      derive: "#[derive({names})]",
      borrowType: "&{ty}",
      mutBorrowType: "&mut {ty}",
      param: {
        borrow: "{name}: &{ty}",
        mut: "{name}: &mut {ty}",
        move: "{name}: {ty}",
        self: "&self",
        selfMut: "&mut self",
        selfMove: "self",
      },
      ref: "&{expr}",
      refMut: "&mut {expr}",
      deref: "*{expr}",
      propagate: "{expr}?",
      cast: "{expr} as {ty}",
      range: "{from}..{to}",
      rangeInclusive: "{from}..={to}",
      variantUnit: "{name}",
      variantTuple: "{name}({fields})",
      variantNamed: "{name} { {fields} }",
      structLit: "{path} { {fields} }",
      methodStyle: "impl-block",
      traitImpl: "impl-block",
      selfName: "self",
      stringQuote: '"',
      literals: { true: "true", false: "false", null: "None" },
      listLit: "vec![{items}]",
      arrayRepeat: "vec![{item}; {count}]",
      templateStyle: "format",
      asyncPrefix: "async ",
      useStmt: "use {path}",
    },
    typeMap: {},
    deriveMap: {},
    nameMap: {},
    operatorMap: {},
    methodMap: {},
    unsupported: {},
    macroMap: {
      panic: "panic!({args})", todo: "todo!({args})",
      unimplemented: "unimplemented!({args})",
      unreachable: "unreachable!({args})",
      assert: "assert!({args})", assert_eq: "assert_eq!({args})",
      assert_ne: "assert_ne!({args})",
      debug_assert: "debug_assert!({args})",
      debug_assert_eq: "debug_assert_eq!({args})",
      debug_assert_ne: "debug_assert_ne!({args})",
    },
  },
  conformance: "P1",
};

export const bloodDefinition: LanguageDefinition = {
  schema: "slop.language-definition/1",
  id: "lang/blood", name: "Blood", version: "0.1.0",
  identity: {
    extensions: ["blood"],
    lsp: { command: "blood", args: ["lsp", "--stdio"], pin: "0.0.30",
           languageId: "blood" },
    signatures: ["share/skill/std.sig", "share/skill/pkg.sig"],
  },
  syntax: {
    grammar: "lsp:semantic-tokens",
    unmappedDefault: "refuse",
    nodeMap: {
      fn: { to: "ir:fn", fields: { name: "name", params: "params", body: "body" } },
      struct: { to: "ir:struct" },
      enum: { to: "ir:enum" },
      match: { to: "ir:match" },
      test: { to: "ir:test" },
      derive: { to: "ir:annotation", tier: "T1",
        note: "@derive generates JSON/CLI/HTTP code at compile time; expansion is Blood's" },
      fail: { to: "ir:throw", tier: "T1",
        note: "fails { E } is typed failure in the signature, not exceptions" },
      needs: { to: "ir:effect", tier: "T1",
        note: "needs { S } declares services; maps to effect rows" },
    },
  },
  // Declared from `blood guide` (0.0.30): ownership checked, no GC, no
  // lifetime parameters; @overflow(wrap) is opt-in so default traps.
  semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf8", async: "future", memory: "ownership" },
  semanticsExtra: { asyncModel: "structured concurrency tasks, not futures",
    failures: "typed fails { E } in signature", effects: "needs { S } services",
    maturity: "early pre-alpha; ownership checker has known gaps (upstream)" },
  types: { i64: "ir:i64", u64: "ir:u64", f64: "ir:f64", bool: "ir:bool",
    "std.text": "ir:string", "std.Vec<T>": "ir:list<T>",
    "std.Option<T>": "ir:option<T>", "std.Result<T,E>": "ir:result<T,E>" },
  effects: { "std.sys.Fs": "fs", "std.sys.Stdio": "stdio",
    "std.os.args": "env.read", "std.sys.Host": "host" },
  idioms: {
    naming: "snake_case", errorStyle: "fails",
    templates: {
      "ir:fn": "pub fn {name}({params}) -> {ret} {\n{body}\n}",
      "ir:struct": "pub struct {name} {{ {fields} }}",
      "ir:let": "let {name} = {value}",
      "ir:return": "{value}",
    },
  },
  seams: ["ffi-ptr"],
  hooks: [{ name: "derive-expansion", why: "@derive runs Blood functions at compile time" },
          { name: "ownership-check", why: "Blood's checker is the oracle; gaps upstream named" }],
  verifiedAgainst: "blood 0.0.30 (#b47e811c)",
  emit: {
    syntax: {
      pathSep: ".",
      stmtTerminator: "",
      indent: "    ",
      lineComment: "//",
      namespace: "namespace {name}",
      pub: "pub ",
      fn: "fn",
      let: "let",
      letMut: "let", // Blood let is mutable by default; no let mut
      struct: "struct",
      enum: "enum",
      trait: "trait",
      impl: "impl",
      match: "match",
      matchArm: "{pattern}{guard} => {body},",
      closure: "{ {params} => {body} }",
      derive: "@derive({names})",
      borrowType: "view {ty}",
      mutBorrowType: "mut {ty}",
      param: {
        borrow: "{name}: {ty}", // params borrow by default
        mut: "mut {name}: {ty}",
        move: "move {name}: {ty}",
        self: "self_: {ty}",
        selfMut: "mut self_: {ty}",
        selfMove: "move self_: {ty}",
      },
      ref: "{expr}", // borrows are implicit at use sites
      refMut: "mut {expr}",
      deref: "{expr}",
      propagate: "{expr}?",
      cast: "{expr}.to_{ty}()", // no `as` in Blood
      range: "{from}..{to}",
      rangeInclusive: "{from}..={to}",
      variantUnit: "{name}",
      variantTuple: "{name}({fields})",
      variantNamed: "{name} { {fields} }",
      structLit: "{path} { {fields} }",
      methodStyle: "qualified-fn", // pub fn Line.total(l: Line) -> u64
      traitImpl: "impl-block", // verified blood 0.0.30: impl Trait for T { .. }
      selfName: "self_",
      stringQuote: '"',
      literals: { true: "true", false: "false", null: ".None" },
      listLit: "[{items}]",
      arrayRepeat: "Vec.filled({count}, {item})",
      templateStyle: "interp",
      failsClause: " fails { {names} }",
      needsClause: " needs { {names} }",
      failStmt: "fail {expr}",
    },
    typeMap: {
      String: "str",
      "&str": "str",
      str: "str",
      usize: "u64",
      isize: "i64",
      char: "u32",
      HashMap: "Map",
      HashSet: "Set",
      BTreeMap: "Map",
      BTreeSet: "Set",
    },
    deriveMap: { Clone: null, Copy: "Copy", Debug: "Show", PartialEq: "Eq", Eq: "Eq", Hash: "Hash", Default: null, Serialize: "std.Json", Deserialize: "std.Json" },
    nameMap: { Some: "Option.Some", None: "Option.None", Ok: "Result.Ok", Err: "Result.Err", rt: "Rt" },
    operatorMap: {},
    methodMap: {},
    unsupported: {
      "rust/macro": "unexpanded macro has no Blood equivalent; expansion required before emission",
      "rust/lifetime": "Blood ownership has no lifetimes; borrows re-derived by checker",
      "dyn-trait": "Blood has no dyn; use enum or generic bound",
      "slice-pattern": "Blood has no slice patterns; match on length/index instead",
    },
    macroMap: {
      panic: "assert false", todo: "assert false",
      unimplemented: "assert false", unreachable: "assert false",
      assert: "assert {arg0}", assert_eq: "assert {arg0} == {arg1}",
      assert_ne: "assert {arg0} != {arg1}",
      debug_assert: "assert {arg0}",
      debug_assert_eq: "assert {arg0} == {arg1}",
      debug_assert_ne: "assert {arg0} != {arg1}",
    },
    macroLoss: {
      panic: "panic message not carried; Blood assert false traps without it",
      todo: "todo message not carried; Blood assert false traps without it",
      unimplemented: "unimplemented message not carried; assert false traps",
      unreachable: "unreachable message not carried; assert false traps",
      assert: "assert message argument not carried in Blood assert",
      assert_eq: "assert_eq message argument not carried in Blood assert",
      assert_ne: "assert_ne message argument not carried in Blood assert",
    },
    needsMap: {
      fs: "std.sys.Fs", "env.read": "std.sys.Env",
      process: "std.sys.Process", stdio: "std.sys.Stdio", host: "std.sys.Host",
    },
    preludeProvides: ["Value", "rt", "Rt"],
    prelude: `// Value/rt runtime port (slice): dynamic Value + Rt helpers for
// converted modules. Value semantics: Array/Object clone on
// assignment, unlike the Rust Arc<Mutex> shared mutation;
// Func/Promise variants and host dispatch beyond Math/Number
// are the named remainder (PRD \u00a715).
pub enum Value {
    Undefined,
    Null,
    Bool(bool),
    Num(f64),
    Str(str),
    Array(Vec<Value>),
    Object(Map<str, Value>),
}
pub struct Rt { }
pub fn Value.undef() -> Value { Value.Undefined }
pub fn Value.null() -> Value { Value.Null }
pub fn Value.bool(b: bool) -> Value { Value.Bool(b) }
pub fn Value.num(n: f64) -> Value { Value.Num(n) }
pub fn Value.str(s: str) -> Value { Value.Str(s.clone()) }
pub fn Value.from(n: f64) -> Value { Value.Num(n) }
pub fn Value.array(items: Vec<Value>) -> Value { Value.Array(items.clone()) }
pub fn Value.object(pairs: Vec<(str, Value)>) -> Value {
    let m: Map<str, Value> = Map.new()
    for pair in pairs { m.insert(pair.0.clone(), move pair.1.clone()) }
    Value.Object(m)
}
pub fn Value.truthy(self_: Value) -> bool {
    match self_ {
        Value.Undefined => false,
        Value.Null => false,
        Value.Bool(b) => b,
        Value.Num(n) => n != 0.0 && n == n,
        Value.Str(s) => s != "",
        Value.Array(_) => true,
        Value.Object(_) => true,
    }
}
pub fn Value.to_num(self_: Value) -> f64 {
    match self_ {
        Value.Num(n) => n,
        Value.Bool(b) => if b { 1.0 } else { 0.0 },
        Value.Null => 0.0,
        Value.Str(s) => match try std.num.parse_f64(s.trim()) {
            Result.Ok(n) => n,
            Result.Err(_) => std.f64.NAN,
        },
        Value.Array(xs) => if xs.len() == 0 { 0.0 }
            else if xs.len() == 1 { xs[0].to_num() }
            else { std.f64.NAN },
        Value.Undefined => std.f64.NAN,
        Value.Object(_) => std.f64.NAN,
    }
}
pub fn Rt.fmt_num(n: f64) -> str {
    if n != n { return "NaN" }
    if n != 0.0 && n + n == n {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }
    }
    if n == n.trunc() && n.abs() < 1000000000000000.0 {
        return std.text.show(n.to_i64())
    }
    std.text.show(n)
}
pub fn Value.to_string_js(self_: Value) -> str {
    match self_ {
        Value.Undefined => "undefined",
        Value.Null => "null",
        Value.Bool(b) => if b { "true" } else { "false" },
        Value.Num(n) => Rt.fmt_num(n),
        Value.Str(s) => s.clone(),
        Value.Array(xs) => {
            let parts: Vec<str> = Vec.new()
            for x in xs {
                match x {
                    Value.Undefined => parts.push(""),
                    Value.Null => parts.push(""),
                    other => parts.push(other.to_string_js()),
                }
            }
            std.text.join(parts, ",")
        },
        Value.Object(_) => "[object Object]",
    }
}
pub fn Value.type_of(self_: Value) -> str {
    match self_ {
        Value.Undefined => "undefined",
        Value.Bool(_) => "boolean",
        Value.Num(_) => "number",
        Value.Str(_) => "string",
        Value.Null => "object",
        Value.Array(_) => "object",
        Value.Object(_) => "object",
    }
}
pub fn Value.get(self_: Value, key: str) -> Value {
    match self_ {
        Value.Object(m) => match m.lookup(key) {
            Option.Some(v) => v,
            Option.None => Value.Undefined,
        },
        Value.Array(xs) => {
            if key == "length" { return Value.Num(xs.len().to_f64()) }
            let parsed: Option<u64> = try std.num.parse_u64(key)
            match parsed {
                Option.Some(i) => if i < xs.len() { xs[i].clone() } else { Value.Undefined },
                Option.None => Value.Undefined,
            }
        },
        Value.Str(s) => {
            if key == "length" { return Value.Num(s.len().to_f64()) }
            Value.Undefined
        },
        Value.Undefined => Value.Undefined,
        Value.Null => Value.Undefined,
        Value.Bool(_) => Value.Undefined,
        Value.Num(_) => Value.Undefined,
    }
}
pub fn Value.set(mut self_: Value, key: str, val: Value) -> Value {
    match self_.clone() {
        Value.Object(m) => {
            let mm = m
            mm.insert(key.clone(), move val.clone())
            self_ = Value.Object(mm)
        },
        Value.Array(xs) => {
            let parsed: Option<u64> = try std.num.parse_u64(key)
            match parsed {
                Option.Some(i) => {
                    if i < xs.len() {
                        let ys = xs
                        ys[i] = val.clone()
                        self_ = Value.Array(ys)
                    }
                },
                Option.None => { },
            }
        },
        _ => { },
    }
    val.clone()
}
pub fn Value.get_index(self_: Value, idx: Value) -> Value {
    match idx {
        Value.Num(n) => self_.get(Rt.fmt_num(n)),
        other => self_.get(other.to_string_js()),
    }
}
pub fn Value.set_index(mut self_: Value, idx: Value, val: Value) -> Value {
    match idx {
        Value.Num(n) => self_.set(Rt.fmt_num(n), val),
        other => self_.set(other.to_string_js(), val),
    }
}
pub fn Value.keys(self_: Value) -> Vec<str> {
    match self_ {
        Value.Object(m) => m.keys_view().to_vec(),
        Value.Array(xs) => {
            let out: Vec<str> = Vec.new()
            let i: u64 = 0
            for x in xs { out.push(std.text.show(i)); i = i + 1 }
            out
        },
        Value.Undefined => Vec.new(),
        Value.Null => Vec.new(),
        Value.Bool(_) => Vec.new(),
        Value.Num(_) => Vec.new(),
        Value.Str(_) => Vec.new(),
    }
}
pub fn Value.iter_values(self_: Value) -> Vec<Value> {
    match self_ {
        Value.Array(xs) => xs.clone(),
        Value.Undefined => Vec.new(),
        Value.Null => Vec.new(),
        Value.Bool(_) => Vec.new(),
        Value.Num(_) => Vec.new(),
        Value.Str(_) => Vec.new(),
        Value.Object(_) => Vec.new(),
    }
}
pub fn Value.as_array(self_: Value) -> Vec<Value> { self_.iter_values() }
pub fn Value.strict_eq(self_: Value, other: Value) -> bool {
    match self_ {
        Value.Undefined => match other { Value.Undefined => true, _ => false },
        Value.Null => match other { Value.Null => true, _ => false },
        Value.Bool(a) => match other { Value.Bool(b) => a == b, _ => false },
        Value.Num(a) => match other { Value.Num(b) => a == b, _ => false },
        Value.Str(a) => match other { Value.Str(b) => a == b, _ => false },
        Value.Array(_) => false,
        Value.Object(_) => false,
    }
}
pub fn Value.loose_eq(self_: Value, other: Value) -> bool {
    if self_.strict_eq(other) { return true }
    let nullish = match self_ {
        Value.Null => true, Value.Undefined => true, _ => false,
    }
    let other_nullish = match other {
        Value.Null => true, Value.Undefined => true, _ => false,
    }
    if nullish && other_nullish { return true }
    self_.to_num() == other.to_num()
}
pub fn Value.call(self_: Value, args: Vec<Value>) -> Value {
    assert false
    Value.Undefined
}
pub fn Rt.arg(args: [Value], i: u64) -> Value {
    if i < args.len() { args[i] } else { Value.Undefined }
}
pub fn Rt.add(a: Value, b: Value) -> Value {
    match a {
        Value.Str(_) => Value.Str(Rt.concat(a.to_string_js(), b.to_string_js())),
        _ => match b {
            Value.Str(_) => Value.Str(Rt.concat(a.to_string_js(), b.to_string_js())),
            _ => Value.Num(a.to_num() + b.to_num()),
        },
    }
}
pub fn Rt.sub(a: Value, b: Value) -> Value { Value.Num(a.to_num() - b.to_num()) }
pub fn Rt.mul(a: Value, b: Value) -> Value { Value.Num(a.to_num() * b.to_num()) }
pub fn Rt.div(a: Value, b: Value) -> Value { Value.Num(a.to_num() / b.to_num()) }
pub fn Rt.rem(a: Value, b: Value) -> Value {
    let x = a.to_num()
    let y = b.to_num()
    Value.Num(x - (x / y).trunc() * y)
}
pub fn Rt.pow(a: Value, b: Value) -> Value {
    Value.Num(std.f64.pow(a.to_num(), b.to_num()))
}
pub fn Rt.lt(a: Value, b: Value) -> Value { Value.Bool(a.to_num() < b.to_num()) }
pub fn Rt.le(a: Value, b: Value) -> Value { Value.Bool(a.to_num() <= b.to_num()) }
pub fn Rt.gt(a: Value, b: Value) -> Value { Value.Bool(a.to_num() > b.to_num()) }
pub fn Rt.ge(a: Value, b: Value) -> Value { Value.Bool(a.to_num() >= b.to_num()) }
pub fn Rt.global(name: str) -> Value {
    Value.object([("__global", Value.Str(name.clone()))])
}
pub fn Rt.call_value(f: Value, args: Vec<Value>) -> Value { f.call(args) }
pub fn Rt.await_value(v: Value) -> Value { v.clone() }
pub fn Rt.concat(a: str, b: str) -> str {
    let s = a.clone()
    s.push(b)
    s
}
pub fn Rt.call_method(obj: Value, name: str, args: Vec<Value>) -> Value {
    let marker = obj.get("__global")
    match marker {
        Value.Str(g) => {
            if g == "Math" {
                let x = Rt.arg(args.view_of(), 0).to_num()
                let y = Rt.arg(args.view_of(), 1).to_num()
                if name == "max" { return Value.Num(if x > y { x } else { y }) }
                if name == "min" { return Value.Num(if x < y { x } else { y }) }
                if name == "floor" { return Value.Num(x.floor()) }
                if name == "ceil" { return Value.Num(x.ceil()) }
                if name == "round" { return Value.Num(x.round()) }
                if name == "trunc" { return Value.Num(x.trunc()) }
                if name == "abs" { return Value.Num(x.abs()) }
                if name == "pow" { return Value.Num(std.f64.pow(x, y)) }
                if name == "sqrt" { return Value.Num(std.f64.sqrt(x)) }
                if name == "sign" {
                    return Value.Num(if x > 0.0 { 1.0 } else if x < 0.0 { -1.0 } else { 0.0 })
                }
                assert false
                return Value.Undefined
            }
            if g == "Number" {
                let x = Rt.arg(args.view_of(), 0).to_num()
                if name == "isNaN" { return Value.Bool(x != x) }
                if name == "isFinite" { return Value.Bool(x == x && x + x != x || x == 0.0) }
                if name == "isInteger" { return Value.Bool(x == x.trunc()) }
                assert false
                return Value.Undefined
            }
            assert false
            return Value.Undefined
        },
        _ => Value.Undefined,
    }
}
`,
  },
  conformance: "P0",
};

export const typescriptDefinition: LanguageDefinition = {
  schema: "slop.language-definition/1",
  id: "lang/typescript", name: "TypeScript", version: "0.1.0",
  identity: {
    extensions: ["ts", "tsx"],
    lsp: { command: "typescript-language-server", args: ["--stdio"],
           pin: "6.1.0", languageId: "typescript" },
    signatures: ["lib.d.ts"],
  },
  syntax: {
    grammar: "tree-sitter:typescript",
    unmappedDefault: "refuse",
    nodeMap: {
      function_declaration: { to: "ir:fn" },
      arrow_function: { to: "ir:closure" },
      class_declaration: { to: "ir:struct", tier: "T1",
        note: "prototype semantics bridge; see convert frontend" },
      interface_declaration: { to: "ir:struct" },
      enum_declaration: { to: "ir:enum" },
      jsx_element: { to: "ir:component", tier: "T1",
        note: "JSX is the component DSL, not generic markup" },
      eval_call: { to: null, refuse: "dynamic eval is T2 native-only" },
    },
  },
  semantics: { intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "null", string: "utf16", async: "promise", memory: "gc" },
  types: { number: "ir:f64", string: "ir:string", boolean: "ir:bool",
    "Array<T>": "ir:list<T>", "Promise<T>": "ir:future<T>" },
  effects: { "fs.": "fs", fetch: "net", "process.env": "env.read" },
  idioms: {
    naming: "camelCase", errorStyle: "exceptions",
    templates: {
      "ir:fn": "function {name}({params}): {ret} {\n{body}\n}",
      "ir:let": "const {name} = {value};",
      "ir:return": "return {value};",
    },
    calls: { print: "console.log" },
  },
  seams: ["sidecar-ipc", "wasm-component"],
  hooks: [{ name: "tsx-lowering", why: "components/hooks lowering is the convert frontend (src/convert)" }],
  conformance: "P1",
};


// Kotlin + Swift: spec-preset languages (src/spec.ts). The definition
// is the one canonical table; spec.ts derives its LanguageSpec from
// here via specFromDefinition. nodeMap is minimal and honest: only
// what the spec lift actually normalises today.
export const kotlinDefinition: LanguageDefinition = {
  schema: "slop.language-definition/1",
  id: "lang/kotlin", name: "Kotlin", version: "0.1.0",
  identity: {
    extensions: ["kt", "kts"],
    lsp: { command: "kotlin-language-server", languageId: "kotlin" },
  },
  syntax: {
    grammar: "tree-sitter:kotlin",
    unmappedDefault: "refuse",
    nodeMap: {
      function_declaration: { to: "ir:fn" },
      class_declaration: { to: "ir:struct", tier: "T1",
        note: "data/sealed/object class + primary-constructor properties keyword-normalised by spec lift" },
      when_expression: { to: "ir:match", tier: "T1",
        note: "when normalised to switch shape by spec lift; exhaustiveness unchecked" },
      suspend_function: { to: "ir:fn", tier: "T1",
        note: "suspend fun normalised to async; coroutine semantics not modelled" },
    },
  },
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf16", async: "coroutine", memory: "gc" },
  types: { Int: "ir:i64", Double: "ir:f64", Boolean: "ir:bool",
    String: "ir:string", Unit: "ir:void", Any: "ir:any" },
  idioms: {
    naming: "camelCase", errorStyle: "exceptions",
    templates: {
      "ir:fn": "fun {name}({params}): {ret} {\n{body}\n}",
      "ir:let": "val {name} = {value}",
      "ir:return": "return {value}",
    },
    calls: { print: "println" },
    fn: "fun", letConst: "val", letVar: "var",
    literals: { true: "true", false: "false", null: "null" },
    semi: false, entry: "main", arrayOf: "List<{of}>",
  },
  hooks: [{ name: "spec-lift",
    why: "keyword-normalise to TypeScript shape, reuse TS lift (T1) until a hand preset replaces it" }],
  conformance: "P0",
};

export const swiftDefinition: LanguageDefinition = {
  schema: "slop.language-definition/1",
  id: "lang/swift", name: "Swift", version: "0.1.0",
  identity: {
    extensions: ["swift"],
    lsp: { command: "sourcekit-lsp", languageId: "swift" },
  },
  syntax: {
    grammar: "tree-sitter:swift",
    unmappedDefault: "refuse",
    nodeMap: {
      function_declaration: { to: "ir:fn" },
      struct_declaration: { to: "ir:struct", tier: "T1",
        note: "struct normalised to class shape by spec lift; value semantics not modelled" },
      class_declaration: { to: "ir:struct", tier: "T1",
        note: "reference semantics bridge via spec lift" },
      do_catch_statement: { to: "ir:try", tier: "T1",
        note: "do/catch + try/throws keyword-normalised by spec lift" },
    },
  },
  semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf8", async: "future", memory: "rc" },
  types: { Int: "ir:i64", Double: "ir:f64", Bool: "ir:bool",
    String: "ir:string", Void: "ir:void", Any: "ir:any" },
  idioms: {
    naming: "camelCase", errorStyle: "exceptions",
    templates: {
      "ir:fn": "func {name}({params}) -> {ret} {\n{body}\n}",
      "ir:let": "let {name} = {value}",
      "ir:return": "return {value}",
    },
    calls: { print: "print" },
    fn: "func", letConst: "let", letVar: "var",
    literals: { true: "true", false: "false", null: "nil" },
    semi: false, entry: "top-level", retArrow: " -> ",
    arrayOf: "[{of}]",
  },
  hooks: [{ name: "spec-lift",
    why: "keyword-normalise to TypeScript shape, reuse TS lift (T1) until a hand preset replaces it" }],
  conformance: "P0",
};

// Quire: a non-existing language, invented here purely as data.
// There is no Quire compiler, grammar, stdlib, or LSP binary anywhere;
// this definition IS the language. Everything else derives from the
// tables below mechanically: registry package, spec preset (lift +
// emit via the generic spec engine), convert emit preset, template
// emission, and a lexical LSP server generated from the definition
// (identity.lsp.generated) that the add-language harvest then reads
// back live. Conformance stays P0 and verifiedAgainst is absent:
// no toolchain exists that could verify emitted Quire, and claiming
// otherwise would be the exact false green the definition format
// exists to prevent.
export const quireDefinition: LanguageDefinition = {
  schema: "slop.language-definition/1",
  id: "lang/quire", name: "Quire", version: "0.1.0",
  identity: {
    extensions: ["quire"],
    lsp: { generated: true, languageId: "quire" },
  },
  syntax: {
    grammar: "definition-generated-lexical",
    unmappedDefault: "refuse",
    nodeMap: {
      chant_declaration: { to: "ir:fn", keyword: "chant",
        fields: { name: "name", params: "params", body: "body" } },
      scroll_declaration: { to: "ir:struct", keyword: "scroll" },
      kindred_declaration: { to: "ir:enum", keyword: "kindred" },
      vow_declaration: { to: "ir:native", keyword: "vow", tier: "T1",
        note: "vows bridge via adapter; no IR trait construct yet" },
      bind_statement: { to: "ir:let", keyword: "bind" },
      loose_statement: { to: "ir:let", keyword: "loose" },
      return_statement: { to: "ir:return", keyword: "return" },
      weigh_expression: { to: "ir:match", keyword: "weigh" },
      hum_expression: { to: "ir:closure", keyword: "hum" },
      await_expression: { to: "ir:await", keyword: "await" },
      spell_block: { to: null, keyword: "spell",
        refuse: "spell blocks are compile-time expansion; no Quire expansion engine exists, refused T2 never guessed" },
      raw_block: { to: null, keyword: "raw",
        refuse: "raw host access is T2 native-only" },
    },
  },
  semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf8", async: "future", memory: "rc" },
  semanticsExtra: {
    invented: "Quire does not exist outside this definition; every claim here is definition-declared and no toolchain verifies it",
    nullModel: "voidless is the empty Maybe<T> value, not a null reference",
    memoryModel: "reference counting declared; no runtime exists to enforce it",
  },
  types: { Whole: "ir:i64", Count: "ir:u64", Real: "ir:f64", Truth: "ir:bool",
    Text: "ir:string", Hush: "ir:void", Anything: "ir:any",
    "List<T>": "ir:list<T>", "Maybe<T>": "ir:option<T>",
    "Outcome<T,E>": "ir:result<T,E>" },
  effects: { "quire.scroll.": "fs", "quire.bell.": "net",
    "quire.env.": "env.read" },
  idioms: {
    naming: "snake_case", errorStyle: "outcome",
    templates: {
      "ir:fn": "chant {name}({params}) -> {ret} {\n{body}\n}",
      "ir:struct": "scroll {name} {\n{fields}\n}",
      "ir:enum": "kindred {name} {\n{variants}\n}",
      "ir:let": "bind {name} = {value};",
      "ir:let-var": "loose {name} = {value};",
      "ir:return": "return {value};",
      "ir:match": "weigh {subject} {\n{arms}\n}",
      "ir:closure": "hum({params}) -> {body}",
    },
    calls: { print: "sing" },
    fn: "chant", letConst: "bind", letVar: "loose",
    literals: { true: "aye", false: "nay", null: "voidless" },
    semi: true, entry: "main", retArrow: " -> ", arrayOf: "List<{of}>",
  },
  emit: {
    syntax: {
      pathSep: ".",
      stmtTerminator: ";",
      indent: "    ",
      lineComment: "//",
      namespace: "quire {name}",
      pub: "open ",
      fn: "chant",
      let: "bind",
      letMut: "loose",
      struct: "scroll",
      enum: "kindred",
      trait: "vow",
      impl: "fulfil",
      match: "weigh",
      matchArm: "{pattern}{guard} => {body},",
      closure: "hum({params}) -> {body}",
      derive: "@mark({names})",
      borrowType: "lent {ty}",
      mutBorrowType: "lent mut {ty}",
      param: {
        borrow: "{name}: lent {ty}",
        mut: "{name}: lent mut {ty}",
        move: "{name}: {ty}",
        self: "self",
        selfMut: "loose self",
        selfMove: "given self",
      },
      ref: "lent {expr}",
      refMut: "lent mut {expr}",
      deref: "*{expr}",
      propagate: "{expr}?",
      cast: "{expr} as {ty}",
      range: "{from}..{to}",
      rangeInclusive: "{from}..={to}",
      variantUnit: "{name}",
      variantTuple: "{name}({fields})",
      variantNamed: "{name} { {fields} }",
      structLit: "{path} { {fields} }",
      methodStyle: "impl-block",
      traitImpl: "impl-block",
      selfName: "self",
      stringQuote: '"',
      literals: { true: "aye", false: "nay", null: "voidless" },
    },
    typeMap: {
      String: "Text", "&str": "Text", str: "Text",
      i64: "Whole", i32: "Whole", u64: "Count", f64: "Real",
      bool: "Truth", Vec: "List", Option: "Maybe", Result: "Outcome",
      HashMap: "Map", HashSet: "Set",
    },
    deriveMap: { Clone: null, Copy: "Copy", Debug: "Show",
      PartialEq: "Eq", Eq: "Eq", Hash: "Hash", Default: null },
    nameMap: { Some: "Maybe.Some", None: "Maybe.None",
      Ok: "Outcome.Ok", Err: "Outcome.Err" },
    operatorMap: {},
    methodMap: {},
    unsupported: {
      "rust/macro": "Quire has no macros; spell blocks are refused, expansion required before emission",
      "rust/lifetime": "Quire borrows are lent annotations; lifetimes are not represented",
      "dyn-trait": "vows are static in this definition; no dyn dispatch",
    },
  },
  hooks: [
    { name: "no-toolchain",
      why: "Quire is invented: no compiler or LSP binary exists to verify emitted code; the generated definition LSP server is lexical only" },
    { name: "spec-lift",
      why: "keyword-normalise to TypeScript shape, reuse TS lift (T1) until a real Quire parser exists" },
  ],
  conformance: "P0",
};

export const builtinDefinitions: LanguageDefinition[] = [
  rustDefinition, bloodDefinition, typescriptDefinition,
  kotlinDefinition, swiftDefinition, quireDefinition,
];

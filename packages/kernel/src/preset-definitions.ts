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
    },
    typeMap: {},
    deriveMap: {},
    nameMap: {},
    operatorMap: {},
    methodMap: {},
    unsupported: {},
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
    nameMap: { Some: "Option.Some", None: "Option.None", Ok: "Result.Ok", Err: "Result.Err" },
    operatorMap: {},
    methodMap: {},
    unsupported: {
      "rust/macro": "macros have no Blood equivalent; expansion required before emission",
      "rust/lifetime": "Blood ownership has no lifetimes; borrows re-derived by checker",
      "dyn-trait": "Blood has no dyn; use enum or generic bound",
    },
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

export const builtinDefinitions: LanguageDefinition[] = [
  rustDefinition, bloodDefinition, typescriptDefinition,
  kotlinDefinition, swiftDefinition,
];

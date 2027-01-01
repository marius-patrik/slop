import type { LanguagePreset } from "../preset.ts";

/** Blood target preset (anomalyco/blood) — pure data for the generic
 *  engine. Syntax from the bundled guide/skill of the pinned toolchain.
 *  No bespoke Blood emitter exists; this object is the whole target. */
export const bloodPreset: LanguagePreset = {
  name: "blood",
  extension: "blood",
  verifiedAgainst: "blood 0.0.30 (#b47e811c)",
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
};

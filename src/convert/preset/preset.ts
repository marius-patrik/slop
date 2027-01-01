// Declarative language preset: everything a target language needs to emit
// canonical IR (src/convert/ir.ts) as data, not code.
//
// This is the interface LSP bootstrap derives into (docs/RUST-FRONTEND.md):
// a language definition / LSP model fills these fields; the generic engine
// (engine.ts) interprets them. Adding a language = adding a preset object
// (presets/*.ts are pure data), never a bespoke emitter. Hand-written code
// exists only in the engine (shared) and in named semantic lowerings where
// derivation is impossible; those are losses, listed per preset.

export type LanguagePreset = {
  name: string;
  /** file extension without dot */
  extension: string;
  /** toolchain pin this preset was verified against, if any */
  verifiedAgainst?: string;
  syntax: {
    pathSep: string; // "::" Rust, "." Blood
    stmtTerminator: string; // ";" Rust, "" Blood
    indent: string;
    lineComment: string;
    /** template with {name}; omit when the language has no namespace line */
    namespace?: string;
    pub: string; // visibility keyword, "" if none
    fn: string;
    let: string;
    letMut: string; // Blood: same as let (mutable by default)
    struct: string;
    enum: string;
    trait: string;
    impl: string;
    match: string;
    matchArm: string; // template {pattern} {guard} {body}
    closure: string; // template {params} {body}
    derive: string; // template {names}
    /** how a borrow type is written: template {ty} */
    borrowType: string;
    mutBorrowType: string;
    /** param templates {name} {ty} by ownership */
    param: { borrow: string; mut: string; move: string; self: string; selfMut: string; selfMove: string };
    /** reference expression templates {expr} */
    ref: string;
    refMut: string;
    deref: string;
    propagate: string; // template {expr}, usually "{expr}?"
    cast: string; // template {expr} {ty}
    range: string; // template {from} {to}
    rangeInclusive: string;
    /** enum variant declaration forms */
    variantUnit: string; // {name}
    variantTuple: string; // {name} {fields}  (fields: comma types)
    variantNamed: string; // {name} {fields}  (fields: "n: T, ...")
    /** struct literal / variant construction path handling */
    structLit: string; // {path} {fields}
    /** inherent method definition: Rust impl block vs Blood `fn T.m(...)` */
    methodStyle: "impl-block" | "qualified-fn";
    /** trait impl support; "none" emits named loss + qualified methods */
    traitImpl: "impl-block" | "none";
    /** string literal quoting */
    selfName: string;
    stringQuote: '"' | "'";
    /** boolean/null literal spellings */
    literals: { true: string; false: string; null: string };
  };
  /** exact type-name renames (head identifier), e.g. String -> str */
  typeMap: Record<string, string>;
  /** operator spellings where they differ from IR (Rust spelling) */
  operatorMap: Record<string, string>;
  /** derive name renames; null drops (builtin in target) */
  deriveMap: Record<string, string | null>;
  /** bare name renames, e.g. Some -> Option.Some */
  nameMap: Record<string, string>;
  /** method renames, e.g. len field vs len() call handled in engine via this */
  methodMap: Record<string, string>;
  /** constructs this preset cannot express: construct -> reason (named loss) */
  unsupported: Record<string, string>;
};

export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
}

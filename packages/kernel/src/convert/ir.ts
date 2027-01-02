// Canonical IR for the one conversion — schema `slop.convert/1`.
//
// This file is the SINGLE definition of the tag set (.agents/PRD.md §8).
// The Rust runtime mirrors these types with serde; changing a tag here means
// regenerating that mirror, never hand-editing both sides independently.
//
// Design: closures, custom hooks, stores and procedure bodies cannot be
// static Rust codegen in one conversion, so every module lowers to data:
// expression/statement trees the Rust runtime executes. This is our IR, not
// JavaScript and not a JS engine. Anything not lowered exactly is a named
// Loss with file:line; there is no silent fourth outcome.
//
// Tiers: T0 exact · T1 lowered with a named caveat or host/runtime obligation
// (host import, dynamic className, class semantics, asset import, ...) ·
// T2 not lowered (placeholder node emitted, conversion must report it).

export const CONVERT_SCHEMA = "slop.convert/1" as const;

export type Tier = "T0" | "T1" | "T2";

export type Loss = {
  tier: Exclude<Tier, "T0">;
  /** e.g. "convert/host-import", "convert/timeout", "convert/parse-error" */
  construct: string;
  file: string;
  line: number;
  message: string;
};

export type StyleDecl = { property: string; value: string };
export type VariantStyleDecl = StyleDecl & { variant: string };

/** Resolved styling for one JSX node. Static className is resolved through
 *  the existing Tailwind subset (src/tsx-rune) into declarations; unknown
 *  classes are preserved verbatim in `unknownClasses` with a T1 loss.
 *  Dynamic className keeps its expression (`classExpr`) for the runtime to
 *  resolve through the same table; inline style keeps literal declarations
 *  plus any dynamic entries as expressions. */
export type NodeStyle = {
  decls: StyleDecl[];
  variantDecls: VariantStyleDecl[];
  /** Classes gated on a runtime condition (cva variant axes, cn(cond &&
   *  "x"), ternaries): resolved to decls at conversion, applied in the
   *  emitted render when `when` is truthy. */
  conditionalDecls?: { when: Expr; decls: StyleDecl[];
    variantDecls: VariantStyleDecl[] }[];
  unknownClasses: string[];
  classExpr?: Expr;
  /** Dynamic inline entries in source order (later wins, React
   *  semantics): `order` interleaves dynamic props and spreads. */
  inlineDynamic?: { property: string; value: Expr; order?: number }[];
  inlineSpread?: { expr: Expr; order?: number }[];
};

export type Pattern =
  | { k: "name"; name: string; ty?: string; mutable?: boolean; borrow?: "ref" | "refMut" }
  | { k: "wildcard" }
  | { k: "litPat"; value: string | number | boolean | null }
  | { k: "variant"; path: string; fields: Pattern[]; named?: boolean }
  | { k: "tuplePat"; items: Pattern[] }
  | { k: "orPat"; options: Pattern[] }
  | { k: "rangePat"; from?: Expr; to?: Expr; inclusive?: boolean }
  | { k: "object"; props: { key: string; computed?: Expr; value: Pattern }[]; rest?: string }
  | { k: "array"; items: (Pattern | null)[]; rest?: string }
  | { k: "default"; pattern: Pattern; value: Expr }
  | { k: "rest"; pattern: Pattern }
  | { k: "member"; object: Expr; name: string } // destructuring into obj.x
  | { k: "index"; object: Expr; index: Expr };

export type Param = { pattern: Pattern; ty?: string; optional?: boolean;
  /** Rust/Blood ownership: borrow (default in Blood), mut borrow, move */
  borrow?: "borrow" | "mut" | "move";
  /** TS constructor parameter property: runtime also assigns this.<name> */
  paramProperty?: boolean };

export type JsxAttr =
  | { name: string; value: Expr | true }
  | { spread: Expr };

export type Expr =
  | { k: "lit"; value: string | number | boolean | null }
  | { k: "undef" }
  | { k: "bigint"; value: string }
  | { k: "regex"; pattern: string; flags: string }
  | { k: "name"; name: string }
  | { k: "this" }
  | { k: "super" }
  | { k: "member"; object: Expr; name: string; optional?: boolean }
  | { k: "index"; object: Expr; index: Expr; optional?: boolean }
  | { k: "private"; object: Expr; name: string }
  | { k: "call"; callee: Expr; args: Arg[]; optional?: boolean }
  | { k: "new"; callee: Expr; args: Arg[] }
  | { k: "hook"; name: string; args: Arg[] } // useX(...) call, order preserved
  | { k: "binary"; op: string; left: Expr; right: Expr }
  | { k: "unary"; op: string; expr: Expr; prefix: boolean }
  | { k: "update"; op: string; target: Expr; prefix: boolean }
  | { k: "assign"; op: string; target: Expr | Pattern; value: Expr }
  | { k: "cond"; cond: Expr; then: Expr; else: Expr }
  | { k: "template"; parts: (string | Expr)[] }
  | { k: "tagged"; tag: Expr; parts: (string | Expr)[]; raw: string[] }
  | { k: "array"; items: (Arg | null)[] }
  | { k: "object"; props: ObjProp[] }
  | { k: "fn"; name?: string; params: Param[]; body: Stmt[]; async?: boolean;
      generator?: boolean; arrow?: boolean; exprBody?: Expr; retTy?: string;
      generics?: string[]; effects?: { needs?: string[]; fails?: string[] }; pub?: boolean }
  | { k: "class"; name?: string; super?: Expr; members: ClassMember[];
      decorators: Expr[] }
  | { k: "jsx"; tag: string | Expr; attrs: JsxAttr[]; children: Expr[];
      style?: NodeStyle; key?: Expr }
  | { k: "jsxText"; text: string }
  | { k: "await"; expr: Expr }
  | { k: "yield"; expr?: Expr; delegate?: boolean }
  | { k: "seq"; exprs: Expr[] }
  | { k: "import"; source: Expr } // dynamic import() — host obligation
  | { k: "importMeta" }
  | { k: "match"; scrutinee: Expr; arms: { pattern: Pattern; guard?: Expr; body: Expr }[] }
  | { k: "ref"; expr: Expr; mutable?: boolean }
  | { k: "deref"; expr: Expr }
  | { k: "propagate"; expr: Expr } // Rust/Blood `?`
  | { k: "tuple"; items: Expr[] }
  | { k: "structLit"; path: string; fields: { name: string; value: Expr }[]; rest?: Expr }
  | { k: "range"; from?: Expr; to?: Expr; inclusive?: boolean }
  | { k: "cast"; expr: Expr; ty: string }
  | { k: "block"; body: Stmt[]; tail?: Expr }
  | { k: "macro"; name: string; tokens: string }
  | { k: "unsupported"; construct: string; source: string };

export type Arg = { spread?: boolean; expr: Expr };

export type ObjProp =
  | { key: string; computed?: Expr; value: Expr; kind: "init" | "get" | "set" }
  | { spread: Expr };

export type ClassMember = {
  kind: "method" | "get" | "set" | "field" | "staticBlock";
  name: string;
  computed?: Expr;
  static?: boolean;
  private?: boolean;
  value?: Expr; // fn expr for methods, initializer for fields
  body?: Stmt[]; // staticBlock
  decorators: Expr[];
};

export type Stmt =
  | { k: "expr"; expr: Expr }
  | { k: "var"; line?: number; kind: "var" | "let" | "const"; decls: { pattern: Pattern; init?: Expr; ty?: string }[] }
  | { k: "fnDecl"; name: string; fn: Expr; line?: number }
  | { k: "classDecl"; name: string; class: Expr; line?: number }
  | { k: "return"; value?: Expr }
  | { k: "if"; cond: Expr; then: Stmt[]; else?: Stmt[] }
  | { k: "block"; body: Stmt[] }
  | { k: "for"; init?: Stmt | Expr; cond?: Expr; step?: Expr; body: Stmt[] }
  | { k: "forIn"; left: Stmt | Pattern | Expr; right: Expr; body: Stmt[] }
  | { k: "forOf"; left: Stmt | Pattern | Expr; right: Expr; body: Stmt[]; await?: boolean }
  | { k: "while"; cond: Expr; body: Stmt[] }
  | { k: "doWhile"; cond: Expr; body: Stmt[] }
  | { k: "switch"; disc: Expr; cases: { test?: Expr; body: Stmt[] }[] }
  | { k: "try"; body: Stmt[]; catchParam?: Pattern; catchBody?: Stmt[]; finallyBody?: Stmt[] }
  | { k: "throw"; value: Expr }
  | { k: "break"; label?: string }
  | { k: "continue"; label?: string }
  | { k: "label"; name: string; body: Stmt[] }
  | { k: "enum"; name: string; members: { name: string; value?: Expr }[]; const?: boolean }
  | { k: "namespace"; name: string; body: Stmt[] }
  | { k: "export"; line?: number; names: { local: string; exported: string; typeOnly?: boolean }[]; from?: string; default?: Expr }
  | { k: "empty" }
  | { k: "structDecl"; name: string; generics?: string[]; derives?: string[];
      fields: { name: string; ty: string; pub?: boolean }[]; tupleFields?: string[]; pub?: boolean; line?: number }
  | { k: "enumDecl"; name: string; generics?: string[]; derives?: string[]; pub?: boolean; line?: number;
      variants: { name: string; fields: { name?: string; ty: string }[] }[] }
  | { k: "traitDecl"; name: string; generics?: string[]; superTraits?: string[]; pub?: boolean; line?: number;
      methods: { name: string; params: Param[]; retTy?: string; body?: Stmt[] }[] }
  | { k: "implDecl"; trait?: string; ty: string; generics?: string[]; line?: number;
      methods: { name: string; params: Param[]; retTy?: string; body: Stmt[]; pub?: boolean }[] }
  | { k: "typeAlias"; name: string; generics?: string[]; ty: string; pub?: boolean; line?: number }
  | { k: "constDecl"; name: string; ty?: string; value: Expr; mutable?: boolean; pub?: boolean; line?: number }
  | { k: "unsupported"; construct: string; source: string };

export type ImportBinding = {
  local: string;
  imported: string; // "default" | "*" | name
  typeOnly?: boolean;
};

export type ModuleImport = {
  source: string;
  /** resolved module id (path relative to root), or null for host/asset */
  resolved: string | null;
  kind: "module" | "host" | "asset" | "unresolved";
  bindings: ImportBinding[];
  sideEffectOnly?: boolean;
  typeOnly?: boolean;
};

export type TypeDecl = { name: string; kind: "interface" | "alias" | "enum-type";
  /** source text of the declaration, retained verbatim (cheap, exact) */
  text: string; line: number };

export type Module = {
  id: string; // path relative to conversion root
  imports: ModuleImport[];
  exports: { local: string; exported: string; typeOnly?: boolean; from?: string;
    /** resolved module id for `export ... from`, same resolver as imports */
    fromResolved?: string | null }[];
  types: TypeDecl[];
  body: Stmt[];
  losses: Loss[];
  lineCount: number;
  /** CSS custom properties defined in this module (style strings) or
   *  the app CSS, for var() resolution at style emission. */
  cssVars?: Record<string, string>;
  /** classes defined in this module's style strings (parseCss) */
  cssClasses?: Record<string,
    { decls: StyleDecl[]; variantDecls: VariantStyleDecl[] }>;
  /** selector rules from side-effect stylesheet imports resolved
   *  outside the app CSS scan (node_modules sheets), as data for
   *  the runtime selector matcher */
  cssSelectorRules?: { selector: string; variant: string | null;
    decls: StyleDecl[] }[];
  /** module-unique const string bindings (className building blocks) */
  constStrings?: Record<string, string>;
};

/** Index entry derived from a module body function. The body itself lives
 *  once, in the module; this is a projection, not a second definition. */
export type FunctionIndex = {
  id: string; // "<module>#<name>"
  module: string;
  name: string;
  async: boolean;
  generator: boolean;
  params: Param[];
  retTy?: string;
  line: number;
};

export type ComponentIndex = FunctionIndex & {
  /** hook names in call order as written in the body (top level scan) */
  hooks: string[];
  propsTy?: string;
};

export type ConvertBundle = {
  schema: typeof CONVERT_SCHEMA;
  root: string;
  modules: Module[];
  components: ComponentIndex[];
  functions: FunctionIndex[];
  /** procedures are extracted by the server track from module bodies */
  procedures: unknown[];
  losses: Loss[];
  stats: ConvertStats;
};

export type ConvertStats = {
  files: number;
  filesZeroT2: number;
  filesZeroLoss: number;
  ms: number;
  lossesByConstruct: { construct: string; tier: string; files: number; occurrences: number }[];
};

/** The tag lists, exported so the Rust mirror and tests enumerate from the
 *  one definition instead of restating it. */
export const EXPR_TAGS = [
  "lit", "undef", "bigint", "regex", "name", "this", "super", "member",
  "index", "private", "call", "new", "hook", "binary", "unary", "update",
  "assign", "cond", "template", "tagged", "array", "object", "fn", "class",
  "jsx", "jsxText", "await", "yield", "seq", "import", "importMeta",
  "match", "ref", "deref", "propagate", "tuple", "structLit", "range",
  "cast", "block", "macro", "unsupported",
] as const;

export const STMT_TAGS = [
  "expr", "var", "fnDecl", "classDecl", "return", "if", "block", "for",
  "forIn", "forOf", "while", "doWhile", "switch", "try", "throw", "break",
  "continue", "label", "enum", "namespace", "export", "empty",
  "structDecl", "enumDecl", "traitDecl", "implDecl", "typeAlias", "constDecl",
  "unsupported",
] as const;

export const HOOKS_KNOWN = [
  "useState", "useRef", "useEffect", "useLayoutEffect", "useMemo",
  "useCallback", "useId", "useSyncExternalStore", "useContext",
  "useReducer", "useTransition", "useDeferredValue", "useImperativeHandle",
  "useDebugValue", "useInsertionEffect", "useOptimistic", "useActionState",
] as const;

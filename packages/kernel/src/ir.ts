// slop IR — THE one canonical intermediate representation (schema
// `slop.ir/1`). Every frontend lifts to this; every emitter emits from
// this or from a named projection of it. A->B is lift(A) then emit(B):
// 2N adapters, never N^2. There is no second IR: the former translator
// IR and convert IR (`slop.convert/1` bundle) merged here 2027-01-02
// (PLAN 1). The convert vocabulary is the canonical node set because it
// is the exact superset (patterns, JSX, hooks, classes, Rust/Blood
// constructs); the translator vocabulary survives only as the *preset
// projection* (`View*` types below), a subset view that preset
// lift/emit consume. The projection is derived, not a second
// definition: `IR_TAG_MAP` enumerates every projection tag and its
// canonical tag, and `viewModuleToCanonical` /
// `canonicalModuleToView` are the only crossings. Anything a crossing
// cannot carry exactly is a named Loss, never silent. Doc/Template/
// Rune node trees are format projections carried as ViewDecl payloads,
// not code IRs. The Rust runtime mirrors the canonical tag set
// (packages/runtime/crates/slop-runtime/src/ir.rs); changing a tag
// here means regenerating that mirror.
//
// Canonical desugars in the preset projection (core parse.ts produces
// these; emitters need no special cases): see git history of the
// pre-merge translator IR — regex/optional-chain/slice/spread/nested
// decl markers/generators/super/decorators/match/mod-vs-%/canonical
// helper calls are projection-level spellings, mapped by IR_TAG_MAP
// crossings (e.g. interp->template, ternary->cond, lambda->fn,
// map->object, native->unsupported).

// ---- Canonical node set (the one IR) ----

export const IR_SCHEMA = "slop.ir/1" as const;
/** Bundle schema: a ConvertBundle is a whole-app document in the one IR. */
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
  | { k: "lit"; value: string | number | boolean | null; float?: boolean }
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
  | { k: "array"; items: (Arg | null)[]; list?: boolean; repeat?: Expr }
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
  | { k: "macro"; name: string; tokens: string; args?: Expr[] }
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
  | { k: "break"; label?: string; value?: Expr }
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
      methods: { name: string; params: Param[]; retTy?: string; body?: Stmt[];
        async?: boolean; effects?: { needs?: string[]; fails?: string[] } }[] }
  | { k: "implDecl"; trait?: string; ty: string; generics?: string[]; line?: number;
      methods: { name: string; params: Param[]; retTy?: string; body: Stmt[]; pub?: boolean;
        async?: boolean; effects?: { needs?: string[]; fails?: string[] } }[] }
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

// ---- Preset projection (subset view of the canonical IR) ----

export type Span = { start: number; end: number; line: number };

export type ViewType =
  | { kind: "int" } | { kind: "float" } | { kind: "bool" }
  | { kind: "string" } | { kind: "void" } | { kind: "any" }
  | { kind: "array"; of: ViewType }
  | { kind: "map"; key: ViewType; value: ViewType }
  | { kind: "option"; of: ViewType }
  | { kind: "named"; name: string; args?: ViewType[] }
  | { kind: "fn"; params: ViewType[]; ret: ViewType };

export const T = {
  int: { kind: "int" } as ViewType, float: { kind: "float" } as ViewType,
  bool: { kind: "bool" } as ViewType, string: { kind: "string" } as ViewType,
  void: { kind: "void" } as ViewType, any: { kind: "any" } as ViewType,
  array: (of: ViewType): ViewType => ({ kind: "array", of }),
  map: (key: ViewType, value: ViewType): ViewType => ({ kind: "map", key, value }),
  option: (of: ViewType): ViewType => ({ kind: "option", of }),
  named: (name: string, args?: ViewType[]): ViewType => ({ kind: "named", name, args }),
};

export type ViewExpr =
  | { kind: "int"; value: number; span?: Span }
  | { kind: "float"; value: number; span?: Span }
  | { kind: "bool"; value: boolean; span?: Span }
  | { kind: "string"; value: string; span?: Span }
  | { kind: "interp"; parts: (string | ViewExpr)[]; span?: Span } // f-string / template / format!
  | { kind: "null"; span?: Span }
  | { kind: "name"; name: string; span?: Span }
  | { kind: "array"; items: ViewExpr[]; span?: Span }
  | { kind: "map"; entries: { key: ViewExpr; value: ViewExpr }[]; span?: Span }
  | { kind: "binary"; op: string; left: ViewExpr; right: ViewExpr; span?: Span } // incl. "??" null-coalesce (NOT ||: 0/""/false survive)
  | { kind: "unary"; op: string; expr: ViewExpr; span?: Span }
  | { kind: "ternary"; cond: ViewExpr; then: ViewExpr; else: ViewExpr; span?: Span } // c ? a : b / a if c else b / if-expr
  | { kind: "call"; callee: ViewExpr; args: ViewExpr[]; typeArgs?: ViewType[]; span?: Span }
  // canonical calls: slice(obj, from|null, to|null, step?) = obj[from:to];
  // __spread(x) as array item / call arg / map value = ...x / *x / **x
  | { kind: "member"; object: ViewExpr; name: string; optional?: boolean; span?: Span } // optional: ?. / &. / ?->
  | { kind: "index"; object: ViewExpr; index: ViewExpr; span?: Span }
  | { kind: "lambda"; params: ViewParam[]; ret?: ViewType; body: ViewExpr | ViewStmt[]; async?: boolean; generator?: boolean; accessor?: "get" | "set"; name?: string; typeParams?: string[]; typeParamBounds?: Record<string, string>; span?: Span }
  | { kind: "await"; expr: ViewExpr; span?: Span }
  | { kind: "yield"; value?: ViewExpr; delegate?: boolean; span?: Span } // yield v / yield* v / yield from v
  | { kind: "new"; callee: ViewExpr; args: ViewExpr[]; typeArgs?: ViewType[]; fields?: string[]; span?: Span } // new X<T>(...) / struct literal P{x:1} (fields parallel to args)
  | { kind: "native"; source: string; lang: string; span?: Span }; // T2, stays home

export type ViewStmt =
  | { kind: "let"; name: string; type?: ViewType; mutable: boolean; init?: ViewExpr; span?: Span }
  | { kind: "assign"; target: ViewExpr; op: string; value: ViewExpr; span?: Span } // op: = += -= *= /=
  | { kind: "return"; value?: ViewExpr; span?: Span }
  | { kind: "expr"; expr: ViewExpr; span?: Span }
  | { kind: "if"; cond: ViewExpr; then: ViewStmt[]; else?: ViewStmt[]; span?: Span }
  | { kind: "while"; cond: ViewExpr; body: ViewStmt[]; span?: Span }
  | { kind: "forRange"; name: string; from: ViewExpr; to: ViewExpr; inclusive?: boolean; body: ViewStmt[]; span?: Span }
  | { kind: "forEach"; name: string; keyName?: string; keyKind?: "index" | "key"; iter: ViewExpr; body: ViewStmt[]; async?: boolean; span?: Span } // keyName: range i,v / foreach k=>v / items(); async: for await / async for
  | { kind: "forC"; init?: ViewStmt; cond?: ViewExpr; step?: ViewStmt; body: ViewStmt[]; span?: Span }
  // catches: multiple typed handlers (Python except A / except B, Java
  // multi-catch). When present, catchName/catchType/catchBody mirror the
  // FIRST handler so legacy emitters render at least that one; emitters
  // that understand `catches` render all and ignore the mirror.
  | { kind: "try"; body: ViewStmt[]; catchName?: string; catchType?: string; catchBody?: ViewStmt[]; catches?: { name?: string; type?: string; body: ViewStmt[] }[]; finallyBody?: ViewStmt[]; span?: Span }
  // throw with no value = bare rethrow (Python raise / C# throw;);
  // core parse resolves it against the enclosing handler binding, so
  // it only survives outside a handler (invalid source, T1-reported)
  | { kind: "throw"; value?: ViewExpr; span?: Span }
  | { kind: "break"; span?: Span }
  | { kind: "continue"; span?: Span }
  | { kind: "comment"; text: string; span?: Span }
  | { kind: "native"; source: string; lang: string; span?: Span };

export type ViewParam = { name: string; type?: ViewType; default?: ViewExpr; optional?: boolean; variadic?: boolean; kwargs?: boolean };

export type ViewMethod = {
  name: string; params: ViewParam[]; ret?: ViewType; body: ViewStmt[];
  async?: boolean; static?: boolean; isConstructor?: boolean; typeParams?: string[];
  generator?: boolean; accessor?: "get" | "set"; classMethod?: boolean;
  typeParamBounds?: Record<string, string>;
  abstract?: boolean; cached?: boolean; deleter?: boolean;
};

export type { DocBlock, DocData, DocInline, DocListItem } from "./doc-ir";
export type { TplFilter, TplNode } from "./template-ir";

export type ViewDecl =
  | { kind: "fn"; name: string; params: ViewParam[]; ret?: ViewType; body: ViewStmt[]; async?: boolean; generator?: boolean; exported?: boolean; typeParams?: string[]; typeParamBounds?: Record<string, string>; static?: boolean; span?: Span }
  | { kind: "class"; name: string; fields: { name: string; type?: ViewType; init?: ViewExpr }[]; methods: ViewMethod[]; extends?: string; typeParams?: string[]; typeParamBounds?: Record<string, string>; exported?: boolean; span?: Span }
  | { kind: "struct"; name: string; fields: { name: string; type?: ViewType }[]; exported?: boolean; span?: Span }
  | { kind: "enum"; name: string; variants: string[]; exported?: boolean; span?: Span }
  | { kind: "const"; name: string; type?: ViewType; value: ViewExpr; exported?: boolean; span?: Span }
  | { kind: "import"; source: string; names?: string[]; alias?: string; namespace?: boolean; aliases?: Record<string, string>; span?: Span }
  | { kind: "alias"; name: string; type: ViewType; span?: Span }
  | { kind: "comment"; text: string; span?: Span }
  | { kind: "doc"; blocks: import("./doc-ir").DocBlock[]; span?: Span }
  | { kind: "template"; nodes: import("./template-ir").TplNode[]; span?: Span }
  | { kind: "native"; source: string; lang: string; span?: Span };

export type ViewModule = { name?: string; decls: ViewDecl[] };

/** Canonical JSON (sorted keys) — hash-equal IR across lift/emit round-trips. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined && k !== "span").sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export function irHash(m: ViewModule): string {
  let h = 0x811c9dc5;
  const s = canonical(m);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// ---- Crossings: preset projection <-> canonical IR ----
// The only place the two vocabularies meet. Total functions: every
// projection node maps to a canonical node and back; whatever cannot
// be carried exactly is a named Loss (T1 bridged / T2 native payload).

/** Every projection tag and the canonical tag it derives from. */
export const IR_TAG_MAP = {
  expr: {
    int: "lit", float: "lit", bool: "lit", string: "lit", null: "lit",
    interp: "template", name: "name", array: "array", map: "object",
    binary: "binary", unary: "unary", ternary: "cond", call: "call",
    member: "member", index: "index", lambda: "fn", await: "await",
    yield: "yield", new: "new", native: "unsupported",
  },
  stmt: {
    let: "var", assign: "expr", return: "return", expr: "expr", if: "if",
    while: "while", forRange: "for", forEach: "forOf", forC: "for",
    try: "try", throw: "throw", break: "break", continue: "continue",
    comment: "unsupported", native: "unsupported",
  },
  decl: {
    fn: "fnDecl", class: "classDecl", struct: "structDecl",
    enum: "enumDecl", const: "constDecl", import: "moduleImport",
    alias: "typeAlias", comment: "unsupported", doc: "unsupported",
    template: "unsupported", native: "unsupported",
  },
} as const;

type Crossing = { losses: Loss[]; file: string };
const loss = (c: Crossing, tier: "T1" | "T2", construct: string, message: string) =>
  c.losses.push({ tier, construct: `ir/${construct}`, file: c.file, line: 0, message });
const tyText = (t?: ViewType) => t ? JSON.stringify(t) : undefined;
const tyParse = (s?: string): ViewType | undefined => {
  if (!s) return undefined;
  try { const v = JSON.parse(s); return v && typeof v === "object" && "kind" in v ? v : { kind: "named", name: s }; }
  catch { return { kind: "named", name: s }; }
};

function vParam(p: ViewParam, c: Crossing): Param {
  let pattern: Pattern = { k: "name", name: p.name, ty: tyText(p.type) };
  if (p.default) pattern = { k: "default", pattern, value: vExpr(p.default, c) };
  if (p.variadic || p.kwargs) pattern = { k: "rest", pattern };
  if (p.kwargs) loss(c, "T1", "kwargs", "**kwargs parameter bridged as rest pattern");
  return { pattern, ty: tyText(p.type), optional: p.optional };
}
function cParam(p: Param, c: Crossing): ViewParam {
  let pat = p.pattern, variadic = false, def: ViewExpr | undefined;
  if (pat.k === "rest") { variadic = true; pat = pat.pattern; }
  if (pat.k === "default") { def = cExpr(pat.value, c); pat = pat.pattern; }
  if (pat.k !== "name") {
    loss(c, "T2", "pattern-param", `canonical ${pat.k} parameter has no projection spelling`);
    return { name: "__pattern", type: tyParse(p.ty), optional: p.optional };
  }
  return { name: pat.name, type: tyParse(p.ty ?? pat.ty), default: def,
    optional: p.optional, variadic: variadic || undefined };
}

function vExpr(e: ViewExpr, c: Crossing): Expr {
  switch (e.kind) {
    case "int": case "float": case "bool": case "string":
      return { k: "lit", value: e.value };
    case "null": return { k: "lit", value: null };
    case "interp": return { k: "template",
      parts: e.parts.map((p) => typeof p === "string" ? p : vExpr(p, c)) };
    case "name": return { k: "name", name: e.name };
    case "array": return { k: "array", items: e.items.map((i) => ({ expr: vExpr(i, c) })) };
    case "map": return { k: "object", props: e.entries.map((en) =>
      en.key.kind === "string"
        ? { key: en.key.value, value: vExpr(en.value, c), kind: "init" as const }
        : { key: "", computed: vExpr(en.key, c), value: vExpr(en.value, c), kind: "init" as const }) };
    case "binary": return { k: "binary", op: e.op, left: vExpr(e.left, c), right: vExpr(e.right, c) };
    case "unary": return { k: "unary", op: e.op, expr: vExpr(e.expr, c), prefix: true };
    case "ternary": return { k: "cond", cond: vExpr(e.cond, c), then: vExpr(e.then, c), else: vExpr(e.else, c) };
    case "call": case "new": {
      if (e.typeArgs?.length) loss(c, "T1", "type-args", "generic type arguments not carried in canonical call");
      const args = e.args.map((a) => ({ expr: vExpr(a, c) }));
      return e.kind === "call"
        ? { k: "call", callee: vExpr(e.callee, c), args }
        : { k: "new", callee: vExpr(e.callee, c), args };
    }
    case "member": return { k: "member", object: vExpr(e.object, c), name: e.name, optional: e.optional };
    case "index": return { k: "index", object: vExpr(e.object, c), index: vExpr(e.index, c) };
    case "lambda": {
      if (e.accessor) loss(c, "T1", "accessor", "lambda accessor kind not carried canonically");
      if (e.typeParamBounds && Object.keys(e.typeParamBounds).length)
        loss(c, "T1", "type-param-bounds", "generic bounds are type text, not carried canonically");
      const base = { k: "fn" as const, name: e.name, params: e.params.map((p) => vParam(p, c)),
        async: e.async, generator: e.generator, retTy: tyText(e.ret), generics: e.typeParams };
      return Array.isArray(e.body)
        ? { ...base, body: e.body.flatMap((s) => vStmt(s, c)) }
        : { ...base, body: [], exprBody: vExpr(e.body, c) };
    }
    case "await": return { k: "await", expr: vExpr(e.expr, c) };
    case "yield": return { k: "yield", expr: e.value ? vExpr(e.value, c) : undefined, delegate: e.delegate };
    case "native": return { k: "unsupported", construct: `native/${e.lang}`, source: e.source };
  }
}

function cExpr(e: Expr, c: Crossing): ViewExpr {
  const native = (construct: string): ViewExpr => {
    loss(c, "T2", construct, `canonical ${e.k} has no preset-projection spelling; carried native`);
    return { kind: "native", source: JSON.stringify(e), lang: "slop-ir" };
  };
  switch (e.k) {
    case "lit": return e.value === null ? { kind: "null" }
      : typeof e.value === "string" ? { kind: "string", value: e.value }
      : typeof e.value === "boolean" ? { kind: "bool", value: e.value }
      : Number.isInteger(e.value) ? { kind: "int", value: e.value }
      : { kind: "float", value: e.value };
    case "undef": loss(c, "T1", "undef", "undefined bridged as null in projection"); return { kind: "null" };
    case "name": return { kind: "name", name: e.name };
    case "this": return { kind: "name", name: "this" };
    case "super": return { kind: "name", name: "super" };
    case "template": return { kind: "interp",
      parts: e.parts.map((p) => typeof p === "string" ? p : cExpr(p, c)) };
    case "array": return { kind: "array", items: e.items.filter(Boolean)
      .map((i) => cExpr((i as Arg).expr, c)) };
    case "object": return { kind: "map", entries: e.props.map((p) => "spread" in p
      ? { key: { kind: "name" as const, name: "__spread" }, value: cExpr(p.spread, c) }
      : { key: p.computed ? cExpr(p.computed, c) : { kind: "string" as const, value: p.key },
          value: cExpr(p.value, c) }) };
    case "binary": return { kind: "binary", op: e.op, left: cExpr(e.left, c), right: cExpr(e.right, c) };
    case "unary": return { kind: "unary", op: e.op, expr: cExpr(e.expr, c) };
    case "cond": return { kind: "ternary", cond: cExpr(e.cond, c), then: cExpr(e.then, c), else: cExpr(e.else, c) };
    case "call": return { kind: "call", callee: cExpr(e.callee, c),
      args: e.args.map((a) => a.spread
        ? { kind: "call" as const, callee: { kind: "name" as const, name: "__spread" }, args: [cExpr(a.expr, c)] }
        : cExpr(a.expr, c)) };
    case "new": return { kind: "new", callee: cExpr(e.callee, c), args: e.args.map((a) => cExpr(a.expr, c)) };
    case "member": return { kind: "member", object: cExpr(e.object, c), name: e.name, optional: e.optional };
    case "index": return { kind: "index", object: cExpr(e.object, c), index: cExpr(e.index, c) };
    case "private": return { kind: "member", object: cExpr(e.object, c), name: `__private_${e.name}` };
    case "fn": return { kind: "lambda", name: e.name, params: e.params.map((p) => cParam(p, c)),
      ret: tyParse(e.retTy), async: e.async, generator: e.generator, typeParams: e.generics,
      body: e.exprBody ? cExpr(e.exprBody, c) : e.body.flatMap((s) => cStmt(s, c)) };
    case "await": return { kind: "await", expr: cExpr(e.expr, c) };
    case "yield": return { kind: "yield", value: e.expr ? cExpr(e.expr, c) : undefined, delegate: e.delegate };
    case "assign": return { kind: "call", callee: { kind: "name", name: "__assign" },
      args: ["k" in e.target ? cExpr(e.target, c) : { kind: "string", value: JSON.stringify(e.target) },
        { kind: "string", value: e.op }, cExpr(e.value, c)] };
    case "update": return { kind: "call", callee: { kind: "name", name: "__update" },
      args: [cExpr(e.target, c), { kind: "string", value: e.op }] };
    case "regex": return { kind: "new", callee: { kind: "name", name: "RegExp" },
      args: [{ kind: "string", value: e.pattern }, { kind: "string", value: e.flags }] };
    case "import": return { kind: "call", callee: { kind: "name", name: "__dynamicImport" },
      args: [cExpr(e.source, c)] };
    case "importMeta": return { kind: "name", name: "__importMeta" };
    case "cast": loss(c, "T1", "cast", "cast erased in projection"); return cExpr(e.expr, c);
    case "block": return e.tail ? cExpr(e.tail, c) : native("block-expr");
    case "unsupported": return e.construct.startsWith("native/")
      ? { kind: "native", source: e.source, lang: e.construct.slice(7) }
      : native(e.construct);
    default: return native(e.k);
  }
}

function vStmt(s: ViewStmt, c: Crossing): Stmt[] {
  switch (s.kind) {
    case "let": return [{ k: "var", kind: s.mutable ? "let" : "const",
      decls: [{ pattern: { k: "name", name: s.name, ty: tyText(s.type) },
        init: s.init ? vExpr(s.init, c) : undefined, ty: tyText(s.type) }] }];
    case "assign": return [{ k: "expr", expr: { k: "assign", op: s.op,
      target: vExpr(s.target, c), value: vExpr(s.value, c) } }];
    case "return": return [{ k: "return", value: s.value ? vExpr(s.value, c) : undefined }];
    case "expr": return [{ k: "expr", expr: vExpr(s.expr, c) }];
    case "if": return [{ k: "if", cond: vExpr(s.cond, c),
      then: s.then.flatMap((x) => vStmt(x, c)),
      else: s.else?.flatMap((x) => vStmt(x, c)) }];
    case "while": return [{ k: "while", cond: vExpr(s.cond, c), body: s.body.flatMap((x) => vStmt(x, c)) }];
    case "forRange": return [{ k: "for",
      init: { k: "var", kind: "let", decls: [{ pattern: { k: "name", name: s.name }, init: vExpr(s.from, c) }] },
      cond: { k: "binary", op: s.inclusive ? "<=" : "<", left: { k: "name", name: s.name }, right: vExpr(s.to, c) },
      step: { k: "assign", op: "+=", target: { k: "name", name: s.name }, value: { k: "lit", value: 1 } },
      body: s.body.flatMap((x) => vStmt(x, c)) }];
    case "forEach": {
      const left: Stmt = { k: "var", kind: "let", decls: [{ pattern: s.keyName
        ? { k: "array", items: [{ k: "name", name: s.keyName }, { k: "name", name: s.name }] }
        : { k: "name", name: s.name } }] };
      if (s.keyName) loss(c, "T1", "foreach-key", "key/value iteration bridged as array pattern");
      return [{ k: "forOf", left, right: vExpr(s.iter, c), await: s.async,
        body: s.body.flatMap((x) => vStmt(x, c)) }];
    }
    case "forC": return [{ k: "for",
      init: s.init ? vStmt(s.init, c)[0] : undefined,
      cond: s.cond ? vExpr(s.cond, c) : undefined,
      step: s.step?.kind === "assign"
        ? { k: "assign", op: s.step.op, target: vExpr(s.step.target, c), value: vExpr(s.step.value, c) }
        : s.step?.kind === "expr" ? vExpr(s.step.expr, c) : undefined,
      body: s.body.flatMap((x) => vStmt(x, c)) }];
    case "try": {
      if (s.catches && s.catches.length > 1)
        loss(c, "T1", "multi-catch", `${s.catches.length} typed handlers bridged to first canonical handler`);
      return [{ k: "try", body: s.body.flatMap((x) => vStmt(x, c)),
        catchParam: s.catchName ? { k: "name", name: s.catchName } : undefined,
        catchBody: s.catchBody?.flatMap((x) => vStmt(x, c)),
        finallyBody: s.finallyBody?.flatMap((x) => vStmt(x, c)) }];
    }
    case "throw": return [{ k: "throw", value: s.value ? vExpr(s.value, c) : { k: "name", name: "__exc" } }];
    case "break": return [{ k: "break" }];
    case "continue": return [{ k: "continue" }];
    case "comment": return [{ k: "unsupported", construct: "comment", source: s.text }];
    case "native": return [{ k: "unsupported", construct: `native/${s.lang}`, source: s.source }];
  }
}

function cStmt(s: Stmt, c: Crossing): ViewStmt[] {
  const native = (): ViewStmt[] => {
    loss(c, "T2", s.k, `canonical ${s.k} has no preset-projection spelling; carried native`);
    return [{ kind: "native", source: JSON.stringify(s), lang: "slop-ir" }];
  };
  switch (s.k) {
    case "expr": return s.expr.k === "assign" && "k" in s.expr.target
      ? [{ kind: "assign", target: cExpr(s.expr.target, c), op: s.expr.op, value: cExpr(s.expr.value, c) }]
      : [{ kind: "expr", expr: cExpr(s.expr, c) }];
    case "var": return s.decls.map((d) => d.pattern.k === "name"
      ? { kind: "let" as const, name: d.pattern.name, type: tyParse(d.ty),
          mutable: s.kind !== "const", init: d.init ? cExpr(d.init, c) : undefined }
      : { kind: "native" as const, source: JSON.stringify(d), lang: "slop-ir" });
    case "return": return [{ kind: "return", value: s.value ? cExpr(s.value, c) : undefined }];
    case "if": return [{ kind: "if", cond: cExpr(s.cond, c),
      then: s.then.flatMap((x) => cStmt(x, c)), else: s.else?.flatMap((x) => cStmt(x, c)) }];
    case "while": return [{ kind: "while", cond: cExpr(s.cond, c), body: s.body.flatMap((x) => cStmt(x, c)) }];
    case "block": return s.body.flatMap((x) => cStmt(x, c));
    case "for": {
      // range-loop pattern (init/cond/step) projects back to forRange
      const init = "k" in (s.init ?? {}) && s.init?.k === "var" ? s.init.decls[0] : undefined;
      if (init?.pattern.k === "name" && init.init && s.cond?.k === "binary" &&
          (s.cond.op === "<" || s.cond.op === "<=") && s.cond.left.k === "name" &&
          s.cond.left.name === init.pattern.name && s.step?.k === "assign" &&
          s.step.op === "+=" && s.step.value.k === "lit" && s.step.value.value === 1)
        return [{ kind: "forRange", name: init.pattern.name, from: cExpr(init.init, c),
          to: cExpr(s.cond.right, c), inclusive: s.cond.op === "<=" || undefined,
          body: s.body.flatMap((x) => cStmt(x, c)) }];
      return [{ kind: "forC",
      init: s.init && "k" in s.init ? cStmt(s.init, c)[0] : undefined,
      cond: s.cond ? cExpr(s.cond, c) : undefined,
      step: s.step?.k === "assign" && "k" in s.step.target
        ? { kind: "assign", target: cExpr(s.step.target, c), op: s.step.op, value: cExpr(s.step.value, c) }
        : s.step ? { kind: "expr", expr: cExpr(s.step, c) } : undefined,
      body: s.body.flatMap((x) => cStmt(x, c)) }]; }
    case "forOf": case "forIn": {
      const left = "k" in s.left && s.left.k === "var" ? s.left.decls[0]?.pattern : undefined;
      if (left?.k === "name") return [{ kind: "forEach", name: left.name,
        iter: cExpr(s.right, c), async: s.k === "forOf" ? s.await : undefined,
        body: s.body.flatMap((x) => cStmt(x, c)) }];
      if (left?.k === "array" && left.items[0]?.k === "name" && left.items[1]?.k === "name")
        return [{ kind: "forEach", keyName: left.items[0].name, name: left.items[1].name,
          iter: cExpr(s.right, c), body: s.body.flatMap((x) => cStmt(x, c)) }];
      return native();
    }
    case "try": return [{ kind: "try", body: s.body.flatMap((x) => cStmt(x, c)),
      catchName: s.catchParam?.k === "name" ? s.catchParam.name : undefined,
      catchBody: s.catchBody?.flatMap((x) => cStmt(x, c)),
      finallyBody: s.finallyBody?.flatMap((x) => cStmt(x, c)) }];
    case "throw": return [{ kind: "throw", value: cExpr(s.value, c) }];
    case "break": return [{ kind: "break" }];
    case "continue": return [{ kind: "continue" }];
    case "empty": return [];
    case "export": return [];
    case "unsupported": return s.construct === "comment"
      ? [{ kind: "comment", text: s.source }]
      : s.construct.startsWith("native/")
        ? [{ kind: "native", source: s.source, lang: s.construct.slice(7) }]
        : native();
    default: return native();
  }
}

/** Preset projection module -> canonical module. Total, losses named. */
export function viewModuleToCanonical(m: ViewModule, id = m.name ?? ""):
  { module: Module; losses: Loss[] } {
  const c: Crossing = { losses: [], file: id };
  const imports: ModuleImport[] = [], body: Stmt[] = [];
  const exports: Module["exports"] = [], types: TypeDecl[] = [];
  const fnExpr = (name: string, params: ViewParam[], ret: ViewType | undefined,
    b: ViewStmt[], extra: Partial<Extract<Expr, { k: "fn" }>> = {}): Expr =>
    ({ k: "fn", name, params: params.map((p) => vParam(p, c)), body: b.flatMap((s) => vStmt(s, c)),
       retTy: tyText(ret), ...extra });
  for (const d of m.decls) {
    switch (d.kind) {
      case "import": imports.push({ source: d.source, resolved: null, kind: "unresolved",
        bindings: [
          ...(d.namespace && d.alias ? [{ local: d.alias, imported: "*" }] : []),
          ...(d.names ?? []).map((n) => ({ local: d.aliases?.[n] ?? n, imported: n })),
          ...(!d.namespace && d.alias && !d.names ? [{ local: d.alias, imported: "default" }] : []),
        ] }); break;
      case "fn": body.push({ k: "fnDecl", name: d.name,
        fn: fnExpr(d.name, d.params, d.ret, d.body,
          { async: d.async, generator: d.generator, generics: d.typeParams }) });
        if (d.exported) exports.push({ local: d.name, exported: d.name }); break;
      case "class": body.push({ k: "classDecl", name: d.name, class: { k: "class", name: d.name,
        super: d.extends ? { k: "name", name: d.extends } : undefined, decorators: [],
        members: [
          ...d.fields.map((f): ClassMember => ({ kind: "field", name: f.name, decorators: [],
            value: f.init ? vExpr(f.init, c) : undefined })),
          ...d.methods.map((me): ClassMember => ({ kind: me.accessor ?? "method", name: me.name,
            static: me.static, decorators: [],
            value: fnExpr(me.name, me.params, me.ret, me.body,
              { async: me.async, generator: me.generator, generics: me.typeParams }) })),
        ] } });
        if (d.exported) exports.push({ local: d.name, exported: d.name }); break;
      case "struct": body.push({ k: "structDecl", name: d.name,
        fields: d.fields.map((f) => ({ name: f.name, ty: tyText(f.type) ?? "any" })) }); break;
      case "enum": body.push({ k: "enumDecl", name: d.name,
        variants: d.variants.map((v) => ({ name: v, fields: [] })) }); break;
      case "const": body.push({ k: "constDecl", name: d.name, ty: tyText(d.type),
        value: vExpr(d.value, c) });
        if (d.exported) exports.push({ local: d.name, exported: d.name }); break;
      case "alias": body.push({ k: "typeAlias", name: d.name, ty: tyText(d.type) ?? "any" });
        types.push({ name: d.name, kind: "alias", text: tyText(d.type) ?? "", line: 0 }); break;
      case "comment": body.push({ k: "unsupported", construct: "comment", source: d.text }); break;
      case "doc": case "template":
        body.push({ k: "unsupported", construct: `projection/${d.kind}`, source: JSON.stringify(d) }); break;
      case "native": body.push({ k: "unsupported", construct: `native/${d.lang}`, source: d.source }); break;
    }
  }
  return { losses: c.losses, module: { id, imports, exports, types, body,
    losses: c.losses, lineCount: 0 } };
}

/** Canonical module -> preset projection module. Total, losses named. */
export function canonicalModuleToView(m: Module): { module: ViewModule; losses: Loss[] } {
  const c: Crossing = { losses: [], file: m.id };
  const decls: ViewDecl[] = [];
  const exported = new Set(m.exports.map((e) => e.local));
  for (const i of m.imports) decls.push({ kind: "import", source: i.source,
    names: i.bindings.filter((b) => b.imported !== "*" && b.imported !== "default").map((b) => b.imported),
    aliases: Object.fromEntries(i.bindings.filter((b) => b.local !== b.imported)
      .map((b) => [b.imported, b.local])),
    alias: i.bindings.find((b) => b.imported === "*" || b.imported === "default")?.local,
    namespace: i.bindings.some((b) => b.imported === "*") || undefined });
  const fnDecl = (name: string, e: Expr): ViewDecl => e.k === "fn"
    ? { kind: "fn", name, params: e.params.map((p) => cParam(p, c)), ret: tyParse(e.retTy),
        body: e.exprBody ? [{ kind: "return", value: cExpr(e.exprBody, c) }]
          : e.body.flatMap((s) => cStmt(s, c)),
        async: e.async, generator: e.generator, typeParams: e.generics,
        exported: exported.has(name) || undefined }
    : { kind: "native", source: JSON.stringify(e), lang: "slop-ir" };
  for (const s of m.body) {
    switch (s.k) {
      case "fnDecl": decls.push(fnDecl(s.name, s.fn)); break;
      case "classDecl": {
        if (s.class.k !== "class") { decls.push({ kind: "native", source: JSON.stringify(s), lang: "slop-ir" }); break; }
        decls.push({ kind: "class", name: s.name,
          extends: s.class.super?.k === "name" ? s.class.super.name : undefined,
          exported: exported.has(s.name) || undefined,
          fields: s.class.members.filter((x) => x.kind === "field")
            .map((f) => ({ name: f.name, init: f.value ? cExpr(f.value, c) : undefined })),
          methods: s.class.members.filter((x) => x.kind !== "field" && x.kind !== "staticBlock")
            .map((me): ViewMethod => me.value?.k === "fn"
              ? { name: me.name, params: me.value.params.map((p) => cParam(p, c)),
                  ret: tyParse(me.value.retTy), body: me.value.body.flatMap((x) => cStmt(x, c)),
                  async: me.value.async, generator: me.value.generator, static: me.static,
                  accessor: me.kind === "get" || me.kind === "set" ? me.kind : undefined,
                  isConstructor: me.name === "constructor" || undefined }
              : { name: me.name, params: [], body: [] }) });
        break;
      }
      case "structDecl": decls.push({ kind: "struct", name: s.name,
        fields: s.fields.map((f) => ({ name: f.name, type: tyParse(f.ty) })) }); break;
      case "enumDecl": decls.push({ kind: "enum", name: s.name,
        variants: s.variants.map((v) => v.name) }); break;
      case "enum": decls.push({ kind: "enum", name: s.name, variants: s.members.map((x) => x.name) }); break;
      case "constDecl": decls.push({ kind: "const", name: s.name, type: tyParse(s.ty),
        value: cExpr(s.value, c), exported: exported.has(s.name) || undefined }); break;
      case "typeAlias": decls.push({ kind: "alias", name: s.name,
        type: tyParse(s.ty) ?? { kind: "any" } }); break;
      case "unsupported":
        if (s.construct === "comment") decls.push({ kind: "comment", text: s.source });
        else if (s.construct.startsWith("projection/")) {
          try { decls.push(JSON.parse(s.source) as ViewDecl); }
          catch { decls.push({ kind: "native", source: s.source, lang: "slop-ir" }); }
        } else if (s.construct.startsWith("native/"))
          decls.push({ kind: "native", source: s.source, lang: s.construct.slice(7) });
        else { loss(c, "T2", s.construct, "canonical unsupported carried native in projection");
          decls.push({ kind: "native", source: s.source, lang: "slop-ir" }); }
        break;
      default:
        loss(c, "T1", s.k, "top-level canonical statement bridged in projection decls");
        for (const vs of cStmt(s, c))
          decls.push(vs.kind === "native" ? vs
            : { kind: "const", name: "__stmt", value: { kind: "native", source: JSON.stringify(vs), lang: "slop-ir" } });
    }
  }
  return { losses: c.losses, module: { name: m.id || undefined, decls } };
}

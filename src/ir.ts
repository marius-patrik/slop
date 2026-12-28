// slop IR — language-neutral module. Every preset lifts to this, emits from this.
// A->B is lift(A) then emit(B): 2N adapters, never N^2.
//
// Canonical desugars (core parse.ts produces these; emitters need no
// special cases, and no construct is silently reinterpreted):
// - regex literal /pat/flags  ->  new RegExp("pat", "flags")
// - optional chain a?.b.c / o?.f() / f?.() / a?.[i]
//     -> ternary guard (a != null ? a.b.c : null); a trailing optional
//        member a?.b stays member{optional} for emitters to guard
// - TS `x as T`, `x satisfies T`, `x!`  ->  x (erased at runtime)
// - adjacent string literals "a" "b" (Python/C/Ruby)  ->  one literal
// - slice xs[a:b:c]  ->  slice(xs, a|null, b|null, c?) call (see Expr)
// - spread ...x / *x / **x  ->  __spread(x) call / __spread map entry
// - nested fn declaration (def/function inside a body)  ->  expr statement
//     holding a named lambda; emitters bind the name (let/def). A named
//     lambda in value position keeps `name` for recursion where the
//     target supports it.
// - nested class/interface/enum declaration  ->  expr statement holding a
//     canonical marker call (like __spread):
//       __class(name, extends|"", {method: lambda, "static:m": lambda},
//               {field: init|null})
//       __interface(name, extends|"", {field: "type text"|null},
//                   {method: lambda /* signature, empty body */})
//       __enum(name, {Variant: valueExpr|null /* null = auto */})
//     stmtsStr renders these as declarations; lowerModule converts them
//     to Decl for presets without native class/interface/enum. Presets
//     with their own statement emitter must handle the markers or the
//     call leaks verbatim (known: php/ruby/rust statement emitters).
// - generators: lambda{generator} + yield expr (delegate = yield* /
//   yield from). Python def/async def with yield in its own body is a
//   generator; TS function*/async function* likewise. Emitters without
//   generators lower yield to a yield() call (T1, lowerModule).
// - super: canonical name `super`; super(args) = base constructor,
//   super.m = base member. Python super().__init__(args)/super().m and
//   TS super(args)/super.m both lift to this; emitters re-spell.
// - class marker method keys carry prefixes: "static:", "class:"
//   (classmethod), "get:", "set:", "gen:" (generator), "abstract:",
//   "cached:" (cached_property), "del:" (property deleter), combinable
//   e.g. "static:get:v". Bare name = instance method. A static
//   initialization block is "static:__staticInit", called by stmtsStr
//   right after the class declaration.
// - decorators on nested def/class desugar to name = deco(name)
//   (Python + TS class decorators); generic member decorators are T2.
// - __rest(src, "a", ...) = object rest pattern (src minus named keys);
//   __del(target) statement = Python del / TS delete.
// - Python match desugars to an if/else chain over a temp (see the
//   generic-bounds/match note below for the structural subset).
// - #private members rename to __private_name at decl + access sites;
//   auto-accessor `accessor x` = backing field + get/set pair.
// - tagged template tag`a${x}b` -> tag(["a", "b"], x).
// - Python try/else and while/for-else desugar in core parse to a flag
//   + conditional (exact: else skipped on break/return/exception).
// - exception filters (C# catch when) desugar to a rethrow guard at
//   the top of the handler; bare raise/throw; resolves to throwing
//   the handler binding (synthesized __excN when none was declared).
// - generic bounds: lambda/Decl/Method typeParams (names) +
//   typeParamBounds {T: "bound type text"}; nested class/interface
//   markers carry bounds as an optional 5th map arg {T: "bound"}.
//   Bounds are type text, never runtime checks: emitters that cannot
//   spell them drop them with a T1/comment, never silently. Type-param
//   defaults/variance (const/in/out, PEP 695 *Ts/**P) are T1 at lift.
// - Python match desugars recursively (nested sequence/mapping/class
//   keyword patterns, or-patterns binding identical names, guards fall
//   through to the next arm). Sequence/mapping arms first check
//   __isSeq(x) / __hasKey(x, k) canonical calls so a str/dict subject
//   cannot silently match a sequence arm (or vice versa); class
//   positional subpatterns need __match_args__ and stay T2.
// - binary "mod" is FLOORED modulo (sign follows divisor: Python %,
//   Haskell `mod`, Lua/Ruby %); binary "%" is the TRUNCATING remainder
//   (sign follows dividend: TS/Rust/Go/Java/C %). They differ for
//   negative operands (-7 mod 3 = 2, -7 % 3 = -1) and must never be
//   conflated. Emitters without a floored operator render the exact
//   ((a % b) + b) % b form. Binary ">>>" is the unsigned (logical)
//   right shift with 32-bit wrap (JS/Java); other targets render the
//   ((a mod 2^32) >> (b mod 32)) form.
// - __at(obj, idx) = index-from-end capable access (Python xs[-1]);
//   __get(obj, key) = missing-key-safe access (destructuring default);
//   __has(obj, key) = key-presence test (Go map ok-idiom);
//   __repeat(x, n) = Python sequence repetition ('ab' * n, [0] * n);
//   __append(xs, ...items) = Go append VALUE (new slice), distinct
//   from member append/push whose value is None (Python, canonical
//   appendVoid) or the new length (TS push, canonical append);
//   __arrayOf(size, fill) = Java new T[size] zero-filled allocation.
// - Param.kwargs marks a Python **kwargs parameter (a map), distinct
//   from variadic *args (a list); call-site keyword arguments arrive
//   as a trailing map argument.
// - Python matmul a @ b = binary "@" (brace targets render matmul(a, b));
//   a @= b = assign op "@=". JS/Java a >>> b = binary ">>>" (Python
//   renders the ToUint32 shift formula); >>>= likewise.
// - import.meta -> member on __importMeta; import(x) -> __dynamicImport(x)
//   call; brace emitters re-spell, Python keeps the helper names.
// - Python Ellipsis ... -> name "Ellipsis". Bytes literals and complex
//   literals are T2 (no IR kind); JS bigint within safe-integer range
//   lifts to int, beyond it T2. Leading-zero octal (C/Java/Go/...) lifts
//   to its octal value.
// - Python generator expression in call position sum(x for x in xs)
//   lowers to the eager map/filter chain, like comprehensions (T1).
// - `using x = e` / `await using x = e` (TS)  ->  expr statement holding
//     __using("x", e) / __awaitUsing("x", e); emitters bind x and wrap
//     the REST of the block in try/finally dispose (close() canonical,
//     StmtOpts.dispose overrides). Same leak caveat as above.

export type Span = { start: number; end: number; line: number };

export type Type =
  | { kind: "int" } | { kind: "float" } | { kind: "bool" }
  | { kind: "string" } | { kind: "void" } | { kind: "any" }
  | { kind: "array"; of: Type }
  | { kind: "map"; key: Type; value: Type }
  | { kind: "option"; of: Type }
  | { kind: "named"; name: string; args?: Type[] }
  | { kind: "fn"; params: Type[]; ret: Type };

export const T = {
  int: { kind: "int" } as Type, float: { kind: "float" } as Type,
  bool: { kind: "bool" } as Type, string: { kind: "string" } as Type,
  void: { kind: "void" } as Type, any: { kind: "any" } as Type,
  array: (of: Type): Type => ({ kind: "array", of }),
  map: (key: Type, value: Type): Type => ({ kind: "map", key, value }),
  option: (of: Type): Type => ({ kind: "option", of }),
  named: (name: string, args?: Type[]): Type => ({ kind: "named", name, args }),
};

export type Expr =
  | { kind: "int"; value: number; span?: Span }
  | { kind: "float"; value: number; span?: Span }
  | { kind: "bool"; value: boolean; span?: Span }
  | { kind: "string"; value: string; span?: Span }
  | { kind: "interp"; parts: (string | Expr)[]; span?: Span } // f-string / template / format!
  | { kind: "null"; span?: Span }
  | { kind: "name"; name: string; span?: Span }
  | { kind: "array"; items: Expr[]; span?: Span }
  | { kind: "map"; entries: { key: Expr; value: Expr }[]; span?: Span }
  | { kind: "binary"; op: string; left: Expr; right: Expr; span?: Span } // incl. "??" null-coalesce (NOT ||: 0/""/false survive)
  | { kind: "unary"; op: string; expr: Expr; span?: Span }
  | { kind: "ternary"; cond: Expr; then: Expr; else: Expr; span?: Span } // c ? a : b / a if c else b / if-expr
  | { kind: "call"; callee: Expr; args: Expr[]; typeArgs?: Type[]; span?: Span }
  // canonical calls: slice(obj, from|null, to|null, step?) = obj[from:to];
  // __spread(x) as array item / call arg / map value = ...x / *x / **x
  | { kind: "member"; object: Expr; name: string; optional?: boolean; span?: Span } // optional: ?. / &. / ?->
  | { kind: "index"; object: Expr; index: Expr; span?: Span }
  | { kind: "lambda"; params: Param[]; ret?: Type; body: Expr | Stmt[]; async?: boolean; generator?: boolean; accessor?: "get" | "set"; name?: string; typeParams?: string[]; typeParamBounds?: Record<string, string>; span?: Span }
  | { kind: "await"; expr: Expr; span?: Span }
  | { kind: "yield"; value?: Expr; delegate?: boolean; span?: Span } // yield v / yield* v / yield from v
  | { kind: "new"; callee: Expr; args: Expr[]; typeArgs?: Type[]; fields?: string[]; span?: Span } // new X<T>(...) / struct literal P{x:1} (fields parallel to args)
  | { kind: "native"; source: string; lang: string; span?: Span }; // T2, stays home

export type Stmt =
  | { kind: "let"; name: string; type?: Type; mutable: boolean; init?: Expr; span?: Span }
  | { kind: "assign"; target: Expr; op: string; value: Expr; span?: Span } // op: = += -= *= /=
  | { kind: "return"; value?: Expr; span?: Span }
  | { kind: "expr"; expr: Expr; span?: Span }
  | { kind: "if"; cond: Expr; then: Stmt[]; else?: Stmt[]; span?: Span }
  | { kind: "while"; cond: Expr; body: Stmt[]; span?: Span }
  | { kind: "forRange"; name: string; from: Expr; to: Expr; inclusive?: boolean; body: Stmt[]; span?: Span }
  | { kind: "forEach"; name: string; keyName?: string; keyKind?: "index" | "key"; iter: Expr; body: Stmt[]; async?: boolean; span?: Span } // keyName: range i,v / foreach k=>v / items(); async: for await / async for
  | { kind: "forC"; init?: Stmt; cond?: Expr; step?: Stmt; body: Stmt[]; span?: Span }
  // catches: multiple typed handlers (Python except A / except B, Java
  // multi-catch). When present, catchName/catchType/catchBody mirror the
  // FIRST handler so legacy emitters render at least that one; emitters
  // that understand `catches` render all and ignore the mirror.
  | { kind: "try"; body: Stmt[]; catchName?: string; catchType?: string; catchBody?: Stmt[]; catches?: { name?: string; type?: string; body: Stmt[] }[]; finallyBody?: Stmt[]; span?: Span }
  // throw with no value = bare rethrow (Python raise / C# throw;);
  // core parse resolves it against the enclosing handler binding, so
  // it only survives outside a handler (invalid source, T1-reported)
  | { kind: "throw"; value?: Expr; span?: Span }
  | { kind: "break"; span?: Span }
  | { kind: "continue"; span?: Span }
  | { kind: "comment"; text: string; span?: Span }
  | { kind: "native"; source: string; lang: string; span?: Span };

export type Param = { name: string; type?: Type; default?: Expr; optional?: boolean; variadic?: boolean; kwargs?: boolean };

export type Method = {
  name: string; params: Param[]; ret?: Type; body: Stmt[];
  async?: boolean; static?: boolean; isConstructor?: boolean; typeParams?: string[];
  generator?: boolean; accessor?: "get" | "set"; classMethod?: boolean;
  typeParamBounds?: Record<string, string>;
  abstract?: boolean; cached?: boolean; deleter?: boolean;
};

export type { DocBlock, DocData, DocInline, DocListItem } from "./doc-ir";
export type { TplFilter, TplNode } from "./template-ir";

export type Decl =
  | { kind: "fn"; name: string; params: Param[]; ret?: Type; body: Stmt[]; async?: boolean; generator?: boolean; exported?: boolean; typeParams?: string[]; typeParamBounds?: Record<string, string>; static?: boolean; span?: Span }
  | { kind: "class"; name: string; fields: { name: string; type?: Type; init?: Expr }[]; methods: Method[]; extends?: string; typeParams?: string[]; typeParamBounds?: Record<string, string>; exported?: boolean; span?: Span }
  | { kind: "struct"; name: string; fields: { name: string; type?: Type }[]; exported?: boolean; span?: Span }
  | { kind: "enum"; name: string; variants: string[]; exported?: boolean; span?: Span }
  | { kind: "const"; name: string; type?: Type; value: Expr; exported?: boolean; span?: Span }
  | { kind: "import"; source: string; names?: string[]; alias?: string; namespace?: boolean; aliases?: Record<string, string>; span?: Span }
  | { kind: "alias"; name: string; type: Type; span?: Span }
  | { kind: "comment"; text: string; span?: Span }
  | { kind: "doc"; blocks: import("./doc-ir").DocBlock[]; span?: Span }
  | { kind: "template"; nodes: import("./template-ir").TplNode[]; span?: Span }
  | { kind: "native"; source: string; lang: string; span?: Span };

export type Module = { name?: string; decls: Decl[] };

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

export function irHash(m: Module): string {
  let h = 0x811c9dc5;
  const s = canonical(m);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

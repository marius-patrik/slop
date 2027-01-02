// Rune IR — the drop-in TSX target. A TSX file (React-style components,
// hooks state, Tailwind className, plus plain TypeScript pure functions in
// the same file) lifts to this IR; Rust is emitted from it. The IR is plain
// JSON (schema "slop.rune/1") so other emitters can consume the same tree
// later without re-parsing TSX. Nothing here is a shell, a renderer, or a
// parity claim: unsupported constructs are named T2 refusals in the loss
// report (see .agents/PRD.md §5 for the exact subset).

export type RuneType =
  | { kind: "number" } | { kind: "string" } | { kind: "boolean" }
  | { kind: "void" } | { kind: "node" } // ReactNode / JSX.Element
  | { kind: "array"; of: RuneType }
  | { kind: "option"; of: RuneType }
  | { kind: "named"; name: string } // interface declared in the same file
  | { kind: "fn"; params: RuneType[]; ret: RuneType };

export const RT = {
  number: { kind: "number" } as RuneType,
  string: { kind: "string" } as RuneType,
  boolean: { kind: "boolean" } as RuneType,
  void: { kind: "void" } as RuneType,
  node: { kind: "node" } as RuneType,
  array: (of: RuneType): RuneType => ({ kind: "array", of }),
  option: (of: RuneType): RuneType => ({ kind: "option", of }),
  named: (name: string): RuneType => ({ kind: "named", name }),
};

export type RuneExpr =
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "null" }
  | { kind: "name"; name: string }
  | { kind: "member"; object: RuneExpr; name: string; optional?: boolean }
  | { kind: "index"; object: RuneExpr; index: RuneExpr }
  | { kind: "call"; callee: RuneExpr; args: RuneExpr[] }
  | { kind: "binary"; op: string; left: RuneExpr; right: RuneExpr }
  | { kind: "unary"; op: string; expr: RuneExpr }
  | { kind: "ternary"; cond: RuneExpr; then: RuneExpr; else: RuneExpr }
  | { kind: "template"; parts: (string | RuneExpr)[] }
  | { kind: "array"; items: { spread?: boolean; expr: RuneExpr }[] }
  | { kind: "object"; entries: { name: string; value: RuneExpr }[] }
  | { kind: "arrow"; params: { name: string; type?: RuneType }[];
      body: RuneExpr | RuneStmt[] }
  | { kind: "node"; node: RuneNode }
  | { kind: "unsupported"; construct: string; source: string };

export type RuneStmt =
  | { kind: "let"; name: string; type?: RuneType; mutable: boolean; init?: RuneExpr }
  | { kind: "assign"; target: RuneExpr; op: string; value: RuneExpr }
  | { kind: "expr"; expr: RuneExpr }
  | { kind: "if"; cond: RuneExpr; then: RuneStmt[]; else?: RuneStmt[] }
  | { kind: "forOf"; name: string; iter: RuneExpr; body: RuneStmt[] }
  | { kind: "while"; cond: RuneExpr; body: RuneStmt[] }
  | { kind: "forC"; init?: RuneStmt; cond?: RuneExpr; step?: RuneStmt; body: RuneStmt[] }
  | { kind: "break" } | { kind: "continue" }
  | { kind: "return"; value?: RuneExpr }
  | { kind: "unsupported"; construct: string; source: string };

export type RuneAttr = { name: string; value: RuneExpr | true };
export type RuneStyleDecl = { property: string; value: string };
export type RuneVariantStyle = { variant: string; property: string; value: string };

export type RuneNode =
  | { kind: "element"; tag: string; attrs: RuneAttr[];
      /** className verbatim (static string form); "" when dynamic/absent */
      className: string;
      /** className as expression when not a static string */
      classExpr?: RuneExpr;
      /** Tailwind subset resolved to CSS declarations */
      style: RuneStyleDecl[];
      /** hover:/focus:/sm:/dark: etc, resolved but kept separate */
      variantStyle: RuneVariantStyle[];
      /** classes outside the subset: preserved in className, named T1 */
      unknownClasses: string[];
      /** inline style={{...}} declarations, after Tailwind in cascade order */
      inlineStyle: RuneStyleDecl[];
      events: { name: string; handler: RuneExpr }[];
      key?: RuneExpr;
      children: RuneNode[] }
  | { kind: "component"; name: string; props: RuneAttr[];
      events: { name: string; handler: RuneExpr }[];
      key?: RuneExpr; children: RuneNode[] }
  | { kind: "text"; text: string }
  | { kind: "expr"; expr: RuneExpr }
  | { kind: "conditional"; cond: RuneExpr; then: RuneNode; else?: RuneNode }
  | { kind: "list"; items: RuneExpr; item: string; index?: string;
      key?: RuneExpr; body: RuneNode }
  | { kind: "fragment"; children: RuneNode[] }
  | { kind: "unsupported"; construct: string; source: string };

export type RuneProp = {
  name: string; type: RuneType; optional: boolean; default?: RuneExpr;
};
export type RuneState = {
  name: string; setter: string;
  /** absent when it must be inferred from the initializer */
  type?: RuneType; init: RuneExpr;
  /** useRef: field accessed as name.current in source */
  ref?: boolean;
};
export type RuneHandler = {
  name: string; params: { name: string; type?: RuneType }[];
  body: RuneStmt[]; /** true when the handler came from useCallback */
  memoized?: boolean;
};
export type RuneComponent = {
  name: string; exported: boolean; isDefault: boolean;
  props: RuneProp[];
  /** parameter name when props are accessed as props.title */
  propsName?: string;
  state: RuneState[];
  /** useMemo + plain const derivations, recomputed on render */
  derived: { name: string; type?: RuneType; init: RuneExpr }[];
  handlers: RuneHandler[];
  view: RuneNode;
};
export type RuneInterface = {
  name: string;
  fields: { name: string; type: RuneType; optional: boolean }[];
};
export type RunePureFn = {
  name: string; exported: boolean;
  params: { name: string; type?: RuneType }[];
  ret?: RuneType;
  body: RuneStmt[];
};
export type RuneModule = {
  schema: "slop.rune/1";
  components: RuneComponent[];
  interfaces: RuneInterface[];
  pureFunctions: RunePureFn[];
  moduleConsts: { name: string; type: RuneType; init: RuneExpr }[];
};

// ---------- Rust function registry ----------

/** Binding from a TS callee name to Rust. `rust` is either a plain path
 *  ("crate::fmt::format_date") called with the same arguments, or a
 *  template containing {0}, {1}, ... placeholders for the emitted args. */
export type RustFnBinding = {
  ts: string;
  rust: string;
  /** declared pure (no side effects); impure bindings are refused in
   *  render/derived position, allowed in handlers */
  pure: boolean;
  returns?: RuneType;
};

export class RustFnRegistry {
  private map = new Map<string, RustFnBinding>();
  constructor(bindings: RustFnBinding[] = []) {
    for (const b of bindings) this.register(b);
  }
  register(binding: RustFnBinding): this {
    this.map.set(binding.ts, binding);
    return this;
  }
  get(ts: string): RustFnBinding | undefined { return this.map.get(ts); }
  has(ts: string): boolean { return this.map.has(ts); }
  list(): RustFnBinding[] { return [...this.map.values()]; }
}

/** Built-in bindings. Only exact-or-reported mappings live here; anything
 *  with no honest Rust equivalent (JSON.*, Date, Math.random, fetch) is
 *  deliberately absent and refuses T2 unless the caller registers it. */
export const defaultRustFns: RustFnBinding[] = [
  { ts: "Math.abs", rust: "({0}).abs()", pure: true, returns: RT.number },
  { ts: "Math.floor", rust: "({0}).floor()", pure: true, returns: RT.number },
  { ts: "Math.ceil", rust: "({0}).ceil()", pure: true, returns: RT.number },
  { ts: "Math.round", rust: "({0}).round()", pure: true, returns: RT.number },
  { ts: "Math.trunc", rust: "({0}).trunc()", pure: true, returns: RT.number },
  { ts: "Math.sqrt", rust: "({0}).sqrt()", pure: true, returns: RT.number },
  { ts: "Math.pow", rust: "({0}).powf({1})", pure: true, returns: RT.number },
  { ts: "Math.min", rust: "({0}).min({1})", pure: true, returns: RT.number },
  { ts: "Math.max", rust: "({0}).max({1})", pure: true, returns: RT.number },
  { ts: "parseFloat", rust: "({0}).trim().parse::<f64>().unwrap_or(f64::NAN)", pure: true, returns: RT.number },
];

export function defaultRustFnRegistry(): RustFnRegistry {
  return new RustFnRegistry(defaultRustFns);
}

// ---------- Tailwind subset ----------

const SPACING: Record<string, string> = {
  "0": "0px", "px": "1px", "0.5": "0.125rem", "1": "0.25rem", "1.5": "0.375rem",
  "2": "0.5rem", "2.5": "0.625rem", "3": "0.75rem", "3.5": "0.875rem",
  "4": "1rem", "5": "1.25rem", "6": "1.5rem", "7": "1.75rem", "8": "2rem",
  "9": "2.25rem", "10": "2.5rem", "11": "2.75rem", "12": "3rem", "14": "3.5rem",
  "16": "4rem", "20": "5rem", "24": "6rem", "28": "7rem", "32": "8rem",
  "36": "9rem", "40": "10rem", "44": "11rem", "48": "12rem", "52": "13rem",
  "56": "14rem", "60": "15rem", "64": "16rem", "72": "18rem", "80": "20rem",
  "96": "24rem",
};

const PALETTE: Record<string, Record<string, string>> = {
  slate: { "50": "#f8fafc", "100": "#f1f5f9", "200": "#e2e8f0", "300": "#cbd5e1", "400": "#94a3b8", "500": "#64748b", "600": "#475569", "700": "#334155", "800": "#1e293b", "900": "#0f172a", "950": "#020617" },
  gray: { "50": "#f9fafb", "100": "#f3f4f6", "200": "#e5e7eb", "300": "#d1d5db", "400": "#9ca3af", "500": "#6b7280", "600": "#4b5563", "700": "#374151", "800": "#1f2937", "900": "#111827", "950": "#030712" },
  zinc: { "50": "#fafafa", "100": "#f4f4f5", "200": "#e4e4e7", "300": "#d4d4d8", "400": "#a1a1aa", "500": "#71717a", "600": "#52525b", "700": "#3f3f46", "800": "#27272a", "900": "#18181b", "950": "#09090b" },
  neutral: { "50": "#fafafa", "100": "#f5f5f5", "200": "#e5e5e5", "300": "#d4d4d4", "400": "#a3a3a3", "500": "#737373", "600": "#525252", "700": "#404040", "800": "#262626", "900": "#171717", "950": "#0a0a0a" },
  stone: { "50": "#fafaf9", "100": "#f5f5f4", "200": "#e7e5e4", "300": "#d6d3d1", "400": "#a8a29e", "500": "#78716c", "600": "#57534e", "700": "#44403c", "800": "#292524", "900": "#1c1917", "950": "#0c0a09" },
  red: { "50": "#fef2f2", "100": "#fee2e2", "200": "#fecaca", "300": "#fca5a5", "400": "#f87171", "500": "#ef4444", "600": "#dc2626", "700": "#b91c1c", "800": "#991b1b", "900": "#7f1d1d", "950": "#450a0a" },
  orange: { "50": "#fff7ed", "100": "#ffedd5", "200": "#fed7aa", "300": "#fdba74", "400": "#fb923c", "500": "#f97316", "600": "#ea580c", "700": "#c2410c", "800": "#9a3412", "900": "#7c2d12", "950": "#431407" },
  amber: { "50": "#fffbeb", "100": "#fef3c7", "200": "#fde68a", "300": "#fcd34d", "400": "#fbbf24", "500": "#f59e0b", "600": "#d97706", "700": "#b45309", "800": "#92400e", "900": "#78350f", "950": "#451a03" },
  yellow: { "50": "#fefce8", "100": "#fef9c3", "200": "#fef08a", "300": "#fde047", "400": "#facc15", "500": "#eab308", "600": "#ca8a04", "700": "#a16207", "800": "#854d0e", "900": "#713f12", "950": "#422006" },
  lime: { "50": "#f7fee7", "100": "#ecfccb", "200": "#d9f99d", "300": "#bef264", "400": "#a3e635", "500": "#84cc16", "600": "#65a30d", "700": "#4d7c0f", "800": "#3f6212", "900": "#365314", "950": "#1a2e05" },
  green: { "50": "#f0fdf4", "100": "#dcfce7", "200": "#bbf7d0", "300": "#86efac", "400": "#4ade80", "500": "#22c55e", "600": "#16a34a", "700": "#15803d", "800": "#166534", "900": "#14532d", "950": "#052e16" },
  emerald: { "50": "#ecfdf5", "100": "#d1fae5", "200": "#a7f3d0", "300": "#6ee7b7", "400": "#34d399", "500": "#10b981", "600": "#059669", "700": "#047857", "800": "#065f46", "900": "#064e3b", "950": "#022c22" },
  teal: { "50": "#f0fdfa", "100": "#ccfbf1", "200": "#99f6e4", "300": "#5eead4", "400": "#2dd4bf", "500": "#14b8a6", "600": "#0d9488", "700": "#0f766e", "800": "#115e59", "900": "#134e4a", "950": "#042f2e" },
  cyan: { "50": "#ecfeff", "100": "#cffafe", "200": "#a5f3fc", "300": "#67e8f9", "400": "#22d3ee", "500": "#06b6d4", "600": "#0891b2", "700": "#0e7490", "800": "#155e75", "900": "#164e63", "950": "#083344" },
  sky: { "50": "#f0f9ff", "100": "#e0f2fe", "200": "#bae6fd", "300": "#7dd3fc", "400": "#38bdf8", "500": "#0ea5e9", "600": "#0284c7", "700": "#0369a1", "800": "#075985", "900": "#0c4a6e", "950": "#082f49" },
  blue: { "50": "#eff6ff", "100": "#dbeafe", "200": "#bfdbfe", "300": "#93c5fd", "400": "#60a5fa", "500": "#3b82f6", "600": "#2563eb", "700": "#1d4ed8", "800": "#1e40af", "900": "#1e3a8a", "950": "#172554" },
  indigo: { "50": "#eef2ff", "100": "#e0e7ff", "200": "#c7d2fe", "300": "#a5b4fc", "400": "#818cf8", "500": "#6366f1", "600": "#4f46e5", "700": "#4338ca", "800": "#3730a3", "900": "#312e81", "950": "#1e1b4b" },
  violet: { "50": "#f5f3ff", "100": "#ede9fe", "200": "#ddd6fe", "300": "#c4b5fd", "400": "#a78bfa", "500": "#8b5cf6", "600": "#7c3aed", "700": "#6d28d9", "800": "#5b21b6", "900": "#4c1d95", "950": "#2e1065" },
  purple: { "50": "#faf5ff", "100": "#f3e8ff", "200": "#e9d5ff", "300": "#d8b4fe", "400": "#c084fc", "500": "#a855f7", "600": "#9333ea", "700": "#7e22ce", "800": "#6b21a8", "900": "#581c87", "950": "#3b0764" },
  fuchsia: { "50": "#fdf4ff", "100": "#fae8ff", "200": "#f5d0fe", "300": "#f0abfc", "400": "#e879f9", "500": "#d946ef", "600": "#c026d3", "700": "#a21caf", "800": "#86198f", "900": "#701a75", "950": "#4a044e" },
  pink: { "50": "#fdf2f8", "100": "#fce7f3", "200": "#fbcfe8", "300": "#f9a8d4", "400": "#f472b6", "500": "#ec4899", "600": "#db2777", "700": "#be185d", "800": "#9d174d", "900": "#831843", "950": "#500724" },
  rose: { "50": "#fff1f2", "100": "#ffe4e6", "200": "#fecdd3", "300": "#fda4af", "400": "#fb7185", "500": "#f43f5e", "600": "#e11d48", "700": "#be123c", "800": "#9f1239", "900": "#881337", "950": "#4c0519" },
};

const STATIC: Record<string, RuneStyleDecl[]> = {
  "block": [{ property: "display", value: "block" }],
  "inline-block": [{ property: "display", value: "inline-block" }],
  "inline": [{ property: "display", value: "inline" }],
  "flex": [{ property: "display", value: "flex" }],
  "inline-flex": [{ property: "display", value: "inline-flex" }],
  "grid": [{ property: "display", value: "grid" }],
  "hidden": [{ property: "display", value: "none" }],
  "flex-row": [{ property: "flex-direction", value: "row" }],
  "flex-col": [{ property: "flex-direction", value: "column" }],
  "flex-row-reverse": [{ property: "flex-direction", value: "row-reverse" }],
  "flex-col-reverse": [{ property: "flex-direction", value: "column-reverse" }],
  "flex-wrap": [{ property: "flex-wrap", value: "wrap" }],
  "flex-nowrap": [{ property: "flex-wrap", value: "nowrap" }],
  "flex-1": [{ property: "flex", value: "1 1 0%" }],
  "flex-auto": [{ property: "flex", value: "1 1 auto" }],
  "flex-none": [{ property: "flex", value: "none" }],
  "grow": [{ property: "flex-grow", value: "1" }],
  "grow-0": [{ property: "flex-grow", value: "0" }],
  "shrink": [{ property: "flex-shrink", value: "1" }],
  "shrink-0": [{ property: "flex-shrink", value: "0" }],
  "items-start": [{ property: "align-items", value: "flex-start" }],
  "items-end": [{ property: "align-items", value: "flex-end" }],
  "items-center": [{ property: "align-items", value: "center" }],
  "items-baseline": [{ property: "align-items", value: "baseline" }],
  "items-stretch": [{ property: "align-items", value: "stretch" }],
  "justify-start": [{ property: "justify-content", value: "flex-start" }],
  "justify-end": [{ property: "justify-content", value: "flex-end" }],
  "justify-center": [{ property: "justify-content", value: "center" }],
  "justify-between": [{ property: "justify-content", value: "space-between" }],
  "justify-around": [{ property: "justify-content", value: "space-around" }],
  "justify-evenly": [{ property: "justify-content", value: "space-evenly" }],
  "content-center": [{ property: "align-content", value: "center" }],
  "content-between": [{ property: "align-content", value: "space-between" }],
  "self-center": [{ property: "align-self", value: "center" }],
  "self-start": [{ property: "align-self", value: "flex-start" }],
  "self-end": [{ property: "align-self", value: "flex-end" }],
  "self-stretch": [{ property: "align-self", value: "stretch" }],
  "relative": [{ property: "position", value: "relative" }],
  "absolute": [{ property: "position", value: "absolute" }],
  "fixed": [{ property: "position", value: "fixed" }],
  "sticky": [{ property: "position", value: "sticky" }],
  "static": [{ property: "position", value: "static" }],
  "overflow-hidden": [{ property: "overflow", value: "hidden" }],
  "overflow-auto": [{ property: "overflow", value: "auto" }],
  "overflow-scroll": [{ property: "overflow", value: "scroll" }],
  "overflow-x-auto": [{ property: "overflow-x", value: "auto" }],
  "overflow-y-auto": [{ property: "overflow-y", value: "auto" }],
  "overflow-x-hidden": [{ property: "overflow-x", value: "hidden" }],
  "overflow-y-hidden": [{ property: "overflow-y", value: "hidden" }],
  "text-left": [{ property: "text-align", value: "left" }],
  "text-center": [{ property: "text-align", value: "center" }],
  "text-right": [{ property: "text-align", value: "right" }],
  "text-justify": [{ property: "text-align", value: "justify" }],
  "uppercase": [{ property: "text-transform", value: "uppercase" }],
  "lowercase": [{ property: "text-transform", value: "lowercase" }],
  "capitalize": [{ property: "text-transform", value: "capitalize" }],
  "normal-case": [{ property: "text-transform", value: "none" }],
  "underline": [{ property: "text-decoration-line", value: "underline" }],
  "line-through": [{ property: "text-decoration-line", value: "line-through" }],
  "no-underline": [{ property: "text-decoration-line", value: "none" }],
  "italic": [{ property: "font-style", value: "italic" }],
  "not-italic": [{ property: "font-style", value: "normal" }],
  "truncate": [
    { property: "overflow", value: "hidden" },
    { property: "text-overflow", value: "ellipsis" },
    { property: "white-space", value: "nowrap" },
  ],
  "whitespace-nowrap": [{ property: "white-space", value: "nowrap" }],
  "whitespace-pre": [{ property: "white-space", value: "pre" }],
  "whitespace-pre-wrap": [{ property: "white-space", value: "pre-wrap" }],
  "break-words": [{ property: "overflow-wrap", value: "break-word" }],
  "break-all": [{ property: "word-break", value: "break-all" }],
  "cursor-pointer": [{ property: "cursor", value: "pointer" }],
  "cursor-default": [{ property: "cursor", value: "default" }],
  "cursor-not-allowed": [{ property: "cursor", value: "not-allowed" }],
  "cursor-text": [{ property: "cursor", value: "text" }],
  "select-none": [{ property: "user-select", value: "none" }],
  "select-text": [{ property: "user-select", value: "text" }],
  "select-all": [{ property: "user-select", value: "all" }],
  "pointer-events-none": [{ property: "pointer-events", value: "none" }],
  "pointer-events-auto": [{ property: "pointer-events", value: "auto" }],
  "border": [{ property: "border-width", value: "1px" }],
  "border-0": [{ property: "border-width", value: "0px" }],
  "border-2": [{ property: "border-width", value: "2px" }],
  "border-4": [{ property: "border-width", value: "4px" }],
  "border-8": [{ property: "border-width", value: "8px" }],
  "border-t": [{ property: "border-top-width", value: "1px" }],
  "border-b": [{ property: "border-bottom-width", value: "1px" }],
  "border-l": [{ property: "border-left-width", value: "1px" }],
  "border-r": [{ property: "border-right-width", value: "1px" }],
  "border-solid": [{ property: "border-style", value: "solid" }],
  "border-dashed": [{ property: "border-style", value: "dashed" }],
  "border-none": [{ property: "border-style", value: "none" }],
  "rounded": [{ property: "border-radius", value: "0.25rem" }],
  "rounded-none": [{ property: "border-radius", value: "0px" }],
  "rounded-sm": [{ property: "border-radius", value: "0.125rem" }],
  "rounded-md": [{ property: "border-radius", value: "0.375rem" }],
  "rounded-lg": [{ property: "border-radius", value: "0.5rem" }],
  "rounded-xl": [{ property: "border-radius", value: "0.75rem" }],
  "rounded-2xl": [{ property: "border-radius", value: "1rem" }],
  "rounded-3xl": [{ property: "border-radius", value: "1.5rem" }],
  "rounded-full": [{ property: "border-radius", value: "9999px" }],
  "shadow-sm": [{ property: "box-shadow", value: "0 1px 2px 0 rgb(0 0 0 / 0.05)" }],
  "shadow": [{ property: "box-shadow", value: "0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)" }],
  "shadow-md": [{ property: "box-shadow", value: "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)" }],
  "shadow-lg": [{ property: "box-shadow", value: "0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)" }],
  "shadow-xl": [{ property: "box-shadow", value: "0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)" }],
  "shadow-none": [{ property: "box-shadow", value: "0 0 #0000" }],
  "w-full": [{ property: "width", value: "100%" }],
  "w-auto": [{ property: "width", value: "auto" }],
  "w-screen": [{ property: "width", value: "100vw" }],
  "w-fit": [{ property: "width", value: "fit-content" }],
  "w-min": [{ property: "width", value: "min-content" }],
  "w-max": [{ property: "width", value: "max-content" }],
  "h-full": [{ property: "height", value: "100%" }],
  "h-auto": [{ property: "height", value: "auto" }],
  "h-screen": [{ property: "height", value: "100vh" }],
  "h-fit": [{ property: "height", value: "fit-content" }],
  "min-h-screen": [{ property: "min-height", value: "100vh" }],
  "min-h-full": [{ property: "min-height", value: "100%" }],
  "min-w-full": [{ property: "min-width", value: "100%" }],
  "min-w-0": [{ property: "min-width", value: "0px" }],
  "max-w-full": [{ property: "max-width", value: "100%" }],
  "max-w-none": [{ property: "max-width", value: "none" }],
  "max-w-xs": [{ property: "max-width", value: "20rem" }],
  "max-w-sm": [{ property: "max-width", value: "24rem" }],
  "max-w-md": [{ property: "max-width", value: "28rem" }],
  "max-w-lg": [{ property: "max-width", value: "32rem" }],
  "max-w-xl": [{ property: "max-width", value: "36rem" }],
  "max-w-2xl": [{ property: "max-width", value: "42rem" }],
  "max-w-3xl": [{ property: "max-width", value: "48rem" }],
  "max-w-4xl": [{ property: "max-width", value: "56rem" }],
  "max-w-5xl": [{ property: "max-width", value: "64rem" }],
  "max-w-6xl": [{ property: "max-width", value: "72rem" }],
  "max-w-7xl": [{ property: "max-width", value: "80rem" }],
  "inset-0": [
    { property: "top", value: "0px" }, { property: "right", value: "0px" },
    { property: "bottom", value: "0px" }, { property: "left", value: "0px" },
  ],
  "mx-auto": [{ property: "margin-left", value: "auto" }, { property: "margin-right", value: "auto" }],
  "my-auto": [{ property: "margin-top", value: "auto" }, { property: "margin-bottom", value: "auto" }],
  "ml-auto": [{ property: "margin-left", value: "auto" }],
  "mr-auto": [{ property: "margin-right", value: "auto" }],
  "mt-auto": [{ property: "margin-top", value: "auto" }],
  "mb-auto": [{ property: "margin-bottom", value: "auto" }],
  "bg-transparent": [{ property: "background-color", value: "transparent" }],
  "bg-white": [{ property: "background-color", value: "#ffffff" }],
  "bg-black": [{ property: "background-color", value: "#000000" }],
  "text-white": [{ property: "color", value: "#ffffff" }],
  "text-black": [{ property: "color", value: "#000000" }],
  "text-transparent": [{ property: "color", value: "transparent" }],
  "border-white": [{ property: "border-color", value: "#ffffff" }],
  "border-black": [{ property: "border-color", value: "#000000" }],
  "border-transparent": [{ property: "border-color", value: "transparent" }],
  "font-thin": [{ property: "font-weight", value: "100" }],
  "font-light": [{ property: "font-weight", value: "300" }],
  "font-normal": [{ property: "font-weight", value: "400" }],
  "font-medium": [{ property: "font-weight", value: "500" }],
  "font-semibold": [{ property: "font-weight", value: "600" }],
  "font-bold": [{ property: "font-weight", value: "700" }],
  "font-extrabold": [{ property: "font-weight", value: "800" }],
  "font-mono": [{ property: "font-family", value: "ui-monospace, SFMono-Regular, Menlo, monospace" }],
  "font-sans": [{ property: "font-family", value: "ui-sans-serif, system-ui, sans-serif" }],
  "font-serif": [{ property: "font-family", value: "ui-serif, Georgia, serif" }],
  "text-xs": [{ property: "font-size", value: "0.75rem" }, { property: "line-height", value: "1rem" }],
  "text-sm": [{ property: "font-size", value: "0.875rem" }, { property: "line-height", value: "1.25rem" }],
  "text-base": [{ property: "font-size", value: "1rem" }, { property: "line-height", value: "1.5rem" }],
  "text-lg": [{ property: "font-size", value: "1.125rem" }, { property: "line-height", value: "1.75rem" }],
  "text-xl": [{ property: "font-size", value: "1.25rem" }, { property: "line-height", value: "1.75rem" }],
  "text-2xl": [{ property: "font-size", value: "1.5rem" }, { property: "line-height", value: "2rem" }],
  "text-3xl": [{ property: "font-size", value: "1.875rem" }, { property: "line-height", value: "2.25rem" }],
  "text-4xl": [{ property: "font-size", value: "2.25rem" }, { property: "line-height", value: "2.5rem" }],
  "text-5xl": [{ property: "font-size", value: "3rem" }, { property: "line-height", value: "1" }],
  "text-6xl": [{ property: "font-size", value: "3.75rem" }, { property: "line-height", value: "1" }],
  "leading-none": [{ property: "line-height", value: "1" }],
  "leading-tight": [{ property: "line-height", value: "1.25" }],
  "leading-snug": [{ property: "line-height", value: "1.375" }],
  "leading-normal": [{ property: "line-height", value: "1.5" }],
  "leading-relaxed": [{ property: "line-height", value: "1.625" }],
  "leading-loose": [{ property: "line-height", value: "2" }],
  "tracking-tight": [{ property: "letter-spacing", value: "-0.025em" }],
  "tracking-normal": [{ property: "letter-spacing", value: "0em" }],
  "tracking-wide": [{ property: "letter-spacing", value: "0.025em" }],
  "tracking-wider": [{ property: "letter-spacing", value: "0.05em" }],
  "tracking-widest": [{ property: "letter-spacing", value: "0.1em" }],
  "object-cover": [{ property: "object-fit", value: "cover" }],
  "object-contain": [{ property: "object-fit", value: "contain" }],
  "object-center": [{ property: "object-position", value: "center" }],
  "align-middle": [{ property: "vertical-align", value: "middle" }],
  "align-top": [{ property: "vertical-align", value: "top" }],
  "align-baseline": [{ property: "vertical-align", value: "baseline" }],
  "list-none": [{ property: "list-style-type", value: "none" }],
  "list-disc": [{ property: "list-style-type", value: "disc" }],
  "list-decimal": [{ property: "list-style-type", value: "decimal" }],
  "outline-none": [{ property: "outline", value: "2px solid transparent" }, { property: "outline-offset", value: "2px" }],
  "resize-none": [{ property: "resize", value: "none" }],
  "resize": [{ property: "resize", value: "both" }],
  "visible": [{ property: "visibility", value: "visible" }],
  "invisible": [{ property: "visibility", value: "hidden" }],
  "sr-only": [
    { property: "position", value: "absolute" }, { property: "width", value: "1px" },
    { property: "height", value: "1px" }, { property: "padding", value: "0" },
    { property: "margin", value: "-1px" }, { property: "overflow", value: "hidden" },
    { property: "clip", value: "rect(0, 0, 0, 0)" }, { property: "white-space", value: "nowrap" },
    { property: "border-width", value: "0" },
  ],
};

const SPACING_PROPS: Record<string, string[]> = {
  p: ["padding"], px: ["padding-left", "padding-right"],
  py: ["padding-top", "padding-bottom"], pt: ["padding-top"],
  pb: ["padding-bottom"], pl: ["padding-left"], pr: ["padding-right"],
  m: ["margin"], mx: ["margin-left", "margin-right"],
  my: ["margin-top", "margin-bottom"], mt: ["margin-top"],
  mb: ["margin-bottom"], ml: ["margin-left"], mr: ["margin-right"],
  gap: ["gap"], "gap-x": ["column-gap"], "gap-y": ["row-gap"],
  w: ["width"], h: ["height"], "min-w": ["min-width"], "min-h": ["min-height"],
  "max-w": ["max-width"], "max-h": ["max-height"],
  top: ["top"], bottom: ["bottom"], left: ["left"], right: ["right"],
  indent: ["text-indent"], basis: ["flex-basis"],
};

function colorOf(name: string): string | undefined {
  const m = name.match(/^([a-z]+)-(\d+)$/);
  if (!m) return undefined;
  return PALETTE[m[1]!]?.[m[2]!];
}

function arbitrary(cls: string): { head: string; value: string } | undefined {
  const m = cls.match(/^([a-z-]+)-\[(.+)\]$/);
  if (!m) return undefined;
  return { head: m[1]!, value: m[2]!.replace(/_/g, " ") };
}

const ARBITRARY_PROPS: Record<string, string> = {
  w: "width", h: "height", "min-w": "min-width", "min-h": "min-height",
  "max-w": "max-width", "max-h": "max-height", p: "padding", m: "margin",
  gap: "gap", text: "font-size", bg: "background-color", leading: "line-height",
  top: "top", bottom: "bottom", left: "left", right: "right",
  rounded: "border-radius", z: "z-index", opacity: "opacity",
};

// Token-keyed tables must not inherit Object.prototype ("constructor"
// is a class candidate, not a declaration list).
for (const table of [STATIC, SPACING, SPACING_PROPS, ARBITRARY_PROPS,
    PALETTE])
  Object.setPrototypeOf(table, null);

/** Resolve one utility class (no variant prefix) to CSS declarations,
 *  or undefined when it is outside the supported subset. */
export function tailwindClass(cls: string): RuneStyleDecl[] | undefined {
  if (STATIC[cls]) return STATIC[cls].map((d) => ({ ...d }));
  const neg = cls.startsWith("-");
  const body = neg ? cls.slice(1) : cls;
  let m: RegExpMatchArray | null;

  // spacing scale: p-4, -mt-2, gap-x-4, w-16 ...
  if ((m = body.match(/^([a-z]+(?:-[xy])?)-([0-9]+(?:\.[0-9]+)?|px)$/)) && SPACING_PROPS[m[1]!]) {
    const v = SPACING[m[2]!];
    if (v === undefined) return undefined;
    const value = neg && v !== "0px" ? `-${v}` : v;
    return SPACING_PROPS[m[1]!].map((property) => ({ property, value }));
  }
  // fractions: w-1/2, h-3/4, basis-1/3
  if ((m = body.match(/^(w|h|basis|max-w|min-w)-(\d+)\/(\d+)$/))) {
    const pct = `${(Number(m[2]) / Number(m[3])) * 100}%`;
    return [{ property: SPACING_PROPS[m[1]!]![0]!, value: pct }];
  }
  // grid-cols-N / grid-rows-N / col-span-N / row-span-N / order-N / z-N
  if ((m = body.match(/^grid-cols-(\d+)$/)))
    return [{ property: "grid-template-columns", value: `repeat(${m[1]}, minmax(0, 1fr))` }];
  if ((m = body.match(/^grid-rows-(\d+)$/)))
    return [{ property: "grid-template-rows", value: `repeat(${m[1]}, minmax(0, 1fr))` }];
  if ((m = body.match(/^col-span-(\d+)$/)))
    return [{ property: "grid-column", value: `span ${m[1]} / span ${m[1]}` }];
  if ((m = body.match(/^row-span-(\d+)$/)))
    return [{ property: "grid-row", value: `span ${m[1]} / span ${m[1]}` }];
  if ((m = body.match(/^order-(\d+)$/))) return [{ property: "order", value: m[1]! }];
  if ((m = body.match(/^z-(\d+)$/))) return [{ property: "z-index", value: neg ? `-${m[1]}` : m[1]! }];
  if ((m = body.match(/^opacity-(\d+)$/)))
    return [{ property: "opacity", value: String(Number(m[1]) / 100) }];
  if ((m = body.match(/^leading-(\d+(?:\.[0-9]+)?)$/)) && SPACING[m[1]!])
    return [{ property: "line-height", value: SPACING[m[1]!] }];
  if ((m = body.match(/^border-([a-z]+-\d+)$/))) {
    const c = colorOf(m[1]!);
    if (c) return [{ property: "border-color", value: c }];
  }
  if ((m = body.match(/^(bg|text|border|ring|fill|stroke|placeholder|decoration|outline)-(.+)$/))) {
    const c = colorOf(m[2]!);
    if (c) {
      const prop = { bg: "background-color", text: "color", border: "border-color",
        ring: "--tw-ring-color", fill: "fill", stroke: "stroke",
        placeholder: "color", decoration: "text-decoration-color",
        outline: "outline-color" }[m[1]!]!;
      return [{ property: prop, value: c }];
    }
  }
  const arb = arbitrary(body);
  if (arb && /^(color|length|percentage|number):/.test(arb.value))
    return undefined; // typed arbitrary: frontend extraClass resolves
  if (arb && ARBITRARY_PROPS[arb.head])
    return [{ property: ARBITRARY_PROPS[arb.head]!, value: arb.value }];
  if (arb && (arb.head === "px" || arb.head === "py" || arb.head === "mx" || arb.head === "my"))
    return SPACING_PROPS[arb.head]!.map((property) => ({ property, value: arb.value }));
  return undefined;
}

export const TAILWIND_VARIANTS = [
  "hover", "focus", "active", "disabled", "visited", "checked",
  "focus-visible", "focus-within", "first", "last", "odd", "even",
  "sm", "md", "lg", "xl", "2xl", "dark", "motion-safe", "motion-reduce",
  "group-hover", "peer-checked", "placeholder", "selection", "before", "after",
];

export type TailwindResult = {
  style: RuneStyleDecl[];
  variantStyle: RuneVariantStyle[];
  unknown: string[];
};

/** Resolve a static className string. Unknown classes are returned, never
 *  dropped: the caller preserves them in className and reports T1. */
export function tailwindStyle(className: string): TailwindResult {
  const style: RuneStyleDecl[] = [];
  const variantStyle: RuneVariantStyle[] = [];
  const unknown: string[] = [];
  for (const cls of className.split(/\s+/).filter(Boolean)) {
    const parts = cls.split(":");
    const base = parts[parts.length - 1]!;
    const variants = parts.slice(0, -1);
    if (variants.length && !variants.every((v) => TAILWIND_VARIANTS.includes(v))) {
      unknown.push(cls);
      continue;
    }
    const decls = tailwindClass(base);
    if (!decls) { unknown.push(cls); continue; }
    if (variants.length) {
      for (const d of decls)
        variantStyle.push({ variant: variants.join(":"), property: d.property, value: d.value });
    } else style.push(...decls);
  }
  return { style, variantStyle, unknown };
}

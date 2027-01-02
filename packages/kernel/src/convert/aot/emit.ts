// Shared AOT emitter core: slop.convert/1 IR -> Rust source.
//
// This is the one primitive both workflows share. Workflow 1 points it at
// TS function modules; Workflow 2 points it at TSX components (JSX lowers
// to rt::jsx node values here, which surfaces render). Emitted bodies are
// native Rust control flow over rt::Value where TS types are not simple,
// and typed Rust wrappers where annotations are simple. Anything not
// emitted exactly is a named Loss; there are no placeholder bodies.
import type {
  Arg, ClassMember, Expr, Loss, Module, Param, Pattern, Stmt,
} from "../../ir";
import { staticImportSpecifier } from "../host";

export type ExportKind = "fn" | "value" | "mutex" | "class";
export type ModuleExports = Map<string, { kind: ExportKind; local: string }>;
/** module id -> exported name -> kind/local. Built by the driver. */
export type GlobalIndex = Map<string, ModuleExports>;

export type ImportRef = {
  /** Rust path prefix, e.g. crate::packages::lib::foo or crate::__slop::host::zod */
  path: string;
  imported: string;
  kind: ExportKind | "host" | "namespace";
  source: string;
  /** namespace imports: member name -> resolved export (kind + origin) */
  members?: Map<string, ImportRef>;
};

export type EmitEnv = {
  file: string;
  /** index into generated __slop::init table (module-init wiring) */
  moduleIndex?: number;
  imports: Map<string, ImportRef>;
  /** top-level names in this module */
  moduleNames: Map<string, ExportKind>;
  losses: Loss[];
  seenLoss: Set<string>;
  /** export * from '<source>' resolved to origin items (driver-built) */
  /** Literal dynamic import() -> Rust expr for the module namespace
   * promise, when the target module is in the emission set. */
  dynamicImport?: (spec: string) => string | null;
  starReexports?: { source: string;
    names: { exported: string; path: string; local: string }[];
    ambiguous: string[] }[];
  /** export * as ns from '<source>' resolved to member refs
   *  (driver-built): emitted as a namespace object static. */
  namespaceReexports?: { exported: string; source: string;
    members?: Map<string, ImportRef> }[];
};

export function makeEnv(file: string): EmitEnv {
  return { file, imports: new Map(), moduleNames: new Map(), losses: [], seenLoss: new Set() };
}

export function loss(env: EmitEnv, tier: "T1" | "T2", construct: string,
                     message: string, dedupe = true) {
  const key = `${construct}|${message}`;
  if (dedupe && env.seenLoss.has(key)) return;
  env.seenLoss.add(key);
  env.losses.push({ tier, construct, file: env.file, line: 1, message });
}

const RUST_KEYWORDS = new Set(["as", "async", "await", "break", "const", "continue",
  "crate", "dyn", "else", "enum", "extern", "false", "fn", "for", "if", "impl",
  "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return",
  "self", "Self", "static", "struct", "super", "trait", "true", "type",
  "unsafe", "use", "where", "while", "gen", "try", "box", "do", "final",
  "macro", "priv", "typeof", "unsized", "virtual", "yield", "abstract",
  "become", "override", "async", "await", "dyn", "static"]);

export function sanitizeIdent(name: string): string {
  let s = name.replace(/[^A-Za-z0-9_]/g, "_");
  if (!s) s = "_";
  if (/^[0-9]/.test(s)) s = "_" + s;
  // self/Self/super/crate cannot be raw identifiers either.
  if (["self", "Self", "super", "crate"].includes(s)) s = s + "_";
  else if (RUST_KEYWORDS.has(s)) s = "r#" + s;
  return s;
}

/** File/dir segment -> Rust module identifier (file keeps this name too). */
export function sanitizeMod(name: string): string {
  return sanitizeIdent(name).replace(/^r#/, "");
}

/** Locals are v_-prefixed: a local may not shadow a module static in Rust
 *  (E0530), and TS names may be Rust keywords. */
export function identLocal(name: string): string {
  return name === "_" ? "_" : sanitizeIdent("v_" + name);
}

/** Rust string literal for a JS string, built per char: regex
 *  rewriting JSON text corrupts literal backslash sequences in the
 *  source (a RegExp pattern "\b" became a backspace char). */
export function rustStr(s: string): string {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code >= 0xd800 && code <= 0xdfff) out += "\\u{fffd}";
    else if (code < 0x20 || code === 0x7f)
      out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return out + '"';
}

const GLOBALS = new Set(["Math", "JSON", "Object", "Array", "String", "Number",
  "Boolean", "Promise", "console", "Date", "Error", "TypeError", "RangeError",
  "SyntaxError", "ReferenceError", "Map", "Set", "RegExp", "parseInt",
  "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask",
  "structuredClone", "fetch", "globalThis", "window", "self", "document",
  "navigator", "localStorage", "sessionStorage", "process", "Buffer", "require",
  "module", "exports", "__dirname", "__filename", "undefined", "NaN", "Infinity",
  "Reflect", "Proxy", "Symbol", "BigInt", "WeakMap", "WeakSet", "Intl", "URL",
  "URLSearchParams", "TextEncoder", "TextDecoder", "crypto", "performance",
  "alert", "location", "history", "requestAnimationFrame", "cancelAnimationFrame",
  "getComputedStyle", "matchMedia", "ResizeObserver", "MutationObserver",
  "IntersectionObserver", "Worker", "Blob", "File", "FormData", "Headers",
  "Request", "Response", "Event", "CustomEvent", "AbortController", "Image",
  "Audio", "HTMLElement", "Element", "Node", "atob", "btoa", "crypto",
  "Document", "Window", "HTMLSlotElement", "KeyframeEffect", "Animation",
  "CSSAnimation", "CSSTransition", "DocumentType", "HTMLDocument",
  "XMLDocument", "Range", "Selection",
  // Typed arrays / binary data (rt implements these)
  "Uint8Array", "Uint8ClampedArray", "Int8Array", "Uint16Array", "Int16Array",
  "Uint32Array", "Int32Array", "Float32Array", "Float64Array", "BigInt64Array",
  "BigUint64Array", "ArrayBuffer", "SharedArrayBuffer", "DataView",
  // Host globals: named host obligations at run time, not unresolved names
  "Bun", "WebSocket", "AbortSignal", "ReadableStream", "WritableStream",
  "TransformStream", "DOMException", "Function", "AudioContext", "Path2D",
  "ImageData", "OffscreenCanvas", "CanvasRenderingContext2D", "MessageChannel",
  "BroadcastChannel", "Notification", "FileReader", "MediaRecorder",
  "IntersectionObserver", "PerformanceObserver", "FontFace", "CSSStyleSheet",
  "DOMParser", "XMLSerializer", "Range", "Selection", "EventTarget",
  "HTMLCanvasElement", "HTMLInputElement", "HTMLTextAreaElement",
  "HTMLSelectElement", "HTMLButtonElement", "HTMLAnchorElement",
  "HTMLImageElement", "HTMLVideoElement", "HTMLAudioElement", "HTMLDivElement",
  "HTMLSpanElement", "HTMLFormElement", "HTMLTableElement", "SVGSVGElement",
  "SVGElement", "KeyboardEvent", "MouseEvent", "PointerEvent", "TouchEvent",
  "WheelEvent", "DragEvent", "ClipboardEvent", "FocusEvent", "InputEvent",
  "MessageEvent", "ErrorEvent", "CloseEvent", "ProgressEvent", "SubmitEvent",
  "WebGLRenderingContext", "WebGL2RenderingContext", "ImageBitmap",
  "VideoFrame", "AudioBuffer", "AnalyserNode", "GainNode", "OscillatorNode",
  "SpeechSynthesisUtterance", "RTCPeerConnection", "MediaStream",
  "CompressionStream", "DecompressionStream", "TextEncoderStream",
  "TextDecoderStream", "CryptoKey", "SubtleCrypto", "IDBFactory",
  "DataTransfer", "Clipboard", "Navigator", "Screen", "History", "Location",
  "FileList", "MutationRecord", "Attr", "CharacterData", "Text", "Comment",
  "DocumentFragment", "ShadowRoot", "TreeWalker", "NodeIterator",
  "CSS", "indexedDB", "caches", "scheduler", "crossOriginIsolated",
  "isSecureContext", "origin", "name", "status", "closed", "length",
  "innerWidth", "innerHeight", "devicePixelRatio", "scrollX", "scrollY",
  "visualViewport", "speechSynthesis", "customElements", "crypto",
  // Bare window/node globals (rt::global implements or host-dispatches)
  "ClipboardItem", "setImmediate", "clearImmediate",
  "requestIdleCallback", "cancelIdleCallback",
  "addEventListener", "removeEventListener", "dispatchEvent",
  "confirm", "prompt", "screen", "parent", "top", "opener",
  "postMessage", "EventSource", "getSelection", "scrollTo", "scrollBy",
  "print", "stop", "focus", "blur", "open", "close", "moveTo", "resizeTo",
  "SharedWorker", "ServiceWorker", "PushManager", "Notification",
  "PaymentRequest", "EyeDropper", "showOpenFilePicker",
  "showSaveFilePicker", "showDirectoryPicker", "launchQueue",
  "documentPictureInPicture", "ReportingObserver", "LayoutShift",
  "LargestContentfulPaint", "PerformanceEntry", "PerformanceMeasure",
  "createImageBitmap", "escape", "unescape", "NodeFilter", "DOMMatrix",
  "DOMMatrixReadOnly", "DOMRect", "DOMRectReadOnly", "DOMPoint",
  "DOMPointReadOnly", "PublicKeyCredential", "GPUBufferUsage",
  "GPUTextureUsage", "GPUMapMode", "GPUShaderStage", "HTMLMediaElement",
  "MediaMetadata", "MediaSource", "Highlight", "reportError",
  "importScripts",
  "PerformanceNavigationTiming", "PerformanceResourceTiming"]);

export type Scope = {
  locals: Set<string>; thisName?: string; fnItems?: Set<string>;
  /** locals stored in shared rt cells (captured + mutated): reads/writes
   *  go through the cell so closure mutation propagates both ways */
  cells?: Set<string>;
  /** fnDecls pre-bound as cells (capturing/mutual): decl assigns cell */
  hoistFnCells?: Set<string>;
  /** Inside a try body/catch: return/break/continue crossing the try
   *  boundary are captured into this flow var + labeled-block break, so
   *  catch_unwind can wire catch/finally without losing the flow. */
  tryFlow?: { label: string; var: string };
  /** loop+switch nesting since the enclosing try (break locality) */
  breakDepth?: number;
  /** loop nesting since the enclosing try (continue locality) */
  continueDepth?: number;
  /** labels defined since the enclosing try */
  labels?: Set<string>;
  /** C-style for: continue breaks this labeled body block so step runs */
  continueLabel?: string;
  /** label awaiting its loop statement (continue target) */
  pendingLabel?: string;
  /** innermost loop/switch label (unlabeled break target; required
   *  inside labeled blocks, E0695) */
  breakLabel?: string;
  /** innermost loop label (continue target; switch does not set it) */
  loopLabel?: string;
  /** `var` names hoisted to the function top (JS function scope):
   *  declaration statements assign the hoisted binding, never shadow */
  hoistedVars?: Set<string>;
  /** fnDecls already assigned at stmt-list top (referenced before
   *  their declaration line): declaration statement is a no-op */
  earlyFnAssigned?: Set<string>;
  /** Names pre-bound as cells by an enclosing switch CaseBlock
   *  (shared lexical scope across cases): a declaration directly in
   *  a case body assigns the cell instead of shadowing it, so a
   *  later case entered by fallthrough/entry sees the binding.
   *  Cleared on entering any nested lexical scope (block, loop,
   *  try, function), where a same-named declaration shadows. */
  predeclared?: Set<string>;
  /** exported name -> host re-export (export { X as Y } from 'pkg'
   *  where pkg is not an emitted module): item is the host value */
  hostReexports?: Map<string, { source: string; local: string }>;
  /** Lexical `super` of the enclosing class member: base class expr
   *  (evaluated in baseScope, the class-definition scope), the
   *  per-class snapshot key under which rt::super_merge stashes the
   *  base instance's members on `this` for super.x / super.m(), and
   *  for the constructor the derived field-initializer code that
   *  must run immediately after super(...) returns. */
  superInfo?: { key: string; base: Expr; baseScope: Scope;
    static?: boolean; fieldInit?: string };
  /** Directly inside the derived constructor body (not a nested
   *  function): super(...) here runs field initializers and the
   *  double-super guard variable is in scope. */
  superCtor?: boolean;
};

export function childScope(scope: Scope): Scope {
  return { locals: new Set(scope.locals), thisName: scope.thisName,
    fnItems: scope.fnItems ? new Set(scope.fnItems) : undefined,
    cells: scope.cells ? new Set(scope.cells) : undefined,
    hoistFnCells: scope.hoistFnCells ? new Set(scope.hoistFnCells) : undefined,
    tryFlow: scope.tryFlow, breakDepth: scope.breakDepth,
    continueDepth: scope.continueDepth,
    labels: scope.labels ? new Set(scope.labels) : undefined,
    continueLabel: scope.continueLabel, pendingLabel: scope.pendingLabel,
    breakLabel: scope.breakLabel, loopLabel: scope.loopLabel,
    hoistedVars: scope.hoistedVars ? new Set(scope.hoistedVars) : undefined,
    earlyFnAssigned: scope.earlyFnAssigned
      ? new Set(scope.earlyFnAssigned) : undefined,
    predeclared: scope.predeclared
      ? new Set(scope.predeclared) : undefined,
    hostReexports: scope.hostReexports,
    superInfo: scope.superInfo, superCtor: scope.superCtor };
}

/** `var` declaration names in a function body, not crossing nested
 *  function/class boundaries. JS hoists these to function scope:
 *  assignment before the declaration line (e.g. in a switch case,
 *  declaration later at body level) binds the same variable. */
export function collectVarNames(node: unknown, out = new Set<string>()): Set<string> {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { node.forEach((n) => collectVarNames(n, out)); return out; }
  const n = node as Record<string, unknown>;
  if (n.k === "fn" || n.k === "class") return out;
  if (n.k === "var" && n.kind === "var") {
    for (const d of n.decls as { pattern: Pattern }[]) {
      const names: string[] = [];
      const walkPat = (p: Pattern) => {
        if (p.k === "name") names.push(p.name);
        else if (p.k === "array") { p.items.forEach((i) => i && walkPat(i));
          if (p.rest) names.push(p.rest); }
        else if (p.k === "object") { p.props.forEach((x) => walkPat(x.value));
          if (p.rest) names.push(p.rest); }
        else if (p.k === "default" || p.k === "rest") walkPat(p.pattern);
      };
      walkPat(d.pattern);
      names.forEach((x) => out.add(x));
    }
  }
  for (const v of Object.values(n)) collectVarNames(v, out);
  return out;
}

let trySeq = 0;
let loopSeq = 0;

/** Names that must be shared cells in a function body: declared here,
 *  referenced from a nested function, and assigned somewhere (inside the
 *  closure, outside after capture, or the declaration itself for
 *  self-recursive const arrows like `const walk = () => walk()`). */
export function analyzeCells(fn: Extract<Expr, { k: "fn" }>): Set<string> {
  return analyzeCellsIn([fn.body, fn.exprBody],
    fn.params.map((p) => p.pattern));
}
/** Same analysis for a statement list scope (module __init,
 *  namespace body): top-level/block locals captured and assigned by
 *  closures must be shared cells, exactly as in a function body. */
export function analyzeCellsStmts(stmts: Stmt[]): Set<string> {
  return analyzeCellsIn([stmts], []);
}
function analyzeCellsIn(roots: unknown[],
    paramPatterns: Pattern[]): Set<string> {
  const declared = new Set<string>();
  const assigned = new Set<string>();
  const captured = new Set<string>();
  const patternNames = (pat: Pattern, out: Set<string>) => {
    switch (pat.k) {
      case "name": out.add(pat.name); break;
      case "array": pat.items.forEach((i) => i && patternNames(i, out));
        if (pat.rest) out.add(pat.rest); break;
      case "object": pat.props.forEach((p) => patternNames(p.value, out));
        if (pat.rest) out.add(pat.rest); break;
      case "default": case "rest": patternNames(pat.pattern, out); break;
      default: break;
    }
  };
  for (const pat of paramPatterns) patternNames(pat, declared);
  const walk = (node: unknown, depth: number): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach((n) => walk(n, depth)); return; }
    const n = node as Record<string, unknown>;
    if (n.k === "fn") {
      // params of nested fn are its own declarations
      for (const p of (n.params as Param[] | undefined) ?? []) {
        const names = new Set<string>();
        patternNames(p.pattern, names);
      }
      walk(n.body, depth + 1);
      walk(n.exprBody, depth + 1);
      return;
    }
    if (n.k === "name" && typeof n.name === "string" && depth > 0)
      captured.add(n.name);
    if (n.k === "jsx" && typeof n.tag === "string"
        && /^[A-Z]/.test(n.tag) && depth > 0)
      captured.add(n.tag);
    if (n.k === "var") {
      for (const d of n.decls as { pattern: Pattern; init?: Expr }[]) {
        const names = new Set<string>();
        patternNames(d.pattern, names);
        names.forEach((x) => declared.add(x));
        // self-reference from inside the initializer's closures
        if (d.init && containsKind(d.init, new Set(["fn"]))) {
          const refs = new Set<string>();
          collectNames(d.init, refs);
          for (const x of names) if (refs.has(x)) {
            captured.add(x); assigned.add(x);
          }
        }
      }
    }
    if (n.k === "fnDecl" || n.k === "classDecl" || n.k === "enum") {
      declared.add(n.name as string);
      const refs = new Set<string>();
      collectNames(n.fn ?? n.class, refs);
      if (refs.has(n.name as string)) {
        captured.add(n.name as string); assigned.add(n.name as string);
      }
    }
    if (n.k === "assign") {
      const t = n.target as Record<string, unknown>;
      if (t?.k === "name") assigned.add(t.name as string);
      else if (t && ["object", "array"].includes(t.k as string))
        patternNames(t as unknown as Pattern, assigned);
    }
    if (n.k === "update") {
      const t = n.target as Record<string, unknown>;
      if (t?.k === "name") assigned.add(t.name as string);
    }
    if ((n.k === "forOf" || n.k === "forIn") && n.left) {
      const left = n.left as Record<string, unknown>;
      if (left.k === "var")
        for (const d of left.decls as { pattern: Pattern }[])
          patternNames(d.pattern, declared);
      else if (left.k === "name") assigned.add(left.name as string);
    }
    if (n.k === "try" && n.catchParam)
      patternNames(n.catchParam as Pattern, declared);
    for (const v of Object.values(n)) walk(v, depth);
  };
  for (const root of roots) walk(root, 0);
  const cells = new Set<string>();
  for (const name of declared)
    if (captured.has(name) && assigned.has(name)) cells.add(name);
  return cells;
}

/** Assigned names inside a node (for capture-mutation loss checks). */
function assignedNames(node: unknown, out = new Set<string>()): Set<string> {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { node.forEach((n) => assignedNames(n, out)); return out; }
  const n = node as Record<string, unknown>;
  if (n.k === "assign") {
    const t = n.target as Record<string, unknown>;
    if (t?.k === "name") out.add(t.name as string);
  }
  if (n.k === "update") {
    const t = n.target as Record<string, unknown>;
    if (t?.k === "name") out.add(t.name as string);
  }
  for (const v of Object.values(n)) assignedNames(v, out);
  return out;
}

/** Simple TS type -> typed Rust. Null when not simple (dynamic Value). */
export function rustType(ty: string | undefined):
  { rust: string; toValue: (e: string) => string; fromValue: (e: string) => string } | null {
  if (!ty) return null;
  const t = ty.trim();
  const simple: Record<string, { rust: string; from: string }> = {
    string: { rust: "String", from: ".to_string_js()" },
    number: { rust: "f64", from: ".to_num()" },
    boolean: { rust: "bool", from: ".truthy()" },
    // BigInt stays the dynamic Value: arbitrary precision has no
    // fixed-width Rust type, and i64 would silently truncate.
    bigint: { rust: "Value", from: ".clone()" },
  };
  if (simple[t]) {
    const s = simple[t]!;
    return { rust: s.rust, toValue: (e) => `Value::from(${e})`,
      fromValue: (e) => `(${e})${s.from}` };
  }
  if (t === "void" || t === "undefined") {
    return { rust: "()", toValue: () => "Value::Undefined", fromValue: () => "()" };
  }
  const arr = t.match(/^(.+)\[\]$/) ?? t.match(/^Array<(.+)>$/) ??
    t.match(/^ReadonlyArray<(.+)>$/);
  if (arr) {
    const inner = rustType(arr[1]);
    if (inner) return {
      rust: `std::vec::Vec<${inner.rust}>`,
      toValue: (e) => `Value::array(${e}.into_iter().map(|v| ${inner.toValue("v")}).collect())`,
      fromValue: (e) => `(${e}).iter_values().into_iter().map(|v| ${inner.fromValue("v")}).collect()`,
    };
  }
  const opt = t.match(/^(.+?)\s*\|\s*(null|undefined)$/) ??
    t.match(/^(null|undefined)\s*\|\s*(.+)$/);
  if (opt) {
    const inner = rustType(opt[1] === "null" || opt[1] === "undefined" ? opt[2] : opt[1]);
    if (inner) return {
      rust: `std::option::Option<${inner.rust}>`,
      toValue: (e) => `match ${e} { Some(v) => ${inner.toValue("v")}, None => Value::Null }`,
      fromValue: (e) => `match ${e} { Value::Null | Value::Undefined => None, v => Some(${inner.fromValue("v")}) }`,
    };
  }
  if (/^[A-Z][A-Za-z0-9_]*$/.test(t)) {
    // Named interface/type in scope: value stays dynamic, name retained.
    return null;
  }
  return null;
}

/** JSON Schema fragment for a TS type annotation (registry input schemas). */
export function schemaForType(ty: string | undefined): Record<string, unknown> {
  if (!ty) return {};
  const t = ty.trim();
  if (t === "string") return { type: "string" };
  if (t === "number") return { type: "number" };
  if (t === "bigint") return { "x-slop-type": "bigint" };
  if (t === "boolean") return { type: "boolean" };
  const arr = t.match(/^(.+)\[\]$/) ?? t.match(/^(?:Readonly)?Array<(.+)>$/);
  if (arr) return { type: "array", items: schemaForType(arr[1]) };
  if (t.includes("|")) {
    const parts = t.split("|").map((p) => p.trim())
      .filter((p) => p !== "null" && p !== "undefined");
    if (parts.length === 1) return schemaForType(parts[0]);
    return { anyOf: parts.map(schemaForType) };
  }
  if (/^["']/.test(t)) return { type: "string", enum: [t.slice(1, -1)] };
  return { description: t };
}

export function patternNames(p: Pattern, out = new Set<string>()): Set<string> {
  if (p.k === "name") out.add(p.name);
  else if (p.k === "array") {
    p.items.forEach((i) => i && patternNames(i, out));
    if (p.rest) out.add(p.rest);
  } else if (p.k === "object") {
    p.props.forEach((x) => patternNames(x.value, out));
    if (p.rest) out.add(p.rest);
  } else if (p.k === "default" || p.k === "rest") patternNames(p.pattern, out);
  return out;
}

function collectNames(node: unknown, out: Set<string>) {
  if (!node || typeof node !== "object") return;
  const n = node as Record<string, unknown>;
  if (n.k === "name" && typeof n.name === "string") out.add(n.name);
  // A capitalized JSX tag is a component value reference, so a
  // closure/factory returning <StaticIcon/> captures StaticIcon.
  if (n.k === "jsx" && typeof n.tag === "string" && /^[A-Z]/.test(n.tag))
    out.add(n.tag);
  for (const v of Object.values(n)) {
    if (Array.isArray(v)) v.forEach((x) => collectNames(x, out));
    else if (v && typeof v === "object") collectNames(v, out);
  }
}

/** A super(...) constructor call anywhere in the node (not crossing
 *  nested function/class boundaries, where it is not this ctor's). */
function containsSuperCall(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(containsSuperCall);
  const n = node as Record<string, unknown>;
  if (n.k === "fn" || n.k === "class") return false;
  if (n.k === "call" && (n.callee as Record<string, unknown>)?.k === "super")
    return true;
  return Object.values(n).some(containsSuperCall);
}

function containsKind(node: unknown, kinds: Set<string>): boolean {
  if (!node || typeof node !== "object") return false;
  const n = node as Record<string, unknown>;
  if (typeof n.k === "string" && kinds.has(n.k)) return true;
  return Object.values(n).some((v) => Array.isArray(v)
    ? v.some((x) => containsKind(x, kinds)) : containsKind(v, kinds));
}

/** Flow statements crossing a try boundary: return always, break/
 *  continue only when not inside an inner loop/switch/label, and
 *  nothing inside a nested function. */
export function crossingFlow(node: unknown,
    out = { ret: false, brk: false, cont: false },
    breakDepth = 0, continueDepth = 0, labels = new Set<string>()): typeof out {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const n of node) crossingFlow(n, out, breakDepth, continueDepth, labels);
    return out;
  }
  const n = node as Record<string, unknown>;
  switch (n.k) {
    case "fn": case "class": return out;
    case "return": out.ret = true; break;
    case "break":
      if (n.label ? !labels.has(n.label as string) : breakDepth === 0)
        out.brk = true;
      break;
    case "continue":
      if (n.label ? !labels.has(n.label as string) : continueDepth === 0)
        out.cont = true;
      break;
    case "for": case "forOf": case "forIn": case "while": case "doWhile":
      crossingFlow(n.body, out, breakDepth + 1, continueDepth + 1, labels);
      for (const k of ["init", "cond", "step", "right"])
        crossingFlow(n[k], out, breakDepth, continueDepth, labels);
      return out;
    case "switch":
      crossingFlow(n.cases, out, breakDepth + 1, continueDepth, labels);
      crossingFlow(n.disc, out, breakDepth, continueDepth, labels);
      return out;
    case "label": {
      const inner = new Set(labels); inner.add(n.name as string);
      crossingFlow(n.body, out, breakDepth, continueDepth, inner);
      return out;
    }
    case "try":
      crossingFlow(n.body, out, breakDepth, continueDepth, labels);
      crossingFlow(n.catchBody, out, breakDepth, continueDepth, labels);
      crossingFlow(n.finallyBody, out, breakDepth, continueDepth, labels);
      return out;
    default: break;
  }
  for (const v of Object.values(n))
    crossingFlow(v, out, breakDepth, continueDepth, labels);
  return out;
}

/** Resolve a bare name reference to Rust code producing a Value. */
export function emitName(env: EmitEnv, scope: Scope, name: string): string {
  if (scope.fnItems?.has(name) && !scope.locals.has(name))
    return `Value::func(|__a: &[Value]| ${sanitizeIdent(name)}(__a))`;
  if (scope.locals.has(name))
    return scope.cells?.has(name)
      ? `${identLocal(name)}.get("__cell")` : `${identLocal(name)}.clone()`;
  const imp = env.imports.get(name);
  if (imp) return emitImportValue(env, imp);
  const kind = env.moduleNames.get(name);
  if (kind) return emitModuleValue(name, kind);
  if (GLOBALS.has(name)) return `rt::global(${rustStr(name)})`;
  loss(env, "T1", "aot/unresolved-name",
    `'${name}' is not a local, import, module name or known global; emitted as rt::global (undefined at run time)`);
  return `rt::global(${rustStr(name)})`;
}

export function emitModuleValue(name: string, kind: ExportKind): string {
  const id = sanitizeIdent(name);
  switch (kind) {
    case "fn":
      return `Value::func(|__a: &[Value]| ${id}(__a))`;
    case "class":
      return `(*__class_${id}).clone()`;
    case "mutex":
      return `rt::__rt_mutex_get(&${id})`;
    case "value":
      return `(*${id}).clone()`;
  }
}

export function emitImportValue(env: EmitEnv, imp: ImportRef): string {
  const member = sanitizeIdent(imp.imported === "default" ? "__default" : imp.imported);
  switch (imp.kind) {
    case "host":
      // Real host value: constants, namespace object, or callable
      // (canonical registry in src/convert/host.ts).
      return `rt::host_value(${rustStr(imp.source)}, ${rustStr(imp.imported)})`;
    case "fn":
      return `Value::func(|__a: &[Value]| ${imp.path}::${member}(__a))`;
    case "class":
      return `(*${imp.path}::__class_${member}).clone()`;
    case "mutex":
      return `rt::__rt_mutex_get(&${imp.path}::${member})`;
    case "value":
      return `(*${imp.path}::${member}).clone()`;
    case "namespace": {
      // Real namespace object: every resolved export as a member,
      // read at evaluation time (fn/class values, mutex/value
      // current contents, host values, nested namespaces), so
      // passing, spreading, destructuring and Object.keys(ns) all
      // see the members. Member accesses still resolve statically
      // where the member is known.
      if (!imp.members) {
        loss(env, "T1", "aot/namespace-value",
          `namespace import from '${imp.source}' used as a value but its exports are not resolved; emitted as empty object`);
        return "Value::object(vec![])";
      }
      const pairs = [...imp.members].map(([name, m]) =>
        `(${rustStr(name)}.to_string(), ${emitImportValue(env, m)})`);
      return `Value::object(vec![${pairs.join(", ")}])`;
    }
  }
}

/** Direct-call target for a callee, when statically known. */
function directCall(env: EmitEnv, scope: Scope, callee: Expr): string | null {
  if (callee.k === "name" && scope.fnItems?.has(callee.name) &&
      !scope.locals.has(callee.name)) return sanitizeIdent(callee.name);
  if (callee.k === "name" && !scope.locals.has(callee.name)) {
    const imp = env.imports.get(callee.name);
    if (imp && imp.kind === "host"
      && (imp.imported === "default" || imp.imported === "*")) {
      return null; // call through rt::host_value (callable default/namespace)
    }
    if (imp && (imp.kind === "fn" || imp.kind === "class" || imp.kind === "host")) {
      const member = sanitizeIdent(imp.imported === "default" ? "__default" : imp.imported);
      return `${imp.path}::${member}`;
    }
    const kind = env.moduleNames.get(callee.name);
    if (kind === "fn" || kind === "class") return sanitizeIdent(callee.name);
  }
  if (callee.k === "member" && callee.object.k === "name" &&
      !scope.locals.has(callee.object.name)) {
    const imp = env.imports.get(callee.object.name);
    if (imp?.kind === "namespace") {
      const m = imp.members?.get(callee.name);
      if (m && (m.kind === "fn" || m.kind === "class"))
        return `${m.path}::${sanitizeIdent(m.imported)}`;
      return null; // value/mutex member: call through the Value
    }
  }
  return null;
}

export function emitArgs(env: EmitEnv, scope: Scope, args: Arg[]): string {
  if (!args.some((a) => a.spread)) {
    return `&[${args.map((a) => emitExpr(env, scope, a.expr)).join(", ")}]`;
  }
  const parts = args.map((a) => a.spread
    ? `__args.extend((${emitExpr(env, scope, a.expr)}).iter_values());`
    : `__args.push(${emitExpr(env, scope, a.expr)});`).join(" ");
  return `&{ let mut __args: Vec<Value> = Vec::new(); ${parts} __args }`;
}

/** Constructs neither regex engine in value.rs can express. The crate
 *  handles ordinary patterns; the backtracking fallback handles
 *  lookahead/lookbehind/backreferences/atomic groups/possessive
 *  quantifiers. Remaining: the v (unicodeSets) flag (class set
 *  operations), and \p{...} properties outside the fallback's set
 *  combined with a fallback-only construct (the crate alone would
 *  have accepted the property). */
const FALLBACK_PROPS = new Set(["L", "Letter", "Lu", "Ll", "Lt", "Lm", "Lo",
  "N", "Number", "Nd", "Nl", "No", "Alphabetic", "Alpha", "White_Space",
  "Whitespace", "ASCII", "Any", "Assigned", "Uppercase", "Lowercase",
  "Control", "Cc", "P", "Punctuation", "Z", "Separator", "S", "Symbol",
  "M", "Mark", "C", "Other"]);
export function regexUntranslatable(pattern: string, flags: string): string | null {
  if (flags.includes("v")) return "the v (unicodeSets) flag";
  let inClass = false;
  let fallbackOnly = false;
  let unsupportedProp: string | null = null;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\") {
      const n = pattern[i + 1];
      if (!inClass && n && /[1-9]/.test(n)) fallbackOnly = true;
      if (!inClass && n === "k" && pattern[i + 2] === "<") fallbackOnly = true;
      if ((n === "p" || n === "P") && pattern[i + 2] === "{") {
        const close = pattern.indexOf("}", i + 3);
        if (close > i) {
          const prop = pattern.slice(i + 3, close);
          if (!FALLBACK_PROPS.has(prop)) unsupportedProp = prop;
          i = close;
          continue;
        }
      }
      i++;
      continue;
    }
    if (c === "[") inClass = true;
    if (c === "]") inClass = false;
    if (!inClass && c === "(" && pattern[i + 1] === "?") {
      const rest = pattern.slice(i + 2, i + 4);
      if (rest.startsWith("=") || rest.startsWith("!")
          || rest.startsWith("<=") || rest.startsWith("<!")
          || rest.startsWith(">")) fallbackOnly = true;
    }
    if (!inClass && (c === "*" || c === "+" || c === "?") &&
        pattern[i + 1] === "+") fallbackOnly = true;
    if (!inClass && c === "}" && pattern[i + 1] === "+") fallbackOnly = true;
  }
  if (fallbackOnly && unsupportedProp)
    return `\\p{${unsupportedProp}} combined with lookaround/backreference`;
  return null;
}

/** Rust expr for the object `super` reads members from: the base
 *  class value for static members, the base-member snapshot that
 *  rt::super_merge stashed on `this` for instance members. Null
 *  when there is no enclosing class super (object-literal method,
 *  plain function): caller names the loss. */
export function superObjectExpr(env: EmitEnv, scope: Scope): string | null {
  const info = scope.superInfo;
  if (!info) return null;
  if (info.static) return `(${emitExpr(env, info.baseScope, info.base)})`;
  return `${scope.thisName ?? "__this"}.get(${rustStr(info.key)})`;
}

let classSeq = 0;

export function emitExpr(env: EmitEnv, scope: Scope, e: Expr): string {
  switch (e.k) {
    case "lit":
      if (e.value === null) return "Value::Null";
      if (typeof e.value === "boolean") return `Value::Bool(${e.value})`;
      if (typeof e.value === "number") {
        if (!Number.isFinite(e.value))
          return e.value > 0 ? "Value::Num(f64::INFINITY)" : "Value::Num(f64::NEG_INFINITY)";
        return `Value::Num(${Number.isInteger(e.value) ? e.value.toFixed(1) : e.value})`;
      }
      return `Value::str(${rustStr(e.value)})`;
    case "undef": return "Value::Undefined";
    case "bigint":
      // Real arbitrary-precision BigInt value (value.rs BigInt).
      return `rt::bigint_literal(${rustStr(e.value)})`;
    case "regex": {
      const untranslatable = regexUntranslatable(e.pattern, e.flags);
      if (untranslatable)
        loss(env, "T1", "aot/regex",
          `RegExp /${e.pattern}/${e.flags} uses ${untranslatable}, which neither regex engine in value.rs can express; emitted object throws on test/exec`);
      return `rt::regex_new(${rustStr(e.pattern)}, ${rustStr(e.flags)})`;
    }
    case "name": return emitName(env, scope, e.name);
    case "this":
      return scope.thisName ? `${scope.thisName}.clone()` : "Value::Undefined";
    case "super": {
      const obj = superObjectExpr(env, scope);
      if (obj) return obj;
      loss(env, "T1", "aot/super",
        "super reference with no enclosing class (object-literal method or plain function) emitted as undefined; no prototype object to read from");
      return "Value::Undefined";
    }
    case "member": {
      if (e.object.k === "super") {
        const obj = superObjectExpr(env, scope);
        if (obj) return `${obj}.get(${rustStr(e.name)})`;
        loss(env, "T1", "aot/super",
          `super.${e.name} with no enclosing class emitted as undefined; no prototype object to read from`);
        return "Value::Undefined";
      }
      if (e.object.k === "name" && !scope.locals.has(e.object.name)) {
        const imp = env.imports.get(e.object.name);
        if (imp?.kind === "namespace") {
          const m = imp.members?.get(e.name);
          if (m) return emitImportValue(env, m);
          loss(env, "T1", "aot/namespace-member",
            `namespace member '${e.name}' of '${imp.source}' is not a known export; emitted as undefined`);
          return "Value::Undefined";
        }
        if (imp?.kind === "host") {
          // path.join, React.useState, z.string, Menu.Root,
          // motion.div: member of a host import resolves through
          // the registry under its full dotted name. Reading the
          // member off the imported value instead gave Undefined
          // for compound components (the value is a callable, and
          // callables carry no members), so <Menu.Root> in a plain
          // function rendered nothing.
          const symbol = imp.imported === "default" || imp.imported === "*"
            ? e.name : `${imp.imported}.${e.name}`;
          return `rt::host_value(${rustStr(imp.source)}, ${rustStr(symbol)})`;
        }
      }
      return `(${emitExpr(env, scope, e.object)}).get(${rustStr(e.name)})`;
    }
    case "index": {
      if (e.object.k === "super") {
        const obj = superObjectExpr(env, scope);
        if (obj)
          return `${obj}.get_index(&(${emitExpr(env, scope, e.index)}))`;
        loss(env, "T1", "aot/super",
          "super[...] with no enclosing class emitted as undefined; no prototype object to read from");
        return "Value::Undefined";
      }
      return `(${emitExpr(env, scope, e.object)}).get_index(&(${emitExpr(env, scope, e.index)}))`;
    }
    case "private":
      return `(${emitExpr(env, scope, e.object)}).get(${rustStr("#" + e.name)})`;
    case "hook": {
      const direct = directCall(env, scope, { k: "name", name: e.name });
      if (direct) return `${direct}(${emitArgs(env, scope, e.args)})`;
      if (scope.locals.has(e.name))
        return `rt::call_value(&(${emitName(env, scope, e.name)}), ${emitArgs(env, scope, e.args)})`;
      const imp = env.imports.get(e.name);
      if (imp)
        return `rt::call_value(&(${emitImportValue(env, imp)}), ${emitArgs(env, scope, e.args)})`;
      const kind = env.moduleNames.get(e.name);
      if (kind)
        return `rt::call_value(&(${emitModuleValue(e.name, kind)}), ${emitArgs(env, scope, e.args)})`;
      const REACT_HOOKS = new Set(["useState", "useReducer", "useRef",
        "useMemo", "useCallback", "useId", "useSyncExternalStore",
        "useContext", "useTransition", "useEffect", "useLayoutEffect",
        "useInsertionEffect", "useDeferredValue", "useEffectEvent",
        "useImperativeHandle", "useOptimistic", "useActionState",
        "useDebugValue"]);
      if (!REACT_HOOKS.has(e.name))
        loss(env, "T1", "aot/hook-host",
          `hook ${e.name} has no Rust function in scope; emitted as rt::hook host obligation`);
      return `rt::hook(${rustStr(e.name)}, ${emitArgs(env, scope, e.args)})`;
    }
    case "call": {
      const direct = directCall(env, scope, e.callee);
      if (direct) return `${direct}(${emitArgs(env, scope, e.args)})`;
      if (e.callee.k === "member") {
        if (e.callee.object.k === "super") {
          const obj = superObjectExpr(env, scope);
          if (obj)
            return `rt::call_method(&${obj}, ${rustStr(e.callee.name)}, ${emitArgs(env, scope, e.args)})`;
          loss(env, "T1", "aot/super",
            `super.${e.callee.name}() with no enclosing class emitted as method call on this; no prototype object to dispatch to`);
          return `rt::call_method(&${scope.thisName ?? "Value::Undefined"}.clone(), ${rustStr(e.callee.name)}, ${emitArgs(env, scope, e.args)})`;
        }
        return `rt::call_method(&(${emitExpr(env, scope, e.callee.object)}), ${rustStr(e.callee.name)}, ${emitArgs(env, scope, e.args)})`;
      }
      if (e.callee.k === "super") {
        const info = scope.superInfo;
        if (!info || info.static) {
          loss(env, "T1", "aot/super",
            "super() constructor call with no enclosing derived class emitted as undefined; base class not initialised by it");
          return "Value::Undefined";
        }
        // Construct the base with exactly the super(...) arguments
        // and merge it into `this` (rt::super_merge: base members
        // fill in under the already-installed derived methods,
        // snapshot stashed for super.x, base object forwards to
        // `this` so base methods see derived mutations), then run
        // the derived field initializers, as JS does.
        const merge = `rt::super_merge(&__this, ` +
          `rt::construct(&(${emitExpr(env, info.baseScope, info.base)}), ` +
          `${emitArgs(env, scope, e.args)}), ${rustStr(info.key)});`;
        if (!scope.superCtor) {
          loss(env, "T1", "aot/super",
            "super() inside a nested function emitted as base construction and merge without derived field initializers");
          return `{ ${merge} __this.clone() }`;
        }
        return `{ if __super_done { Value::Undefined } else { ` +
          `__super_done = true; ${merge} ${info.fieldInit ?? ""} ` +
          `__this.clone() } }`;
      }
      return `rt::call_value(&(${emitExpr(env, scope, e.callee)}), ${emitArgs(env, scope, e.args)})`;
    }
    case "new": {
      // Date/Map/Set/Error/URL constructors: host semantics via
      // rt::construct -> host_construct_obj. Promise/RegExp: semantics
      // state machine / real regex below.
      if (e.callee.k === "name" && e.callee.name === "Promise" && !scope.locals.has("Promise")) {
        return e.args.length
          ? `rt::promise_executor(&(${emitExpr(env, scope, e.args[0]!.expr)}))`
          : "Value::pending()";
      }
      if (e.callee.k === "name" && e.callee.name === "RegExp" && !scope.locals.has("RegExp")) {
        return `rt::call_value(&rt::global("RegExp"), ${emitArgs(env, scope, e.args)})`;
      }
      const direct = directCall(env, scope, e.callee);
      if (direct) return `${direct}(${emitArgs(env, scope, e.args)})`;
      return `rt::construct(&(${emitExpr(env, scope, e.callee)}), ${emitArgs(env, scope, e.args)})`;
    }
    case "binary": return emitBinary(env, scope, e);
    case "unary": {
      const inner = emitExpr(env, scope, e.expr);
      switch (e.op) {
        case "!": return `Value::Bool(!(${inner}).truthy())`;
        case "-": return `rt::neg(&(${inner}))`;
        case "+": return `rt::unary_plus(&(${inner}))`;
        case "~": return `rt::bit_not(&(${inner}))`;
        case "typeof": return `Value::str((${inner}).type_of())`;
        case "void": return `{ let _ = ${inner}; Value::Undefined }`;
        case "delete":
          if (e.expr.k === "member")
            return `rt::delete_op(&(${emitExpr(env, scope, e.expr.object)}), ${rustStr(e.expr.name)})`;
          return "Value::Bool(true)";
        default:
          loss(env, "T1", "aot/unary-op", `unary operator '${e.op}' emitted as identity`);
          return inner;
      }
    }
    case "update": {
      const step = e.op === "++" ? "rt::inc" : "rt::dec";
      const read = emitExpr(env, scope, e.target);
      const write = emitAssignTarget(env, scope, e.target,
        `${step}(&(${read}))`);
      return e.prefix
        ? `{ ${write}; ${emitExpr(env, scope, e.target)} }`
        : `{ let __old = ${read}; ${write}; __old }`;
    }
    case "assign": return emitAssign(env, scope, e);
    case "cond":
      return `if (${emitExpr(env, scope, e.cond)}).truthy() { ${emitExpr(env, scope, e.then)} } else { ${emitExpr(env, scope, e.else)} }`;
    case "template": {
      let out = `Value::str("")`;
      for (const p of e.parts) {
        const part = typeof p === "string" ? `Value::str(${rustStr(p)})`
          : emitExpr(env, scope, p);
        out = `rt::add(&(${out}), &(${part}))`;
      }
      return out;
    }
    case "tagged": {
      // Real tag call: tag(strings, ...values) where strings is a
      // TemplateStringsArray (cooked + raw via rt::tagged_strings).
      // Member tags keep their receiver, direct fn tags call directly.
      const strings = e.parts.filter((p) => typeof p === "string") as string[];
      const raw = e.raw?.length === strings.length ? e.raw : strings;
      const values = e.parts.filter((p) => typeof p !== "string") as Expr[];
      const stringsCode = `rt::tagged_strings(&[${strings.map(rustStr).join(", ")}], ` +
        `&[${raw.map(rustStr).join(", ")}])`;
      const argsCode = `&[${[stringsCode,
        ...values.map((v) => emitExpr(env, scope, v))].join(", ")}]`;
      const direct = directCall(env, scope, e.tag);
      if (direct) return `${direct}(${argsCode})`;
      if (e.tag.k === "member")
        return `rt::call_method(&(${emitExpr(env, scope, e.tag.object)}), ${rustStr(e.tag.name)}, ${argsCode})`;
      return `rt::call_value(&(${emitExpr(env, scope, e.tag)}), ${argsCode})`;
    }
    case "array": {
      if (!e.items.some((i) => i?.spread)) {
        return `Value::array(vec![${e.items.map((i) =>
          i ? emitExpr(env, scope, i.expr) : "Value::Undefined").join(", ")}])`;
      }
      const parts = e.items.map((i) => !i ? "__items.push(Value::Undefined);"
        : i.spread ? `__items.extend((${emitExpr(env, scope, i.expr)}).iter_values());`
        : `__items.push(${emitExpr(env, scope, i.expr)});`).join(" ");
      return `{ let mut __items: Vec<Value> = Vec::new(); ${parts} Value::array(__items) }`;
    }
    case "object": {
      // Method/accessor values bind `this` to the object itself:
      // construct first, then set each prop with thisName = __obj.
      const objScope: Scope = { ...scope, thisName: "__obj" };
      const parts: string[] = [];
      for (const p of e.props) {
        if ("spread" in p) {
          parts.push(`{ let __src = ${emitExpr(env, scope, p.spread)}; for __k in __src.keys() { __obj.set(&__k, __src.get(&__k)); } }`);
        } else {
          // Only method/accessor values bind `this` to the object;
          // plain values and arrow props keep the enclosing `this`
          // (and lexical super).
          const valueScope = p.value.k === "fn" && !p.value.arrow
            ? objScope : scope;
          if (p.computed) {
            const k = p.kind === "init" ? "" : `__${p.kind}_`;
            parts.push(k
              ? `__obj.set(&format!("{}{}", ${rustStr(k)}, (${emitExpr(env, scope, p.computed)}).to_string_js()), ${emitExpr(env, valueScope, p.value)});`
              : `__obj.set(&(${emitExpr(env, scope, p.computed)}).to_string_js(), ${emitExpr(env, valueScope, p.value)});`);
          } else {
            const k = p.kind === "init" ? p.key : `__${p.kind}_${p.key}`;
            parts.push(`__obj.set(${rustStr(k)}, ${emitExpr(env, valueScope, p.value)});`);
          }
        }
      }
      return `{ let __obj = Value::object(vec![]); ${parts.join(" ")} __obj }`;
    }
    case "fn": return emitFnExpr(env, scope, e);
    case "class": return emitClassExpr(env, scope, e);
    case "jsx": return emitJsx(env, scope, e);
    case "jsxText": return `Value::str(${rustStr(e.text)})`;
    case "await":
      // Suspension is real: async bodies run on a spawned thread and
      // await blocks that thread until the promise settles.
      return `rt::await_value(${emitExpr(env, scope, e.expr)})`;
    case "yield":
      loss(env, "T1", "aot/generator", "yield emitted as its value; generator protocol not emitted");
      return e.expr ? emitExpr(env, scope, e.expr) : "Value::Undefined";
    case "seq":
      return `{ ${e.exprs.map((x) => `let _ = ${emitExpr(env, scope, x)};`).join(" ")} ${e.exprs.length ? emitExpr(env, scope, e.exprs[e.exprs.length - 1]!) : "Value::Undefined"} }`;
    case "import": {
      // Statically-known specifier into the emission set (or a
      // provided/partial host namespace): the module is already
      // compiled in; import() resolves its namespace. The frontend
      // loss already names partial/missing/non-literal sites once;
      // this stage losses only what it alone knows: a literal target
      // outside the emission set.
      const spec = staticImportSpecifier(e.source);
      const ns = spec ? env.dynamicImport?.(spec) : null;
      if (ns) return ns;
      loss(env, "T1", "aot/dynamic-import", spec !== null
        ? `dynamic import('${spec}') target is not in the emission ` +
          `set and has no host namespace; emitted as pending promise`
        : "dynamic import() with a non-literal specifier emitted as " +
          "pending promise; module loading is a host obligation");
      return "Value::pending()";
    }
    case "importMeta":
      return `Value::object(vec![("url".to_string(), Value::str(""))])`;
    case "unsupported":
      loss(env, "T2", `aot/${e.construct}`,
        `unsupported construct not emitted: ${e.source.slice(0, 120)}`, false);
      return "Value::Undefined";
  }
}

function emitBinary(env: EmitEnv, scope: Scope, e: Extract<Expr, { k: "binary" }>): string {
  const l = () => emitExpr(env, scope, e.left);
  const r = () => emitExpr(env, scope, e.right);
  switch (e.op) {
    case "&&": return `{ let __l = ${l()}; if __l.truthy() { ${r()} } else { __l } }`;
    case "||": return `{ let __l = ${l()}; if __l.truthy() { __l } else { ${r()} } }`;
    case "??": return `{ let __l = ${l()}; if matches!(__l, Value::Null | Value::Undefined) { ${r()} } else { __l } }`;
    case "===": return `Value::Bool((${l()}).strict_eq(&(${r()})))`;
    case "!==": return `Value::Bool(!(${l()}).strict_eq(&(${r()})))`;
    case "==": return `Value::Bool((${l()}).loose_eq(&(${r()})))`;
    case "!=": return `Value::Bool(!(${l()}).loose_eq(&(${r()})))`;
    case "+": return `rt::add(&(${l()}), &(${r()}))`;
    case "-": return `rt::sub(&(${l()}), &(${r()}))`;
    case "*": return `rt::mul(&(${l()}), &(${r()}))`;
    case "/": return `rt::div(&(${l()}), &(${r()}))`;
    case "%": return `rt::rem(&(${l()}), &(${r()}))`;
    case "**": return `rt::pow(&(${l()}), &(${r()}))`;
    case "<": return `rt::lt(&(${l()}), &(${r()}))`;
    case "<=": return `rt::le(&(${l()}), &(${r()}))`;
    case ">": return `rt::gt(&(${l()}), &(${r()}))`;
    case ">=": return `rt::ge(&(${l()}), &(${r()}))`;
    case "&": return `rt::bit_and(&(${l()}), &(${r()}))`;
    case "|": return `rt::bit_or(&(${l()}), &(${r()}))`;
    case "^": return `rt::bit_xor(&(${l()}), &(${r()}))`;
    case "<<": return `rt::shl(&(${l()}), &(${r()}))`;
    case ">>": return `rt::shr(&(${l()}), &(${r()}))`;
    case ">>>": return `rt::ushr(&(${l()}), &(${r()}))`;
    case "in": return `rt::in_op(&(${l()}), &(${r()}))`;
    case "instanceof":
      // Constructor as a value: rt resolves converted classes,
      // host constructors (Three.Mesh, z.ZodObject) and globals
      // against the instance prototype chain (__class_chain).
      return `rt::instanceof_value(&(${l()}), &(${r()}))`;
    default:
      loss(env, "T1", "aot/binary-op", `binary operator '${e.op}' emitted as left operand`);
      return l();
  }
}

/** Rust statement assigning `valueCode` to an assignment target. */
export function emitAssignTarget(env: EmitEnv, scope: Scope,
                                 target: Expr | Pattern, valueCode: string): string {
  if ("k" in target && target.k === "name" && !("object" in target)) {
    const name = (target as { name: string }).name;
    if (scope.locals.has(name))
      return scope.cells?.has(name)
        ? `${identLocal(name)}.set("__cell", ${valueCode});`
        : `${identLocal(name)} = ${valueCode};`;
    const kind = env.moduleNames.get(name);
    if (kind === "mutex") return `rt::__rt_mutex_set(&${sanitizeIdent(name)}, ${valueCode});`;
    if (kind) {
      loss(env, "T1", "aot/assign-const", `assignment to module-level '${name}' not emitted (const/fn)`);
      return `let _ = ${valueCode};`;
    }
    loss(env, "T1", "aot/assign-undeclared",
      `assignment to undeclared '${name}' emitted as local declaration`);
    scope.locals.add(name);
    return scope.cells?.has(name)
      ? `let mut ${identLocal(name)} = Value::cell(${valueCode});`
      : `let mut ${identLocal(name)} = ${valueCode};`;
  }
  const t = target as Expr;
  if (t.k === "member" && t.object.k === "super") {
    // JS super.x = v sets on the receiver (`this`), not the base.
    if (scope.superInfo?.static)
      return `(${emitExpr(env, scope.superInfo.baseScope, scope.superInfo.base)}).set(${rustStr(t.name)}, ${valueCode});`;
    if (scope.superInfo)
      return `${scope.thisName ?? "__this"}.set(${rustStr(t.name)}, ${valueCode});`;
    loss(env, "T1", "aot/super",
      `assignment to super.${t.name} with no enclosing class not emitted`);
    return `let _ = ${valueCode};`;
  }
  if (t.k === "member")
    return `(${emitExpr(env, scope, t.object)}).set(${rustStr(t.name)}, ${valueCode});`;
  if (t.k === "index" && t.object.k === "super") {
    if (scope.superInfo?.static)
      return `(${emitExpr(env, scope.superInfo.baseScope, scope.superInfo.base)}).set_index(&(${emitExpr(env, scope, t.index)}), ${valueCode});`;
    if (scope.superInfo)
      return `${scope.thisName ?? "__this"}.set_index(&(${emitExpr(env, scope, t.index)}), ${valueCode});`;
    loss(env, "T1", "aot/super",
      "assignment to super[...] with no enclosing class not emitted");
    return `let _ = ${valueCode};`;
  }
  if (t.k === "index")
    return `(${emitExpr(env, scope, t.object)}).set_index(&(${emitExpr(env, scope, t.index)}), ${valueCode});`;
  if (t.k === "private")
    return `(${emitExpr(env, scope, t.object)}).set(${rustStr("#" + t.name)}, ${valueCode});`;
  // Destructuring pattern assignment
  return bindPattern(env, scope, target as Pattern, valueCode, false);
}

function emitAssign(env: EmitEnv, scope: Scope, e: Extract<Expr, { k: "assign" }>): string {
  if (e.op === "=") {
    const val = emitExpr(env, scope, e.value);
    return `{ let __v = ${val}; ${emitAssignTarget(env, scope, e.target, "__v.clone()")} __v }`;
  }
  const baseOp = e.op.replace(/=$/, "");
  const read = "k" in e.target && (e.target as Expr).k
    ? emitExpr(env, scope, e.target as Expr) : "Value::Undefined";
  if (baseOp === "&&" || baseOp === "||" || baseOp === "??") {
    const cond = baseOp === "&&" ? `__cur.truthy()`
      : baseOp === "||" ? `!__cur.truthy()`
      : `matches!(__cur, Value::Null | Value::Undefined)`;
    return `{ let __cur = ${read}; if ${cond} { let __v = ${emitExpr(env, scope, e.value)}; ${emitAssignTarget(env, scope, e.target, "__v.clone()")} __v } else { __cur } }`;
  }
  const combined = emitBinary(env, scope,
    { k: "binary", op: baseOp, left: e.target as Expr, right: e.value });
  return `{ let __v = ${combined}; ${emitAssignTarget(env, scope, e.target, "__v.clone()")} __v }`;
}

let bindTempSeq = 0;
/** Bind a pattern to a value expression. decl=true introduces `let mut`. */
export function bindPattern(env: EmitEnv, scope: Scope, pat: Pattern,
                            valueCode: string, decl: boolean): string {
  switch (pat.k) {
    case "name": {
      if (pat.name === "_") return `let _ = ${valueCode};`;
      const id = identLocal(pat.name);
      const cell = scope.cells?.has(pat.name);
      if (decl || !scope.locals.has(pat.name)) {
        scope.locals.add(pat.name);
        return cell ? `let mut ${id} = Value::cell(${valueCode});`
          : `let mut ${id} = ${valueCode};`;
      }
      return cell ? `${id}.set("__cell", ${valueCode});` : `${id} = ${valueCode};`;
    }
    case "default":
      return bindPattern(env, scope, pat.pattern,
        `{ let __v = ${valueCode}; if matches!(__v, Value::Undefined) { ${emitExpr(env, scope, pat.value)} } else { __v } }`, decl);
    case "rest":
      return bindPattern(env, scope, pat.pattern, valueCode, decl);
    case "member":
      return `(${emitExpr(env, scope, pat.object)}).set(${rustStr(pat.name)}, ${valueCode});`;
    case "index":
      return `(${emitExpr(env, scope, pat.object)}).set_index(&(${emitExpr(env, scope, pat.index)}), ${valueCode});`;
    case "array": {
      const arr = `__arr${bindTempSeq++}`;
      const lines = [`let ${arr} = (${valueCode}).iter_values();`];
      pat.items.forEach((item, i) => {
        if (!item) return;
        // Array rest arrives as a rest item, not pat.rest.
        if (item.k === "rest") lines.push(bindPattern(env, scope, item.pattern,
          `Value::array(${arr}.iter().skip(${i}).cloned().collect())`, decl));
        else lines.push(bindPattern(env, scope, item,
          `${arr}.get(${i}).cloned().unwrap_or(Value::Undefined)`, decl));
      });
      if (pat.rest) lines.push(bindPattern(env, scope, { k: "name", name: pat.rest },
        `Value::array(${arr}.iter().skip(${pat.items.length}).cloned().collect())`, decl));
      return lines.join("\n");
    }
    case "object": {
      const obj = `__obj${bindTempSeq++}`;
      const lines = [`let ${obj} = ${valueCode};`];
      // Rest excludes every taken key, computed ones included; a
      // computed key is evaluated once into a temp and reused.
      const taken: string[] = [];
      for (const p of pat.props) {
        if (p.computed) {
          const key = `__key${bindTempSeq++}`;
          lines.push(`let ${key} = (${emitExpr(env, scope, p.computed)}).to_string_js();`);
          taken.push(`${key}.clone()`);
          lines.push(bindPattern(env, scope, p.value, `${obj}.get(&${key})`, decl));
        } else {
          taken.push(`${rustStr(p.key)}.to_string()`);
          lines.push(bindPattern(env, scope, p.value,
            `${obj}.get(${rustStr(p.key)})`, decl));
        }
      }
      if (pat.rest) {
        lines.push(bindPattern(env, scope, { k: "name", name: pat.rest },
          `Value::object(${obj}.keys().into_iter().filter(|__k| !vec![${taken.join(", ")}].contains(__k)).map(|__k| { let __v = ${obj}.get(&__k); (__k, __v) }).collect())`, decl));
      }
      return lines.join("\n");
    }
  }
}

export function paramPrologue(env: EmitEnv, scope: Scope, params: Param[]): string {
  const lines: string[] = [];
  params.forEach((p, i) => {
    if (p.pattern.k === "rest") {
      lines.push(bindPattern(env, scope, p.pattern.pattern,
        `Value::array(__args.iter().skip(${i}).cloned().collect())`, true));
    } else {
      lines.push(bindPattern(env, scope, p.pattern, `rt::arg(__args, ${i})`, true));
    }
    if (p.paramProperty && p.pattern.k === "name" && scope.thisName) {
      lines.push(`${scope.thisName}.set(${rustStr(p.pattern.name)}, ${identLocal(p.pattern.name)}.clone());`);
    }
  });
  return lines.join("\n");
}

export function emitFnBody(env: EmitEnv, scope: Scope, fn: Extract<Expr, { k: "fn" }>): string {
  const inner = childScope(scope);
  inner.tryFlow = undefined; inner.breakDepth = 0; inner.continueDepth = 0;
  inner.labels = new Set(); inner.continueLabel = undefined;
  inner.pendingLabel = undefined; inner.breakLabel = undefined;
  inner.loopLabel = undefined; inner.predeclared = undefined;
  inner.cells = new Set([...(scope.cells ?? []), ...analyzeCells(fn)]);
  const prologue = paramPrologue(env, inner, fn.params);
  // Hoist `var` bindings to function top (undefined until assigned),
  // shadowing any same-named capture; params are the same binding.
  const paramNames = new Set<string>();
  for (const p of fn.params) {
    const names: string[] = [];
    const walkPat = (pat: Pattern) => {
      if (pat.k === "name") names.push(pat.name);
      else if (pat.k === "array") { pat.items.forEach((i) => i && walkPat(i));
        if (pat.rest) names.push(pat.rest); }
      else if (pat.k === "object") { pat.props.forEach((x) => walkPat(x.value));
        if (pat.rest) names.push(pat.rest); }
      else if (pat.k === "default" || pat.k === "rest") walkPat(pat.pattern);
    };
    walkPat(p.pattern);
    names.forEach((n) => paramNames.add(n));
  }
  const hoisted = fn.exprBody ? new Set<string>()
    : collectVarNames(fn.body);
  inner.hoistedVars = hoisted;
  const prebind = [...hoisted].filter((n) => !paramNames.has(n)).sort()
    .map((n) => {
      inner.locals.add(n);
      return inner.cells?.has(n)
        ? `let mut ${identLocal(n)} = Value::cell(Value::Undefined);`
        : `let mut ${identLocal(n)} = Value::Undefined;`;
    }).join("\n");
  let body: string;
  if (fn.exprBody) {
    body = `return ${emitExpr(env, inner, fn.exprBody)};`;
  } else {
    body = (prebind ? prebind + "\n" : "") + emitStmts(env, inner, fn.body);
  }
  const result = `${prologue}\n${body}\nValue::Undefined`;
  if (fn.async) {
    // Real suspension: body runs on a spawned thread, await blocks it,
    // caller receives the pending promise immediately. __args is cloned
    // into the thread; capture cells are shared Arc objects. Only this
    // function's prologue reads __args_vec; nested closures keep __args.
    const asyncPrologue = prologue.replace(/rt::arg\(__args,/g,
      "rt::arg(&__args_vec,");
    const clones = [...scope.locals].map((n) =>
      `let mut ${identLocal(n)} = ${identLocal(n)}.clone();`).join(" ") +
      (scope.thisName && (containsKind(fn.body, new Set(["this", "super"]))
        || containsKind(fn.exprBody, new Set(["this", "super"])))
        ? ` let ${scope.thisName} = ${scope.thisName}.clone();` : "");
    return `{ ${clones} rt::spawn_async({ let __args_vec: Vec<Value> = __args.to_vec(); ` +
      `move || -> Value { ${asyncPrologue}\n${body}\nValue::Undefined } }) }`;
  }
  if (fn.generator)
    loss(env, "T1", "aot/generator", "generator function emitted as plain function; yield protocol not emitted");
  return result;
}

export function emitFnExpr(env: EmitEnv, scope: Scope, e: Extract<Expr, { k: "fn" }>): string {
  const names = new Set<string>();
  collectNames(e.body, names);
  if (e.exprBody) collectNames(e.exprBody, names);
  // Static super reads the base class value, whose names are not in
  // the arrow body (only the super node is): capture them too.
  if (e.arrow && scope.superInfo?.static
      && (containsKind(e.body, new Set(["super"]))
        || containsKind(e.exprBody, new Set(["super"]))))
    collectNames(scope.superInfo.base, names);
  // Parameter defaults reference outer locals too: scan params, then
  // drop names the params themselves bind (shadowing).
  const paramNames = new Set<string>();
  collectNames(e.params, paramNames);
  const bound = new Set<string>();
  const walkPat = (pat: Pattern): void => {
    if (pat.k === "name") bound.add(pat.name);
    else if (pat.k === "array") { pat.items.forEach((i) => i && walkPat(i));
      if (pat.rest) bound.add(pat.rest); }
    else if (pat.k === "object") { pat.props.forEach((x) => walkPat(x.value));
      if (pat.rest) bound.add(pat.rest); }
    else if (pat.k === "default" || pat.k === "rest") walkPat(pat.pattern);
  };
  for (const p of e.params) walkPat(p.pattern);
  for (const n of paramNames) if (!bound.has(n)) names.add(n);
  const captures = [...names].filter((n) => scope.locals.has(n) && !bound.has(n));
  // Named function expression referencing itself: self cell.
  const selfRef = !!e.name && names.has(e.name)
    && !scope.locals.has(e.name) && !bound.has(e.name);
  const assignedInside = assignedNames(e.body);
  if (e.exprBody) assignedNames(e.exprBody, assignedInside);
  const mutated = captures.filter((n) => assignedInside.has(n) &&
    !scope.cells?.has(n));
  if (mutated.length)
    loss(env, "T1", "aot/capture-mutation",
      `closure captures ${mutated.join(", ")} by clone; assignments to captured variables do not propagate to the outer scope`);
  const captureCode = captures.map((n) =>
    `let mut ${identLocal(n)} = ${identLocal(n)}.clone();`).join(" ") +
    (scope.thisName && (containsKind(e.body, new Set(["this", "super"])) || containsKind(e.exprBody, new Set(["this", "super"])))
      ? ` let ${scope.thisName} = ${scope.thisName}.clone();` : "");
  const innerScope: Scope = { locals: new Set(captures), thisName: scope.thisName,
    cells: new Set(captures.filter((n) => scope.cells?.has(n))),
    fnItems: scope.fnItems ? new Set(scope.fnItems) : undefined,
    // super is lexical through arrows only; a plain nested function
    // (or object method) has no enclosing class super.
    superInfo: e.arrow ? scope.superInfo : undefined,
    superCtor: false };
  if (selfRef) {
    innerScope.locals.add(e.name!);
    (innerScope.cells ??= new Set()).add(e.name!);
  }
  const body = emitFnBody(env, innerScope, e);
  // Fn (lock-free, reentrant/recursive) unless the closure assigns to a
  // captured local that is not a shared cell.
  const ctor = mutated.length ? "Value::func_mut" : "Value::func";
  if (selfRef)
    return `{ ${captureCode} let mut ${identLocal(e.name!)} = Value::cell(Value::Undefined); ` +
      `let __self_cell = ${identLocal(e.name!)}.clone(); ` +
      `let __self_fn = ${ctor}(move |__args: &[Value]| -> Value { ${body} }); ` +
      `__self_cell.set("__cell", __self_fn.clone()); __self_fn }`;
  return `{ ${captureCode} ${ctor}(move |__args: &[Value]| -> Value { ${body} }) }`;
}

export function emitClassExpr(env: EmitEnv, scope: Scope,
                              e: Extract<Expr, { k: "class" }>): string {
  const ctor = e.members.find((m) => m.kind === "method" && m.name === "constructor" && !m.static);
  const fields = e.members.filter((m) => m.kind === "field" && !m.static);
  const methods = e.members.filter((m) =>
    (m.kind === "method" || m.kind === "get" || m.kind === "set") &&
    m.name !== "constructor" && !m.static);
  const statics = e.members.filter((m) => m.static || m.kind === "staticBlock");
  const superKey = e.super ? `__super_${env.file}:${classSeq++}` : "";
  const superInfo: Scope["superInfo"] = e.super
    ? { key: superKey, base: e.super, baseScope: scope } : undefined;
  const inner: Scope = { locals: new Set(scope.locals), thisName: "__this",
    cells: scope.cells ? new Set(scope.cells) : undefined,
    hoistFnCells: scope.hoistFnCells ? new Set(scope.hoistFnCells) : undefined,
    superInfo };
  if (e.name) inner.locals.delete(e.name);
  // Member key as a Rust String expression; computed keys evaluate in
  // the defining scope, accessors store under __get_/__set_ (runtime
  // get/set invoke them), private names under #name.
  const keyOf = (m: typeof e.members[number], sc: Scope): string => {
    const base = m.computed
      ? `(${emitExpr(env, sc, m.computed)}).to_string_js()`
      : rustStr((m.private ? "#" : "") + m.name);
    if (m.kind === "get" || m.kind === "set")
      return m.computed ? `format!("__${m.kind}_{{}}", ${base})`
        : rustStr(`__${m.kind}_` + (m.private ? "#" : "") + m.name);
    return m.computed ? base : rustStr((m.private ? "#" : "") + m.name);
  };
  const methodValue = (m: typeof e.members[number], thisVar: string,
                       isStatic = false): string | null => {
    if (m.value?.k !== "fn") return null;
    const methodScope: Scope = { locals: new Set(scope.locals), thisName: "__this",
      cells: scope.cells ? new Set(scope.cells) : undefined,
      superInfo: superInfo
        ? { ...superInfo, static: isStatic || undefined } : undefined };
    // Static members referencing the class by name bind the class
    // object directly: dereferencing the module __class_ static
    // from inside its own LazyLock initializer deadlocks.
    if (isStatic && e.name) methodScope.locals.add(e.name);
    else if (e.name) methodScope.locals.delete(e.name);
    const caps = [...scope.locals]
      .filter((n) => n !== e.name)
      .map((n) => `let mut ${identLocal(n)} = ${identLocal(n)}.clone();`)
      .join(" ") +
      (isStatic && e.name
        ? ` let mut ${identLocal(e.name)} = ${thisVar}.clone();` : "");
    return `{ ${caps} let __this = ${thisVar}.clone(); Value::func(move |__args: &[Value]| -> Value { ${emitFnBody(env, methodScope, m.value)} }) }`;
  };
  // Derived field initializers run immediately after super(...)
  // returns (or at construction when there is no base / no explicit
  // constructor), so they are emitted once as a code block the
  // super() call site splices in.
  const fieldInit = fields.map((f) =>
    `__this.set(&${keyOf(f, inner)}, ${f.value ? emitExpr(env, inner, f.value) : "Value::Undefined"});`)
    .join("\n");
  const lines: string[] = ["let __this = Value::object(vec![]);"];
  if (e.name) lines.push(`rt::stamp_class(&__this, ${rustStr(e.name)});`);
  // Methods install before the base merge and before field
  // initializers: base-constructor dispatch and field initializers
  // see derived overrides (JS prototype semantics), and the merge
  // never overwrites them.
  for (const m of methods) {
    const v = methodValue(m, "__this");
    if (v) lines.push(`__this.set(&${keyOf(m, inner)}, ${v});`);
  }
  if (ctor?.value?.k === "fn") {
    if (e.super) {
      lines.push("let mut __super_done = false;");
      const ctorScope: Scope = { ...inner, superCtor: true,
        superInfo: { ...superInfo!, fieldInit } };
      if (!containsSuperCall(ctor.value.body))
        loss(env, "T1", "aot/super",
          `derived class ${e.name ?? "(anonymous)"} constructor never calls super(); base class fields are not initialised and derived field initializers do not run`);
      lines.push(emitFnBody(env, ctorScope, ctor.value)
        .replace(/\nValue::Undefined$/, ""));
    } else {
      if (fieldInit) lines.push(fieldInit);
      lines.push(emitFnBody(env, inner, ctor.value)
        .replace(/\nValue::Undefined$/, ""));
    }
  } else if (e.super) {
    // Default derived constructor: super(...args), then fields.
    lines.push(`rt::super_merge(&__this, rt::construct(&(${emitExpr(env, scope, e.super)}), __args), ${rustStr(superKey)});`);
    if (fieldInit) lines.push(fieldInit);
  } else if (fieldInit) {
    lines.push(fieldInit);
  }
  lines.push("__this");
  const names = new Set<string>();
  collectNames(e.members, names);
  if (e.super) collectNames(e.super, names);
  collectNames(e.decorators, names);
  const captures = [...names].filter((n) =>
    scope.locals.has(n) && n !== e.name);
  const captureCode = captures.map((n) =>
    `let mut ${identLocal(n)} = ${identLocal(n)}.clone();`).join(" ") +
    (scope.thisName && (containsKind(e.members, new Set(["this"]))
      || containsKind(e.super, new Set(["this", "super"])))
      ? ` let ${scope.thisName} = ${scope.thisName}.clone();` : "");
  const ctorFn = `{ ${captureCode} Value::func(move |__args: &[Value]| -> Value { ${lines.join("\n")} }) }`;
  if (!statics.length && !e.decorators.length) {
    return e.name
      ? `rt::register_class_name(&(${ctorFn}), ${rustStr(e.name)})`
      : ctorFn;
  }
  // Statics live on a callable class object: __call is the constructor,
  // static fields/methods/accessors and static blocks run once here
  // with this = the class object. Decorators apply in order, each
  // receiving (and optionally replacing) the class value.
  const clsScope: Scope = { locals: new Set(scope.locals), thisName: "__cls",
    cells: scope.cells ? new Set(scope.cells) : undefined,
    superInfo: superInfo ? { ...superInfo, static: true } : undefined };
  if (e.name) clsScope.locals.add(e.name);
  const clsLines: string[] = [
    `let __cls = Value::object(vec![("__call".to_string(), ${ctorFn})]);`,
  ];
  // Static inheritance: base statics fill in under derived ones.
  if (e.super)
    clsLines.push(`rt::merge_statics(&__cls, &(${emitExpr(env, scope, e.super)}));`);
  if (e.name) {
    clsLines.push(`__cls.set("name", Value::str(${rustStr(e.name)}));`);
    // Class-name self-reference in static field initializers and
    // static blocks binds the class object, not the module static
    // whose LazyLock initializer is running (re-entry deadlocks).
    clsLines.push(`let mut ${identLocal(e.name)} = __cls.clone();`);
  }
  for (const m of statics) {
    if (m.kind === "staticBlock") {
      clsLines.push(`{ let __this = __cls.clone(); ${emitStmts(env, { ...clsScope, thisName: "__this" }, m.body ?? [])} }`);
    } else if (m.kind === "field") {
      clsLines.push(`__cls.set(&${keyOf(m, clsScope)}, ${m.value ? emitExpr(env, clsScope, m.value) : "Value::Undefined"});`);
    } else {
      const v = methodValue(m, "__cls", true);
      if (v) clsLines.push(`__cls.set(&${keyOf(m, clsScope)}, ${v});`);
    }
  }
  for (const d of [...e.decorators].reverse())
    clsLines.push(`let __cls = { let __r = (${emitExpr(env, scope, d)}).call(&[__cls.clone()]); if matches!(__r, Value::Undefined) { __cls } else { __r } };`);
  clsLines.push("__cls");
  return `{ ${captureCode} ${clsLines.join("\n")} }`;
}

export function emitJsx(env: EmitEnv, scope: Scope, e: Extract<Expr, { k: "jsx" }>): string {
  // JSX semantics: a lowercase tag is a host element name, anything
  // else is a component *value* — an identifier (import, local,
  // registry/icon-map entry, prop) or member access. Emitting the
  // name as a string made every component reached through a plain
  // function (registry arrows, icon factories, render props) a dead
  // box carrying the component's name instead of its rendered tree;
  // jsx_to_node calls the value with props, as React does.
  const tag = typeof e.tag === "string"
    ? (/^[A-Z]/.test(e.tag)
      ? emitName(env, scope, e.tag)
      : `Value::str(${rustStr(e.tag)})`)
    : emitExpr(env, scope, e.tag);
  const attrParts: string[] = [];
  for (const a of e.attrs) {
    if ("spread" in a) {
      attrParts.push(`{ let __src = ${emitExpr(env, scope, a.spread)}; for __k in __src.keys() { __attrs.push((__k.clone(), __src.get(&__k))); } }`);
    } else {
      const v = a.value === true ? "Value::Bool(true)" : emitExpr(env, scope, a.value);
      attrParts.push(`__attrs.push((${rustStr(a.name)}.to_string(), ${v}));`);
    }
  }
  if (e.style) {
    // Component tags: the caller's className decls travel as
    // __callerStyle, applied over the rendered root at materialize
    // (wf2 applyStyle semantics). As plain __style they were lost:
    // the component's own element __style replaced them in the
    // attrs object (setup button px-1.5/h-7 dropped for size sm).
    const styleKey = typeof e.tag === "string" && !/^[A-Z]/.test(e.tag)
      ? "__style" : "__callerStyle";
    // Static decls plus runtime-gated decls (cva variant axes,
    // cn(cond && "x")): the conditional arms evaluate here, in
    // source order, later decls winning in the __style object.
    // Dropping them left every element-materialized Button (Tip /
    // useRender path) with base classes only: no size variant, no
    // ghost colour, statusbar icon buttons 14px instead of 25px.
    const decls = [...e.style.decls.map((d) => [d.property, d.value] as const),
      ...e.style.variantDecls.map((d) => [`${d.variant}:${d.property}`, d.value] as const)];
    const condParts = (e.style.conditionalDecls ?? []).map((cd) => {
      const pairs = [...cd.decls.map((d) => [d.property, d.value] as const),
        ...cd.variantDecls.map((d) => [`${d.variant}:${d.property}`, d.value] as const)];
      return pairs.length
        ? `if (${emitExpr(env, scope, cd.when)}).truthy() { ${pairs.map(([k, v]) =>
            `__decls.push((${rustStr(k)}.to_string(), Value::str(${rustStr(v)})));`).join(" ")} }`
        : "";
    }).filter(Boolean);
    if (decls.length || condParts.length)
      attrParts.push(`{ let mut __decls: Vec<(String, Value)> = vec![${decls.map(([k, v]) =>
        `(${rustStr(k)}.to_string(), Value::str(${rustStr(v)}))`).join(", ")}]; ` +
        `${condParts.join(" ")} __attrs.push((${rustStr(styleKey)}.to_string(), Value::object(__decls))); }`);
    // Opaque className remainder resolves at materialize through
    // the registered class table, after __style (merge order).
    if (e.style.classExpr)
      attrParts.push(`__attrs.push(("className".to_string(), ${emitExpr(env, scope, e.style.classExpr)}));`);
    // Dynamic inline style entries/spreads, in source order, as a
    // style object applied after classes (inline wins in CSS).
    const inline = [
      ...(e.style.inlineDynamic ?? []).map((d) => ({ order: d.order ?? 0,
        code: `__pairs.push((${rustStr(d.property)}.to_string(), ${emitExpr(env, scope, d.value)}));` })),
      ...(e.style.inlineSpread ?? []).map((sp) => ({ order: sp.order ?? 0,
        code: `{ let __src = ${emitExpr(env, scope, sp.expr)}; for __k in __src.keys() { __pairs.push((__k.clone(), __src.get(&__k))); } }` })),
    ].sort((a, b) => a.order - b.order);
    if (inline.length)
      attrParts.push(`{ let mut __pairs: Vec<(String, Value)> = Vec::new(); ` +
        `${inline.map((i) => i.code).join(" ")} __attrs.push(("style".to_string(), Value::object(__pairs))); }`);
  }
  const children = e.children.map((c) => emitExpr(env, scope, c)).join(", ");
  return `rt::jsx(${tag}, { let mut __attrs: Vec<(String, Value)> = Vec::new(); ${attrParts.join(" ")} Value::object(__attrs) }, Value::array(vec![${children}]))`;
}

export function emitStmts(env: EmitEnv, scope: Scope, stmts: Stmt[]): string {
  // Function declarations hoist: sibling/self references before the
  // declaration line resolve to the Rust fn item.
  for (const s of stmts)
    if (s.k === "fnDecl") (scope.fnItems ??= new Set()).add(s.name);
  // Capturing or mutually-recursive local fnDecls cannot be Rust fn
  // items (no captures, sibling may not be an item): pre-bind all of
  // them as shared cells, declarations assign the cell, closures
  // capture the cells. Hoisting + mutual recursion then work.
  const fnDecls = stmts.filter((s) => s.k === "fnDecl" && s.fn.k === "fn");
  const fnNames = new Set(fnDecls.map((s) => (s as { name: string }).name));
  // Captures include names declared IN this stmt list (not yet in
  // scope.locals at entry): a fnDecl capturing a sibling const emits
  // as a closure, so calls before the declaration line need the
  // pre-bound cell, not a bare fn-item name (spending-ring noteFor).
  const declaredHere = new Set<string>();
  const collectDeclared = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(collectDeclared); return; }
    const n = node as Record<string, unknown>;
    if (n.k === "fn" || n.k === "class") return;
    if (n.k === "var")
      for (const d of n.decls as { pattern: Pattern }[]) {
        const names: string[] = [];
        const walkPat = (p: Pattern) => {
          if (p.k === "name") names.push(p.name);
          else if (p.k === "array") { p.items.forEach((i) => i && walkPat(i));
            if (p.rest) names.push(p.rest); }
          else if (p.k === "object") { p.props.forEach((x) => walkPat(x.value));
            if (p.rest) names.push(p.rest); }
          else if (p.k === "default" || p.k === "rest") walkPat(p.pattern);
        };
        walkPat(d.pattern);
        names.forEach((x) => declaredHere.add(x));
      }
    if (n.k === "fnDecl" || n.k === "classDecl" || n.k === "enum")
      declaredHere.add(n.name as string);
    for (const v of Object.values(n)) collectDeclared(v);
  };
  collectDeclared(stmts);
  const needsCells = fnDecls.some((s) => {
    const names = new Set<string>();
    collectNames((s as { fn: Expr }).fn, names);
    return [...names].some((n) =>
        (scope.locals.has(n) || declaredHere.has(n)) && !fnNames.has(n)) ||
      [...names].some((n) => fnNames.has(n) && n !== (s as { name: string }).name);
  });
  let prebind = "";
  if (needsCells && fnDecls.length) {
    scope.hoistFnCells = fnNames;
    (scope.cells ??= new Set());
    for (const n of fnNames) { scope.cells.add(n); scope.locals.add(n); }
    prebind = [...fnNames].map((n) =>
      `let mut ${identLocal(n)} = Value::cell(Value::Undefined);`).join("\n") + "\n";
    // Referenced before the declaration line (JS hoisting): the cell
    // must hold the function BEFORE those statements run, not at the
    // declaration. Assign at stmt-list top; captured sibling
    // declarations become prebound cells too, so the closure captures
    // the cell and sees the later assignment (const money = ...;
    // centre = noteFor(...); function noteFor() { money(...) }).
    const early = fnDecls.filter((s) => {
      const idx = stmts.indexOf(s);
      const refs = new Set<string>();
      collectNames(stmts.slice(0, idx), refs);
      return refs.has((s as { name: string }).name);
    });
    if (early.length) {
      const topDeclared = new Set<string>();
      for (const s of stmts) {
        if (s.k === "var")
          for (const d of s.decls) {
            const names: string[] = [];
            const walkPat = (p: Pattern) => {
              if (p.k === "name") names.push(p.name);
              else if (p.k === "array") { p.items.forEach((i) => i && walkPat(i));
                if (p.rest) names.push(p.rest); }
              else if (p.k === "object") { p.props.forEach((x) => walkPat(x.value));
                if (p.rest) names.push(p.rest); }
              else if (p.k === "default" || p.k === "rest") walkPat(p.pattern);
            };
            walkPat(d.pattern);
            names.forEach((x) => topDeclared.add(x));
          }
        else if (s.k === "classDecl" || s.k === "enum") topDeclared.add(s.name);
      }
      const capturedDecls = new Set<string>();
      for (const s of fnDecls) {
        const names = new Set<string>();
        collectNames((s as { fn: Expr }).fn, names);
        for (const n of names)
          if (topDeclared.has(n) && !fnNames.has(n)) capturedDecls.add(n);
      }
      scope.hoistedVars ??= new Set();
      for (const n of capturedDecls) {
        if (scope.locals.has(n) && !scope.cells.has(n)) continue;
        scope.cells.add(n); scope.locals.add(n); scope.hoistedVars.add(n);
        prebind += `let mut ${identLocal(n)} = Value::cell(Value::Undefined);\n`;
      }
      scope.earlyFnAssigned = fnNames;
      for (const s of fnDecls) {
        const code = emitFnExpr(env, scope, (s as { fn: Expr }).fn as Extract<Expr, { k: "fn" }>);
        prebind += `${identLocal((s as { name: string }).name)}.set("__cell", ${code});\n`;
      }
    }
  }
  // Forward capture: a closure/fnDecl in this list referencing a
  // sibling let/const/class declared LATER in the same list
  // (const cleanup = () => clearTimeout(timer); const timer = ...;
  // mutual const closures; fnDecl calling a later const). JS closures
  // capture the binding, so pre-bind those names as shared cells at
  // list top; the declaration assigns the cell (hoistedVars path).
  {
    const declIndex = new Map<string, number>();
    stmts.forEach((s, i) => {
      if (s.k === "var") for (const d of s.decls) {
        const names = new Set<string>();
        patternNames(d.pattern, names);
        for (const n of names) if (!declIndex.has(n)) declIndex.set(n, i);
      } else if (s.k === "classDecl" || s.k === "enum") {
        if (!declIndex.has(s.name)) declIndex.set(s.name, i);
      }
    });
    const forward = new Set<string>();
    stmts.forEach((s, i) => {
      const refs = new Set<string>();
      const walk = (node: unknown): void => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) { node.forEach(walk); return; }
        const n = node as Record<string, unknown>;
        if (n.k === "fn" || n.k === "class") {
          collectNames(node, refs);
          return;
        }
        for (const v of Object.values(n)) walk(v);
      };
      walk(s);
      for (const n of refs) {
        const at = declIndex.get(n);
        if (at !== undefined && at > i && !scope.locals.has(n))
          forward.add(n);
      }
    });
    for (const n of [...forward].sort()) {
      if (scope.locals.has(n)) continue;
      (scope.cells ??= new Set()).add(n);
      scope.locals.add(n);
      (scope.hoistedVars ??= new Set()).add(n);
      prebind += `let mut ${identLocal(n)} = Value::cell(Value::Undefined);\n`;
    }
  }
  return prebind + stmts.map((s) => emitStmt(env, scope, s)).filter(Boolean).join("\n");
}

/** TS namespace body -> statements populating the namespace object
 *  at `target` (a Rust expr evaluating to the object). Exported
 *  members become object members; exported bindings that are
 *  assigned inside the body are shared cells exposed through
 *  getter/setter pairs, so Ns.x stays a live binding. */
export function emitNamespaceBody(env: EmitEnv, scope: Scope, name: string,
                                  body: Stmt[], target: string): string {
  const exported: { local: string; exported: string }[] = [];
  for (const s of body)
    if (s.k === "export" && !s.from)
      for (const n of s.names)
        if (n.local !== "*") exported.push(n);
  const assigned = assignedNames(body);
  const live = exported.filter((n) => assigned.has(n.local))
    .map((n) => n.local);
  const inner = childScope(scope);
  inner.predeclared = undefined;
  inner.locals.add(name);
  inner.cells = new Set([...(inner.cells ?? []),
    ...analyzeCellsStmts(body)]);
  inner.hoistedVars ??= new Set();
  for (const n of live) {
    inner.locals.add(n); inner.cells.add(n); inner.hoistedVars.add(n);
  }
  const prelude = target === identLocal(name) ? ""
    : `let mut ${identLocal(name)} = ${target}.clone();`;
  const prebind = live.map((n) =>
    `let mut ${identLocal(n)} = Value::cell(Value::Undefined);`).join("\n");
  const code = emitStmts(env, inner, body);
  const sets = exported.map((n) => {
    if (live.includes(n.local)) {
      const id = identLocal(n.local);
      return `${target}.set(${rustStr("__get_" + n.exported)}, ` +
        `{ let mut ${id} = ${id}.clone(); Value::func(move |__a: &[Value]| ${id}.get("__cell")) });\n` +
        `${target}.set(${rustStr("__set_" + n.exported)}, ` +
        `{ let mut ${id} = ${id}.clone(); Value::func(move |__a: &[Value]| ${id}.set("__cell", rt::arg(__a, 0))) });`;
    }
    return `${target}.set(${rustStr(n.exported)}, ${emitName(env, inner, n.local)});`;
  }).join("\n");
  return `{ ${prelude}\n${prebind}\n${code}\n${sets} }`;
}

export function emitStmt(env: EmitEnv, scope: Scope, s: Stmt): string {
  switch (s.k) {
    case "empty": return "";
    case "expr": return `let _ = ${emitExpr(env, scope, s.expr)};`;
    case "var":
      return s.decls.map((d) => {
        // Switch CaseBlock binding: pre-bound as a cell at switch
        // entry (shared scope across cases), so the declaration
        // assigns the cell; a bare `var x;` does not reset it, a
        // bare `let x;` initializes it to undefined.
        if (scope.predeclared?.size) {
          const names = [...patternNames(d.pattern)]
            .filter((n) => n !== "_");
          if (names.length &&
              names.every((n) => scope.predeclared!.has(n))) {
            if (!d.init && s.kind === "var") return "";
            return bindPattern(env, scope, d.pattern,
              d.init ? emitExpr(env, scope, d.init)
                : "Value::Undefined", false);
          }
        }
        // Self-recursive binding: const walk = () => walk(). The cell
        // must exist before the initializer closure captures it.
        if (d.pattern.k === "name" && d.init &&
            scope.cells?.has(d.pattern.name) &&
            containsKind(d.init, new Set(["fn"]))) {
          const refs = new Set<string>();
          collectNames(d.init, refs);
          if (refs.has(d.pattern.name)) {
            scope.locals.add(d.pattern.name);
            const id = identLocal(d.pattern.name);
            return `let mut ${id} = Value::cell(Value::Undefined);\n` +
              `${id}.set("__cell", ${emitExpr(env, scope, d.init)});`;
          }
        }
        // Hoisted binding (var, or sibling const captured by an
        // early-referenced fnDecl): assign the prebound cell (a bare
        // `var x;` does not reset it), never shadow with a new let.
        if (scope.hoistedVars?.size &&
            (s.kind === "var" || scope.cells?.has(
              d.pattern.k === "name" ? d.pattern.name : ""))) {
          const names: string[] = [];
          const walkPat = (p: Pattern) => {
            if (p.k === "name") names.push(p.name);
            else if (p.k === "array") { p.items.forEach((i) => i && walkPat(i));
              if (p.rest) names.push(p.rest); }
            else if (p.k === "object") { p.props.forEach((x) => walkPat(x.value));
              if (p.rest) names.push(p.rest); }
            else if (p.k === "default" || p.k === "rest") walkPat(p.pattern);
          };
          walkPat(d.pattern);
          if (names.length && names.every((n) => scope.hoistedVars!.has(n))) {
            if (!d.init) return "";
            return bindPattern(env, scope, d.pattern,
              emitExpr(env, scope, d.init), false);
          }
        }
        return bindPattern(env, scope, d.pattern,
          d.init ? emitExpr(env, scope, d.init) : "Value::Undefined", true);
      }).join("\n");
    case "fnDecl": {
      if (scope.earlyFnAssigned?.has(s.name)) return "";
      // Switch CaseBlock fnDecl is lexical (TDZ until its case
      // executes, unlike a plain block): assign the pre-bound
      // cell when the declaration statement runs.
      if (scope.predeclared?.has(s.name))
        return `${identLocal(s.name)}.set("__cell", ${s.fn.k === "fn"
          ? emitFnExpr(env, scope, s.fn)
          : emitExpr(env, scope, s.fn)});`;
      if (scope.hoistFnCells?.has(s.name) && s.fn.k === "fn") {
        const code = emitFnExpr(env, scope, s.fn);
        return `${identLocal(s.name)}.set("__cell", ${code});`;
      }
      scope.locals.add(s.name);
      if (s.fn.k === "fn") {
        const fnScope: Scope = { locals: new Set(), thisName: scope.thisName,
          fnItems: new Set([...(scope.fnItems ?? []), s.name]) };
        // Hoisted Rust fn item: recursion works, captures do not.
        const names = new Set<string>();
        collectNames(s.fn.body, names);
        collectNames(s.fn.params, names);
        const caps = [...names].filter((n) => scope.locals.has(n) && n !== s.name &&
          !scope.fnItems?.has(n));
        if (caps.length && !names.has(s.name)) {
          // Capturing declaration: a Rust fn item cannot capture
          // (E0434); emit as a closure cloning captures, like fn exprs.
          scope.locals.delete(s.name);
          const code = emitFnExpr(env, scope, s.fn);
          scope.locals.add(s.name);
          return `let mut ${identLocal(s.name)} = ${code};`;
        }
        if (caps.length) {
          // Recursive + capturing: impl fn item takes captures as a
          // hidden slice; wrapper closure (and the self-binding inside
          // impl) clone them. Mutations do not propagate (named loss).
          const nonCellCaps = caps.filter((n) => !scope.cells?.has(n));
          if (nonCellCaps.length)
            loss(env, "T1", "aot/fndecl-capture",
              `recursive function declaration '${s.name}' captures outer locals (${nonCellCaps.join(", ")}) by clone; assignments to them do not propagate`);
          const impl = sanitizeIdent(s.name) + "_impl";
          const capScope: Scope = { locals: new Set([...caps, s.name]),
            thisName: scope.thisName,
            cells: new Set(caps.filter((n) => scope.cells?.has(n))),
            fnItems: new Set([...(scope.fnItems ?? []), s.name]) };
          const binds = caps.map((n, i) =>
            `let mut ${identLocal(n)} = __caps[${i}].clone();`).join(" ");
          const selfBind = `let mut ${identLocal(s.name)} = ` +
            `{ let __caps = __caps.to_vec(); Value::func(move |__a: &[Value]| ${impl}(__a, &__caps)) };`;
          const body = emitFnBody(env, capScope, s.fn);
          const capArgs = caps.map((n) => `${identLocal(n)}.clone()`).join(", ");
          return `fn ${impl}(__args: &[Value], __caps: &[Value]) -> Value { ${binds} ${selfBind} ${body} }\n` +
            `let mut ${identLocal(s.name)} = { let __caps = vec![${capArgs}]; ` +
            `Value::func(move |__a: &[Value]| ${impl}(__a, &__caps)) };`;
        }
        const bind = scope.cells?.has(s.name)
          ? `let mut ${identLocal(s.name)} = Value::cell(Value::func(|__a: &[Value]| ${sanitizeIdent(s.name)}(__a)));`
          : `let mut ${identLocal(s.name)} = Value::func(|__a: &[Value]| ${sanitizeIdent(s.name)}(__a));`;
        return `fn ${sanitizeIdent(s.name)}(__args: &[Value]) -> Value { ${emitFnBody(env, fnScope, s.fn)} }\n${bind}`;
      }
      return `let mut ${identLocal(s.name)} = ${emitExpr(env, scope, s.fn)};`;
    }
    case "classDecl": {
      const prebound = scope.predeclared?.has(s.name) ||
        (scope.hoistedVars?.has(s.name) && scope.cells?.has(s.name));
      scope.locals.add(s.name);
      return prebound
        ? `${identLocal(s.name)}.set("__cell", ${emitExpr(env, scope, s.class)});`
        : `let mut ${identLocal(s.name)} = ${emitExpr(env, scope, s.class)};`;
    }
    case "return": {
      const v = s.value ? emitExpr(env, scope, s.value) : "Value::Undefined";
      if (scope.tryFlow)
        return `{ ${scope.tryFlow.var} = (1, ${v}, None); break '${scope.tryFlow.label}; }`;
      return `return ${v};`;
    }
    case "if": {
      const thenScope = childScope(scope);
      thenScope.predeclared = undefined;
      const then = emitStmts(env, thenScope, s.then);
      const elseScope = childScope(scope);
      elseScope.predeclared = undefined;
      const els = s.else ? emitStmts(env, elseScope, s.else) : "";
      return `if (${emitExpr(env, scope, s.cond)}).truthy() { ${then} }${els ? ` else { ${els} }` : ""}`;
    }
    case "block": {
      const inner = childScope(scope);
      inner.predeclared = undefined;
      return `{ ${emitStmts(env, inner, s.body)} }`;
    }
    case "for": {
      const inner = childScope(scope);
      inner.predeclared = undefined;
      let init = "";
      if (s.init) {
        init = "k" in s.init && ["var", "expr"].includes((s.init as Stmt).k)
          ? emitStmt(env, inner, s.init as Stmt)
          : `let _ = ${emitExpr(env, inner, s.init as Expr)};`;
      }
      const contLabel = `__for${loopSeq++}`;
      const loopLabel = scope.pendingLabel ?? `__loop${loopSeq++}`;
      inner.breakLabel = loopLabel; inner.loopLabel = loopLabel;
      inner.breakDepth = (scope.breakDepth ?? 0) + 1;
      inner.continueDepth = (scope.continueDepth ?? 0) + 1;
      inner.continueLabel = contLabel;
      inner.pendingLabel = undefined;
      const cond = s.cond ? `(${emitExpr(env, inner, s.cond)}).truthy()` : "true";
      const step = s.step ? `let _ = ${emitExpr(env, inner, s.step)};` : "";
      // JS let in a for-init binds per iteration: closures created in
      // iteration k keep k's cell. Shadow cell names declared in init
      // with a fresh cell at body entry; step uses the outer cell.
      let perIter = "";
      if (s.init && "k" in s.init && (s.init as Stmt).k === "var") {
        const names: string[] = [];
        for (const d of (s.init as Extract<Stmt, { k: "var" }>).decls)
          if (d.pattern.k === "name" && inner.cells?.has(d.pattern.name))
            names.push(d.pattern.name);
        perIter = names.map((n) =>
          `let mut ${identLocal(n)} = Value::cell(${identLocal(n)}.get("__cell"));`)
          .join(" ");
      }
      const body = emitStmts(env, inner, s.body);
      return `{ ${init} '${sanitizeMod(loopLabel)}: while ${cond} { '${contLabel}: { ${perIter} ${body} } ${step} } }`;
    }
    case "forOf": {
      const inner = childScope(scope);
      inner.predeclared = undefined;
      inner.breakDepth = (scope.breakDepth ?? 0) + 1;
      inner.continueDepth = (scope.continueDepth ?? 0) + 1;
      inner.continueLabel = undefined; inner.pendingLabel = undefined;
      inner.breakLabel = scope.pendingLabel ?? `__loop${loopSeq++}`; inner.loopLabel = inner.breakLabel;
      const bind = bindForLeft(env, inner, s.left, "__item");
      const lbl = `'${sanitizeMod(inner.breakLabel!)}: `;
      if (s.await) {
        // Async iterator protocol: obtain iterator once, await each
        // next() result, bind value until done; the cleanup guard
        // calls iterator.return() on break/return/throw and is
        // disarmed on natural exhaustion.
        return `{ let __it = rt::async_iterator(&(${emitExpr(env, scope, s.right)})); ` +
          `let mut __guard = rt::iterator_cleanup(&__it); ` +
          `${lbl}loop { let __res = rt::await_value(rt::iterator_next(&__it)); ` +
          `if rt::iterator_done(&__res) { __guard.disarm(); break; } ` +
          `let __item = rt::iterator_value(&__res); ${bind} ` +
          `${emitStmts(env, inner, s.body)} } }`;
      }
      return `${lbl}for __item in (${emitExpr(env, scope, s.right)}).iter_values() { ${bind} ${emitStmts(env, inner, s.body)} }`;
    }
    case "forIn": {
      const inner = childScope(scope);
      inner.predeclared = undefined;
      inner.breakDepth = (scope.breakDepth ?? 0) + 1;
      inner.continueDepth = (scope.continueDepth ?? 0) + 1;
      inner.continueLabel = undefined; inner.pendingLabel = undefined;
      inner.breakLabel = scope.pendingLabel ?? `__loop${loopSeq++}`; inner.loopLabel = inner.breakLabel;
      const bind = bindForLeft(env, inner, s.left, "Value::Str(__key)");
      const lbl = `'${sanitizeMod(inner.breakLabel!)}: `;
      return `${lbl}for __key in (${emitExpr(env, scope, s.right)}).keys() { ${bind} ${emitStmts(env, inner, s.body)} }`;
    }
    case "while": {
      const inner = childScope(scope);
      inner.predeclared = undefined;
      inner.breakDepth = (scope.breakDepth ?? 0) + 1;
      inner.continueDepth = (scope.continueDepth ?? 0) + 1;
      inner.continueLabel = undefined; inner.pendingLabel = undefined;
      inner.breakLabel = scope.pendingLabel ?? `__loop${loopSeq++}`; inner.loopLabel = inner.breakLabel;
      const lbl = `'${sanitizeMod(inner.breakLabel)}: `;
      return `${lbl}while (${emitExpr(env, scope, s.cond)}).truthy() { ${emitStmts(env, inner, s.body)} }`;
    }
    case "doWhile": {
      const inner = childScope(scope);
      inner.predeclared = undefined;
      inner.breakDepth = (scope.breakDepth ?? 0) + 1;
      inner.continueDepth = (scope.continueDepth ?? 0) + 1;
      inner.continueLabel = undefined; inner.pendingLabel = undefined;
      inner.breakLabel = scope.pendingLabel ?? `__loop${loopSeq++}`; inner.loopLabel = inner.breakLabel;
      const lbl = `'${sanitizeMod(inner.breakLabel)}: `;
      return `${lbl}loop { ${emitStmts(env, inner, s.body)} if !(${emitExpr(env, scope, s.cond)}).truthy() { break; } }`;
    }
    case "switch": {
      // JS semantics, not an if-chain: evaluate the discriminant
      // once (in the outer scope), instantiate the CaseBlock's
      // shared lexical scope (every direct declaration in any case
      // pre-bound as a cell), then
      // evaluate case tests in source order until the first strict
      // match -- a default in the middle does not stop test
      // evaluation, it is only remembered as the entry point when
      // nothing matches. Bodies then execute from the entry index
      // in order, falling through until break/return/continue.
      // Unlabeled break targets the switch loop; continue keeps
      // the enclosing loop's label/continueLabel from the outer
      // scope (the switch does not replace them).
      const id = loopSeq++;
      const discCode = emitExpr(env, scope, s.disc);
      const switchScope = childScope(scope);
      switchScope.breakDepth = (scope.breakDepth ?? 0) + 1;
      switchScope.breakLabel = `__switch${id}`;
      switchScope.pendingLabel = undefined;
      const declared = new Set<string>();
      for (const c of s.cases) for (const stmt of c.body) {
        if (stmt.k === "var") {
          for (const d of stmt.decls)
            for (const n of patternNames(d.pattern))
              // A `var` already bound in the enclosing function
              // (hoisted/param/capture) is that binding, not a
              // CaseBlock lexical: do not shadow it with a cell,
              // so its value persists after the switch.
              if (n !== "_" && (stmt.kind !== "var" ||
                  (!scope.locals.has(n) &&
                   !scope.hoistedVars?.has(n))))
                declared.add(n);
        } else if (stmt.k === "fnDecl") {
          declared.add(stmt.name);
        } else if (stmt.k === "classDecl" || stmt.k === "enum") {
          declared.add(stmt.name);
        }
      }
      switchScope.predeclared = declared;
      switchScope.cells ??= new Set();
      for (const n of declared) {
        switchScope.cells.add(n);
        switchScope.locals.add(n);
      }
      const prebind = [...declared].map((n) =>
        `let mut ${identLocal(n)} = Value::cell(Value::Undefined);`)
        .join("\n");
      const defaultIdx = s.cases.findIndex((c) => !c.test);
      const tests = s.cases.map((c, i) => c.test
        ? `if __start${id} < 0 && __disc${id}.strict_eq(&(${emitExpr(env, switchScope, c.test)})) { __start${id} = ${i}; }`
        : "").filter(Boolean).join("\n");
      const bodies = s.cases.map((c, i) => {
        const body = c.body.map((stmt) => emitStmt(env, switchScope, stmt))
          .filter(Boolean).join("\n");
        return body ? `if __start${id} <= ${i} { ${body} }` : "";
      }).filter(Boolean).join("\n");
      return `{ let __disc${id} = ${discCode}; ${prebind} ` +
        `let mut __start${id}: i64 = -1; ${tests} ` +
        `if __start${id} < 0 { __start${id} = ${defaultIdx >= 0 ? defaultIdx : s.cases.length}; } ` +
        `'${switchScope.breakLabel}: loop { ${bodies} break; } }`;
    }
    case "try": {
      const id = ++trySeq;
      const label = `__try${id}`, flowVar = `__flow${id}`;
      const bodyScope = childScope(scope);
      bodyScope.tryFlow = { label, var: flowVar };
      bodyScope.predeclared = undefined;
      bodyScope.breakDepth = 0; bodyScope.continueDepth = 0;
      bodyScope.labels = new Set(); bodyScope.continueLabel = undefined;
      bodyScope.pendingLabel = undefined;
      const body = emitStmts(env, bodyScope, s.body);
      const finallyScope = childScope(scope);
      finallyScope.predeclared = undefined;
      const finallyBody = s.finallyBody
        ? emitStmts(env, finallyScope, s.finallyBody) : "";
      const catchScope = childScope(scope);
      catchScope.tryFlow = { label, var: flowVar };
      catchScope.predeclared = undefined;
      catchScope.breakDepth = 0; catchScope.continueDepth = 0;
      catchScope.labels = new Set(); catchScope.continueLabel = undefined;
      catchScope.pendingLabel = undefined;
      const bind = s.catchParam
        ? bindPattern(env, catchScope, s.catchParam, "__err", true) : "";
      const catchCode = s.catchBody
        ? emitStmts(env, catchScope, s.catchBody) : "";
      // Re-emit captured flow after catch/finally. If this try is itself
      // inside a try, the flow propagates into the outer capture.
      const flow = crossingFlow([s.body, s.catchBody ?? []]);
      const arms: string[] = [];
      if (flow.ret) arms.push(`1 => return ${flowVar}.1`);
      if (flow.brk && (scope.breakDepth ?? 0) > 0)
        arms.push(scope.breakLabel ? `2 => break '${sanitizeMod(scope.breakLabel)}` : "2 => break");
      if (flow.cont && ((scope.continueDepth ?? 0) > 0 || scope.continueLabel))
        arms.push(scope.continueLabel
          ? `3 => break '${scope.continueLabel}`
          : scope.loopLabel ? `3 => continue '${sanitizeMod(scope.loopLabel)}`
          : "3 => continue");
      const reemit = scope.tryFlow
        ? `if ${flowVar}.0 != 0 { ${scope.tryFlow.var} = ${flowVar}; ` +
          `break '${scope.tryFlow.label}; }`
        : arms.length
          ? `match ${flowVar}.0 { ${arms.join(", ")}, _ => {} }` : "";
      return `{ let mut ${flowVar}: (u8, Value, Option<String>) = ` +
        `(0, Value::Undefined, None); ` +
        `let __r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| { ` +
        `'${label}: { ${body} } })); ` +
        (s.catchBody
          ? `if let Err(__panic) = __r { let __err = rt::take_thrown().unwrap_or_else(|| Value::object(vec![("message".to_string(), Value::str(format!("{:?}", __panic.downcast_ref::<&str>().map(|x| x.to_string()).unwrap_or_else(|| "thrown value".to_string()))))])); '${label}: { ${bind} ${catchCode} } } `
          : `if let Err(__panic) = __r { std::panic::resume_unwind(__panic); } `) +
        `${finallyBody} ${reemit} }`;
    }
    case "throw":
      return `rt::throw_value(${emitExpr(env, scope, s.value)});`;
    case "break": {
      if (s.label && scope.labels?.has(s.label))
        return `break '${sanitizeMod(s.label)};`;
      if (scope.tryFlow && (s.label || (scope.breakDepth ?? 0) === 0)) {
        if (s.label)
          loss(env, "T1", "aot/try-labelled-break",
            `labelled break '${s.label}' crosses try; re-emitted as break of innermost loop`);
        return `{ ${scope.tryFlow.var} = (2, Value::Undefined, ` +
          `${s.label ? `Some(${rustStr(s.label)}.to_string())` : "None"}); ` +
          `break '${scope.tryFlow.label}; }`;
      }
      if (s.label) return `break '${sanitizeMod(s.label)};`;
      return scope.breakLabel ? `break '${sanitizeMod(scope.breakLabel)};` : "break;";
    }
    case "continue": {
      // Labelled continue to a C-style for still runs its step:
      // break the labelled body block, do not continue the loop.
      if (s.label && s.label === scope.loopLabel &&
          scope.continueLabel && !scope.tryFlow)
        return `break '${scope.continueLabel};`;
      if (s.label && scope.labels?.has(s.label))
        return `continue '${sanitizeMod(s.label)};`;
      if (scope.tryFlow && (s.label || (scope.continueDepth ?? 0) === 0)) {
        if (s.label)
          loss(env, "T1", "aot/try-labelled-continue",
            `labelled continue '${s.label}' crosses try; re-emitted as continue of innermost loop`);
        return `{ ${scope.tryFlow.var} = (3, Value::Undefined, ` +
          `${s.label ? `Some(${rustStr(s.label)}.to_string())` : "None"}); ` +
          `break '${scope.tryFlow.label}; }`;
      }
      if (!s.label && scope.continueLabel)
        return `break '${scope.continueLabel};`;
      if (s.label) return `continue '${sanitizeMod(s.label)};`;
      return scope.loopLabel && (scope.continueDepth ?? 0) > 0
        ? `continue '${sanitizeMod(scope.loopLabel)};` : "continue;";
    }
    case "label": {
      const inner = childScope(scope);
      (inner.labels ??= new Set()).add(s.name);
      const single = s.body.length === 1 ? s.body[0]! : null;
      if (single && ["for", "forOf", "forIn", "while", "doWhile"].includes(single.k)) {
        inner.pendingLabel = s.name;
        return emitStmt(env, inner, single);
      }
      return `'${sanitizeMod(s.name)}: { ${emitStmts(env, inner, s.body)} }`;
    }
    case "enum": {
      scope.locals.add(s.name);
      let next = 0;
      const pairs = s.members.map((m) => {
        let v: string;
        if (m.value) {
          v = emitExpr(env, scope, m.value);
          if (m.value.k === "lit" && typeof m.value.value === "number")
            next = m.value.value + 1;
        } else {
          v = `Value::Num(${next.toFixed(1)})`; next++;
        }
        return `(${rustStr(m.name)}.to_string(), ${v})`;
      });
      return scope.predeclared?.has(s.name) ||
          (scope.hoistedVars?.has(s.name) && scope.cells?.has(s.name))
        ? `${identLocal(s.name)}.set("__cell", Value::object(vec![${pairs.join(", ")}]));`
        : `let mut ${identLocal(s.name)} = Value::object(vec![${pairs.join(", ")}]);`;
    }
    case "namespace": {
      // Addressable namespace object; repeated declarations merge
      // into the same object (TS declaration merging).
      const id = identLocal(s.name);
      const cell = scope.cells?.has(s.name);
      const target = cell ? `${id}.get("__cell")` : id;
      let decl: string;
      if (scope.predeclared?.has(s.name)) {
        decl = `${id}.set("__cell", Value::object(vec![]));`;
      } else if (scope.locals.has(s.name)) {
        decl = `if !matches!(${target}, Value::Object(_)) { ` +
          (cell ? `${id}.set("__cell", Value::object(vec![]));`
            : `${id} = Value::object(vec![]);`) + " }";
      } else {
        scope.locals.add(s.name);
        decl = cell
          ? `let mut ${id} = Value::cell(Value::object(vec![]));`
          : `let mut ${id} = Value::object(vec![]);`;
      }
      return `${decl}\n${emitNamespaceBody(env, scope, s.name, s.body, target)}`;
    }
    case "export":
      return "";
    case "unsupported":
      loss(env, "T2", `aot/${s.construct}`,
        `unsupported statement not emitted: ${s.source.slice(0, 120)}`, false);
      return "";
  }
}

function bindForLeft(env: EmitEnv, scope: Scope,
                     left: Stmt | Pattern | Expr, valueCode: string): string {
  if ("k" in left && left.k === "var") {
    const d = (left as Extract<Stmt, { k: "var" }>).decls[0];
    return d ? bindPattern(env, scope, d.pattern, valueCode, true) : "";
  }
  if ("k" in left && ["name", "object", "array", "default", "rest", "member", "index"]
      .includes((left as Pattern).k) && !("object" in left && (left as Expr).k === "member")) {
    return bindPattern(env, scope, left as Pattern, valueCode, false);
  }
  return emitAssignTarget(env, scope, left as Expr, valueCode);
}

/** Typed wrapper for an exported function with simple annotations. */
export function emitTypedWrapper(env: EmitEnv, name: string,
                                 params: Param[], retTy?: string): string | null {
  const typedParams: { name: string; rust: string; toValue: (e: string) => string }[] = [];
  for (const p of params) {
    if (p.pattern.k !== "name") return null;
    const t = rustType(p.pattern.ty ?? p.ty);
    if (!t) return null;
    typedParams.push({ name: identLocal(p.pattern.name), rust: t.rust, toValue: t.toValue });
  }
  const ret = retTy ? rustType(retTy) : null;
  if (retTy && !ret) return null;
  const args = typedParams.map((p) => p.toValue(p.name)).join(", ");
  const call = `${sanitizeIdent(name)}(&[${args}])`;
  const sig = typedParams.map((p) => `${p.name}: ${p.rust}`).join(", ");
  return `pub fn ${sanitizeIdent(name)}_typed(${sig})${ret ? ` -> ${ret.rust}` : ""} { ${ret ? ret.fromValue(call) : `let _ = ${call};`} }`;
}

/** Simple interface -> Rust struct. Null when not simple. */
export function emitInterface(name: string, text: string): string | null {
  const m = text.match(/interface\s+\w+(?:<[^>]*>)?\s*(?:extends[^{]*)?\{([\s\S]*)\}\s*$/);
  if (!m || /extends/.test(text)) return null;
  const fields: string[] = [];
  for (const raw of m[1]!.split(/[;\n]/)) {
    const line = raw.trim();
    if (!line || line.startsWith("//")) continue;
    const fm = line.match(/^(?:readonly\s+)?([A-Za-z_$][\w$]*)(\?)?\s*:\s*(.+)$/);
    if (!fm) return null;
    const t = rustType(fm[3]!.trim());
    if (!t) return null;
    fields.push(`pub ${sanitizeIdent(fm[1]!)}: ${fm[2] ? `std::option::Option<${t.rust}>` : t.rust}`);
  }
  if (!fields.length) return null;
  // User interfaces named Vec/Option/String/... shadow std prelude.
  const structName = /^(Vec|Option|String|Box|Result|Some|None|Ok|Err)$/
    .test(name) ? name + "Interface" : sanitizeIdent(name);
  return `#[derive(Clone, Debug)]\npub struct ${structName} { ${fields.join(", ")} }`;
}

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
} from "../ir";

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
};

export type EmitEnv = {
  file: string;
  imports: Map<string, ImportRef>;
  /** top-level names in this module */
  moduleNames: Map<string, ExportKind>;
  losses: Loss[];
  seenLoss: Set<string>;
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
  if (RUST_KEYWORDS.has(s)) s = "r#" + s;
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

export function rustStr(s: string): string {
  return JSON.stringify(s)
    .replace(/\\u([0-9a-fA-F]{4})/g, "\\u{$1}")
    .replace(/\\b/g, "\\u{8}")
    .replace(/\\f/g, "\\u{c}");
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
  "Audio", "HTMLElement", "Element", "Node", "atob", "btoa", "crypto"]);

export type Scope = { locals: Set<string>; thisName?: string; fnItems?: Set<string> };

export function childScope(scope: Scope): Scope {
  return { locals: new Set(scope.locals), thisName: scope.thisName, fnItems: scope.fnItems };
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
    bigint: { rust: "i64", from: ".to_num() as i64" },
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
  if (t === "number" || t === "bigint") return { type: "number" };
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

function collectNames(node: unknown, out: Set<string>) {
  if (!node || typeof node !== "object") return;
  const n = node as Record<string, unknown>;
  if (n.k === "name" && typeof n.name === "string") out.add(n.name);
  for (const v of Object.values(n)) {
    if (Array.isArray(v)) v.forEach((x) => collectNames(x, out));
    else if (v && typeof v === "object") collectNames(v, out);
  }
}

function containsKind(node: unknown, kinds: Set<string>): boolean {
  if (!node || typeof node !== "object") return false;
  const n = node as Record<string, unknown>;
  if (typeof n.k === "string" && kinds.has(n.k)) return true;
  return Object.values(n).some((v) => Array.isArray(v)
    ? v.some((x) => containsKind(x, kinds)) : containsKind(v, kinds));
}

/** Resolve a bare name reference to Rust code producing a Value. */
export function emitName(env: EmitEnv, scope: Scope, name: string): string {
  if (scope.fnItems?.has(name) && !scope.locals.has(name))
    return `Value::func(|__a: &[Value]| ${sanitizeIdent(name)}(__a))`;
  if (scope.locals.has(name)) return `${identLocal(name)}.clone()`;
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
    case "fn": case "class":
      return `Value::func(|__a: &[Value]| ${id}(__a))`;
    case "mutex":
      return `${id}.lock().unwrap().clone()`;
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
    case "fn": case "class":
      return `Value::func(|__a: &[Value]| ${imp.path}::${member}(__a))`;
    case "mutex":
      return `${imp.path}::${member}.lock().unwrap().clone()`;
    case "value":
      return `(*${imp.path}::${member}).clone()`;
    case "namespace":
      loss(env, "T1", "aot/namespace-value",
        `namespace import from '${imp.source}' used as a value; emitted as empty object, member accesses are resolved statically`);
      return "Value::object(vec![])";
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
    if (imp?.kind === "namespace") return `${imp.path}::${sanitizeIdent(callee.name)}`;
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
      loss(env, "T1", "aot/bigint", "bigint literal emitted as f64 number; precision beyond 2^53 lost");
      return `Value::Num(${(Number(e.value) || 0).toFixed(1)})`;
    case "regex":
      loss(env, "T1", "aot/regex",
        "RegExp emitted as pattern object; rt test/exec are literal-substring, not a regex engine");
      return `Value::object(vec![("__regex".to_string(), Value::str(${rustStr(e.pattern)})), ("source".to_string(), Value::str(${rustStr(e.pattern)})), ("flags".to_string(), Value::str(${rustStr(e.flags)}))])`;
    case "name": return emitName(env, scope, e.name);
    case "this":
      return scope.thisName ? `${scope.thisName}.clone()` : "Value::Undefined";
    case "super":
      loss(env, "T1", "aot/super", "super reference outside constructor call emitted as undefined");
      return "Value::Undefined";
    case "member": {
      if (e.object.k === "name" && !scope.locals.has(e.object.name)) {
        const imp = env.imports.get(e.object.name);
        if (imp?.kind === "namespace") {
          return emitImportValue(env, { ...imp, imported: e.name, kind: "fn" });
        }
        if (imp?.kind === "host"
          && (imp.imported === "default" || imp.imported === "*")) {
          // path.join, React.useState, z.string: member of a host
          // namespace/default import resolves through the registry.
          return `rt::host_value(${rustStr(imp.source)}, ${rustStr(e.name)})`;
        }
      }
      return `(${emitExpr(env, scope, e.object)}).get(${rustStr(e.name)})`;
    }
    case "index":
      return `(${emitExpr(env, scope, e.object)}).get_index(&(${emitExpr(env, scope, e.index)}))`;
    case "private":
      return `(${emitExpr(env, scope, e.object)}).get(${rustStr("#" + e.name)})`;
    case "hook": {
      const direct = directCall(env, scope, { k: "name", name: e.name });
      if (direct) return `${direct}(${emitArgs(env, scope, e.args)})`;
      if (scope.locals.has(e.name))
        return `rt::call_value(&${identLocal(e.name)}.clone(), ${emitArgs(env, scope, e.args)})`;
      loss(env, "T1", "aot/hook-host",
        `hook ${e.name} has no Rust function in scope; emitted as rt::hook host obligation`);
      return `rt::hook(${rustStr(e.name)}, ${emitArgs(env, scope, e.args)})`;
    }
    case "call": {
      const direct = directCall(env, scope, e.callee);
      if (direct) return `${direct}(${emitArgs(env, scope, e.args)})`;
      if (e.callee.k === "member") {
        if (e.callee.object.k === "super") {
          loss(env, "T1", "aot/super", "super method call emitted as method call on this");
          return `rt::call_method(&${scope.thisName ?? "Value::Undefined"}.clone(), ${rustStr(e.callee.name)}, ${emitArgs(env, scope, e.args)})`;
        }
        return `rt::call_method(&(${emitExpr(env, scope, e.callee.object)}), ${rustStr(e.callee.name)}, ${emitArgs(env, scope, e.args)})`;
      }
      if (e.callee.k === "super") {
        loss(env, "T1", "aot/super", "super() constructor call not emitted; fields of base class not initialised by it");
        return "Value::Undefined";
      }
      return `rt::call_value(&(${emitExpr(env, scope, e.callee)}), ${emitArgs(env, scope, e.args)})`;
    }
    case "new": {
      if (e.callee.k === "name" && e.callee.name === "Date" && !scope.locals.has("Date")) {
        const init = e.args.length
          ? `(${emitExpr(env, scope, e.args[0]!.expr)}).to_num()` : "rt::now_ms()";
        return `Value::object(vec![("__date_ms".to_string(), Value::Num(${init}))])`;
      }
      if (e.callee.k === "name" && e.callee.name === "Promise" && !scope.locals.has("Promise")) {
        loss(env, "T1", "aot/promise-executor",
          "new Promise(executor) emitted as pending promise; executor not run");
        return "Value::pending()";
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
        case "-": return `Value::Num(-(${inner}).to_num())`;
        case "+": return `Value::Num((${inner}).to_num())`;
        case "~": return `Value::Num((!((${inner}).to_num() as i64)) as f64)`;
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
      const delta = e.op === "++" ? "1.0" : "-1.0";
      const read = emitExpr(env, scope, e.target);
      const write = emitAssignTarget(env, scope, e.target,
        `Value::Num((${read}).to_num() + ${delta})`);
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
      loss(env, "T1", "aot/tagged-template",
        "tagged template emitted as tag(strings, ...values); raw strings not distinguished");
      const strings = e.parts.filter((p) => typeof p === "string") as string[];
      const values = e.parts.filter((p) => typeof p !== "string") as Expr[];
      const args: Arg[] = [
        { expr: { k: "array", items: strings.map((s) => ({ expr: { k: "lit", value: s } as Expr })) } },
        ...values.map((v) => ({ expr: v })),
      ];
      return `rt::call_value(&(${emitExpr(env, scope, e.tag)}), ${emitArgs(env, scope, args)})`;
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
      const parts: string[] = [];
      for (const p of e.props) {
        if ("spread" in p) {
          parts.push(`{ let __src = ${emitExpr(env, scope, p.spread)}; for __k in __src.keys() { __pairs.push((__k.clone(), __src.get(&__k))); } }`);
        } else if (p.computed) {
          parts.push(`__pairs.push(((${emitExpr(env, scope, p.computed)}).to_string_js(), ${emitExpr(env, scope, p.value)}));`);
        } else {
          if (p.kind !== "init")
            loss(env, "T1", "aot/accessor",
              `object ${p.kind}ter '${p.key}' stored as function value; not invoked on access`);
          parts.push(`__pairs.push((${rustStr(p.key)}.to_string(), ${emitExpr(env, scope, p.value)}));`);
        }
      }
      return `{ let mut __pairs: Vec<(String, Value)> = Vec::new(); ${parts.join(" ")} Value::object(__pairs) }`;
    }
    case "fn": return emitFnExpr(env, scope, e);
    case "class": return emitClassExpr(env, scope, e);
    case "jsx": return emitJsx(env, scope, e);
    case "jsxText": return `Value::str(${rustStr(e.text)})`;
    case "await":
      loss(env, "T1", "aot/await",
        "await emitted as rt::await_value: resolved promises unwrap, pending host promises yield undefined (no async suspension in emitted sync Rust)");
      return `rt::await_value(${emitExpr(env, scope, e.expr)})`;
    case "yield":
      loss(env, "T1", "aot/generator", "yield emitted as its value; generator protocol not emitted");
      return e.expr ? emitExpr(env, scope, e.expr) : "Value::Undefined";
    case "seq":
      return `{ ${e.exprs.map((x) => `let _ = ${emitExpr(env, scope, x)};`).join(" ")} ${e.exprs.length ? emitExpr(env, scope, e.exprs[e.exprs.length - 1]!) : "Value::Undefined"} }`;
    case "import":
      loss(env, "T1", "aot/dynamic-import",
        "dynamic import() emitted as pending promise; module loading is a host obligation");
      return "Value::pending()";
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
      loss(env, "T1", "aot/instanceof",
        "instanceof emitted as false; emitted classes have no prototype chain to test");
      return `{ let _ = ${l()}; let _ = ${r()}; Value::Bool(false) }`;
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
    if (scope.locals.has(name)) return `${identLocal(name)} = ${valueCode};`;
    const kind = env.moduleNames.get(name);
    if (kind === "mutex") return `*${sanitizeIdent(name)}.lock().unwrap() = ${valueCode};`;
    if (kind) {
      loss(env, "T1", "aot/assign-const", `assignment to module-level '${name}' not emitted (const/fn)`);
      return `let _ = ${valueCode};`;
    }
    loss(env, "T1", "aot/assign-undeclared",
      `assignment to undeclared '${name}' emitted as local declaration`);
    scope.locals.add(name);
    return `let mut ${identLocal(name)} = ${valueCode};`;
  }
  const t = target as Expr;
  if (t.k === "member")
    return `(${emitExpr(env, scope, t.object)}).set(${rustStr(t.name)}, ${valueCode});`;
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

/** Bind a pattern to a value expression. decl=true introduces `let mut`. */
export function bindPattern(env: EmitEnv, scope: Scope, pat: Pattern,
                            valueCode: string, decl: boolean): string {
  switch (pat.k) {
    case "name": {
      if (pat.name === "_") return `let _ = ${valueCode};`;
      const id = identLocal(pat.name);
      if (decl || !scope.locals.has(pat.name)) {
        scope.locals.add(pat.name);
        return `let mut ${id} = ${valueCode};`;
      }
      return `${id} = ${valueCode};`;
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
      const lines = [`let __arr = (${valueCode}).iter_values();`];
      pat.items.forEach((item, i) => {
        if (item) lines.push(bindPattern(env, scope, item,
          `__arr.get(${i}).cloned().unwrap_or(Value::Undefined)`, decl));
      });
      if (pat.rest) lines.push(bindPattern(env, scope, { k: "name", name: pat.rest },
        `Value::array(__arr.iter().skip(${pat.items.length}).cloned().collect())`, decl));
      return lines.join("\n");
    }
    case "object": {
      const lines = [`let __obj = ${valueCode};`];
      const taken: string[] = [];
      for (const p of pat.props) {
        const key = p.computed
          ? `(${emitExpr(env, scope, p.computed)}).to_string_js()` : rustStr(p.key);
        if (!p.computed) taken.push(p.key);
        lines.push(bindPattern(env, scope, p.value,
          p.computed ? `__obj.get(&${key})` : `__obj.get(${key})`, decl));
      }
      if (pat.rest) {
        lines.push(bindPattern(env, scope, { k: "name", name: pat.rest },
          `Value::object(__obj.keys().into_iter().filter(|k| ![${taken.map(rustStr).join(", ")}].contains(&k.as_str())).map(|k| { let v = __obj.get(&k); (k, v) }).collect())`, decl));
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
  const prologue = paramPrologue(env, inner, fn.params);
  let body: string;
  if (fn.exprBody) {
    body = `return ${emitExpr(env, inner, fn.exprBody)};`;
  } else {
    body = emitStmts(env, inner, fn.body);
  }
  const result = `${prologue}\n${body}\nValue::Undefined`;
  if (fn.async) {
    loss(env, "T1", "aot/async",
      "async function emitted as sync Rust returning resolved rt promise; awaits inside do not suspend");
    return `Value::promise({ ${result} })`;
  }
  if (fn.generator)
    loss(env, "T1", "aot/generator", "generator function emitted as plain function; yield protocol not emitted");
  return result;
}

export function emitFnExpr(env: EmitEnv, scope: Scope, e: Extract<Expr, { k: "fn" }>): string {
  const names = new Set<string>();
  collectNames(e.body, names);
  if (e.exprBody) collectNames(e.exprBody, names);
  const captures = [...names].filter((n) => scope.locals.has(n));
  const mutated = captures.filter((n) =>
    containsKind(e.body, new Set(["assign", "update"])));
  if (mutated.length)
    loss(env, "T1", "aot/capture-mutation",
      `closure captures ${mutated.join(", ")} by clone; assignments to captured variables do not propagate to the outer scope`);
  const captureCode = captures.map((n) =>
    `let mut ${identLocal(n)} = ${identLocal(n)}.clone();`).join(" ") +
    (scope.thisName && (containsKind(e.body, new Set(["this"])) || containsKind(e.exprBody, new Set(["this"])))
      ? ` let ${scope.thisName} = ${scope.thisName}.clone();` : "");
  const innerScope: Scope = { locals: new Set(captures), thisName: scope.thisName };
  const body = emitFnBody(env, innerScope, e);
  return `{ ${captureCode} Value::func(move |__args: &[Value]| -> Value { ${body} }) }`;
}

export function emitClassExpr(env: EmitEnv, scope: Scope,
                              e: Extract<Expr, { k: "class" }>): string {
  const ctor = e.members.find((m) => m.kind === "method" && m.name === "constructor");
  const fields = e.members.filter((m) => m.kind === "field" && !m.static);
  const methods = e.members.filter((m) =>
    (m.kind === "method" || m.kind === "get" || m.kind === "set") &&
    m.name !== "constructor" && !m.static);
  const statics = e.members.filter((m) => m.static);
  if (statics.length)
    loss(env, "T1", "aot/class-statics",
      `class ${e.name ?? "(anonymous)"} static members (${statics.map((s) => s.name).join(", ")}) not emitted on the constructor value`);
  if (e.decorators.length)
    loss(env, "T1", "aot/decorators", "class decorators not emitted");
  const inner: Scope = { locals: new Set(scope.locals), thisName: "__this" };
  const lines: string[] = [];
  if (e.super) {
    lines.push(`let __this = { let __base = rt::construct(&(${emitExpr(env, scope, e.super)}), __args); match __base { Value::Object(_) => __base, _ => Value::object(vec![]) } };`);
  } else {
    lines.push("let __this = Value::object(vec![]);");
  }
  for (const f of fields) {
    const key = f.private ? "#" + f.name : f.name;
    lines.push(`__this.set(${rustStr(key)}, ${f.value ? emitExpr(env, inner, f.value) : "Value::Undefined"});`);
  }
  for (const m of methods) {
    if (m.kind !== "method")
      loss(env, "T1", "aot/accessor",
        `class ${m.kind}ter '${m.name}' stored as function value; not invoked on access`);
    if (m.value?.k === "fn") {
      const methodScope: Scope = { locals: new Set(), thisName: "__this" };
      lines.push(`{ let __this2 = __this.clone(); __this.set(${rustStr(m.private ? "#" + m.name : m.name)}, { let __this = __this2; Value::func(move |__args: &[Value]| -> Value { ${emitFnBody(env, methodScope, m.value)} }) }); }`);
    }
  }
  if (ctor?.value?.k === "fn") {
    lines.push(emitFnBody(env, inner, ctor.value).replace(/\nValue::Undefined$/, ""));
  }
  lines.push("__this");
  const names = new Set<string>();
  collectNames(e.members, names);
  const captures = [...names].filter((n) => scope.locals.has(n));
  const captureCode = captures.map((n) =>
    `let mut ${identLocal(n)} = ${identLocal(n)}.clone();`).join(" ") +
    (scope.thisName && (containsKind(e.body, new Set(["this"])) || containsKind(e.exprBody, new Set(["this"])))
      ? ` let ${scope.thisName} = ${scope.thisName}.clone();` : "");
  return `{ ${captureCode} Value::func(move |__args: &[Value]| -> Value { ${lines.join("\n")} }) }`;
}

export function emitJsx(env: EmitEnv, scope: Scope, e: Extract<Expr, { k: "jsx" }>): string {
  const tag = typeof e.tag === "string"
    ? `Value::str(${rustStr(e.tag)})` : emitExpr(env, scope, e.tag);
  const attrParts: string[] = [];
  for (const a of e.attrs) {
    if ("spread" in a) {
      attrParts.push(`{ let __src = ${emitExpr(env, scope, a.spread)}; for __k in __src.keys() { __attrs.push((__k.clone(), __src.get(&__k))); } }`);
    } else {
      const v = a.value === true ? "Value::Bool(true)" : emitExpr(env, scope, a.value);
      attrParts.push(`__attrs.push((${rustStr(a.name)}.to_string(), ${v}));`);
    }
  }
  if (e.style && (e.style.decls.length || e.style.variantDecls.length)) {
    const decls = [...e.style.decls.map((d) => [d.property, d.value] as const),
      ...e.style.variantDecls.map((d) => [`${d.variant}:${d.property}`, d.value] as const)];
    attrParts.push(`__attrs.push(("__style".to_string(), Value::object(vec![${decls.map(([k, v]) =>
      `(${rustStr(k)}.to_string(), Value::str(${rustStr(v)}))`).join(", ")}])));`);
  }
  const children = e.children.map((c) => emitExpr(env, scope, c)).join(", ");
  return `rt::jsx(${tag}, { let mut __attrs: Vec<(String, Value)> = Vec::new(); ${attrParts.join(" ")} Value::object(__attrs) }, Value::array(vec![${children}]))`;
}

export function emitStmts(env: EmitEnv, scope: Scope, stmts: Stmt[]): string {
  return stmts.map((s) => emitStmt(env, scope, s)).filter(Boolean).join("\n");
}

export function emitStmt(env: EmitEnv, scope: Scope, s: Stmt): string {
  switch (s.k) {
    case "empty": return "";
    case "expr": return `let _ = ${emitExpr(env, scope, s.expr)};`;
    case "var":
      return s.decls.map((d) => bindPattern(env, scope, d.pattern,
        d.init ? emitExpr(env, scope, d.init) : "Value::Undefined", true)).join("\n");
    case "fnDecl": {
      scope.locals.add(s.name);
      if (s.fn.k === "fn") {
        const fnScope: Scope = { locals: new Set(), thisName: scope.thisName,
          fnItems: new Set([...(scope.fnItems ?? []), s.name]) };
        // Hoisted Rust fn item: recursion works, captures do not.
        const names = new Set<string>();
        collectNames(s.fn.body, names);
        const caps = [...names].filter((n) => scope.locals.has(n) && n !== s.name);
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
          loss(env, "T1", "aot/fndecl-capture",
            `recursive function declaration '${s.name}' captures outer locals (${caps.join(", ")}) by clone; assignments to them do not propagate`);
          const impl = sanitizeIdent(s.name) + "_impl";
          const capScope: Scope = { locals: new Set([...caps, s.name]),
            thisName: scope.thisName };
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
        return `fn ${sanitizeIdent(s.name)}(__args: &[Value]) -> Value { ${emitFnBody(env, fnScope, s.fn)} }\nlet mut ${identLocal(s.name)} = Value::func(|__a: &[Value]| ${sanitizeIdent(s.name)}(__a));`;
      }
      return `let mut ${identLocal(s.name)} = ${emitExpr(env, scope, s.fn)};`;
    }
    case "classDecl":
      scope.locals.add(s.name);
      return `let mut ${identLocal(s.name)} = ${emitExpr(env, scope, s.class)};`;
    case "return":
      return s.value ? `return ${emitExpr(env, scope, s.value)};` : "return Value::Undefined;";
    case "if": {
      const then = emitStmts(env, childScope(scope), s.then);
      const els = s.else ? emitStmts(env, childScope(scope), s.else) : "";
      return `if (${emitExpr(env, scope, s.cond)}).truthy() { ${then} }${els ? ` else { ${els} }` : ""}`;
    }
    case "block":
      return `{ ${emitStmts(env, childScope(scope), s.body)} }`;
    case "for": {
      const inner = childScope(scope);
      let init = "";
      if (s.init) {
        init = "k" in s.init && ["var", "expr"].includes((s.init as Stmt).k)
          ? emitStmt(env, inner, s.init as Stmt)
          : `let _ = ${emitExpr(env, inner, s.init as Expr)};`;
      }
      if (containsKind(s.body, new Set(["continue"])))
        loss(env, "T1", "aot/for-continue",
          "continue in C-style for does not run the step expression in emitted Rust");
      const cond = s.cond ? `(${emitExpr(env, inner, s.cond)}).truthy()` : "true";
      const step = s.step ? `let _ = ${emitExpr(env, inner, s.step)};` : "";
      return `{ ${init} while ${cond} { ${emitStmts(env, inner, s.body)} ${step} } }`;
    }
    case "forOf": {
      const inner = childScope(scope);
      const bind = bindForLeft(env, inner, s.left, "__item");
      if (s.await) loss(env, "T1", "aot/for-await", "for-await emitted as plain for-of over resolved values");
      return `for __item in (${emitExpr(env, scope, s.right)}).iter_values() { ${bind} ${emitStmts(env, inner, s.body)} }`;
    }
    case "forIn": {
      const inner = childScope(scope);
      const bind = bindForLeft(env, inner, s.left, "Value::Str(__key)");
      return `for __key in (${emitExpr(env, scope, s.right)}).keys() { ${bind} ${emitStmts(env, inner, s.body)} }`;
    }
    case "while":
      return `while (${emitExpr(env, scope, s.cond)}).truthy() { ${emitStmts(env, childScope(scope), s.body)} }`;
    case "doWhile":
      return `loop { ${emitStmts(env, childScope(scope), s.body)} if !(${emitExpr(env, scope, s.cond)}).truthy() { break; } }`;
    case "switch": {
      // Group fallthrough-empty cases with the next non-empty body.
      const groups: { tests: (Expr | undefined)[]; body: Stmt[] }[] = [];
      let pending: (Expr | undefined)[] = [];
      for (const c of s.cases) {
        pending.push(c.test);
        if (c.body.length && !(c.body.length === 1 && c.body[0]!.k === "break")) {
          groups.push({ tests: pending, body: c.body.filter((b) => b.k !== "break") });
          pending = [];
        } else if (c.body.length) {
          groups.push({ tests: pending, body: [] });
          pending = [];
        }
      }
      if (pending.length) groups.push({ tests: pending, body: [] });
      if (containsKind(s.cases, new Set(["continue"])))
        loss(env, "T1", "aot/switch-continue", "continue inside switch emitted as break of switch block");
      const arms = groups.map((g) => {
        const cond = g.tests.some((t) => t === undefined)
          ? "true"
          : g.tests.map((t) => `__disc.strict_eq(&(${emitExpr(env, scope, t!)}))`).join(" || ");
        return `if ${cond} { ${emitStmts(env, childScope(scope), g.body)} }`;
      });
      // else-if chain in order; default (true) must be last resort: reorder
      // so explicit cases test first, default arm becomes final else.
      const explicit = groups.map((g, i) => ({ g, arm: arms[i]! }))
        .filter(({ g }) => !g.tests.some((t) => t === undefined));
      const dflt = groups.find((g) => g.tests.some((t) => t === undefined));
      let chain = explicit.map(({ arm }) => arm).join(" else ");
      if (dflt) {
        const body = emitStmts(env, childScope(scope), dflt.body);
        chain = chain ? `${chain} else { ${body} }` : `{ ${body} }`;
      }
      return `{ let __disc = ${emitExpr(env, scope, s.disc)}; loop { ${chain} break; } }`;
    }
    case "try": {
      const hasFlow = containsKind(s.body, new Set(["return", "break", "continue"]));
      const body = emitStmts(env, childScope(scope), s.body);
      const catchBody = s.catchBody
        ? emitStmts(env, childScope(scope), s.catchBody) : "";
      const finallyBody = s.finallyBody
        ? emitStmts(env, childScope(scope), s.finallyBody) : "";
      if (hasFlow || !s.catchBody) {
        if (s.catchBody)
          loss(env, "T1", "aot/try-flow",
            "try body contains return/break/continue; catch not wired in emitted Rust, finally inlined after body");
        return `{ ${body} ${finallyBody} }`;
      }
      const catchScope = childScope(scope);
      const bind = s.catchParam
        ? bindPattern(env, catchScope, s.catchParam, "__err", true) : "";
      const catchCode = s.catchBody
        ? emitStmts(env, catchScope, s.catchBody) : catchBody;
      return `{ let __r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| { ${body} })); if let Err(__panic) = __r { let __err = Value::object(vec![("message".to_string(), Value::str(format!("{:?}", __panic.downcast_ref::<&str>().map(|s| s.to_string()).unwrap_or_else(|| "thrown value".to_string()))))]); ${bind} ${catchCode} } ${finallyBody} }`;
    }
    case "throw":
      return `panic!("slop throw: {:?}", ${emitExpr(env, scope, s.value)});`;
    case "break":
      return s.label ? `break '${sanitizeMod(s.label)};` : "break;";
    case "continue":
      return s.label ? `continue '${sanitizeMod(s.label)};` : "continue;";
    case "label":
      return `'${sanitizeMod(s.name)}: loop { ${emitStmts(env, childScope(scope), s.body)} break; }`;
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
      return `let mut ${identLocal(s.name)} = Value::object(vec![${pairs.join(", ")}]);`;
    }
    case "namespace":
      loss(env, "T1", "aot/namespace",
        `namespace '${s.name}' body emitted inline; exported members not addressable as ${s.name}.x`);
      return `{ ${emitStmts(env, childScope(scope), s.body)} }`;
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

// Per-module index extraction for Workflow 1: exports, declaration kinds,
// imports and function signatures. Shared by the driver (main thread) and
// the index worker pool so the whole tree indexes in parallel.
import type { Module, Param } from "../ir";
import type { ExportKind } from "./emit";

export type ModuleInfo = {
  id: string;
  exports: Map<string, { kind: ExportKind; local: string; from?: string;
    fromResolved?: string | null }>;
  declKinds: Map<string, ExportKind>;
  /** type-only declaration names (interface/alias): erased, no Rust item */
  typeNames: Set<string>;
  imports: Module["imports"];
  /** literal dynamic import() specifiers (crate-graph edges) */
  dynamicImports: string[];
  functions: { name: string; params: Param[]; retTy?: string; exported: boolean }[];
};

export function collectPatternNames(
  pat: { k: string; [k: string]: unknown }, out: string[],
) {
  if (pat.k === "name") out.push(pat.name as string);
  else if (pat.k === "object") {
    for (const p of pat.props as { value: never }[]) collectPatternNames(p.value, out);
    if (pat.rest) out.push(pat.rest as string);
  } else if (pat.k === "array") {
    for (const i of pat.items as never[]) if (i) collectPatternNames(i, out);
    if (pat.rest) out.push(pat.rest as string);
  } else if (pat.k === "default" || pat.k === "rest") {
    collectPatternNames(pat.pattern as never, out);
  }
}

export function declKindsOf(mod: Module): Map<string, ExportKind> {
  const kinds = new Map<string, ExportKind>();
  for (const s of mod.body) {
    if (s.k === "fnDecl") kinds.set(s.name, "fn");
    else if (s.k === "classDecl") kinds.set(s.name, "class");
    else if (s.k === "enum") kinds.set(s.name, "value");
    else if (s.k === "var") {
      for (const d of s.decls) {
        const names: string[] = [];
        collectPatternNames(d.pattern as never, names);
        for (const n of names) kinds.set(n, s.kind === "const" ? "value" : "mutex");
      }
    } else if (s.k === "export" && s.default) {
      kinds.set("__default", s.default.k === "fn" ? "fn"
        : s.default.k === "class" ? "class" : "value");
    }
  }
  return kinds;
}

export function moduleInfoOf(mod: Module): ModuleInfo {
  const declKinds = declKindsOf(mod);
  const exports = new Map<string, ModuleInfo["exports"] extends Map<string, infer V> ? V : never>();
  for (const e of mod.exports) {
    const local = e.local === "default" ? "__default" : e.local;
    // Multiple `export * from ...` must not overwrite each other.
    const key = e.exported === "*" ? `*:${e.from ?? ""}` : e.exported;
    exports.set(key, { kind: declKinds.get(local) ?? "value", local, from: e.from,
      fromResolved: e.fromResolved });
  }
  if (declKinds.has("__default") && !exports.has("default"))
    exports.set("default", { kind: declKinds.get("__default")!, local: "__default" });
  const exportedLocals = new Set([...exports.values()].map((e) => e.local));
  const functions: ModuleInfo["functions"] = [];
  for (const s of mod.body) {
    if (s.k === "fnDecl" && s.fn.k === "fn") {
      functions.push({ name: s.name, params: s.fn.params, retTy: s.fn.retTy,
        exported: exportedLocals.has(s.name) });
    } else if (s.k === "var") {
      for (const d of s.decls) {
        if (d.pattern.k === "name" && d.init?.k === "fn") {
          functions.push({ name: d.pattern.name, params: d.init.params,
            retTy: d.init.retTy, exported: exportedLocals.has(d.pattern.name) });
        }
      }
    }
  }
  const dynamicImports = new Set<string>();
  const walk = (v: unknown): void => {
    if (!v || typeof v !== "object") return;
    const o = v as { k?: string; source?: { k?: string; value?: unknown;
      parts?: unknown[] } };
    if (o.k === "import" && o.source) {
      if (o.source.k === "lit" && typeof o.source.value === "string")
        dynamicImports.add(o.source.value);
      else if (o.source.k === "template"
          && o.source.parts?.every((x) => typeof x === "string"))
        dynamicImports.add((o.source.parts as string[]).join(""));
    }
    for (const x of Object.values(v)) walk(x);
  };
  walk(mod.body);
  return { id: mod.id, exports, declKinds,
    typeNames: new Set(mod.types.map((t) => t.name)),
    imports: mod.imports, dynamicImports: [...dynamicImports].sort(),
    functions };
}

/** JSON-safe form for worker postMessage. */
export function serializeInfo(info: ModuleInfo) {
  return {
    id: info.id,
    exports: [...info.exports],
    declKinds: [...info.declKinds],
    typeNames: [...info.typeNames],
    imports: info.imports,
    dynamicImports: info.dynamicImports,
    functions: info.functions,
  };
}
export function deserializeInfo(raw: ReturnType<typeof serializeInfo>): ModuleInfo {
  return {
    id: raw.id,
    exports: new Map(raw.exports),
    declKinds: new Map(raw.declKinds),
    typeNames: new Set(raw.typeNames),
    imports: raw.imports,
    dynamicImports: raw.dynamicImports ?? [],
    functions: raw.functions,
  };
}

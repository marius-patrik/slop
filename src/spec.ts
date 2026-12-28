// Spec-driven presets: a new C-like language as DATA, no code.
// presetFromSpec({ name:"Kotlin", fn:"fun", let:"val", var:"var", ... })
// Lift = keyword-normalise to TypeScript shape, reuse TS lift (T1 reported).
// Emit = template over IR. Full hand preset later replaces it, same id.
import type { Expr, Module, Type } from "./ir";
import { Losses } from "./loss";
import { definePreset, getPreset, type LanguagePreset, type Semantics } from "./preset";
import { exprStr, indent, stmtsStr, type StmtOpts } from "./emit";
import "./langs/typescript";

export type LanguageSpec = {
  name: string; extensions: string[]; semantics: Semantics;
  fn: string;            // "fun" | "func" | "fn" | "function"
  letConst: string; letVar: string;
  print: string;         // "println" | "Console.WriteLine"
  trueLit: string; falseLit: string; nullLit: string;
  types: Partial<Record<Type["kind"], string>>; // int->"Int" etc; array uses `${of}[]` unless arrayOf set
  arrayOf?: string;      // "List<{of}>" template
  semi?: boolean;
  paramStyle?: "name-type" | "type-name"; // a: Int  vs  Int a
  retArrow?: string;     // ": " | " -> " | " "
};

export function presetFromSpec(spec: LanguageSpec): LanguagePreset {
  const type = (t?: Type): string => {
    if (!t) return spec.types.any ?? "Any";
    if (t.kind === "array") return spec.arrayOf ? spec.arrayOf.replace("{of}", type(t.of)) : `${type(t.of)}[]`;
    if (t.kind === "map") return `Map<${type(t.key)}, ${type(t.value)}>`;
    if (t.kind === "option") return `${type(t.of)}?`;
    if (t.kind === "named") return t.args?.length ? `${t.name}<${t.args.map(type).join(", ")}>` : t.name;
    if (t.kind === "fn") return "Function";
    return spec.types[t.kind] ?? t.kind;
  };
  const expr = (e: Expr): string => exprStr(e, {
    calls: { print: spec.print },
    nullLit: spec.nullLit, trueLit: spec.trueLit, falseLit: spec.falseLit,
    interp: (parts, self) => '"' + parts.map((p) => typeof p === "string" ? p : "${" + self(p) + "}").join("") + '"',
    mapLit: (es, self) => `mapOf(${es.map(({ key, value }) => `${self(key)} to ${self(value)}`).join(", ")})`,
    lambda: (e, self) => `{ ${e.params.map((p) => p.name).join(", ")} -> ${Array.isArray(e.body) ? "" : self(e.body)} }`,
  });
  const semi = spec.semi === false ? "" : ";";
  const stmtOpts: StmtOpts = {
    expr, type, semi,
    letDecl: (s) => `${s.mutable ? spec.letVar : spec.letConst} ${s.name}${s.type ? `: ${type(s.type)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""}${semi}`,
    ifStmt: (c, t, e) => `if (${c}) {\n${indent(t)}\n}${e ? ` else {\n${indent(e)}\n}` : ""}`,
    whileStmt: (c, b) => `while (${c}) {\n${indent(b)}\n}`,
    forRange: (s, b) => `for (${s.name} in ${expr(s.from)}${s.inclusive ? ".." : "..<"}${expr(s.to)}) {\n${indent(b)}\n}`,
    forEach: (s, b) => `for (${s.name} in ${expr(s.iter)}) {\n${indent(b)}\n}`,
    comment: (t) => `// ${t}`,
  };
  return definePreset({
    schema: "slop.preset/1",
    id: `lang/${spec.name.toLowerCase()}`, name: spec.name, extensions: spec.extensions,
    semantics: spec.semantics,
    lift(source) {
      const losses = new Losses();
      losses.t1(`spec/${spec.name}`, "spec-driven lift (keyword-normalised); hand preset pending");
      let norm = source;
      const tsTypes: Record<string,string> = { int:"number", float:"number", bool:"boolean", string:"string", void:"void", any:"any" };
      for (const [k,v] of Object.entries(spec.types)) if (v) norm = norm.replace(new RegExp(`\\b${v}\\b`,"g"), tsTypes[k] ?? v);
      norm = norm
        .replace(new RegExp(`\\b${spec.fn}\\b`, "g"), "function")
        .replace(new RegExp(`\\b${spec.letConst}\\b`, "g"), "const")
        .replace(new RegExp(`\\b${spec.letVar}\\b`, "g"), "let")
        .replaceAll(spec.print, "console.log")
        .replace(new RegExp(`\\b${spec.trueLit}\\b`, "g"), "true")
        .replace(new RegExp(`\\b${spec.falseLit}\\b`, "g"), "false")
        .replace(new RegExp(`\\b${spec.nullLit}\\b`, "g"), "null");
      const r = getPreset("typescript").lift(norm);
      losses.merge(r.losses);
      return { module: r.module, losses };
    },
    emit(module: Module) {
      const losses = new Losses();
      const out: string[] = [];
      for (const d of module.decls) {
        if (d.kind === "fn") {
          const params = d.params.map((p) => spec.paramStyle === "type-name"
            ? `${type(p.type)} ${p.name}` : `${p.name}: ${type(p.type)}`).join(", ");
          const ret = d.ret && d.ret.kind !== "void" ? `${spec.retArrow ?? ": "}${type(d.ret)}` : "";
          out.push(`${spec.fn} ${d.name}(${params})${ret} {\n${indent(stmtsStr(d.body, stmtOpts))}\n}`);
        } else if (d.kind === "struct") {
          out.push(`class ${d.name} {\n${d.fields.map((f) => `  ${spec.letVar} ${f.name}: ${type(f.type)}${semi}`).join("\n")}\n}`);
        } else if (d.kind === "const") {
          out.push(`${spec.letConst} ${d.name}${d.type ? `: ${type(d.type)}` : ""} = ${expr(d.value)}${semi}`);
        } else if (d.kind === "comment") out.push(`// ${d.text}`);
        else if (d.kind === "import") out.push(`import ${d.source}${semi}`);
        else if (d.kind === "enum") out.push(`enum ${d.name} { ${d.variants.join(", ")} }`);
        else if (d.kind === "native") { losses.t2(`native/${d.lang}`, "native block"); out.push(`// slop T2 native ${d.lang}`); }
        else if (d.kind === "alias") out.push(`typealias ${d.name} = ${type(d.type)}${semi}`);
      }
      return { code: out.join("\n\n") + "\n", losses };
    },
  });
}

// Spec presets shipped: Kotlin + Swift (data only, ~15 lines each)
presetFromSpec({
  name: "Kotlin", extensions: ["kt", "kts"], fn: "fun", letConst: "val", letVar: "var",
  print: "println", trueLit: "true", falseLit: "false", nullLit: "null", semi: false,
  types: { int: "Int", float: "Double", bool: "Boolean", string: "String", void: "Unit", any: "Any" },
  arrayOf: "List<{of}>",
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf16", async: "coroutine", memory: "gc" },
});
presetFromSpec({
  name: "Swift", extensions: ["swift"], fn: "func", letConst: "let", letVar: "var",
  print: "print", trueLit: "true", falseLit: "false", nullLit: "nil", semi: false,
  retArrow: " -> ",
  types: { int: "Int", float: "Double", bool: "Bool", string: "String", void: "Void", any: "Any" },
  arrayOf: "[{of}]",
  semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "future", memory: "rc" },
});

// Spec-driven presets: a new C-like language as DATA, no code.
// presetFromSpec({ name:"Kotlin", fn:"fun", let:"val", var:"var", ... })
// Lift = keyword-normalise to TypeScript shape, reuse TS lift (T1 reported).
// Emit = template over IR. Full hand preset later replaces it, same id.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewType as Type} from "./ir";
import { Losses } from "./loss";
import { definePreset, getPreset, type LanguagePreset, type Semantics } from "./preset";
import { canonicalizeMethods, exprStr, indent, mapExprs, stmtsStr, type StmtOpts } from "./emit";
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
  entry?: "main" | "top-level"; // how IR _main (source top-level stmts) runs:
                         // "main" (default) = `${fn} main()`, Kotlin-style;
                         // "top-level" = bare stmts, Swift-script-style
};

export function presetFromSpec(spec: LanguageSpec): LanguagePreset {
  const type = (t?: Type): string => {
    if (!t) return spec.types.any ?? "Any";
    if (t.kind === "array") return spec.arrayOf ? spec.arrayOf.replace("{of}", type(t.of)) : `${type(t.of)}[]`;
    if (t.kind === "map") return spec.name === "Swift"
      ? `[${type(t.key)}: ${type(t.value)}]` : `Map<${type(t.key)}, ${type(t.value)}>`;
    if (t.kind === "option") return `${type(t.of)}?`;
    if (t.kind === "named") {
      if ((t.name === "Promise" || t.name === "Task") && t.args?.[0]) return type(t.args[0]);
      return t.args?.length ? `${t.name}<${t.args.map(type).join(", ")}>` : t.name;
    }
    if (t.kind === "fn") return "Function";
    return spec.types[t.kind] ?? t.kind;
  };
  const isSwift = spec.name === "Swift";
  const expr = (e: Expr): string => {
    if (e.kind === "name" && e.name === "this" && isSwift) return "self";
    if (e.kind === "await" && !isSwift) return expr(e.expr); // Kotlin: no await kw
    if (e.kind === "call" && e.callee.kind === "member" && e.callee.name === "join" && e.args[0])
      return isSwift ? `${expr(e.callee.object)}.joined(separator: ${expr(e.args[0])})`
        : `${expr(e.callee.object)}.joinToString(${expr(e.args[0])})`;
    if (e.kind === "call" && e.callee.kind === "member" && e.callee.name === "split" && e.args[0] && isSwift)
      return `${expr(e.callee.object)}.split(separator: ${expr(e.args[0])})`;
    return exprStr(e, {
      calls: { print: spec.print },
      methods: isSwift
        ? { upper: "uppercased", lower: "lowercased", trim: "trimmingCharacters" }
        : { upper: "uppercase", lower: "lowercase", append: "add" },
      newExpr: (e2, self) => `${self(e2.callee)}(${e2.args.map(self).join(", ")})`,
      nullLit: spec.nullLit, trueLit: spec.trueLit, falseLit: spec.falseLit,
      interp: (parts, self) => '"' + parts.map((p) => typeof p === "string" ? p
        : isSwift ? "\\(" + self(p) + ")" : "${" + self(p) + "}").join("") + '"',
      mapLit: (es, self) => isSwift
        ? `[${es.map(({ key, value }) => `${self(key)}: ${self(value)}`).join(", ")}]`
        : `mapOf(${es.map(({ key, value }) => `${self(key)} to ${self(value)}`).join(", ")})`,
      lambda: (e2, self) => isSwift
        ? `{ ${e2.params.map((p) => p.name).join(", ")} in ${Array.isArray(e2.body) ? "" : self(e2.body)} }`
        : `{ ${e2.params.map((p) => p.name).join(", ")} -> ${Array.isArray(e2.body) ? "" : self(e2.body)} }`,
    });
  };
  const semi = spec.semi === false ? "" : ";";
  const stmtOpts: StmtOpts = {
    expr, type, semi,
    letDecl: (s) => `${s.mutable ? spec.letVar : spec.letConst} ${s.name}${s.type ? `: ${type(s.type)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""}${semi}`,
    ifStmt: (c, t, e) => `if (${c}) {\n${indent(t)}\n}${e ? ` else {\n${indent(e)}\n}` : ""}`,
    whileStmt: (c, b) => `while (${c}) {\n${indent(b)}\n}`,
    forRange: (s, b) => `for (${s.name} in ${expr(s.from)}${s.inclusive ? ".." : "..<"}${expr(s.to)}) {\n${indent(b)}\n}`,
    forEach: (s, b) => `for ${isSwift ? "" : "("}${s.name} in ${expr(s.iter)}${isSwift ? "" : ")"} {\n${indent(b)}\n}`,
    comment: (t) => `// ${t}`,
    tryStmt: (s, b, c, f) => isSwift
      ? `do {\n${indent(b)}\n}` +
        (c !== undefined ? ` catch {\n${indent((s.catchName && s.catchName !== "error" ? `let ${s.catchName} = error\n` : "") + c)}\n}` : "") +
        (f !== undefined ? `\n// finally\n${f}` : "")
      : `try {\n${indent(b)}\n}` +
        (c !== undefined ? ` catch (${s.catchName ?? "e"}: ${s.catchType ?? "Exception"}) {\n${indent(c)}\n}` : "") +
        (f !== undefined ? ` finally {\n${indent(f)}\n}` : ""),
    throwStmt: (s, v) => `throw ${v || (isSwift ? "NSError(domain: \"error\", code: 1)" : "Exception(\"error\")")}`,
  };
  return definePreset({
    schema: "slop.preset/1",
    id: `lang/${spec.name.toLowerCase()}`, name: spec.name, extensions: spec.extensions,
    semantics: spec.semantics,
    lift(source) {
      const losses = new Losses();
      losses.t1(`spec/${spec.name}`, "spec-driven lift (keyword-normalised); hand preset pending");
      let norm = source;
      const swift = spec.name === "Swift";
      // imports -> TS import shape
      norm = norm.replace(/^\s*import\s+([A-Za-z_][\w.]*)(\s+as\s+(\w+))?\s*;?\s*$/gm,
        (_m, path: string, _as: string, alias: string) => {
          const last = path.split(".").pop()!;
          return alias ? `import ${alias} from "${path}";`
            : swift ? `import ${last} from "${path}";`
            : `import { ${last} } from "${path}";`;
        });
      if (!swift) {
        // Kotlin: data/sealed/object class, primary-constructor properties,
        // suspend, generic fun <T> name -> name<T>, when -> switch-ish T1
        norm = norm
          .replace(/\b(data|sealed|open|abstract|inner)\s+class\b/g, "class")
          .replace(/\bobject\s+(\w+)\s*\{/g, "class $1 {")
          .replace(/\bsuspend\s+fun\b/g, "async fun")
          .replace(/\bfun\s*<([^>]+)>\s*(\w+)\s*\(/g, "fun $2<$1>(")
          .replace(/\bcompanion\s+object\s*\{/g, "")
          .replace(/\bwhen\s*\(/g, "switch (");
        // class Point(val x: Int, var y: String) : Base() { -> TS class + ctor
        norm = norm.replace(
          /class\s+(\w+)(<[^>]+>)?\s*\(([^)]*)\)\s*(?::\s*(\w+)\s*(?:\([^)]*\))?)?\s*\{/g,
          (_m, name: string, tp: string, params: string, base: string) => {
            const ps = params.split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
              const mm = x.match(/(?:val|var)\s+(\w+)\s*:\s*([\w<>?, ]+?)(?:\s*=.*)?$/);
              return mm ? { name: mm[1]!, type: mm[2]!.trim() } : null;
            }).filter(Boolean) as { name: string; type: string }[];
            const fields = ps.map((x) => `${x.name}: ${x.type};`).join(" ");
            const ctor = ps.length
              ? `constructor(${ps.map((x) => `${x.name}: ${x.type}`).join(", ")}) { ${ps.map((x) => `this.${x.name} = ${x.name};`).join(" ")} }`
              : "";
            return `class ${name}${tp ?? ""}${base ? ` extends ${base}` : ""} { ${fields} ${ctor}`;
          });
        norm = norm.replace(/class\s+(\w+)(<[^>]+>)?\s*:\s*(\w+)\s*(?:\([^)]*\))?\s*\{/g,
          "class $1$2 extends $3 {");
      } else {
        // Swift: struct -> class, self -> this, do/catch, try/throws,
        // param labels (_ x: T), [T] array types in annotations
        norm = norm
          .replace(/\bstruct\s+(\w+)\s*(?::\s*[^{]+)?\{/g, "class $1 {")
          .replace(/\bclass\s+(\w+)\s*:\s*(\w+)\s*\{/g, "class $1 extends $2 {")
          .replace(/\bself\./g, "this.")
          .replace(/\bdo\s*\{/g, "try {")
          .replace(/\}\s*catch\s*\{/g, "} catch (error) {")
          .replace(/\btry\s+(?=[A-Za-z_])/g, "")
          .replace(/\bthrows\b/g, "")
          .replace(/\bfunc\s+(\w+)\s*(<[^>]+>)?\s*\(([^)]*)\)\s*async\b/g,
            "async func $1$2($3)")
          .replace(/\(\s*_\s+(\w+)\s*:/g, "($1:")
          .replace(/,\s*_\s+(\w+)\s*:/g, ", $1:")
          .replace(/:\s*\[(\w+)\]/g, ": $1[]")
          .replace(/->\s*\[(\w+)\]/g, "-> $1[]")
          .replace(/\)\s*async\s*->\s*([\w<>\[\]?, ]+?)\s*\{/g, "): $1 {")
          .replace(/\)\s*->\s*([\w<>\[\]?, ]+?)\s*\{/g, "): $1 {");
      }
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
      const module = canonicalizeMethods(mapExprs(r.module, (e) => {
        if (e.kind !== "call" || e.callee.kind !== "name") return undefined;
        if (["listOf", "mutableListOf", "arrayOf", "setOf"].includes(e.callee.name))
          return { kind: "array", items: e.args };
        if (e.callee.name === "mapOf")
          return { kind: "map", entries: e.args.flatMap((a) =>
            a.kind === "map" ? a.entries : []) };
        return undefined;
      }), { uppercase: "upper", lowercase: "lower", uppercased: "upper",
        lowercased: "lower", joinToString: "join", joined: "join" });
      // labeled-arg maps in ctor/method calls: Point(x: 1) -> Point(1),
      // s.split(separator: ",") -> s.split(",")
      const unlabeled = mapExprs(module, (e) => {
        if ((e.kind === "call" || e.kind === "new") &&
            e.args.length && e.args.every((a) => a.kind === "map" && a.entries.length === 1))
          return { ...e, args: e.args.map((a) =>
            (a as Extract<Expr, { kind: "map" }>).entries[0]!.value) };
        return undefined;
      });
      return { module: unlabeled, losses };
    },
    emit(module0: Module) {
      const losses = new Losses();
      const module = isSwift ? mapExprs(module0, (e) =>
        e.kind === "name" && e.name === "this" ? { kind: "name", name: "self" } : undefined)
        : module0;
      const out: string[] = [];
      // IR `_main` holds the source's top-level statements; it must become
      // this language's entry point, never an uncalled `_main` fn. "main"
      // specs merge every `_main` (a source may split them around decls)
      // into one `${fn} main()`, folding into a user `main` instead of
      // duplicating it (same fold as Go/Java). "top-level" specs emit the
      // body bare in place. No `_main` -> no entry synthesized: library
      // code stays library code.
      let decls: Decl[] = module.decls;
      if ((spec.entry ?? "main") === "main") {
        const isFn = (d: Decl, name: string): d is Extract<Decl, { kind: "fn" }> =>
          d.kind === "fn" && d.name === name;
        const loose = decls.filter((d) => isFn(d, "_main"));
        if (loose.length) {
          const body = loose.flatMap((d) => d.body);
          const userMain = decls.find((d) => isFn(d, "main"));
          let placed = false;
          decls = decls.flatMap((d): Decl[] => {
            if (isFn(d, "_main")) {
              if (userMain || placed) return [];
              placed = true;
              return [{ ...d, name: "main", params: [], ret: undefined, body }];
            }
            if (d === userMain) return [{ ...d, body: [...body, ...d.body] }];
            return [d];
          });
        }
      }
      for (const d of decls) {
        if (d.kind === "fn" && d.name === "_main") {
          // only reachable for entry:"top-level" — bare script statements
          const body = stmtsStr(d.body, stmtOpts);
          if (body) out.push(body);
        } else if (d.kind === "fn") {
          const params = d.params.map((p) => spec.paramStyle === "type-name"
            ? `${type(p.type)} ${p.name}` : `${p.name}: ${type(p.type)}`).join(", ");
          const ret = d.ret && d.ret.kind !== "void" ? `${spec.retArrow ?? ": "}${type(d.ret)}` : "";
          const tp = d.typeParams?.length
            ? isSwift ? `<${d.typeParams.join(", ")}>` : ` <${d.typeParams.join(", ")}>` : "";
          const asyncKw = d.async ? (isSwift ? "" : "suspend ") : "";
          const asyncSuffix = d.async && isSwift ? " async" : "";
          out.push(`${asyncKw}${spec.fn} ${d.name}${tp}(${params})${asyncSuffix}${ret} {\n${indent(stmtsStr(d.body, stmtOpts))}\n}`);
        } else if (d.kind === "class") {
          const tp = d.typeParams?.length ? `<${d.typeParams.join(", ")}>` : "";
          const members = [
            ...d.fields.map((f) => `  ${spec.letVar} ${f.name}: ${type(f.type)}${f.init ? ` = ${expr(f.init)}` : ""}${semi}`),
            ...d.methods.map((m) => {
              const params = m.params.map((p) => `${p.name}: ${type(p.type)}`).join(", ");
              const ret = m.ret && m.ret.kind !== "void" && !m.isConstructor
                ? `${spec.retArrow ?? ": "}${type(m.ret)}` : "";
              const mtp = m.typeParams?.length
                ? isSwift ? `<${m.typeParams.join(", ")}>` : ` <${m.typeParams.join(", ")}>` : "";
              const name = m.isConstructor ? (isSwift ? "init" : "constructor") : m.name;
              const head = m.isConstructor
                ? isSwift ? `init(${params})` : `constructor(${params})`
                : `${m.async && !isSwift ? "suspend " : ""}${spec.fn} ${name}${mtp}(${params})${m.async && isSwift ? " async" : ""}${ret}`;
              return `  ${head} {\n${indent(stmtsStr(m.body, stmtOpts), 2)}\n  }`;
            }),
          ];
          out.push(`class ${d.name}${tp}${d.extends ? (isSwift ? ` : ${d.extends}` : ` : ${d.extends}()`) : ""} {\n${members.join("\n")}\n}`);
        } else if (d.kind === "struct") {
          out.push(`class ${d.name} {\n${d.fields.map((f) => `  ${spec.letVar} ${f.name}: ${type(f.type)}${semi}`).join("\n")}\n}`);
        } else if (d.kind === "const") {
          out.push(`${spec.letConst} ${d.name}${d.type ? `: ${type(d.type)}` : ""} = ${expr(d.value)}${semi}`);
        } else if (d.kind === "comment") out.push(`// ${d.text}`);
        else if (d.kind === "import") {
          if (isSwift) out.push(`import ${d.source.split(/[./]/).filter(Boolean).pop() ?? d.source}`);
          else if (d.names?.length)
            out.push(d.names.map((n) => `import ${d.source.includes(".") ? d.source : `${d.source}.${n}`}`).join("\n"));
          else out.push(`import ${d.source}${semi}`);
        }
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
  name: "Kotlin", extensions: ["kt", "kts"], fn: "fun", letConst: "val", letVar: "var", entry: "main",
  print: "println", trueLit: "true", falseLit: "false", nullLit: "null", semi: false,
  types: { int: "Int", float: "Double", bool: "Boolean", string: "String", void: "Unit", any: "Any" },
  arrayOf: "List<{of}>",
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf16", async: "coroutine", memory: "gc" },
});
presetFromSpec({
  name: "Swift", extensions: ["swift"], fn: "func", letConst: "let", letVar: "var", entry: "top-level",
  print: "print", trueLit: "true", falseLit: "false", nullLit: "nil", semi: false,
  retArrow: " -> ",
  types: { int: "Int", float: "Double", bool: "Bool", string: "String", void: "Void", any: "Any" },
  arrayOf: "[{of}]",
  semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "future", memory: "rc" },
});

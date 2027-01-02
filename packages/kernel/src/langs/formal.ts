// Formal-methods presets: TLA+/PlusCal, Alloy, SMT-LIB (Z3), K Framework,
// Why3, SPARK, Frama-C (ACSL). Computational/definitional fragment lifts to
// IR; proof obligations (theorems, asserts, contracts, temporal/relational
// formulas, rewrite rules, ghost code) are native T2, named per construct,
// never silently dropped. See .agents/PRD.md §6.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { definePreset, type Semantics } from "../preset";
import {
  BraceParser, indent, makeExpr, makeOnce, makeStmts, nativeDecl, noStrings,
  parseExprStr, runScans, scanEmit, splitTop, stripComments, takeBraced,
  topIndex, trim, typeStr, walk, type LiftCfg, type Once, type Scan,
} from "./megacook-shared";

const SEM = {
  tla: { intOverflow: "bigint", division: "floor", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" },
  alloy: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" },
  smt: { intOverflow: "bigint", division: "floor", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" },
  k: { intOverflow: "bigint", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" },
  why3: { intOverflow: "bigint", division: "floor", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" },
  spark: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "null", string: "bytes", async: "none", memory: "manual" },
  frama: { intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "manual" },
} satisfies Record<string, Semantics>;

/** Pure fn body (lets + return / if-return) -> expression string, or null. */
function bodyExpr(body: Stmt[], expr: (e: Expr) => string,
  fmt: { letIn: (name: string, init: string, rest: string) => string;
         ifElse: (cond: string, then: string, els: string) => string }): string | null {
  if (body.length === 0) return null;
  const [first, ...rest] = body as [Stmt, ...Stmt[]];
  if (first.kind === "return") return first.value ? expr(first.value) : null;
  if (first.kind === "let" && first.init && rest.length) {
    const inner = bodyExpr(rest, expr, fmt);
    return inner === null ? null : fmt.letIn(first.name, expr(first.init), inner);
  }
  if (first.kind === "if" && first.else && rest.length === 0) {
    const then = bodyExpr(first.then, expr, fmt);
    const els = bodyExpr(first.else, expr, fmt);
    return then === null || els === null ? null : fmt.ifElse(expr(first.cond), then, els);
  }
  if (first.kind === "expr" && rest.length === 0) return expr(first.expr);
  return null;
}
/** Expression string -> pure body, handling the lang's if/let forms first. */
function exprBody(lang: string, src: string, cfg: LiftCfg, losses: Losses,
  forms: { ifRe: RegExp; letRe: RegExp }): Stmt[] {
  const s = trim(src);
  const ifM = s.match(forms.ifRe);
  if (ifM) {
    return [{ kind: "if", cond: parseExprStr(ifM[1]!, cfg, losses),
      then: exprBody(lang, ifM[2]!, cfg, losses, forms),
      else: exprBody(lang, ifM[3]!, cfg, losses, forms) }];
  }
  const letM = s.match(forms.letRe);
  if (letM) {
    return [{ kind: "let", name: letM[1]!, mutable: false,
        init: parseExprStr(letM[2]!, cfg, losses) },
      ...exprBody(lang, letM[3]!, cfg, losses, forms)];
  }
  return [{ kind: "return", value: parseExprStr(s, cfg, losses) }];
}

// ================================================================ TLA+ ====
const TLA_CFG: LiftCfg = {
  lang: "tla",
  types: { Int: T.int, BOOLEAN: T.bool, STRING: T.string },
  keywords: { TRUE: { kind: "bool", value: true }, FALSE: { kind: "bool", value: false } },
  liftCalls: { Cardinality: "len", Len: "len" },
};
function tlaExpr(src: string, losses: Losses, once: Once): Expr {
  let s = src
    .replace(/\\div\b/g, "/").replace(/\\%/g, "%")
    .replace(/\/\\/g, " && ").replace(/\\\//g, " || ")
    .replace(/<=>/g, " == ").replace(/=>/g, " => ")
    .replace(/\\in\b/g, " in ").replace(/\\notin\b/g, " notin ")
    .replace(/\\cup\b/g, " union ").replace(/\\cap\b/g, " intersect ")
    .replace(/\\subseteq\b/g, " subseteq ");
  if (s.includes("=>")) {
    once("T1", "tla/implies", "=> implication lowered to (!a || b)");
    const i = topIndex(s, "=>");
    const a = tlaExpr(s.slice(0, i), losses, once);
    const b = tlaExpr(s.slice(i + 2), losses, once);
    return { kind: "binary", op: "||", left: { kind: "unary", op: "!", expr: a }, right: b };
  }
  for (const [word, fn] of [["in", "in"], ["notin", "notin"], ["union", "union"],
    ["intersect", "intersect"], ["subseteq", "subseteq"]] as const) {
    const i = topIndex(s, ` ${word} `);
    if (i >= 0) {
      once("T1", `tla/${word}`, `\\${word === "in" ? "in" : word} preserved as ${fn}() call; set semantics not in IR`);
      return { kind: "call", callee: { kind: "name", name: fn },
        args: [tlaExpr(s.slice(0, i), losses, once), tlaExpr(s.slice(i + word.length + 2), losses, once)] };
    }
  }
  s = s.replace(/~/g, " ! ").replace(/#/g, " != ");
  // set literal {a, b} / record [x |-> 1] / tuple <<a, b>> / range a..b
  const t = trim(s);
  if (t.startsWith("{") && t.endsWith("}") && topIndex(t.slice(1, -1), ":") < 0) {
    const items = splitTop(t.slice(1, -1), ",");
    if (items.every((x) => !x.includes("\\in"))) {
      once("T1", "tla/set-literal", "set literal lifted as array literal; set semantics not in IR");
      return { kind: "array", items: items.map((x) => tlaExpr(x, losses, once)) };
    }
  }
  if (t.startsWith("[") && t.endsWith("]") && t.includes("|->")) {
    once("T1", "tla/record", "record [x |-> v] lifted as map literal");
    return { kind: "map", entries: splitTop(t.slice(1, -1), ",").map((part) => {
      const [k, v] = part.split("|->");
      return { key: { kind: "string", value: trim(k!) } as Expr, value: tlaExpr(v!, losses, once) };
    }) };
  }
  if (t.startsWith("<<") && t.endsWith(">>")) {
    once("T1", "tla/tuple", "tuple <<..>> lifted as array literal");
    return { kind: "array", items: splitTop(t.slice(2, -2), ",").map((x) => tlaExpr(x, losses, once)) };
  }
  const range = t.match(/^(.+?)\s*\.\.\s*(.+)$/);
  if (range && !t.includes("(")) {
    once("T1", "tla/range", "a..b range preserved as range() call");
    return { kind: "call", callee: { kind: "name", name: "range" },
      args: [tlaExpr(range[1]!, losses, once), tlaExpr(range[2]!, losses, once)] };
  }
  // f[x] function application -> f(x)
  s = s.replace(/([A-Za-z_][\w.]*)\[([^\[\]]+)\]/g, (m, f, arg) => {
    once("T1", "tla/function-apply", "f[x] function application lifted as f(x) call");
    return `${f}(${arg})`;
  });
  return parseExprStr(s, TLA_CFG, losses);
}
const TLA_SCANS: Scan[] = [
  [/\\A\b|\\E\b/, "T2", "tla/quantifier", "quantified formula (\\A/\\E) is a proof/spec, native-only"],
  [/\[\]|<>|~>|WF_|SF_/, "T2", "tla/temporal", "temporal operator ([]/<>/~>/fairness) has no IR equivalent"],
  [/\bCHOOSE\b/, "T2", "tla/choose", "CHOOSE (Hilbert choice) has no IR equivalent"],
  [/\[.*EXCEPT/, "T2", "tla/except", "EXCEPT functional update has no IR equivalent"],
  [/\bUNCHANGED\b/, "T2", "tla/unchanged", "UNCHANGED (stuttering) has no IR equivalent"],
  [/'(?![\w])/, "T2", "tla/prime", "primed variable x' (next-state action) has no IR equivalent"],
];
function liftPlusCal(src: string, losses: Losses, once: Once): Decl {
  // variables x = 0, y;  begin ... end algorithm
  const varM = src.match(/variables?\s+([\s\S]*?)(?:;|\bbegin\b)/);
  const lets: Stmt[] = [];
  if (varM) for (const part of splitTop(varM[1]!, ",")) {
    const m = trim(part).match(/^([A-Za-z_][\w]*)\s*(?:=\s*([\s\S]+))?$/);
    if (m) lets.push({ kind: "let", name: m[1]!, mutable: true,
      init: m[2] ? tlaExpr(m[2], losses, once) : { kind: "int", value: 0 } });
  }
  const beginIdx = src.search(/\bbegin\b/);
  let body = beginIdx >= 0 ? src.slice(beginIdx + 5) : src;
  body = body.replace(/end\s+algorithm;?[\s\S]*$/, "");
  const stmts: Stmt[] = [...lets];
  const lines = body.split("\n").map(trim).filter(Boolean);
  const parseBlock = (i: number, stops: string[]): [Stmt[], number] => {
    const out: Stmt[] = [];
    while (i < lines.length) {
      const line = lines[i]!.replace(/;$/, "");
      if (stops.some((st) => line.startsWith(st))) return [out, i];
      let m: RegExpMatchArray | null;
      if (/^[A-Za-z_][\w]*:$/.test(line)) {
        once("T1", "tla/pluscal-label", "PlusCal label dropped; atomicity not in IR"); i++; continue;
      }
      if ((m = line.match(/^while\s+(.+?)\s+do$/))) {
        const [inner, j] = parseBlock(i + 1, ["end while"]);
        out.push({ kind: "while", cond: tlaExpr(m[1]!, losses, once), body: inner });
        i = j + 1; continue;
      }
      if ((m = line.match(/^if\s+(.+?)\s+then$/))) {
        const [then, j] = parseBlock(i + 1, ["else", "end if"]);
        let els: Stmt[] | undefined; let k = j;
        if (lines[k]?.startsWith("else")) {
          const [e, j2] = parseBlock(k + 1, ["end if"]); els = e; k = j2;
        }
        out.push({ kind: "if", cond: tlaExpr(m[1]!, losses, once), then, else: els });
        i = k + 1; continue;
      }
      if (/^(either|await|with|process|procedure|macro|return|goto|call)\b/.test(line)) {
        once("T2", `tla/pluscal-${line.split(/\s/)[0]}`, `PlusCal ${line.split(/\s/)[0]} has no IR equivalent`);
        out.push({ kind: "native", source: line, lang: "tla" }); i++; continue;
      }
      if (line === "skip") { i++; continue; }
      if ((m = line.match(/^print\s+(.+)$/))) {
        out.push({ kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "print" },
          args: [tlaExpr(m[1]!, losses, once)] } }); i++; continue;
      }
      if ((m = line.match(/^([A-Za-z_][\w.]*)\s*:=\s*(.+)$/))) {
        out.push({ kind: "assign", target: { kind: "name", name: m[1]! }, op: "=",
          value: tlaExpr(m[2]!, losses, once) }); i++; continue;
      }
      once("T2", "tla/pluscal-stmt", `PlusCal statement not in subset: ${line}`);
      out.push({ kind: "native", source: line, lang: "tla" }); i++;
    }
    return [out, i];
  };
  stmts.push(...parseBlock(0, [])[0]);
  return { kind: "fn", name: "main", params: [], ret: T.void, body: stmts, exported: true };
}
function liftTla(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const decls: Decl[] = [];
  // PlusCal lives inside a comment: extract before stripping
  const pc = source.match(/\(\*--algorithm[\s\S]*?end algorithm;?\s*\*\)/);
  let src = stripComments(source, ["\\*"], [["(*", "*)"]]);
  if (pc) {
    once("T1", "tla/pluscal", "PlusCal algorithm lifted as imperative main; atomicity/labels not in IR");
    decls.push(liftPlusCal(pc[0], losses, once));
    src = src.replace(/\(\*--algorithm[\s\S]*$/, "");
  }
  runScans(src, [
    [/^\s*(THEOREM|LEMMA|PROPOSITION|COROLLARY)\b/m, "T2", "tla/theorem", "theorem/lemma + TLAPS proof is native-only"],
    [/^\s*(ASSUME|AXIOM)\b/m, "T2", "tla/axiom", "ASSUME/AXIOM is native-only"],
    [/^\s*(INSTANCE|SUBINSTANCE)\b/m, "T2", "tla/instance", "INSTANCE (module instantiation/substitution) has no IR equivalent"],
    [/\bBY\b|\bOBVIOUS\b|\bOMITTED\b/, "T2", "tla/proof", "TLAPS proof step (BY/OBVIOUS) is native-only"],
  ], once);
  // split into top-level definitions: Name == ... / Name(params) == ...
  const lines = src.split("\n");
  let cur: string[] = [];
  const chunks: string[] = [];
  const isHead = (l: string) =>
    /^(----\s*MODULE|====|EXTENDS|CONSTANTS?|VARIABLES?|ASSUME|AXIOM|THEOREM|LEMMA|LOCAL|RECURSIVE|INSTANCE|SUBINSTANCE)\b/.test(l) ||
    /^[A-Za-z_][\w]*\s*(\([^)]*\))?\s*==/.test(l);
  for (const line of lines) {
    if (line.trim() && !/^\s/.test(line) && isHead(line) && cur.some((l) => l.trim())) {
      chunks.push(cur.join("\n")); cur = [line];
    } else cur.push(line);
  }
  if (cur.some((l) => l.trim())) chunks.push(cur.join("\n"));
  for (const chunk of chunks) {
    const flat = chunk.split("\n").map(trim).filter(Boolean).join(" ");
    if (!flat) continue;
    if (/^----\s*MODULE/.test(flat) || /^====/.test(flat)) {
      once("T1", "tla/module", "module header/footer dropped"); continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = flat.match(/^EXTENDS\s+(.+)$/))) {
      for (const name of splitTop(m[1]!, ",")) decls.push({ kind: "import", source: name });
      continue;
    }
    if (/^(CONSTANTS?|VARIABLES?)\b/.test(flat)) {
      decls.push(nativeDecl(losses, "tla",
        flat.startsWith("CONSTANT") ? "constant-decl" : "variable-decl", flat,
        "CONSTANT/VARIABLE state declaration has no IR value; it is spec state, native-only"));
      continue;
    }
    if (/^(THEOREM|LEMMA|PROPOSITION|COROLLARY|ASSUME|AXIOM|INSTANCE|SUBINSTANCE)\b/.test(flat)) {
      decls.push({ kind: "native", source: flat, lang: "tla" }); continue;
    }
    if ((m = flat.match(/^(?:LOCAL\s+)?([A-Za-z_][\w]*)\s*(?:\(([^)]*)\))?\s*==\s*([\s\S]+)$/))) {
      const [, name, paramsSrc, bodySrc] = m as unknown as [string, string, string | undefined, string];
      const body = trim(bodySrc);
      // temporal / action / quantified definitions refuse whole
      const scanLosses = new Losses();
      runScans(body, TLA_SCANS, makeOnce(scanLosses));
      if (scanLosses.tier === "T2") {
        losses.merge(scanLosses);
        decls.push({ kind: "native", source: flat, lang: "tla" });
        continue;
      }
      // record type: Point == [x: Int, y: Int]
      const rec = body.match(/^\[\s*([A-Za-z_][\w]*\s*:[^\]]+)\]$/);
      if (!paramsSrc && rec && !body.includes("|->")) {
        decls.push({ kind: "struct", name, exported: true,
          fields: splitTop(rec[1]!, ",").map((f) => {
            const [fn, ft] = f.split(":");
            return { name: trim(fn!), type: tlaType(trim(ft!), once) };
          }) });
        continue;
      }
      // enum: Color == {"Red", "Green"}
      if (!paramsSrc && /^\{\s*"[^"]*"(?:\s*,\s*"[^"]*")*\s*\}$/.test(body)) {
        once("T1", "tla/enum-set", "enum emitted/lifted as set of strings");
        decls.push({ kind: "enum", name, exported: true,
          variants: [...body.matchAll(/"([^"]*)"/g)].map((x) => x[1]!) });
        continue;
      }
      const params: Param[] = paramsSrc
        ? splitTop(paramsSrc, ",").map((p) => ({ name: trim(p.split(":")[0]!) })) : [];
      if (paramsSrc?.includes(":"))
        once("T1", "tla/param-type", "operator parameter type annotation dropped (TLA+ is untyped)");
      const stmts = tlaBody(body, losses, once);
      if (params.length === 0 && stmts.length === 1 && stmts[0]!.kind === "return") {
        decls.push({ kind: "const", name, exported: true,
          value: (stmts[0] as Extract<Stmt, { kind: "return" }>).value! });
      } else {
        decls.push({ kind: "fn", name, params, exported: true, body: stmts });
      }
      continue;
    }
    if (/^RECURSIVE\b/.test(flat)) { once("T1", "tla/recursive", "RECURSIVE declaration dropped"); continue; }
    decls.push(nativeDecl(losses, "tla", "decl", flat, "unrecognised TLA+ declaration"));
  }
  return { module: { decls }, losses };
}
function tlaType(s: string, once: Once): Type {
  if (s === "Int") return T.int;
  if (s === "Nat") { once("T1", "tla/nat", "Nat lowered to int; non-negativity unchecked"); return T.int; }
  if (s === "BOOLEAN") return T.bool;
  if (s === "STRING") return T.string;
  if (s === "Real") { once("T1", "tla/real", "Real lowered to float"); return T.float; }
  const seq = s.match(/^Seq\((.+)\)$/);
  if (seq) return T.array(tlaType(seq[1]!, once));
  const sub = s.match(/^SUBSET\s+(.+)$/);
  if (sub) { once("T1", "tla/subset", "SUBSET T lowered to array of T"); return T.array(tlaType(sub[1]!, once)); }
  return T.named(s);
}
function tlaBody(src: string, losses: Losses, once: Once): Stmt[] {
  const s = trim(src);
  const caseM = s.match(/^CASE\s+([\s\S]+)$/);
  if (caseM) {
    const arms = caseM[1]!.split("[]").map(trim).filter(Boolean);
    const build = (i: number): Stmt[] => {
      if (i >= arms.length) {
        losses.t2("tla/case-nonexhaustive", "CASE without OTHER arm has no IR fallthrough");
        return [{ kind: "native", source: s, lang: "tla" }];
      }
      const arm = arms[i]!;
      const ai = topIndex(arm, "->");
      const condSrc = trim(arm.slice(0, ai)), bodySrc = trim(arm.slice(ai + 2));
      if (condSrc === "OTHER") return tlaBody(bodySrc, losses, once);
      return [{ kind: "if", cond: tlaExpr(condSrc, losses, once),
        then: tlaBody(bodySrc, losses, once), else: build(i + 1) }];
    };
    return build(0);
  }
  const ifM = s.match(/^IF\s+([\s\S]+?)\s+THEN\s+([\s\S]+?)\s+ELSE\s+([\s\S]+)$/);
  if (ifM) return [{ kind: "if", cond: tlaExpr(ifM[1]!, losses, once),
    then: tlaBody(ifM[2]!, losses, once), else: tlaBody(ifM[3]!, losses, once) }];
  const letM = s.match(/^LET\s+([A-Za-z_][\w]*)\s*==\s*([\s\S]+?)\s+IN\s+([\s\S]+)$/);
  if (letM) return [{ kind: "let", name: letM[1]!, mutable: false,
      init: tlaExpr(letM[2]!, losses, once) },
    ...tlaBody(letM[3]!, losses, once)];
  return [{ kind: "return", value: tlaExpr(s, losses, once) }];
}
const tlaExprEmit = makeExpr({
  op: { "&&": "/\\", "||": "\\/", "!=": "#", "**": "^" },
  trueLit: "TRUE", falseLit: "FALSE", nullLit: "null",
  calls: { len: "Cardinality", print: "Print" },
  mapLit: (entries, self) =>
    `[${entries.map((e) => `${e.key.kind === "string" ? e.key.value : self(e.key)} |-> ${self(e.value)}`).join(", ")}]`,
  arrayLit: (items) => `{${items.join(", ")}}`,
});
function emitTla(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "tla", string: true, float: false, map: true,
    noStmts: ["forRange", "forEach", "forC"] }, losses);
  const out: string[] = ["---- MODULE Slop ----"];
  const imports = module.decls.filter((d) => d.kind === "import");
  if (imports.length)
    out.push(`EXTENDS ${imports.map((d) => (d as Extract<Decl, { kind: "import" }>).source).join(", ")}`);
  const fmt = {
    letIn: (n: string, init: string, rest: string) => `LET ${n} == ${init} IN ${rest}`,
    ifElse: (c: string, t: string, e: string) => `IF ${c} THEN ${t} ELSE ${e}`,
  };
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": break;
      case "const":
        if (d.type) once("T1", "tla/untyped", "const type dropped (TLA+ is untyped)");
        out.push(`${d.name} == ${tlaExprEmit(d.value)}`); break;
      case "struct":
        out.push(`${d.name} == [${d.fields.map((f) =>
          `${f.name}: ${f.type?.kind === "bool" ? "BOOLEAN" : f.type?.kind === "string" ? "STRING" : "Int"}`).join(", ")}]`);
        break;
      case "enum":
        once("T1", "tla/enum-set", "enum emitted as set of strings");
        out.push(`${d.name} == {${d.variants.map((v) => JSON.stringify(v)).join(", ")}}`); break;
      case "alias":
        once("T1", "tla/alias", "type alias emitted as operator definition");
        out.push(`${d.name} == ${typeStr(d.type, { int: "Int", float: "Real", bool: "BOOLEAN", void: "Int", string: "STRING", any: "Int" })}`);
        break;
      case "comment": out.push(`\\* ${d.text}`); break;
      case "native": out.push(d.lang === "tla" ? d.source : `\\* slop T2 native ${d.lang}: ${d.source}`); break;
      case "doc": once("T2", "tla/doc", "doc decl has no TLA+ equivalent"); break;
      case "fn": {
        const imperative = d.body.some((s) =>
          ["while", "assign", "break", "continue"].includes(s.kind));
        if (d.name === "main" && imperative) {
          once("T1", "tla/pluscal", "imperative main emitted as PlusCal algorithm");
          out.push(emitPlusCal(d, once));
          break;
        }
        if (d.params.some((p) => p.type) || (d.ret && d.ret.kind !== "void"))
          once("T1", "tla/untyped", "param/return types dropped (TLA+ is untyped)");
        const body = bodyExpr(d.body, tlaExprEmit, fmt);
        if (body === null) {
          once("T2", "tla/fn-body", `fn ${d.name} body is not a pure operator expression`);
          out.push(`\\* slop T2 fn ${d.name}`);
        } else {
          out.push(`${d.name}${d.params.length ? `(${d.params.map((p) => p.name).join(", ")})` : ""} == ${body}`);
        }
        break;
      }
    }
  }
  out.push("====");
  return { code: out.join("\n") + "\n", losses };
}
function emitPlusCal(d: Extract<Decl, { kind: "fn" }>, once: Once): string {
  const lets = d.body.filter((s) => s.kind === "let") as Extract<Stmt, { kind: "let" }>[];
  const rest = d.body.filter((s) => s.kind !== "let");
  const pcExpr = (e: Expr): string =>
    e.kind === "call" && e.callee.kind === "name" && e.callee.name === "print"
      ? `print ${e.args.map(tlaExprEmit).join(", ")}` : tlaExprEmit(e);
  const stmts = makeStmts({
    expr: pcExpr, type: () => "Int", semi: ";",
    letDecl: (s, expr) => `${s.name} := ${s.init ? expr(s.init) : "0"};`,
    ifStmt: (cond, then, els) =>
      `if ${cond} then\n${indent(then)}${els !== undefined ? `\nelse\n${indent(els)}` : ""}\nend if;`,
    whileStmt: (cond, body) => `while ${cond} do\n${indent(body)}\nend while;`,
    forRange: (s, body) => {
      once("T2", "tla/pluscal-for", "for-range has no PlusCal form in this subset");
      return `\\* slop T2 for ${s.name}\n${body}`;
    },
    forEach: (s, body) => {
      once("T2", "tla/pluscal-for", "for-each has no PlusCal form in this subset");
      return `\\* slop T2 for ${s.name}\n${body}`;
    },
    comment: (t) => `\\* ${t}`,
  });
  const vars = lets.length
    ? `variables ${lets.map((l) => `${l.name}${l.init ? ` = ${tlaExprEmit(l.init)}` : ""}`).join(", ")};\n`
    : "";
  const pcRest = JSON.parse(JSON.stringify(rest)) as Stmt[];
  walk(pcRest, (o) => { if (o.kind === "assign" && o.op === "=") o.op = ":="; });
  return `(*--algorithm Main\n${vars}begin\n${indent(stmts(pcRest))}\nend algorithm; *)`;
}
export const tla = definePreset({
  schema: "slop.preset/1", id: "lang/tla", name: "TLA+", extensions: ["tla"],
  semantics: SEM.tla, lift: liftTla, emit: emitTla,
});

// ================================================================ Alloy ====
const ALLOY_TYPES: Record<string, Type> = {
  Int: T.int, Bool: T.bool, String: T.string, univ: T.any,
};
const ALLOY_CFG: LiftCfg = {
  lang: "alloy", types: ALLOY_TYPES,
  opMap: { and: "&&", or: "||", not: "!", implies: "=>", iff: "==" },
  liftCalls: { card: "len" },
};
function alloyType(s: string, once: Once): Type {
  const t = trim(s);
  const mult = t.match(/^(one|lone|some|set|seq)\s+(.+)$/);
  if (mult) {
    const inner = alloyType(mult[2]!, once);
    if (mult[1] === "set" || mult[1] === "seq") {
      once("T1", "alloy/multiplicity", `${mult[1]} multiplicity lifted as array`);
      return T.array(inner);
    }
    if (mult[1] === "lone") {
      once("T1", "alloy/multiplicity", "lone multiplicity lifted as option");
      return T.option(inner);
    }
    once("T1", "alloy/multiplicity", `${mult[1]} multiplicity dropped`);
    return inner;
  }
  if (ALLOY_TYPES[t]) return ALLOY_TYPES[t]!;
  const arrow = splitTop(t, "->");
  if (arrow.length > 1) {
    once("T1", "alloy/relation-type", "relation type A -> B lifted as map");
    return T.map(alloyType(arrow[0]!, once), alloyType(arrow[1]!, once));
  }
  return T.named(t);
}
function alloyExpr(src: string, losses: Losses, once: Once): Expr {
  let s = trim(src);
  if (/^(all|some|no|lone|one)\s+[\w,\s]+:\s/.test(s)) {
    losses.t2("alloy/quantifier", "quantified formula is a spec, native-only");
    return { kind: "native", source: s, lang: "alloy" };
  }
  if (/[\^~]/.test(noStrings(s)) && !s.includes("!=")) {
    losses.t2("alloy/closure", "transitive closure/transpose (^ ~ *) is relational, native-only");
    return { kind: "native", source: s, lang: "alloy" };
  }
  s = s.replace(/#([A-Za-z_][\w.]*)/g, (m, n) => {
    once("T1", "alloy/cardinality", "#s cardinality preserved as len() call");
    return `len(${n})`;
  });
  s = s.replace(/\bdiv\[([^\]]+)\]/g, (m, inner) => {
    const [a, b] = splitTop(inner, ",");
    return `(${a} / ${b})`;
  }).replace(/\brem\[([^\]]+)\]/g, (m, inner) => {
    const [a, b] = splitTop(inner, ",");
    return `(${a} % ${b})`;
  }).replace(/\bplus\[([^\]]+)\]/g, (m, inner) => {
    const [a, b] = splitTop(inner, ","); return `(${a} + ${b})`;
  }).replace(/\bminus\[([^\]]+)\]/g, (m, inner) => {
    const [a, b] = splitTop(inner, ","); return `(${a} - ${b})`;
  });
  // conditional: cond => a else b  (but => alone is implies)
  const condM = s.match(/^([\s\S]+?)\s*=>\s*([\s\S]+?)\s+else\s+([\s\S]+)$/);
  if (condM && !condM[1]!.includes("=>")) {
    return { kind: "call", callee: { kind: "name", name: "select" },
      args: [alloyExpr(condM[2]!, losses, once), alloyExpr(condM[3]!, losses, once),
        alloyExpr(condM[1]!, losses, once)] };
  }
  if (s.includes("=>")) {
    once("T1", "alloy/implies", "implies lowered to (!a || b)");
    const i = topIndex(s, "=>");
    return { kind: "binary", op: "||",
      left: { kind: "unary", op: "!", expr: alloyExpr(s.slice(0, i), losses, once) },
      right: alloyExpr(s.slice(i + 2), losses, once) };
  }
  s = s.replace(/<=>/g, " == ").replace(/!=/g, " != ");
  // relational join a.b stays member access; set ops + - & on sets are T1
  return parseExprStr(s, ALLOY_CFG, losses);
}
function alloyBody(src: string, losses: Losses, once: Once): Stmt[] {
  const s = trim(src);
  const letM = s.match(/^let\s+([A-Za-z_][\w]*)\s*=\s*([\s\S]+?)\s*\|\s*([\s\S]+)$/);
  if (letM) return [{ kind: "let", name: letM[1]!, mutable: false,
      init: alloyExpr(letM[2]!, losses, once) },
    ...alloyBody(letM[3]!, losses, once)];
  return [{ kind: "return", value: alloyExpr(s, losses, once) }];
}
function liftAlloy(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const src = stripComments(source, ["//", "--"], [["/*", "*/"]]);
  const decls: Decl[] = [];
  runScans(src, [
    [/^\s*fact\b/m, "T2", "alloy/fact", "fact (global constraint) is a spec, native-only"],
    [/^\s*assert\b/m, "T2", "alloy/assert", "assert (checked property) is a proof obligation, native-only"],
    [/^\s*(check|run)\b/m, "T2", "alloy/command", "check/run command (model finding) has no IR equivalent"],
  ], once);
  // top-level chunks by keyword at column 0
  const headRe = /^(module|open|sig|abstract\s+sig|enum|fun|pred|fact|assert|check|run|private\s+\w+)\b/;
  const chunks: string[] = []; let cur: string[] = [];
  for (const line of src.split("\n")) {
    if (line.trim() && !/^\s/.test(line) && headRe.test(line) && cur.some((l) => l.trim())) {
      chunks.push(cur.join("\n")); cur = [line];
    } else cur.push(line);
  }
  if (cur.some((l) => l.trim())) chunks.push(cur.join("\n"));
  for (const chunk of chunks) {
    const flat = chunk.split("\n").map(trim).filter(Boolean).join(" ");
    if (!flat) continue;
    let m: RegExpMatchArray | null;
    if (/^module\b/.test(flat)) { once("T1", "alloy/module", "module header dropped"); continue; }
    if ((m = flat.match(/^open\s+([\w/]+)/))) { decls.push({ kind: "import", source: m[1]! }); continue; }
    if (/^(fact|assert|check|run)\b/.test(flat)) {
      decls.push({ kind: "native", source: flat, lang: "alloy" }); continue;
    }
    if ((m = flat.match(/^enum\s+([A-Za-z_][\w]*)\s*\{\s*([^}]*)\}/))) {
      decls.push({ kind: "enum", name: m[1]!, exported: true,
        variants: splitTop(m[2]!, ",") });
      continue;
    }
    if ((m = flat.match(/^(abstract\s+)?sig\s+([A-Za-z_][\w]*)\s*(?:extends\s+([A-Za-z_][\w]*)\s*)?(?:\{\s*([^}]*)\})?/))) {
      if (m[1]) once("T2", "alloy/abstract-sig", "abstract sig (no direct instances) has no IR equivalent");
      if (m[3]) once("T1", "alloy/sig-extends", `sig extends ${m[3]} dropped; inheritance not in IR`);
      const fields = m[4] ? splitTop(m[4], ",").map((f) => {
        const fm = trim(f).match(/^([A-Za-z_][\w]*)\s*:\s*(.+)$/);
        return fm ? { name: fm[1]!, type: alloyType(fm[2]!, once) } : { name: trim(f) };
      }) : [];
      decls.push({ kind: "struct", name: m[2]!, fields, exported: true });
      continue;
    }
    if ((m = flat.match(/^(fun|pred)\s+([A-Za-z_][\w.]*)\s*(?:\[([^\]]*)\])?\s*(?::\s*([^{]+?))?\s*\{([\s\S]*)\}\s*$/))) {
      const [, kind, name, paramsSrc, retSrc, bodySrc] = m as unknown as
        [string, string, string, string | undefined, string | undefined, string];
      const params: Param[] = paramsSrc ? splitTop(paramsSrc, ",").map((p) => {
        const pm = trim(p).match(/^([A-Za-z_][\w]*)\s*:\s*(.+)$/);
        return pm ? { name: pm[1]!, type: alloyType(pm[2]!, once) } : { name: trim(p) };
      }) : [];
      const ret = kind === "pred" ? T.bool : retSrc ? alloyType(retSrc, once) : T.void;
      if (kind === "pred") once("T1", "alloy/pred", "pred lifted as bool-returning fn");
      decls.push({ kind: "fn", name: name.split(".").pop()!, params, ret, exported: true,
        body: alloyBody(bodySrc, losses, once) });
      continue;
    }
    decls.push(nativeDecl(losses, "alloy", "decl", flat, "unrecognised Alloy declaration"));
  }
  return { module: { decls }, losses };
}
const alloyExprEmit = makeExpr({
  op: { "&&": "and", "||": "or" },
  calls: { select: "select" },
});
function emitAlloy(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "alloy", string: true, float: false, map: false,
    noStmts: ["while", "forRange", "forEach", "forC", "assign", "break", "continue"] }, losses);
  const ty = (t?: Type) => typeStr(t, {
    int: "Int", float: "Int", bool: "Bool", void: "Int", string: "String", any: "univ",
    arrayOf: (of) => `set ${of}`, optionOf: (of) => `lone ${of}`,
    mapOf: (k, v) => `${k} -> ${v}`,
  });
  const out: string[] = ["module slop"];
  const fmt = {
    letIn: (n: string, init: string, rest: string) => `let ${n} = ${init} | ${rest}`,
    ifElse: (c: string, t: string, e: string) => `${c} => ${t} else ${e}`,
  };
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`open ${d.source}`); break;
      case "const":
        once("T1", "alloy/const-as-fun", "const emitted as zero-arg fun (Alloy has no constants)");
        out.push(`fun ${d.name}: ${ty(d.type)} { ${alloyExprEmit(d.value)} }`); break;
      case "struct":
        out.push(`sig ${d.name} {\n${indent(d.fields.map((f) => `${f.name}: ${ty(f.type)}`).join(",\n"))}\n}`); break;
      case "enum": out.push(`enum ${d.name} { ${d.variants.join(", ")} }`); break;
      case "alias":
        once("T1", "alloy/alias", "alias emitted as sig with one field");
        out.push(`sig ${d.name} { value: ${ty(d.type)} }`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "native": out.push(d.lang === "alloy" ? d.source : `// slop T2 native ${d.lang}: ${d.source}`); break;
      case "doc": once("T2", "alloy/doc", "doc decl has no Alloy equivalent"); break;
      case "fn": {
        const body = bodyExpr(d.body, alloyExprEmit, fmt);
        if (body === null) {
          once("T2", "alloy/fn-body", `fn ${d.name} body is not a pure Alloy expression`);
          out.push(`// slop T2 fn ${d.name}`); break;
        }
        const params = d.params.length
          ? `[${d.params.map((p) => `${p.name}: ${ty(p.type)}`).join(", ")}]` : "";
        if (d.ret?.kind === "bool") {
          once("T1", "alloy/pred", "bool fn emitted as pred");
          out.push(`pred ${d.name}${params} { ${body} }`);
        } else {
          out.push(`fun ${d.name}${params}: ${ty(d.ret)} { ${body} }`);
        }
        break;
      }
    }
  }
  return { code: out.join("\n") + "\n", losses };
}
export const alloy = definePreset({
  schema: "slop.preset/1", id: "lang/alloy", name: "Alloy", extensions: ["als"],
  semantics: SEM.alloy, lift: liftAlloy, emit: emitAlloy,
});

// ============================================================ SMT-LIB ====
type Sexpr = string | Sexpr[];
function lexSexpr(src: string): Sexpr[] {
  const toks: string[] = []; let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === ";") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "(" || c === ")") { toks.push(c); i++; continue; }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; j++; }
      toks.push(src.slice(i, j + 1)); i = j + 1; continue;
    }
    let j = i;
    while (j < src.length && !/[\s()]/.test(src[j]!)) j++;
    toks.push(src.slice(i, j)); i = j;
  }
  let pos = 0;
  const parse = (): Sexpr => {
    const t = toks[pos++]!;
    if (t === "(") {
      const items: Sexpr[] = [];
      while (pos < toks.length && toks[pos] !== ")") items.push(parse());
      pos++;
      return items;
    }
    return t;
  };
  const out: Sexpr[] = [];
  while (pos < toks.length) out.push(parse());
  return out;
}
const sexprStr = (s: Sexpr): string =>
  Array.isArray(s) ? `(${s.map(sexprStr).join(" ")})` : s;
function smtType(s: Sexpr, once: Once): Type {
  if (typeof s === "string") {
    switch (s) {
      case "Int": return T.int;
      case "Bool": return T.bool;
      case "String": return T.string;
      case "Real": once("T1", "smtlib/real", "Real lowered to float (exactness lost)"); return T.float;
      default: return T.named(s);
    }
  }
  const head = s[0];
  if (head === "_" && s[1] === "BitVec") {
    once("T1", "smtlib/bitvec", `(_ BitVec ${s[2]}) lifted as IR int; width/bit semantics not in IR`);
    return T.int;
  }
  if (head === "Array" && s.length === 3)
    return T.map(smtType(s[1]!, once), smtType(s[2]!, once));
  if (typeof head === "string")
    return T.named(head, s.slice(1).map((a) => smtType(a, once)));
  return T.any;
}
function smtExpr(s: Sexpr, losses: Losses, once: Once): Expr {
  if (typeof s === "string") {
    if (/^-?\d+$/.test(s)) return { kind: "int", value: parseInt(s) };
    if (/^-?\d+\.\d+$/.test(s)) return { kind: "float", value: parseFloat(s) };
    if (s === "true") return { kind: "bool", value: true };
    if (s === "false") return { kind: "bool", value: false };
    if (s.startsWith('"')) {
      try { return { kind: "string", value: JSON.parse(s) as string }; }
      catch { return { kind: "string", value: s.slice(1, -1) }; }
    }
    if (s.startsWith("#x")) {
      once("T1", "smtlib/bitvec-literal", "bit-vector literal lifted as int");
      return { kind: "int", value: parseInt(s.slice(2), 16) };
    }
    if (s.startsWith("#b")) {
      once("T1", "smtlib/bitvec-literal", "bit-vector literal lifted as int");
      return { kind: "int", value: parseInt(s.slice(2), 2) };
    }
    return { kind: "name", name: s };
  }
  const [head, ...args] = s as [Sexpr, ...Sexpr[]];
  if (typeof head !== "string") {
    losses.t2("smtlib/expr", `unrecognised SMT term ${sexprStr(s)}`);
    return { kind: "native", source: sexprStr(s), lang: "smtlib" };
  }
  const bin = (op: string): Expr => args.length === 2
    ? { kind: "binary", op, left: smtExpr(args[0]!, losses, once), right: smtExpr(args[1]!, losses, once) }
    : args.map((a) => smtExpr(a, losses, once)).reduce((l, r) => ({ kind: "binary", op, left: l, right: r } as Expr));
  switch (head) {
    case "+": return bin("+");
    case "*": return bin("*");
    case "-": return args.length === 1
      ? { kind: "unary", op: "-", expr: smtExpr(args[0]!, losses, once) } : bin("-");
    case "div": return bin("/");
    case "mod": return bin("%");
    case "=": return bin("==");
    case "distinct":
      if (args.length === 2) return bin("!=");
      once("T1", "smtlib/distinct", "n-ary distinct preserved as call");
      return { kind: "call", callee: { kind: "name", name: "distinct" },
        args: args.map((a) => smtExpr(a, losses, once)) };
    case "<": case "<=": case ">": case ">=": return bin(head);
    case "and": return bin("&&");
    case "or": return bin("||");
    case "not": return { kind: "unary", op: "!", expr: smtExpr(args[0]!, losses, once) };
    case "=>":
      once("T1", "smtlib/implies", "=> implication lowered to (!a || b)");
      return { kind: "binary", op: "||",
        left: { kind: "unary", op: "!", expr: smtExpr(args[0]!, losses, once) },
        right: smtExpr(args[1]!, losses, once) };
    case "xor":
      once("T1", "smtlib/xor", "xor preserved as call");
      return { kind: "call", callee: { kind: "name", name: "xor" },
        args: args.map((a) => smtExpr(a, losses, once)) };
    case "ite":
      return { kind: "call", callee: { kind: "name", name: "select" },
        args: [smtExpr(args[1]!, losses, once), smtExpr(args[2]!, losses, once),
          smtExpr(args[0]!, losses, once)] };
    case "let": {
      // (let ((x e)) body) in expr position: inline single binding as call-free
      // substitution is unsafe in general; represent as lambda application.
      const bindings = args[0] as Sexpr[];
      once("T1", "smtlib/let", "let binding lifted as lambda application");
      const params = bindings.map((b) => ({ name: (b as Sexpr[])[0] as string }));
      return { kind: "call",
        callee: { kind: "lambda", params, body: smtExpr(args[1]!, losses, once) },
        args: bindings.map((b) => smtExpr((b as Sexpr[])[1]!, losses, once)) };
    }
    case "forall": case "exists":
      losses.t2("smtlib/quantifier", `${head} quantified formula is a spec, native-only`);
      return { kind: "native", source: sexprStr(s), lang: "smtlib" };
    case "match":
      losses.t2("smtlib/match", "datatype match is native-only in this subset");
      return { kind: "native", source: sexprStr(s), lang: "smtlib" };
    case "select":
      once("T1", "smtlib/array-select", "array select lifted as index");
      return { kind: "index", object: smtExpr(args[0]!, losses, once),
        index: smtExpr(args[1]!, losses, once) };
    case "store":
      once("T1", "smtlib/array-store", "array store preserved as store() call; functional update not in IR");
      return { kind: "call", callee: { kind: "name", name: "store" },
        args: args.map((a) => smtExpr(a, losses, once)) };
    default:
      if (head.startsWith("bv")) {
        once("T1", "smtlib/bitvec-op", `${head} preserved as call; bit-vector semantics not in IR`);
      }
      return { kind: "call", callee: { kind: "name", name: head },
        args: args.map((a) => smtExpr(a, losses, once)) };
  }
}
function liftSmt(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const decls: Decl[] = [];
  for (const form of lexSexpr(source)) {
    if (!Array.isArray(form) || typeof form[0] !== "string") continue;
    const head = form[0];
    const native = (construct: string, msg: string) =>
      decls.push(nativeDecl(losses, "smtlib", construct, sexprStr(form), msg));
    switch (head) {
      case "set-logic":
        once("T1", "smtlib/set-logic", `set-logic ${form[1]} dropped; theory choice not in IR`); break;
      case "set-option": case "set-info":
        once("T1", "smtlib/set-option", `${head} dropped`); break;
      case "define-fun": {
        const name = form[1] as string;
        const params = (form[2] as Sexpr[]).map((p) => {
          const pair = p as Sexpr[];
          return { name: pair[0] as string, type: smtType(pair[1]!, once) };
        });
        const ret = smtType(form[3]!, once);
        decls.push({ kind: "fn", name, params, ret, exported: true,
          body: [{ kind: "return", value: smtExpr(form[4]!, losses, once) }] });
        break;
      }
      case "define-const":
        decls.push({ kind: "const", name: form[1] as string, exported: true,
          type: smtType(form[2]!, once), value: smtExpr(form[3]!, losses, once) });
        break;
      case "declare-const": case "declare-fun":
        native("uninterpreted", `${head} declares an uninterpreted symbol; no IR value/body exists`);
        break;
      case "declare-sort":
        native("declare-sort", "uninterpreted sort declaration has no IR equivalent"); break;
      case "declare-datatype": case "declare-datatypes": {
        const name = form[1] as string;
        const ctors = (head === "declare-datatype" ? form[2] : (form[2] as Sexpr[])[0]) as Sexpr[];
        const ctorList = Array.isArray(ctors) ? ctors : [];
        if (ctorList.length && ctorList.every((c) =>
            Array.isArray(c) && c.length === 1 && typeof c[0] === "string")) {
          decls.push({ kind: "enum", name, exported: true,
            variants: ctorList.map((c) => (c as Sexpr[])[0] as string) });
        } else if (ctorList.length === 1 && Array.isArray(ctorList[0])) {
          const fields = (ctorList[0] as Sexpr[]).slice(1).map((f) => {
            const pair = f as Sexpr[];
            return { name: pair[0] as string, type: smtType(pair[1]!, once) };
          });
          decls.push({ kind: "struct", name, fields, exported: true });
        } else {
          native("datatype", "datatype with payload constructors is native-only");
        }
        break;
      }
      case "assert":
        native("assert", "assert is a proof obligation / solver constraint, native-only"); break;
      case "check-sat": case "check-sat-assuming": case "get-model": case "get-value":
      case "get-proof": case "get-unsat-core": case "push": case "pop": case "reset":
      case "exit": case "echo":
        native("solver-command", `${head} is a solver command, not a definition`); break;
      case "define-fun-rec": case "define-funs-rec":
        native("recursive-def", "recursive define-fun-rec is native-only in this subset"); break;
      default:
        native("command", `SMT-LIB command ${head} not lifted`);
    }
  }
  return { module: { decls }, losses };
}
function smtExprEmit(e: Expr, once: Once): string {
  switch (e.kind) {
    case "int": return e.value < 0 ? `(- ${-e.value})` : String(e.value);
    case "float": return String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return JSON.stringify(e.value);
    case "null": once("T2", "smtlib/null", "no null in SMT-LIB subset"); return "0";
    case "name": return e.name;
    case "array":
      once("T2", "smtlib/array-literal", "array literal needs a theory encoding, not synthesized");
      return "0";
    case "map":
      once("T2", "smtlib/map-literal", "map literal needs a theory encoding, not synthesized");
      return "0";
    case "interp":
      once("T2", "smtlib/interp", "string interpolation not in SMT-LIB subset"); return '""';
    case "binary": {
      const ops: Record<string, string> = {
        "+": "+", "-": "-", "*": "*", "/": "div", "%": "mod", "==": "=",
        "<": "<", "<=": "<=", ">": ">", ">=": ">=", "&&": "and", "||": "or",
      };
      if (e.op === "!=")
        return `(distinct ${smtExprEmit(e.left, once)} ${smtExprEmit(e.right, once)})`;
      const op = ops[e.op];
      if (!op) {
        once("T2", "smtlib/operator", `operator ${e.op} not in SMT-LIB subset`);
        return "0";
      }
      return `(${op} ${smtExprEmit(e.left, once)} ${smtExprEmit(e.right, once)})`;
    }
    case "unary":
      return e.op === "!" ? `(not ${smtExprEmit(e.expr, once)})`
        : `(- ${smtExprEmit(e.expr, once)})`;
    case "call":
      if (e.callee.kind === "name" && e.callee.name === "select" && e.args.length === 3)
        return `(ite ${smtExprEmit(e.args[2]!, once)} ${smtExprEmit(e.args[0]!, once)} ${smtExprEmit(e.args[1]!, once)})`;
      if (e.callee.kind === "name")
        return `(${e.callee.name}${e.args.map((a) => " " + smtExprEmit(a, once)).join("")})`;
      once("T2", "smtlib/indirect-call", "indirect call not in SMT-LIB subset");
      return "0";
    case "member":
      once("T1", "smtlib/member", "member access emitted as selector call");
      return `(${e.name} ${smtExprEmit(e.object, once)})`;
    case "index":
      once("T1", "smtlib/array-select", "index emitted as array select");
      return `(select ${smtExprEmit(e.object, once)} ${smtExprEmit(e.index, once)})`;
    case "lambda":
      once("T2", "smtlib/lambda", "lambda not in SMT-LIB subset (no higher-order sorts)");
      return "0";
    case "await": once("T2", "smtlib/await", "no async in SMT-LIB"); return "0";
    case "native": return e.lang === "smtlib" ? e.source : `; slop T2 native ${e.lang}: ${e.source}`;
  }
}
function emitSmt(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "smtlib", string: true, float: true, map: false,
    noStmts: ["while", "forRange", "forEach", "forC", "assign", "break", "continue"] }, losses);
  const ty = (t?: Type) => typeStr(t, {
    int: "Int", float: "Real", bool: "Bool", void: "Int", string: "String", any: "Int",
    arrayOf: (of) => `(Array Int ${of})`, optionOf: (of) => of,
    mapOf: (k, v) => `(Array ${k} ${v})`,
  });
  const fmt = {
    letIn: (n: string, init: string, rest: string) => `(let ((${n} ${init})) ${rest})`,
    ifElse: (c: string, t: string, e: string) => `(ite ${c} ${t} ${e})`,
  };
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        once("T1", "smtlib/import", "import dropped (SMT-LIB has no imports in this subset)"); break;
      case "const":
        out.push(`(define-const ${d.name} ${ty(d.type)} ${smtExprEmit(d.value, once)})`); break;
      case "struct":
        out.push(`(declare-datatype ${d.name} ((mk-${d.name} ${d.fields.map((f) => `(${f.name} ${ty(f.type)})`).join(" ")})))`);
        break;
      case "enum":
        out.push(`(declare-datatype ${d.name} (${d.variants.map((v) => `(${v})`).join(" ")}))`);
        break;
      case "alias":
        once("T1", "smtlib/alias", "alias emitted as define-sort");
        out.push(`(define-sort ${d.name} () ${ty(d.type)})`); break;
      case "comment": out.push(`; ${d.text}`); break;
      case "native":
        out.push(d.lang === "smtlib" ? d.source : `; slop T2 native ${d.lang}: ${d.source}`); break;
      case "doc": once("T2", "smtlib/doc", "doc decl has no SMT-LIB equivalent"); break;
      case "fn": {
        const body = bodyExpr(d.body, (e) => smtExprEmit(e, once), fmt);
        if (body === null) {
          once("T2", "smtlib/fn-body", `fn ${d.name} body is not a pure SMT term`);
          out.push(`; slop T2 fn ${d.name}`); break;
        }
        out.push(`(define-fun ${d.name} (${d.params.map((p) => `(${p.name} ${ty(p.type)})`).join(" ")}) ${ty(d.ret)} ${body})`);
        break;
      }
    }
  }
  return { code: out.join("\n") + "\n", losses };
}
export const smtlib = definePreset({
  schema: "slop.preset/1", id: "lang/smtlib", name: "SMT-LIB", extensions: ["smt2"],
  semantics: SEM.smt, lift: liftSmt, emit: emitSmt,
});

// ========================================================== K Framework ====
const K_TYPES: Record<string, Type> = {
  Int: T.int, Bool: T.bool, String: T.string, Float: T.float,
};
function kType(s: string, once: Once): Type {
  const t = trim(s);
  if (K_TYPES[t]) return K_TYPES[t]!;
  if (t === "List") { once("T1", "k/list", "K List lifted as array"); return T.array(T.any); }
  if (t === "Map") { once("T1", "k/map", "K Map lifted as map"); return T.map(T.any, T.any); }
  if (t === "Set") { once("T1", "k/set", "K Set lifted as array"); return T.array(T.any); }
  return T.named(t);
}
function kExpr(src: string, losses: Losses, once: Once): Expr {
  let s = trim(src)
    .replace(/\+Int\b/g, "+").replace(/-Int\b/g, "-").replace(/\*Int\b/g, "*")
    .replace(/\/Int\b/g, "/").replace(/%Int\b/g, "%")
    .replace(/==Int\b/g, "==").replace(/=Int\b/g, "==").replace(/<Int\b/g, "<")
    .replace(/<=Int\b/g, "<=").replace(/>Int\b/g, ">").replace(/>=Int\b/g, ">=")
    .replace(/andBool\b/g, "&&").replace(/orBool\b/g, "||")
    .replace(/notBool\b/g, "!").replace(/\+String\b/g, "+")
    .replace(/#if\b/g, "if").replace(/#then\b/g, "then").replace(/#else\b/g, "else")
    .replace(/#fi\b/g, "");
  const ifM = s.match(/^if\s+([\s\S]+?)\s+then\s+([\s\S]+?)\s+else\s+([\s\S]+)$/);
  if (ifM) return { kind: "call", callee: { kind: "name", name: "select" },
    args: [kExpr(ifM[2]!, losses, once), kExpr(ifM[3]!, losses, once),
      kExpr(ifM[1]!, losses, once)] };
  // K variables are Capitalized; IR names lowercase-first
  s = s.replace(/\b([A-Z][A-Za-z0-9_]*)(?::[A-Za-z]+)?\b/g, (m, name) =>
    /^(Int|Bool|String|Float|List|Map|Set)$/.test(name) ? name
      : name[0]!.toLowerCase() + name.slice(1));
  return parseExprStr(s, { lang: "k", types: K_TYPES }, losses);
}
function liftK(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const src = stripComments(source, ["//"], [["/*", "*/"]]);
  const decls: Decl[] = [];
  // function syntax: syntax Int ::= add(Int, Int) [function]
  const fnSigs = new Map<string, { ret: Type; params: Type[] }>();
  const lines = src.split("\n").map(trim).filter(Boolean);
  const rules = new Map<string, { params: string[]; body: string }>();
  for (const line of lines) {
    let m: RegExpMatchArray | null;
    if (/^(module|endmodule)\b/.test(line)) {
      once("T1", "k/module", "module wrapper dropped"); continue;
    }
    if ((m = line.match(/^imports\s+([A-Za-z_][\w-]*)/))) {
      decls.push({ kind: "import", source: m[1]! }); continue;
    }
    if ((m = line.match(/^syntax\s+([A-Za-z_][\w]*)\s*::=\s*([a-z_][\w]*)\(([^)]*)\)\s*\[function\]/))) {
      fnSigs.set(m[2]!, { ret: kType(m[1]!, once),
        params: m[3]!.trim() ? splitTop(m[3]!, ",").map((t) => kType(t, once)) : [] });
      continue;
    }
    if ((m = line.match(/^syntax\s+([A-Z][\w]*)\s*::=\s*((?:"[^"]*"\s*(?:\|\s*)?)+)$/))) {
      once("T1", "k/enum-syntax", "enum syntax productions lifted as enum");
      decls.push({ kind: "enum", name: m[1]!, exported: true,
        variants: [...m[2]!.matchAll(/"([^"]*)"/g)].map((x) => x[1]!) });
      continue;
    }
    if ((m = line.match(/^syntax\s+([A-Z][\w]*)\s*::=\s*([a-z_][\w]*)\(([^)]*)\)\s*$/))) {
      once("T1", "k/struct-syntax", "constructor syntax lifted as struct; field names synthesized f0..");
      const types = m[3]!.trim() ? splitTop(m[3]!, ",").map((t) => kType(t, once)) : [];
      decls.push({ kind: "struct", name: m[1]!, exported: true,
        fields: types.map((type, i) => ({ name: `f${i}`, type })) });
      continue;
    }
    if (/^syntax\b/.test(line)) {
      decls.push(nativeDecl(losses, "k", "syntax", line,
        "grammar syntax production (non-function) has no IR equivalent"));
      continue;
    }
    if ((m = line.match(/^rule\s+([a-z_][\w]*)\(([^)]*)\)\s*=>\s*([\s\S]+)$/))) {
      const params = m[2]!.trim() ? splitTop(m[2]!, ",").map((p) =>
        trim(p.split(":")[0]!)) : [];
      if (/\b(requires|ensures)\b/.test(m[3]!)) {
        decls.push(nativeDecl(losses, "k", "rule-side-condition", line,
          "rule requires/ensures side condition is proof, native-only"));
        continue;
      }
      rules.set(m[1]!, { params, body: trim(m[3]!) });
      continue;
    }
    if (/^rule\b/.test(line)) {
      decls.push(nativeDecl(losses, "k", "rewrite-rule", line,
        "rewrite rule (configuration transition) has no IR equivalent"));
      continue;
    }
    if (/^configuration\b/.test(line) || /<[a-z][\w-]*>/.test(line)) {
      decls.push(nativeDecl(losses, "k", "configuration", line,
        "configuration/cell structure has no IR equivalent"));
      continue;
    }
    if (/^context\b/.test(line)) {
      decls.push(nativeDecl(losses, "k", "context", line,
        "evaluation context (strictness) has no IR equivalent"));
      continue;
    }
    if (/^claim\b/.test(line)) {
      decls.push(nativeDecl(losses, "k", "claim", line,
        "claim is a proof obligation (reachability), native-only"));
      continue;
    }
    decls.push(nativeDecl(losses, "k", "decl", line, "unrecognised K declaration"));
  }
  for (const [name, sig] of fnSigs) {
    const rule = rules.get(name);
    if (!rule) {
      decls.push(nativeDecl(losses, "k", "function-no-rule",
        `syntax ${name} [function]`, "function syntax without a defining rule is native-only"));
      continue;
    }
    const params = sig.params.map((type, i) => ({
      name: (rule.params[i] ?? `P${i}`).replace(/^([A-Z])/, (c) => c.toLowerCase()), type }));
    const body: Stmt[] = [{ kind: "return", value: kExpr(rule.body, losses, once) }];
    if (params.length === 0) {
      decls.push({ kind: "const", name, type: sig.ret, exported: true,
        value: (body[0] as Extract<Stmt, { kind: "return" }>).value! });
    } else {
      decls.push({ kind: "fn", name, params, ret: sig.ret, exported: true, body });
    }
    rules.delete(name);
  }
  for (const [name, rule] of rules) {
    decls.push(nativeDecl(losses, "k", "rule-no-syntax",
      `rule ${name}(${rule.params.join(", ")}) => ${rule.body}`,
      "function rule without [function] syntax declaration is native-only"));
  }
  return { module: { decls }, losses };
}
const kExprEmitBase = makeExpr({
  op: { "+": "+Int", "-": "-Int", "*": "*Int", "/": "/Int", "%": "%Int",
    "==": "==Int", "<": "<Int", "<=": "<=Int", ">": ">Int", ">=": ">=Int",
    "&&": "andBool", "||": "orBool", "!=": "=/=Int" },
});
function kExprEmit(e: Expr, once: Once): string {
  // capitalize variable names (K convention), leave calls/types alone
  const cap = (x: Expr): Expr => {
    if (x.kind === "name" && /^[a-z]/.test(x.name))
      return { kind: "name", name: x.name[0]!.toUpperCase() + x.name.slice(1) };
    if (x.kind === "binary") return { ...x, left: cap(x.left), right: cap(x.right) };
    if (x.kind === "unary") return { ...x, expr: cap(x.expr) };
    if (x.kind === "call") return { ...x, args: x.args.map(cap) };
    if (x.kind === "member") return { ...x, object: cap(x.object) };
    if (x.kind === "index") return { ...x, object: cap(x.object), index: cap(x.index) };
    if (x.kind === "array") return { ...x, items: x.items.map(cap) };
    return x;
  };
  if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "select" && e.args.length === 3)
    return `#if ${kExprEmit(e.args[2]!, once)} #then ${kExprEmit(e.args[0]!, once)} #else ${kExprEmit(e.args[1]!, once)} #fi`;
  return kExprEmitBase(cap(e));
}
function emitK(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "k", string: true, float: true, map: false,
    noStmts: ["while", "forRange", "forEach", "forC", "assign", "break", "continue"] }, losses);
  const ty = (t?: Type) => typeStr(t, {
    int: "Int", float: "Float", bool: "Bool", void: "Int", string: "String", any: "Int",
    arrayOf: () => "List", optionOf: (of) => of, mapOf: () => "Map",
  });
  const fmt = {
    letIn: (n: string, init: string, rest: string) => {
      once("T2", "k/let", "let-in has no K function-rule form in this subset");
      return rest;
    },
    ifElse: (c: string, t: string, e: string) => `#if ${c} #then ${t} #else ${e} #fi`,
  };
  const out: string[] = ["module SLOP"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`  imports ${d.source}`); break;
      case "const":
        once("T1", "k/const-as-function", "const emitted as zero-arg [function] (K has no constants)");
        out.push(`  syntax ${ty(d.type)} ::= ${d.name}() [function]`);
        out.push(`  rule ${d.name}() => ${kExprEmit(d.value, once)}`);
        break;
      case "struct":
        once("T1", "k/struct-syntax", "struct emitted as constructor syntax; field names not in K syntax");
        out.push(`  syntax ${d.name} ::= ${d.name.toLowerCase()}(${d.fields.map((f) => ty(f.type)).join(", ")})`);
        break;
      case "enum":
        once("T1", "k/enum-syntax", "enum emitted as syntax productions");
        out.push(`  syntax ${d.name} ::= ${d.variants.map((v) => JSON.stringify(v)).join(" | ")}`);
        break;
      case "alias":
        once("T1", "k/alias", "alias emitted as syntax sort alias");
        out.push(`  syntax ${d.name} ::= ${ty(d.type)}`);
        break;
      case "comment": out.push(`  // ${d.text}`); break;
      case "native":
        out.push(d.lang === "k" ? `  ${d.source}` : `  // slop T2 native ${d.lang}: ${d.source}`); break;
      case "doc": once("T2", "k/doc", "doc decl has no K equivalent"); break;
      case "fn": {
        const body = bodyExpr(d.body, (e) => kExprEmit(e, once), fmt);
        if (body === null) {
          once("T2", "k/fn-body", `fn ${d.name} body is not a pure K term`);
          out.push(`  // slop T2 fn ${d.name}`); break;
        }
        out.push(`  syntax ${ty(d.ret)} ::= ${d.name}(${d.params.map((p) => ty(p.type)).join(", ")}) [function]`);
        out.push(`  rule ${d.name}(${d.params.map((p) =>
          `${p.name[0]!.toUpperCase() + p.name.slice(1)}:${ty(p.type)}`).join(", ")}) => ${body}`);
        break;
      }
    }
  }
  out.push("endmodule");
  return { code: out.join("\n") + "\n", losses };
}
export const kFramework = definePreset({
  schema: "slop.preset/1", id: "lang/k-framework", name: "K Framework", extensions: ["k"],
  semantics: SEM.k, lift: liftK, emit: emitK,
});

// ================================================================ Why3 ====
const WHY3_TYPES: Record<string, Type> = {
  int: T.int, bool: T.bool, string: T.string,
};
function why3Type(s: string, once: Once): Type {
  const t = trim(s).replace(/^\(|\)$/g, "");
  if (WHY3_TYPES[t]) return WHY3_TYPES[t]!;
  if (t === "real") { once("T1", "why3/real", "real lowered to float (exactness lost)"); return T.float; }
  const arr = t.match(/^array\s+(.+)$/);
  if (arr) return T.array(why3Type(arr[1]!, once));
  const opt = t.match(/^option\s+(.+)$/);
  if (opt) return T.option(why3Type(opt[1]!, once));
  const map = t.match(/^map\s+(\S+)\s+(.+)$/);
  if (map) return T.map(why3Type(map[1]!, once), why3Type(map[2]!, once));
  if (t.startsWith("'")) return T.any;
  const words = t.split(/\s+/);
  return T.named(words[words.length - 1]!,
    words.length > 1 ? words.slice(0, -1).map((w) => why3Type(w, once)) : undefined);
}
const WHY3_CFG: LiftCfg = {
  lang: "why3", types: WHY3_TYPES,
  opMap: { and: "&&", or: "||", not: "!" },
  primaryHook: (p, once) => {
    if (p.is("!")) { // deref !x
      p.next();
      once("T1", "why3/deref", "!x deref bridged to x; ref cell not in IR");
      return p.parseUnary();
    }
    if (p.is("ref")) {
      p.next();
      once("T1", "why3/ref", "ref cell bridged to value");
      return p.parseUnary();
    }
    return null;
  },
};
function why3Expr(src: string, losses: Losses): Expr {
  return parseExprStr(src.replace(/\bdiv\b/g, "/").replace(/\bmod\b/g, "%"), WHY3_CFG, losses);
}
function why3Body(src: string, losses: Losses, once: Once): Stmt[] {
  let s = trim(src).replace(/^begin\s+/, "").replace(/\s+end$/, "");
  // spec clauses inside body
  for (const kw of ["invariant", "variant", "assert", "assume"]) {
    const re = new RegExp(`\\b${kw}\\s*\\{[^}]*\\}`, "g");
    if (re.test(s)) {
      once("T2", `why3/${kw}`, `${kw} clause is proof, native-only`);
      s = s.replace(re, " ");
    }
  }
  const out: Stmt[] = [];
  // split top-level sequence on ;
  const parts = splitTop(s, ";");
  parts.forEach((part, idx) => {
    const p = trim(part);
    if (!p) return;
    let m: RegExpMatchArray | null;
    if ((m = p.match(/^let\s+(?:rec\s+)?([A-Za-z_][\w']*)\s*(?::\s*([^=]+?))?\s*=\s*([\s\S]+?)\s+in\s+([\s\S]+)$/))) {
      out.push({ kind: "let", name: m[1]!, mutable: false,
        type: m[2] ? why3Type(m[2], once) : undefined, init: why3Expr(m[3]!, losses) });
      out.push(...why3Body(m[4]!, losses, once));
      return;
    }
    if ((m = p.match(/^while\s+([\s\S]+?)\s+do\s+([\s\S]+?)\s+done$/))) {
      out.push({ kind: "while", cond: why3Expr(m[1]!, losses),
        body: why3Body(m[2]!, losses, once) });
      return;
    }
    if ((m = p.match(/^if\s+([\s\S]+?)\s+then\s+([\s\S]+?)\s+else\s+([\s\S]+)$/))) {
      out.push({ kind: "if", cond: why3Expr(m[1]!, losses),
        then: why3Body(m[2]!, losses, once), else: why3Body(m[3]!, losses, once) });
      return;
    }
    if ((m = p.match(/^for\s+([A-Za-z_][\w']*)\s*=\s*([\s\S]+?)\s+(to|downto)\s+([\s\S]+?)\s+do\s+([\s\S]+?)\s+done$/))) {
      if (m[3] === "downto") {
        once("T2", "why3/for-downto", "for downto has no IR for-range equivalent");
        out.push({ kind: "native", source: p, lang: "why3" });
        return;
      }
      out.push({ kind: "forRange", name: m[1]!, from: why3Expr(m[2]!, losses),
        to: why3Expr(m[4]!, losses), inclusive: true, body: why3Body(m[5]!, losses, once) });
      return;
    }
    if ((m = p.match(/^([A-Za-z_][\w']*)\s*:=\s*([\s\S]+)$/))) {
      out.push({ kind: "assign", target: { kind: "name", name: m[1]! }, op: "=",
        value: why3Expr(m[2]!, losses) });
      return;
    }
    if (idx === parts.length - 1) {
      out.push({ kind: "return", value: why3Expr(p, losses) });
    } else {
      out.push({ kind: "expr", expr: why3Expr(p, losses) });
    }
  });
  return out;
}
function liftWhy3(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const src = stripComments(source, [], [["(*", "*)"]]);
  const decls: Decl[] = [];
  runScans(src, [
    [/^\s*(lemma|goal|axiom)\b/m, "T2", "why3/lemma", "lemma/goal/axiom is proof, native-only"],
    [/^\s*predicate\b/m, "T2", "why3/predicate", "predicate (logic) is proof, native-only"],
    [/\bghost\b/, "T2", "why3/ghost", "ghost code/variable is proof-only, native-only"],
    [/\bval\b/, "T2", "why3/val", "val declaration (spec without body) is native-only"],
    [/^\s*exception\b/m, "T2", "why3/exception", "exception declaration has no IR equivalent"],
  ], once);
  const headRe = /^(use|clone|type|let|function|predicate|lemma|goal|axiom|val|exception)\b/;
  const rawLines = src.split("\n").filter((l) =>
    !/^\s*(module|theory)\b/.test(l) && trim(l) !== "end");
  if (/^\s*(module|theory)\b/m.test(src)) once("T1", "why3/module", "module/theory wrapper dropped");
  const headIndents = rawLines.filter((l) => headRe.test(trim(l)))
    .map((l) => l.length - l.trimStart().length);
  const minIndent = headIndents.length ? Math.min(...headIndents) : 0;
  const chunks: string[] = []; let cur: string[] = [];
  for (const line of rawLines) {
    const ind = line.length - line.trimStart().length;
    if (line.trim() && ind <= minIndent && headRe.test(trim(line)) && cur.some((l) => l.trim())) {
      chunks.push(cur.join("\n")); cur = [line];
    } else cur.push(line);
  }
  if (cur.some((l) => l.trim())) chunks.push(cur.join("\n"));
  for (const chunk of chunks) {
    const flat = chunk.split("\n").map(trim).filter(Boolean).join(" ");
    if (!flat) continue;
    let m: RegExpMatchArray | null;
    if (flat === "end") continue;
    if ((m = flat.match(/^(?:use|clone)\s+(?:import\s+)?([\w.]+)/))) {
      decls.push({ kind: "import", source: m[1]! }); continue;
    }
    if (/^(lemma|goal|axiom|predicate|val|exception)\b/.test(flat)) {
      decls.push({ kind: "native", source: flat, lang: "why3" }); continue;
    }
    if ((m = flat.match(/^type\s+([A-Za-z_][\w']*)\s*(?:'[\w']+\s*)?=\s*([\s\S]+)$/))) {
      const [, name, rhs] = m as unknown as [string, string, string];
      const record = trim(rhs).match(/^\{\s*([\s\S]+)\}$/);
      if (record) {
        const fields = splitTop(record[1]!, ";").map((f) => {
          const fm = trim(f).match(/^(?:mutable\s+)?([A-Za-z_][\w']*)\s*:\s*(.+)$/);
          if (/^mutable\b/.test(trim(f)))
            once("T1", "why3/mutable-field", "mutable record field dropped to plain field");
          return fm ? { name: fm[1]!, type: why3Type(fm[2]!, once) } : { name: trim(f) };
        });
        decls.push({ kind: "struct", name, fields, exported: true });
      } else if (rhs.includes("|")) {
        const ctors = splitTop(rhs, "|").map(trim).filter(Boolean);
        if (ctors.every((c) => /^[A-Z][\w']*$/.test(c)))
          decls.push({ kind: "enum", name, variants: ctors, exported: true });
        else decls.push(nativeDecl(losses, "why3", "type", flat,
          "variant type with payload constructors is native-only"));
      } else {
        decls.push({ kind: "alias", name, type: why3Type(rhs, once) });
      }
      continue;
    }
    if ((m = flat.match(/^(let|function)\s+(?:rec\s+)?([A-Za-z_][\w']*)\s*([\s\S]*)$/))) {
      const [, kw, name, rest] = m as unknown as [string, string, string, string];
      if (kw === "function")
        once("T1", "why3/logic-function", "logic function lifted as computational fn; totality/spec not in IR");
      // split signature / body at top-level =
      const eqIdx = topIndex(rest, "=");
      const sigPart = eqIdx >= 0 ? rest.slice(0, eqIdx) : rest;
      let bodySrc = eqIdx >= 0 ? rest.slice(eqIdx + 1) : "";
      // spec clauses in signature
      for (const spec of ["requires", "ensures", "variant", "reads", "writes", "raises"]) {
        if (new RegExp(`\\b${spec}\\b`).test(sigPart) || new RegExp(`\\b${spec}\\s*\\{`).test(bodySrc)) {
          once("T2", `why3/${spec}`, `${spec} spec clause is proof, native-only`);
        }
      }
      const cleanSig = sigPart
        .replace(/\b(requires|ensures|variant|reads|writes|raises)\s*\{[^}]*\}/g, " ")
        .replace(/\b(requires|ensures|variant)\b[\s\S]*$/, " ");
      // params: (a b: int) (c: bool) or bare names; ret after last :
      const params: Param[] = [];
      let sig = trim(cleanSig);
      for (;;) {
        const bm = sig.match(/^\(([^)]*)\)\s*/);
        if (!bm) break;
        const inner = bm[1]!;
        const colon = topIndex(inner, ":");
        if (colon >= 0) {
          const type = why3Type(inner.slice(colon + 1), once);
          for (const n of trim(inner.slice(0, colon)).split(/\s+/).filter(Boolean))
            params.push({ name: n, type });
        } else {
          for (const n of trim(inner).split(/\s+/).filter(Boolean)) params.push({ name: n });
        }
        sig = trim(sig.slice(bm[0].length));
      }
      const bare = sig.match(/^((?:[A-Za-z_][\w']*\s+)+)(?=:)/);
      if (bare) {
        for (const n of trim(bare[1]!).split(/\s+/)) params.push({ name: n });
        sig = trim(sig.slice(bare[0].length));
      }
      const ret = sig.startsWith(":") ? why3Type(sig.slice(1), once) : undefined;
      bodySrc = trim(bodySrc);
      if (params.length === 0 && bodySrc && !/\b(while|:=)\b/.test(bodySrc)) {
        decls.push({ kind: "const", name, type: ret, exported: true,
          value: why3Expr(bodySrc, losses) });
      } else {
        decls.push({ kind: "fn", name, params, ret, exported: true,
          body: why3Body(bodySrc, losses, once) });
      }
      continue;
    }
    decls.push(nativeDecl(losses, "why3", "decl", flat, "unrecognised Why3 declaration"));
  }
  return { module: { decls }, losses };
}
function emitWhy3(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "why3", string: true, float: true, map: false }, losses);
  const ty = (t?: Type) => typeStr(t, {
    int: "int", float: "real", bool: "bool", void: "unit", string: "string", any: "int",
    arrayOf: (of) => `array ${of}`, optionOf: (of) => `option ${of}`,
    mapOf: (k, v) => `map ${k} ${v}`,
  });
  const expr = makeExpr({ op: { "&&": "&&", "||": "||" } });
  const fmt = {
    letIn: (n: string, init: string, rest: string) => `let ${n} = ${init} in ${rest}`,
    ifElse: (c: string, t: string, e: string) => `if ${c} then ${t} else ${e}`,
  };
  const out: string[] = ["module Slop"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`  use ${d.source}`); break;
      case "const":
        out.push(`  let ${d.name}${d.type ? ` : ${ty(d.type)}` : ""} = ${expr(d.value)}`); break;
      case "struct":
        out.push(`  type ${d.name} = { ${d.fields.map((f) => `${f.name} : ${ty(f.type)}`).join("; ")} }`);
        break;
      case "enum":
        out.push(`  type ${d.name} = ${d.variants.join(" | ")}`); break;
      case "alias": out.push(`  type ${d.name} = ${ty(d.type)}`); break;
      case "comment": out.push(`  (* ${d.text} *)`); break;
      case "native":
        out.push(d.lang === "why3" ? `  ${d.source}` : `  (* slop T2 native ${d.lang}: ${d.source} *)`);
        break;
      case "doc": once("T2", "why3/doc", "doc decl has no Why3 equivalent"); break;
      case "fn": {
        const imperative = d.body.some((s) =>
          ["while", "assign", "forRange", "forEach", "break", "continue"].includes(s.kind));
        const params = d.params.map((p) => `(${p.name} : ${ty(p.type)})`).join(" ");
        const head = `  let ${d.name}${params ? " " + params : ""}${d.ret ? ` : ${ty(d.ret)}` : ""} =`;
        if (!imperative) {
          const body = bodyExpr(d.body, expr, fmt);
          if (body === null) {
            once("T2", "why3/fn-body", `fn ${d.name} body is not a pure Why3 expression`);
            out.push(`  (* slop T2 fn ${d.name} *)`); break;
          }
          out.push(`${head} ${body}`);
          break;
        }
        // imperative: mutable lets become refs, reads become !x
        const mutables = new Set(d.body
          .filter((s) => s.kind === "let" && s.mutable)
          .map((s) => (s as Extract<Stmt, { kind: "let" }>).name));
        const deref = (e: Expr): Expr => {
          const clone = JSON.parse(JSON.stringify(e)) as Expr;
          walk(clone, (o) => {
            if (o.kind === "name" && mutables.has(o.name as string)) o.name = `!${o.name}`;
          });
          return clone;
        };
        const stmts = makeStmts({
          expr: (e) => expr(deref(e)), type: ty, semi: ";",
          letDecl: (s, ex) => s.mutable
            ? `let ${s.name} = ref ${s.init ? ex(s.init) : "0"} in`
            : `let ${s.name}${s.type ? ` : ${ty(s.type)}` : ""} = ${s.init ? ex(s.init) : "0"} in`,
          ifStmt: (cond, then, els) =>
            `if ${cond} then begin\n${indent(then)}\nend${els !== undefined ? ` else begin\n${indent(els)}\nend` : ""}`,
          whileStmt: (cond, body) => `while ${cond} do\n${indent(body)}\ndone`,
          forRange: (s, body) =>
            `for ${s.name} = ${expr(deref(s.from))} to ${expr(deref(s.to))} do\n${indent(body)}\ndone`,
          forEach: (s, body) => {
            once("T2", "why3/for-each", "for-each has no Why3 form in this subset");
            return `(* slop T2 for ${s.name} *)\n${body}`;
          },
          comment: (t) => `(* ${t} *)`,
          returnKw: "",
        });
        // trailing return: Why3 body is an expression; emit value bare
        const bodyStmts = [...d.body];
        const last = bodyStmts[bodyStmts.length - 1];
        let tail = "";
        if (last?.kind === "return" && last.value) {
          tail = expr(deref(last.value));
          bodyStmts.pop();
        }
        const rendered = stmts(bodyStmts)
          .replace(/;\n(let .* in)$/gm, "\n$1")
          .replace(/;\s*$/gm, ";");
        out.push(`${head}\n${indent(rendered + (tail ? `\n${tail}` : ""), 2)}`);
        break;
      }
    }
  }
  out.push("end");
  return { code: out.join("\n") + "\n", losses };
}
export const why3 = definePreset({
  schema: "slop.preset/1", id: "lang/why3", name: "Why3", extensions: ["why", "mlw"],
  semantics: SEM.why3, lift: liftWhy3, emit: emitWhy3,
});

// ================================================================ SPARK ====
const SPARK_TYPES: Record<string, Type> = {
  Integer: T.int, Natural: T.int, Positive: T.int, Long_Integer: T.int,
  Short_Integer: T.int, Boolean: T.bool, Float: T.float, Long_Float: T.float,
  String: T.string, Character: T.string,
};
function sparkType(s: string, once: Once): Type {
  const t = trim(s).replace(/\s+range\s+[\s\S]+$/, (m) => {
    once("T2", "spark/subtype-range", "range constraint is proof, native-only");
    return "";
  });
  if (SPARK_TYPES[t]) {
    if (["Natural", "Positive"].includes(t))
      once("T1", "spark/natural", `${t} lowered to int; bound unchecked`);
    if (/Long|Short/.test(t)) once("T1", "spark/int-width", `${t} lifted as IR int; width not in IR`);
    return SPARK_TYPES[t]!;
  }
  const arr = t.match(/^array\s*\([^)]*\)\s*of\s+(.+)$/i);
  if (arr) return T.array(sparkType(arr[1]!, once));
  return T.named(t.split(".").pop()!);
}
const SPARK_CFG: LiftCfg = {
  lang: "spark", types: SPARK_TYPES,
  keywords: { True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    null: { kind: "null" } },
  opMap: { and: "&&", or: "||", not: "!", rem: "%", mod: "%", "=": "==", "/=": "!=" },
};
function sparkExpr(src: string, losses: Losses): Expr {
  return parseExprStr(src.replace(/\*\*/g, "**").replace(/'Result\b/g, "_result"), SPARK_CFG, losses);
}
function sparkStmts(src: string, losses: Losses, once: Once): Stmt[] {
  const out: Stmt[] = [];
  let s = trim(src);
  while (s.length) {
    s = trim(s);
    if (!s) break;
    let m: RegExpMatchArray | null;
    if ((m = s.match(/^pragma\s+[^;]+;/i))) {
      once("T1", "spark/pragma", "pragma dropped; SPARK_Mode/checks not in IR");
      s = s.slice(m[0].length); continue;
    }
    if ((m = s.match(/^(assert|assume)\b[^;]*;/i))) {
      once("T2", `spark/${m[1]!.toLowerCase()}`, `${m[1]} is a proof obligation, native-only`);
      out.push({ kind: "native", source: m[0], lang: "spark" });
      s = s.slice(m[0].length); continue;
    }
    if ((m = s.match(/^if\s+([\s\S]+?)\s+then\b/i))) {
      // find matching end if (nested if/loop counting is approximate)
      const rest = s.slice(m[0].length);
      const [thenSrc, elseSrc, after] = splitSparkIf(rest);
      out.push({ kind: "if", cond: sparkExpr(m[1]!, losses),
        then: sparkStmts(thenSrc, losses, once),
        else: elseSrc ? sparkStmts(elseSrc, losses, once) : undefined });
      s = after; continue;
    }
    if ((m = s.match(/^while\s+([\s\S]+?)\s+loop\b/i))) {
      const rest = s.slice(m[0].length);
      const [bodySrc, after] = takeSparkLoop(rest);
      out.push({ kind: "while", cond: sparkExpr(m[1]!, losses),
        body: sparkStmts(bodySrc, losses, once) });
      s = after; continue;
    }
    if ((m = s.match(/^for\s+([A-Za-z_][\w]*)\s+in\s+([\s\S]+?)\s*\.\.\s*([\s\S]+?)\s+loop\b/i))) {
      const rest = s.slice(m[0].length);
      const [bodySrc, after] = takeSparkLoop(rest);
      out.push({ kind: "forRange", name: m[1]!, from: sparkExpr(m[2]!, losses),
        to: sparkExpr(m[3]!, losses), inclusive: true,
        body: sparkStmts(bodySrc, losses, once) });
      s = after; continue;
    }
    if ((m = s.match(/^loop\b/i))) {
      const [bodySrc, after] = takeSparkLoop(s.slice(m[0].length));
      out.push({ kind: "while", cond: { kind: "bool", value: true },
        body: sparkStmts(bodySrc, losses, once) });
      s = after; continue;
    }
    if ((m = s.match(/^exit\s*(?:when\s+([^;]+))?;/i))) {
      if (m[1]) out.push({ kind: "if", cond: sparkExpr(m[1], losses),
        then: [{ kind: "break" }] });
      else out.push({ kind: "break" });
      s = s.slice(m[0].length); continue;
    }
    if ((m = s.match(/^return\s*([^;]*);/i))) {
      out.push({ kind: "return", value: m[1]!.trim() ? sparkExpr(m[1]!, losses) : undefined });
      s = s.slice(m[0].length); continue;
    }
    // declaration: Name : [constant] Type [:= expr];
    if ((m = s.match(/^([A-Za-z_][\w]*)\s*:\s*(constant\s+)?([A-Za-z_][\w.]*)\s*(?::=\s*([^;]+))?;/))) {
      out.push({ kind: "let", name: m[1]!, mutable: !m[2],
        type: sparkType(m[3]!, once),
        init: m[4] ? sparkExpr(m[4], losses) : undefined });
      s = s.slice(m[0].length); continue;
    }
    const semi = topIndex(s, ";");
    const stmtSrc = semi >= 0 ? s.slice(0, semi) : s;
    s = semi >= 0 ? s.slice(semi + 1) : "";
    if ((m = stmtSrc.match(/^([\s\S]+?)\s*:=\s*([\s\S]+)$/))) {
      out.push({ kind: "assign", target: sparkExpr(m[1]!, losses), op: "=",
        value: sparkExpr(m[2]!, losses) });
    } else if (trim(stmtSrc)) {
      out.push({ kind: "expr", expr: sparkExpr(stmtSrc, losses) });
    }
  }
  return out;
}
function takeSparkLoop(rest: string): [string, string] {
  // body until matching `end loop;` (nested loops counted)
  const re = /\b(loop|end\s+loop)\b/gi;
  let depth = 1; let m: RegExpExecArray | null;
  while ((m = re.exec(rest))) {
    if (/^end/i.test(m[1]!)) {
      depth--;
      if (depth === 0) {
        const after = rest.slice(m.index + m[0].length).replace(/^\s*;/, "");
        return [rest.slice(0, m.index), after];
      }
    } else depth++;
  }
  return [rest, ""];
}
function splitSparkIf(rest: string): [string, string | undefined, string] {
  const re = /\b(if|elsif|else|end\s+if)\b/gi;
  let depth = 1; let m: RegExpExecArray | null;
  let elseAt = -1, elseLen = 0;
  while ((m = re.exec(rest))) {
    const kw = m[1]!.toLowerCase().replace(/\s+/g, " ");
    if (kw === "if") depth++;
    else if (kw === "end if") {
      depth--;
      if (depth === 0) {
        const after = rest.slice(m.index + m[0].length).replace(/^\s*;/, "");
        if (elseAt >= 0)
          return [rest.slice(0, elseAt), rest.slice(elseAt + elseLen, m.index), after];
        return [rest.slice(0, m.index), undefined, after];
      }
    } else if ((kw === "else" || kw === "elsif") && depth === 1 && elseAt < 0) {
      if (kw === "elsif") {
        // elsif c then ...  == else if c then ...
        const thenM = rest.slice(m.index).match(/^elsif\s+([\s\S]+?)\s+then\b/i);
        if (thenM) {
          const [t, e, after] = splitSparkIf(rest.slice(m.index + thenM[0].length));
          const inner: Stmt[] = [{ kind: "if", cond: { kind: "name", name: "__elsif" },
            then: [], else: [] }];
          void inner; void t; void e; void after;
        }
      }
      elseAt = m.index; elseLen = m[0].length;
    }
  }
  return [rest, undefined, ""];
}
function liftSpark(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const src = stripComments(source, ["--"], []);
  const decls: Decl[] = [];
  runScans(src, [
    [/\bwith\s+(Pre|Post|Global|Depends|Contract_Cases|Type_Invariant|Initializes|Refined_State|Abstract_State)\b/,
      "T2", "spark/contract", "SPARK contract aspect (Pre/Post/Global/Depends/...) is proof, native-only"],
    [/\bGhost\b/, "T2", "spark/ghost", "Ghost entity is proof-only, native-only"],
    [/\bSPARK_Mode\b/, "T1", "spark/mode", "SPARK_Mode aspect dropped; proof mode not in IR"],
    [/\bLoop_Invariant\b|\bLoop_Variant\b/, "T2", "spark/loop-contract", "loop invariant/variant is proof, native-only"],
  ], once);
  const fns = new Map<string, Extract<Decl, { kind: "fn" }>>();
  const order: string[] = [];
  let rest = src;
  // packages: flatten, keep inner declarations
  rest = rest.replace(/^\s*package\s+(?:body\s+)?[A-Za-z_][\w.]*\s*(?:with\s+[^;{]+?)?\s+is\b/gim,
    () => { once("T1", "spark/package", "package wrapper flattened"); return " "; });
  rest = rest.replace(/^\s*end\s+(?!record\b|if\b|loop\b|case\b|select\b)[A-Za-z_][\w.]*\s*;/gim, " ");
  rest = rest.replace(/^\s*with\s+[\w.,\s]+;/gim, (m) => {
    for (const name of m.replace(/^\s*with\s+/i, "").replace(/;$/, "").split(","))
      decls.push({ kind: "import", source: trim(name) });
    return " ";
  });
  rest = rest.replace(/^\s*use\s+[\w.,\s]+;/gim, " ");
  while (trim(rest).length) {
    rest = trim(rest);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^type\s+([A-Za-z_][\w]*)\s+is\s+record\b([\s\S]*?)\bend\s+record\s*;/i))) {
      const fields = splitTop(m[2]!, ";").map((f) => {
        const fm = trim(f).match(/^([A-Za-z_][\w,\s]*)\s*:\s*(.+)$/);
        if (!fm) return [{ name: trim(f) }];
        const type = sparkType(fm[2]!, once);
        return splitTop(fm[1]!, ",").map((n) => ({ name: n, type }));
      }).flat();
      decls.push({ kind: "struct", name: m[1]!, fields, exported: true });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^type\s+([A-Za-z_][\w]*)\s+is\s*\(([^)]*)\)\s*;/i))) {
      decls.push({ kind: "enum", name: m[1]!, exported: true,
        variants: splitTop(m[2]!, ",") });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^(?:subtype|type)\s+([A-Za-z_][\w]*)\s+is\s+([^;]+);/i))) {
      decls.push({ kind: "alias", name: m[1]!, type: sparkType(m[2]!, once) });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^([A-Za-z_][\w]*)\s*:\s*constant\s+([A-Za-z_][\w.]*)\s*:=\s*([^;]+);/))) {
      decls.push({ kind: "const", name: m[1]!, type: sparkType(m[2]!, once),
        value: sparkExpr(m[3]!, losses), exported: true });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^(function|procedure)\s+([A-Za-z_][\w]*)\s*(?:\(([\s\S]*?)\))?\s*(?:return\s+([A-Za-z_][\w.]*))?\s*(with\s+[\s\S]*?)?(?=\bis\b|;)/i))) {
      const [, kw, name, paramsSrc, retSrc] = m as unknown as
        [string, string, string, string | undefined, string | undefined];
      const after = rest.slice(m[0].length);
      const params: Param[] = [];
      if (paramsSrc) for (const part of splitTop(paramsSrc, ";")) {
        const pm = trim(part).match(/^([\w,\s]+?)\s*:\s*(?:(in\s+out|in|out)\s+)?(.+)$/i);
        if (!pm) continue;
        if (pm[2] && pm[2].toLowerCase() !== "in")
          once("T1", "spark/param-mode", `${pm[2]} parameter mode dropped; IR params are by-value`);
        const type = sparkType(pm[3]!, once);
        for (const n of splitTop(pm[1]!, ",")) params.push({ name: n, type });
      }
      const ret = kw.toLowerCase() === "procedure" ? T.void
        : retSrc ? sparkType(retSrc, once) : T.void;
      if (/^\s*;/.test(after)) {
        // spec declaration; body may follow later in package body
        if (!fns.has(name)) {
          fns.set(name, { kind: "fn", name, params, ret, body: [], exported: true });
          order.push(name);
        }
        rest = after.replace(/^\s*;/, "");
        continue;
      }
      const isM = after.match(/^\s*is\b/i);
      if (isM) {
        let inner = after.slice(isM[0].length);
        // declarative part until begin
        const beginM = inner.match(/\bbegin\b/i);
        let declPart = "", bodyPart = inner;
        if (beginM) {
          declPart = inner.slice(0, beginM.index);
          bodyPart = inner.slice(beginM.index! + beginM[0].length);
        }
        const endRe = new RegExp(`\\bend\\s+${name}\\s*;`, "i");
        const endM = bodyPart.match(endRe);
        const bodySrc = endM ? bodyPart.slice(0, endM.index) : bodyPart;
        const afterFn = endM ? bodyPart.slice(endM.index! + endM[0].length) : "";
        const declStmts = declPart.trim() && !/^\s*null\s*;?\s*$/.test(declPart)
          ? sparkStmts(declPart, losses, once) : [];
        const body = [...declStmts, ...sparkStmts(bodySrc, losses, once)];
        if (!fns.has(name)) order.push(name);
        fns.set(name, { kind: "fn", name, params, ret, body, exported: true });
        rest = afterFn;
        continue;
      }
      rest = after; continue;
    }
    // unknown top-level: consume to semicolon, refuse named
    const semi = topIndex(rest, ";");
    const chunk = semi >= 0 ? rest.slice(0, semi + 1) : rest;
    if (trim(chunk)) decls.push(nativeDecl(losses, "spark", "decl", chunk,
      "unrecognised SPARK declaration"));
    rest = semi >= 0 ? rest.slice(semi + 1) : "";
  }
  for (const name of order) {
    const fn = fns.get(name)!;
    if (fn.body.length === 0)
      losses.t2("spark/spec-only", `subprogram ${name} declared without body (spec only)`);
    decls.push(fn);
  }
  return { module: { decls }, losses };
}
function emitSpark(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "spark", string: true, float: true, map: false, null: true }, losses);
  once("T1", "spark/no-contract",
    "emitted SPARK carries no Pre/Post contract; proof obligations are not in IR");
  const ty = (t?: Type) => typeStr(t, {
    int: "Integer", float: "Float", bool: "Boolean", void: "Integer",
    string: "String", any: "Integer",
    arrayOf: (of) => `array (Natural range <>) of ${of}`,
    optionOf: (of) => of, mapOf: (k, v) => `Map_${k}_${v}`,
  });
  const expr = makeExpr({
    op: { "&&": "and", "||": "or", "==": "=", "!=": "/=", "%": "rem", "**": "**" },
    trueLit: "True", falseLit: "False", nullLit: "null",
  });
  const stmts = makeStmts({
    expr, type: ty, semi: ";",
    letDecl: (s, ex) => `${s.name} : ${s.mutable ? "" : "constant "}${ty(s.type)}${s.init ? ` := ${ex(s.init)}` : ""};`,
    ifStmt: (cond, then, els) =>
      `if ${cond} then\n${indent(then)}${els !== undefined ? `\nelse\n${indent(els)}` : ""}\nend if;`,
    whileStmt: (cond, body) => `while ${cond} loop\n${indent(body)}\nend loop;`,
    forRange: (s, body) =>
      `for ${s.name} in ${expr(s.from)} .. ${expr(s.to)} loop\n${indent(body)}\nend loop;`,
    forEach: (s, body) => {
      once("T2", "spark/for-each", "for-each has no SPARK form in this subset");
      return `-- slop T2 for ${s.name}\n${body}`;
    },
    comment: (t) => `-- ${t}`,
  });
  const out: string[] = ["package body Slop with SPARK_Mode is"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`  -- with ${d.source};`); break;
      case "const":
        out.push(`  ${d.name} : constant ${ty(d.type)} := ${expr(d.value)};`); break;
      case "struct":
        out.push(`  type ${d.name} is record\n${indent(d.fields.map((f) =>
          `${f.name} : ${ty(f.type)};`).join("\n"), 2)}\n  end record;`);
        break;
      case "enum":
        out.push(`  type ${d.name} is (${d.variants.join(", ")});`); break;
      case "alias":
        out.push(`  subtype ${d.name} is ${ty(d.type)};`); break;
      case "comment": out.push(`  -- ${d.text}`); break;
      case "native":
        out.push(d.lang === "spark" ? `  ${d.source}` : `  -- slop T2 native ${d.lang}: ${d.source}`);
        break;
      case "doc": once("T2", "spark/doc", "doc decl has no SPARK equivalent"); break;
      case "fn": {
        let returnsValue = false;
        walk(d.body, (o) => { if (o.kind === "return" && o.value) returnsValue = true; });
        const isProc = (!d.ret || d.ret.kind === "void") && !returnsValue;
        const params = d.params.length
          ? ` (${d.params.map((p) => `${p.name} : ${ty(p.type)}`).join("; ")})` : "";
        out.push(`  ${isProc ? "procedure" : "function"} ${d.name}${params}${isProc ? "" : ` return ${ty(d.ret)}`} is`);
        out.push("  begin");
        out.push(indent(stmts(d.body), 2));
        out.push(`  end ${d.name};`);
        break;
      }
    }
  }
  out.push("end Slop;");
  return { code: out.join("\n") + "\n", losses };
}
export const spark = definePreset({
  schema: "slop.preset/1", id: "lang/spark", name: "SPARK", extensions: ["spark"],
  semantics: SEM.spark, lift: liftSpark, emit: emitSpark,
});

// ============================================================= Frama-C ====
const FRAMA_TYPES: Record<string, Type> = {
  int: T.int, long: T.int, short: T.int, char: T.int, unsigned: T.int,
  size_t: T.int, float: T.float, double: T.float, bool: T.bool, _Bool: T.bool,
  void: T.void,
};
const FRAMA_CFG: LiftCfg = {
  lang: "frama-c", types: FRAMA_TYPES, typeFirst: true, tailReturn: false,
  widthWords: new Set(["long", "short", "char", "unsigned", "size_t"]),
  keywords: { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    NULL: { kind: "null" } },
  liftCalls: { printf: "print", puts: "print" },
  primaryHook: (p, once) => {
    const t = p.peek();
    if (t.value === "*" || t.value === "&") {
      p.next();
      once("T1", "frama-c/pointer", `${t.value === "*" ? "dereference" : "address-of"} bridged to value; pointer/aliasing semantics not in IR (ACSL separation unprovable from IR)`);
      return p.parseUnary();
    }
    if (t.value === "(" && p.peek(1).kind === "ident" &&
        (p.peek(1).value in FRAMA_TYPES)) {
      // C cast
      let k = 2;
      while (["*", "unsigned", "long"].includes(p.peek(k).value)) k++;
      if (p.peek(k).value === ")") {
        for (let i = 0; i <= k; i++) p.next();
        once("T1", "frama-c/cast", "C cast dropped; width not in IR");
        return p.parseUnary();
      }
    }
    return null;
  },
};
function liftFrama(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  // ACSL annotations first: they are proof, named per clause
  const acsl = [...source.matchAll(/\/\*@([\s\S]*?)(?:@)?\*\/|\/\/@([^\n]*)/g)]
    .map((m) => m[1] ?? m[2] ?? "").join("\n");
  if (acsl.trim()) {
    for (const clause of ["requires", "ensures", "assigns", "behavior", "loop invariant",
      "loop assigns", "loop variant", "assert", "ghost", "lemma", "axiomatic",
      "predicate", "complete behaviors", "disjoint behaviors", "terminates", "decreases"]) {
      if (new RegExp(`\\b${clause.replace(/ /g, "\\s+")}\\b`).test(acsl))
        once("T2", `frama-c/acsl-${clause.replace(/ /g, "-")}`,
          `ACSL ${clause} clause is proof, native-only`);
    }
    if (/\\(result|old|at|forall|exists|valid|separated|base_addr)\b/.test(acsl))
      once("T2", "frama-c/acsl-logic", "ACSL logic terms (\\result/\\old/\\valid/quantifiers) are proof, native-only");
    if (!losses.entries.some((e) => e.construct.startsWith("frama-c/acsl")))
      once("T2", "frama-c/acsl", "ACSL annotation is proof, native-only");
  }
  let src = stripComments(source, ["//"], [["/*", "*/"]]);
  src = src.replace(/^\s*#.*$/gm, (m) => {
    once("T1", "frama-c/preprocessor", "#include/#define lines dropped");
    return "";
  });
  const decls: Decl[] = [];
  let rest = src;
  while (trim(rest).length) {
    rest = trim(rest);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^struct\s+([A-Za-z_][\w]*)\s*\{([^}]*)\}\s*;/))) {
      const fields = splitTop(m[2]!, ";").map((f) => {
        const fm = trim(f).match(/^([\w\s*]+?)\s+([A-Za-z_][\w]*)$/);
        return fm ? { name: fm[2]!,
          type: FRAMA_TYPES[trim(fm[1]!).split(/\s+/).pop()!] ?? T.named(trim(fm[1]!)) }
          : { name: trim(f) };
      });
      decls.push({ kind: "struct", name: m[1]!, fields, exported: true });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^enum\s+([A-Za-z_][\w]*)\s*\{([^}]*)\}\s*;/))) {
      decls.push({ kind: "enum", name: m[1]!, exported: true,
        variants: splitTop(m[2]!, ",").map((v) => trim(v.split("=")[0]!)) });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^typedef\s+([\w\s*]+?)\s+([A-Za-z_][\w]*)\s*;/))) {
      decls.push({ kind: "alias", name: m[2]!,
        type: FRAMA_TYPES[trim(m[1]!).split(/\s+/).pop()!] ?? T.named(trim(m[1]!)) });
      rest = rest.slice(m[0].length); continue;
    }
    // function definition: [static] type [*]name(params) { body }
    if ((m = rest.match(/^(?:static\s+|inline\s+|extern\s+)*([A-Za-z_][\w]*)\s*(\*+)?\s*([A-Za-z_][\w]*)\s*\(([^)]*)\)\s*\{/))) {
      const [, retWord, ptr, name, paramsSrc] = m as unknown as
        [string, string, string | undefined, string, string];
      if (ptr) once("T1", "frama-c/pointer", "pointer return type bridged to value type");
      const [bodySrc, after] = takeBraced(rest.slice(m[0].length - 1));
      const params: Param[] = trim(paramsSrc) && trim(paramsSrc) !== "void"
        ? splitTop(paramsSrc, ",").map((p) => {
            const pm = trim(p).match(/^([\w\s*]+?)\s+([A-Za-z_][\w]*)$/);
            if (!pm) return { name: trim(p) };
            if (pm[1]!.includes("*"))
              once("T1", "frama-c/pointer", "pointer parameter bridged to value; aliasing not in IR");
            const typeWord = trim(pm[1]!.replace(/\*/g, "")).split(/\s+/).pop()!;
            return { name: pm[2]!, type: FRAMA_TYPES[typeWord] ?? T.named(typeWord) };
          }) : [];
      const bp = new BraceParser(bodySrc, FRAMA_CFG, losses);
      decls.push({ kind: "fn", name, params, exported: true,
        ret: FRAMA_TYPES[retWord] ?? T.named(retWord), body: bp.stmts() });
      rest = after; continue;
    }
    // prototype: type name(params);
    if ((m = rest.match(/^(?:static\s+|extern\s+)*([A-Za-z_][\w]*)\s*\*?\s*([A-Za-z_][\w]*)\s*\([^)]*\)\s*;/))) {
      decls.push(nativeDecl(losses, "frama-c", "prototype", m[0],
        "function prototype without body (contract-only) is native-only"));
      rest = rest.slice(m[0].length); continue;
    }
    // global / const: [const] type name [= expr];
    if ((m = rest.match(/^(const\s+)?([A-Za-z_][\w]*)\s+([A-Za-z_][\w]*)\s*(?:=\s*([^;]+))?;/))) {
      const type = FRAMA_TYPES[m[2]!] ?? T.named(m[2]!);
      if (m[4]) {
        if (!m[1]) once("T1", "frama-c/mutable-global",
          "mutable global lifted as const; writes/storage not modelled");
        decls.push({ kind: "const", name: m[3]!, type, exported: true,
          value: parseExprStr(m[4], FRAMA_CFG, losses) });
      } else {
        once("T1", "frama-c/mutable-global",
          "uninitialized global lifted as const 0; storage not modelled");
        decls.push({ kind: "const", name: m[3]!, type, exported: true,
          value: { kind: "int", value: 0 } });
      }
      rest = rest.slice(m[0].length); continue;
    }
    const semi = topIndex(rest, ";");
    const chunk = semi >= 0 ? rest.slice(0, semi + 1) : rest;
    if (trim(chunk)) decls.push(nativeDecl(losses, "frama-c", "decl", chunk,
      "unrecognised C declaration"));
    rest = semi >= 0 ? rest.slice(semi + 1) : "";
  }
  return { module: { decls }, losses };
}
function emitFrama(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "frama-c", string: true, float: true, map: false, null: true,
    widthNote: "IR int emitted as C int; width/signedness not in IR" }, losses);
  once("T1", "frama-c/no-acsl",
    "emitted C carries no ACSL contract; proof obligations are not in IR");
  const ty = (t?: Type) => typeStr(t, {
    int: "int", float: "double", bool: "bool", void: "void", string: "char *",
    any: "int", arrayOf: (of) => `${of} *`, optionOf: (of) => of,
    mapOf: (k, v) => `Map_${k}_${v}`,
  });
  const expr = makeExpr({ calls: { print: "printf" }, nullLit: "NULL" });
  const stmts = makeStmts({
    expr, type: ty, semi: ";",
    letDecl: (s, ex) => `${s.mutable ? "" : "const "}${ty(s.type)} ${s.name}${s.init ? ` = ${ex(s.init)}` : ""};`,
    comment: (t) => `// ${t}`,
  });
  const out: string[] = ["#include <stdbool.h>"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        out.push(`#include "${d.source}"`); break;
      case "const":
        out.push(`const ${ty(d.type)} ${d.name} = ${expr(d.value)};`); break;
      case "struct":
        out.push(`struct ${d.name} {\n${indent(d.fields.map((f) =>
          `${ty(f.type)} ${f.name};`).join("\n"))}\n};`);
        break;
      case "enum":
        out.push(`enum ${d.name} { ${d.variants.join(", ")} };`); break;
      case "alias":
        out.push(`typedef ${ty(d.type)} ${d.name};`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "native":
        out.push(d.lang === "frama-c" ? d.source : `// slop T2 native ${d.lang}: ${d.source}`);
        break;
      case "doc": once("T2", "frama-c/doc", "doc decl has no C equivalent"); break;
      case "fn": {
        out.push(`${ty(d.ret)} ${d.name}(${d.params.length
          ? d.params.map((p) => `${ty(p.type)} ${p.name}`).join(", ") : "void"}) {`);
        out.push(indent(stmts(d.body)));
        out.push("}");
        break;
      }
    }
  }
  return { code: out.join("\n") + "\n", losses };
}
export const framaC = definePreset({
  schema: "slop.preset/1", id: "lang/frama-c", name: "Frama-C", extensions: ["frama-c"],
  semantics: SEM.frama, lift: liftFrama, emit: emitFrama,
});

export const formalPresets = [tla, alloy, smtlib, kFramework, why3, spark, framaC];

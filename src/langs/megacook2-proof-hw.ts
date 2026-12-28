// MEGACOOK-2 track: proof / hardware / esoteric remainder (36 presets).
// Same contract as proof.ts / formal.ts / hardware2.ts / esoteric.ts:
// declarations + theorem *statements* + a named fn/statement subset lift
// to IR and emit back; proof tactics, spec clauses, native constructs and
// anything outside the named subset are T2 native decls — never silently
// dropped or approximated. Semantics blocks are per-language honest (see
// inline notes); where a field has no exact fit (e.g. ACL2 nil-only
// falsiness) the closest value is declared and the gap named in a comment.
//
// Extension ownership: acl2 does NOT claim .lisp (Common Lisp owns it),
// prism does NOT claim .pm (Perl), systemverilog does NOT claim .sv
// (Verilog) — taxonomy still records the real-world sharing.
import type { Decl, Expr, Module, Param, Stmt, Type } from "../ir";
import { T } from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset, type LanguagePreset, type Semantics } from "../preset";
import {
  BraceParser, indent, makeExpr, makeOnce, makeStmts, nativeDecl, noStrings,
  scanEmit, splitTop, stripComments, takeBraced, topIndex, trim,
  typeStr, type Scan, type TypeTable,
} from "./megacook-shared";

// ---------------------------------------------------------------- helpers
const sem = (p: Partial<Semantics>): Semantics => ({
  intOverflow: "bigint", division: "floor", truthiness: "strict-bool",
  null: "option", string: "utf8", async: "none", memory: "gc", ...p,
});
const preset = (id: string, name: string, extensions: string[],
  semantics: Semantics, lift: LanguagePreset["lift"],
  emit: LanguagePreset["emit"]): LanguagePreset =>
  definePreset({ schema: "slop.preset/1", id: `lang/${id}`, name, extensions, semantics, lift, emit });

const intE = (v: number): Expr => ({ kind: "int", value: v });
const strE = (v: string): Expr => ({ kind: "string", value: v });
const nameE = (n: string): Expr => ({ kind: "name", name: n });
const binE = (op: string, l: Expr, r: Expr): Expr => ({ kind: "binary", op, left: l, right: r });
const callE = (f: string, ...a: Expr[]): Expr => ({ kind: "call", callee: nameE(f), args: a });
const mainFn = (body: Stmt[]): Decl => ({ kind: "fn", name: "_main", params: [], body });

const INT_T = new Set(["int", "integer", "nat", "natural", "byte", "word", "long", "short",
  "uint", "logic", "bit", "reg", "signed", "unsigned", "i32", "i64", "u32", "u64"]);
const FLOAT_T = new Set(["float", "double", "real", "rational", "number"]);
const BOOL_T = new Set(["bool", "boolean", "bit_bool"]);
const STR_T = new Set(["string", "str", "char_string"]);
export function typeOf(raw: string, extra: Record<string, Type> = {}): Type {
  const s = trim(raw).replace(/[()]/g, " ").trim();
  const word = (s.split(/\s+/).pop() ?? s).replace(/[^A-Za-z0-9_]/g, "");
  const low = word.toLowerCase();
  if (extra[word]) return extra[word]!;
  if (extra[low]) return extra[low]!;
  if (INT_T.has(low)) return T.int;
  if (FLOAT_T.has(low)) return T.float;
  if (BOOL_T.has(low)) return T.bool;
  if (STR_T.has(low)) return T.string;
  if (["void", "unit", "()", "none"].includes(low)) return T.void;
  if (["any", "object", "dynamic"].includes(low)) return T.any;
  const arr = s.match(/(?:array|list|seq|vec|vector)\s*(?:of|<|\[)?\s*([A-Za-z0-9_]+)/i);
  if (arr) return T.array(typeOf(arr[1]!, extra));
  return T.named(word || "any");
}
const TYPES: Record<string, Type> = Object.fromEntries([
  ...[...INT_T].map((w) => [w, T.int] as const),
  ...[...FLOAT_T].map((w) => [w, T.float] as const),
  ...[...BOOL_T].map((w) => [w, T.bool] as const),
  ...[...STR_T].map((w) => [w, T.string] as const),
  ["void", T.void], ["unit", T.void], ["any", T.any],
  ["Int", T.int], ["Integer", T.int], ["Nat", T.int], ["Bool", T.bool],
  ["Boolean", T.bool], ["String", T.string], ["Real", T.float], ["Float", T.float],
]);

/** Expression lift via shared Parser; leftover tokens = T2, never ignored. */
export function exprOf(src: string, lang: string, losses: Losses,
  opts: { opMap?: Record<string, string>; keywords?: Record<string, Expr>;
    liftCalls?: Record<string, string> } = {}): Expr {
  const norm = src.replace(/<>/g, "!=").replace(/\/\\/g, " && ")
    .replace(/\\\//g, " || ").replace(/⇒|→/g, " -> ")
    .replace(/\bdiv\b/g, " / ").replace(/\bmod\b/g, " % ");
  const p = new Parser(lex(norm), lang);
  p.keywords = opts.keywords ?? {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    TRUE: { kind: "bool", value: true }, FALSE: { kind: "bool", value: false },
    True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    null: { kind: "null" }, nil: { kind: "null" }, None: { kind: "null" },
  };
  p.opMap = { and: "&&", or: "||", ...(opts.opMap ?? {}) };
  try {
    const e = p.parseExpr();
    if (!p.eof()) throw new Error(`trailing "${p.peek().value}"`);
    const rename = (x: Expr): Expr => {
      if (x.kind === "call" && x.callee.kind === "name" && opts.liftCalls?.[x.callee.name])
        return { ...x, callee: nameE(opts.liftCalls[x.callee.name]!),
          args: x.args.map(rename) };
      if (x.kind === "binary") return { ...x, left: rename(x.left), right: rename(x.right) };
      if (x.kind === "unary") return { ...x, expr: rename(x.expr) };
      if (x.kind === "call") return { ...x, args: x.args.map(rename) };
      return x;
    };
    return rename(e);
  } catch (err) {
    losses.t2(`${lang}/parse`, `unparsed expression "${trim(src)}": ${(err as Error).message}`);
    return { kind: "native", source: trim(src), lang };
  }
}
/** Fn body from an expression source: if-then-else and let-in become stmts. */
export function bodyOf(src: string, lang: string, losses: Losses,
  opts: Parameters<typeof exprOf>[3] = {}): Stmt[] {
  const s = trim(src).replace(/;$/, "");
  const ifM = s.match(/^if\s+(.+?)\s+then\s+(.+?)(?:\s+else\s+(.+))?$/s);
  if (ifM && topIndex(s, " then ") > 0)
    return [{ kind: "if", cond: exprOf(ifM[1]!, lang, losses, opts),
      then: bodyOf(ifM[2]!, lang, losses, opts),
      else: ifM[3] ? bodyOf(ifM[3], lang, losses, opts) : undefined }];
  return [{ kind: "return", value: exprOf(s, lang, losses, opts) }];
}
/** Strip leading lambda binders: `fun x y => e`, `λ x, e`, `[x] e`, `x => e`. */
export function lambdaOf(src: string): { params: Param[]; body: string } {
  let s = trim(src); const params: Param[] = [];
  for (;;) {
    let m = s.match(/^(?:fun|lambda|λ|fn)\s+([A-Za-z_][\w']*(?:\s*:\s*[A-Za-z0-9_]+)?(?:\s+[A-Za-z_][\w']*(?:\s*:\s*[A-Za-z0-9_]+)?)*)\s*(?:=>|->|,)\s*(.+)$/s);
    if (m) {
      for (const p of m[1]!.split(/\s+(?=[A-Za-z_])/)) {
        const [n, t] = p.split(":").map(trim);
        if (n) params.push({ name: n, type: t ? typeOf(t) : undefined });
      }
      s = m[2]!; continue;
    }
    m = s.match(/^\[\s*([A-Za-z_][\w']*)\s*(?::\s*([A-Za-z0-9_]+))?\s*\]\s*(.+)$/s);
    if (m) { params.push({ name: m[1]!, type: m[2] ? typeOf(m[2]) : undefined }); s = m[3]!; continue; }
    m = s.match(/^([A-Za-z_][\w']*)\s*=>\s*(.+)$/s);
    if (m && !/^(if|then|else)$/.test(m[1]!)) { params.push({ name: m[1]! }); s = m[2]!; continue; }
    break;
  }
  return { params, body: s };
}
const paramsOf = (src: string, style: "colon" | "type-first" | "space"): Param[] =>
  splitTop(src, ",").flatMap((part) => {
    const p = trim(part).replace(/^(?:in|out|inout|ref|var|const)\s+/, "");
    if (!p) return [];
    if (style === "colon") {
      const i = topIndex(p, ":");
      if (i > 0) return splitTop(p.slice(0, i), " ").length && p.slice(0, i).includes(" ")
        ? p.slice(0, i).split(/\s+/).map((n) => ({ name: n, type: typeOf(p.slice(i + 1)) }))
        : [{ name: trim(p.slice(0, i)), type: typeOf(p.slice(i + 1)) }];
      return [{ name: p }];
    }
    const words = p.split(/\s+/);
    if (words.length >= 2)
      return [style === "type-first"
        ? { name: words[words.length - 1]!, type: typeOf(words.slice(0, -1).join(" ")) }
        : { name: words[0]!, type: typeOf(words.slice(1).join(" ")) }];
    return [{ name: p }];
  });

/** Generic emit: scanEmit caps + native handling; caller renders decls. */
export function emitWith(module: Module, lang: string,
  caps: Parameters<typeof scanEmit>[1],
  render: (d: Decl, losses: Losses) => string | null,
  header = ""): { code: string; losses: Losses } {
  const losses = new Losses();
  scanEmit(module, caps, losses);
  const parts: string[] = header ? [header] : [];
  for (const d of module.decls) {
    if (d.kind === "native") {
      if (d.lang !== lang)
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as ${lang}`);
      parts.push(d.source);
      continue;
    }
    const out = render(d, losses);
    if (out !== null && out !== "") parts.push(out);
    else if (out === null)
      losses.t2(`${lang}/emit-${d.kind}`, `${d.kind} decl has no ${lang} subset form`);
  }
  return { code: parts.join("\n") + (parts.length ? "\n" : ""), losses };
}
const TT = (int: string, float: string, bool: string, string: string,
  voidT = "void", any = "any"): TypeTable =>
  ({ int, float, bool, string, void: voidT, any,
     arrayOf: (of) => `Array<${of}>`, optionOf: (of) => `Option<${of}>` });

// ---------------------------------------------------------- brace family
// Boogie / Viper / Promela: brace bodies via BraceParser; spec clauses,
// channels, concurrency etc. are decl-level T2 native, body still shown.
type BraceCfg = {
  lang: string; name: string; ext: string[]; sem: Semantics;
  fnKws: string[]; paramStyle: "colon" | "type-first" | "space";
  retStyle: "colon" | "returns" | "none";
  types: TypeTable; printEmit?: string; printLift?: Record<string, string>;
  letKws?: string[]; typeFirst?: boolean; tailReturn?: boolean;
  /** decl chunk matching any of these is native T2 with that construct */
  nativeScans: Scan[];
  fnEmit: (d: Extract<Decl, { kind: "fn" }>, ctx: BraceEmitCtx) => string;
  constEmit?: (d: Extract<Decl, { kind: "const" }>, ctx: BraceEmitCtx) => string;
  structEmit?: (d: Extract<Decl, { kind: "struct" }>, ctx: BraceEmitCtx) => string;
  caps?: Parameters<typeof scanEmit>[1];
};
type BraceEmitCtx = { expr: (e: Expr) => string; stmts: (s: Stmt[]) => string;
  type: (t?: Type) => string; losses: Losses };

function bracePreset(cfg: BraceCfg): LanguagePreset {
  const expr = makeExpr({ calls: cfg.printEmit ? { print: cfg.printEmit } : {},
    op: { "==": "==", "!=": "!=", "&&": "&&", "||": "||" } });
  const type = (t?: Type) => typeStr(t, cfg.types);
  const stmts = makeStmts({ expr, type,
    letDecl: (s, e, ty) => `var ${s.name}: ${ty(s.type)}${s.init ? ` := ${e(s.init)}` : ""};` });
  return preset(cfg.lang, cfg.name, cfg.ext, cfg.sem,
    (source) => {
      const losses = new Losses(); const once = makeOnce(losses);
      const src = stripComments(source, ["//"], [["/*", "*/"]]);
      const decls: Decl[] = [];
      let rest = trim(src);
      while (rest) {
        // next top-level `{` or `;`
        let depth = 0, cut = -1, braced = false;
        for (let i = 0; i < rest.length; i++) {
          const c = rest[i]!;
          if (c === "(" || c === "[") depth++;
          else if (c === ")" || c === "]") depth--;
          else if (depth === 0 && c === "{") { cut = i; braced = true; break; }
          else if (depth === 0 && c === ";") { cut = i; break; }
        }
        if (cut < 0) { decls.push(nativeDecl(losses, cfg.lang, "parse", rest,
          "trailing text outside subset declarations")); break; }
        const head = trim(rest.slice(0, cut));
        let body = "";
        if (braced) { const [inner, after] = takeBraced(rest.slice(cut));
          body = inner; rest = trim(after.replace(/^;/, "")); }
        else rest = trim(rest.slice(cut + 1));
        const chunk = braced ? `${head} {${body}}` : `${head};`;
        if (!head) continue;
        // native-construct scans on the whole chunk
        const hit = cfg.nativeScans.find(([re]) => re.test(noStrings(chunk)));
        if (hit) { decls.push(nativeDecl(losses, cfg.lang, hit[2].replace(`${cfg.lang}/`, ""),
          chunk, hit[3])); continue; }
        const fnM = head.match(new RegExp(
          `^(?:${cfg.fnKws.join("|")})\\s+([A-Za-z_]\\w*)\\s*\\(([^)]*)\\)\\s*(.*)$`, "s"));
        if (fnM && braced) {
          const params = paramsOf(fnM[2]!, cfg.paramStyle);
          let ret: Type | undefined;
          const tail = trim(fnM[3]!);
          const retM = tail.match(/^:\s*(.+)$/s) ?? tail.match(/^returns\s*\(\s*[A-Za-z_]\w*\s*:\s*(.+)\)$/s)
            ?? tail.match(/^->\s*(.+)$/s);
          if (retM) ret = typeOf(retM[1]!);
          else if (tail) { decls.push(nativeDecl(losses, cfg.lang, "fn-header", chunk,
            `fn header tail "${tail}" outside subset`)); continue; }
          const bp = new BraceParser(body, {
            lang: cfg.lang, types: TYPES, letKws: cfg.letKws ?? ["var", "let"],
            typeFirst: cfg.typeFirst, tailReturn: cfg.tailReturn,
            liftCalls: cfg.printLift,
            stmtHook: (b) => {
              const kw = b.p.peek().value;
              if (["assert", "assume", "havoc", "inhale", "exhale", "fold", "unfold"].includes(kw)) {
                let text = kw; b.p.next();
                while (!b.p.is(";") && !b.p.is("}") && !b.p.eof()) text += " " + b.p.next().value;
                b.p.match(";");
                b.once("T2", `${cfg.lang}/${kw}`, `${kw} is proof/spec machinery, native-only`);
                return [{ kind: "native", source: text, lang: cfg.lang }];
              }
              if (b.p.peek().kind === "ident" && b.p.peek(1).value === ":=") {
                const name = b.p.ident(); b.p.next();
                const value = b.expr(); b.p.match(";");
                return [{ kind: "assign", target: nameE(name), op: "=", value }];
              }
              return null;
            },
          }, losses);
          let stmtsBody: Stmt[] = [];
          try { stmtsBody = bp.stmts(); }
          catch (e) { once("T2", `${cfg.lang}/parse`, `body parse: ${(e as Error).message}`); }
          decls.push({ kind: "fn", name: fnM[1]!, params, ret, body: stmtsBody });
          continue;
        }
        const constM = head.match(/^(?:const|constant)\s+(?:([A-Za-z_]\w*)\s*:\s*([A-Za-z0-9_<> ]+?)|([A-Za-z_]\w*)\s+([A-Za-z_]\w*))\s*(?::=|=)\s*(.+)$/s)
          ?? head.match(/^([A-Za-z_]\w*)\s+([A-Za-z_]\w*)\s*=\s*(.+)$/s);
        if (constM && !braced) {
          const name = constM[1] && constM[3] === undefined && constM[5] ? constM[1]
            : (constM[4] ?? constM[2])!;
          const tyRaw = constM[5] ? constM[2]! : constM[1]!;
          const val = (constM[5] ?? constM[3])!;
          decls.push({ kind: "const", name, type: typeOf(tyRaw),
            value: exprOf(val, cfg.lang, losses) });
          continue;
        }
        const varM = head.match(/^(?:var|global)\s+([A-Za-z_]\w*)\s*:\s*([A-Za-z0-9_<> ]+)$/s)
          ?? head.match(/^([A-Za-z_]\w*)\s+([A-Za-z_]\w*)$/s);
        if (varM && !braced) {
          once("T1", `${cfg.lang}/global-var`,
            "global variable bridged to IR const with null init");
          decls.push({ kind: "const", name: varM[2] && varM[0].startsWith("var") ? varM[1]! : varM[2]!,
            type: typeOf(varM[0].startsWith("var") ? varM[2]! : varM[1]!),
            value: { kind: "null" } });
          continue;
        }
        const typeM = head.match(/^(?:type|typedef)\s+([A-Za-z_]\w*)\s*(?:=\s*(.+))?$/s);
        if (typeM && !braced) {
          decls.push({ kind: "alias", name: typeM[1]!,
            type: typeM[2] ? typeOf(typeM[2]) : T.named(typeM[1]!) });
          continue;
        }
        const impM = head.match(/^(?:import|include|using)\s+"?([^";]+)"?$/);
        if (impM && !braced) { decls.push({ kind: "import", source: trim(impM[1]!) }); continue; }
        decls.push(nativeDecl(losses, cfg.lang, "decl", chunk,
          `declaration outside ${cfg.name} subset (fn/const/var/type/import)`));
      }
      return { module: { decls }, losses };
    },
    (module) => emitWith(module, cfg.lang,
      cfg.caps ?? { lang: cfg.lang, string: true, float: true },
      (d, losses) => {
        const ctx: BraceEmitCtx = { expr, stmts, type, losses };
        switch (d.kind) {
          case "fn": return cfg.fnEmit(d, ctx);
          case "const": return cfg.constEmit ? cfg.constEmit(d, ctx)
            : d.value.kind === "null" ? `var ${d.name}: ${type(d.type)};`
            : `const ${d.name}: ${type(d.type)} = ${expr(d.value)};`;
          case "struct": return cfg.structEmit ? cfg.structEmit(d, ctx)
            : `type ${d.name} = { ${d.fields.map((f) => `${f.name}: ${type(f.type)}`).join(", ")} };`;
          case "enum": return `type ${d.name} = ${d.variants.join(" | ")};`;
          case "alias": return `type ${d.name} = ${type(d.type)};`;
          case "import": return `import "${d.source}";`;
          case "comment": return `// ${d.text}`;
          default: return null;
        }
      }));
}

const specScans = (lang: string, words: string[]): Scan[] =>
  words.map((w) => [new RegExp(`\\b${w}\\b`), "T2", `${lang}/${w}`,
    `${w} is proof/spec machinery, native-only`] as Scan);

// Boogie: int arbitrary, div/mod Euclidean (floor); refs may be null.
export const boogie = bracePreset({
  lang: "boogie", name: "Boogie", ext: ["bpl"],
  sem: sem({ null: "null" }),
  fnKws: ["function", "procedure"], paramStyle: "colon", retStyle: "colon",
  types: TT("int", "real", "bool", "string", "void"),
  tailReturn: true,
  nativeScans: [...specScans("boogie",
    ["requires", "ensures", "modifies", "invariant", "axiom", "forall", "exists"]),
    [/\bcall\b/, "T2", "boogie/call-stmt", "procedure call statement with spec is native-only"]],
  fnEmit: (d, c) => `function ${d.name}(${d.params.map((p) => `${p.name}: ${c.type(p.type)}`).join(", ")})` +
    `${d.ret && d.ret.kind !== "void" ? `: ${c.type(d.ret)}` : ""} {\n${indent(c.stmts(d.body))}\n}`,
});
// Viper: Int arbitrary, \ euclidean; permission logic is the native part.
export const viper = bracePreset({
  lang: "viper", name: "Viper", ext: ["vpr"],
  sem: sem({ null: "null" }),
  fnKws: ["method", "function"], paramStyle: "colon", retStyle: "returns",
  types: TT("Int", "Real", "Bool", "String", "Void"),
  nativeScans: [...specScans("viper",
    ["requires", "ensures", "invariant", "acc", "predicate", "forall", "exists",
     "inhale", "exhale", "fold", "unfold", "perm", "wildcard"]),
    [/\bfield\b/, "T2", "viper/field", "heap field declaration is permission machinery, native-only"]],
  fnEmit: (d, c) => {
    const body = d.body.map((s): Stmt => s.kind === "return" && s.value
      ? { kind: "assign", target: nameE("res"), op: ":=", value: s.value }
      : s.kind === "assign" ? { ...s, op: ":=" } : s);
    return `method ${d.name}(${d.params.map((p) => `${p.name}: ${c.type(p.type)}`).join(", ")})` +
      `${d.ret && d.ret.kind !== "void" ? ` returns (res: ${c.type(d.ret)})` : ""} {\n${indent(c.stmts(body))}\n}`;
  },
});
// Promela: byte/int wrap, trunc division, nonzero-true conditions, no null.
export const promela = bracePreset({
  lang: "promela", name: "Promela", ext: ["pml"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "null", string: "bytes", memory: "manual" }),
  fnKws: ["proctype", "init"], paramStyle: "type-first", retStyle: "none",
  types: TT("int", "int", "bool", "int", "void"),
  printEmit: "printf", printLift: { printf: "print" }, typeFirst: true,
  caps: { lang: "promela", string: true },
  nativeScans: [...specScans("promela",
    ["chan", "atomic", "d_step", "run", "active", "ltl", "never", "trace", "inline"]),
    [/\bdo\b[\s\S]*\bod\b/, "T2", "promela/do-od", "nondeterministic do/od choice is native-only"],
    [/\bif\b[\s\S]*::/, "T2", "promela/guarded-if", "guarded :: choice is native-only"],
    [/[A-Za-z_]\w*\s*[!?]\s*[A-Za-z_(]/, "T2", "promela/channel-op", "channel send/receive is native-only"]],
  fnEmit: (d, c) => {
    if (d.ret && d.ret.kind !== "void")
      c.losses.t2("promela/return-value", "proctype has no return value");
    return `proctype ${d.name}(${d.params.map((p) => `${c.type(p.type)} ${p.name}`).join("; ")}) {\n${indent(c.stmts(d.body))}\n}`;
  },
  constEmit: (d, c) => d.value.kind === "null"
    ? `${c.type(d.type)} ${d.name};` : `${c.type(d.type)} ${d.name} = ${c.expr(d.value)};`,
  structEmit: (d, c) => `typedef ${d.name} {\n${indent(d.fields.map((f) => `${c.type(f.type)} ${f.name};`).join("\n"))}\n};`,
});

// ------------------------------------------------------------- ML family
// Dedukti / Lambdapi / Twelf / HOL Light / PVS / Liquid Haskell / Maude:
// equational definitions lift; theorems, axioms, signatures-only and
// tactic proofs are T2 native (statement preserved verbatim in source).
type MlCfg = {
  lang: string; name: string; ext: string[]; sem: Semantics;
  types: TypeTable; printEmit?: string; printLift?: Record<string, string>;
  lift: (src: string, losses: Losses) => Decl[];
  fnEmit: (d: Extract<Decl, { kind: "fn" }>, c: BraceEmitCtx) => string;
  constEmit: (d: Extract<Decl, { kind: "const" }>, c: BraceEmitCtx) => string;
  header?: string;
  caps?: Parameters<typeof scanEmit>[1];
};
function mlPreset(cfg: MlCfg): LanguagePreset {
  const expr = makeExpr({ calls: cfg.printEmit ? { print: cfg.printEmit } : {},
    op: { "&&": "&&", "||": "||" } });
  const type = (t?: Type) => typeStr(t, cfg.types);
  const stmts = makeStmts({ expr, type, semi: "",
    letDecl: (s, e, ty) => `let ${s.name} : ${ty(s.type)} = ${s.init ? e(s.init) : "0"}` });
  return preset(cfg.lang, cfg.name, cfg.ext, cfg.sem,
    (source) => { const losses = new Losses();
      return { module: { decls: cfg.lift(source, losses) }, losses }; },
    (module) => emitWith(module, cfg.lang,
      cfg.caps ?? { lang: cfg.lang, string: true, float: true },
      (d, losses) => {
        const ctx: BraceEmitCtx = { expr, stmts, type, losses };
        switch (d.kind) {
          case "fn": return cfg.fnEmit(d, ctx);
          case "const": return cfg.constEmit(d, ctx);
          case "struct": return `type ${d.name} = { ${d.fields.map((f) => `${f.name} : ${type(f.type)}`).join("; ")} }`;
          case "enum": return `type ${d.name} = ${d.variants.join(" | ")}`;
          case "alias": return `type ${d.name} = ${type(d.type)}`;
          case "import": return `import ${d.source}`;
          case "comment": return `-- ${d.text}`;
          default: return null;
        }
      }, cfg.header));
}
/** Split decls on a terminator at depth 0 (strings preserved). */
function splitDecls(src: string, term: string): string[] {
  const out: string[] = []; let depth = 0, cur = "", inStr = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inStr) { cur += c; if (c === "\\") cur += src[++i] ?? ""; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; cur += c; continue; }
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth = Math.max(0, depth - 1);
    if (depth === 0 && src.startsWith(term, i) &&
        (term !== "." || /\s/.test(src[i + 1] ?? " ") || i + 1 >= src.length)) {
      if (trim(cur)) out.push(trim(cur));
      cur = ""; i += term.length - 1; continue;
    }
    cur += c;
  }
  if (trim(cur)) out.push(trim(cur));
  return out;
}
const theoremScan = (lang: string, chunk: string, losses: Losses) => {
  for (const t of ["induction", "rewrite", "simp", "apply", "exact", "intro",
    "reflexivity", "compute", "unfold", "destruct", "cases", "omega", "lia",
    "begin", "proof", "qed", "admit", "sorry", "axiom", "postulate"])
    if (new RegExp(`\\b${t}\\b`).test(noStrings(chunk)))
      losses.t2(`${lang}/tactic-${t}`, `proof tactic/method "${t}" is native-only`);
};
/** `name : A -> B := body` / `name : T := v` shared shape. */
function typedDef(name: string, typeSrc: string, bodySrc: string,
  lang: string, losses: Losses): Decl {
  const arrows = splitTop(typeSrc, "->");
  const lam = lambdaOf(bodySrc);
  if (arrows.length > 1 || lam.params.length) {
    const params = lam.params.length ? lam.params
      : arrows.slice(0, -1).map((a, i) => ({ name: `p${i}`, type: typeOf(a) }));
    params.forEach((p, i) => { p.type ??= arrows[i] ? typeOf(arrows[i]!) : undefined; });
    return { kind: "fn", name, params,
      ret: arrows.length > 1 ? typeOf(arrows[arrows.length - 1]!) : undefined,
      body: bodyOf(lam.body, lang, losses) };
  }
  return { kind: "const", name, type: typeOf(typeSrc),
    value: exprOf(bodySrc, lang, losses) };
}

// Dedukti: lambda-Pi; Nat/Int encodings arbitrary; no null/async, GC host.
export const dedukti = mlPreset({
  lang: "dedukti", name: "Dedukti", ext: ["dk"], sem: sem({}),
  types: TT("Int", "Real", "Bool", "String", "Unit"),
  lift(src, losses) {
    const clean = stripComments(src, [], [["(; ", " ;)"]]).replace(/\(;[\s\S]*?;\)/g, " ");
    return splitDecls(clean, ".").map((chunk): Decl => {
      let m = chunk.match(/^#REQUIRE\s+(\S+)$/) ?? chunk.match(/^require\s+open\s+(\S+)$/);
      if (m) return { kind: "import", source: m[1]! };
      m = chunk.match(/^(?:def|theorem)\s+([A-Za-z_][\w']*)\s*:\s*(.+?)\s*:=\s*(.+)$/s);
      if (m) {
        if (chunk.startsWith("theorem")) {
          theoremScan("dedukti", chunk, losses);
          return nativeDecl(losses, "dedukti", "theorem", chunk + ".",
            "theorem statement+proof term is native-only (statement kept verbatim)");
        }
        return typedDef(m[1]!, m[2]!, m[3]!, "dedukti", losses);
      }
      m = chunk.match(/^([A-Za-z_][\w']*)\s*:\s*(.+?)\s*:=\s*(.+)$/s);
      if (m) return typedDef(m[1]!, m[2]!, m[3]!, "dedukti", losses);
      m = chunk.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
      if (m) return nativeDecl(losses, "dedukti", "signature", chunk + ".",
        "signature-only declaration (constant/axiom) has no IR body");
      return nativeDecl(losses, "dedukti", "decl", chunk + ".",
        "declaration outside Dedukti subset (def/require)");
    });
  },
  fnEmit: (d, c) => `def ${d.name} : ${[...d.params.map((p) => c.type(p.type)), c.type(d.ret)].join(" -> ")} := ${d.params.map((p) => p.name).join(" => ")}${d.params.length ? " => " : ""}${fnBodyExpr(d, c)}.`,
  constEmit: (d, c) => `def ${d.name} : ${c.type(d.type)} := ${c.expr(d.value)}.`,
});
function fnBodyExpr(d: Extract<Decl, { kind: "fn" }>, c: BraceEmitCtx): string {
  const ret = d.body.find((s) => s.kind === "return");
  if (ret?.kind === "return" && ret.value && d.body.length === 1) return c.expr(ret.value);
  c.losses.t1("emit/fn-body", "multi-statement body emitted as statement block, check target syntax");
  return c.stmts(d.body);
}
// Lambdapi: symbol/def/theorem, ≔ definitions, tactic proofs native.
export const lambdapi = mlPreset({
  lang: "lambdapi", name: "Lambdapi", ext: ["lp"], sem: sem({}),
  types: TT("Int", "Real", "Bool", "String", "Unit"),
  lift(src, losses) {
    const clean = stripComments(src, ["//"], [["/*", "*/"]]);
    return splitDecls(clean, ";").map((chunk): Decl => {
      let m = chunk.match(/^require\s+open\s+(\S+)$/);
      if (m) return { kind: "import", source: m[1]! };
      if (/^theorem\b/.test(chunk)) {
        theoremScan("lambdapi", chunk, losses);
        return nativeDecl(losses, "lambdapi", "theorem", chunk + ";",
          "theorem statement+tactic proof is native-only (kept verbatim)");
      }
      m = chunk.match(/^(?:def|symbol)\s+([A-Za-z_][\w']*)\s*:\s*(.+?)\s*(?:≔|:=)\s*(.+)$/s);
      if (m) return typedDef(m[1]!, m[2]!, m[3]!, "lambdapi", losses);
      m = chunk.match(/^(?:symbol|constant)\s+([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
      if (m) return nativeDecl(losses, "lambdapi", "signature", chunk + ";",
        "symbol/signature-only declaration (constant/axiom) has no IR body");
      return nativeDecl(losses, "lambdapi", "decl", chunk + ";",
        "declaration outside Lambdapi subset (def/require)");
    });
  },
  fnEmit: (d, c) => `def ${d.name} : ${[...d.params.map((p) => c.type(p.type)), c.type(d.ret)].join(" -> ")} ≔ ${d.params.map((p) => p.name).join(" => ")}${d.params.length ? " => " : ""}${fnBodyExpr(d, c)};`,
  constEmit: (d, c) => `def ${d.name} : ${c.type(d.type)} ≔ ${c.expr(d.value)};`,
});
// Twelf: LF signatures; %mode/%worlds/%total and constructor families native.
export const twelf = mlPreset({
  lang: "twelf", name: "Twelf", ext: ["elf"], sem: sem({ string: "bytes" }),
  types: TT("int", "real", "bool", "string", "unit"),
  lift(src, losses) {
    const clean = stripComments(src, ["%"], [["%{", "}%"]]);
    // %directives survive comment strip only if re-scanned from raw source
    const decls: Decl[] = [];
    for (const line of src.split("\n")) {
      const m = line.match(/^\s*(%(?:mode|worlds|total|terminates|query|solve|freeze|clause))\b/);
      if (m) decls.push(nativeDecl(losses, "twelf", m[1]!.slice(1), trim(line),
        `${m[1]} directive (mode/worlds/totality) is native-only`));
    }
    for (const chunk of splitDecls(clean, ".")) {
      let m = chunk.match(/^([A-Za-z_][\w']*)\s*:\s*type$/);
      if (m) { decls.push({ kind: "alias", name: m[1]!, type: T.named("type") }); continue; }
      m = chunk.match(/^([A-Za-z_][\w']*)\s*:\s*(.+?)\s*=\s*(.+)$/s);
      if (m) { decls.push(typedDef(m[1]!, m[2]!, m[3]!, "twelf", losses)); continue; }
      m = chunk.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
      if (m) { decls.push(nativeDecl(losses, "twelf", "signature", chunk + ".",
        "constructor/signature declaration in an LF family is native-only")); continue; }
      decls.push(nativeDecl(losses, "twelf", "decl", chunk + ".",
        "declaration outside Twelf subset (type/defined constant)"));
    }
    return decls;
  },
  fnEmit: (d, c) => `${d.name} : ${[...d.params.map((p) => c.type(p.type)), c.type(d.ret)].join(" -> ")} = ${d.params.map((p) => `[${p.name}]`).join(" ")} ${fnBodyExpr(d, c)}.`,
  constEmit: (d, c) => `${d.name} : ${c.type(d.type)} = ${c.expr(d.value)}.`,
});
// HOL Light: OCaml host; int arbitrary, div floors, string = char list.
export const holLight = mlPreset({
  lang: "hol-light", name: "HOL Light", ext: ["hol-light"],
  sem: sem({ string: "bytes" }),
  types: TT("int", "float", "bool", "string", "unit"),
  lift(src, losses) {
    const clean = stripComments(src, [], [["(*", "*)"]]);
    return splitDecls(clean, ";;").map((chunk): Decl => {
      if (/`/.test(chunk) || /\b(prove|new_definition|new_axiom|new_theorem|REWRITE_TAC|MESON_TAC|ARITH_TAC|INDUCT_TAC)\b/.test(chunk)) {
        theoremScan("hol-light", chunk, losses);
        return nativeDecl(losses, "hol-light", "theorem", chunk + ";;",
          "HOL term/theorem/tactic proof (backquoted term) is native-only");
      }
      let m = chunk.match(/^let\s+([A-Za-z_][\w']*)\s+((?:[A-Za-z_][\w']*\s+)*)=\s*(.+)$/s);
      if (m && trim(m[2]!)) {
        const params = trim(m[2]!).split(/\s+/).filter(Boolean).map((n) => ({ name: n }));
        return { kind: "fn", name: m[1]!, params, body: bodyOf(m[3]!, "hol-light", losses) };
      }
      m = chunk.match(/^let\s+([A-Za-z_][\w']*)\s*=\s*(.+)$/s);
      if (m) {
        const lam = lambdaOf(m[2]!);
        if (lam.params.length) return { kind: "fn", name: m[1]!, params: lam.params,
          body: bodyOf(lam.body, "hol-light", losses) };
        return { kind: "const", name: m[1]!, value: exprOf(m[2]!, "hol-light", losses) };
      }
      m = chunk.match(/^#load\s+"([^"]+)"$/);
      if (m) return { kind: "import", source: m[1]! };
      return nativeDecl(losses, "hol-light", "decl", chunk + ";;",
        "declaration outside HOL Light subset (let definition)");
    });
  },
  fnEmit: (d, c) => `let ${d.name} ${d.params.map((p) => p.name).join(" ")} = ${fnBodyExpr(d, c)};;`,
  constEmit: (d, c) => `let ${d.name} = ${c.expr(d.value)};;`,
});
// PVS: theory blocks; LEMMA/THEOREM/AXIOM + TCCs native.
export const pvs = mlPreset({
  lang: "pvs", name: "PVS", ext: ["pvs"], sem: sem({}),
  types: TT("int", "real", "bool", "string", "void"),
  lift(src, losses) {
    const clean = stripComments(src, ["%"], []);
    const decls: Decl[] = [];
    const inner = clean.replace(/^.*?THEORY\s+BEGIN/i, "").replace(/\bEND\b[\s\S]*$/i, "");
    for (const chunk of splitDecls(inner, ";")) {
      let m = chunk.match(/^IMPORTING\s+(.+)$/i);
      if (m) { decls.push({ kind: "import", source: trim(m[1]!) }); continue; }
      if (/\b(LEMMA|THEOREM|AXIOM|CONJECTURE|COROLLARY|PROPOSITION|JUDGEMENT)\b/i.test(chunk)) {
        theoremScan("pvs", chunk, losses);
        decls.push(nativeDecl(losses, "pvs", "theorem", chunk + ";",
          "theorem/lemma statement+proof is native-only (kept verbatim)"));
        continue;
      }
      m = chunk.match(/^([A-Za-z_]\w*)\s*\(([^)]*)\)\s*:\s*([A-Za-z0-9_ ]+?)\s*=\s*(.+)$/s);
      if (m) { decls.push({ kind: "fn", name: m[1]!,
        params: paramsOf(m[2]!, "colon"), ret: typeOf(m[3]!),
        body: bodyOf(m[4]!, "pvs", losses) }); continue; }
      m = chunk.match(/^([A-Za-z_]\w*)\s*:\s*TYPE(?:\s*=\s*(.+))?$/is);
      if (m) { decls.push({ kind: "alias", name: m[1]!,
        type: m[2] ? typeOf(m[2]) : T.named(m[1]!) }); continue; }
      m = chunk.match(/^([A-Za-z_]\w*)\s*:\s*([A-Za-z0-9_ ]+?)\s*=\s*(.+)$/s);
      if (m) { decls.push({ kind: "const", name: m[1]!, type: typeOf(m[2]!),
        value: exprOf(m[3]!, "pvs", losses) }); continue; }
      decls.push(nativeDecl(losses, "pvs", "decl", chunk + ";",
        "declaration outside PVS subset (fn/const/type/import)"));
    }
    return decls;
  },
  header: "slop: THEORY BEGIN",
  fnEmit: (d, c) => `${d.name}(${d.params.map((p) => `${p.name}: ${c.type(p.type)}`).join(", ")}): ${c.type(d.ret)} = ${fnBodyExpr(d, c)};`,
  constEmit: (d, c) => `${d.name}: ${c.type(d.type)} = ${c.expr(d.value)};`,
});
// Liquid Haskell: Haskell Int wraps, div floors; {-@ @-} refinements native.
export const liquidHaskell = mlPreset({
  lang: "liquid-haskell", name: "Liquid Haskell", ext: ["liquid-haskell"],
  sem: sem({ intOverflow: "wrap" }),
  types: TT("Int", "Double", "Bool", "String", "()"),
  printEmit: "putStrLn", printLift: { putStrLn: "print", print: "print" },
  lift(src, losses) {
    const decls: Decl[] = []; const sigs = new Map<string, Type[]>();
    for (const m of src.matchAll(/\{-@([\s\S]*?)@-\}/g)) {
      theoremScan("liquid-haskell", m[1]!, losses);
      decls.push(nativeDecl(losses, "liquid-haskell", "refinement", m[0],
        "refinement type/measure/assume annotation is native-only"));
    }
    const clean = stripComments(src.replace(/\{-@[\s\S]*?@-\}/g, " "), ["--"], [["{-", "-}"]]);
    for (const line of clean.split("\n").map(trim).filter(Boolean)) {
      let m = line.match(/^import\s+(?:qualified\s+)?([\w.]+)/);
      if (m) { decls.push({ kind: "import", source: m[1]! }); continue; }
      m = line.match(/^([A-Za-z_][\w']*)\s*::\s*(.+)$/);
      if (m) { sigs.set(m[1]!, splitTop(m[2]!, "->").map((t) => typeOf(t))); continue; }
      m = line.match(/^([A-Za-z_][\w']*)\s+((?:[A-Za-z_][\w']*\s+)*)=\s*(.+)$/);
      if (m && m[1] !== "main") {
        const sig = sigs.get(m[1]!) ?? [];
        const params = trim(m[2]!).split(/\s+/).filter(Boolean)
          .map((n, i) => ({ name: n, type: sig[i] }));
        decls.push({ kind: "fn", name: m[1]!, params,
          ret: sig[sig.length - 1], body: bodyOf(m[3]!, "liquid-haskell", losses,
            { liftCalls: { putStrLn: "print" } }) });
        continue;
      }
      m = line.match(/^main\s*=\s*(.+)$/);
      if (m) { const app = trim(m[1]!.replace(/^do\s+/, ""))
          .match(/^(?:putStrLn|print)\s+(.+)$/);
        decls.push(mainFn([{ kind: "expr", expr: app
          ? callE("print", exprOf(app[1]!, "liquid-haskell", losses))
          : exprOf(m[1]!, "liquid-haskell", losses,
              { liftCalls: { putStrLn: "print" } }) }])); continue; }
      m = line.match(/^([A-Za-z_][\w']*)\s*=\s*(.+)$/);
      if (m) { decls.push({ kind: "const", name: m[1]!,
        type: sigs.get(m[1]!)?.[0], value: exprOf(m[2]!, "liquid-haskell", losses) });
        continue; }
      decls.push(nativeDecl(losses, "liquid-haskell", "decl", line,
        "declaration outside Liquid Haskell subset (sig+def/main/const)"));
    }
    return decls;
  },
  fnEmit: (d, c) => d.name === "_main"
    ? `main = ${c.stmts(d.body).replace(/^return\s+/, "")}`
    : `${d.name} :: ${[...d.params.map((p) => c.type(p.type)), c.type(d.ret)].join(" -> ")}\n${d.name} ${d.params.map((p) => p.name).join(" ")} = ${fnBodyExpr(d, c)}`,
  constEmit: (d, c) => `${d.name} = ${c.expr(d.value)}`,
});
// Maude: rewriting logic; eq definitions lift, rl/crl rewrite rules native.
export const maude = mlPreset({
  lang: "maude", name: "Maude", ext: ["maude"],
  sem: sem({ division: "trunc", string: "bytes" }),
  types: TT("Int", "Float", "Bool", "String", "Unit"),
  lift(src, losses) {
    const clean = stripComments(src, ["***", "---"], []);
    const decls: Decl[] = []; const ops = new Map<string, Type[]>();
    const inner = clean.replace(/^.*?\b(?:fmod|mod|omod)\s+\w+\s+is\b/is, "")
      .replace(/\bend(?:fm|m|om)\b[\s\S]*$/i, "");
    for (const chunk of splitDecls(inner, ".")) {
      let m = chunk.match(/^(?:protecting|including|extending)\s+(\S+)$/i);
      if (m) { decls.push({ kind: "import", source: m[1]! }); continue; }
      m = chunk.match(/^sorts?\s+(.+)$/i);
      if (m) { for (const s of trim(m[1]!).split(/\s+/))
        decls.push({ kind: "alias", name: s, type: T.named(s) }); continue; }
      m = chunk.match(/^ops?\s+([A-Za-z_]\w*)\s*:\s*(.*?)\s*->\s*(\S+)(?:\s+\[.*\])?$/is);
      if (m) { ops.set(m[1]!, [...trim(m[2]!).split(/\s+/).filter(Boolean).map((t) => typeOf(t)),
        typeOf(m[3]!)]); continue; }
      if (/^(?:rl|crl|mb|cmb)\b/i.test(chunk)) {
        decls.push(nativeDecl(losses, "maude", "rewrite-rule", chunk + " .",
          "rewrite/membership rule is native-only")); continue;
      }
      m = chunk.match(/^(?:ceq|eq)\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*=\s*(.+)$/is);
      if (m) {
        if (/^ceq/i.test(chunk)) { decls.push(nativeDecl(losses, "maude",
          "conditional-eq", chunk + " .", "conditional equation is native-only")); continue; }
        const sig = ops.get(m[1]!) ?? [];
        const args = m[2] ? splitTop(m[2], ",") : [];
        if (args.length || sig.length > 1)
          decls.push({ kind: "fn", name: m[1]!,
            params: args.map((a, i) => ({ name: trim(a), type: sig[i] })),
            ret: sig[sig.length - 1], body: bodyOf(m[3]!, "maude", losses) });
        else decls.push({ kind: "const", name: m[1]!, type: sig[0],
          value: exprOf(m[3]!, "maude", losses) });
        continue;
      }
      if (/^vars?\b/i.test(chunk)) continue; // var decls: types ride on eq patterns
      decls.push(nativeDecl(losses, "maude", "decl", chunk + " .",
        "declaration outside Maude subset (sort/op/eq/import)"));
    }
    return decls;
  },
  header: "fmod SLOP is",
  fnEmit: (d, c) => `op ${d.name} : ${d.params.map((p) => c.type(p.type)).join(" ")} -> ${c.type(d.ret)} .\n  eq ${d.name}(${d.params.map((p) => p.name).join(", ")}) = ${fnBodyExpr(d, c)} .`,
  constEmit: (d, c) => `op ${d.name} : -> ${c.type(d.type)} .\n  eq ${d.name} = ${c.expr(d.value)} .`,
});

// ---------------------------------------------------------------- ACL2
// S-expressions; rationals arbitrary (/ exact — declared float, closest
// fit), only nil is false (declared strict-bool, closest fit; 0/""/() are
// true in ACL2, unlike c-like/python). defthm/hints/encapsulate native.
type Sexpr = string | { str: string } | Sexpr[];
function parseSexprs(src: string, lang: string, losses: Losses): Sexpr[] {
  const toks: string[] = []; let i = 0;
  const clean = src.replace(/;[^\n]*/g, " ").replace(/#\|[\s\S]*?\|#/g, " ");
  while (i < clean.length) {
    const c = clean[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"') { let j = i + 1; while (j < clean.length && clean[j] !== '"') { if (clean[j] === "\\") j++; j++; }
      toks.push(clean.slice(i, j + 1)); i = j + 1; continue; }
    if ("()'`,@".includes(c)) { toks.push(c); i++; continue; }
    let j = i; while (j < clean.length && !/[\s()'`,@"]/.test(clean[j]!)) j++;
    toks.push(clean.slice(i, j)); i = j;
  }
  let pos = 0;
  const one = (): Sexpr => {
    const t = toks[pos++];
    if (t === undefined) throw new Error("eof");
    if (t === "(") { const out: Sexpr[] = [];
      while (toks[pos] !== ")") { if (pos >= toks.length) throw new Error("unbalanced ("); out.push(one()); }
      pos++; return out; }
    if (t === "'") return ["quote", one()];
    if (t.startsWith('"')) return { str: JSON.parse(t) as string };
    return t;
  };
  const out: Sexpr[] = [];
  try { while (pos < toks.length) out.push(one()); }
  catch (e) { losses.t2(`${lang}/parse`, `s-expression parse: ${(e as Error).message}`); }
  return out;
}
const sxHead = (s: Sexpr): string =>
  Array.isArray(s) && typeof s[0] === "string" ? s[0].toLowerCase() : "";
function sxExpr(s: Sexpr, lang: string, losses: Losses): Expr {
  if (typeof s === "string") {
    if (/^-?\d+$/.test(s)) return intE(parseInt(s));
    if (/^-?\d+\.\d+$/.test(s)) return { kind: "float", value: parseFloat(s) };
    if (s === "t") return { kind: "bool", value: true };
    if (s === "nil") return { kind: "null" };
    return nameE(s.replace(/^\*|\*$/g, ""));
  }
  if (!Array.isArray(s)) return strE(s.str);
  const head = sxHead(s); const args = s.slice(1);
  const bin: Record<string, string> = { "+": "+", "-": "-", "*": "*", "/": "/",
    "<": "<", ">": ">", "<=": "<=", ">=": ">=", "equal": "==", "=": "==",
    "and": "&&", "or": "||", "mod": "%", "rem": "%" };
  if (head in bin && args.length === 2)
    return binE(bin[head]!, sxExpr(args[0]!, lang, losses), sxExpr(args[1]!, lang, losses));
  if (head === "-" && args.length === 1)
    return { kind: "unary", op: "-", expr: sxExpr(args[0]!, lang, losses) };
  if (head === "not" && args.length === 1)
    return { kind: "unary", op: "!", expr: sxExpr(args[0]!, lang, losses) };
  if (head === "quote") {
    losses.t1(`${lang}/quote`, "quoted literal lifted as value");
    const q = args[0]!;
    return Array.isArray(q) ? { kind: "array", items: q.map((x) => sxExpr(x, lang, losses)) }
      : sxExpr(q, lang, losses);
  }
  if (["car", "cdr", "cons", "list", "append", "length", "abs", "min", "max"].includes(head))
    return callE(head, ...args.map((a) => sxExpr(a, lang, losses)));
  if (head === "if" || head === "cond" || head === "let" || head === "let*") {
    losses.t2(`${lang}/${head}-expr`, `${head} in expression position outside subset`);
    return { kind: "native", source: sxPrint(s), lang };
  }
  return callE(head, ...args.map((a) => sxExpr(a, lang, losses)));
}
function sxBody(s: Sexpr, lang: string, losses: Losses): Stmt[] {
  if (sxHead(s) === "if" && Array.isArray(s) && s.length === 4)
    return [{ kind: "if", cond: sxExpr(s[1]!, lang, losses),
      then: sxBody(s[2]!, lang, losses), else: sxBody(s[3]!, lang, losses) }];
  return [{ kind: "return", value: sxExpr(s, lang, losses) }];
}
function sxPrint(s: Sexpr): string {
  if (typeof s === "string") return s;
  if (!Array.isArray(s)) return JSON.stringify(s.str);
  return `(${s.map(sxPrint).join(" ")})`;
}
function exprSx(e: Expr, losses: Losses): string {
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? "t" : "nil";
    case "string": return JSON.stringify(e.value);
    case "null": return "nil";
    case "name": return e.name;
    case "array": return `(list ${e.items.map((x) => exprSx(x, losses)).join(" ")})`;
    case "binary": {
      const op = { "==": "equal", "!=": "/=", "&&": "and", "||": "or", "%": "mod" }[e.op] ?? e.op;
      return `(${op} ${exprSx(e.left, losses)} ${exprSx(e.right, losses)})`;
    }
    case "unary": return e.op === "!" ? `(not ${exprSx(e.expr, losses)})`
      : `(- ${exprSx(e.expr, losses)})`;
    case "call": return `(${e.callee.kind === "name" ? e.callee.name : "funcall"} ${e.args.map((a) => exprSx(a, losses)).join(" ")})`;
    default:
      losses.t2("acl2/emit-expr", `${e.kind} expression has no ACL2 subset form`);
      return "nil";
  }
}
export const acl2 = preset("acl2", "ACL2", ["acl2"],
  sem({ division: "float", string: "bytes" }),
  (source) => {
    const losses = new Losses(); const decls: Decl[] = [];
    for (const form of parseSexprs(source, "acl2", losses)) {
      const head = sxHead(form);
      if (!Array.isArray(form)) {
        decls.push(nativeDecl(losses, "acl2", "atom", sxPrint(form),
          "top-level atom outside ACL2 subset")); continue;
      }
      if (head === "defun" && form.length >= 4) {
        const name = String(form[1]);
        const params = (Array.isArray(form[2]) ? form[2] : [])
          .map((p) => ({ name: String(p) }));
        const bodyForms = form.slice(3).filter((f) =>
          !(Array.isArray(f) && sxHead(f) === "declare"));
        if (bodyForms.length !== form.length - 3)
          losses.t1("acl2/declare", "declare/xargs guard dropped, reported");
        decls.push({ kind: "fn", name, params,
          body: bodyForms.length ? sxBody(bodyForms[bodyForms.length - 1]!, "acl2", losses) : [] });
      } else if (head === "defconst" && form.length >= 3) {
        decls.push({ kind: "const", name: String(form[1]).replace(/^\*|\*$/g, ""),
          value: sxExpr(form[2]!, "acl2", losses) });
      } else if (head === "include-book") {
        decls.push({ kind: "import", source: String(
          (form[1] as { str?: string })?.str ?? form[1]) });
      } else if (head === "in-package") {
        losses.t1("acl2/in-package", "package declaration dropped, reported");
      } else if (["defthm", "defthmd", "defaxiom", "encapsulate",
        "mutual-recursion", "defmacro", "defstobj", "defattach"].includes(head)) {
        theoremScan("acl2", sxPrint(form), losses);
        decls.push(nativeDecl(losses, "acl2", head, sxPrint(form),
          `${head} (theorem/proof/encapsulation) is native-only`));
      } else {
        decls.push(nativeDecl(losses, "acl2", head || "form", sxPrint(form),
          `top-level form "${head}" outside ACL2 subset (defun/defconst/include-book)`));
      }
    }
    return { module: { decls }, losses };
  },
  (module) => emitWith(module, "acl2", { lang: "acl2", string: true, float: true },
    (d, losses) => {
      switch (d.kind) {
        case "fn": {
          const body = d.body.length === 1 && d.body[0]!.kind === "return" && d.body[0]!.value
            ? exprSx(d.body[0]!.value, losses)
            : d.body.length === 1 && d.body[0]!.kind === "if"
              ? `(if ${exprSx(d.body[0]!.cond, losses)} ${exprSx((d.body[0]!.then[0] as { value?: Expr })?.value ?? { kind: "null" }, losses)} ${exprSx((d.body[0]!.else?.[0] as { value?: Expr })?.value ?? { kind: "null" }, losses)})`
              : (losses.t2("acl2/emit-body", "multi-statement body has no ACL2 subset form"), "nil");
          return `(defun ${d.name} (${d.params.map((p) => p.name).join(" ")})\n  ${body})`;
        }
        case "const": return `(defconst *${d.name}* ${exprSx(d.value, losses)})`;
        case "import": return `(include-book ${JSON.stringify(d.source)})`;
        case "comment": return `; ${d.text}`;
        default: return null;
      }
    }, "(in-package \"ACL2\")"));

// ------------------------------------------- B / Event-B / Z / model chk
// Machines/schemas: variables+operations lift; invariants, guards,
// refinement, temporal formulae are T2 native with the predicate kept.
type MachineCfg = {
  lang: string; name: string; ext: string[]; sem: Semantics;
  lift: (src: string, losses: Losses) => Decl[];
  emit: (module: Module, losses: Losses) => string;
};
function machinePreset(cfg: MachineCfg): LanguagePreset {
  return preset(cfg.lang, cfg.name, cfg.ext, cfg.sem,
    (source) => { const losses = new Losses();
      return { module: { decls: cfg.lift(source, losses) }, losses }; },
    (module) => { const losses = new Losses();
      scanEmit(module, { lang: cfg.lang, string: true, float: true }, losses);
      return { code: cfg.emit(module, losses), losses }; });
}
const assignStmts = (src: string, lang: string, losses: Losses): Stmt[] =>
  splitTop(src, ";").map((part): Stmt => {
    const m = trim(part).match(/^([A-Za-z_]\w*)\s*(?::=|≔|=)\s*(.+)$/s);
    if (m) return { kind: "assign", target: nameE(m[1]!), op: "=",
      value: exprOf(m[2]!, lang, losses, { opMap: { "=": "==" } }) };
    losses.t2(`${lang}/operation-stmt`, `operation statement "${trim(part)}" outside subset`);
    return { kind: "native", source: trim(part), lang };
  });
const stmtText = (s: Stmt, expr: (e: Expr) => string): string =>
  s.kind === "assign" ? `${s.target.kind === "name" ? s.target.name : expr(s.target)} := ${expr(s.value)}`
  : s.kind === "return" && s.value ? expr(s.value)
  : s.kind === "expr" ? expr(s.expr) : s.kind;
const plainExpr = makeExpr({});

export const bMethod = machinePreset({
  lang: "b-method", name: "B Method", ext: ["mch", "imp"],
  sem: sem({ division: "trunc" }),
  lift(src, losses) {
    const decls: Decl[] = [];
    const name = src.match(/\bMACHINE\s+([A-Za-z_]\w*)/)?.[1] ?? "Machine";
    const vars = src.match(/\bVARIABLES\b([\s\S]*?)(?=\b(?:INVARIANT|INITIALISATION|OPERATIONS|END)\b)/)?.[1];
    const fields = vars ? splitTop(vars, ",").map((v) => ({ name: trim(v), type: T.int })) : [];
    if (fields.length) decls.push({ kind: "struct", name, fields });
    const inv = src.match(/\bINVARIANT\b([\s\S]*?)(?=\b(?:INITIALISATION|OPERATIONS|END)\b)/)?.[1];
    if (inv && trim(inv)) decls.push(nativeDecl(losses, "b-method", "invariant",
      `INVARIANT ${trim(inv)}`, "machine invariant predicate is native-only"));
    const init = src.match(/\bINITIALISATION\b([\s\S]*?)(?=\b(?:OPERATIONS|END)\b)/)?.[1];
    if (init && trim(init)) {
      losses.t1("b-method/initialisation", "INITIALISATION lifted as _init fn");
      decls.push({ kind: "fn", name: "_init", params: [],
        body: assignStmts(init, "b-method", losses) });
    }
    const ops = src.match(/\bOPERATIONS\b([\s\S]*?)\bEND\s*$/)?.[1] ?? "";
    for (const m of ops.matchAll(/([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*=\s*BEGIN([\s\S]*?)END/g))
      decls.push({ kind: "fn", name: m[1]!,
        params: m[2] ? splitTop(m[2], ",").map((n) => ({ name: trim(n) })) : [],
        body: assignStmts(m[3]!, "b-method", losses) });
    if (/\b(?:REFINES|SEES|INCLUDES|PROMOTES|EXTENDS|SETS|CONSTANTS|PROPERTIES|ASSERTIONS)\b/.test(src))
      decls.push(nativeDecl(losses, "b-method", "refinement", trim(src).split("\n")[0]!,
        "refinement/sets/constants/properties clause is native-only"));
    if (!decls.length) decls.push(nativeDecl(losses, "b-method", "machine", trim(src),
      "no MACHINE/VARIABLES/OPERATIONS subset found"));
    return decls;
  },
  emit(module, losses) {
    const struct = module.decls.find((d) => d.kind === "struct");
    const parts = [`MACHINE ${struct?.kind === "struct" ? struct.name : "Machine"}`];
    if (struct?.kind === "struct")
      parts.push(`VARIABLES ${struct.fields.map((f) => f.name).join(", ")}`);
    const fns = module.decls.filter((d) => d.kind === "fn");
    if (fns.length) parts.push("OPERATIONS\n" + fns.map((d) => d.kind === "fn"
      ? `  ${d.name}${d.params.length ? `(${d.params.map((p) => p.name).join(", ")})` : ""} =\n  BEGIN\n${indent(d.body.map((s) => stmtText(s, plainExpr)).join(" ;\n"), 2)}\n  END` : "").join("\n"));
    for (const d of module.decls) {
      if (d.kind === "native") { if (d.lang !== "b-method")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as b-method`);
        parts.push(d.source); }
      else if (d.kind !== "struct" && d.kind !== "fn")
        losses.t2(`b-method/emit-${d.kind}`, `${d.kind} decl has no B subset form`);
    }
    parts.push("END");
    return parts.join("\n") + "\n";
  },
});
export const eventB = machinePreset({
  lang: "event-b", name: "Event-B", ext: ["bum", "buc"], sem: sem({ division: "trunc" }),
  lift(src, losses) {
    const decls: Decl[] = [];
    const name = src.match(/\bMACHINE\s+([A-Za-z_]\w*)/)?.[1] ?? "Machine";
    const vars = src.match(/\bVARIABLES\b([\s\S]*?)(?=\b(?:INVARIANTS|EVENTS|END)\b)/)?.[1];
    const fields = vars ? trim(vars).split(/\s+/).filter(Boolean)
      .map((v) => ({ name: v, type: T.int })) : [];
    if (fields.length) decls.push({ kind: "struct", name, fields });
    const inv = src.match(/\bINVARIANTS\b([\s\S]*?)(?=\b(?:EVENTS|END)\b)/)?.[1];
    if (inv && trim(inv)) decls.push(nativeDecl(losses, "event-b", "invariant",
      `INVARIANTS ${trim(inv)}`, "invariant predicates are native-only"));
    for (const m of src.matchAll(/\bEVENT\s+([A-Za-z_]\w*)([\s\S]*?)(?=\bEVENT\b|\bEND\s*$)/g)) {
      const body = m[2]!;
      if (/\b(?:WHEN|WHERE|ANY|GUARD)\b/.test(body))
        decls.push(nativeDecl(losses, "event-b", "guard", `EVENT ${m[1]} ${trim(body)}`,
          "event guard/parameter clause is native-only"));
      const then = body.match(/\bTHEN\b([\s\S]*)/)?.[1] ?? body;
      decls.push({ kind: "fn", name: m[1]!, params: [],
        body: assignStmts(then.replace(/\bEND\b/g, ""), "event-b", losses) });
    }
    if (/\b(?:REFINES|SEES|CONTEXT|AXIOMS|THEOREMS)\b/.test(src))
      decls.push(nativeDecl(losses, "event-b", "refinement", trim(src).split("\n")[0]!,
        "refinement/context/axiom clause is native-only"));
    if (!decls.length) decls.push(nativeDecl(losses, "event-b", "machine", trim(src),
      "no MACHINE/VARIABLES/EVENTS subset found"));
    return decls;
  },
  emit(module, losses) {
    const struct = module.decls.find((d) => d.kind === "struct");
    const parts = [`MACHINE ${struct?.kind === "struct" ? struct.name : "Machine"}`];
    if (struct?.kind === "struct")
      parts.push(`VARIABLES\n${indent(struct.fields.map((f) => f.name).join("\n"))}`);
    const fns = module.decls.filter((d) => d.kind === "fn");
    if (fns.length) parts.push("EVENTS\n" + fns.map((d) => d.kind === "fn"
      ? `  EVENT ${d.name}\n  THEN\n${indent(d.body.map((s) => stmtText(s, plainExpr)).join("\n"), 2)}\n  END` : "").join("\n"));
    for (const d of module.decls) {
      if (d.kind === "native") { if (d.lang !== "event-b")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as event-b`);
        parts.push(d.source); }
      else if (d.kind !== "struct" && d.kind !== "fn")
        losses.t2(`event-b/emit-${d.kind}`, `${d.kind} decl has no Event-B subset form`);
    }
    parts.push("END");
    return parts.join("\n") + "\n";
  },
});
export const zNotation = machinePreset({
  lang: "z-notation", name: "Z Notation", ext: ["zed"], sem: sem({}),
  lift(src, losses) {
    const decls: Decl[] = [];
    for (const m of src.matchAll(/\\begin\{schema\}\{([A-Za-z_]\w*)\}([\s\S]*?)\\end\{schema\}/g)) {
      const [declPart, predPart] = m[2]!.split(/\\where/);
      const fields = (declPart ?? "").split(/\\\\/).map(trim).filter(Boolean)
        .flatMap((line) => {
          const dm = line.match(/^([A-Za-z_][\w, ]*?)\s*:\s*(.+)$/);
          return dm ? splitTop(dm[1]!, ",").map((n) => ({ name: trim(n),
            type: typeOf(dm[2]!.replace(/\\nat|\\num|\\power/g, "int")) })) : [];
        });
      decls.push({ kind: "struct", name: m[1]!, fields });
      if (predPart && trim(predPart))
        decls.push(nativeDecl(losses, "z-notation", "schema-predicate",
          `\\where ${trim(predPart)}`, "schema predicate is native-only"));
    }
    for (const m of src.matchAll(/\\begin\{zed\}([\s\S]*?)\\end\{zed\}/g)) {
      for (const line of m[1]!.split(/\\\\/).map(trim).filter(Boolean)) {
        const cm = line.match(/^([A-Za-z_]\w*)\s*==\s*(.+)$/);
        if (cm && !/\\lambda|\\forall|\\exists/.test(cm[2]!))
          decls.push({ kind: "const", name: cm[1]!,
            value: exprOf(cm[2]!, "z-notation", losses) });
        else decls.push(nativeDecl(losses, "z-notation", "zed-def", line,
          "zed definition with lambda/quantifier is native-only"));
      }
    }
    if (!decls.length) decls.push(nativeDecl(losses, "z-notation", "spec", trim(src),
      "no schema/zed subset found (unicode Z without LaTeX markup is native)"));
    return decls;
  },
  emit(module, losses) {
    const parts: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "struct") parts.push(
        `\\begin{schema}{${d.name}}\n${d.fields.map((f) => `${f.name} : ${f.type?.kind === "int" ? "\\nat" : f.type?.kind === "named" ? f.type.name : "\\nat"}`).join(" \\\\\n")}\n\\end{schema}`);
      else if (d.kind === "const") parts.push(
        `\\begin{zed}\n${d.name} == ${plainExpr(d.value)}\n\\end{zed}`);
      else if (d.kind === "native") { if (d.lang !== "z-notation")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as z-notation`);
        parts.push(d.source); }
      else losses.t2(`z-notation/emit-${d.kind}`, `${d.kind} decl has no Z subset form`);
    }
    return parts.join("\n") + "\n";
  },
});
// PRISM: bounded ints (wrap declared), probabilistic transitions native.
export const prism = machinePreset({
  lang: "prism", name: "PRISM", ext: ["smg"],
  sem: sem({ intOverflow: "wrap", division: "float", truthiness: "c-like",
    null: "null", memory: "manual" }),
  lift(src, losses) {
    const decls: Decl[] = [];
    const clean = stripComments(src, ["//"], [["/*", "*/"]]);
    for (const m of clean.matchAll(/\bconst\s+(?:int|double|bool)\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/g))
      decls.push({ kind: "const", name: m[1]!, type: T.int,
        value: exprOf(m[2]!, "prism", losses) });
    for (const m of clean.matchAll(/\bmodule\s+([A-Za-z_]\w*)([\s\S]*?)\bendmodule\b/g)) {
      for (const vm of m[2]!.matchAll(/([A-Za-z_]\w*)\s*:\s*(\[[^\]]+\]|bool)\s*(?:init\s+([^;]+))?;/g)) {
        losses.t1("prism/bounded-var", `bounded variable ${vm[1]} : ${vm[2]} bridged to const`);
        decls.push({ kind: "const", name: vm[1]!, type: T.named(vm[2]!),
          value: vm[3] ? exprOf(vm[3], "prism", losses) : intE(0) });
      }
      for (const tm of m[2]!.matchAll(/\[([^\]]*)\]\s*([^;]*->[^;]*);/g))
        decls.push(nativeDecl(losses, "prism", "transition",
          `[${tm[1]}] ${trim(tm[2]!)};`,
          "guarded probabilistic transition is native-only"));
    }
    for (const m of clean.matchAll(/^\s*(formula|label|rewards|invariant)\b[^;]*;/gm))
      decls.push(nativeDecl(losses, "prism", m[1]!, trim(m[0]),
        `${m[1]} declaration is native-only`));
    if (!decls.length) decls.push(nativeDecl(losses, "prism", "model", trim(src),
      "no const/module-variable subset found"));
    return decls;
  },
  emit(module, losses) {
    const parts = ["mdp"];
    const vars: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "const" && d.type?.kind === "named")
        vars.push(`  ${d.name} : ${d.type.name} init ${plainExpr(d.value)};`);
      else if (d.kind === "const") parts.push(`const int ${d.name} = ${plainExpr(d.value)};`);
      else if (d.kind === "native") { if (d.lang !== "prism")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as prism`);
        parts.push(d.source); }
      else losses.t2(`prism/emit-${d.kind}`, `${d.kind} decl has no PRISM subset form (transitions are native)`);
    }
    if (vars.length) parts.push(`module Slop\n${vars.join("\n")}\nendmodule`);
    return parts.join("\n") + "\n";
  },
});
// SMV (NuSMV): bounded vars, next/TRANS/spec native.
export const smv = machinePreset({
  lang: "smv", name: "SMV", ext: ["smv"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "null", memory: "manual" }),
  lift(src, losses) {
    const decls: Decl[] = [];
    const clean = stripComments(src, ["--"], []);
    const inits = new Map<string, string>();
    for (const m of clean.matchAll(/\binit\s*\(\s*([A-Za-z_]\w*)\s*\)\s*:=\s*([^;]+);/gi))
      inits.set(m[1]!, m[2]!);
    const varBlock = clean.match(/\bVAR\b([\s\S]*?)(?=\b(?:ASSIGN|DEFINE|TRANS|INIT|SPEC|LTLSPEC|CTLSPEC|INVAR)\b|$)/i)?.[1] ?? "";
    for (const vm of varBlock.matchAll(/([A-Za-z_]\w*)\s*:\s*([^;]+);/g)) {
      const ty = trim(vm[2]!);
      losses.t1("smv/bounded-var", `variable ${vm[1]} : ${ty} bridged to const`);
      decls.push({ kind: "const", name: vm[1]!,
        type: /boolean/i.test(ty) ? T.bool : T.named(ty),
        value: inits.has(vm[1]!) ? exprOf(inits.get(vm[1]!)!, "smv", losses)
          : /boolean/i.test(ty) ? { kind: "bool", value: false } : intE(0) });
    }
    for (const m of clean.matchAll(/\bDEFINE\b([\s\S]*?)(?=\b(?:ASSIGN|TRANS|INIT|SPEC|LTLSPEC|CTLSPEC|INVAR|VAR)\b|$)/gi))
      for (const dm of m[1]!.matchAll(/([A-Za-z_]\w*)\s*:=\s*([^;]+);/g))
        decls.push({ kind: "const", name: dm[1]!,
          value: exprOf(dm[2]!, "smv", losses) });
    for (const m of clean.matchAll(/\b(next\s*\([^)]*\)\s*:=[^;]+;|TRANS\b[^;]*;|LTLSPEC\b[^;]*;|CTLSPEC\b[^;]*;|SPEC\b[^;]*;|INVAR\b[^;]*;|FAIRNESS\b[^;]*;)/gi))
      decls.push(nativeDecl(losses, "smv",
        /^next/i.test(m[1]!) ? "next" : trim(m[1]!).split(/\s/)[0]!.toLowerCase(),
        trim(m[1]!), "transition/temporal specification is native-only"));
    if (!decls.length) decls.push(nativeDecl(losses, "smv", "model", trim(src),
      "no MODULE/VAR/DEFINE subset found"));
    return decls;
  },
  emit(module, losses) {
    const vars: string[] = []; const inits: string[] = []; const parts: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "const") {
        const ty = d.type?.kind === "bool" ? "boolean"
          : d.type?.kind === "named" ? d.type.name : "0..255";
        vars.push(`  ${d.name} : ${ty};`);
        inits.push(`  init(${d.name}) := ${d.value.kind === "bool" ? (d.value.value ? "TRUE" : "FALSE") : plainExpr(d.value)};`);
      } else if (d.kind === "native") { if (d.lang !== "smv")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as smv`);
        parts.push(d.source); }
      else losses.t2(`smv/emit-${d.kind}`, `${d.kind} decl has no SMV subset form (transitions are native)`);
    }
    return [`MODULE main`, ...(vars.length ? ["VAR", ...vars] : []),
      ...(inits.length ? ["ASSIGN", ...inits] : []), ...parts].join("\n") + "\n";
  },
});

// ---------------------------------------------------------------- hardware
const dataSem = (p: Partial<Semantics> = {}): Semantics => sem({
  intOverflow: "float53", division: "float", truthiness: "c-like",
  null: "null", string: "bytes", memory: "manual", ...p });

// GDSII is a binary record stream: no honest text subset in a string IR.
// Non-empty input refuses T2 naming the binary-layout blocker; empty is empty.
export const gdsii = preset("gdsii", "GDSII", ["gds"], dataSem(),
  (source) => {
    const losses = new Losses();
    if (!trim(source)) return { module: { decls: [] }, losses };
    return { module: { decls: [nativeDecl(losses, "gdsii", "binary-layout",
      `<${source.length} bytes>`,
      "GDSII is a binary layout record stream (HEADER/BGNSTR/BOUNDARY/SREF/AREF geometry); the string IR has no binary-layout model — needs a record/geometry IR before any subset is honest")] },
      losses };
  },
  (module) => { const losses = new Losses();
    for (const d of module.decls)
      losses.t2("gdsii/binary-layout",
        "cannot emit binary GDSII layout from IR decls; no geometry model");
    return { code: "", losses }; });

// KiCad: s-expr subset = header + symbol/footprint properties. Geometry
// (wire/segment/xy/gr_*) refuses T2 instead of being dropped.
export const kicad = preset("kicad", "KiCad Schematic/PCB", ["kicad_sch", "kicad_pcb"],
  dataSem(),
  (source) => {
    const losses = new Losses(); const decls: Decl[] = [];
    const forms = parseSexprs(source, "kicad", losses);
    const root = forms[0];
    if (!Array.isArray(root) || !/^kicad_(sch|pcb)$/.test(sxHead(root))) {
      decls.push(nativeDecl(losses, "kicad", "root", trim(source).slice(0, 200),
        "expected (kicad_sch ...) or (kicad_pcb ...) root"));
      return { module: { decls }, losses };
    }
    const walk = (s: Sexpr): void => {
      if (!Array.isArray(s)) return;
      const head = sxHead(s);
      if (["wire", "segment", "via", "zone", "gr_line", "gr_rect", "gr_circle",
        "arc", "dimension", "filled_polygon"].includes(head)) {
        losses.t2(`kicad/${head}`, `${head} geometry is native-only`);
        decls.push({ kind: "native", source: sxPrint(s), lang: "kicad" });
        return;
      }
      if (head === "symbol" || head === "footprint") {
        const props: Record<string, string> = {};
        const findProps = (x: Sexpr): void => {
          if (!Array.isArray(x)) return;
          if (sxHead(x) === "property" && x.length >= 3)
            props[String((x[1] as { str?: string })?.str ?? x[1])] =
              String((x[2] as { str?: string })?.str ?? x[2]);
          else x.forEach(findProps);
        };
        findProps(s);
        const ref = props["Reference"] ?? String((s[1] as { str?: string })?.str ?? head);
        decls.push({ kind: "struct", name: ref.replace(/[^A-Za-z0-9_]/g, "_"),
          fields: Object.entries(props).map(([k, v]) => ({
            name: k.replace(/[^A-Za-z0-9_]/g, "_"), type: T.string })) });
        losses.t1("kicad/properties",
          `${head} ${ref} lifted as struct of property names; values/placement not in IR`);
        return;
      }
      if (["version", "generator", "uuid", "paper", "title_block", "lib_symbols",
        "layers", "setup", "net", "net_class"].includes(head)) {
        losses.t1(`kicad/${head}`, `${head} header block not in IR, reported`);
        return;
      }
      s.slice(1).forEach(walk);
    };
    root.slice(1).forEach(walk);
    return { module: { decls }, losses };
  },
  (module) => { const r = emitWith(module, "kicad", { lang: "kicad", string: true },
    (d, losses) => {
      if (d.kind === "struct")
        return `  (symbol (property "Reference" ${JSON.stringify(d.name)})${
          d.fields.filter((f) => f.name !== "Reference")
            .map((f) => ` (property ${JSON.stringify(f.name)} "")`).join("")})`;
      return null;
    }, "(kicad_sch (version 20231120) (generator \"slop\")");
    return { code: r.code + ")\n", losses: r.losses }; });
// LEF: MACRO/PIN subset; LAYER/VIA/OBS geometry native.
export const lef = machinePreset({
  lang: "lef", name: "LEF", ext: ["lef"], sem: dataSem(),
  lift(src, losses) {
    const decls: Decl[] = [];
    for (const m of src.matchAll(/\bMACRO\s+([A-Za-z_]\w*)([\s\S]*?)\bEND\s+\1\b/g)) {
      const fields: { name: string; type?: Type }[] = [];
      for (const pm of m[2]!.matchAll(/\bPIN\s+([A-Za-z_]\w*)([\s\S]*?)\bEND\s+\1\b/g)) {
        const dir = pm[2]!.match(/\bDIRECTION\s+(INPUT|OUTPUT|INOUT)\b/)?.[1] ?? "INOUT";
        fields.push({ name: pm[1]!, type: T.named(dir) });
        if (/\bPORT\b/.test(pm[2]!))
          losses.t2("lef/pin-port", `pin ${pm[1]} PORT geometry is native-only`);
      }
      const size = m[2]!.match(/\bSIZE\s+([\d.]+)\s+BY\s+([\d.]+)\s*;/);
      if (size) losses.t1("lef/size", `macro size ${size[1]}x${size[2]} not in IR, reported`);
      decls.push({ kind: "struct", name: m[1]!, fields });
    }
    for (const m of src.matchAll(/\b(LAYER|VIA|VIARULE|SITE|PROPERTYDEFINITIONS)\s+([A-Za-z_]\w*)[\s\S]*?\bEND\s+\2\b/g))
      decls.push(nativeDecl(losses, "lef", m[1]!.toLowerCase(), trim(m[0]).slice(0, 200),
        `${m[1]} technology/geometry block is native-only`));
    if (!decls.length) decls.push(nativeDecl(losses, "lef", "file", trim(src).slice(0, 200),
      "no MACRO/PIN subset found"));
    return decls;
  },
  emit(module, losses) {
    const parts = ["VERSION 5.8 ;", "BUSBITCHARS \"[]\" ;"];
    for (const d of module.decls) {
      if (d.kind === "struct") parts.push(`MACRO ${d.name}\n  CLASS CORE ;\n${
        d.fields.map((f) => `  PIN ${f.name}\n    DIRECTION ${f.type?.kind === "named" ? f.type.name : "INOUT"} ;\n  END ${f.name}`).join("\n")}\nEND ${d.name}`);
      else if (d.kind === "native") { if (d.lang !== "lef")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as lef`);
        parts.push(d.source); }
      else losses.t2(`lef/emit-${d.kind}`, `${d.kind} decl has no LEF subset form`);
    }
    parts.push("END LIBRARY");
    return parts.join("\n") + "\n";
  },
});
// Liberty: library/cell/pin/area subset; timing tables native.
export const liberty = machinePreset({
  lang: "liberty", name: "Liberty", ext: ["lib"], sem: dataSem(),
  lift(src, losses) {
    const decls: Decl[] = [];
    const lib = src.match(/\blibrary\s*\(\s*([A-Za-z_]\w*)\s*\)\s*\{/);
    if (lib) losses.t1("liberty/library", `library ${lib[1]} header not in IR, reported`);
    for (const m of src.matchAll(/\bcell\s*\(\s*([A-Za-z_]\w*)\s*\)\s*\{/g)) {
      const [inner] = takeBraced(src.slice(m.index! + m[0].length - 1));
      const fields: { name: string; type?: Type }[] = [];
      for (const pm of inner.matchAll(/\bpin\s*\(\s*([A-Za-z_]\w*)\s*\)\s*\{([^}]*)\}/g)) {
        const dir = pm[2]!.match(/\bdirection\s*:\s*(\w+)\s*;/)?.[1] ?? "inout";
        fields.push({ name: pm[1]!, type: T.named(dir) });
      }
      const area = inner.match(/\barea\s*:\s*([\d.]+)\s*;/);
      if (area) decls.push({ kind: "const", name: `${m[1]}_area`, type: T.float,
        value: { kind: "float", value: parseFloat(area[1]!) } });
      if (/\b(?:timing|internal_power|leakage_power|ff|latch|statetable)\s*\(/.test(inner))
        losses.t2("liberty/timing", `cell ${m[1]} timing/power/state groups are native-only`);
      decls.push({ kind: "struct", name: m[1]!, fields });
    }
    if (!decls.length) decls.push(nativeDecl(losses, "liberty", "file",
      trim(src).slice(0, 200), "no library/cell/pin subset found"));
    return decls;
  },
  emit(module, losses) {
    const cells: string[] = []; const areas = new Map<string, string>();
    for (const d of module.decls) {
      if (d.kind === "const" && d.name.endsWith("_area"))
        areas.set(d.name.slice(0, -5), plainExpr(d.value));
      else if (d.kind === "struct") cells.push(`  cell (${d.name}) {\n${
        areas.has(d.name) ? `    area : ${areas.get(d.name)} ;\n` : ""}${
        d.fields.map((f) => `    pin (${f.name}) { direction : ${f.type?.kind === "named" ? f.type.name : "inout"} ; }`).join("\n")}\n  }`);
      else if (d.kind === "native") { if (d.lang !== "liberty")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as liberty`);
        cells.push(d.source); }
      else losses.t2(`liberty/emit-${d.kind}`, `${d.kind} decl has no Liberty subset form`);
    }
    return `library (slop) {\n${cells.join("\n")}\n}\n`;
  },
});
// SDC: Tcl constraint commands -> call statements in _main, back again.
const SDC_CMDS = new Set(["create_clock", "create_generated_clock", "set_input_delay",
  "set_output_delay", "set_false_path", "set_multicycle_path", "set_max_delay",
  "set_min_delay", "set_clock_uncertainty", "set_clock_latency", "set_load",
  "set_driving_cell", "set_input_transition", "set_wire_load_model",
  "set_operating_conditions", "set_clock_groups", "set_case_analysis"]);
export const sdc = preset("sdc", "Synopsys Design Constraints", ["sdc"], dataSem(),
  (source) => {
    const losses = new Losses(); const body: Stmt[] = [];
    for (const raw of source.split("\n")) {
      const line = trim(raw.replace(/#.*$/, ""));
      if (!line) continue;
      const toks = line.match(/\[[^\]]*\]|"[^"]*"|\S+/g) ?? [];
      const cmd = toks[0]!;
      if (!SDC_CMDS.has(cmd)) {
        losses.t2(`sdc/${cmd}`, `Tcl command "${cmd}" outside SDC constraint subset`);
        body.push({ kind: "native", source: line, lang: "sdc" });
        continue;
      }
      const args: Expr[] = toks.slice(1).map((t) =>
        /^-?\d+(\.\d+)?$/.test(t) ? (/[.]/ .test(t)
          ? { kind: "float", value: parseFloat(t) } as Expr : intE(parseInt(t)))
        : strE(t.replace(/^"|"$/g, "")));
      body.push({ kind: "expr", expr: callE(cmd, ...args) });
    }
    return { module: { decls: body.length ? [mainFn(body)] : [] }, losses };
  },
  (module) => { const losses = new Losses(); const parts: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "fn") for (const s of d.body) {
        if (s.kind === "expr" && s.expr.kind === "call" && s.expr.callee.kind === "name")
          parts.push(`${s.expr.callee.name} ${s.expr.args.map((a) =>
            a.kind === "string" ? a.value : plainExpr(a)).join(" ")}`);
        else if (s.kind === "native" && s.lang === "sdc") parts.push(s.source);
        else losses.t2("sdc/emit-stmt", `${s.kind} statement has no SDC subset form`);
      }
      else if (d.kind === "native") { if (d.lang !== "sdc")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as sdc`);
        parts.push(d.source); }
      else losses.t2(`sdc/emit-${d.kind}`, `${d.kind} decl has no SDC subset form`);
    }
    return { code: parts.join("\n") + "\n", losses }; });
// SPICE: component lines -> const calls; .model/.tran/.subckt native.
const SPICE_KIND: Record<string, string> = { R: "resistor", C: "capacitor",
  L: "inductor", V: "vsource", I: "isource", D: "diode", Q: "bjt", M: "mosfet" };
export const spice = machinePreset({
  lang: "spice", name: "SPICE", ext: ["cir", "sp"], sem: dataSem(),
  lift(src, losses) {
    const decls: Decl[] = [];
    const lines = src.split("\n").map(trim).filter((l) => l && !l.startsWith("*"));
    lines.forEach((line, idx) => {
      if (idx === 0 && !/^[A-Za-z]\w*\s/.test(line) && !line.startsWith(".")) {
        losses.t1("spice/title", `title line "${line}" not in IR, reported`); return;
      }
      if (/^\.end\b/i.test(line)) return;
      if (line.startsWith(".")) {
        decls.push(nativeDecl(losses, "spice", line.split(/\s/)[0]!.slice(1).toLowerCase(),
          line, `${line.split(/\s/)[0]} directive/model/analysis is native-only`));
        return;
      }
      const toks = line.split(/\s+/);
      const kind = SPICE_KIND[toks[0]![0]!.toUpperCase()];
      if (!kind || toks.length < 3) {
        decls.push(nativeDecl(losses, "spice", "component", line,
          "component line outside SPICE subset (R/C/L/V/I/D/Q/M)"));
        return;
      }
      const valueTok = toks[toks.length - 1]!;
      const scale: Record<string, number> = { k: 1e3, meg: 1e6, m: 1e-3,
        u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, g: 1e9 };
      const vm = valueTok.match(/^(-?[\d.]+)(meg|[kmunpf g])?$/i);
      const value: Expr = vm ? { kind: "float",
        value: parseFloat(vm[1]!) * (scale[(vm[2] ?? "").toLowerCase()] ?? 1) }
        : strE(valueTok);
      decls.push({ kind: "const", name: toks[0]!,
        value: callE(kind, ...toks.slice(1, -1).map(strE), value) });
    });
    return decls;
  },
  emit(module, losses) {
    const parts = ["slop netlist"];
    const rev = Object.fromEntries(Object.entries(SPICE_KIND).map(([k, v]) => [v, k]));
    for (const d of module.decls) {
      if (d.kind === "const" && d.value.kind === "call" &&
          d.value.callee.kind === "name" && rev[d.value.callee.name])
        parts.push(`${d.name} ${d.value.args.map((a) =>
          a.kind === "string" ? a.value : plainExpr(a)).join(" ")}`);
      else if (d.kind === "native") { if (d.lang !== "spice")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as spice`);
        parts.push(d.source); }
      else losses.t2(`spice/emit-${d.kind}`, `${d.kind} decl has no SPICE subset form`);
    }
    parts.push(".end");
    return parts.join("\n") + "\n";
  },
});
// SystemC: C++ embedded; SC_MODULE/ports/methods lift, SC_CTOR sensitivity
// registration is T2 (it is the concurrency semantics, not boilerplate).
export const systemc = preset("systemc", "SystemC", ["systemc"],
  sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "null", string: "utf8", memory: "manual" }),
  (source) => {
    const losses = new Losses(); const decls: Decl[] = [];
    const clean = stripComments(source, ["//"], [["/*", "*/"]])
      .replace(/#include\s*<[^>]+>/g, (m) => { losses.t1("systemc/include",
        `${trim(m)} not in IR, reported`); return " "; })
      .replace(/using\s+namespace\s+[\w:]+\s*;/g, " ");
    const modM = clean.match(/\bSC_MODULE\s*\(\s*([A-Za-z_]\w*)\s*\)\s*\{/);
    const scope = modM ? takeBraced(clean.slice(modM.index! + modM[0].length - 1))[0] : clean;
    const fields: { name: string; type?: Type }[] = [];
    const methods: Extract<Decl, { kind: "fn" }>[] = [];
    let rest = scope;
    for (const pm of scope.matchAll(/\b(sc_in|sc_out|sc_inout|sc_signal|sc_clock)\s*<\s*([^>]+)>\s+([A-Za-z_]\w*)\s*;/g)) {
      fields.push({ name: pm[3]!, type: T.named(`${pm[1]}<${trim(pm[2]!)}>`) });
      rest = rest.replace(pm[0], " ");
    }
    if (/\bSC_CTOR\b|\bSC_METHOD\b|\bSC_THREAD\b|\bsensitive\b/.test(rest))
      losses.t2("systemc/registration",
        "SC_CTOR/SC_METHOD/SC_THREAD/sensitive registration is concurrency semantics, native-only");
    rest = rest.replace(/\bSC_CTOR\s*\([^)]*\)\s*\{[\s\S]*?\}/, " ");
    for (const fm of rest.matchAll(/\b(?:void|int|bool|double|float|long)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*\{/g)) {
      const [body] = takeBraced(rest.slice(fm.index! + fm[0].length - 1));
      const bp = new BraceParser(body, { lang: "systemc", types: TYPES,
        typeFirst: true, letKws: ["auto"],
        liftCalls: { printf: "print" } }, losses);
      let stmtsBody: Stmt[] = [];
      try { stmtsBody = bp.stmts(); }
      catch (e) { losses.t2("systemc/parse", `method body: ${(e as Error).message}`); }
      methods.push({ kind: "fn", name: fm[1]!,
        params: fm[2] && trim(fm[2]) !== "void" ? paramsOf(fm[2], "type-first") : [],
        body: stmtsBody });
    }
    if (modM) decls.push({ kind: "class", name: modM[1]!, fields, methods });
    else decls.push(...methods);
    if (!decls.length) decls.push(nativeDecl(losses, "systemc", "module",
      trim(source).slice(0, 200), "no SC_MODULE/ports/method subset found"));
    return { module: { decls }, losses };
  },
  (module) => emitWith(module, "systemc",
    { lang: "systemc", string: true, float: true },
    (d, losses) => {
      const expr = makeExpr({ calls: { print: "printf" } });
      const stmts = makeStmts({ expr, type: (t) => typeStr(t, TT("int", "double", "bool", "std::string")),
        letDecl: (s, e, ty) => `${ty(s.type)} ${s.name}${s.init ? ` = ${e(s.init)}` : ""};` });
      if (d.kind === "class") {
        losses.t1("systemc/registration",
          "SC_CTOR/SC_METHOD registration not in IR; add manually");
        return `SC_MODULE(${d.name}) {\n${indent([
          ...d.fields.map((f) => `${f.type?.kind === "named" ? f.type.name : "sc_signal<int>"} ${f.name};`),
          ...d.methods.map((m) => `void ${m.name}() {\n${indent(stmts(m.body))}\n}`),
        ].join("\n"))}\n};`;
      }
      if (d.kind === "fn")
        return `void ${d.name}(${d.params.map((p) => `int ${p.name}`).join(", ")}) {\n${indent(stmts(d.body))}\n}`;
      if (d.kind === "const") return `const int ${d.name} = ${expr(d.value)};`;
      return null;
    }, '#include <systemc.h>\nusing namespace sc_core;'));
// SystemVerilog: module/ports/assign/function subset; always_*/initial/
// fork/join concurrency + timing (#delay, @edge) native. .sv stays Verilog's.
export const systemverilog = preset("systemverilog", "SystemVerilog", ["svh"],
  sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "null", string: "bytes", memory: "manual" }),
  (source) => {
    const losses = new Losses(); const decls: Decl[] = [];
    const clean = stripComments(source, ["//"], [["/*", "*/"]]);
    for (const m of clean.matchAll(/\b(always_ff|always_comb|always_latch|always|initial|fork|generate|interface|package|class|program|checker|property|sequence|covergroup)\b/g))
      losses.t2(`systemverilog/${m[1]}`,
        `${m[1]} block (concurrency/timing/class) is native-only`);
    if (/#\s*\d|@\s*\(/.test(clean))
      losses.t2("systemverilog/timing", "#delay/@event timing control is native-only");
    const modM = clean.match(/\bmodule\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*;/);
    const fields: { name: string; type?: Type }[] = [];
    if (modM?.[2]) for (const port of splitTop(modM[2], ",")) {
      const pm = trim(port).match(/^(input|output|inout)\s+(?:logic|wire|reg)?\s*(\[[^\]]+\])?\s*([A-Za-z_]\w*)$/);
      if (pm) { if (pm[2]) losses.t1("systemverilog/width",
          `port ${pm[3]} width ${pm[2]} not in IR, reported`);
        fields.push({ name: pm[3]!, type: T.named(pm[1]!) }); }
      else if (/^[A-Za-z_]\w*$/.test(trim(port)))
        fields.push({ name: trim(port), type: T.named("inout") });
    }
    const methods: Extract<Decl, { kind: "fn" }>[] = [];
    for (const fm of clean.matchAll(/\bfunction\s+(?:automatic\s+)?(?:int|logic|bit|void)?\s*(?:\[[^\]]+\])?\s*([A-Za-z_]\w*)\s*\(([^)]*)\)\s*;([\s\S]*?)\bendfunction\b/g)) {
      const bp = new BraceParser(fm[3]!, { lang: "systemverilog", types: TYPES,
        typeFirst: true, letKws: ["logic", "int", "bit", "var"] }, losses);
      let body: Stmt[] = [];
      try { body = bp.stmts(); }
      catch (e) { losses.t2("systemverilog/parse", `function body: ${(e as Error).message}`); }
      methods.push({ kind: "fn", name: fm[1]!,
        params: fm[2] ? paramsOf(fm[2], "type-first") : [], ret: T.int, body });
    }
    for (const am of clean.matchAll(/\bassign\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/g)) {
      losses.t1("systemverilog/assign",
        "continuous assign bridged to IR const (no signal semantics in IR)");
      decls.push({ kind: "const", name: am[1]!,
        value: exprOf(am[2]!, "systemverilog", losses) });
    }
    for (const lm of clean.matchAll(/\blocalparam\s+(?:int\s+)?([A-Za-z_]\w*)\s*=\s*([^;]+);/g))
      decls.push({ kind: "const", name: lm[1]!, type: T.int,
        value: exprOf(lm[2]!, "systemverilog", losses) });
    if (modM) decls.unshift({ kind: "class", name: modM[1]!, fields, methods });
    else decls.push(...methods);
    if (!decls.length) decls.push(nativeDecl(losses, "systemverilog", "module",
      trim(source).slice(0, 200), "no module/ports/assign/function subset found"));
    return { module: { decls }, losses };
  },
  (module) => {
    const losses = new Losses();
    scanEmit(module, { lang: "systemverilog", string: true }, losses);
    const expr = makeExpr({});
    const stmts = makeStmts({ expr, type: () => "int",
      letDecl: (st, e) => `int ${st.name}${st.init ? ` = ${e(st.init)}` : ""};` });
    const fnText = (m: Extract<Decl, { kind: "fn" }>) =>
      `function int ${m.name}(${m.params.map((pp) => `int ${pp.name}`).join(", ")});\n${indent(stmts(m.body))}\nendfunction`;
    const cls = module.decls.find((d) => d.kind === "class");
    const inner: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "const") inner.push(`assign ${d.name} = ${expr(d.value)};`);
      else if (d.kind === "fn") inner.push(fnText(d));
      else if (d.kind === "native") { if (d.lang !== "systemverilog")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as systemverilog`);
        inner.push(d.source); }
      else if (d.kind !== "class")
        losses.t2(`systemverilog/emit-${d.kind}`, `${d.kind} decl has no SystemVerilog subset form`);
    }
    if (cls?.kind === "class")
      inner.unshift(...cls.methods.map(fnText));
    const code = cls?.kind === "class"
      ? `module ${cls.name}(${cls.fields.map((f) => `${f.type?.kind === "named" ? f.type.name : "inout"} logic ${f.name}`).join(", ")});\n${indent(inner.join("\n"))}\nendmodule\n`
      : inner.join("\n") + "\n";
    return { code, losses };
  });

// ------------------------------------------------------------- esoteric
// Stack subset (05AB1E/Vyxal): explicit stack IR like esoteric.ts —
// let stack = []; stack.append(x); _b = stack.pop(); _a = stack.pop();
// stack.append(_a op _b); print(stack.pop()). Emitters pattern-match
// exactly these shapes; anything else T2. Unknown chars T2 on lift.
type StackOp = { push: Expr } | { bin: string; rhs?: Expr } | { print: true }
  | { dup: true } | { drop: true };
const popE = (): Expr => ({ kind: "call",
  callee: { kind: "member", object: nameE("stack"), name: "pop" }, args: [] });
function stackModule(ops: StackOp[]): Module {
  const body: Stmt[] = [{ kind: "let", name: "stack", mutable: true,
    init: { kind: "array", items: [] } }];
  for (const op of ops) {
    if ("push" in op) body.push({ kind: "expr", expr: { kind: "call",
      callee: { kind: "member", object: nameE("stack"), name: "append" },
      args: [op.push] } });
    else if ("bin" in op) body.push(
      { kind: "let", name: "_b", mutable: true, init: popE() },
      { kind: "let", name: "_a", mutable: true, init: popE() },
      { kind: "expr", expr: { kind: "call",
        callee: { kind: "member", object: nameE("stack"), name: "append" },
        args: [binE(op.bin, nameE("_a"), nameE("_b"))] } });
    else if ("print" in op) body.push({ kind: "expr", expr: callE("print", popE()) });
    else if ("dup" in op) body.push({ kind: "expr", expr: { kind: "call",
      callee: { kind: "member", object: nameE("stack"), name: "append" },
      args: [{ kind: "index", object: nameE("stack"), index: intE(-1) }] } });
    else body.push({ kind: "expr", expr: popE() });
  }
  return { decls: [mainFn(body)] };
}
function stackMatch(module: Module, lang: string, losses: Losses): StackOp[] | null {
  const fns = module.decls.filter((d) => d.kind === "fn");
  if (module.decls.some((d) => d.kind !== "fn" && d.kind !== "comment") ||
      fns.length !== 1 || fns[0]!.kind !== "fn") {
    losses.t2(`${lang}/emit`, "only a single _main stack program emits here");
    return null;
  }
  const body = (fns[0] as Extract<Decl, { kind: "fn" }>).body;
  const ops: StackOp[] = []; let ok = true;
  const isAppend = (s: Stmt): Expr | null => s.kind === "expr" &&
    s.expr.kind === "call" && s.expr.callee.kind === "member" &&
    s.expr.callee.name === "append" ? s.expr.args[0]! : null;
  for (let i = 0; i < body.length; i++) {
    const s = body[i]!;
    if (s.kind === "let" && s.name === "stack") continue;
    if (s.kind === "comment") continue;
    if (s.kind === "let" && s.name === "_b" && body[i + 1]?.kind === "let" &&
        (body[i + 1] as { name?: string }).name === "_a") {
      const arg = body[i + 2] ? isAppend(body[i + 2]!) : null;
      if (arg?.kind === "binary") { const bInit = (s as { init?: Expr }).init;
        ops.push({ bin: arg.op, rhs: bInit?.kind === "int" ? bInit : undefined });
        i += 2; continue; }
    }
    const arg = isAppend(s);
    if (arg) {
      if (arg.kind === "index") ops.push({ dup: true });
      else ops.push({ push: arg });
      continue;
    }
    if (s.kind === "expr" && s.expr.kind === "call" &&
        s.expr.callee.kind === "name" && s.expr.callee.name === "print") {
      ops.push({ print: true }); continue;
    }
    if (s.kind === "expr" && s.expr.kind === "call" &&
        s.expr.callee.kind === "member" && s.expr.callee.name === "pop") {
      ops.push({ drop: true }); continue;
    }
    ok = false;
    losses.t2(`${lang}/emit`, `statement is not a stack operation: ${s.kind}`);
  }
  return ok ? ops : null;
}
type GolfCfg = { lang: string; name: string; ext: string[]; sem: Semantics;
  chars: Record<string, StackOp>; stringDelim?: string; implicitPrint?: boolean;
  emitChar: (op: StackOp, losses: Losses) => string | null };
function golfPreset(cfg: GolfCfg): LanguagePreset {
  return preset(cfg.lang, cfg.name, cfg.ext, cfg.sem,
    (source) => {
      const losses = new Losses(); const ops: StackOp[] = [];
      let i = 0; const src = source.replace(/\s+$/g, "");
      while (i < src.length) {
        const c = src[i]!;
        if (/\s/.test(c)) { i++; continue; }
        if (/[0-9]/.test(c)) { let j = i; while (/[0-9]/.test(src[j] ?? "")) j++;
          ops.push({ push: intE(parseInt(src.slice(i, j))) }); i = j; continue; }
        if (cfg.stringDelim && c === cfg.stringDelim) {
          const j = src.indexOf(cfg.stringDelim, i + 1);
          if (j < 0) { losses.t2(`${cfg.lang}/string`, "unterminated string"); break; }
          ops.push({ push: strE(src.slice(i + 1, j)) }); i = j + 1; continue;
        }
        const op = cfg.chars[c];
        if (op) { ops.push(op); i++; continue; }
        losses.t2(`${cfg.lang}/builtin-${c}`,
          `builtin "${c}" outside named subset (${Object.keys(cfg.chars).join(" ")} digits)`);
        i++;
      }
      if (cfg.implicitPrint && !ops.some((o) => "print" in o) && ops.length) {
        losses.t1(`${cfg.lang}/implicit-output`,
          "implicit output of top of stack lifted as print(stack.pop())");
        ops.push({ print: true });
      }
      return { module: stackModule(ops), losses };
    },
    (module) => {
      const losses = new Losses();
      const ops = stackMatch(module, cfg.lang, losses);
      if (!ops) return { code: "", losses };
      let out = "";
      ops.forEach((op, idx) => {
        if ("print" in op && cfg.implicitPrint && idx === ops.length - 1) return;
        const ch = cfg.emitChar(op, losses);
        if (ch === null) losses.t2(`${cfg.lang}/emit-op`, "stack op has no subset char");
        else { if (/[0-9]$/.test(out) && /^[0-9]/.test(ch)) out += " "; out += ch; }
      });
      return { code: out + "\n", losses };
    });
}
const golfChars = (print: string, dup?: string, drop?: string) => ({
  "+": { bin: "+" } as StackOp, "-": { bin: "-" } as StackOp,
  "*": { bin: "*" } as StackOp, "/": { bin: "/" } as StackOp,
  "%": { bin: "%" } as StackOp, [print]: { print: true } as StackOp,
  ...(dup ? { [dup]: { dup: true } as StackOp } : {}),
  ...(drop ? { [drop]: { drop: true } as StackOp } : {}),
});
const golfEmit = (print: string, dup?: string, drop?: string) =>
  (op: StackOp): string | null =>
    "push" in op ? op.push.kind === "int" ? String(op.push.value)
      : op.push.kind === "string" ? `"${op.push.value}"` : null
    : "bin" in op ? (op.rhs ? null : op.bin) : "print" in op ? print
    : "dup" in op ? dup ?? null : drop ?? null;
// 05AB1E: / is float division, , prints with newline, D duplicates.
export const abe05 = golfPreset({
  lang: "abe05", name: "05AB1E", ext: ["05ab1e"],
  sem: sem({ division: "float", truthiness: "python", null: "null", memory: "gc" }),
  chars: golfChars(",", "D"), stringDelim: '"', implicitPrint: true,
  emitChar: golfEmit(",", "D"),
});
// Vyxal: , prints, : duplicates, _ drops; implicit output.
export const vyxal = golfPreset({
  lang: "vyxal", name: "Vyxal", ext: ["vyxal"],
  sem: sem({ division: "float", truthiness: "python", null: "null", memory: "gc" }),
  chars: golfChars(",", ":", "_"), implicitPrint: true,
  emitChar: golfEmit(",", ":", "_"),
});
// Jelly: chain arithmetic subset only (nilad/dyad chain of numbers and
// + - × ÷ %); atoms/quicks/links outside it T2 — not a stack preset.
export const jelly = preset("jelly", "Jelly", ["jelly"],
  sem({ division: "float", truthiness: "python", null: "null" }),
  (source) => {
    const losses = new Losses();
    const src = trim(source);
    const toks = src.match(/\d+|[+\-×÷%]/g) ?? [];
    if (toks.join("") !== src.replace(/\s/g, "")) {
      const bad = [...src].find((c) => !/[\d+\-×÷%\s]/.test(c)) ?? "?";
      return { module: { decls: [nativeDecl(losses, "jelly", `atom-${bad}`, src,
        `Jelly atom/quick "${bad}" outside chain-arithmetic subset (digits + - × ÷ %); chain arity semantics for the full atom set are native`)] }, losses };
    }
    let expr: Expr | null = null; let pending: string | null = null;
    const opMap: Record<string, string> = { "×": "*", "÷": "/" };
    for (const t of toks) {
      if (/^\d+$/.test(t)) {
        const n = intE(parseInt(t));
        expr = expr && pending ? binE(opMap[pending] ?? pending, expr, n) : n;
        pending = null;
      } else pending = t;
    }
    losses.t1("jelly/implicit-output", "implicit output lifted as print(expr)");
    return { module: { decls: [mainFn([{ kind: "expr",
      expr: callE("print", expr ?? intE(0)) }])] }, losses };
  },
  (module) => {
    const losses = new Losses();
    const fn = module.decls.find((d) => d.kind === "fn");
    const stmt = fn?.kind === "fn" ? fn.body[0] : undefined;
    const inner = stmt?.kind === "expr" && stmt.expr.kind === "call"
      ? stmt.expr.args[0] : undefined;
    if (!inner) { losses.t2("jelly/emit", "only _main print(arithmetic) emits as Jelly chain");
      return { code: "", losses }; }
    const render = (e: Expr): string | null => e.kind === "int" ? String(e.value)
      : e.kind === "binary" && ["+", "-", "*", "/", "%"].includes(e.op)
        ? (() => { const l = render(e.left); const r = e.right.kind === "int" ? String(e.right.value) : null;
            return l && r ? `${l}${{ "*": "×", "/": "÷" }[e.op] ?? e.op}${r}` : null; })()
      : null;
    const out = render(inner);
    if (!out) losses.t2("jelly/emit", "expression is not a left-assoc arithmetic chain");
    return { code: (out ?? "") + "\n", losses };
  });
// Prefix golfing (Husk functional prefix / Pyth imperative prefix):
// arity-known ops only; implicit input (Pyth Q) and tacit combinators T2.
function prefixPreset(cfg: { lang: string; name: string; ext: string[];
  sem: Semantics; printTok?: string; stringTok?: boolean }): LanguagePreset {
  const binOps: Record<string, string> = { "+": "+", "-": "-", "*": "*",
    "/": "/", "÷": "/", "%": "%", "=": "==", "<": "<", ">": ">" };
  return preset(cfg.lang, cfg.name, cfg.ext, cfg.sem,
    (source) => {
      const losses = new Losses();
      const toks = trim(source).match(/"[^"]*"|\S+/g) ?? [];
      let pos = 0;
      const parse = (): Expr => {
        const t = toks[pos++];
        if (t === undefined) throw new Error("eof");
        if (/^-?\d+$/.test(t)) return intE(parseInt(t));
        if (cfg.stringTok && t.startsWith('"')) return strE(t.slice(1, -1));
        if (t in binOps) return binE(binOps[t]!, parse(), parse());
        if (cfg.printTok && t === cfg.printTok) return callE("print", parse());
        losses.t2(`${cfg.lang}/builtin-${t}`,
          `builtin "${t}" outside prefix subset (+ - * / % ${cfg.printTok ?? ""} numbers)`);
        return { kind: "native", source: t, lang: cfg.lang };
      };
      let expr: Expr;
      try { expr = parse(); }
      catch (e) { losses.t2(`${cfg.lang}/parse`, (e as Error).message);
        return { module: { decls: [] }, losses }; }
      if (pos < toks.length)
        losses.t2(`${cfg.lang}/trailing`, `trailing tokens "${toks.slice(pos).join(" ")}" outside subset`);
      const isPrint = expr.kind === "call" && expr.callee.kind === "name" &&
        expr.callee.name === "print";
      if (!isPrint) losses.t1(`${cfg.lang}/implicit-output`,
        "implicit output lifted as print(expr)");
      return { module: { decls: [mainFn([{ kind: "expr",
        expr: isPrint ? expr : callE("print", expr) }])] }, losses };
    },
    (module) => {
      const losses = new Losses();
      const fn = module.decls.find((d) => d.kind === "fn");
      const stmt = fn?.kind === "fn" ? fn.body[0] : undefined;
      const inner = stmt?.kind === "expr" ? stmt.expr : undefined;
      const render = (e: Expr): string | null => e.kind === "int" ? String(e.value)
        : e.kind === "string" && cfg.stringTok ? JSON.stringify(e.value)
        : e.kind === "binary" ? (() => { const l = render(e.left), r = render(e.right);
            return l && r ? `${e.op} ${l} ${r}` : null; })()
        : e.kind === "call" && e.callee.kind === "name" && e.callee.name === "print"
          ? (() => { const a = e.args[0] ? render(e.args[0]) : null;
              return a ? (cfg.printTok ? `${cfg.printTok} ${a}` : a) : null; })()
        : null;
      const out = inner ? render(inner) : null;
      if (!out) losses.t2(`${cfg.lang}/emit`, "only _main print(prefix-arithmetic) emits here");
      return { code: (out ?? "") + "\n", losses };
    });
}
export const husk = prefixPreset({ lang: "husk", name: "Husk", ext: ["husk"],
  sem: sem({ division: "float", truthiness: "python", null: "null" }) });
export const pyth = prefixPreset({ lang: "pyth", name: "Pyth", ext: ["pyth"],
  sem: sem({ division: "float", truthiness: "python", null: "none" }),
  printTok: "p", stringTok: true });
// Chef: ingredients = variables, mixing bowl = stack, baking dish = output.
// Subset: ingredient values, Put/Add/Remove/Combine/Divide ingredient,
// Pour + Serves (print). Loops (Verb until verbed) and liquefy T2.
export const chef = preset("chef", "Chef", ["chef"],
  sem({ division: "trunc", truthiness: "c-like", null: "null", string: "bytes", memory: "manual" }),
  (source) => {
    const losses = new Losses(); const body: Stmt[] = [];
    const ing = new Map<string, number>();
    const ingPart = source.match(/Ingredients\.([\s\S]*?)(?:Method\.|$)/)?.[1] ?? "";
    for (const line of ingPart.split("\n").map(trim).filter(Boolean)) {
      const m = line.match(/^(\d+)\s+(?:g|kg|ml|l|cups?|teaspoons?|tablespoons?)?\s*(.+)$/);
      if (m) ing.set(trim(m[2]!).toLowerCase(), parseInt(m[1]!));
      else losses.t2("chef/ingredient", `ingredient line "${line}" outside subset`);
    }
    body.push({ kind: "let", name: "stack", mutable: true,
      init: { kind: "array", items: [] } });
    const method = source.match(/Method\.([\s\S]*?)(?:Serves\s+\d+\.|$)/)?.[1] ?? "";
    const sentences = method.split(".").map(trim).filter(Boolean);
    const pushTop = (e: Expr): Stmt => ({ kind: "expr", expr: { kind: "call",
      callee: { kind: "member", object: nameE("stack"), name: "append" }, args: [e] } });
    for (const s of sentences) {
      let m = s.match(/^Put\s+(?:the\s+)?(.+?)\s+into\s+(?:the\s+)?mixing bowl$/i);
      if (m) { const v = ing.get(trim(m[1]!).toLowerCase());
        if (v === undefined) losses.t2("chef/ingredient", `unknown ingredient "${m[1]}"`);
        else body.push(pushTop(intE(v))); continue; }
      m = s.match(/^(Add|Remove|Combine|Divide)\s+(?:the\s+)?(.+?)(?:\s+to|\s+from)?\s*(?:the\s+)?mixing bowl$/i)
        ?? s.match(/^(Add|Remove|Combine|Divide)\s+(?:the\s+)?(.+)$/i);
      if (m) {
        const v = ing.get(trim(m[2]!).toLowerCase());
        const op = { add: "+", remove: "-", combine: "*", divide: "/" }[m[1]!.toLowerCase()]!;
        if (v === undefined) losses.t2("chef/ingredient", `unknown ingredient "${m[2]}"`);
        else body.push(
          { kind: "let", name: "_b", mutable: true, init: intE(v) },
          { kind: "let", name: "_a", mutable: true, init: popE() },
          pushTop(binE(op, nameE("_a"), nameE("_b"))));
        continue;
      }
      if (/^Pour contents of (?:the )?mixing bowl into (?:the )?baking dish$/i.test(s)) {
        body.push({ kind: "expr", expr: callE("print", popE()) }); continue;
      }
      if (/\buntil\b/i.test(s)) {
        losses.t2("chef/loop", `loop sentence "${s}" (fold over bowl) is native-only`);
        body.push({ kind: "native", source: s + ".", lang: "chef" }); continue;
      }
      losses.t2("chef/sentence", `method sentence "${s}" outside Chef subset`);
      body.push({ kind: "native", source: s + ".", lang: "chef" });
    }
    if (!/Serves\s+\d+\./.test(source))
      losses.t1("chef/serves", "no Serves line; output dish not served");
    return { module: { decls: [mainFn(body)] }, losses };
  },
  (module) => {
    const losses = new Losses();
    const ops = stackMatch(module, "chef", losses);
    if (!ops) return { code: "", losses };
    // Ingredient values are the pushed literals / binop constants.
    const values: number[] = [];
    for (const op of ops) {
      if ("push" in op && op.push.kind === "int") values.push(op.push.value);
      if ("bin" in op && op.rhs?.kind === "int") values.push(op.rhs.value);
    }
    const ingLines = values.map((v, i) => `${v} g ingredient${i}`);
    const sentences: string[] = []; let pushIdx = 0;
    for (const op of ops) {
      if ("push" in op) sentences.push(`Put ingredient${pushIdx++} into the mixing bowl.`);
      else if ("bin" in op) sentences.push(
        `${{ "+": "Add", "-": "Remove", "*": "Combine", "/": "Divide" }[op.bin] ?? "Add"} ingredient${pushIdx++} to the mixing bowl.`);
      else if ("print" in op) sentences.push("Pour contents of the mixing bowl into the baking dish.");
      else losses.t2("chef/emit-op", "stack op has no Chef subset sentence");
    }
    return { code: `Slop.\n\nIngredients.\n${ingLines.join("\n")}\n\nMethod.\n${sentences.join(" ")}\n\nServes 1.\n`, losses };
  });
// Emojicode: 🏁 main, 😀 print, 🔤string🔤, ➕➖✖️➗ arithmetic, 🍦 variable.
// Classes 🐇/protocols/methods T2 (OO model not in subset).
export const emojicode = preset("emojicode", "Emojicode", ["emojic"],
  sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", memory: "rc" }),
  (source) => {
    const losses = new Losses(); const body: Stmt[] = [];
    if (/🐇|🐊|🏛/.test(source))
      losses.t2("emojicode/class", "class/protocol declaration is native-only");
    const main = source.match(/🏁\s*🍇([\s\S]*?)🍉/)?.[1];
    if (main === undefined) {
      return { module: { decls: [nativeDecl(losses, "emojicode", "main",
        trim(source).slice(0, 200), "no 🏁 🍇 ... 🍉 main block in subset")] }, losses };
    }
    const emoExpr = (s: string): Expr => exprOf(
      s.replace(/🔤([^🔤]*)🔤/g, (_, t) => JSON.stringify(t))
        .replace(/➕/g, "+").replace(/➖/g, "-").replace(/✖️?/g, "*")
        .replace(/➗/g, "/").replace(/🚮/g, "%")
        .replace(/[❗️]/g, "").trim(),
      "emojicode", losses);
    for (const raw of main.split(/❗️|❗/).map(trim).filter(Boolean)) {
      let m = raw.match(/^😀\s*(.+)$/s);
      if (m) { body.push({ kind: "expr", expr: callE("print", emoExpr(m[1]!)) }); continue; }
      m = raw.match(/^🍦\s+([A-Za-z_]\w*)\s+(.+)$/s);
      if (m) { body.push({ kind: "let", name: m[1]!, mutable: true,
        init: emoExpr(m[2]!) }); continue; }
      losses.t2("emojicode/statement", `statement "${raw}" outside Emojicode subset (😀 print, 🍦 variable)`);
      body.push({ kind: "native", source: raw, lang: "emojicode" });
    }
    return { module: { decls: [mainFn(body)] }, losses };
  },
  (module) => {
    const losses = new Losses(); const lines: string[] = [];
    const emo = (e: Expr): string => e.kind === "string" ? `🔤${e.value}🔤`
      : e.kind === "binary" ? `${emo(e.left)} ${{ "+": "➕", "-": "➖", "*": "✖️", "/": "➗", "%": "🚮" }[e.op] ?? e.op} ${emo(e.right)}`
      : plainExpr(e);
    for (const d of module.decls) {
      if (d.kind === "fn") for (const s of d.body) {
        if (s.kind === "expr" && s.expr.kind === "call" && s.expr.args[0])
          lines.push(`  😀 ${emo(s.expr.args[0])}❗️`);
        else if (s.kind === "let" && s.init) lines.push(`  🍦 ${s.name} ${emo(s.init)}❗️`);
        else losses.t2("emojicode/emit-stmt", `${s.kind} statement has no Emojicode subset form`);
      }
      else if (d.kind === "native") { if (d.lang !== "emojicode")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as emojicode`);
        lines.push(d.source); }
      else losses.t2(`emojicode/emit-${d.kind}`, `${d.kind} decl has no Emojicode subset form`);
    }
    return { code: `🏁 🍇\n${lines.join("\n")}\n🍉\n`, losses };
  });
// Shakespeare: characters = variables; noun/adjective phrases = values
// (adjective doubles, noun sign/magnitude); Speak your mind = print char,
// Open your heart = print number. Scene/goto/stack ops T2.
const SPL_NOUNS: Record<string, number> = {
  flower: 2, rose: 2, cat: 1, dog: 1, stone: 1, tree: 1, sun: 2, moon: 1,
  king: 2, hero: 1, angel: 2, heaven: 2, summer: 1, day: 1, morning: 1,
  pig: -1, toad: -1, devil: -2, hell: -2, curse: -1, wolf: -1, rat: -1,
  fool: -1, coward: -2, plague: -2, winter: -1, night: -1, death: -2,
};
export const shakespeare = preset("shakespeare", "Shakespeare Programming Language",
  ["spl"], sem({ division: "trunc", truthiness: "c-like", null: "null",
    string: "bytes", memory: "manual" }),
  (source) => {
    const losses = new Losses(); const body: Stmt[] = [];
    const chars = new Set<string>();
    for (const m of source.matchAll(/^([A-Z][A-Za-z]+),\s/gm)) {
      chars.add(m[1]!);
      body.push({ kind: "let", name: m[1]!, mutable: true, init: intE(0) });
    }
    const phraseValue = (phrase: string): number | null => {
      const words = phrase.toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/)
        .filter((w) => w && !["a", "an", "the", "as", "thou", "art", "you", "are"].includes(w));
      const noun = words[words.length - 1]!;
      const base = SPL_NOUNS[noun];
      if (base === undefined) return null;
      return base * 2 ** Math.max(0, words.length - 1);
    };
    for (const m of source.matchAll(/^([A-Z][A-Za-z]+):\s*(.+)$/gm)) {
      const speaker = m[1]!;
      for (const sent of m[2]!.split(".").map(trim).filter(Boolean)) {
        if (/^Speak your mind$/i.test(sent)) {
          body.push({ kind: "expr", expr: callE("print", callE("chr", nameE(speaker))) });
          losses.t1("shakespeare/char-io", "Speak your mind lowered to print(chr(char))");
        } else if (/^Open your heart$/i.test(sent)) {
          body.push({ kind: "expr", expr: callE("print", nameE(speaker)) });
        } else if (/^(You are|Thou art)\b/i.test(sent)) {
          const v = phraseValue(sent);
          if (v === null) {
            losses.t2("shakespeare/phrase", `noun phrase "${sent}" outside value table`);
            body.push({ kind: "native", source: sent, lang: "shakespeare" });
          } else {
            // Addressee is the other character on stage; subset: single other.
            const others = [...chars].filter((c) => c !== speaker);
            const target = others[0] ?? speaker;
            if (others.length !== 1) losses.t1("shakespeare/addressee",
              "addressee inferred as the other declared character");
            body.push({ kind: "assign", target: nameE(target), op: "=", value: intE(v) });
          }
        } else {
          losses.t2("shakespeare/sentence",
            `sentence "${sent}" outside SPL subset (value assignment, Speak/Open)`);
          body.push({ kind: "native", source: sent, lang: "shakespeare" });
        }
      }
    }
    if (/\b(?:Act|Scene)\s+[IVX]+\b/.test(source) && /\b(?:Let us proceed|We shall return)\b/.test(source))
      losses.t2("shakespeare/goto", "scene goto/return control flow is native-only");
    if (!body.length) body.push({ kind: "native", source: trim(source).slice(0, 200),
      lang: "shakespeare" });
    return { module: { decls: [mainFn(body)] }, losses };
  },
  (module) => {
    const losses = new Losses(); const chars: string[] = [];
    const lines: string[] = [];
    const fn = module.decls.find((d) => d.kind === "fn");
    if (fn?.kind === "fn") for (const s of fn.body) {
      if (s.kind === "let") chars.push(s.name);
      else if (s.kind === "assign" && s.target.kind === "name" && s.value.kind === "int") {
        const v = s.value.value;
        const noun = Object.entries(SPL_NOUNS).find(([, n]) => Math.sign(n) === Math.sign(v));
        const adjs = noun ? Math.round(Math.log2(Math.abs(v) / Math.abs(noun[1]))) : 0;
        lines.push(`${chars.find((c) => c !== s.target.name) ?? "Romeo"}: You are ${"beautiful ".repeat(Math.max(0, adjs))}${noun?.[0] ?? "cat"}.`);
        if (!noun || Math.abs(v) !== Math.abs(noun[1]) * 2 ** adjs)
          losses.t2("shakespeare/emit-value", `value ${v} not a noun/adjective phrase`);
      } else if (s.kind === "expr" && s.expr.kind === "call")
        lines.push(`${chars[0] ?? "Romeo"}: Open your heart.`);
      else losses.t2("shakespeare/emit-stmt", `${s.kind} statement has no SPL subset form`);
    }
    return { code: `${chars.map((c) => `${c}, a character.`).join("\n")}\n\nAct I: Slop.\nScene I: Slop.\n${lines.join("\n")}\n`, losses };
  });
// TrumpScript: say = print, `x is expr.` assignment, plus/minus/times/over
// arithmetic, America is great. terminator. Loops/if (while/if) T2 subset-out.
export const trumpscript = preset("trumpscript", "TrumpScript", ["tr"],
  sem({ intOverflow: "float53", division: "float", truthiness: "python",
    null: "none" }),
  (source) => {
    const losses = new Losses(); const body: Stmt[] = [];
    if (!/America is great\.?\s*$/.test(trim(source)))
      losses.t1("trumpscript/terminator", "missing 'America is great.' terminator");
    const arith = (s: string): Expr => exprOf(s
      .replace(/\bplus\b/g, "+").replace(/\bminus\b/g, "-")
      .replace(/\btimes\b/g, "*").replace(/\bover\b/g, "/")
      .replace(/\bmod\b/g, "%"), "trumpscript", losses);
    for (const sent of source.split(/[.!?]/).map(trim).filter(Boolean)) {
      if (/^America is great$/i.test(sent)) continue;
      let m = sent.match(/^say\s+(.+)$/i);
      if (m) { body.push({ kind: "expr", expr: callE("print", arith(m[1]!)) }); continue; }
      m = sent.match(/^([A-Za-z_]\w*)\s+is\s+(.+)$/i);
      if (m && !/^(if|while|for)$/i.test(m[1]!)) {
        body.push({ kind: "let", name: m[1]!, mutable: true, init: arith(m[2]!) });
        continue;
      }
      losses.t2("trumpscript/sentence",
        `sentence "${sent}" outside TrumpScript subset (say, x is expr)`);
      body.push({ kind: "native", source: sent, lang: "trumpscript" });
    }
    return { module: { decls: [mainFn(body)] }, losses };
  },
  (module) => {
    const losses = new Losses(); const lines: string[] = [];
    const words = (e: Expr): string => e.kind === "binary"
      ? `${words(e.left)} ${{ "+": "plus", "-": "minus", "*": "times", "/": "over" }[e.op] ?? e.op} ${words(e.right)}`
      : plainExpr(e);
    const fn = module.decls.find((d) => d.kind === "fn");
    if (fn?.kind === "fn") for (const s of fn.body) {
      if (s.kind === "expr" && s.expr.kind === "call" && s.expr.args[0])
        lines.push(`say ${words(s.expr.args[0])}!`);
      else if (s.kind === "let" && s.init) lines.push(`${s.name} is ${words(s.init)}.`);
      else losses.t2("trumpscript/emit-stmt", `${s.kind} statement has no TrumpScript subset form`);
    }
    lines.push("America is great.");
    return { code: lines.join("\n") + "\n", losses };
  });
// Honest T2-only: no subset we can define without faking semantics.
// Each names its specific blocker (mirrors taxonomy needs).
function blockedPreset(id: string, name: string, ext: string[],
  semantics: Semantics, blocker: string): LanguagePreset {
  return preset(id, name, ext, semantics,
    (source) => {
      const losses = new Losses();
      if (!trim(source)) return { module: { decls: [] }, losses };
      return { module: { decls: [nativeDecl(losses, id, "model",
        trim(source).slice(0, 200), blocker)] }, losses };
    },
    (module) => {
      const losses = new Losses();
      for (const d of module.decls) losses.t2(`${id}/model`, blocker);
      return { code: "", losses };
    });
}
export const grass = blockedPreset("grass", "Grass", ["grass"],
  sem({ truthiness: "c-like", null: "null", string: "bytes", memory: "manual" }),
  "Grass programs are W/w/v run-lengths building Church-style lambda terms over an initial environment (Out/Succ/In); needs the term construction lifted like Binary Lambda plus its IO primitives named — no statement subset is honest");
export const kipple = blockedPreset("kipple", "Kipple", ["kip"],
  sem({ truthiness: "c-like", null: "null", string: "bytes", memory: "manual" }),
  "Kipple has 27 named stacks (a-z + @) with push/pop between them and stack arithmetic; the shared single-stack IR cannot express named-stack transfer — needs named-stack IR before any subset");
export const snusp = blockedPreset("snusp", "SNUSP", ["snusp"],
  sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "null", string: "bytes", memory: "manual" }),
  "SNUSP is a 2D tape-grid machine: the instruction pointer moves in two dimensions with mirrors (/ \\) and skip-if-zero; the linear Befunge subset does not transfer — needs grid control-flow lifting or a named corridor subset");

export const megacook2ProofHw = [
  acl2, bMethod, boogie, dedukti, eventB, holLight, lambdapi,
  liquidHaskell, maude, prism, promela, pvs, smv, twelf, viper, zNotation,
  gdsii, kicad, lef, liberty, sdc, spice, systemc, systemverilog,
  abe05, chef, emojicode, grass, husk, jelly, kipple, pyth, shakespeare,
  snusp, trumpscript, vyxal,
];

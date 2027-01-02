// MEGACOOK-2 track: proof / hardware / esoteric remainder (36 presets).
// MEGACOOK-3 lane E deepened: inductive/enum/record definitions where a
// subset is definable (Lambdapi inductive, PVS/Liquid/HOL/Maude/Z types,
// Boogie datatype, Promela typedef/mtype), ACL2 cond/let, PRISM formula,
// SMV DEFINE, SV always_comb + params/enum/struct (always_ff/initial
// preserved native), SystemC SC_CTOR preserved, SPICE subckt/X, esoteric
// exactness. Tactics stay T2 named individually; sorry/admit is flagged
// on lift and never introduced on emit (sorryEmitScan).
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
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset, type LanguagePreset, type Semantics } from "../preset";
import {
  BraceParser, expandCompoundAssign, indent, lowerNestedDecls, makeExpr,
  makeOnce, makeStmts, nativeDecl, noStrings,
  scanEmit, splitTop, stripComments, stubUnsupported, takeBraced, topIndex,
  trim, typeStr, type Scan, type TypeTable,
} from "./megacook-shared";
/** Nested decls -> consts/array-ctor fns where no native form; lambda/map
 * stubbed parseably (T2 declared). Native enum/struct forms preserved
 * via lowerEnum/lowerStruct=false. */
function prepProof(module: Module, lang: string, losses: Losses,
  opts: { lowerEnum?: boolean; lowerStruct?: boolean; lowerClass?: boolean;
          repr?: "map" | "array" | "none" } = {}): Module {
  const nested = lowerNestedDecls(module, lang, losses, {
    repr: opts.repr ?? "array",
    enum: opts.lowerEnum ?? true,
    struct: opts.lowerStruct ?? true,
    class: opts.lowerClass ?? true });
  return expandCompoundAssign(stubUnsupported(nested, lang, losses, {
    lambda: false, map: false, placeholder: { kind: "int", value: 0 } }),
    { all: true });
}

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
  p.bitwise = true; p.ternary = true; // hardware/proof exprs use & | ^ << >> ?:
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
  const letM = s.match(/^let\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*([\s\S]+?)\s+in\s+([\s\S]+)$/);
  if (letM)
    return [{ kind: "let", name: letM[1]!, mutable: false,
      init: exprOf(letM[2]!, lang, losses, opts) },
      ...bodyOf(letM[3]!, lang, losses, opts)];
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

/** Refuse to *introduce* sorry/admit on emit: a non-native decl naming
 *  sorry/admit/Admitted (e.g. a call lifted from another language) would
 *  become an unproved axiom in the target. Native verbatim blocks are
 *  preservation, already flagged T1/T2 — not introduction. */
export function sorryEmitScan(module: Module, lang: string, losses: Losses): void {
  const bad = new Set(["sorry", "admit", "Admitted", "admitted"]);
  const walk = (v: unknown): boolean => {
    if (!v || typeof v !== "object") return false;
    const o = v as Record<string, unknown>;
    if (o.kind === "native") return false;
    if ((o.kind === "name" || o.kind === "fn" || o.kind === "const") &&
        typeof o.name === "string" && bad.has(o.name)) return true;
    return Object.values(o).some(walk);
  };
  if (module.decls.some((d) => d.kind !== "native" && walk(d)))
    losses.t2(`${lang}/sorry`,
      "sorry/admit would introduce an unproved axiom; flagged, never introduced silently");
}
/** Generic emit: scanEmit caps + native handling; caller renders decls. */
export function emitWith(module0: Module, lang: string,
  caps: Parameters<typeof scanEmit>[1],
  render: (d: Decl, losses: Losses) => string | null,
  header = "",
  prep?: (m: Module, losses: Losses) => Module): { code: string; losses: Losses } {
  const losses = new Losses();
  const module = prep ? prep(module0, losses) : module0;
  scanEmit(module, caps, losses);
  sorryEmitScan(module, lang, losses);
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
  letEmit?: (s: Extract<Stmt, { kind: "let" }>, e: (x: Expr) => string,
    ty: (t?: Type) => string) => string;
  assignOp?: string; // Boogie/Viper assign with :=, not =
  /** decl chunk matching any of these is native T2 with that construct */
  nativeScans: Scan[];
  fnEmit: (d: Extract<Decl, { kind: "fn" }>, ctx: BraceEmitCtx) => string;
  constEmit?: (d: Extract<Decl, { kind: "const" }>, ctx: BraceEmitCtx) => string;
  structEmit?: (d: Extract<Decl, { kind: "struct" }>, ctx: BraceEmitCtx) => string | null;
  enumEmit?: (d: Extract<Decl, { kind: "enum" }>, ctx: BraceEmitCtx) => string | null;
  aliasEmit?: (d: Extract<Decl, { kind: "alias" }>, ctx: BraceEmitCtx) => string | null;
  caps?: Parameters<typeof scanEmit>[1];
  lowerEnum?: boolean; lowerStruct?: boolean;
};
type BraceEmitCtx = { expr: (e: Expr) => string; stmts: (s: Stmt[]) => string;
  type: (t?: Type) => string; losses: Losses };

function bracePreset(cfg: BraceCfg): LanguagePreset {
  const expr = makeExpr({ calls: cfg.printEmit ? { print: cfg.printEmit } : {},
    op: { "==": "==", "!=": "!=", "&&": "&&", "||": "||" } });
  const type = (t?: Type) => typeStr(t, cfg.types);
  const rawStmts = makeStmts({ expr, type,
    letDecl: cfg.letEmit ?? ((s, e, ty) =>
      `var ${s.name}: ${ty(s.type)}${s.init ? ` := ${e(s.init)}` : ""};`) });
  const stmts = (ss: Stmt[]): string => {
    if (!cfg.assignOp) return rawStmts(ss);
    const fix = (x: Stmt): Stmt => x.kind === "assign" && x.op === "="
      ? { ...x, op: cfg.assignOp! }
      : x.kind === "if" ? { ...x, then: x.then.map(fix), else: x.else?.map(fix) }
      : x.kind === "while" ? { ...x, body: x.body.map(fix) } : x;
    return rawStmts(ss.map(fix));
  };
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
        // inductive/enum decls: Boogie datatype, Promela mtype
        const dtM = braced && (head.match(/^datatype\s+([A-Za-z_]\w*)$/)
          ?? head.match(/^mtype\s*=$/));
        if (dtM) {
          const variants = splitTop(body, ",").map((v) =>
            trim(v).match(/^([A-Za-z_]\w*)/)?.[1]).filter(Boolean) as string[];
          if (body.includes("(")) once("T1", `${cfg.lang}/datatype-args`,
            "datatype constructor arguments not in IR enum variants");
          decls.push({ kind: "enum", name: dtM[1] ?? "mtype", variants });
          continue;
        }
        // Promela typedef struct { type field; ... }
        const tdM = braced && head.match(/^typedef\s+([A-Za-z_]\w*)$/);
        if (tdM) {
          const fields = body.split(";").map(trim).filter(Boolean).flatMap((line) => {
            const fm = line.match(/^([A-Za-z_]\w*)\s+([A-Za-z_]\w*)$/);
            return fm ? [{ name: fm[2]!, type: typeOf(fm[1]!) }] : [];
          });
          decls.push({ kind: "struct", name: tdM[1]!, fields });
          continue;
        }
        // Promela init { ... } process -> _main
        if (braced && head === "init" && cfg.lang === "promela") {
          const bp = new BraceParser(body, { lang: cfg.lang, types: TYPES,
            letKws: cfg.letKws ?? ["var", "let"], typeFirst: cfg.typeFirst,
            liftCalls: cfg.printLift }, losses);
          let stmtsBody: Stmt[] = [];
          try { stmtsBody = bp.stmts(); }
          catch (e) { once("T2", `${cfg.lang}/parse`, `body parse: ${(e as Error).message}`); }
          decls.push({ kind: "fn", name: "_main", params: [], body: stmtsBody });
          continue;
        }
        const fnM = head.match(new RegExp(
          `^(${cfg.fnKws.join("|")})\\s+([A-Za-z_]\\w*)\\s*\\(([^)]*)\\)\\s*(.*)$`, "s"));
        if (fnM && braced) {
          const fnKw = fnM[1]!;
          const params = paramsOf(fnM[3]!, cfg.paramStyle);
          let ret: Type | undefined; let outName: string | undefined;
          const tail = trim(fnM[4]!);
          const retM = tail.match(/^:\s*(.+)$/s)
            ?? tail.match(/^returns\s*\(\s*([A-Za-z_]\w*)\s*:\s*(.+)\)$/s)
            ?? tail.match(/^->\s*(.+)$/s);
          if (retM && retM[2] !== undefined && /^returns/.test(tail)) {
            outName = retM[1]; ret = typeOf(retM[2]!);
          }
          else if (retM) ret = typeOf(retM[1]!);
          else if (tail) { decls.push(nativeDecl(losses, cfg.lang, "fn-header", chunk,
            `fn header tail "${tail}" outside subset`)); continue; }
          const bp = new BraceParser(body, {
            lang: cfg.lang, types: TYPES, letKws: cfg.letKws ?? ["var", "let"],
            typeFirst: cfg.typeFirst,
            tailReturn: cfg.tailReturn || fnKw === "function",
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
          bp.p.bitwise = true; bp.p.ternary = true;
          let stmtsBody: Stmt[] = [];
          try { stmtsBody = bp.stmts(); }
          catch (e) { once("T2", `${cfg.lang}/parse`, `body parse: ${(e as Error).message}`); }
          // procedure/method out-param: a final `y := e` is the return value
          if (outName && stmtsBody.length) {
            const last = stmtsBody[stmtsBody.length - 1]!;
            if (last.kind === "assign" && last.target.kind === "name" &&
                last.target.name === outName)
              stmtsBody[stmtsBody.length - 1] = { kind: "return", value: last.value };
            else if (stmtsBody.some((x) => x.kind === "assign" &&
                x.target.kind === "name" && x.target.name === outName))
              once("T1", `${cfg.lang}/out-param`,
                `out-param ${outName} assigned mid-body; kept as assignment`);
          }
          decls.push({ kind: "fn", name: fnM[2]!, params, ret, body: stmtsBody });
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
        const typeM0 = head.match(/^(?:type|typedef)\s+([A-Za-z_]\w*)\s*(?:=\s*(.+))?$/s);
        if (typeM0 && !braced) {
          decls.push({ kind: "alias", name: typeM0[1]!,
            type: typeM0[2] ? typeOf(typeM0[2]) : T.named(typeM0[1]!) });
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
          case "enum": return cfg.enumEmit ? cfg.enumEmit(d, ctx)
            : `type ${d.name} = ${d.variants.join(" | ")};`;
          case "alias": return cfg.aliasEmit ? cfg.aliasEmit(d, ctx)
            : d.type.kind === "named" && d.type.name === d.name
              ? `type ${d.name};` : `type ${d.name} = ${type(d.type)};`;
          case "import": return `import "${d.source}";`;
          case "comment": return `// ${d.text}`;
          default: return null;
        }
      }, "",
      (m, losses) => prepProof(m, cfg.lang, losses, {
        lowerEnum: cfg.lowerEnum, lowerStruct: cfg.lowerStruct })));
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
  tailReturn: true, assignOp: ":=",
  nativeScans: [...specScans("boogie",
    ["requires", "ensures", "modifies", "invariant", "axiom", "forall", "exists"]),
    [/\bcall\b/, "T2", "boogie/call-stmt", "procedure call statement with spec is native-only"]],
  letEmit: (s, e, ty) => `var ${s.name}: ${ty(s.type)};${s.init ? `\n${s.name} := ${e(s.init)};` : ""}`,
  structEmit: () => null, lowerEnum: false,
  enumEmit: (d) => `datatype ${d.name} { ${d.variants.map((v) => `${v}()`).join(", ")} }`,
  fnEmit: (d, c) => d.ret && d.ret.kind !== "void"
    ? `function ${d.name}(${d.params.map((p) => `${p.name}: ${c.type(p.type)}`).join(", ")})` +
      `: ${c.type(d.ret)} {\n${indent(c.stmts(d.body))}\n}`
    : `procedure ${d.name}(${d.params.map((p) => `${p.name}: ${c.type(p.type)}`).join(", ")}) {\n${indent(c.stmts(d.body))}\n}`,
});
// Viper: Int arbitrary, \ euclidean; permission logic is the native part.
export const viper = bracePreset({
  lang: "viper", name: "Viper", ext: ["vpr"],
  sem: sem({ null: "null" }),
  fnKws: ["method", "function"], paramStyle: "colon", retStyle: "returns",
  types: TT("Int", "Real", "Bool", "String", "Void"), assignOp: ":=",
  nativeScans: [...specScans("viper",
    ["requires", "ensures", "invariant", "acc", "predicate", "forall", "exists",
     "inhale", "exhale", "fold", "unfold", "perm", "wildcard", "domain", "axiom"]),
    [/\bfield\b/, "T2", "viper/field", "heap field declaration is permission machinery, native-only"]],
  structEmit: () => null, enumEmit: () => null, aliasEmit: () => null,
  lowerEnum: true, lowerStruct: true,
  fnEmit: (d, c) => {
    const body = d.body.map((s): Stmt => s.kind === "return" && s.value
      ? { kind: "assign", target: nameE("res"), op: ":=", value: s.value }
      : s.kind === "assign" ? { ...s, op: ":=" } : s);
    return `method ${d.name}(${d.params.map((p) => `${p.name}: ${c.type(p.type)}`).join(", ")})` +
      `${d.ret && d.ret.kind !== "void" ? ` returns (res: ${c.type(d.ret)})` : ""} {\n${indent(c.stmts(body))}\n}`;
  },
});
// (Viper enum/struct/alias have no subset form: emit refuses T2.)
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
  letEmit: (s, e, ty) => `${ty(s.type)} ${s.name}${s.init ? ` = ${e(s.init)}` : ""};`,
  lowerEnum: false, lowerStruct: false,
  enumEmit: (d) => `mtype = {${d.variants.join(", ")}};`,
  aliasEmit: () => null,
  fnEmit: (d, c) => {
    if (d.ret && d.ret.kind !== "void")
      c.losses.t2("promela/return-value", "proctype has no return value");
    if (d.name === "_main") return `init {\n${indent(c.stmts(d.body))}\n}`;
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
  enumEmit?: (d: Extract<Decl, { kind: "enum" }>, c: BraceEmitCtx) => string | null;
  structEmit?: (d: Extract<Decl, { kind: "struct" }>, c: BraceEmitCtx) => string | null;
  aliasEmit?: (d: Extract<Decl, { kind: "alias" }>, c: BraceEmitCtx) => string | null;
  header?: string;
  caps?: Parameters<typeof scanEmit>[1];
  lowerEnum?: boolean; lowerStruct?: boolean;
};
function mlPreset(cfg: MlCfg): LanguagePreset {
  const expr = makeExpr({ calls: cfg.printEmit ? { print: cfg.printEmit } : {},
    op: { "&&": "&&", "||": "||", "%": "mod" } });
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
          case "struct": return cfg.structEmit ? cfg.structEmit(d, ctx)
            : `type ${d.name} = { ${d.fields.map((f) => `${f.name} : ${type(f.type)}`).join("; ")} }`;
          case "enum": return cfg.enumEmit ? cfg.enumEmit(d, ctx)
            : `type ${d.name} = ${d.variants.join(" | ")}`;
          case "alias": return cfg.aliasEmit ? cfg.aliasEmit(d, ctx)
            : `type ${d.name} = ${type(d.type)}`;
          case "import": return `import ${d.source}`;
          case "comment": return `-- ${d.text}`;
          default: return null;
        }
      }, cfg.header,
      (m, losses) => prepProof(m, cfg.lang, losses, {
        lowerEnum: cfg.lowerEnum ?? false,
        lowerStruct: cfg.lowerStruct ?? false })));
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
  for (const t of ["induction", "induct", "rewrite", "simp", "apply", "exact",
    "intro", "intros", "reflexivity", "rfl", "compute", "unfold", "destruct",
    "cases", "omega", "lia", "ring", "field", "smt", "auto", "trivial",
    "decide", "contradiction", "discriminate", "inversion", "subst",
    "assumption", "constructor", "begin", "proof", "qed", "axiom",
    "postulate", "hints", "hint"])
    if (new RegExp(`\\b${t}\\b`, "i").test(noStrings(chunk)))
      losses.t2(`${lang}/tactic-${t}`, `proof tactic/method "${t}" is native-only, statement kept verbatim`);
  // sorry/admit/Admitted: an unproved axiom — named loudly, never dropped
  // on lift and never introduced on emit (see sorryEmitScan).
  for (const t of ["sorry", "admit", "Admitted", "admitted", "give_up"])
    if (new RegExp(`\\b${t}\\b`).test(noStrings(chunk)))
      losses.t2(`${lang}/tactic-${t}`,
        `"${t}" introduces an unproved axiom; preserved verbatim and flagged, never translated or introduced silently`);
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
      m = chunk.match(/^([A-Za-z_][\w']*)\s*:\s*Type$/);
      if (m) return { kind: "alias", name: m[1]!, type: T.named("Type") };
      m = chunk.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
      if (m) return nativeDecl(losses, "dedukti", "signature", chunk + ".",
        "signature-only declaration (constant/axiom/constructor) has no IR body");
      return nativeDecl(losses, "dedukti", "decl", chunk + ".",
        "declaration outside Dedukti subset (def/require)");
    });
  },
  fnEmit: (d, c) => `def ${d.name} : ${[...d.params.map((p) => c.type(p.type)), c.type(d.ret)].join(" -> ")} := ${d.params.map((p) => p.name).join(" => ")}${d.params.length ? " => " : ""}${fnBodyExpr(d, c)}.`,
  constEmit: (d, c) => `def ${d.name} : ${c.type(d.type)} := ${c.expr(d.value)}.`,
  aliasEmit: (d, c) => d.type.kind === "named" && d.type.name === "Type"
    ? `${d.name} : Type.` : `def ${d.name} : Type := ${c.type(d.type)}.`,
  enumEmit: () => null, structEmit: () => null,
  lowerEnum: true, lowerStruct: true,
});
function fnBodyExpr(d: Extract<Decl, { kind: "fn" }>, c: BraceEmitCtx): string {
  const ret = d.body.find((s) => s.kind === "return");
  if (ret?.kind === "return" && ret.value && d.body.length === 1) return c.expr(ret.value);
  // sequential let/assign + return -> nested let-in (assign shadows)
  const seq = d.body.slice(0, -1);
  const last = d.body[d.body.length - 1];
  if (last?.kind === "return" && last.value && seq.length &&
      seq.every((st) => st.kind === "let" || st.kind === "assign")) {
    let core = c.expr(last.value);
    for (const st of [...seq].reverse()) {
      if (st.kind === "assign" && st.target.kind !== "name") {
        c.losses.t2("emit/fn-body",
          "indexed/member assignment has no let-in form; declared, not emitted");
        continue;
      }
      const name0 = st.kind === "let" ? st.name
        : (st.target as Extract<Expr, { kind: "name" }>).name;
      const value = st.kind === "let"
        ? (st.init ? c.expr(st.init) : "0")
        : c.expr(st.op === "=" ? st.value
          : { kind: "binary", op: st.op.slice(0, -1),
              left: st.target, right: st.value });
      core = `let ${name0} = ${value} in ${core}`;
    }
    return core;
  }
  c.losses.t1("emit/fn-body", "multi-statement body emitted as statement block, check target syntax");
  return c.stmts(d.body);
}
// Lambdapi: symbol/def/theorem, ≔ definitions, tactic proofs native.
export const lambdapi = mlPreset({
  lang: "lambdapi", name: "Lambdapi", ext: ["lp"], sem: sem({}),
  types: TT("Int", "Real", "Bool", "String", "Unit"),
  lift(src, losses) {
    const clean = stripComments(src, ["//"], [["/*", "*/"]]);
    const rawChunks = splitDecls(clean, ";");
    const chunks: string[] = [];
    for (const c of rawChunks) {
      const prev = chunks[chunks.length - 1];
      if (prev && /\bbegin\b/.test(prev) && !/\bend\b/.test(prev))
        chunks[chunks.length - 1] = `${prev}; ${c}`;
      else chunks.push(c);
    }
    return chunks.map((chunk): Decl => {
      let m = chunk.match(/^require\s+open\s+(\S+)$/);
      if (m) return { kind: "import", source: m[1]! };
      if (/^theorem\b/.test(chunk)) {
        theoremScan("lambdapi", chunk, losses);
        return nativeDecl(losses, "lambdapi", "theorem", chunk + ";",
          "theorem statement+tactic proof is native-only (kept verbatim)");
      }
      m = chunk.match(/^inductive\s+([A-Za-z_][\w']*)\s*:\s*TYPE\s*≔\s*(.+)$/s);
      if (m) {
        const ctors = splitTop(m[2]!, "|").map(trim).filter(Boolean);
        const variants = ctors.map((c) => c.match(/^([A-Za-z_][\w']*)/)?.[1])
          .filter(Boolean) as string[];
        if (ctors.some((c) => /→|->/.test(c.split(":").slice(1).join(":"))))
          losses.t1("lambdapi/inductive-args",
            "inductive constructor argument types not in IR enum variants");
        return { kind: "enum", name: m[1]!, variants };
      }
      m = chunk.match(/^(?:symbol|constant)\s+([A-Za-z_][\w']*)\s*:\s*TYPE$/);
      if (m) return { kind: "alias", name: m[1]!, type: T.named("TYPE") };
      if (/\|(?![|])/.test(chunk) && /^(?:def|symbol)\b/.test(chunk))
        return nativeDecl(losses, "lambdapi", "pattern-def", chunk + ";",
          "pattern-matching definition is native-only");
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
  aliasEmit: (d, c) => d.type.kind === "named" && d.type.name === "TYPE"
    ? `symbol ${d.name} : TYPE;` : `def ${d.name} : TYPE ≔ ${c.type(d.type)};`,
  enumEmit: (d, c) => {
    c.losses.t1("lambdapi/inductive-args",
      "constructor argument types not in IR; emitted nullary constructors");
    return `inductive ${d.name} : TYPE ≔ ${d.variants.map((v) => `${v} : ${d.name}`).join(" | ")};`;
  },
  structEmit: () => null, lowerStruct: true,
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
  aliasEmit: (d) => `${d.name} : type.`,
  enumEmit: () => null, structEmit: () => null,
  lowerEnum: true, lowerStruct: true,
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
      let m = chunk.match(/^type\s+([a-z_][\w']*)\s*=\s*\{([^}]*)\}$/s);
      if (m) return { kind: "struct", name: m[1]!,
        fields: splitTop(m[2]!, ";").map(trim).filter(Boolean).map((f) => {
          const [n, t] = f.split(":").map(trim);
          return { name: n!, type: t ? typeOf(t) : undefined };
        }) };
      m = chunk.match(/^type\s+([a-z_][\w']*)\s*=\s*([A-Z][\w']*(?:\s*\|\s*[A-Z][\w']*)+)$/s);
      if (m) return { kind: "enum", name: m[1]!,
        variants: m[2]!.split("|").map(trim) };
      m = chunk.match(/^type\s+([a-z_][\w']*)\s*=\s*([a-z_][\w']*)$/);
      if (m) return { kind: "alias", name: m[1]!, type: typeOf(m[2]!) };
      m = chunk.match(/^let\s+([A-Za-z_][\w']*)\s+((?:[A-Za-z_][\w']*\s+)*)=\s*(.+)$/s);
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
  enumEmit: (d) => `type ${d.name.toLowerCase()} = ${d.variants.join(" | ")};;`,
  structEmit: (d, c) => `type ${d.name.toLowerCase()} = { ${d.fields.map((f) => `${f.name} : ${c.type(f.type)}`).join("; ")} };;`,
  aliasEmit: (d, c) => `type ${d.name.toLowerCase()} = ${c.type(d.type)};;`,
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
      if (/\b(?:RECURSIVE|MEASURE|DATATYPE|CODATATYPE)\b/i.test(chunk)) {
        decls.push(nativeDecl(losses, "pvs", "recursive", chunk + ";",
          "recursive/datatype definition with MEASURE termination is native-only"));
        continue;
      }
      m = chunk.match(/^([A-Za-z_]\w*)\s*\(([^)]*)\)\s*:\s*([A-Za-z0-9_ ]+?)\s*=\s*(.+)$/s);
      if (m) { decls.push({ kind: "fn", name: m[1]!,
        params: paramsOf(m[2]!, "colon"), ret: typeOf(m[3]!),
        body: bodyOf(m[4]!, "pvs", losses) }); continue; }
      m = chunk.match(/^([A-Za-z_]\w*)\s*:\s*TYPE\s*=\s*\{([^}]*)\}$/is);
      if (m) { decls.push({ kind: "enum", name: m[1]!,
        variants: splitTop(m[2]!, ",").map(trim).filter(Boolean) }); continue; }
      m = chunk.match(/^([A-Za-z_]\w*)\s*:\s*TYPE\s*=\s*\[#([\s\S]*)#\]$/is);
      if (m) { decls.push({ kind: "struct", name: m[1]!,
        fields: splitTop(m[2]!, ",").map(trim).filter(Boolean).map((f) => {
          const [n, t] = f.split(":").map(trim);
          return { name: n!, type: t ? typeOf(t) : undefined };
        }) }); continue; }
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
  enumEmit: (d) => `${d.name}: TYPE = {${d.variants.join(", ")}};`,
  structEmit: (d, c) => `${d.name}: TYPE = [# ${d.fields.map((f) => `${f.name}: ${c.type(f.type)}`).join(", ")} #];`,
  aliasEmit: (d, c) => d.type.kind === "named" && d.type.name === d.name
    ? `${d.name}: TYPE;` : `${d.name}: TYPE = ${c.type(d.type)};`,
});
// Liquid Haskell: Haskell Int wraps, div floors; {-@ @-} refinements native.
export const liquidHaskell = mlPreset({
  lang: "liquid-haskell", name: "Liquid Haskell", ext: ["liquid-haskell"],
  sem: sem({ intOverflow: "wrap" }),
  types: TT("Int", "Double", "Bool", "String", "()"),
  printEmit: "putStrLn", printLift: { putStrLn: "print", print: "print" },
  lift(src, losses) {
    const decls: Decl[] = []; const sigs = new Map<string, Type[]>();
    const seenFn = new Set<string>();
    for (const m of src.matchAll(/\{-@([\s\S]*?)@-\}/g)) {
      theoremScan("liquid-haskell", m[1]!, losses);
      decls.push(nativeDecl(losses, "liquid-haskell", "refinement", m[0],
        "refinement type/measure/assume annotation is native-only"));
    }
    const clean = stripComments(src.replace(/\{-@[\s\S]*?@-\}/g, " "), ["--"], [["{-", "-}"]]);
    for (const line of clean.split("\n").map(trim).filter(Boolean)) {
      let m = line.match(/^import\s+(?:qualified\s+)?([\w.]+)/);
      if (m) { decls.push({ kind: "import", source: m[1]! }); continue; }
      m = line.match(/^(?:data|newtype)\s+([A-Z][\w']*)(?:\s+\w+)*\s*=\s*(.+)$/);
      if (m) {
        const rhs = m[2]!.replace(/\s+deriving\b.*$/, "");
        if (/deriving/.test(m[2]!)) losses.t1("liquid-haskell/deriving",
          "deriving clause not in IR, reported");
        const ctors = splitTop(rhs, "|").map(trim).filter(Boolean);
        const parsed = ctors.map((c) => {
          const rec = c.match(/^([A-Z][\w']*)\s*\{([^}]*)\}$/);
          if (rec) return { name: rec[1]!, fields: splitTop(rec[2]!, ",")
            .map(trim).filter(Boolean).map((f) => {
              const [n, t] = f.split("::").map(trim);
              return { name: n!, type: t ? typeOf(t) : undefined };
            }) };
          const parts = c.split(/\s+/);
          return { name: parts[0]!, args: parts.slice(1) };
        });
        if (parsed.length === 1 && "fields" in parsed[0]!)
          decls.push({ kind: "struct", name: m[1]!,
            fields: (parsed[0] as { fields: { name: string; type?: Type }[] }).fields });
        else if (parsed.length === 1 && (parsed[0] as { args?: string[] }).args?.length)
          decls.push({ kind: "struct", name: m[1]!,
            fields: (parsed[0] as { args: string[] }).args
              .map((t, i) => ({ name: `f${i}`, type: typeOf(t) })) });
        else {
          if (parsed.some((c) => (c as { args?: string[] }).args?.length))
            losses.t1("liquid-haskell/data-args",
              "data constructor argument types not in IR enum variants");
          decls.push({ kind: "enum", name: m[1]!,
            variants: parsed.map((c) => c.name) });
        }
        continue;
      }
      m = line.match(/^type\s+([A-Z][\w']*)(?:\s+\w+)*\s*=\s*(.+)$/);
      if (m) { decls.push({ kind: "alias", name: m[1]!, type: typeOf(m[2]!) }); continue; }
      if (/^class\b|^instance\b/.test(line)) {
        decls.push(nativeDecl(losses, "liquid-haskell", "class", line,
          "typeclass/instance declaration is native-only")); continue;
      }
      m = line.match(/^([A-Za-z_][\w']*)\s*::\s*(.+)$/);
      if (m) { sigs.set(m[1]!, splitTop(m[2]!, "->").map((t) => typeOf(t))); continue; }
      if (/^[A-Za-z_][\w']*\b[^=]*\|/.test(line)) {
        decls.push(nativeDecl(losses, "liquid-haskell", "guard", line,
          "guarded equation is native-only")); continue;
      }
      const seenM = line.match(/^([A-Za-z_][\w']*)\s+/);
      if (seenM && seenFn.has(seenM[1]!)) {
        decls.push(nativeDecl(losses, "liquid-haskell", "equation", line,
          "pattern-matching equation (later clause) is native-only")); continue;
      }
      m = line.match(/^([A-Za-z_][\w']*)\s+((?:[A-Za-z_][\w']*\s+)*)=\s*(.+)$/);
      if (m && m[1] !== "main" && seenFn.has(m[1]!)) {
        decls.push(nativeDecl(losses, "liquid-haskell", "equation", line,
          "pattern-matching equation (later clause) is native-only")); continue;
      }
      if (m && m[1] !== "main") {
        seenFn.add(m[1]!);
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
  enumEmit: (d) => `data ${d.name} = ${d.variants.join(" | ")}`,
  structEmit: (d, c) => `data ${d.name} = ${d.name} { ${d.fields.map((f) => `${f.name} :: ${c.type(f.type)}`).join(", ")} }`,
  aliasEmit: (d, c) => `type ${d.name} = ${c.type(d.type)}`,
});
// Maude: rewriting logic; eq definitions lift, rl/crl rewrite rules native.
export const maude = mlPreset({
  lang: "maude", name: "Maude", ext: ["maude"],
  sem: sem({ division: "trunc", string: "bytes" }),
  types: TT("Int", "Float", "Bool", "String", "Unit"),
  lift(src, losses) {
    const clean = stripComments(src, ["***", "---"], []);
    const decls: Decl[] = []; const ops = new Map<string, Type[]>();
    const ctors = new Map<string, string[]>(); let varNoted = false;
    const inner = clean.replace(/^.*?\b(?:fmod|mod|omod)\s+\w+\s+is\b/is, "")
      .replace(/\bend(?:fm|m|om)\b[\s\S]*$/i, "");
    for (const chunk of splitDecls(inner, ".")) {
      let m = chunk.match(/^(?:protecting|including|extending)\s+(\S+)$/i);
      if (m) { decls.push({ kind: "import", source: m[1]! }); continue; }
      m = chunk.match(/^sorts?\s+(.+)$/i);
      if (m) { for (const s of trim(m[1]!).split(/\s+/))
        decls.push({ kind: "alias", name: s, type: T.named(s) }); continue; }
      m = chunk.match(/^ops?\s+([A-Za-z_]\w*)\s*:\s*(.*?)\s*->\s*(\S+)(?:\s+\[([^\]]*)\])?$/is);
      if (m) {
        const argTys = trim(m[2]!).split(/\s+/).filter(Boolean);
        ops.set(m[1]!, [...argTys.map((t) => typeOf(t)), typeOf(m[3]!)]);
        const attrs = trim(m[4] ?? "");
        if (/\bctor\b/.test(attrs)) {
          const sort = m[3]!;
          ctors.set(sort, [...(ctors.get(sort) ?? []), m[1]!]);
          if (argTys.length) losses.t1("maude/ctor-args",
            `constructor ${m[1]} argument sorts not in IR enum variants`);
        } else if (attrs)
          losses.t2("maude/op-attributes",
            `op attributes [${attrs}] (assoc/comm/id/...) change rewriting semantics, native-only`);
        continue;
      }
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
        // pattern equation: ctor/literal/nested args are matching, not params
        const ctorNames = new Set([...ctors.values()].flat());
        if (args.some((a) => !/^[A-Za-z_][A-Za-z0-9_']*$/.test(trim(a)) ||
              ctorNames.has(trim(a))) ||
            /\sif\s/.test(m[3]!)) {
          decls.push(nativeDecl(losses, "maude", "pattern-eq", chunk + " .",
            "pattern-matching/conditional equation is native-only"));
          continue;
        }
        if (args.length || sig.length > 1)
          decls.push({ kind: "fn", name: m[1]!,
            params: args.map((a, i) => ({ name: trim(a), type: sig[i] })),
            ret: sig[sig.length - 1], body: bodyOf(m[3]!, "maude", losses) });
        else decls.push({ kind: "const", name: m[1]!, type: sig[0],
          value: exprOf(m[3]!, "maude", losses) });
        continue;
      }
      if (/^vars?\b/i.test(chunk)) {
        if (!varNoted) { varNoted = true;
          losses.t1("maude/var", "var sort declarations ride on op signatures, reported"); }
        continue;
      }
      decls.push(nativeDecl(losses, "maude", "decl", chunk + " .",
        "declaration outside Maude subset (sort/op/eq/import)"));
    }
    // sort + [ctor] ops = inductive enum, replacing the bare sort alias
    return decls.map((d) => d.kind === "alias" && ctors.has(d.name)
      ? { kind: "enum" as const, name: d.name, variants: ctors.get(d.name)! } : d);
  },
  header: "fmod SLOP is",
  fnEmit: (d, c) => `op ${d.name} : ${d.params.map((p) => c.type(p.type)).join(" ")} -> ${c.type(d.ret)} .\n  eq ${d.name}(${d.params.map((p) => p.name).join(", ")}) = ${fnBodyExpr(d, c)} .`,
  constEmit: (d, c) => `op ${d.name} : -> ${c.type(d.type)} .\n  eq ${d.name} = ${c.expr(d.value)} .`,
  aliasEmit: (d) => `sort ${d.name} .`,
  enumEmit: (d) => [`sort ${d.name} .`,
    ...d.variants.map((v) => `op ${v} : -> ${d.name} [ctor] .`)].join("\n"),
  structEmit: () => null, lowerStruct: true,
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
  if (head === "nth" && args.length === 2)
    return { kind: "index", object: sxExpr(args[1]!, lang, losses),
      index: sxExpr(args[0]!, lang, losses) };
  if (["car", "cdr", "cons", "list", "append", "length", "abs", "min", "max"].includes(head))
    return callE(head, ...args.map((a) => sxExpr(a, lang, losses)));
  if (head === "cond" && Array.isArray(s)) {
    // (cond (t1 v1) (t v)) -> nested ternary, exact for value position
    const clauses = args.filter(Array.isArray) as Sexpr[][];
    const build = (i: number): Expr => {
      const c = clauses[i];
      if (!c) return { kind: "null" };
      if (c[0] === "t") return sxExpr(c[1] ?? "nil", lang, losses);
      return { kind: "ternary", cond: sxExpr(c[0]!, lang, losses),
        then: sxExpr(c[1] ?? "nil", lang, losses), else: build(i + 1) };
    };
    return build(0);
  }
  if (head === "if" || head === "let" || head === "let*") {
    losses.t2(`${lang}/${head}-expr`, `${head} in expression position outside subset`);
    return { kind: "native", source: sxPrint(s), lang };
  }
  return callE(head, ...args.map((a) => sxExpr(a, lang, losses)));
}
function sxBody(s: Sexpr, lang: string, losses: Losses): Stmt[] {
  if (sxHead(s) === "if" && Array.isArray(s) && s.length === 4)
    return [{ kind: "if", cond: sxExpr(s[1]!, lang, losses),
      then: sxBody(s[2]!, lang, losses), else: sxBody(s[3]!, lang, losses) }];
  if (sxHead(s) === "cond" && Array.isArray(s)) {
    const clauses = (s.slice(1).filter(Array.isArray) as Sexpr[][]);
    const build = (i: number): Stmt[] => {
      const c = clauses[i];
      if (!c) return [{ kind: "return", value: { kind: "null" } }];
      if (c[0] === "t") return sxBody(c[1] ?? "nil", lang, losses);
      return [{ kind: "if", cond: sxExpr(c[0]!, lang, losses),
        then: sxBody(c[1] ?? "nil", lang, losses), else: build(i + 1) }];
    };
    return build(0);
  }
  if ((sxHead(s) === "let" || sxHead(s) === "let*") && Array.isArray(s) &&
      Array.isArray(s[1])) {
    const binds = (s[1] as Sexpr[]).filter(Array.isArray) as Sexpr[][];
    const lets: Stmt[] = binds.map((b) => ({ kind: "let" as const,
      name: String(b[0]), mutable: false,
      init: sxExpr(b[1] ?? "nil", lang, losses) }));
    const rest = s.slice(2);
    return [...lets, ...(rest.length
      ? sxBody(rest[rest.length - 1]!, lang, losses) : [])];
  }
  if ((sxHead(s) === "when" || sxHead(s) === "unless") && Array.isArray(s))
    return [{ kind: "if",
      cond: sxHead(s) === "when" ? sxExpr(s[1]!, lang, losses)
        : { kind: "unary", op: "!", expr: sxExpr(s[1]!, lang, losses) },
      then: sxBody(s[s.length - 1]!, lang, losses),
      else: [{ kind: "return", value: { kind: "null" } }] }];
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
    case "index": return `(nth ${exprSx(e.index, losses)} ${exprSx(e.object, losses)})`;
    case "array": return `(list ${e.items.map((x) => exprSx(x, losses)).join(" ")})`;
    case "binary": {
      const op = { "==": "equal", "!=": "/=", "&&": "and", "||": "or", "%": "mod" }[e.op] ?? e.op;
      return `(${op} ${exprSx(e.left, losses)} ${exprSx(e.right, losses)})`;
    }
    case "unary": return e.op === "!" ? `(not ${exprSx(e.expr, losses)})`
      : `(- ${exprSx(e.expr, losses)})`;
    case "ternary": return `(if ${exprSx(e.cond, losses)} ${exprSx(e.then, losses)} ${exprSx(e.else, losses)})`;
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
          !(Array.isArray(f) && sxHead(f) === "declare") &&
          !(typeof f === "object" && !Array.isArray(f)));
        if (bodyForms.length !== form.length - 3)
          losses.t1("acl2/declare", "declare/xargs guard/docstring dropped, reported");
        if (bodyForms.length > 1)
          losses.t2("acl2/body-forms",
            `${bodyForms.length - 1} earlier body form(s) outside subset; only the last is lifted`);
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
          const bodySx = (stmts: Stmt[]): string => {
            const [first, ...rest] = stmts;
            if (!first) return "nil";
            if (first.kind === "let" && first.init)
              return `(let ((${first.name} ${exprSx(first.init, losses)})) ${bodySx(rest)})`;
            if (first.kind === "assign" && first.target.kind === "name")
              return `(let ((${first.target.name} ${exprSx(first.op === "=" ? first.value
                : { kind: "binary", op: first.op.slice(0, -1),
                    left: first.target, right: first.value }, losses)})) ${bodySx(rest)})`;
            if (first.kind === "if")
              return `(if ${exprSx(first.cond, losses)} ${bodySx(first.then)} ${first.else ? bodySx(first.else) : "nil"})`;
            if (first.kind === "return" && first.value && !rest.length)
              return exprSx(first.value, losses);
            losses.t2("acl2/emit-body", `${first.kind} statement has no ACL2 subset form`);
            return "nil";
          };
          return `(defun ${d.name} (${d.params.map((p) => p.name).join(" ")})\n  ${bodySx(d.body)})`;
        }
        case "const": return `(defconst *${d.name}* ${exprSx(d.value, losses)})`;
        case "import": return `(include-book ${JSON.stringify(d.source)})`;
        case "comment": return `; ${d.text}`;
        default: return null;
      }
    }, "(in-package \"ACL2\")",
    (m, losses) => prepProof(m, "acl2", losses)));

// ------------------------------------------- B / Event-B / Z / model chk
// Machines/schemas: variables+operations lift; invariants, guards,
// refinement, temporal formulae are T2 native with the predicate kept.
type MachineCfg = {
  lang: string; name: string; ext: string[]; sem: Semantics;
  lift: (src: string, losses: Losses) => Decl[];
  emit: (module: Module, losses: Losses) => string;
  prep?: { lowerEnum?: boolean; lowerStruct?: boolean };
};
function machinePreset(cfg: MachineCfg): LanguagePreset {
  return preset(cfg.lang, cfg.name, cfg.ext, cfg.sem,
    (source) => { const losses = new Losses();
      return { module: { decls: cfg.lift(source, losses) }, losses }; },
    (module0) => { const losses = new Losses();
      const module = prepProof(module0, cfg.lang, losses, {
        repr: "none", lowerEnum: cfg.prep?.lowerEnum ?? false,
        lowerStruct: cfg.prep?.lowerStruct ?? false });
      scanEmit(module, { lang: cfg.lang, string: true, float: true }, losses);
      sorryEmitScan(module, cfg.lang, losses);
      return { code: cfg.emit(module, losses), losses }; });
}
const assignStmts = (src: string, lang: string, losses: Losses): Stmt[] =>
  splitTop(src, ";").map((part): Stmt => {
    const m = trim(part).match(/^([A-Za-z_]\w*(?:\s*\[[^\]]*\])*)\s*(?::=|≔|=)\s*(.+)$/s);
    if (m) return { kind: "assign",
      target: exprOf(m[1]!, lang, losses), op: "=",
      value: exprOf(m[2]!, lang, losses, { opMap: { "=": "==" } }) };
    losses.t2(`${lang}/operation-stmt`, `operation statement "${trim(part)}" outside subset`);
    return { kind: "native", source: trim(part), lang };
  });
const stmtText = (s: Stmt, expr: (e: Expr) => string): string =>
  s.kind === "assign" ? `${expr(s.target)} := ${expr(s.op === "=" ? s.value
    : { kind: "binary", op: s.op.slice(0, -1), left: s.target, right: s.value })}`
  : s.kind === "let" ? `${s.name} := ${s.init ? expr(s.init) : "0"}`
  : s.kind === "return" && s.value ? `result := ${expr(s.value)}`
  : s.kind === "expr" ? expr(s.expr) : s.kind;
const plainExpr = makeExpr({});

export const bMethod = machinePreset({
  lang: "b-method", name: "B Method", ext: ["mch", "imp"],
  prep: { lowerEnum: true },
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
    const constSec = src.match(/\bCONSTANTS\b([\s\S]*?)(?=\b(?:VARIABLES|INVARIANT|INITIALISATION|OPERATIONS|END)\b)/)?.[1];
    if (constSec) for (const line of constSec.split("\n").map(trim).filter(Boolean)) {
      const cm = line.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/);
      if (cm) decls.push({ kind: "const", name: cm[1]!,
        value: exprOf(cm[2]!, "b-method", losses) });
    }
    const ops = src.match(/\bOPERATIONS\b([\s\S]*?)\bEND\s*$/)?.[1] ?? "";
    for (const m of ops.matchAll(/([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*=\s*(PRE[\s\S]*?THEN\s*)?BEGIN([\s\S]*?)END/g)) {
      if (m[3]) { // PRE guard: whole operation native, guard not dropped
        decls.push(nativeDecl(losses, "b-method", "operation-guard",
          `${m[1]} = ${trim(m[3])} BEGIN ${trim(m[4]!)} END`,
          "operation PRE guard is native-only"));
        continue;
      }
      decls.push({ kind: "fn", name: m[1]!,
        params: m[2] ? splitTop(m[2], ",").map((n) => ({ name: trim(n) })) : [],
        body: assignStmts(m[4]!, "b-method", losses) });
    }
    for (const kw of ["SETS", "PROPERTIES", "ASSERTIONS",
        "REFINES", "SEES", "INCLUDES", "PROMOTES", "EXTENDS"]) {
      const sec = src.match(new RegExp(
        `\\b${kw}\\b([\\s\\S]*?)(?=\\b(?:VARIABLES|INVARIANT|INITIALISATION|OPERATIONS|SETS|CONSTANTS|PROPERTIES|ASSERTIONS|END)\\b)`))?.[1];
      if (sec && trim(sec)) decls.push(nativeDecl(losses, "b-method",
        kw.toLowerCase(), `${kw} ${trim(sec)}`,
        `${kw} clause is native-only (kept verbatim)`));
    }
    if (!decls.length) decls.push(nativeDecl(losses, "b-method", "machine", trim(src),
      "no MACHINE/VARIABLES/OPERATIONS subset found"));
    return decls;
  },
  emit(module, losses) {
    const struct = module.decls.find((d) => d.kind === "struct");
    const parts = [`MACHINE ${struct?.kind === "struct" ? struct.name : "Machine"}`];
    if (struct?.kind === "struct")
      parts.push(`VARIABLES ${struct.fields.map((f) => f.name).join(", ")}`);
    const consts = module.decls.filter((d) => d.kind === "const");
    if (consts.length) parts.push("CONSTANTS\n" + consts.map((d) =>
      d.kind === "const" ? `  ${d.name} = ${plainExpr(d.value)}` : "").join("\n"));
    const fns = module.decls.filter((d) => d.kind === "fn");
    if (fns.length) parts.push("OPERATIONS\n" + fns.map((d) => d.kind === "fn"
      ? `  ${d.name}${d.params.length ? `(${d.params.map((p) => p.name).join(", ")})` : ""} =\n  BEGIN\n${indent(d.body.filter((st) => {
          if (st.kind === "expr") { losses.t2("b-method/print",
            "expression/print statement has no B operation form"); return false; }
          return true;
        }).map((s) => stmtText(s, plainExpr)).join(" ;\n"), 2)}\n  END` : "").join("\n"));
    for (const d of module.decls) {
      if (d.kind === "native") { if (d.lang !== "b-method")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as b-method`);
        parts.push(d.source); }
      else if (d.kind !== "struct" && d.kind !== "fn" && d.kind !== "const")
        losses.t2(`b-method/emit-${d.kind}`, `${d.kind} decl has no B subset form`);
    }
    parts.push("END");
    return parts.join("\n") + "\n";
  },
});
export const eventB = machinePreset({
  lang: "event-b", name: "Event-B", ext: ["bum", "buc"], sem: sem({ division: "trunc" }),
  prep: { lowerEnum: true },
  lift(src, losses) {
    const decls: Decl[] = [];
    const name = src.match(/\bMACHINE\s+([A-Za-z_]\w*)/)?.[1] ?? "Machine";
    const vars = src.match(/\bVARIABLES\b([\s\S]*?)(?=\b(?:INVARIANTS|EVENTS|END)\b)/)?.[1];
    const fields = vars ? trim(vars).split(/\s+/).filter(Boolean)
      .map((v) => ({ name: v, type: T.int })) : [];
    if (fields.length) decls.push({ kind: "struct", name, fields });
    const constSec = src.match(/\bCONSTANTS\b([\s\S]*?)(?=\b(?:VARIABLES|INVARIANTS|EVENTS|END)\b)/)?.[1];
    if (constSec) for (const line of constSec.split("\n").map(trim).filter(Boolean)) {
      const cm = line.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/);
      if (cm) decls.push({ kind: "const", name: cm[1]!,
        value: exprOf(cm[2]!, "event-b", losses) });
    }
    const inv = src.match(/\bINVARIANTS\b([\s\S]*?)(?=\b(?:EVENTS|END)\b)/)?.[1];
    if (inv && trim(inv)) decls.push(nativeDecl(losses, "event-b", "invariant",
      `INVARIANTS ${trim(inv)}`, "invariant predicates are native-only"));
    for (const m of src.matchAll(/\bEVENT\s+([A-Za-z_]\w*)([\s\S]*?)(?=\bEVENT\b|\bEND\s*$)/g)) {
      const body = m[2]!;
      if (/\b(?:WHEN|WHERE|ANY|GUARD)\b/.test(body)) {
        // guarded event: native only — lifting the THEN part as a plain fn
        // would silently drop the guard (and duplicate on emit)
        decls.push(nativeDecl(losses, "event-b", "guard",
          `EVENT ${m[1]} ${trim(body)}`,
          "event guard/parameter clause is native-only"));
        continue;
      }
      const then = body.match(/\bTHEN\b([\s\S]*)/)?.[1] ?? body;
      decls.push({ kind: "fn", name: m[1]!, params: [],
        body: assignStmts(then.replace(/\bEND\b/g, ""), "event-b", losses) });
    }
    for (const kw of ["REFINES", "SEES", "CONTEXT", "AXIOMS", "THEOREMS"]) {
      const sec = src.match(new RegExp(
        `\\b${kw}\\b([\\s\\S]*?)(?=\\b(?:VARIABLES|INVARIANTS|EVENTS|END)\\b)`))?.[1];
      if (sec && trim(sec)) decls.push(nativeDecl(losses, "event-b",
        kw.toLowerCase(), `${kw} ${trim(sec)}`,
        `${kw} clause is native-only (kept verbatim)`));
    }
    if (!decls.length) decls.push(nativeDecl(losses, "event-b", "machine", trim(src),
      "no MACHINE/VARIABLES/EVENTS subset found"));
    return decls;
  },
  emit(module, losses) {
    const struct = module.decls.find((d) => d.kind === "struct");
    const parts = [`MACHINE ${struct?.kind === "struct" ? struct.name : "Machine"}`];
    if (struct?.kind === "struct")
      parts.push(`VARIABLES\n${indent(struct.fields.map((f) => f.name).join("\n"))}`);
    const consts = module.decls.filter((d) => d.kind === "const");
    if (consts.length) parts.push("CONSTANTS\n" + consts.map((d) =>
      d.kind === "const" ? `  ${d.name} = ${plainExpr(d.value)}` : "").join("\n"));
    const fns = module.decls.filter((d) => d.kind === "fn");
    if (fns.length) parts.push("EVENTS\n" + fns.map((d) => d.kind === "fn"
      ? `  EVENT ${d.name}\n  THEN\n${indent(d.body.filter((st) => {
          if (st.kind === "expr") { losses.t2("event-b/print",
            "expression/print statement has no Event-B form"); return false; }
          return true;
        }).map((s) => stmtText(s, plainExpr)).join(" ;\n"), 2)}\n  END` : "").join("\n"));
    for (const d of module.decls) {
      if (d.kind === "native") { if (d.lang !== "event-b")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as event-b`);
        parts.push(d.source); }
      else if (d.kind !== "struct" && d.kind !== "fn" && d.kind !== "const")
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
    for (const m of src.matchAll(/\\begin\{(axdef|gendef)\}([\s\S]*?)\\end\{\1\}/g))
      decls.push(nativeDecl(losses, "z-notation", m[1]!,
        `\\begin{${m[1]}}${m[2]}\\end{${m[1]}}`,
        `${m[1]} axiomatic/generic definition is native-only`));
    for (const m of src.matchAll(/\\begin\{zed\}([\s\S]*?)\\end\{zed\}/g)) {
      for (const line of m[1]!.split(/\\\\/).map(trim).filter(Boolean)) {
        const ft = line.match(/^([A-Za-z_]\w*)\s*::=\s*(.+)$/);
        if (ft && !ft[2]!.includes("\\")) {
          decls.push({ kind: "enum", name: ft[1]!,
            variants: splitTop(ft[2]!, "|").map(trim).filter(Boolean) });
          continue;
        }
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
    for (let i = 0; i < module.decls.length; i++) {
      const d = module.decls[i]!;
      if (d.kind === "struct") {
        // a following native \where predicate belongs inside this schema
        const next = module.decls[i + 1];
        const pred = next?.kind === "native" && next.lang === "z-notation" &&
          next.source.startsWith("\\where") ? next.source : null;
        if (pred) i++;
        parts.push(
          `\\begin{schema}{${d.name}}\n${d.fields.map((f) => `${f.name} : ${f.type?.kind === "int" ? "\\nat" : f.type?.kind === "named" ? f.type.name : "\\nat"}`).join(" \\\\\n")}${pred ? `\n${pred}` : ""}\n\\end{schema}`);
      }
      else if (d.kind === "enum") parts.push(
        `\\begin{zed}\n${d.name} ::= ${d.variants.join(" | ")}\n\\end{zed}`);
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
  lang: "prism", name: "PRISM", ext: ["smg"], prep: { lowerEnum: true },
  sem: sem({ intOverflow: "wrap", division: "float", truthiness: "c-like",
    null: "null", memory: "manual" }),
  lift(src, losses) {
    const decls: Decl[] = [];
    const clean = stripComments(src, ["//"], [["/*", "*/"]]);
    const model = clean.match(/^\s*(dtmc|ctmc|mdp|pta|pomdp|smg)\b/m)?.[1];
    if (model && model !== "mdp") losses.t1("prism/model-type",
      `model type ${model} emitted as mdp; transition semantics differ`);
    for (const m of clean.matchAll(/\bconst\s+(int|double|bool)\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/g))
      decls.push({ kind: "const", name: m[2]!,
        type: m[1] === "double" ? T.float : m[1] === "bool" ? T.bool : T.int,
        value: exprOf(m[3]!, "prism", losses, { opMap: { "=": "==" } }) });
    for (const m of clean.matchAll(/\bformula\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/g))
      decls.push({ kind: "const", name: m[1]!, type: T.named("formula"),
        value: exprOf(m[2]!, "prism", losses, { opMap: { "=": "==" } }) });
    for (const m of clean.matchAll(/\bglobal\s+([A-Za-z_]\w*)\s*:\s*(\[[^\]]+\]|bool)\s*(?:init\s+([^;]+))?;/g)) {
      losses.t1("prism/bounded-var", `global variable ${m[1]} : ${m[2]} bridged to const`);
      decls.push({ kind: "const", name: m[1]!, type: T.named(m[2]!),
        value: m[3] ? exprOf(m[3], "prism", losses) : intE(0) });
    }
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
    for (const m of clean.matchAll(/^\s*(label|rewards|invariant)\b[^;]*;/gm))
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
      if (d.kind === "const" && d.type?.kind === "named" && d.type.name === "formula")
        parts.push(`formula ${d.name} = ${plainExpr(d.value)};`);
      else if (d.kind === "const" && d.type?.kind === "named")
        vars.push(`  ${d.name} : ${d.type.name} init ${plainExpr(d.value)};`);
      else if (d.kind === "const") parts.push(
        `const ${d.type?.kind === "float" ? "double" : d.type?.kind === "bool" ? "bool" : "int"} ${d.name} = ${plainExpr(d.value)};`);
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
  lang: "smv", name: "SMV", ext: ["smv"], prep: { lowerEnum: true },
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
        decls.push({ kind: "const", name: dm[1]!, type: T.named("define"),
          value: exprOf(dm[2]!, "smv", losses, { opMap: { "=": "==" } }) });
    if (/\b(?:IVAR|FROZENVAR)\b/i.test(clean))
      decls.push(nativeDecl(losses, "smv", "ivar",
        trim(clean.match(/\b(?:IVAR|FROZENVAR)\b[\s\S]*?(?=\b(?:VAR|ASSIGN|DEFINE)\b|$)/i)?.[0] ?? "IVAR"),
        "input/frozen variables are native-only"));
    const modParams = clean.match(/\bMODULE\s+[A-Za-z_]\w*\s*\(([^)]+)\)/i);
    if (modParams) losses.t2("smv/module-params",
      `module parameters (${modParams[1]}) are native-only`);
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
    const defines: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "const" && d.type?.kind === "named" && d.type.name === "define")
        defines.push(`  ${d.name} := ${plainExpr(d.value)};`);
      else if (d.kind === "const") {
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
      ...(defines.length ? ["DEFINE", ...defines] : []),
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
        "arc", "dimension", "filled_polygon", "label", "global_label",
        "hierarchical_label", "junction", "no_connect", "text", "polyline",
        "rectangle", "circle", "fp_line", "pad", "model"].includes(head)) {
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
          `${head} ${ref} lifted as struct of property names; values/placement/lib_id/pins not in IR`);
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
        const use = pm[2]!.match(/\bUSE\s+(\w+)\s*;/);
        if (use) losses.t1("lef/pin-use", `pin ${pm[1]} USE ${use[1]} not in IR, reported`);
      }
      const cls = m[2]!.match(/\bCLASS\s+(\w+)\s*;/);
      if (cls && cls[1] !== "CORE") losses.t1("lef/class",
        `macro CLASS ${cls[1]} emitted as CORE, reported`);
      const obs = m[2]!.match(/\bOBS\b[\s\S]*?\bEND\b/);
      if (obs) decls.push(nativeDecl(losses, "lef", "obs", trim(obs[0]),
        "OBS obstruction geometry is native-only"));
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
        const cap = pm[2]!.match(/\bcapacitance\s*:\s*([\d.eE+-]+)\s*;/);
        if (cap) decls.push({ kind: "const",
          name: `${m[1]}_${pm[1]}_capacitance`, type: T.float,
          value: { kind: "float", value: parseFloat(cap[1]!) } });
        const fn = pm[2]!.match(/\bfunction\s*:\s*"([^"]*)"\s*;/);
        if (fn) decls.push({ kind: "const", name: `${m[1]}_${pm[1]}_function`,
          type: T.string, value: strE(fn[1]!) });
      }
      if (/\bbus\s*\(/.test(inner))
        losses.t2("liberty/bus", `cell ${m[1]} bus pin groups are native-only`);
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
    const pinAttrs = new Map<string, string[]>();
    for (const d of module.decls) {
      if (d.kind === "const" && d.name.endsWith("_area"))
        areas.set(d.name.slice(0, -5), plainExpr(d.value));
      else if (d.kind === "const" && /_(capacitance|function)$/.test(d.name)) {
        const key = d.name.replace(/_(capacitance|function)$/, "");
        const attr = d.name.endsWith("_capacitance")
          ? `capacitance : ${plainExpr(d.value)} ;`
          : `function : ${JSON.stringify(d.value.kind === "string" ? d.value.value : "")} ;`;
        pinAttrs.set(key, [...(pinAttrs.get(key) ?? []), attr]);
      }
      else if (d.kind === "struct") cells.push(`  cell (${d.name}) {\n${
        areas.has(d.name) ? `    area : ${areas.get(d.name)} ;\n` : ""}${
        d.fields.map((f) => `    pin (${f.name}) { direction : ${f.type?.kind === "named" ? f.type.name : "inout"} ; ${(pinAttrs.get(`${d.name}_${f.name}`) ?? []).join(" ")} }`).join("\n")}\n  }`);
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
    for (const raw of source.replace(/\\\n/g, " ").split("\n")) {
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
        if (s.kind === "expr" && s.expr.kind === "call" &&
            s.expr.callee.kind === "name" && SDC_CMDS.has(s.expr.callee.name))
          parts.push(`${s.expr.callee.name} ${s.expr.args.map((a) =>
            a.kind === "string" ? a.value : plainExpr(a)).join(" ")}`);
        else if (s.kind === "expr")
          losses.t2("sdc/emit-stmt",
            "non-SDC call/statement has no SDC constraint form; declared, not emitted");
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
  L: "inductor", V: "vsource", I: "isource", D: "diode", Q: "bjt", M: "mosfet",
  X: "subckt" };
export const spice = machinePreset({
  lang: "spice", name: "SPICE", ext: ["cir", "sp"], sem: dataSem(),
  lift(src, losses) {
    const decls: Decl[] = [];
    const lines = src.split("\n").map(trim).filter((l) => l && !l.startsWith("*"));
    let inSubckt: string[] | null = null;
    lines.forEach((line, idx) => {
      // SPICE first line is always the title, even "R1 a b 1k"-shaped
      if (idx === 0 && !line.startsWith(".")) {
        losses.t1("spice/title", `title line "${line}" not in IR, reported`); return;
      }
      if (inSubckt) {
        inSubckt.push(line);
        if (/^\.ends\b/i.test(line)) {
          decls.push(nativeDecl(losses, "spice", "subckt", inSubckt.join("\n"),
            ".subckt definition (ports/body/params) is native-only"));
          inSubckt = null;
        }
        return;
      }
      if (/^\.subckt\b/i.test(line)) { inSubckt = [line]; return; }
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
          "component line outside SPICE subset (R/C/L/V/I/D/Q/M/X)"));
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
    const ctorM = rest.match(/\bSC_CTOR\s*\([^)]*\)\s*\{/);
    if (ctorM) {
      const [ctorBody, after] = takeBraced(rest.slice(ctorM.index! + ctorM[0].length - 1));
      decls.push(nativeDecl(losses, "systemc", "registration",
        `SC_CTOR(${modM?.[1] ?? "Module"}) {${ctorBody}}`,
        "SC_CTOR/SC_METHOD/SC_THREAD/sensitive registration is concurrency semantics, native-only"));
      rest = rest.slice(0, ctorM.index) + " " + after;
    } else if (/\bSC_METHOD\b|\bSC_THREAD\b|\bsensitive\b/.test(rest))
      losses.t2("systemc/registration",
        "SC_METHOD/SC_THREAD/sensitive registration is concurrency semantics, native-only");
    for (const vm of rest.matchAll(/\b(int|bool|double|float|long)\s+([A-Za-z_]\w*)\s*(?:=\s*([^;]+))?;/g)) {
      fields.push({ name: vm[2]!, type: typeOf(vm[1]!) });
      if (vm[3]) losses.t1("systemc/member-init",
        `member ${vm[2]} initializer ${trim(vm[3])} not in IR, reported`);
      rest = rest.replace(vm[0], " ");
    }
    for (const fm of rest.matchAll(/\b(?:void|int|bool|double|float|long)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*\{/g)) {
      const [body] = takeBraced(rest.slice(fm.index! + fm[0].length - 1));
      const bp = new BraceParser(body, { lang: "systemc", types: TYPES,
        typeFirst: true, letKws: ["auto"],
        liftCalls: { printf: "print" } }, losses);
      bp.p.bitwise = true; bp.p.ternary = true;
      let stmtsBody: Stmt[] = [];
      try { stmtsBody = bp.stmts(); }
      catch (e) { losses.t2("systemc/parse", `method body: ${(e as Error).message}`); }
      methods.push({ kind: "fn", name: fm[1]!,
        params: fm[2] && trim(fm[2]) !== "void" ? paramsOf(fm[2], "type-first") : [],
        ret: typeOf(fm[0].match(/^\s*(\w+)/)?.[1] ?? "void"), body: stmtsBody });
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
          ...d.fields.map((f) => `${f.type?.kind === "named" ? f.type.name
            : f.type ? typeStr(f.type, TT("int", "double", "bool", "std::string"))
            : "sc_signal<int>"} ${f.name};`),
          ...d.methods.map((m) => `${m.ret ? typeStr(m.ret, TT("int", "double", "bool", "std::string")) : "void"} ${m.name}(${m.params.map((pp) => `${pp.type ? typeStr(pp.type, TT("int", "double", "bool", "std::string")) : "int"} ${pp.name}`).join(", ")}) {\n${indent(stmts(m.body))}\n}`),
        ].join("\n"))}\n};`;
      }
      if (d.kind === "fn")
        return `void ${d.name}(${d.params.map((p) => `int ${p.name}`).join(", ")}) {\n${indent(stmts(d.body))}\n}`;
      if (d.kind === "const") return `const int ${d.name} = ${expr(d.value)};`;
      return null;
    }, '#include <systemc.h>\nusing namespace sc_core;',
    (m, losses) => prepProof(m, "systemc", losses,
      { lowerClass: false })));
// SystemVerilog: module/ports/assign/function subset; always_*/initial/
// fork/join concurrency + timing (#delay, @edge) native. .sv stays Verilog's.
export const systemverilog = preset("systemverilog", "SystemVerilog", ["svh"],
  sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "null", string: "bytes", memory: "manual" }),
  (source) => {
    const losses = new Losses(); const decls: Decl[] = [];
    let clean = stripComments(source, ["//"], [["/*", "*/"]]);
    const methods: Extract<Decl, { kind: "fn" }>[] = [];
    // Extract a begin/end (or single-statement) block starting at `from`.
    const blockAt = (from: number): [string, number] => {
      const begin = clean.indexOf("begin", from);
      const semi = clean.indexOf(";", from);
      if (begin < 0 || (semi >= 0 && semi < begin))
        return [clean.slice(from, semi + 1), semi + 1];
      let depth = 0;
      for (const m of clean.slice(begin).matchAll(/\b(begin|end|endcase|endmodule)\b/g)) {
        if (m[1] === "begin") depth++;
        else if (m[1] === "end" && --depth === 0)
          return [clean.slice(from, begin + m.index! + 3), begin + m.index! + 3];
        else if (m[1] !== "end") break;
      }
      return [clean.slice(from), clean.length];
    };
    // always_comb: combinational blocking assigns are definable as a fn.
    // always_ff/always/always_latch/initial: edge/timing semantics are
    // native-only, preserved verbatim (never dropped, never faked as fn).
    for (const kw of ["always_comb", "always_ff", "always_latch", "always", "initial"]) {
      for (;;) {
        const m = clean.match(new RegExp(`\\b${kw}\\b`));
        if (!m) break;
        const [block, after] = blockAt(m.index!);
        clean = clean.slice(0, m.index) + " " + clean.slice(after);
        if (kw === "always_comb") {
          losses.t1("systemverilog/always_comb",
            "always_comb lifted as _always_comb fn; implicit sensitivity not in IR");
          const bodySrc = block.replace(/^\s*always_comb\s*/, "")
            .replace(/\bbegin\b/g, "{").replace(/\bend\b/g, "}");
          const bp = new BraceParser(bodySrc.startsWith("{") ? bodySrc.slice(1, -1) : bodySrc,
            { lang: "systemverilog", types: TYPES, typeFirst: true,
              letKws: ["logic", "int", "bit", "var"] }, losses);
          bp.p.bitwise = true; bp.p.ternary = true;
          let body: Stmt[] = [];
          try { body = bp.stmts(); }
          catch (e) { losses.t2("systemverilog/parse", `always_comb body: ${(e as Error).message}`); }
          methods.push({ kind: "fn", name: "_always_comb", params: [], body });
        } else {
          decls.push(nativeDecl(losses, "systemverilog", kw, trim(block),
            `${kw} block (edge/timing/concurrency) is native-only, kept verbatim`));
        }
      }
    }
    for (const kw of ["package", "interface", "class", "program", "checker",
        "covergroup", "property", "sequence", "generate"]) {
      const re = new RegExp(`\\b${kw}\\b[\\s\\S]*?\\bend${kw}\\b`);
      const m = clean.match(re);
      if (m) {
        decls.push(nativeDecl(losses, "systemverilog", kw, trim(m[0]),
          `${kw} block is native-only, kept verbatim`));
        clean = clean.replace(m[0], " ");
      } else if (new RegExp(`\\b${kw}\\b`).test(clean))
        losses.t2(`systemverilog/${kw}`, `${kw} construct is native-only`);
    }
    if (/\bfork\b/.test(clean))
      losses.t2("systemverilog/fork", "fork/join concurrency is native-only");
    if (/#\s*\d|@\s*\(/.test(clean))
      losses.t2("systemverilog/timing", "#delay/@event timing control is native-only");
    const modM = clean.match(/\bmodule\s+([A-Za-z_]\w*)\s*(?:#\s*\(([^)]*)\))?\s*(?:\(([^)]*)\))?\s*;/);
    if (modM?.[2]) for (const part of splitTop(modM[2], ",")) {
      const pm = trim(part).match(/^(?:parameter|localparam)\s+(?:int\s+)?([A-Za-z_]\w*)\s*=\s*(.+)$/);
      if (pm) { losses.t1("systemverilog/parameter",
          `module parameter ${pm[1]} bridged to localparam const`);
        decls.push({ kind: "const", name: pm[1]!, type: T.int,
          value: exprOf(pm[2]!, "systemverilog", losses) }); }
    }
    const fields: { name: string; type?: Type }[] = [];
    let lastDir = "inout";
    if (modM?.[3]) for (const port of splitTop(modM[3], ",")) {
      const pm = trim(port).match(/^(?:(input|output|inout)\s+)?(?:logic|wire|reg)?\s*(\[[^\]]+\])?\s*([A-Za-z_]\w*)$/);
      if (pm) { if (pm[1]) lastDir = pm[1];
        if (pm[2]) losses.t1("systemverilog/width",
          `port ${pm[3]} width ${pm[2]} not in IR, reported`);
        fields.push({ name: pm[3]!, type: T.named(lastDir) }); }
    }
    for (const em of clean.matchAll(/\btypedef\s+enum\s+(?:logic\s*(?:\[[^\]]+\])?\s*)?\{([^}]*)\}\s*([A-Za-z_]\w*)\s*;/g)) {
      decls.push({ kind: "enum", name: em[2]!,
        variants: splitTop(em[1]!, ",").map((v) => trim(v).split("=")[0]!.trim()).filter(Boolean) });
      if (em[1]!.includes("=")) losses.t1("systemverilog/enum-values",
        "explicit enum values not in IR, reported");
    }
    for (const sm of clean.matchAll(/\btypedef\s+struct\s+(?:packed\s*)?\{([^}]*)\}\s*([A-Za-z_]\w*)\s*;/g))
      decls.push({ kind: "struct", name: sm[2]!,
        fields: sm[1]!.split(";").map(trim).filter(Boolean).flatMap((line) => {
          const fm = line.match(/^(?:logic|wire|reg|int|bit)\s*(?:\[[^\]]+\])?\s*([A-Za-z_]\w*)$/);
          return fm ? [{ name: fm[1]!, type: T.int }] : [];
        }) });
    for (const lm of clean.matchAll(/^\s*(logic|wire|reg)\s+(?:\[[^\]]+\]\s*)?([A-Za-z_]\w*)\s*;/gm))
      fields.push({ name: lm[2]!, type: T.named(lm[1]!) });
    for (const fm of clean.matchAll(/\b(function|task)\s+(?:automatic\s+)?(?:int|logic|bit|void)?\s*(?:\[[^\]]+\])?\s*([A-Za-z_]\w*)\s*\(([^)]*)\)\s*;([\s\S]*?)\bend(?:function|task)\b/g)) {
      if (fm[1] === "task") losses.t1("systemverilog/task",
        `task ${fm[2]} lifted as fn; timing controls would be T2`);
      const bp = new BraceParser(fm[4]!, { lang: "systemverilog", types: TYPES,
        typeFirst: true, letKws: ["logic", "int", "bit", "var"] }, losses);
      bp.p.bitwise = true; bp.p.ternary = true;
      let body: Stmt[] = [];
      try { body = bp.stmts(); }
      catch (e) { losses.t2("systemverilog/parse", `function body: ${(e as Error).message}`); }
      methods.push({ kind: "fn", name: fm[2]!,
        params: fm[3] && trim(fm[3]) ? paramsOf(
          fm[3].replace(/\b(?:input|output|inout)\s+/g, ""), "type-first") : [],
        ret: T.int, body });
    }
    for (const am of clean.matchAll(/\bassign\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/g)) {
      losses.t1("systemverilog/assign",
        "continuous assign bridged to IR const (no signal semantics in IR)");
      decls.push({ kind: "const", name: am[1]!,
        value: exprOf(am[2]!, "systemverilog", losses) });
    }
    for (const lm of clean.matchAll(/\b(?:localparam|parameter)\s+(?:int\s+)?([A-Za-z_]\w*)\s*=\s*([^;]+);/g))
      if (!decls.some((d) => d.kind === "const" && d.name === lm[1]))
        decls.push({ kind: "const", name: lm[1]!, type: T.int,
          value: exprOf(lm[2]!, "systemverilog", losses) });
    if (modM) decls.unshift({ kind: "class", name: modM[1]!, fields, methods });
    else decls.push(...methods);
    if (!decls.length) decls.push(nativeDecl(losses, "systemverilog", "module",
      trim(source).slice(0, 200), "no module/ports/assign/function subset found"));
    return { module: { decls }, losses };
  },
  (module0) => {
    const losses = new Losses();
    const module = prepProof(module0, "systemverilog", losses, {
      lowerEnum: false, lowerStruct: false, lowerClass: false });
    scanEmit(module, { lang: "systemverilog", string: true }, losses);
    sorryEmitScan(module, "systemverilog", losses);
    const expr = makeExpr({});
    const stmts = makeStmts({ expr, type: () => "int",
      letDecl: (st, e) => `int ${st.name}${st.init ? ` = ${e(st.init)}` : ""};`,
      ifStmt: (cond, then, els) =>
        `if (${cond}) begin\n${indent(then)}\nend${els !== undefined ? ` else begin\n${indent(els)}\nend` : ""}`,
      whileStmt: (cond, body) => `while (${cond}) begin\n${indent(body)}\nend` });
    const fnText = (m: Extract<Decl, { kind: "fn" }>) => m.name === "_always_comb"
      ? `always_comb begin\n${indent(stmts(m.body))}\nend`
      : `function int ${m.name}(${m.params.map((pp) => `int ${pp.name}`).join(", ")});\n${indent(stmts(m.body))}\nendfunction`;
    const cls = module.decls.find((d) => d.kind === "class");
    const inner: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "const" && d.type?.kind === "int")
        inner.push(`localparam int ${d.name} = ${expr(d.value)};`);
      else if (d.kind === "const") inner.push(`assign ${d.name} = ${expr(d.value)};`);
      else if (d.kind === "enum")
        inner.push(`typedef enum logic {${d.variants.join(", ")}} ${d.name};`);
      else if (d.kind === "struct")
        inner.push(`typedef struct packed { ${d.fields.map((f) => `logic ${f.name};`).join(" ")} } ${d.name};`);
      else if (d.kind === "fn") inner.push(fnText(d));
      else if (d.kind === "native") { if (d.lang !== "systemverilog")
        losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as systemverilog`);
        inner.push(d.source); }
      else if (d.kind !== "class")
        losses.t2(`systemverilog/emit-${d.kind}`, `${d.kind} decl has no SystemVerilog subset form`);
    }
    if (cls?.kind === "class") {
      inner.unshift(...cls.methods.map(fnText));
      const ports = cls.fields.filter((f) =>
        ["input", "output", "inout"].includes(f.type?.kind === "named" ? f.type.name : ""));
      const internal = cls.fields.filter((f) => !ports.includes(f));
      inner.unshift(...internal.map((f) =>
        `${f.type?.kind === "named" ? f.type.name : "logic"} ${f.name};`));
      return { code: `module ${cls.name}(${ports.map((f) =>
        `${f.type?.kind === "named" ? f.type.name : "inout"} logic ${f.name}`).join(", ")});\n${indent(inner.join("\n"))}\nendmodule\n`, losses };
    }
    return { code: inner.join("\n") + "\n", losses };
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
  chars: golfChars(",", ":", "_"), stringDelim: '"', implicitPrint: true,
  emitChar: golfEmit(",", ":", "_"),
});
// Jelly: chain arithmetic subset only (nilad/dyad chain of numbers and
// + - × ÷ %); atoms/quicks/links outside it T2 — not a stack preset.
export const jelly = preset("jelly", "Jelly", ["jelly"],
  sem({ division: "float", truthiness: "python", null: "null" }),
  (source) => {
    const losses = new Losses();
    const src = trim(source);
    const toks = src.match(/¯\d+|\d+|[+\-×÷%]/g) ?? [];
    if (toks.join("") !== src.replace(/\s/g, "")) {
      const bad = [...src].find((c) => !/[\d+\-×÷%\s¯]/.test(c)) ?? "?";
      return { module: { decls: [nativeDecl(losses, "jelly", `atom-${bad}`, src,
        `Jelly atom/quick "${bad}" outside chain-arithmetic subset (digits + - × ÷ %); chain arity semantics for the full atom set are native`)] }, losses };
    }
    let expr: Expr | null = null; let pending: string | null = null;
    const opMap: Record<string, string> = { "×": "*", "÷": "/" };
    for (const t of toks) {
      if (/^¯?\d+$/.test(t)) {
        const n = intE(t.startsWith("¯") ? -parseInt(t.slice(1)) : parseInt(t));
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
    const num = (v: number) => v < 0 ? `¯${-v}` : String(v);
    const render = (e: Expr): string | null => e.kind === "int" ? num(e.value)
      : e.kind === "binary" && ["+", "-", "*", "/", "%"].includes(e.op)
        ? (() => { const l = render(e.left); const r = e.right.kind === "int" ? num(e.right.value) : null;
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
  sem: sem({ division: "float", truthiness: "python", null: "null" }),
  stringTok: true });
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
      if (/^Liquefy\b/i.test(s)) {
        losses.t2("chef/liquefy", `liquefy sentence "${s}" (char-code conversion) is native-only`);
        body.push({ kind: "native", source: s + ".", lang: "chef" }); continue;
      }
      if (/from (?:the )?refrigerator/i.test(s)) {
        losses.t2("chef/input", `input sentence "${s}" is native-only`);
        body.push({ kind: "native", source: s + ".", lang: "chef" }); continue;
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
    if (/🔀|🔁/.test(source))
      losses.t2("emojicode/control", "🔀 conditional / 🔁 loop is native-only");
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
  (module0) => {
    const losses = new Losses(); const lines: string[] = [];
    const module = expandCompoundAssign(stubUnsupported(module0,
      "emojicode", losses, { lambda: false, map: false,
        placeholder: { kind: "int", value: 0 } }), { all: true });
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
        // exact representation only: |v| = |noun| * 2^adjectives, adjs >= 0
        let found: [string, number] | undefined;
        for (const [noun, base] of Object.entries(SPL_NOUNS)) {
          if (Math.sign(base) !== Math.sign(v) || v === 0) continue;
          const ratio = Math.abs(v) / Math.abs(base);
          if (Number.isInteger(Math.log2(ratio)) && ratio >= 1)
            { found = [noun, Math.log2(ratio)]; break; }
        }
        if (!found) losses.t2("shakespeare/emit-value",
          `value ${v} is not exactly a noun/adjective phrase`);
        lines.push(`${chars.find((c) => c !== s.target.name) ?? "Romeo"}: You are ${"beautiful ".repeat(found?.[1] ?? 0)}${found?.[0] ?? "cat"}.`);
      } else if (s.kind === "expr" && s.expr.kind === "call" &&
          s.expr.args[0]?.kind === "call" &&
          s.expr.args[0].callee.kind === "name" &&
          s.expr.args[0].callee.name === "chr")
        lines.push(`${chars[0] ?? "Romeo"}: Speak your mind.`);
      else if (s.kind === "expr" && s.expr.kind === "call")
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
  (module0) => {
    const losses = new Losses(); const lines: string[] = [];
    const module = expandCompoundAssign(stubUnsupported(module0,
      "trumpscript", losses, { lambda: false, map: false,
        placeholder: { kind: "int", value: 0 } }), { all: true });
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

// Hardware presets: x86-64 + ARM64 asm, WebAssembly text (WAT), GLSL, HLSL,
// WGSL, CUDA, OpenCL C, Metal, Solidity, Move, Cairo, Verilog/SystemVerilog,
// VHDL, Chisel. One file, five front-ends over the shared IR:
//   C-family   GLSL/HLSL/CUDA/OpenCL/Metal/Solidity (type-first braces)
//   Rust-family WGSL/Move/Cairo (name: type braces)
//   ASM        x86-64 (Intel) + ARM64 (GNU), shared structuring lifter
//   WAT        s-expression stack machine -> expression reconstruction
//   HDL        Verilog/VHDL/Chisel, shared Pratt expression parser
//
// IR subset everywhere: fn/struct/const, arithmetic, if/while/for, calls,
// member/index, switch/match with literal arms (lowered to if/else;
// C-family fallthrough duplicated exactly, T1; constructor patterns T2),
// ternary (native ?: in C-family; WGSL select(false,true,cond) on emit;
// Move/Cairo have no ternary form -> named T2 on emit).
// Hardware semantics the IR cannot hold are NEVER silent:
//   T1 bridged+reported: integer/float width (IR has none), address spaces
//     (uniform/__global__/device/...), entry-point/launch attributes, stack
//     slots, ABI registers, clocking (always/process/Reg), nonblocking <=,
//     module-as-function, vector types + swizzles, mutable globals.
//   T2 refused: pointers dereferenced, texture/sample, barriers/sync,
//     discard, chain context (msg.sender, transfer), inline asm, syscalls,
//     linear-memory load/store, delays, submodule instantiation, wait.
// See .agents/PRD.md §6 for the per-language matrix and known gaps.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset, type Semantics } from "../preset";
import { exprStr, indent, stmtStr, type StmtOpts } from "../emit";

// ---------------------------------------------------------------- helpers

type Once = (tier: "T1" | "T2", construct: string, message: string) => void;
function makeOnce(losses: Losses): Once {
  const seen = new Set<string>();
  return (tier, construct, message) => {
    if (seen.has(construct)) return;
    seen.add(construct);
    losses.add(tier, construct, message);
  };
}

/** One switch/match arm; cond null = default/wildcard arm. */
type CaseArm = { cond: Expr | null; body: Stmt[] };
const eqCond = (scrut: Expr, label: Expr): Expr =>
  ({ kind: "binary", op: "==", left: scrut, right: label });
const orConds = (conds: Expr[]): Expr =>
  conds.reduce((a, b) => ({ kind: "binary", op: "||", left: a, right: b } as Expr));
function caseChain(arms: CaseArm[]): Stmt[] {
  const def = arms.find((a) => a.cond === null);
  const rest = arms.filter((a) => a.cond !== null);
  const build = (i: number): Stmt[] => {
    if (i >= rest.length) return def ? def.body : [];
    const els = build(i + 1);
    return [{ kind: "if", cond: rest[i]!.cond!, then: rest[i]!.body,
      else: els.length ? els : undefined }];
  };
  return build(0);
}
/** C fallthrough: arm body gains following arms until break-terminated. */
function fallthroughArms(arms: CaseArm[]): CaseArm[] {
  const stops = (body: Stmt[]) => {
    const last = body[body.length - 1];
    return last !== undefined && ["break", "return", "continue"].includes(last.kind);
  };
  return arms.map((arm, i) => {
    if (stops(arm.body)) return { ...arm, body: arm.body.filter((x) => x.kind !== "break") };
    const body = [...arm.body];
    for (let j = i + 1; j < arms.length; j++) {
      body.push(...arms[j]!.body.filter((x) => x.kind !== "break"));
      if (stops(arms[j]!.body)) break;
    }
    return { ...arm, body };
  });
}

/** Depth-first walk over IR-shaped objects (decls/stmts/exprs/types). */
function walk(node: unknown, fn: (o: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) { for (const n of node) walk(n, fn); return; }
  if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (typeof o.kind === "string") fn(o);
    for (const k of Object.keys(o)) if (k !== "span") walk(o[k], fn);
  }
}

const isFloatExpr = (e: Expr): boolean =>
  e.kind === "float" || (e.kind === "binary" && (isFloatExpr(e.left) || isFloatExpr(e.right))) ||
  (e.kind === "unary" && isFloatExpr(e.expr));

/** Clone an expr tree, rewriting nodes bottom-up. */
function mapExpr(e: Expr, fn: (e: Expr) => Expr): Expr {
  const m = (x: Expr) => mapExpr(x, fn);
  let out: Expr;
  switch (e.kind) {
    case "binary": out = { ...e, left: m(e.left), right: m(e.right) }; break;
    case "unary": out = { ...e, expr: m(e.expr) }; break;
    case "call": out = { ...e, callee: m(e.callee), args: e.args.map(m) }; break;
    case "member": out = { ...e, object: m(e.object) }; break;
    case "index": out = { ...e, object: m(e.object), index: m(e.index) }; break;
    case "array": out = { ...e, items: e.items.map(m) }; break;
    case "map": out = { ...e, entries: e.entries.map((en) => ({ key: m(en.key), value: m(en.value) })) }; break;
    case "interp": out = { ...e, parts: e.parts.map((p) => (typeof p === "string" ? p : m(p))) }; break;
    case "await": out = { ...e, expr: m(e.expr) }; break;
    case "ternary": out = { ...e, cond: m(e.cond), then: m(e.then), else: m(e.else) }; break;
    case "lambda": out = e; break;
    default: out = e;
  }
  return fn(out);
}

type Caps = {
  lang: string;               // construct prefix, e.g. "glsl"
  string?: boolean;           // string literals exist
  float?: boolean;            // float type exists
  map?: boolean;              // map literal/type exists
  widthNote?: string;         // T1 once when int/float types cross
  powCall?: boolean;          // ** bridged to pow()
  powOp?: boolean;            // ** is native power
};

/** Emit-side capability scan: everything the target cannot hold is T1/T2. */
function scanEmit(module: Module, caps: Caps, losses: Losses): void {
  const once = makeOnce(losses);
  let sawInt = false, sawFloat = false;
  walk(module, (o) => {
    switch (o.kind) {
      case "string": case "interp":
        if (!caps.string) once("T2", `${caps.lang}/string`, "no string type in target; literal cannot emit");
        break;
      case "float": sawFloat = true;
        if (!caps.float) once("T2", `${caps.lang}/float`, "no floating point in target; literal cannot emit");
        break;
      case "int": sawInt = true; break;
      case "null":
        once("T2", `${caps.lang}/null`, "no null value in target hardware language");
        break;
      case "map":
        if (!caps.map) once("T2", `${caps.lang}/map`, "no map literal in target");
        break;
      case "lambda":
        once("T2", `${caps.lang}/lambda`, "no closures in target hardware language");
        break;
      case "ternary":
        if (caps.lang === "move" || caps.lang === "cairo")
          once("T2", `${caps.lang}/ternary`,
            "no ternary operator in target; restructure as if/else");
        break;
      case "await":
        once("T2", `${caps.lang}/await`, "no async/await in target hardware language");
        break;
      case "native":
        if (o.lang !== caps.lang)
          once("T2", `native/${o.lang}`, `native ${o.lang} block cannot emit as ${caps.lang}`);
        else once("T1", `${caps.lang}/native-verbatim`, "native block emitted verbatim, not translated");
        break;
      case "member":
        if (/^[xyzw]{2,4}$/.test(o.name as string) || /^[rgba]{2,4}$/.test(o.name as string))
          once("T1", `${caps.lang}/swizzle`, "vector swizzle preserved as member access; lane semantics not in IR");
        break;
      case "binary": {
        const op = o.op as string;
        if (op === "**" && !caps.powOp)
          losses.add(caps.powCall ? "T1" : "T2", `${caps.lang}/pow`,
            caps.powCall ? "** bridged to pow() call" : "no power operator in target");
        if (op === "//") once("T1", `${caps.lang}/floor-div`, "// floor division emitted as truncating /");
        if (op === "===" || op === "!==") once("T1", `${caps.lang}/strict-eq`, `${op} emitted as ${op.slice(0, 2)}`);
        break;
      }
      case "fn":
        if (o.async) once("T2", `${caps.lang}/async-fn`, "async function has no hardware equivalent");
        break;
    }
    if (o.kind === "int" || o.kind === "float") { /* type nodes share kind names */ }
  });
  // width: IR int/float carry no width; every hardware target picks one.
  let typed = false;
  walk(module, (o) => { if (o.kind === "int" || o.kind === "float") typed = true; });
  if ((typed || sawInt || sawFloat) && caps.widthNote)
    once("T1", `${caps.lang}/int-width`, caps.widthNote);
}

/** ** -> pow() and // -> / etc. for brace-family emitters (losses pre-scanned). */
function braceExpr(e: Expr, caps: Caps): Expr {
  return mapExpr(e, (x) => {
    if (x.kind === "ternary") {
      // WGSL select(falseVal, trueVal, cond); Move/Cairo: no form (T2 in
      // scanEmit) — placeholder call, never a bare ?: they cannot parse.
      if (caps.lang === "wgsl")
        return { kind: "call", callee: { kind: "name", name: "select" },
          args: [x.else, x.then, x.cond] };
      if (caps.lang === "move" || caps.lang === "cairo")
        return { kind: "call", callee: { kind: "name", name: "slopTernary" },
          args: [x.cond, x.then, x.else] };
      return x;
    }
    if (x.kind !== "binary") return x;
    if (x.op === "**" && caps.powCall && !caps.powOp)
      return { kind: "call", callee: { kind: "name", name: "pow" }, args: [x.left, x.right] };
    if (x.op === "//") return { ...x, op: "/" };
    if (x.op === "===") return { ...x, op: "==" };
    if (x.op === "!==") return { ...x, op: "!=" };
    return x;
  });
}

const SEM = {
  asm: { intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "manual" },
  shader: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "bytes", async: "none", memory: "manual" },
  gpuC: { intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "manual" },
  chain: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "manual" },
  hdl: { intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "manual" },
} satisfies Record<string, Semantics>;
// NB: semantics enum has no "no null / no string" value. Shader/HDL presets
// declare null/bytes as nearest and T2 any actual null/string in the IR on
// emit (scanEmit) — the delta report may overstate, never understate.

// ============================================================ C-family ====
// GLSL, HLSL, CUDA, OpenCL C, Metal, Solidity: type-first brace languages.

type Scan = [RegExp, "T1" | "T2", string, string];
type CFam = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  /** source type word -> IR type; widthWords also raise T1 once */
  types: Record<string, Type>;
  widthWords?: Set<string>;
  vectorWords?: Set<string>;
  qualifiers: Set<string>;
  scans: Scan[];
  caps: Caps;
  emitTypes: { int: string; float: string; bool: string; void: string; string: string; any: string };
  arrayOf: (of: string) => string;
  header?: string;
  wrapEmit?: (body: string) => string;       // Solidity contract wrapper
  constEmit: (name: string, type: string, value: string) => string;
  fnPrefix?: string;                          // e.g. "" (entry attrs not synthesized)
  solidity?: boolean;
  includeStyle?: "hash" | "solidity" | "none";
};

const INT_WORDS = ["int", "uint", "i32", "u32", "int32_t", "uint32_t", "int64_t", "uint64_t",
  "short", "ushort", "long", "ulong", "char", "uchar", "byte", "int8_t", "uint8_t",
  "int16_t", "uint16_t", "size_t", "ptrdiff_t"];
const FLOAT_WORDS = ["float", "double", "half", "f32", "f64"];
const VEC_WORDS = ["vec2", "vec3", "vec4", "ivec2", "ivec3", "ivec4", "uvec2", "uvec3", "uvec4",
  "bvec2", "bvec3", "bvec4", "float2", "float3", "float4", "int2", "int3", "int4",
  "uint2", "uint3", "uint4", "double2", "double3", "double4", "half2", "half3", "half4",
  "mat2", "mat3", "mat4", "float2x2", "float3x3", "float4x4", "bool2", "bool3", "bool4"];

function cTypeTable(extra: Record<string, Type> = {}): Record<string, Type> {
  const t: Record<string, Type> = { void: T.void, bool: T.bool, ...extra };
  for (const w of INT_WORDS) t[w] = T.int;
  for (const w of FLOAT_WORDS) t[w] = T.float;
  for (const w of VEC_WORDS) t[w] = T.named(w);
  return t;
}

function liftC(source: string, cfg: CFam): { module: Module; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  let src = source;
  // preprocessor / pragma lines: reported, then stripped for the parser
  if (/SPDX-License-Identifier/.test(src)) {
    once("T1", `${cfg.caps.lang}/spdx`, "SPDX license comment dropped (re-emitted by Solidity preset)");
    src = src.replace(/^.*SPDX-License-Identifier.*$/gm, "");
  }
  if (/^\s*pragma\b/m.test(src)) {
    once("T1", `${cfg.caps.lang}/pragma`, "pragma lines dropped; compiler version/ABI pragma not modelled");
    src = src.replace(/^\s*pragma\b.*$/gm, "");
  }
  if (/^\s*#/m.test(src)) {
    once("T1", `${cfg.caps.lang}/preprocessor`, "#version/#include/#pragma lines dropped; not modelled in IR");
    src = src.replace(/^\s*#.*$/gm, "");
  }
  if (/<<</.test(src)) {
    once("T2", "cuda/launch-config", "<<<grid, block>>> kernel launch has no IR equivalent");
    src = src.replace(/<<<[^>]*>>>/g, "");
  }
  for (const [re, tier, construct, msg] of cfg.scans)
    if (re.test(src)) once(tier, construct, msg);

  const p = new Parser(lex(src), cfg.caps.lang);
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };
  p.primaryHook = (pp) => {
    const t = pp.peek();
    // pointer deref / address-of: memory semantics the IR does not hold
    if (t.value === "*" || t.value === "&") {
      pp.next();
      const inner = pp.parseUnary();
      once("T2", `${cfg.caps.lang}/pointer`, `${t.value === "*" ? "dereference" : "address-of"} has no IR equivalent (aliasing/memory model)`);
      return { kind: "call", callee: { kind: "name", name: t.value === "*" ? "deref" : "addr" }, args: [inner] };
    }
    // C cast: (type)expr / (type*)expr -> expr, bridged
    if (t.value === "(") {
      const w = pp.peek(1);
      const isType = w.kind === "ident" && (w.value in cfg.types || /^[A-Z]/.test(w.value) ||
        cfg.qualifiers.has(w.value));
      if (isType) {
        let k = 2;
        while (["*", "&"].includes(pp.peek(k).value) || pp.peek(k).value in cfg.types) k++;
        if (pp.peek(k).value === ")") {
          for (let i = 0; i <= k; i++) pp.next();
          once("T1", `${cfg.caps.lang}/cast`, "C-style cast dropped; target type width not in IR");
          return pp.parseUnary();
        }
      }
    }
    if (t.value === "sizeof") {
      pp.next();
      once("T1", `${cfg.caps.lang}/sizeof`, "sizeof preserved as call; layout not in IR");
      return { kind: "call", callee: { kind: "name", name: "sizeof" }, args: [pp.parseUnary()] };
    }
    if (t.value === "new" || t.value === "delete") {
      pp.next();
      once("T2", `${cfg.caps.lang}/${t.value}`, `${t.value} (manual allocation) has no IR equivalent`);
      return { kind: "call", callee: { kind: "name", name: t.value }, args: [pp.parseUnary()] };
    }
    return null;
  };

  const parseExprC = (): Expr => {
    const e = p.parseExpr();
    if (p.match("?")) {
      const a = parseExprC(); p.expect(":"); const b = parseExprC();
      return { kind: "ternary", cond: e, then: a, else: b };
    }
    return e;
  };

  /** Skip attributes/qualifiers; returns qualifier words seen. */
  const skipQuals = (): string[] => {
    const seen: string[] = [];
    for (;;) {
      const t = p.peek();
      if (t.value === "[[" ) { // not lexed as one token; handled below
        break;
      }
      if (t.value === "[" && p.peek(1).value === "[") { // Metal [[buffer(0)]]
        let depth = 0;
        do { const v = p.next().value; if (v === "[") depth++; if (v === "]") depth--; } while (depth > 0 && !p.eof());
        once("T1", `${cfg.caps.lang}/attribute`, "[[...]] attribute dropped (binding/entry semantics not in IR)");
        continue;
      }
      if (t.kind === "ident" && cfg.qualifiers.has(t.value)) {
        seen.push(t.value); p.next();
        if (p.is("(")) { // layout(...), __launch_bounds__(...), register(...)
          let depth = 0;
          do { const v = p.next().value; if (v === "(") depth++; if (v === ")") depth--; } while (depth > 0 && !p.eof());
        }
        continue;
      }
      break;
    }
    if (seen.length)
      once("T1", `${cfg.caps.lang}/qualifiers`,
        `qualifiers dropped (${[...new Set(seen)].join(", ")}): address-space/visibility/entry semantics not in IR`);
    return seen;
  };

  /** Parse a type from head words (type words only, name already split off). */
  const typeFromWords = (words: string[]): Type => {
    const w = words.filter((x) => !cfg.qualifiers.has(x) && x !== "signed" && x !== "unsigned");
    if (words.includes("unsigned") || words.some((x) => /^u(int|long|short|char)/.test(x)))
      once("T1", `${cfg.caps.lang}/unsigned`, "unsigned integer lifted as IR int; wrap point differs");
    if (!w.length) return T.any;
    const head = w[w.length - 1]!;
    if (cfg.widthWords?.has(head) || /^(u?int\d+|u?int(8|16|32|64)_t|half|double|long|short|char)$/.test(head))
      once("T1", `${cfg.caps.lang}/int-width`, `${head} width not in IR int/float`);
    if (cfg.vectorWords?.has(head) || VEC_WORDS.includes(head))
      once("T1", `${cfg.caps.lang}/vector-type`, `${head} lifted as named type; lane semantics not in IR`);
    if (head === "mapping" || words.includes("__mapping__")) return T.map(T.any, T.any);
    if (head === "function") return T.void;
    return cfg.types[head] ?? T.named(head);
  };

  /** Collect ident/* /&/<...> head until a delimiter; last ident = name. */
  const collectHead = (): { words: string[]; pointer: boolean } => {
    const words: string[] = [];
    let pointer = false;
    for (;;) {
      const t = p.peek();
      if (t.kind === "ident") { words.push(t.value); p.next(); continue; }
      if (t.value === "*" || t.value === "&") {
        pointer = true; p.next();
        once("T1", `${cfg.caps.lang}/pointer-type`, "pointer/reference type lifted as pointee type; aliasing not in IR");
        continue;
      }
      if (t.value === "(" && words[words.length - 1] === "mapping") {
        let depth = 0;
        do { const v = p.next().value; if (v === "(") depth++; if (v === ")") depth--; }
        while (depth > 0 && !p.eof());
        words.push("__mapping__");
        continue;
      }
      if (t.value === "<") { // template/generic args: texture2d<float>, vector<u64>
        let depth = 0; const inner: string[] = [];
        do { const v = p.next().value; if (v === "<") depth++; else if (v === ">") depth--; else inner.push(v); }
        while (depth > 0 && !p.eof());
        once("T1", `${cfg.caps.lang}/generic-type`, `generic type arguments <${inner.join(" ")}> not in IR`);
        continue;
      }
      if (t.value === "[" && p.peek(1).kind === "num" && p.peek(2).value === "]" &&
          words.length && p.peek(3).kind === "ident") {
        // GLSL float[4] x  (array type before name)
        p.next(); p.next(); p.next();
        once("T1", `${cfg.caps.lang}/fixed-array`, "fixed-size array lifted as IR array; length not in IR");
        words.push("__array__");
        continue;
      }
      break;
    }
    return { words, pointer };
  };

  const skipBalanced = (open: string, close: string): string => {
    let depth = 0; const parts: string[] = [];
    do { const v = p.next().value; if (v === open) depth++; if (v === close) depth--; parts.push(v); }
    while (depth > 0 && !p.eof());
    return parts.join(" ");
  };
  const skipToSemi = (): string => {
    const parts: string[] = [];
    while (!p.eof() && !p.is(";") && !p.is("}")) parts.push(p.next().value);
    p.match(";");
    return parts.join(" ");
  };

  function parseParams(): Param[] {
    p.expect("(");
    const params: Param[] = [];
    if (p.match(")")) return params;
    if (p.is("void") && p.peek(1).value === ")") { p.next(); p.next(); return params; }
    do {
      skipQuals();
      const { words } = collectHead();
      let name = words.pop() ?? "_";
      if (!words.length && name in cfg.types) { words.push(name); name = `arg${params.length}`; }
      if (p.is("[") && p.peek(1).value !== "[") { p.next(); while (!p.is("]") && !p.eof()) p.next(); p.expect("]"); words.push("__array__"); }
      let type = typeFromWords(words);
      if (words.includes("__array__")) type = T.array(type);
      const def = p.match("=") ? parseExprC() : undefined;
      if (p.match(":")) { // HLSL semantic : SV_Position
        const sem = p.ident();
        once("T1", "hlsl/semantic", `semantic : ${sem} dropped; stage I/O binding not in IR`);
      }
      skipQuals();
      params.push({ name, type, default: def });
    } while (p.match(","));
    p.expect(")");
    return params;
  }

  function parseBlock(): Stmt[] {
    p.expect("{");
    const body: Stmt[] = [];
    while (!p.is("}") && !p.eof()) body.push(...parseStmt());
    p.expect("}");
    return body;
  }

  function exprToStmt(e: Expr): Stmt {
    if (e.kind === "binary" && ["+=", "-=", "*=", "/=", "%="].includes(e.op))
      return { kind: "assign", target: e.left, op: e.op, value: e.right };
    return { kind: "expr", expr: e };
  }

  function parseStmt(): Stmt[] {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
    if (p.match(";")) return [];
    if (p.is("{")) return parseBlock();
    if (t.value === "if") {
      p.next(); p.expect("("); const cond = parseExprC(); p.expect(")");
      const then = parseStmt();
      const els = p.match("else") ? parseStmt() : undefined;
      return [{ kind: "if", cond, then, else: els }];
    }
    if (t.value === "while") {
      p.next(); p.expect("("); const cond = parseExprC(); p.expect(")");
      return [{ kind: "while", cond, body: parseStmt() }];
    }
    if (t.value === "do") {
      p.next(); const body = parseStmt();
      p.expect("while"); p.expect("("); const cond = parseExprC(); p.expect(")"); p.match(";");
      once("T1", `${cfg.caps.lang}/do-while`, "do-while bridged: body duplicated before while");
      return [...body, { kind: "while", cond, body }];
    }
    if (t.value === "for") {
      p.next(); p.expect("(");
      let init: Stmt | undefined;
      if (!p.is(";")) init = parseSimple(true);
      p.match(";");
      const cond = p.is(";") ? undefined : parseExprC();
      p.match(";");
      let step: Stmt | undefined;
      if (!p.is(")")) step = exprToStmt(parseExprC());
      p.expect(")");
      return [{ kind: "forC", init, cond, step, body: parseStmt() }];
    }
    if (t.value === "return") {
      p.next();
      const v = p.is(";") || p.is("}") ? undefined : parseExprC();
      p.match(";");
      return [{ kind: "return", value: v }];
    }
    if (t.value === "break" || t.value === "continue") {
      p.next(); p.match(";");
      return [{ kind: t.value as "break" }];
    }
    if (t.value === "switch") {
      p.next(); p.expect("(");
      const scrut = parseExprC(); p.expect(")");
      p.expect("{");
      const arms: CaseArm[] = [];
      let pending: Expr[] = [];
      let pendingDefault = false;
      while (!p.is("}") && !p.eof()) {
        if (p.match(";")) continue;
        if (p.is("case") || p.is("default")) {
          if (p.match("default")) { p.expect(":"); pendingDefault = true; }
          else {
            p.next();
            pending.push(eqCond(scrut, parseExprC()));
            p.expect(":");
          }
          if (p.is("case") || p.is("default") || p.is("}")) continue;
          const body: Stmt[] = [];
          while (!p.is("case") && !p.is("default") && !p.is("}") && !p.eof())
            body.push(...parseStmt());
          arms.push({ cond: pendingDefault ? null : orConds(pending), body });
          pending = []; pendingDefault = false;
          continue;
        }
        // statement before first label: dead in C-family; keep, named T1
        once("T1", `${cfg.caps.lang}/switch-prelude`,
          "statements before first case label kept before the chain");
        arms.unshift({ cond: { kind: "bool", value: true }, body: parseStmt() });
      }
      if (pending.length || pendingDefault)
        arms.push({ cond: pendingDefault ? null : orConds(pending), body: [] });
      p.expect("}");
      once("T1", `${cfg.caps.lang}/switch`,
        "switch lowered to if/else chain; fallthrough duplicated");
      return caseChain(fallthroughArms(arms));
    }
    if (t.value === "try") {
      // Solidity try/catch over external calls: chain semantics, T2.
      p.next();
      const parts: string[] = [];
      while (!p.is("{") && !p.eof()) parts.push(p.next().value);
      if (p.is("{")) parts.push(skipBalanced("{", "}"));
      while (p.is("catch")) {
        p.next();
        if (p.peek().kind === "ident") parts.push(p.next().value);
        if (p.is("(")) parts.push(skipBalanced("(", ")"));
        if (p.is("{")) parts.push(skipBalanced("{", "}"));
      }
      once("T2", `${cfg.caps.lang}/try`,
        "try/catch (external-call rollback semantics) has no IR equivalent");
      return [{ kind: "native", source: `try ${parts.join(" ")}`, lang: cfg.caps.lang }];
    }
    if (t.value === "discard") {
      p.next(); p.match(";");
      once("T2", "glsl/discard", "discard kills the fragment; no IR equivalent");
      return [{ kind: "native", source: "discard;", lang: cfg.caps.lang }];
    }
    if (t.value === "emit") { // Solidity event emission
      p.next(); const raw = skipToSemi();
      once("T2", "solidity/emit", "event emission (log/ABI surface) has no IR equivalent");
      return [{ kind: "native", source: `emit ${raw};`, lang: cfg.caps.lang }];
    }
    if (t.value === "revert") {
      p.next(); const raw = skipToSemi();
      once("T2", "solidity/revert", "revert rolls back chain state; no IR equivalent");
      return [{ kind: "native", source: `revert ${raw};`, lang: cfg.caps.lang }];
    }
    if (t.value === "unchecked" && p.peek(1).value === "{") {
      p.next();
      once("T1", "solidity/unchecked", "unchecked block: overflow checks off inside, not modelled in IR");
      return parseBlock();
    }
    if (t.value === "assembly") {
      p.next(); const raw = p.is("{") ? skipBalanced("{", "}") : skipToSemi();
      once("T2", "solidity/inline-assembly", "inline Yul assembly has no IR equivalent");
      return [{ kind: "native", source: `assembly ${raw}`, lang: cfg.caps.lang }];
    }
    const s = parseSimple(false);
    p.match(";");
    return s ? [s] : [];
  }

  /** Declaration-or-expression statement (no trailing semi consumed). */
  function parseSimple(inFor: boolean): Stmt | undefined {
    const save = p.pos;
    const quals = skipQuals();
    // lookahead: type words + name followed by = ; , [ ( => declaration
    let k = p.pos;
    const headWords: string[] = [];
    while (p.toks[k]?.kind === "ident" || ["*", "&"].includes(p.toks[k]?.value ?? "")) {
      if (p.toks[k]!.kind === "ident") headWords.push(p.toks[k]!.value);
      k++;
    }
    const after = p.toks[k]?.value;
    const looksDecl = headWords.length >= 2 &&
      (headWords.some((w) => w in cfg.types) || cfg.qualifiers.has(headWords[0]!) || /^[A-Z]/.test(headWords[0]!)) &&
      ["=", ";", ",", "[", "(", ":"].includes(after ?? "") && after !== "(";
    if (looksDecl) {
      const { words } = collectHead();
      const name = words.pop()!;
      let type = typeFromWords(words);
      if (p.match("[")) {
        while (!p.is("]") && !p.eof()) p.next(); p.expect("]");
        once("T1", `${cfg.caps.lang}/fixed-array`, "fixed-size array lifted as IR array; length not in IR");
        type = T.array(type);
      }
      let init: Expr | undefined;
      if (p.match("=")) init = parseExprC();
      else if (p.is("(")) { // constructor-style init: vec3 p(1.0);
        init = parseExprC();
        once("T1", `${cfg.caps.lang}/ctor-init`, "constructor-style initializer bridged to call");
      }
      if (p.is(",")) { // extra declarators: keep first, report rest
        once("T1", `${cfg.caps.lang}/multi-declarator`, "additional declarators in one declaration dropped from IR");
        while (p.match(",")) { collectHead(); if (p.match("=")) parseExprC(); }
      }
      void quals; void inFor;
      return { kind: "let", name, type, mutable: !quals.includes("const"), init };
    }
    p.pos = save;
    const e = parseExprC();
    if (["=", "+=", "-=", "*=", "/=", "%="].includes(p.peek().value)) {
      const op = p.next().value;
      return { kind: "assign", target: e, op, value: parseExprC() };
    }
    return exprToStmt(e);
  }

  function parseDecls(top: boolean): Decl[] {
    const decls: Decl[] = [];
    while (!p.eof() && !(top && p.is("}"))) {
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (p.match(";")) continue;
      if (t.value === "precision") { p.next(); skipToSemi(); once("T1", "glsl/precision", "precision statement dropped"); continue; }
      if (t.value === "using") { p.next(); skipToSemi(); once("T1", `${cfg.caps.lang}/using`, "using directive dropped"); continue; }
      if (t.value === "import") {
        p.next();
        const s = p.peek();
        const source = s.kind === "str" ? (p.next(), s.value) : skipToSemi();
        if (s.kind === "str") skipToSemi();
        decls.push({ kind: "import", source });
        continue;
      }
      if (t.value === "template") {
        p.next(); if (p.is("<")) skipBalanced("<", ">");
        const raw = skipToSemi();
        once("T2", `${cfg.caps.lang}/template`, "template declaration not lifted");
        decls.push({ kind: "native", source: `template ${raw}`, lang: cfg.caps.lang });
        continue;
      }
      if (["contract", "library", "interface", "abstract"].includes(t.value) && cfg.solidity) {
        let kw = t.value;
        if (kw === "abstract") { p.next(); kw = p.next().value; } else p.next();
        const name = p.ident();
        while (!p.is("{") && !p.eof()) p.next(); // inheritance list
        if (kw === "interface") {
          const raw = skipBalanced("{", "}");
          once("T2", "solidity/interface", "interface (external ABI surface) not lifted");
          decls.push({ kind: "native", source: `interface ${name} ${raw}`, lang: cfg.caps.lang });
          continue;
        }
        once("T1", "solidity/contract", `${kw} ${name} flattened; storage layout/ABI not in IR`);
        p.expect("{");
        decls.push(...parseDecls(true));
        p.expect("}");
        continue;
      }
      if (["cbuffer", "tbuffer"].includes(t.value)) {
        p.next(); const name = p.ident();
        if (p.match(":")) { p.ident(); if (p.is("(")) skipBalanced("(", ")"); }
        p.expect("{");
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("}") && !p.eof()) {
          skipQuals();
          const { words } = collectHead();
          const fname = words.pop() ?? "_";
          fields.push({ name: fname, type: typeFromWords(words) });
          if (p.match("[")) { while (!p.is("]") && !p.eof()) p.next(); p.expect("]"); }
          p.match(";");
        }
        p.expect("}"); p.match(";");
        once("T1", "hlsl/cbuffer", "constant buffer lifted as struct; binding/layout not in IR");
        decls.push({ kind: "struct", name, fields, exported: true });
        continue;
      }
      if (["event", "error", "modifier"].includes(t.value) && cfg.solidity) {
        const kw = p.next().value; const name = p.ident();
        let raw = "";
        if (p.is("(")) raw = skipBalanced("(", ")");
        if (p.is("{")) raw += skipBalanced("{", "}"); else p.match(";");
        once("T2", `solidity/${kw}`, `${kw} ${name} (ABI/control surface) not lifted`);
        decls.push({ kind: "native", source: `${kw} ${name}${raw}`, lang: cfg.caps.lang });
        continue;
      }
      if (t.value === "struct" || t.value === "class" || t.value === "union") {
        p.next(); const name = p.ident();
        if (p.match(":")) { while (!p.is("{") && !p.eof()) p.next(); once("T1", `${cfg.caps.lang}/inheritance`, "base class dropped"); }
        p.expect("{");
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("}") && !p.eof()) {
          if (p.peek().kind === "comment") { p.next(); continue; }
          if (p.is("public") || p.is("private") || p.is("protected")) { p.next(); p.match(":"); continue; }
          skipQuals();
          const { words } = collectHead();
          if (p.is("(")) { // method inside struct: skip, reported
            skipBalanced("(", ")");
            if (p.is("{")) skipBalanced("{", "}"); else p.match(";");
            once("T1", `${cfg.caps.lang}/struct-method`, "method inside struct dropped from IR struct");
            continue;
          }
          const fname = words.pop() ?? "_";
          let ftype = typeFromWords(words);
          if (p.match("[")) { while (!p.is("]") && !p.eof()) p.next(); p.expect("]"); ftype = T.array(ftype); }
          if (p.match(":")) { p.ident(); once("T1", "hlsl/semantic", "field semantic dropped"); }
          if (p.match("=")) parseExprC();
          p.match(";");
          fields.push({ name: fname, type: ftype });
        }
        p.expect("}"); p.match(";");
        decls.push({ kind: "struct", name, fields, exported: true });
        continue;
      }
      if (t.value === "enum") {
        p.next(); if (p.is("class")) p.next();
        const name = p.ident();
        if (p.match(":")) { while (!p.is("{") && !p.eof()) p.next(); }
        p.expect("{");
        const variants: string[] = [];
        while (!p.is("}") && !p.eof()) {
          if (p.peek().kind === "ident") variants.push(p.ident());
          if (p.match("=")) parseExprC();
          p.match(",");
        }
        p.expect("}"); p.match(";");
        decls.push({ kind: "enum", name, variants, exported: true });
        continue;
      }
      if (t.value === "typedef") {
        p.next(); const { words } = collectHead(); const name = words.pop() ?? "_";
        p.match(";");
        decls.push({ kind: "alias", name, type: typeFromWords(words) });
        continue;
      }
      // function or global variable
      const quals = skipQuals();
      if (p.eof() || p.is("}")) break;
      if (p.is("constructor") && cfg.solidity) {
        p.next(); const params = parseParams(); skipQuals();
        const body = p.is("{") ? parseBlock() : (p.match(";"), []);
        once("T1", "solidity/constructor", "constructor lifted as fn constructor; deployment semantics not in IR");
        decls.push({ kind: "fn", name: "constructor", params, ret: T.void, body, exported: true });
        continue;
      }
      const { words } = collectHead();
      if (!words.length) { // stray token: report, never silent
        const bad = p.next();
        once("T2", `${cfg.caps.lang}/parse`, `unrecognised top-level token "${bad.value}" line ${bad.span.line}`);
        continue;
      }
      const name = words.pop()!;
      if (p.is("(")) {
        const params = parseParams();
        let ret = words.length ? typeFromWords(words) : T.void;
        // trailing: qualifiers, : semantic, returns (...)
        for (;;) {
          skipQuals();
          if (p.match(":")) { p.ident(); once("T1", "hlsl/semantic", "return semantic dropped"); continue; }
          if (p.is("returns")) {
            p.next(); const rp = parseParams();
            ret = rp[0]?.type ?? T.void;
            if (rp.length > 1) once("T1", "solidity/multi-return", "multiple return values: only first in IR");
            continue;
          }
          break;
        }
        let body: Stmt[] = [];
        if (p.is("{")) body = parseBlock();
        else { p.match(";"); once("T1", `${cfg.caps.lang}/prototype`, `declaration of ${name} without body lifted as empty fn`); }
        decls.push({ kind: "fn", name, params, ret, body, exported: true });
        continue;
      }
      // global variable / constant (possibly several declarators)
      let type = typeFromWords(words);
      let curName = name;
      for (;;) {
        let curType = type;
        if (p.match("[")) {
          while (!p.is("]") && !p.eof()) p.next(); p.expect("]");
          once("T1", `${cfg.caps.lang}/fixed-array`, "fixed-size array lifted as IR array; length not in IR");
          curType = T.array(curType);
        }
        if (p.match(":")) { p.ident(); once("T1", "hlsl/semantic", "global semantic dropped"); }
        const init = p.match("=") ? parseExprC() : undefined;
        const isConst = quals.includes("const") || quals.includes("constant") || /^[A-Z][A-Z0-9_]*$/.test(curName);
        if (!isConst)
          once("T1", `${cfg.caps.lang}/mutable-global`, `mutable global ${curName} lifted as const; writes/storage not modelled`);
        decls.push({
          kind: "const", name: curName, type: curType,
          value: init ?? { kind: "int", value: 0 }, exported: true,
        });
        if (p.match(",")) { const h = collectHead(); curName = h.words.pop() ?? "_"; continue; }
        break;
      }
      p.match(";");
    }
    return decls;
  }

  const decls = parseDecls(false);
  return { module: { decls }, losses };
}

function emitC(module: Module, cfg: CFam): { code: string; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  scanEmit(module, cfg.caps, losses);
  const ty = (t?: Type): string => {
    if (!t) return cfg.emitTypes.any;
    switch (t.kind) {
      case "int": return cfg.emitTypes.int;
      case "float": return cfg.emitTypes.float;
      case "bool": return cfg.emitTypes.bool;
      case "string": return cfg.emitTypes.string;
      case "void": return cfg.emitTypes.void;
      case "any": return cfg.emitTypes.any;
      case "array": return cfg.arrayOf(ty(t.of));
      case "map":
        if (cfg.solidity) return `mapping(${ty(t.key)} => ${ty(t.value)})`;
        once("T2", `${cfg.caps.lang}/map-type`, "map type has no target equivalent");
        return cfg.emitTypes.any;
      case "option":
        once("T1", `${cfg.caps.lang}/option`, "option emitted as plain value; absence not modelled");
        return ty(t.of);
      case "named": return t.name;
      case "fn":
        once("T2", `${cfg.caps.lang}/fn-type`, "function type has no target equivalent");
        return cfg.emitTypes.any;
    }
  };
  // untyped let: infer from the initializer instead of the any/float
  // default (OpenCL `float total = 0` for an integer accumulator)
  const inferTy = (e?: Expr): string => {
    if (!e) return cfg.emitTypes.any;
    switch (e.kind) {
      case "int": return cfg.emitTypes.int;
      case "float": return cfg.emitTypes.float;
      case "bool": return cfg.emitTypes.bool;
      case "string": case "interp": return cfg.emitTypes.string;
      case "binary":
        if (["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(e.op))
          return cfg.emitTypes.bool;
        return inferTy(e.left) === cfg.emitTypes.float ||
          inferTy(e.right) === cfg.emitTypes.float
          ? cfg.emitTypes.float : inferTy(e.left);
      case "unary": return e.op === "!" ? cfg.emitTypes.bool : inferTy(e.expr);
      case "call": {
        if (e.callee.kind !== "name") return cfg.emitTypes.any;
        const fn = module.decls.find((d) => d.kind === "fn" && d.name === e.callee.name);
        return fn && fn.kind === "fn" && fn.ret ? ty(fn.ret) : cfg.emitTypes.int;
      }
      default: return cfg.emitTypes.any;
    }
  };
  const expr = (e: Expr): string => exprStr(mapExpr(braceExpr(e, cfg.caps), (x) => {
    // OpenCL/CUDA device printf is the print equivalent; bare print()
    // is undeclared there. Format from the argument shape.
    if ((cfg.caps.lang === "opencl" || cfg.caps.lang === "cuda") &&
        x.kind === "call" && x.callee.kind === "name" && x.callee.name === "print") {
      once("T1", `${cfg.caps.lang}/print`, "print lowered to device printf");
      const fmt = x.args.map((a) =>
        inferTy(a) === cfg.emitTypes.float ? "%f" :
        inferTy(a) === cfg.emitTypes.string ? "%s" : "%d").join(" ") + "\n";
      return { kind: "call", callee: { kind: "name", name: "printf" },
        args: [{ kind: "string", value: fmt }, ...x.args] };
    }
    return x;
  }), {
    op: {}, calls: {}, nullLit: "0", trueLit: "true", falseLit: "false",
    interp: (parts, self) => parts.map((x) => typeof x === "string" ? JSON.stringify(x) : self(x)).join(" + "),
    mapLit: (es, self) => `{${es.map(({ key, value }) => `${self(key)}: ${self(value)}`).join(", ")}}`,
    lambda: () => "0",
  });
  const stmtOpts: StmtOpts = {
    expr, type: ty, semi: ";",
    letDecl: (s) => `${s.type ? ty(s.type) : inferTy(s.init)} ${s.name}${s.init ? ` = ${expr(s.init)}` : ""};`,
    ifStmt: (c, t, e) => `if (${c}) {\n${indent(t)}\n}${e ? ` else {\n${indent(e)}\n}` : ""}`,
    whileStmt: (c, b) => `while (${c}) {\n${indent(b)}\n}`,
    forRange: (s, b) =>
      `for (${cfg.emitTypes.int} ${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++) {\n${indent(b)}\n}`,
    forEach: (s) => {
      once("T2", `${cfg.caps.lang}/for-each`, "for-each over unknown-length iterable cannot emit");
      return `// slop T2 for-each ${s.name}`;
    },
    comment: (t) => `// ${t}`,
  };
  const body = (ss: Stmt[]) => ss.map((s) => stmtStr(s, stmtOpts)).join("\n");
  const out: string[] = [];
  if (cfg.header) out.push(cfg.header);
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        if (cfg.includeStyle === "solidity") out.push(`import "${d.source}";`);
        else if (cfg.includeStyle === "hash") { once("T1", `${cfg.caps.lang}/import`, "import emitted as #include"); out.push(`#include "${d.source}"`); }
        else { once("T2", `${cfg.caps.lang}/import`, "no import/include mechanism in target"); out.push(`// slop T2 import ${d.source}`); }
        break;
      case "fn": {
        // OpenCL forbids a function named main; top-level code becomes a
        // kernel the host launches
        const name = d.name === "_main"
          ? (cfg.caps.lang === "opencl" ? "slop_main" : "main") : d.name;
        if (d.name === "_main") once("T1", `${cfg.caps.lang}/entry-point`, "top-level statements emitted as main(); entry/stage semantics not synthesized");
        const params = d.params.map((pp) => `${ty(pp.type)} ${pp.name}${pp.default ? ` = ${expr(pp.default)}` : ""}`).join(", ");
        const ret = d.name === "_main" ? cfg.emitTypes.void : ty(d.ret);
        if (cfg.solidity && name === "constructor")
          out.push(`constructor(${params}) {\n${indent(body(d.body))}\n}`);
        else if (cfg.solidity)
          out.push(`function ${name}(${params}) public${ret !== "void" ? ` returns (${ret})` : ""} {\n${indent(body(d.body))}\n}`);
        else
          out.push(`${cfg.caps.lang === "opencl" && d.name === "_main" ? "__kernel " : cfg.fnPrefix ?? ""}${ret} ${name}(${params}) {\n${indent(body(d.body))}\n}`);
        break;
      }
      case "struct":
        out.push(`struct ${d.name} {\n${d.fields.map((f) => `  ${ty(f.type)} ${f.name};`).join("\n")}\n};`);
        break;
      case "enum":
        if (cfg.solidity) out.push(`enum ${d.name} { ${d.variants.join(", ")} }`);
        else {
          once("T1", `${cfg.caps.lang}/enum`, "enum emitted as integer constants");
          out.push(d.variants.map((v, i) => cfg.constEmit(v, cfg.emitTypes.int, String(i))).join("\n"));
        }
        break;
      case "const":
        if (cfg.solidity && d.type?.kind === "map") {
          once("T1", "solidity/mapping", "mapping emitted as state variable; initializer dropped");
          out.push(`${ty(d.type)} public ${d.name};`);
        } else out.push(cfg.constEmit(d.name, ty(d.type), expr(d.value)));
        break;
      case "alias": out.push(`typedef ${ty(d.type)} ${d.name};`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "native":
        if (d.lang === cfg.caps.lang) out.push(d.source);
        else out.push(`// slop T2 native ${d.lang}: ${d.source}`);
        break;
    }
  }
  let code = out.join("\n\n") + "\n";
  if (cfg.wrapEmit) code = cfg.wrapEmit(code);
  return { code, losses };
}

function cPreset(cfg: CFam) {
  return definePreset({
    schema: "slop.preset/1", id: cfg.id, name: cfg.name, extensions: cfg.extensions,
    semantics: cfg.semantics,
    lift: (s) => liftC(s, cfg),
    emit: (m) => emitC(m, cfg),
  });
}

const QUALS_BASE = ["const", "static", "inline", "extern", "volatile", "register", "restrict",
  "mutable", "virtual", "override", "final", "public", "private", "protected", "internal",
  "pure", "view", "payable", "memory", "storage", "calldata", "immutable", "constant",
  "override", "indexed", "anonymous", "transient"];

export const glsl = cPreset({
  id: "lang/glsl", name: "GLSL", extensions: ["glsl", "vert", "frag", "comp"],
  semantics: SEM.shader,
  types: cTypeTable({ sampler2D: T.named("sampler2D"), samplerCube: T.named("samplerCube") }),
  qualifiers: new Set([...QUALS_BASE, "uniform", "in", "out", "inout", "varying", "attribute",
    "buffer", "shared", "layout", "highp", "mediump", "lowp", "precision", "invariant",
    "centroid", "flat", "smooth", "noperspective", "patch", "sample", "coherent", "readonly", "writeonly"]),
  scans: [
    [/\b(texture2D|texture|texelFetch|textureProj|textureLod)\s*\(/, "T2", "glsl/texture-sample", "texture sampling (GPU state) has no IR equivalent"],
    [/\b(gl_Position|gl_FragColor|gl_FragCoord|gl_VertexID|gl_InstanceID|gl_GlobalInvocationID|gl_LocalInvocationID|gl_WorkGroupID)\b/, "T1", "glsl/builtin-var", "gl_* built-in preserved as name; stage I/O semantics not in IR"],
    [/\b(barrier|memoryBarrier|groupMemoryBarrier)\s*\(/, "T2", "glsl/barrier", "execution/memory barrier has no IR equivalent"],
    [/\b(dFdx|dFdy|fwidth)\s*\(/, "T2", "glsl/derivatives", "fragment derivatives have no IR equivalent"],
    [/\b(atomicAdd|atomicMin|atomicMax|atomicExchange|imageStore|imageLoad)\s*\(/, "T2", "glsl/atomic-image", "atomics/image access have no IR equivalent"],
  ],
  caps: { lang: "glsl", float: true, powCall: true, widthNote: "IR int/float emitted as GLSL int/float (32-bit); width not in IR" },
  emitTypes: { int: "int", float: "float", bool: "bool", void: "void", string: "int", any: "float" },
  arrayOf: (of) => `${of}[]`,
  header: "#version 450",
  constEmit: (n, t, v) => `const ${t} ${n} = ${v};`,
  includeStyle: "none",
});

export const hlsl = cPreset({
  id: "lang/hlsl", name: "HLSL", extensions: ["hlsl"],
  semantics: SEM.shader,
  types: cTypeTable({ Texture2D: T.named("Texture2D"), SamplerState: T.named("SamplerState") }),
  qualifiers: new Set([...QUALS_BASE, "uniform", "in", "out", "inout", "groupshared", "row_major",
    "column_major", "snorm", "unorm", "precise", "globallycoherent", "register", "packoffset"]),
  scans: [
    [/\b(Texture2D|TextureCube|RWTexture2D|SamplerState)\b/, "T2", "hlsl/texture", "texture/sampler objects have no IR equivalent"],
    [/\.Sample\s*\(/, "T2", "hlsl/texture-sample", "texture sampling has no IR equivalent"],
    [/\b(GroupMemoryBarrierWithGroupSync|AllMemoryBarrierWithGroupSync|DeviceMemoryBarrier)\s*\(/, "T2", "hlsl/barrier", "barrier has no IR equivalent"],
    [/\b(InterlockedAdd|InterlockedExchange|InterlockedCompareExchange)\s*\(/, "T2", "hlsl/atomic", "interlocked atomics have no IR equivalent"],
    [/\b(SV_Position|SV_Target|SV_VertexID|SV_DispatchThreadID|SV_GroupThreadID)\b/, "T1", "hlsl/sv-semantic", "system-value semantic preserved/dropped; stage I/O not in IR"],
  ],
  caps: { lang: "hlsl", float: true, powCall: true, widthNote: "IR int/float emitted as HLSL int/float (32-bit); width not in IR" },
  emitTypes: { int: "int", float: "float", bool: "bool", void: "void", string: "int", any: "float" },
  arrayOf: (of) => `${of}[]`,
  constEmit: (n, t, v) => `static const ${t} ${n} = ${v};`,
  includeStyle: "hash",
});

export const cuda = cPreset({
  id: "lang/cuda", name: "CUDA", extensions: ["cu", "cuh"],
  semantics: SEM.gpuC,
  types: cTypeTable(),
  qualifiers: new Set([...QUALS_BASE, "__global__", "__device__", "__host__", "__shared__",
    "__constant__", "__managed__", "__restrict__", "__inline__", "__forceinline__",
    "__launch_bounds__", "__grid_constant__", "template"]),
  scans: [
    [/\b__syncthreads\s*\(/, "T2", "cuda/syncthreads", "block barrier has no IR equivalent"],
    [/\b(threadIdx|blockIdx|blockDim|gridDim|warpSize)\b/, "T1", "cuda/thread-index", "thread/block index preserved as name; launch geometry not in IR"],
    [/\b(atomicAdd|atomicExch|atomicCAS|__shfl_sync|__ballot_sync|__activemask)\s*\(/, "T2", "cuda/atomic-warp", "atomics/warp intrinsics have no IR equivalent"],
    [/\b(cudaMalloc|cudaMemcpy|cudaFree|cudaDeviceSynchronize)\s*\(/, "T2", "cuda/runtime", "CUDA runtime/host management has no IR equivalent"],
    [/\b__shared__\b/, "T1", "cuda/shared-memory", "__shared__ memory lifted as ordinary variable; block scope not in IR"],
  ],
  caps: { lang: "cuda", float: true, powCall: true, widthNote: "IR int/float emitted as CUDA int/float (32-bit); width not in IR" },
  emitTypes: { int: "int", float: "float", bool: "bool", void: "void", string: "char", any: "float" },
  arrayOf: (of) => `${of}[]`,
  constEmit: (n, t, v) => `__device__ const ${t} ${n} = ${v};`,
  includeStyle: "hash",
});

export const opencl = cPreset({
  id: "lang/opencl", name: "OpenCL", extensions: ["cl"],
  semantics: SEM.gpuC,
  types: cTypeTable({ float4: T.named("float4"), int4: T.named("int4") }),
  qualifiers: new Set([...QUALS_BASE, "__kernel", "kernel", "__global", "global", "__local",
    "local", "__constant", "constant", "__private", "private", "__read_only", "__write_only",
    "read_only", "write_only", "__attribute__", "reqd_work_group_size"]),
  scans: [
    [/\bbarrier\s*\(/, "T2", "opencl/barrier", "work-group barrier has no IR equivalent"],
    [/\b(get_global_id|get_local_id|get_group_id|get_global_size|get_local_size)\s*\(/, "T1", "opencl/work-item-id", "work-item id preserved as call; launch geometry not in IR"],
    [/\b(atomic_add|atomic_xchg|atom_add)\s*\(/, "T2", "opencl/atomic", "atomics have no IR equivalent"],
    [/\b(image2d_t|sampler_t|read_imagef|write_imagef)\b/, "T2", "opencl/image", "image/sampler objects have no IR equivalent"],
  ],
  caps: { lang: "opencl", float: true, powCall: true, widthNote: "IR int/float emitted as OpenCL int/float (32-bit); width not in IR" },
  emitTypes: { int: "int", float: "float", bool: "bool", void: "void", string: "char", any: "float" },
  arrayOf: (of) => `${of}[]`,
  constEmit: (n, t, v) => `__constant ${t} ${n} = ${v};`,
  includeStyle: "hash",
});

export const metal = cPreset({
  id: "lang/metal", name: "Metal", extensions: ["metal"],
  semantics: SEM.shader,
  types: cTypeTable({ texture2d: T.named("texture2d"), sampler: T.named("sampler") }),
  qualifiers: new Set([...QUALS_BASE, "kernel", "vertex", "fragment", "device", "constant",
    "threadgroup", "thread", "threadgroup_imageblock", "raster_order_group"]),
  scans: [
    [/\b(texture2d|texturecube|depth2d|sampler)\s*</, "T2", "metal/texture", "texture/sampler objects have no IR equivalent"],
    [/\.sample\s*\(/, "T2", "metal/texture-sample", "texture sampling has no IR equivalent"],
    [/\b(threadgroup_barrier|simdgroup_barrier)\s*\(/, "T2", "metal/barrier", "threadgroup barrier has no IR equivalent"],
    [/\b(atomic_fetch_add_explicit|atomic_exchange_explicit)\s*\(/, "T2", "metal/atomic", "atomics have no IR equivalent"],
    [/\b(thread_position_in_grid|thread_position_in_threadgroup|threads_per_threadgroup)\b/, "T1", "metal/thread-index", "thread index preserved as name; dispatch geometry not in IR"],
  ],
  caps: { lang: "metal", float: true, powCall: true, widthNote: "IR int/float emitted as Metal int/float (32-bit); width not in IR" },
  emitTypes: { int: "int", float: "float", bool: "bool", void: "void", string: "int", any: "float" },
  arrayOf: (of) => `${of}[]`,
  header: "#include <metal_stdlib>\nusing namespace metal;",
  constEmit: (n, t, v) => `constant ${t} ${n} = ${v};`,
  includeStyle: "hash",
});

export const solidity = cPreset({
  id: "lang/solidity", name: "Solidity", extensions: ["sol"],
  semantics: SEM.chain,
  solidity: true,
  types: cTypeTable({
    uint256: T.int, int256: T.int, uint: T.int, address: T.named("address"),
    string: T.string, bytes: T.named("bytes"), bytes32: T.named("bytes32"),
    uint8: T.int, uint16: T.int, uint32: T.int, uint64: T.int, uint128: T.int,
  }),
  widthWords: new Set(["uint256", "int256", "uint8", "uint16", "uint32", "uint64", "uint128", "bytes32"]),
  qualifiers: new Set(QUALS_BASE),
  scans: [
    [/\bmsg\.(sender|value|data|sig)\b/, "T2", "solidity/msg-context", "msg.* chain context (caller/value) has no IR equivalent"],
    [/\b(tx\.origin|tx\.gasprice)\b/, "T2", "solidity/tx-context", "tx.* chain context has no IR equivalent"],
    [/\bblock\.(timestamp|number|coinbase|basefee|chainid)\b/, "T1", "solidity/block-context", "block.* preserved as member access; chain state not in IR"],
    [/\.(transfer|send|call|delegatecall|staticcall)\s*[({]/, "T2", "solidity/external-call", "value transfer / external call has no IR equivalent"],
    [/\bselfdestruct\s*\(/, "T2", "solidity/selfdestruct", "selfdestruct has no IR equivalent"],
    [/\bmapping\s*\(/, "T1", "solidity/mapping", "mapping lifted as IR map; storage layout/gas not in IR"],
    [/\b(require|assert)\s*\(/, "T1", "solidity/require", "require/assert preserved as call; revert/rollback semantics not in IR"],
    [/\b(receive|fallback)\s*\(/, "T2", "solidity/receive-fallback", "receive/fallback (ether entry points) have no IR equivalent"],
    [/\bpayable\b/, "T1", "solidity/payable", "payable dropped; ether-value acceptance not in IR"],
    [/\bimmutable\b/, "T1", "solidity/immutable", "immutable lifted as const/global; deployment-time assignment not in IR"],
    [/^\s*type\s+\w+\s+is\s+/m, "T1", "solidity/user-defined-value-type", "user-defined value type lifted as alias; distinctness not in IR"],
    [/\b(keccak256|sha256|ripemd160|ecrecover|blockhash)\s*\(/, "T1", "solidity/crypto-builtin", "crypto builtin preserved as call; EVM precompile semantics not in IR"],
    [/\babi\.(encode|encodePacked|encodeWithSignature|decode)\s*\(/, "T1", "solidity/abi-encode", "abi encode/decode preserved as call; ABI layout not in IR"],
    [/\bgasleft\s*\(/, "T2", "solidity/gasleft", "gasleft (execution metering) has no IR equivalent"],
    [/\b(virtual|override)\b/, "T1", "solidity/virtual-override", "virtual/override dropped; dispatch not in IR"],
    [/\bunchecked\s*\{/, "T1", "solidity/unchecked", "unchecked block lifted as block; overflow-check suppression not in IR"],
    [/\b(create2|create)\s*\(/, "T2", "solidity/create", "contract creation (CREATE/CREATE2) has no IR equivalent"],
  ],
  caps: { lang: "solidity", string: true, float: false, map: true, powOp: true, widthNote: "IR int emitted as Solidity uint256 (checked arithmetic, wraps never); width/signedness not in IR" },
  emitTypes: { int: "uint256", float: "uint256", bool: "bool", void: "void", string: "string", any: "uint256" },
  arrayOf: (of) => `${of}[]`,
  header: "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.20;",
  wrapEmit: (body) => {
    const lines = body.split("\n");
    const head = lines.slice(0, 2).join("\n");
    const restLines = lines.slice(2);
    const imports = restLines.filter((l) => l.startsWith("import "));
    const rest = restLines.filter((l) => !l.startsWith("import ")).join("\n").trim();
    return `${head}\n${imports.length ? imports.join("\n") + "\n" : ""}\ncontract Slop {\n${indent(rest)}\n}\n`;
  },
  constEmit: (n, t, v) => `${t} constant ${n} = ${v};`,
  includeStyle: "solidity",
});

// ========================================================= Rust-family ====
// WGSL, Move, Cairo: name: type brace languages.

type RFam = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  fnKw: string;                       // fn | fun
  retStyle: "arrow" | "colon";        // -> T | : T
  mutStyle: "var" | "let-mut" | "let"; // WGSL var | Cairo let mut | Move let
  types: Record<string, Type>;
  widthWords: Set<string>;
  scans: Scan[];
  caps: Caps;
  emitTypes: { int: string; float: string; bool: string; void: string; string: string; any: string };
  arrayOf: (of: string) => string;
  arrayLit: (items: string) => string;
  wrapEmit?: (body: string) => string;
  structEmit: (name: string, fields: string) => string;
  constEmit: (name: string, type: string, value: string) => string;
  importEmit?: (source: string, names?: string[]) => string;
  forRangeEmit?: (s: Extract<Stmt, { kind: "forRange" }>, body: string, expr: (e: Expr) => string) => string;
  structNote?: string;
  forRangeNote?: string;
};

function liftR(source: string, cfg: RFam): { module: Module; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  for (const [re, tier, construct, msg] of cfg.scans)
    if (re.test(source)) once(tier, construct, msg);

  const p = new Parser(lex(source), cfg.caps.lang);
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };
  p.primaryHook = (pp) => {
    const t = pp.peek();
    if (t.value === "&" || t.value === "*") { // borrow/deref: value preserved, checked-borrow semantics reported
      pp.next();
      if (pp.is("mut")) pp.next();
      once("T1", `${cfg.caps.lang}/reference`, "reference/deref bridged to value; borrow/resource semantics not in IR");
      return pp.parseUnary();
    }
    if (t.value === "@") { // Cairo snapshot @x
      pp.next();
      once("T1", "cairo/snapshot", "@ snapshot bridged to value");
      return pp.parseUnary();
    }
    if (t.value === "move" || t.value === "copy") {
      pp.next();
      once("T1", "move/move-copy", "move/copy bridged to value; resource semantics not in IR");
      return pp.parseUnary();
    }
    if (t.kind === "ident" && pp.peek(1).value === "!") { // macro call assert!(..) array![..]
      const name = pp.next().value; pp.next();
      once("T1", `${cfg.caps.lang}/macro`, `${name}! macro preserved as call`);
      const inner = pp.parsePrimary();
      return { kind: "call", callee: { kind: "name", name }, args: inner.kind === "array" ? inner.items : [inner] };
    }
    // struct literal S { x: 1 } (Move/Cairo): confirm field syntax ahead
    if (t.kind === "ident" && /^[A-Z]/.test(t.value) && pp.peek(1).value === "{" &&
        pp.peek(2).kind === "ident" && pp.peek(3).value === ":") {
      const name = pp.next().value;
      pp.expect("{");
      const entries: { key: Expr; value: Expr }[] = [];
      while (!pp.is("}") && !pp.eof()) {
        const k = pp.ident(); pp.expect(":");
        entries.push({ key: { kind: "string", value: k }, value: pp.parseExpr() });
        pp.match(",");
      }
      pp.expect("}");
      once("T1", `${cfg.caps.lang}/struct-literal`, `struct literal ${name} {..} lifted as map; type name not in IR`);
      return { kind: "map", entries };
    }
    return null;
  };

  const skipAttrs = () => {
    for (;;) {
      if (p.is("@")) { // WGSL @vertex @group(0) @binding(0) @location(0)
        p.next(); const a = p.ident();
        if (p.is("(")) { let d = 0; do { const v = p.next().value; if (v === "(") d++; if (v === ")") d--; } while (d > 0 && !p.eof()); }
        once("T1", "wgsl/attribute", `@${a} dropped; entry-point/binding semantics not in IR`);
        continue;
      }
      if (p.is("#") && p.peek(1).value === "[") { // Cairo #[derive(..)]
        p.next(); // #
        let d = 0;
        do { const v = p.next().value; if (v === "[") d++; if (v === "]") d--; } while (d > 0 && !p.eof());
        once("T1", "cairo/attribute", "#[...] attribute dropped");
        continue;
      }
      break;
    }
  };
  const skipVis = () => {
    const seen: string[] = [];
    while (["pub", "public", "entry", "native", "inline", "friend"].includes(p.peek().value)) {
      seen.push(p.next().value);
      if (p.is("(")) { let d = 0; do { const v = p.next().value; if (v === "(") d++; if (v === ")") d--; } while (d > 0 && !p.eof()); }
    }
    if (seen.length) once("T1", `${cfg.caps.lang}/visibility`, `visibility/entry markers dropped (${seen.join(", ")})`);
  };
  const skipBalanced = (open: string, close: string): string => {
    let d = 0; const parts: string[] = [];
    do { const v = p.next().value; if (v === open) d++; if (v === close) d--; parts.push(v); }
    while (d > 0 && !p.eof());
    return parts.join(" ");
  };

  function parseType(): Type {
    skipAttrs();
    if (p.is("&")) { p.next(); if (p.is("mut")) p.next(); once("T1", `${cfg.caps.lang}/reference-type`, "&T lifted as T"); return parseType(); }
    if (p.is("@")) { p.next(); return parseType(); }
    if (p.is("(")) { // tuple type
      p.next();
      const parts: Type[] = [];
      if (!p.is(")")) { do { parts.push(parseType()); } while (p.match(",")); }
      p.expect(")");
      if (parts.length === 0) return T.void;
      if (parts.length === 1) return parts[0]!;
      once("T1", `${cfg.caps.lang}/tuple-type`, "tuple type lifted as named Tuple");
      return T.named("Tuple", parts);
    }
    // path a::b::C
    let name = p.ident();
    while (p.match("::")) name = p.ident();
    let args: Type[] | undefined;
    if (p.is("<")) {
      p.next();
      args = [];
      // WGSL array<f32, 4> / ptr<uniform, T> / vec3<f32>; Move vector<u64>
      for (;;) {
        if (p.peek().kind === "num") { p.next(); once("T1", `${cfg.caps.lang}/fixed-array`, "fixed array length not in IR"); }
        else if (["uniform", "storage", "workgroup", "function", "private", "read", "write", "read_write"].includes(p.peek().value)) {
          const space = p.next().value;
          once("T1", "wgsl/address-space", `address space ${space} dropped`);
        } else args.push(parseType());
        if (!p.match(",")) break;
      }
      p.expect(">");
    }
    if (cfg.widthWords.has(name))
      once("T1", `${cfg.caps.lang}/int-width`, `${name} width not in IR int/float`);
    if (/^vec[234]$/.test(name) || /^mat[234]x[234]$/.test(name))
      once("T1", `${cfg.caps.lang}/vector-type`, `${name} lifted as named type; lane semantics not in IR`);
    if (["array", "Array", "vector", "Vec", "Span"].includes(name))
      return T.array(args?.[0] ?? T.any);
    if (name === "ptr") return args?.[0] ?? T.any;
    const base = cfg.types[name];
    if (base) return base;
    return T.named(name, args);
  }

  function parseParams(): Param[] {
    p.expect("(");
    const params: Param[] = [];
    if (p.match(")")) return params;
    do {
      skipAttrs();
      if (p.is("mut") || p.is("ref")) p.next();
      const name = p.ident();
      const type = p.match(":") ? parseType() : undefined;
      params.push({ name, type });
    } while (p.match(","));
    p.expect(")");
    return params;
  }

  function parseBlock(): Stmt[] {
    p.expect("{");
    const body: Stmt[] = [];
    while (!p.is("}") && !p.eof()) body.push(...parseStmt(true));
    p.expect("}");
    return body;
  }

  /** match scrut { pat => expr, pat => { stmts } } (Cairo/Move).
   * Literal/wildcard/variable patterns lower; constructor patterns are
   * a named T2 native stmt (whole match), never approximated. */
  function parseMatchArms(): CaseArm[] {
    p.expect("match");
    const scrut = p.is("(") && cfg.caps.lang === "move"
      ? (p.next(), (() => { const e = p.parseExpr(); p.expect(")"); return e; })())
      : p.parseExpr();
    p.expect("{");
    const arms: CaseArm[] = [];
    let ctorPat: string | null = null;
    while (!p.is("}") && !p.eof()) {
      if (p.match(",") || p.match(";")) continue;
      if (p.is("}")) break;
      // pattern: literal | _ | name | Ctor(..) | A::B(..) | a..=b
      let cond: Expr | null = null;
      let bind: string | null = null;
      const pt = p.peek();
      if (pt.value === "_") { p.next(); }
      else if (pt.kind === "num" || pt.kind === "str" ||
               ["true", "false"].includes(pt.value) || pt.value === "-") {
        cond = eqCond(scrut, p.parseExpr());
      } else if (pt.kind === "ident") {
        // lookahead: :: or ( after name = constructor pattern
        let k = p.pos;
        while (p.toks[k]?.kind === "ident" || p.toks[k]?.value === "::") k++;
        if (p.toks[k]?.value === "(" || k > p.pos + 1) {
          ctorPat = pt.value;
          while (!p.is("=>") && !p.is("}") && !p.eof()) p.next();
        } else {
          bind = p.ident();
          if (/^[A-Z]/.test(bind)) { ctorPat = bind; bind = null; }
        }
      } else {
        ctorPat = pt.value;
        while (!p.is("=>") && !p.is("}") && !p.eof()) p.next();
      }
      p.expect("=>");
      let body: Stmt[];
      if (p.is("{")) body = parseBlock();
      else body = [{ kind: "expr", expr: p.parseExpr() }];
      if (bind && !(scrut.kind === "name" && scrut.name === bind))
        body = [{ kind: "let", name: bind, mutable: false, init: scrut }, ...body];
      arms.push({ cond, body });
      p.match(",");
    }
    p.expect("}");
    if (ctorPat) {
      once("T2", `${cfg.caps.lang}/match-pattern`,
        `constructor pattern ${ctorPat} in match is native-only in this subset`);
      return [{ cond: null, body: [{ kind: "native",
        source: `match { ${ctorPat} => ... }`, lang: cfg.caps.lang }] }];
    }
    once("T1", `${cfg.caps.lang}/match`, "match lowered to if/else chain");
    return arms;
  }

  function parseStmt(inBlock: boolean): Stmt[] {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
    if (p.match(";")) return [];
    skipAttrs();
    if (p.is("{")) return parseBlock();
    if (t.value === "let" || t.value === "var") {
      const kw = p.next().value;
      let mutable = kw === "var";
      if (p.match("mut")) mutable = true;
      if (p.is("<")) { // WGSL var<uniform> at stmt level (rare)
        skipBalanced("<", ">");
        once("T1", "wgsl/address-space", "var<...> address space dropped");
      }
      const name = p.ident();
      const type = p.match(":") ? parseType() : undefined;
      if (p.match("=") && p.is("match")) {
        const arms = parseMatchArms();
        p.match(";");
        // let-bound match: declare, then assign per arm
        const decl: Stmt = { kind: "let", name, type, mutable: true };
        const assignArms = arms.map((a) => ({ cond: a.cond, body: a.body.map((st) =>
          st.kind === "expr"
            ? { kind: "assign", target: { kind: "name", name }, op: "=", value: st.expr } as Stmt
            : st) }));
        return [decl, ...caseChain(assignArms)];
      }
      const init = p.match("=") ? p.parseExpr() : undefined;
      p.match(";");
      return [{ kind: "let", name, type, mutable, init }];
    }
    if (t.value === "const" && inBlock) {
      p.next(); const name = p.ident();
      const type = p.match(":") ? parseType() : undefined;
      p.expect("="); const init = p.parseExpr(); p.match(";");
      return [{ kind: "let", name, type, mutable: false, init }];
    }
    if (t.value === "if") {
      p.next();
      const cond = p.parseExpr();
      const then = parseBlock();
      let els: Stmt[] | undefined;
      if (p.match("else")) els = p.is("if") ? parseStmt(inBlock) : parseBlock();
      // tail if-expression: `if c { a } else { b }` as fn result
      if (inBlock && p.is("}") && then.length === 1 && then[0]!.kind === "expr" &&
          els?.length === 1 && els[0]!.kind === "expr") {
        once("T1", `${cfg.caps.lang}/if-expr`, "if-expression bridged to ternary return");
        return [{ kind: "return", value: { kind: "ternary", cond,
          then: (then[0] as { expr: Expr }).expr,
          else: (els[0] as { expr: Expr }).expr } }];
      }
      return [{ kind: "if", cond, then, else: els }];
    }
    if (t.value === "while") {
      p.next(); const cond = p.parseExpr();
      return [{ kind: "while", cond, body: parseBlock() }];
    }
    if (t.value === "loop") {
      p.next();
      once("T1", `${cfg.caps.lang}/loop`, "loop {} lifted as while(true)");
      // WGSL loop { ... continuing { ... } }
      p.expect("{");
      const body: Stmt[] = [];
      while (!p.is("}") && !p.eof()) {
        if (p.is("continuing")) {
          p.next(); const raw = skipBalanced("{", "}");
          once("T2", "wgsl/continuing", "continuing block (runs on continue) not lifted");
          body.push({ kind: "native", source: `continuing ${raw}`, lang: cfg.caps.lang });
          continue;
        }
        body.push(...parseStmt(true));
      }
      p.expect("}");
      return [{ kind: "while", cond: { kind: "bool", value: true }, body }];
    }
    if (t.value === "for") {
      p.next();
      if (p.is("(")) { // WGSL C-style
        p.next();
        const init = p.is(";") ? undefined : parseStmt(true)[0];
        p.match(";");
        const cond = p.is(";") ? undefined : p.parseExpr();
        p.match(";");
        let step: Stmt | undefined;
        if (!p.is(")")) {
          const e = p.parseExpr();
          step = e.kind === "binary" && ["+=", "-="].includes(e.op)
            ? { kind: "assign", target: e.left, op: e.op, value: e.right }
            : { kind: "expr", expr: e };
        }
        p.expect(")");
        return [{ kind: "forC", init, cond, step, body: parseBlock() }];
      }
      const name = p.ident(); // Cairo: for i in 0..n / 0..=n
      p.expect("in");
      const from = p.parseExpr();
      // range op was consumed? parseExpr stops at .. / ..=
      if (p.is("..") || p.is("..=")) {
        const inclusive = p.next().value === "..=";
        const to = p.parseExpr();
        return [{ kind: "forRange", name, from, to, inclusive, body: parseBlock() }];
      }
      return [{ kind: "forEach", name, iter: from, body: parseBlock() }];
    }
    if (t.value === "return") {
      p.next();
      if (p.is("match")) {
        const arms = parseMatchArms();
        p.match(";");
        return caseChain(arms.map((a) => ({ cond: a.cond, body: a.body.map((st) =>
          st.kind === "expr" ? { kind: "return", value: st.expr } as Stmt : st) })));
      }
      const v = p.is(";") || p.is("}") ? undefined : p.parseExpr();
      p.match(";");
      return [{ kind: "return", value: v }];
    }
    if (t.value === "break" || t.value === "continue") {
      p.next(); p.match(";");
      return [{ kind: t.value as "break" }];
    }
    if (t.value === "switch") {
      // WGSL: switch scrut { case 1: { } case 2, 3: { } default: { } }
      p.next();
      const scrut = p.parseExpr();
      p.expect("{");
      const arms: CaseArm[] = [];
      while (!p.is("}") && !p.eof()) {
        if (p.match(";")) continue;
        let cond: Expr | null = null;
        if (p.match("default")) {
          p.expect(":");
        } else {
          p.expect("case");
          const conds: Expr[] = [];
          let hasDefault = false;
          for (;;) {
            if (p.match("default")) hasDefault = true;
            else conds.push(eqCond(scrut, p.parseExpr()));
            if (!p.match(",")) break;
          }
          p.expect(":");
          // `case 1, default:` = else arm (chain checks other cases first)
          cond = hasDefault ? null : orConds(conds);
        }
        const body = p.is("{") ? parseBlock() : parseStmt(true);
        arms.push({ cond, body });
      }
      p.expect("}");
      once("T1", `${cfg.caps.lang}/switch`, "switch lowered to if/else chain");
      return caseChain(arms);
    }
    if (t.value === "match") {
      const arms = parseMatchArms();
      p.match(";");
      // tail match with expr arms = return value (Cairo/Move)
      if (p.is("}") && arms.every((a) => a.body.length === 1 && a.body[0]!.kind === "expr"))
        return caseChain(arms.map((a) => ({ cond: a.cond, body: a.body.map((st) =>
          st.kind === "expr" ? { kind: "return", value: st.expr } as Stmt : st) })));
      return caseChain(arms);
    }
    if (t.value === "abort") {
      p.next(); const e = p.parseExpr(); p.match(";");
      once("T2", "move/abort", "abort rolls back the transaction; no IR equivalent");
      return [{ kind: "native", source: `abort ${JSON.stringify(e)}`, lang: cfg.caps.lang }];
    }
    const e = p.parseExpr();
    if (["=", "+=", "-=", "*=", "/=", "%="].includes(p.peek().value)) {
      const op = p.next().value;
      const value = p.parseExpr(); p.match(";");
      return [{ kind: "assign", target: e, op, value }];
    }
    if (p.match(";")) {
      if (e.kind === "binary" && ["+=", "-="].includes(e.op))
        return [{ kind: "assign", target: e.left, op: e.op, value: e.right }];
      return [{ kind: "expr", expr: e }];
    }
    // tail expression = return value (Move/Cairo); WGSL has none but harmless
    if (p.is("}")) {
      once("T1", `${cfg.caps.lang}/tail-expr`, "tail expression lifted as return");
      return [{ kind: "return", value: e }];
    }
    return [{ kind: "expr", expr: e }];
  }

  function parseDecls(top: boolean): Decl[] {
    const decls: Decl[] = [];
    while (!p.eof() && !(top && p.is("}"))) {
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (p.match(";")) continue;
      skipAttrs(); skipVis();
      const kw = p.peek().value;
      if (kw === "module" || kw === "mod") {
        p.next();
        // Move: module 0x1::name { } / module name { } ; Cairo: mod name { } or mod name;
        const parts: string[] = [];
        while (!p.is("{") && !p.is(";") && !p.eof()) parts.push(p.next().value);
        if (p.match(";")) { decls.push({ kind: "import", source: parts.join("") }); continue; }
        once("T1", `${cfg.caps.lang}/module`, `module ${parts.join("")} flattened; address/namespace not in IR`);
        p.expect("{");
        decls.push(...parseDecls(true));
        p.expect("}");
        continue;
      }
      if (kw === "use") {
        p.next();
        const parts: string[] = [];
        while (!p.is(";") && !p.eof()) parts.push(p.next().value);
        p.match(";");
        decls.push({ kind: "import", source: parts.join("") });
        continue;
      }
      if (kw === "enable" || kw === "requires") { // WGSL directives
        p.next(); while (!p.is(";") && !p.eof()) p.next(); p.match(";");
        once("T1", "wgsl/directive", "enable/requires directive dropped");
        continue;
      }
      if (kw === "alias") {
        p.next(); const name = p.ident(); p.expect("=");
        const type = parseType(); p.match(";");
        decls.push({ kind: "alias", name, type });
        continue;
      }
      if (kw === "impl" || kw === "trait") {
        p.next();
        while (!p.is("{") && !p.eof()) p.next();
        const raw = p.is("{") ? skipBalanced("{", "}") : "";
        once("T2", `${cfg.caps.lang}/${kw}`, `${kw} block (dispatch/ABI surface) not lifted`);
        decls.push({ kind: "native", source: `${kw} ${raw}`, lang: cfg.caps.lang });
        continue;
      }
      if (kw === "struct") {
        p.next(); const name = p.ident();
        if (p.is("<")) skipBalanced("<", ">");
        if (p.is("has")) { // Move abilities
          p.next(); const ab: string[] = [];
          while (!p.is("{") && !p.eof()) { if (p.peek().kind === "ident") ab.push(p.peek().value); p.next(); }
          once("T1", "move/abilities", `abilities (${ab.join(", ")}) dropped; resource semantics not in IR`);
        }
        p.expect("{");
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("}") && !p.eof()) {
          skipAttrs();
          if (p.is("}")) break;
          const fname = p.ident();
          const ftype = p.match(":") ? parseType() : undefined;
          fields.push({ name: fname, type: ftype });
          p.match(",");
        }
        p.expect("}"); p.match(";");
        decls.push({ kind: "struct", name, fields, exported: true });
        continue;
      }
      if (kw === "enum") {
        p.next(); const name = p.ident();
        if (p.is("<")) skipBalanced("<", ">");
        if (p.is("has")) { while (!p.is("{") && !p.eof()) p.next(); once("T1", "move/abilities", "enum abilities dropped"); }
        p.expect("{");
        const variants: string[] = [];
        while (!p.is("}") && !p.eof()) {
          skipAttrs();
          if (p.peek().kind === "ident") variants.push(p.ident());
          if (p.is("{")) skipBalanced("{", "}");
          if (p.is("(")) skipBalanced("(", ")");
          p.match(",");
        }
        p.expect("}"); p.match(";");
        decls.push({ kind: "enum", name, variants, exported: true });
        continue;
      }
      if (kw === cfg.fnKw) {
        p.next();
        const name = p.ident();
        if (p.is("<")) { skipBalanced("<", ">"); once("T1", `${cfg.caps.lang}/generics`, "type parameters dropped"); }
        const params = parseParams();
        let ret: Type = T.void;
        if (cfg.retStyle === "arrow" && p.match("->")) ret = parseType();
        else if (cfg.retStyle === "colon" && p.match(":")) ret = parseType();
        if (p.is("acquires")) { // Move
          p.next(); while (!p.is("{") && !p.eof()) p.next();
          once("T1", "move/acquires", "acquires list dropped; global-storage access not in IR");
        }
        const body = p.is("{") ? parseBlock() : (p.match(";"), []);
        decls.push({ kind: "fn", name, params, ret, body, exported: true });
        continue;
      }
      if (kw === "const" || kw === "var" || kw === "override") {
        p.next();
        if (p.is("<")) { skipBalanced("<", ">"); once("T1", "wgsl/address-space", "var<...> address space dropped; binding not in IR"); }
        const name = p.ident();
        const type = p.match(":") ? parseType() : undefined;
        const init = p.match("=") ? p.parseExpr() : undefined;
        p.match(";");
        if (kw !== "const") once("T1", `${cfg.caps.lang}/mutable-global`, `global ${name} lifted as const; storage/binding not modelled`);
        decls.push({ kind: "const", name, type, value: init ?? { kind: "int", value: 0 }, exported: true });
        continue;
      }
      const bad = p.next();
      once("T2", `${cfg.caps.lang}/parse`, `unrecognised top-level token "${bad.value}" line ${bad.span.line}`);
    }
    return decls;
  }

  return { module: { decls: parseDecls(false) }, losses };
}

function emitR(module: Module, cfg: RFam): { code: string; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  scanEmit(module, cfg.caps, losses);
  const ty = (t?: Type): string => {
    if (!t) return cfg.emitTypes.any;
    switch (t.kind) {
      case "int": return cfg.emitTypes.int;
      case "float": return cfg.emitTypes.float;
      case "bool": return cfg.emitTypes.bool;
      case "string": return cfg.emitTypes.string;
      case "void": return cfg.emitTypes.void;
      case "any": return cfg.emitTypes.any;
      case "array": return cfg.arrayOf(ty(t.of));
      case "map":
        once("T2", `${cfg.caps.lang}/map-type`, "map type has no target equivalent");
        return cfg.emitTypes.any;
      case "option":
        once("T1", `${cfg.caps.lang}/option`, "option emitted as plain value; absence not modelled");
        return ty(t.of);
      case "named": return t.args?.length ? `${t.name}<${t.args.map(ty).join(", ")}>` : t.name;
      case "fn":
        once("T2", `${cfg.caps.lang}/fn-type`, "function type has no target equivalent");
        return cfg.emitTypes.any;
    }
  };
  const expr = (e: Expr): string => exprStr(braceExpr(e, cfg.caps), {
    op: {}, calls: {}, nullLit: "0", trueLit: "true", falseLit: "false",
    interp: (parts, self) => parts.map((x) => typeof x === "string" ? JSON.stringify(x) : self(x)).join(" + "),
    mapLit: (es, self) => `{${es.map(({ key, value }) => `${self(key)}: ${self(value)}`).join(", ")}}`,
    lambda: () => "0",
  });
  // array literals need target syntax: rewrite via placeholder pass
  const exprArr = (e: Expr): string => {
    if (e.kind === "array") return cfg.arrayLit(e.items.map(exprArr).join(", "));
    return expr(mapExpr(e, (x) => x.kind === "array"
      ? { kind: "name", name: cfg.arrayLit(x.items.map(exprArr).join(", ")) } : x));
  };
  const stmtOpts: StmtOpts = {
    expr: exprArr, type: ty, semi: ";",
    letDecl: (s) => {
      const kw = !s.mutable ? "let" : cfg.mutStyle === "var" ? "var" : cfg.mutStyle === "let-mut" ? "let mut" : "let";
      return `${kw} ${s.name}${s.type ? `: ${ty(s.type)}` : ""}${s.init ? ` = ${exprArr(s.init)}` : ""};`;
    },
    ifStmt: (c, t, e) => `if (${c}) {\n${indent(t)}\n}${e ? ` else {\n${indent(e)}\n}` : ""}`,
    whileStmt: (c, b) => `while (${c}) {\n${indent(b)}\n}`,
    forRange: (s, b) => {
      if (cfg.forRangeNote) once("T1", `${cfg.caps.lang}/for-range`, cfg.forRangeNote);
      return cfg.forRangeEmit
      ? cfg.forRangeEmit(s, b, exprArr)
      : `for (var ${s.name} = ${exprArr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${exprArr(s.to)}; ${s.name}++) {\n${indent(b)}\n}`;
    },
    forEach: (s) => {
      once("T2", `${cfg.caps.lang}/for-each`, "for-each over unknown-length iterable cannot emit");
      return `// slop T2 for-each ${s.name}`;
    },
    comment: (t) => `// ${t}`,
  };
  const body = (ss: Stmt[]) => ss.map((s) => stmtStr(s, stmtOpts)).join("\n");
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        if (cfg.importEmit) out.push(cfg.importEmit(d.source, d.names));
        else { once("T2", `${cfg.caps.lang}/import`, "no import mechanism in target"); out.push(`// slop T2 import ${d.source}`); }
        break;
      case "fn": {
        const name = d.name === "_main" ? "main" : d.name;
        if (d.name === "_main") once("T1", `${cfg.caps.lang}/entry-point`, "top-level statements emitted as main(); entry semantics not synthesized");
        const params = d.params.map((pp) => `${pp.name}: ${ty(pp.type)}`).join(", ");
        const ret = ty(d.ret);
        const retStr = ret === cfg.emitTypes.void ? ""
          : cfg.retStyle === "arrow" ? ` -> ${ret}` : `: ${ret}`;
        out.push(`${cfg.fnKw} ${name}(${params})${retStr} {\n${indent(body(d.body))}\n}`);
        break;
      }
      case "struct":
        if (cfg.structNote) once("T1", `${cfg.caps.lang}/struct`, cfg.structNote);
        out.push(cfg.structEmit(d.name,
          d.fields.map((f) => `  ${f.name}: ${ty(f.type)},`).join("\n")));
        break;
      case "enum":
        once("T1", `${cfg.caps.lang}/enum`, "enum emitted as integer constants");
        out.push(d.variants.map((v, i) => cfg.constEmit(v, cfg.emitTypes.int, String(i))).join("\n"));
        break;
      case "const": out.push(cfg.constEmit(d.name, ty(d.type), exprArr(d.value))); break;
      case "alias": out.push(`alias ${d.name} = ${ty(d.type)};`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "native":
        out.push(d.lang === cfg.caps.lang ? d.source : `// slop T2 native ${d.lang}: ${d.source}`);
        break;
    }
  }
  let code = out.join("\n\n") + "\n";
  if (cfg.wrapEmit) code = cfg.wrapEmit(code);
  return { code, losses };
}

function rPreset(cfg: RFam) {
  return definePreset({
    schema: "slop.preset/1", id: cfg.id, name: cfg.name, extensions: cfg.extensions,
    semantics: cfg.semantics,
    lift: (s) => liftR(s, cfg),
    emit: (m) => emitR(m, cfg),
  });
}

export const wgsl = rPreset({
  id: "lang/wgsl", name: "WGSL", extensions: ["wgsl"],
  semantics: SEM.shader, fnKw: "fn", retStyle: "arrow", mutStyle: "var",
  types: { i32: T.int, u32: T.int, f32: T.float, f16: T.float, bool: T.bool },
  widthWords: new Set(["i32", "u32", "f32", "f16"]),
  scans: [
    [/\b(texture_2d|texture_storage_2d|sampler|textureSample|textureLoad)\b/, "T2", "wgsl/texture", "texture/sampler objects have no IR equivalent"],
    [/\b(workgroupBarrier|storageBarrier|textureBarrier)\s*\(/, "T2", "wgsl/barrier", "barrier has no IR equivalent"],
    [/\b(atomicAdd|atomicExchange|atomicCompareExchangeWeak)\s*\(/, "T2", "wgsl/atomic", "atomics have no IR equivalent"],
    [/@(vertex|fragment|compute)\b/, "T1", "wgsl/entry-point", "shader stage entry point; stage I/O not in IR"],
    [/@(group|binding)\s*\(/, "T1", "wgsl/binding", "@group/@binding resource binding not in IR"],
  ],
  caps: { lang: "wgsl", float: true, powCall: true, widthNote: "IR int/float emitted as WGSL i32/f32; width not in IR" },
  emitTypes: { int: "i32", float: "f32", bool: "bool", void: "void", string: "i32", any: "f32" },
  arrayOf: (of) => `array<${of}>`,
  arrayLit: (items) => `array(${items})`,
  structEmit: (n, f) => `struct ${n} {\n${f}\n}`,
  constEmit: (n, t, v) => `const ${n}: ${t} = ${v};`,
  forRangeEmit: (s, b, expr) =>
    `for (var ${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++) {\n${indent(b)}\n}`,
});

export const move = rPreset({
  id: "lang/move", name: "Move", extensions: ["move"],
  semantics: { ...SEM.chain, memory: "ownership", string: "bytes" },
  fnKw: "fun", retStyle: "colon", mutStyle: "let",
  types: { u8: T.int, u16: T.int, u32: T.int, u64: T.int, u128: T.int, u256: T.int,
    bool: T.bool, address: T.named("address"), signer: T.named("signer") },
  widthWords: new Set(["u8", "u16", "u32", "u64", "u128", "u256"]),
  scans: [
    [/\b(move_to|borrow_global|borrow_global_mut|exists|move_from)\s*[<(]/, "T2", "move/global-storage", "global storage access (resources) has no IR equivalent"],
    [/\bsigner::address_of\s*\(/, "T1", "move/signer", "signer preserved as call; authorization semantics not in IR"],
    [/\bhas\s+(key|store|copy|drop)\b/, "T1", "move/abilities", "resource abilities not in IR"],
    [/\bspec\s+(module|fun|schema|let|const)\b|\bspec\s*\{/, "T2", "move/spec", "Move spec (formal verification) block is proof, native-only"],
    [/\bpublic\s+entry\s+fun\b|\bentry\s+fun\b/, "T1", "move/entry", "entry function lifted as fn; transaction entry/ABI not in IR"],
    [/\bfriend\b/, "T1", "move/friend", "friend declaration dropped; module trust boundary not in IR"],
    [/\bacquires\b/, "T1", "move/acquires", "acquires annotation dropped; global-storage access set not in IR"],
    [/\bevent::emit\s*\(/, "T2", "move/event-emit", "event emission has no IR equivalent"],
    [/\bvector::(push_back|pop_back|borrow|length|empty|singleton)\s*\(/, "T1", "move/vector-op", "vector::* preserved as call; resource element semantics not in IR"],
    [/\bcoin::|\baccount::/, "T2", "move/framework-account", "framework coin/account access has no IR equivalent"],
  ],
  caps: { lang: "move", float: false, widthNote: "IR int emitted as Move u64 (checked, aborts on overflow); width/signedness not in IR" },
  emitTypes: { int: "u64", float: "u64", bool: "bool", void: "()", string: "vector<u8>", any: "u64" },
  arrayOf: (of) => `vector<${of}>`,
  arrayLit: (items) => `vector[${items}]`,
  wrapEmit: (body) => `module slop::slop {\n${indent(body.trim())}\n}\n`,
  structEmit: (n, f) => `struct ${n} has copy, drop {\n${f}\n}`,
  structNote: "abilities copy, drop synthesized; resource semantics not in IR",
  forRangeNote: "for-range bridged to while loop; continue skips the increment",
  constEmit: (n, t, v) => `const ${n}: ${t} = ${v};`,
  importEmit: (source) => `use ${source};`,
  forRangeEmit: (s, b, expr) =>
    `let ${s.name} = ${expr(s.from)};\nwhile (${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}) {\n${indent(b)}\n  ${s.name} = ${s.name} + 1;\n}`,
});

export const cairo = rPreset({
  id: "lang/cairo", name: "Cairo", extensions: ["cairo"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "bytes", async: "none", memory: "manual" },
  fnKw: "fn", retStyle: "arrow", mutStyle: "let-mut",
  types: { felt252: T.int, u8: T.int, u16: T.int, u32: T.int, u64: T.int, u128: T.int,
    u256: T.int, i8: T.int, i16: T.int, i32: T.int, i64: T.int, i128: T.int,
    bool: T.bool, ContractAddress: T.named("ContractAddress") },
  widthWords: new Set(["felt252", "u8", "u16", "u32", "u64", "u128", "u256", "i8", "i16", "i32", "i64", "i128"]),
  scans: [
    [/\bpanic!\s*\(/, "T2", "cairo/panic", "panic (transaction rollback) has no IR equivalent"],
    [/\b(get_caller_address|get_contract_address|get_block_timestamp|get_tx_info)\s*\(/, "T1", "cairo/chain-context", "chain context preserved as call; Starknet state not in IR"],
    [/#\[starknet::contract\]/, "T1", "cairo/contract", "starknet contract module; storage/ABI not in IR"],
    [/\bemit\s*\(/, "T1", "cairo/emit", "event emission preserved as call; log semantics not in IR"],
    [/#\[(external|view)\(v0\)\]/, "T1", "cairo/entry-point", "external/view entry point lifted as fn; Starknet ABI not in IR"],
    [/\bself\.storage\b|#\[storage\]/, "T2", "cairo/storage", "contract storage access has no IR equivalent"],
    [/\b(pedersen|poseidon_hash_span|keccak_syscall)\s*\(/, "T1", "cairo/hash-builtin", "hash builtin preserved as call; field/hash semantics not in IR"],
    [/\bsyscalls::|\bstarknet::syscalls\b/, "T2", "cairo/syscall", "Starknet syscall has no IR equivalent"],
    [/^\s*(impl|trait)\s+\w+/m, "T2", "cairo/impl-trait", "impl/trait (typeclass) has no IR equivalent"],
  ],
  caps: { lang: "cairo", float: false, widthNote: "IR int emitted as Cairo u64; felt252 field arithmetic/width not in IR" },
  emitTypes: { int: "u64", float: "u64", bool: "bool", void: "()", string: "felt252", any: "u64" },
  arrayOf: (of) => `Array<${of}>`,
  arrayLit: (items) => `array![${items}]`,
  structEmit: (n, f) => `#[derive(Drop)]\nstruct ${n} {\n${f}\n}`,
  structNote: "#[derive(Drop)] synthesized",
  constEmit: (n, t, v) => `const ${n}: ${t} = ${v};`,
  importEmit: (source) => `use ${source};`,
  forRangeEmit: (s, b, expr) =>
    `for ${s.name} in ${expr(s.from)}..${s.inclusive ? "=" : ""}${expr(s.to)} {\n${indent(b)}\n}`,
});

// ================================================================ ASM =====
// x86-64 (Intel syntax) + ARM64 (GNU). Registers/stack slots become IR
// variables; cmp+jcc patterns structure back into if/while. Anything else
// (syscall, memory operands, SIMD, indirect jumps) is a T2 native stmt.

type Instr =
  | { kind: "label"; name: string }
  | { kind: "mov"; dst: string; src: Expr }
  | { kind: "bin"; op: string; dst: string; a: Expr; b: Expr }
  | { kind: "cmp"; a: Expr; b: Expr }
  | { kind: "jmp"; target: string }
  | { kind: "jcc"; cond: string; target: string; a?: Expr }
  | { kind: "csel"; cond: string; dst: string; a: Expr; b: Expr }
  | { kind: "cset"; cond: string; dst: string }
  | { kind: "call"; callee: string }
  | { kind: "ret" }
  | { kind: "native"; raw: string }
  | { kind: "nop" };

type Arch = {
  lang: string; name: string; id: string; extensions: string[];
  argRegs: string[]; retReg: string; tmpReg: string;
  regs: Set<string>; header: string;
};

const X86_REGS: Record<string, string> = {};
for (const r of ["rax", "rbx", "rcx", "rdx", "rsi", "rdi", "rbp", "rsp",
  "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15"]) X86_REGS[r] = r;
for (const [a, b] of [["eax", "rax"], ["ebx", "rbx"], ["ecx", "rcx"], ["edx", "rdx"],
  ["esi", "rsi"], ["edi", "rdi"], ["ebp", "rbp"], ["esp", "rsp"],
  ["al", "rax"], ["bl", "rbx"], ["cl", "rcx"], ["dl", "rdx"], ["sil", "rsi"], ["dil", "rdi"],
  ["ax", "rax"], ["bx", "rbx"], ["cx", "rcx"], ["dx", "rdx"], ["si", "rsi"], ["di", "rdi"]])
  X86_REGS[a] = b;
for (let i = 8; i <= 15; i++) { X86_REGS[`r${i}d`] = `r${i}`; X86_REGS[`r${i}b`] = `r${i}`; X86_REGS[`r${i}w`] = `r${i}`; }

const ARM_REGS = new Set<string>(["sp", "x29", "x30", "xzr"]);
for (let i = 0; i <= 28; i++) { ARM_REGS.add(`x${i}`); ARM_REGS.add(`w${i}`); }

const X86: Arch = {
  lang: "x86_64", name: "x86-64", id: "lang/x86_64", extensions: ["asm", "x86"],
  argRegs: ["rdi", "rsi", "rdx", "rcx", "r8", "r9"], retReg: "rax", tmpReg: "rcx",
  regs: new Set(Object.values(X86_REGS)),
  header: ".intel_syntax noprefix\n.text",
};
const ARM64: Arch = {
  lang: "arm64", name: "ARM64", id: "lang/arm64", extensions: ["arm64", "aarch64"],
  argRegs: ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7"], retReg: "x0", tmpReg: "x9",
  regs: ARM_REGS, header: ".text",
};

const COND_NEG: Record<string, string> = {
  eq: "ne", ne: "eq", lt: "ge", ge: "lt", le: "gt", gt: "le",
  lo: "hs", hs: "lo", ls: "hi", hi: "ls", eq0: "ne0", ne0: "eq0",
};
const COND_OP: Record<string, string> = {
  eq: "==", ne: "!=", lt: "<", le: "<=", gt: ">", ge: ">=",
  lo: "<", hs: ">=", ls: "<=", hi: ">",
};

function liftAsm(source: string, arch: Arch): { module: Module; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  const isX86 = arch === X86;
  const decls: Decl[] = [];
  type FnAcc = { name: string; instrs: Instr[] };
  const fns: FnAcc[] = [];
  let cur: FnAcc | null = null;
  let stackDepth = 0;
  const numericLabels = new Map<string, string>();
  let numericCount = 0;

  const reg = (s: string): string | null => {
    const v = s.trim().toLowerCase();
    if (isX86) {
      const r = X86_REGS[v];
      if (r && r !== v) once("T1", "x86_64/register-width", "sub-64-bit register lifted as full 64-bit register");
      return r ?? null;
    }
    if (ARM_REGS.has(v)) {
      if (v.startsWith("w")) { once("T1", "arm64/register-width", "w-register lifted as x-register"); return "x" + v.slice(1); }
      if (v === "xzr") return null;
      return v;
    }
    return null;
  };
  const imm = (s: string): Expr | null => {
    const v = s.trim().replace(/^#/, "").replace(/^$/, "");
    if (/^-?(0x[0-9a-fA-F]+|\d+)$/.test(v)) return { kind: "int", value: parseInt(v) };
    if (/^'(.)'$/.test(v)) return { kind: "int", value: v.charCodeAt(1) };
    return null;
  };
  /** Operand -> Expr. Memory operands: stack slots bridged T1, rest T2 native. */
  const operand = (s: string, addrOf = false): Expr => {
    const v = s.trim();
    const r = reg(v);
    if (r) return { kind: "name", name: r };
    const im = imm(v);
    if (im) return im;
    const mem = v.replace(/^(byte|word|dword|qword)\s+ptr\s+/i, "");
    if (mem.startsWith("[") && mem.endsWith("]")) {
      const inner = mem.slice(1, -1).replace(/\s+/g, "")
        .replace(/,#-/g, "-").replace(/,#/g, "+").replace(/#/g, "");
      const slot = inner.match(/^(rbp|rsp|x29|sp)([+-]\d+)?$/);
      if (slot) {
        const off = slot[2] ? parseInt(slot[2]) : 0;
        once("T1", `${arch.lang}/stack-slot`, "stack slot lifted as local variable");
        return { kind: "name", name: off >= 0 && (slot[1] === "rbp" || slot[1] === "x29") && off > 0
          ? `stack${off}` : `slot${Math.abs(off)}` };
      }
      const rip = inner.match(/^rip\+([A-Za-z_.$][\w.$]*)$/);
      if (rip) {
        if (addrOf) { once("T1", "x86_64/lea-symbol", "lea of symbol lifted as name (address)"); return { kind: "name", name: rip[1]! }; }
        once("T2", "x86_64/memory-operand", "load from global memory has no IR equivalent");
        return { kind: "native", source: v, lang: arch.lang };
      }
      // lea arithmetic form [base+index*scale+disp]
      if (addrOf) {
        const parts = inner.split(/(?=[+-])/).filter(Boolean);
        let e: Expr | null = null;
        for (const part of parts) {
          const sign = part.startsWith("-") ? -1 : 1;
          const body = part.replace(/^[+-]/, "");
          const mul = body.match(/^([a-z0-9]+)\*(\d+)$/i);
          let term: Expr | null = null;
          if (mul && reg(mul[1]!)) term = { kind: "binary", op: "*", left: { kind: "name", name: reg(mul[1]!)! }, right: { kind: "int", value: parseInt(mul[2]!) } };
          else if (reg(body)) term = { kind: "name", name: reg(body)! };
          else if (/^\d+$/.test(body)) term = { kind: "int", value: parseInt(body) };
          if (!term) { e = null; break; }
          if (sign < 0) term = { kind: "unary", op: "-", expr: term };
          e = e ? { kind: "binary", op: "+", left: e, right: term } : term;
        }
        if (e) { once("T1", `${arch.lang}/lea-arith`, "lea address arithmetic lifted as integer arithmetic"); return e; }
      }
      once("T2", `${arch.lang}/memory-operand`, "memory operand (load/store through pointer) has no IR equivalent");
      return { kind: "native", source: v, lang: arch.lang };
    }
    if (/^[A-Za-z_.$][\w.$]*$/.test(v)) {
      once("T1", `${arch.lang}/symbol`, `symbol ${v} lifted as name`);
      return { kind: "name", name: v };
    }
    once("T2", `${arch.lang}/operand`, `unrecognised operand "${v}"`);
    return { kind: "native", source: v, lang: arch.lang };
  };
  const splitOps = (s: string): string[] => {
    const out: string[] = []; let depth = 0, curS = "";
    for (const c of s) {
      if (c === "[") depth++;
      if (c === "]") depth--;
      if (c === "," && depth === 0) { out.push(curS.trim()); curS = ""; }
      else curS += c;
    }
    if (curS.trim()) out.push(curS.trim());
    return out;
  };
  const pushInstr = (i: Instr) => { if (cur) cur.instrs.push(i); };
  const native = (raw: string, construct: string, msg: string) => {
    once("T2", construct, msg);
    pushInstr({ kind: "native", raw });
  };

  // first pass: collect jump targets to tell fn entries from local labels
  const jumpTargets = new Set<string>();
  for (const m of source.matchAll(/\b(?:j[a-z]+|b(?:\.[a-z]+)?|bl|cbz|cbnz|call)\s+([A-Za-z_.$][\w.$]*)/g))
    if (!/^(call|bl)$/.test(m[0].split(/\s/)[0]!)) jumpTargets.add(m[1]!);

  for (let rawLine of source.split("\n")) {
    let line = rawLine;
    if (isX86) line = line.replace(/;.*$/, "");
    else line = line.replace(/\/\/.*$/, "");
    line = line.trim();
    if (!line || line.startsWith("#")) continue;
    // label(s)
    for (;;) {
      const lm = line.match(/^([A-Za-z_.$][\w.$]*|\d+):\s*(.*)$/);
      if (!lm) break;
      let name = lm[1]!;
      line = lm[2]!.trim();
      if (/^\d+$/.test(name)) {
        const uniq = `.Ln${numericCount++}`;
        numericLabels.set(name, uniq);
        name = uniq;
      }
      const isLocal = name.startsWith(".") || /^L\d+$/.test(name) || jumpTargets.has(name);
      if (!isLocal) {
        cur = { name, instrs: [] };
        fns.push(cur);
      } else {
        if (!cur) { cur = { name: "_main", instrs: [] }; fns.push(cur); }
        pushInstr({ kind: "label", name });
      }
      if (!line) break;
    }
    if (!line) continue;

    if (line.startsWith(".")) {
      const [dir, rest] = [line.split(/\s/)[0]!, line.slice(line.indexOf(" ") + 1)];
      if ([".intel_syntax", ".text", ".globl", ".global", ".type", ".size", ".align",
        ".p2align", ".section", ".file", ".ident", ".cfi_startproc", ".cfi_endproc",
        ".cfi_def_cfa_offset", ".cfi_offset", ".cfi_def_cfa_register", ".arch", ".cpu",
        ".syntax", ".thumb", ".arm", ".hidden", ".weak"].includes(dir)) {
        once("T1", `${arch.lang}/directive`, "assembler directive dropped");
        continue;
      }
      if ((dir === ".set" || dir === ".equ" || dir === ".eqv") && rest.includes(",")) {
        const [n, v] = splitOps(rest);
        const val = imm(v ?? "");
        if (val) { decls.push({ kind: "const", name: n!, type: T.int, value: val, exported: true }); continue; }
      }
      once("T2", `${arch.lang}/data-directive`, `${dir} data/directive not lifted`);
      decls.push({ kind: "native", source: line, lang: arch.lang });
      continue;
    }
    const eq = line.match(/^([A-Za-z_.$][\w.$]*)\s*=\s*(-?\d+|0x[0-9a-fA-F]+)$/);
    if (eq) {
      decls.push({ kind: "const", name: eq[1]!, type: T.int, value: { kind: "int", value: parseInt(eq[2]!) }, exported: true });
      continue;
    }

    if (!cur) { cur = { name: "_main", instrs: [] }; fns.push(cur); }
    const sp = line.search(/\s/);
    const mn = (sp < 0 ? line : line.slice(0, sp)).toLowerCase();
    const ops = sp < 0 ? [] : splitOps(line.slice(sp + 1));
    const dstReg = ops[0] ? reg(ops[0]) : null;
    const dstSlot = ops[0] && /^\[.*\]$/.test(ops[0].replace(/^(byte|word|dword|qword)\s+ptr\s+/i, ""))
      ? operand(ops[0]) : null;
    const dstName = dstReg ?? (dstSlot?.kind === "name" ? dstSlot.name : null);

    if (isX86) {
      const BIN: Record<string, string> = { add: "+", sub: "-", imul: "*", and: "&", or: "|",
        xor: "^", shl: "<<", shr: ">>", sar: ">>" };
      const JCC: Record<string, string> = { je: "eq", jz: "eq", jne: "ne", jnz: "ne", jl: "lt",
        jnge: "lt", jle: "le", jng: "le", jg: "gt", jnle: "gt", jge: "ge", jnl: "ge",
        jb: "lo", jc: "lo", jnae: "lo", jae: "hs", jnc: "hs", jnb: "hs", jbe: "ls", jna: "ls",
        ja: "hi", jnbe: "hi" };
      const SETCC: Record<string, string> = { sete: "eq", setz: "eq", setne: "ne", setnz: "ne",
        setl: "lt", setle: "le", setg: "gt", setge: "ge", setb: "lo", setae: "hs", setbe: "ls", seta: "hi" };
      if (mn === "nop" || mn === "leave") { once("T1", "x86_64/frame", "frame/nop instruction dropped"); continue; }
      if (mn === "ret") { pushInstr({ kind: "ret" }); continue; }
      if (mn === "push") {
        const r = ops[0] ? reg(ops[0]) : null;
        if (r === "rbp") { once("T1", "x86_64/frame", "frame push dropped"); continue; }
        once("T1", "x86_64/stack-push", "push/pop lifted as stack temporaries");
        pushInstr({ kind: "mov", dst: `__stack${stackDepth++}`, src: operand(ops[0]!) });
        continue;
      }
      if (mn === "pop") {
        const r = ops[0] ? reg(ops[0]) : null;
        if (r === "rbp") { once("T1", "x86_64/frame", "frame pop dropped"); continue; }
        if (dstName) pushInstr({ kind: "mov", dst: dstName, src: { kind: "name", name: `__stack${--stackDepth}` } });
        continue;
      }
      if (mn === "mov" || mn === "movzx" || mn === "movsx" || mn === "movsxd") {
        if (mn !== "mov") once("T1", "x86_64/extend", `${mn} lifted as mov; extension width not in IR`);
        const src = operand(ops[1]!);
        if (dstName === "rbp" && src.kind === "name" && src.name === "rsp") { once("T1", "x86_64/frame", "frame setup dropped"); continue; }
        if (dstName === "rsp") { once("T1", "x86_64/frame", "stack adjustment dropped"); continue; }
        if (dstName) pushInstr({ kind: "mov", dst: dstName, src });
        else native(line, "x86_64/memory-operand", "store through pointer has no IR equivalent");
        continue;
      }
      if (mn === "lea" && dstName) { pushInstr({ kind: "mov", dst: dstName, src: operand(ops[1]!, true) }); continue; }
      if (mn in BIN && dstName) {
        if (dstName === "rsp") { once("T1", "x86_64/frame", "stack adjustment dropped"); continue; }
        const a: Expr = ops.length >= 3 ? operand(ops[1]!) : { kind: "name", name: dstName };
        const b = operand(ops[ops.length - 1]!);
        pushInstr({ kind: "bin", op: BIN[mn]!, dst: dstName, a, b });
        continue;
      }
      if ((mn === "inc" || mn === "dec") && dstName) {
        pushInstr({ kind: "bin", op: mn === "inc" ? "+" : "-", dst: dstName,
          a: { kind: "name", name: dstName }, b: { kind: "int", value: 1 } });
        continue;
      }
      if ((mn === "neg" || mn === "not") && dstName) {
        pushInstr({ kind: "mov", dst: dstName,
          src: { kind: "unary", op: mn === "neg" ? "-" : "~", expr: { kind: "name", name: dstName } } });
        continue;
      }
      if (mn === "cmp") { pushInstr({ kind: "cmp", a: operand(ops[0]!), b: operand(ops[1]!) }); continue; }
      if (mn === "test") {
        const a = operand(ops[0]!), b = operand(ops[1]!);
        const same = a.kind === "name" && b.kind === "name" && a.name === b.name;
        pushInstr({ kind: "cmp", a: same ? a : { kind: "binary", op: "&", left: a, right: b }, b: { kind: "int", value: 0 } });
        continue;
      }
      if (mn === "jmp") {
        if (/^[A-Za-z_.$][\w.$]*$/.test(ops[0]!) || /^\d+[bf]$/.test(ops[0]!))
          pushInstr({ kind: "jmp", target: resolveLabel(ops[0]!, numericLabels) });
        else native(line, "x86_64/indirect-jump", "indirect jump has no IR equivalent");
        continue;
      }
      if (mn in JCC) { pushInstr({ kind: "jcc", cond: JCC[mn]!, target: resolveLabel(ops[0]!, numericLabels) }); continue; }
      if (mn in SETCC && dstName) { pushInstr({ kind: "cset", cond: SETCC[mn]!, dst: dstName }); continue; }
      if (mn.startsWith("cmov")) {
        const cond = JCC["j" + mn.slice(4)];
        if (cond && dstName) {
          pushInstr({ kind: "csel", cond, dst: dstName, a: operand(ops[1]!), b: { kind: "name", name: dstName } });
          continue;
        }
      }
      if (mn === "bswap" && dstName) {
        once("T1", "x86_64/bswap", "bswap preserved as bswap() call; byte order not in IR");
        pushInstr({ kind: "mov", dst: dstName, src: { kind: "call",
          callee: { kind: "name", name: "bswap" }, args: [{ kind: "name", name: dstName }] } });
        continue;
      }
      if ((mn === "rol" || mn === "ror") && dstName) {
        once("T1", "x86_64/rotate", `${mn} preserved as ${mn === "rol" ? "rotl" : "rotr"}() call; rotate width not in IR`);
        pushInstr({ kind: "mov", dst: dstName, src: { kind: "call",
          callee: { kind: "name", name: mn === "rol" ? "rotl" : "rotr" },
          args: [{ kind: "name", name: dstName }, operand(ops[1] ?? "1")] } });
        continue;
      }
      if (mn === "xchg" && dstName && reg(ops[1] ?? "")) {
        const other = reg(ops[1]!)!;
        once("T1", "x86_64/xchg", "xchg lifted as swap through a temporary");
        pushInstr({ kind: "mov", dst: "__xchg", src: { kind: "name", name: dstName } });
        pushInstr({ kind: "mov", dst: dstName, src: { kind: "name", name: other } });
        pushInstr({ kind: "mov", dst: other, src: { kind: "name", name: "__xchg" } });
        continue;
      }
      if (mn === "call") {
        if (/^[A-Za-z_.$][\w.$]*$/.test(ops[0]!)) pushInstr({ kind: "call", callee: ops[0]! });
        else native(line, "x86_64/indirect-call", "indirect call has no IR equivalent");
        continue;
      }
      if (mn === "syscall" || mn === "int" || mn === "int3" || mn === "ud2" || mn === "hlt") {
        native(line, "x86_64/trap", `${mn} (kernel/trap entry) has no IR equivalent`); continue;
      }
      if (["idiv", "div", "mul"].includes(mn)) {
        native(line, "x86_64/div-pair", `${mn} uses rdx:rax register pair; not lifted`); continue;
      }
      if (["cdq", "cqo", "cwd", "cbw", "cwde", "cdqe"].includes(mn)) {
        native(line, "x86_64/sign-extend-pair", `${mn} sign-extension into register pair; not lifted`); continue;
      }
      if (/^(xmm|ymm|zmm|movaps|movups|movss|movsd|addss|addsd|mulss|mulsd|pxor)/.test(mn) || /\b[xyz]mm\d+\b/.test(line)) {
        native(line, "x86_64/simd-float", "SIMD/float instruction not in IR subset"); continue;
      }
      native(line, "x86_64/instruction", `instruction ${mn} not in lifted subset`);
      continue;
    }

    // ARM64
    const BIN: Record<string, string> = { add: "+", sub: "-", mul: "*", sdiv: "/", udiv: "/",
      and: "&", orr: "|", eor: "^", lsl: "<<", lsr: ">>", asr: ">>" };
    if (mn === "nop") continue;
    if (mn === "ret") { pushInstr({ kind: "ret" }); continue; }
    if (mn === "mov" && (dstName === "x29" || dstName === "sp")) { once("T1", "arm64/frame", "frame pointer move dropped"); continue; }
    if (mn === "mov" && dstName) { pushInstr({ kind: "mov", dst: dstName, src: operand(ops[1]!) }); continue; }
    if ((mn === "movz" || mn === "movn") && dstName) {
      once("T1", "arm64/mov-wide", `${mn} lifted as mov; wide-immediate assembly not in IR`);
      pushInstr({ kind: "mov", dst: dstName, src: operand(ops[1]!) });
      continue;
    }
    if (mn === "movk") { native(line, "arm64/movk", "movk partial-immediate insert not lifted"); continue; }
    if (mn in BIN && dstName) {
      if (mn === "udiv") once("T1", "arm64/unsigned-div", "udiv lifted as signed /");
      if (dstName === "sp") { once("T1", "arm64/frame", "stack adjustment dropped"); continue; }
      let b = operand(ops[2]!);
      if (ops[3]) { // shifted register: add x0, x1, x2, lsl #3
        const sh = ops[3].trim().split(/\s+/);
        const shiftOp = { lsl: "<<", lsr: ">>", asr: ">>" }[sh[0]!.toLowerCase()];
        if (shiftOp) {
          once("T1", "arm64/shifted-operand", "shifted register operand lifted as shift expression");
          b = { kind: "binary", op: shiftOp, left: b, right: operand(sh[1] ?? "#0") };
        }
      }
      pushInstr({ kind: "bin", op: BIN[mn]!, dst: dstName, a: operand(ops[1]!), b });
      continue;
    }
    if ((mn === "madd" || mn === "msub") && dstName) {
      once("T1", "arm64/madd", `${mn} lifted as multiply-${mn === "madd" ? "add" : "subtract"} expression`);
      pushInstr({ kind: "mov", dst: dstName, src: { kind: "binary", op: mn === "madd" ? "+" : "-",
        left: { kind: "binary", op: "*", left: operand(ops[1]!), right: operand(ops[2]!) },
        right: operand(ops[3]!) } });
      continue;
    }
    if ((mn === "neg" || mn === "mvn") && dstName) {
      pushInstr({ kind: "mov", dst: dstName,
        src: { kind: "unary", op: mn === "neg" ? "-" : "~", expr: operand(ops[1]!) } });
      continue;
    }
    if ((mn === "sxtw" || mn === "uxtw" || mn === "sxtb" || mn === "sxth" || mn === "uxtb" || mn === "uxth") && dstName) {
      once("T1", "arm64/extend", `${mn} lifted as mov; extension width not in IR`);
      pushInstr({ kind: "mov", dst: dstName, src: operand(ops[1]!) });
      continue;
    }
    if (mn === "cmp" || mn === "cmn") {
      const b = operand(ops[1]!);
      pushInstr({ kind: "cmp", a: operand(ops[0]!),
        b: mn === "cmn" ? { kind: "unary", op: "-", expr: b } : b });
      continue;
    }
    if (mn === "tst") {
      pushInstr({ kind: "cmp", a: { kind: "binary", op: "&", left: operand(ops[0]!), right: operand(ops[1]!) },
        b: { kind: "int", value: 0 } });
      continue;
    }
    if (mn === "b") { pushInstr({ kind: "jmp", target: resolveLabel(ops[0]!, numericLabels) }); continue; }
    if (mn.startsWith("b.")) {
      const cond = mn.slice(2);
      if (cond in COND_OP) { pushInstr({ kind: "jcc", cond, target: resolveLabel(ops[0]!, numericLabels) }); continue; }
      native(line, "arm64/cond-branch", `condition ${cond} (flags) not lifted`); continue;
    }
    if ((mn === "cbz" || mn === "cbnz") && dstName) {
      pushInstr({ kind: "jcc", cond: mn === "cbz" ? "eq0" : "ne0", target: resolveLabel(ops[1]!, numericLabels),
        a: { kind: "name", name: dstName } });
      continue;
    }
    if (mn === "csel" && dstName) {
      const cond = ops[3]!.trim().toLowerCase();
      if (cond in COND_OP) { pushInstr({ kind: "csel", cond, dst: dstName, a: operand(ops[1]!), b: operand(ops[2]!) }); continue; }
    }
    if ((mn === "csinc" || mn === "csneg" || mn === "csinv") && dstName) {
      const cond = ops[3]!.trim().toLowerCase();
      if (cond in COND_OP) {
        const b0 = operand(ops[2]!);
        const b: Expr = mn === "csinc"
          ? { kind: "binary", op: "+", left: b0, right: { kind: "int", value: 1 } }
          : { kind: "unary", op: mn === "csneg" ? "-" : "~", expr: b0 };
        once("T1", `arm64/${mn}`, `${mn} lifted as conditional select with ${mn === "csinc" ? "increment" : mn === "csneg" ? "negate" : "invert"} on the false arm`);
        pushInstr({ kind: "csel", cond, dst: dstName, a: operand(ops[1]!), b });
        continue;
      }
    }
    if ((mn === "ror" || mn === "rev" || mn === "clz" || mn === "rbit") && dstName) {
      const fn = { ror: "rotr", rev: "bswap", clz: "clz", rbit: "bit_reverse" }[mn]!;
      once("T1", `arm64/${mn}`, `${mn} preserved as ${fn}() call; width/bit semantics not in IR`);
      pushInstr({ kind: "mov", dst: dstName, src: { kind: "call",
        callee: { kind: "name", name: fn },
        args: mn === "ror" ? [operand(ops[1]!), operand(ops[2]!)] : [operand(ops[1]!)] } });
      continue;
    }
    if ((mn === "ubfx" || mn === "sbfx" || mn === "bfi" || mn === "bfxil") && dstName) {
      once("T1", `arm64/${mn}`, `${mn} bitfield op preserved as ${mn}() call; bit positions not in IR`);
      pushInstr({ kind: "mov", dst: dstName, src: { kind: "call",
        callee: { kind: "name", name: mn }, args: ops.slice(1).map((o) => operand(o)) } });
      continue;
    }
    if (mn === "cset" && dstName) {
      const cond = ops[1]!.trim().toLowerCase();
      if (cond in COND_OP) { pushInstr({ kind: "cset", cond, dst: dstName }); continue; }
    }
    if (mn === "bl") {
      if (/^[A-Za-z_.$][\w.$]*$/.test(ops[0]!)) pushInstr({ kind: "call", callee: ops[0]! });
      else native(line, "arm64/indirect-call", "indirect call has no IR equivalent");
      continue;
    }
    if (mn === "adr" && dstName) {
      once("T1", "arm64/adr-symbol", "adr of symbol lifted as name (address)");
      pushInstr({ kind: "mov", dst: dstName, src: { kind: "name", name: ops[1]!.trim() } });
      continue;
    }
    if (mn === "stp" || mn === "ldp") {
      if (/\bx29\b/.test(line) && /\bx30\b/.test(line)) { once("T1", "arm64/frame", "frame save/restore dropped"); continue; }
      native(line, "arm64/pair-access", "register-pair memory access not lifted"); continue;
    }
    if (mn === "str" || mn === "ldr") {
      const mem = ops.slice(1).join(",").trim();
      // push/pop patterns
      if (mn === "str" && /^\[sp,\s*#-16\]!$/.test(mem) && dstName) {
        once("T1", "arm64/stack-push", "push/pop lifted as stack temporaries");
        pushInstr({ kind: "mov", dst: `__stack${stackDepth++}`, src: { kind: "name", name: dstName } });
        continue;
      }
      if (mn === "ldr" && /^\[sp\],\s*#16$/.test(mem) && dstName) {
        pushInstr({ kind: "mov", dst: dstName, src: { kind: "name", name: `__stack${--stackDepth}` } });
        continue;
      }
      const slotExpr = operand(mem.startsWith("[") ? mem : `[${mem}]`);
      if (mn === "str" && slotExpr.kind === "name" && dstName) {
        pushInstr({ kind: "mov", dst: slotExpr.name, src: { kind: "name", name: dstName } });
        continue;
      }
      if (mn === "ldr" && slotExpr.kind === "name" && dstName) {
        pushInstr({ kind: "mov", dst: dstName, src: slotExpr });
        continue;
      }
      native(line, "arm64/memory-operand", "load/store through pointer has no IR equivalent");
      continue;
    }
    if (["svc", "hlt", "brk", "udf"].includes(mn)) {
      native(line, "arm64/trap", `${mn} (kernel/trap entry) has no IR equivalent`); continue;
    }
    if (mn === "adrp") { native(line, "arm64/adrp", "adrp page-address load not lifted"); continue; }
    if (/^(fadd|fsub|fmul|fdiv|fmov|scvtf|fcvt|ld1|st1|addv)/.test(mn) || /\b[vsdq]\d+\b/.test(line)) {
      native(line, "arm64/simd-float", "SIMD/float instruction not in IR subset"); continue;
    }
    native(line, "arm64/instruction", `instruction ${mn} not in lifted subset`);
  }

  for (const f of fns) decls.push(structureFn(f.name, f.instrs, arch, once));
  return { module: { decls }, losses };
}

function resolveLabel(s: string, numeric: Map<string, string>): string {
  const m = s.trim().match(/^(\d+)[bf]$/);
  if (m) return numeric.get(m[1]!) ?? s.trim();
  return s.trim();
}

/** cmp+jcc pattern structuring: instr list -> IR fn with if/while. */
function structureFn(name: string, instrs: Instr[], arch: Arch, once: Once): Decl {
  const labelPos = new Map<string, number>();
  instrs.forEach((ins, i) => { if (ins.kind === "label") labelPos.set(ins.name, i); });

  const exprNames = (e: Expr, out: Set<string>) =>
    walk(e, (o) => { if (o.kind === "name") out.add(o.name as string); });
  const reads = (ins: Instr): Set<string> => {
    const s = new Set<string>();
    if (ins.kind === "mov") exprNames(ins.src, s);
    if (ins.kind === "bin") { exprNames(ins.a, s); exprNames(ins.b, s); }
    if (ins.kind === "cmp") { exprNames(ins.a, s); exprNames(ins.b, s); }
    if (ins.kind === "jcc" && ins.a) exprNames(ins.a, s);
    if (ins.kind === "csel") { exprNames(ins.a, s); exprNames(ins.b, s); }
    return s;
  };
  const writes = (ins: Instr): string | null =>
    ins.kind === "mov" || ins.kind === "bin" || ins.kind === "csel" || ins.kind === "cset"
      ? ins.dst : ins.kind === "call" ? arch.retReg : null;

  // params: arg regs read before written (keep ABI positions up to highest)
  const written0 = new Set<string>();
  const paramIdx = new Set<number>();
  const allVars = new Set<string>();
  for (const ins of instrs) {
    for (const r of reads(ins)) {
      if (arch.regs.has(r) || /^(slot|stack)\d+$/.test(r) || r.startsWith("__stack")) allVars.add(r);
      const ai = arch.argRegs.indexOf(r);
      if (ai >= 0 && !written0.has(r)) paramIdx.add(ai);
    }
    const w = writes(ins);
    if (w) { written0.add(w); allVars.add(w); }
  }
  const maxParam = paramIdx.size ? Math.max(...paramIdx) : -1;
  const params: Param[] = arch.argRegs.slice(0, maxParam + 1)
    .map((r) => ({ name: r, type: T.int }));
  const paramNames = new Set(params.map((pp) => pp.name));
  const locals = [...allVars].filter((v) => !paramNames.has(v) && v !== "rsp" && v !== "sp" &&
    v !== "rbp" && v !== "x29" && v !== "x30");
  if (params.length)
    once("T1", `${arch.lang}/abi`, `parameters inferred from ${arch.argRegs[0]}.. argument registers (ABI); arity is a heuristic`);
  once("T1", `${arch.lang}/registers`, "registers/stack slots lifted as IR variables; width/flags not in IR");

  const written = new Set<string>(paramNames);
  let pendingCmp: { a: Expr; b: Expr } | null = null;
  const condExpr = (cond: string, a?: Expr): Expr | null => {
    if (cond === "eq0" || cond === "ne0")
      return a ? { kind: "binary", op: cond === "eq0" ? "==" : "!=", left: a, right: { kind: "int", value: 0 } } : null;
    if (!pendingCmp) return null;
    if (["lo", "hs", "ls", "hi"].includes(cond))
      once("T1", `${arch.lang}/unsigned-compare`, "unsigned condition lifted as signed comparison");
    return { kind: "binary", op: COND_OP[cond]!, left: pendingCmp.a, right: pendingCmp.b };
  };

  type Ctx = { breakLabel?: string; continueLabel?: string };
  function seq(start: number, end: number, ctx: Ctx): Stmt[] {
    const out: Stmt[] = [];
    let i = start;
    while (i < end) {
      const ins = instrs[i]!;
      if (ins.kind === "label") {
        // loop? last backward jump to this label within [i, end)
        let j = -1;
        for (let k = i + 1; k < end; k++) {
          const x = instrs[k]!;
          if ((x.kind === "jmp" || x.kind === "jcc") && x.target === ins.name) j = k;
        }
        if (j > i) {
          const tail = instrs[j]!;
          if (tail.kind === "jcc") {
            // while(cond) { body } — cmp immediately before tail jump
            const cmpIns = instrs[j - 1];
            if (cmpIns?.kind === "cmp" || tail.a) {
              if (cmpIns?.kind === "cmp") pendingCmp = { a: cmpIns.a, b: cmpIns.b };
              const cond = condExpr(tail.cond, tail.a);
              const bodyEnd = cmpIns?.kind === "cmp" ? j - 1 : j;
              out.push({ kind: "while", cond: cond ?? { kind: "bool", value: true },
                body: seq(i + 1, bodyEnd, { breakLabel: ctx.breakLabel, continueLabel: ins.name }) });
              i = j + 1;
              continue;
            }
          }
          if (tail.kind === "jmp") {
            // while(!exitCond) pattern: [prelude mov/bin]* cmp; jcc exit;
            // body; jmp top; exit:  — prelude assigns substitute into cond
            let matched = false;
            for (let k = i + 1; k <= Math.min(j - 1, i + 10) && !matched; k++) {
              const c0 = instrs[k];
              let j0 = instrs[k + 1];
              let bodyStart = k + 2;
              if (c0?.kind === "cmp" && j0?.kind === "mov" && instrs[k + 2]?.kind === "jcc") {
                j0 = instrs[k + 2]; // restore of preserved register, dropped
                bodyStart = k + 3;
              }
              if (c0?.kind !== "cmp" || j0?.kind !== "jcc") continue;
              const exitPos = labelPos.get(j0.target);
              if (exitPos !== j + 1) continue;
              const prelude = instrs.slice(i + 1, k);
              if (!prelude.every((x) => x.kind === "mov" || x.kind === "bin")) continue;
              const subst = new Map<string, Expr>();
              const subOnce = (e: Expr): Expr =>
                e.kind === "name" && subst.has(e.name) ? subst.get(e.name)!
                : mapExpr(e, (x) => x.kind === "name" && subst.has(x.name)
                    ? subst.get(x.name)! : x);
              for (const x of prelude) {
                if (x.kind === "mov") subst.set(x.dst, subOnce(x.src));
                else if (x.kind === "bin")
                  subst.set(x.dst, { kind: "binary", op: x.op, left: subOnce(x.a), right: subOnce(x.b) });
              }
              // prelude dsts must not be read-before-written by the body
              // (else dropping the assign changes semantics)
              const restored = bodyStart === k + 3 ? instrs[k + 1] : undefined;
              const unsafe = [...subst.keys()].some((d) => {
                if (restored?.kind === "mov" && restored.dst === d) return false;
                for (let b = bodyStart; b < j; b++) {
                  if (reads(instrs[b]!).has(d)) return true;
                  if (writes(instrs[b]!) === d) return false;
                }
                return false;
              });
              if (unsafe) continue;
              pendingCmp = { a: subOnce(c0.a), b: subOnce(c0.b) };
              const cond = condExpr(COND_NEG[j0.cond]!, j0.a ? subOnce(j0.a) : undefined);
              out.push({ kind: "while", cond: cond ?? { kind: "bool", value: true },
                body: seq(bodyStart, j, { breakLabel: j0.target, continueLabel: ins.name }) });
              i = exitPos + 1;
              matched = true;
            }
            if (matched) continue;
            out.push({ kind: "while", cond: { kind: "bool", value: true },
              body: seq(i + 1, j, { breakLabel: ctx.breakLabel, continueLabel: ins.name }) });
            i = j + 1;
            continue;
          }
        }
        i++;
        continue;
      }
      if (ins.kind === "cmp") { pendingCmp = { a: ins.a, b: ins.b }; i++; continue; }
      if (ins.kind === "mov") {
        if (ins.src.kind === "name" && ins.src.name === ins.dst) { i++; continue; }
        out.push({ kind: "assign", target: { kind: "name", name: ins.dst }, op: "=", value: ins.src });
        written.add(ins.dst); i++; continue;
      }
      if (ins.kind === "bin") {
        out.push({ kind: "assign", target: { kind: "name", name: ins.dst }, op: "=",
          value: { kind: "binary", op: ins.op, left: ins.a, right: ins.b } });
        written.add(ins.dst); i++; continue;
      }
      if (ins.kind === "csel" || ins.kind === "cset") {
        const cond = condExpr(ins.cond);
        if (!cond) {
          once("T2", `${arch.lang}/cond-move`, "conditional move without preceding cmp not lifted");
          out.push({ kind: "native", source: ins.kind, lang: arch.lang });
        } else if (ins.kind === "csel") {
          out.push({ kind: "if", cond,
            then: [{ kind: "assign", target: { kind: "name", name: ins.dst }, op: "=", value: ins.a }],
            else: [{ kind: "assign", target: { kind: "name", name: ins.dst }, op: "=", value: ins.b }] });
        } else {
          out.push({ kind: "if", cond,
            then: [{ kind: "assign", target: { kind: "name", name: ins.dst }, op: "=", value: { kind: "int", value: 1 } }],
            else: [{ kind: "assign", target: { kind: "name", name: ins.dst }, op: "=", value: { kind: "int", value: 0 } }] });
        }
        written.add(ins.dst); i++; continue;
      }
      if (ins.kind === "call") {
        const argIdx = arch.argRegs.map((r, idx) => written.has(r) ? idx : -1);
        const nArgs = argIdx.length ? Math.max(...argIdx) + 1 : 0;
        once("T1", `${arch.lang}/abi-call`, "call arguments inferred from argument registers written so far (ABI heuristic)");
        out.push({ kind: "assign", target: { kind: "name", name: arch.retReg }, op: "=",
          value: { kind: "call", callee: { kind: "name", name: ins.callee },
            args: arch.argRegs.slice(0, nArgs).map((r) => ({ kind: "name", name: r }) as Expr) } });
        written.add(arch.retReg); i++; continue;
      }
      if (ins.kind === "ret") {
        out.push(written.has(arch.retReg) || allVars.has(arch.retReg)
          ? { kind: "return", value: { kind: "name", name: arch.retReg } }
          : { kind: "return" });
        // skip unreachable until next label
        let k = i + 1;
        while (k < end && instrs[k]!.kind !== "label") k++;
        if (k > i + 1 && k >= end)
          once("T2", `${arch.lang}/unreachable`, "instructions after ret with no label not lifted");
        i = k;
        continue;
      }
      if (ins.kind === "jmp") {
        if (ins.target === ctx.continueLabel) out.push({ kind: "continue" });
        else if (ins.target === ctx.breakLabel) out.push({ kind: "break" });
        else if ((labelPos.get(ins.target) ?? -1) >= end || !labelPos.has(ins.target)) {
          once("T1", `${arch.lang}/jump-out`, "jump out of structured region lifted as break");
          out.push({ kind: "break" });
        } else {
          once("T2", `${arch.lang}/goto`, `unstructured jump to ${ins.target} not lifted`);
          out.push({ kind: "native", source: `jmp ${ins.target}`, lang: arch.lang });
        }
        i++; continue;
      }
      if (ins.kind === "jcc") {
        const cond = condExpr(ins.cond, ins.a);
        if (!cond) {
          once("T2", `${arch.lang}/cond-branch`, "conditional branch without preceding cmp not lifted");
          out.push({ kind: "native", source: `jcc ${ins.target}`, lang: arch.lang });
          i++; continue;
        }
        if (ins.target === ctx.continueLabel) {
          out.push({ kind: "if", cond, then: [{ kind: "continue" }] }); i++; continue;
        }
        if (ins.target === ctx.breakLabel) {
          out.push({ kind: "if", cond, then: [{ kind: "break" }] }); i++; continue;
        }
        const targetPos = labelPos.get(ins.target);
        if (targetPos === undefined || targetPos >= end) {
          once("T1", `${arch.lang}/jump-out`, "conditional jump out of structured region lifted as conditional break");
          out.push({ kind: "if", cond, then: [{ kind: "break" }] });
          i++; continue;
        }
        if (targetPos <= i) { // backward, not a recognised loop tail
          once("T2", `${arch.lang}/goto`, `backward jump to ${ins.target} not structured`);
          out.push({ kind: "native", source: `jcc ${ins.target}`, lang: arch.lang });
          i++; continue;
        }
        const neg = condExpr(COND_NEG[ins.cond]!, ins.a)!;
        const beforeTarget = instrs[targetPos - 1];
        if (beforeTarget?.kind === "jmp") {
          const endPos = labelPos.get(beforeTarget.target);
          if (endPos !== undefined && endPos > targetPos && endPos <= end) {
            out.push({ kind: "if", cond: neg,
              then: seq(i + 1, targetPos - 1, ctx),
              else: seq(targetPos + 1, endPos, ctx) });
            i = endPos + 1;
            continue;
          }
        }
        out.push({ kind: "if", cond: neg, then: seq(i + 1, targetPos, ctx) });
        i = targetPos + 1;
        continue;
      }
      if (ins.kind === "native") { out.push({ kind: "native", source: ins.raw, lang: arch.lang }); i++; continue; }
      i++; // nop
    }
    return out;
  }

  const body: Stmt[] = [
    ...locals.map((v): Stmt => ({ kind: "let", name: v, type: T.int, mutable: true })),
    ...seq(0, instrs.length, {}),
  ];
  const hasReturnValue = body.some((s) => s.kind === "return" && s.value);
  return { kind: "fn", name, params, ret: hasReturnValue ? T.int : T.void, body, exported: true };
}

function emitAsm(module: Module, arch: Arch): { code: string; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  const isX86 = arch === X86;
  scanEmit(module, {
    lang: arch.lang, float: false, string: false,
    widthNote: `IR int emitted as 64-bit ${isX86 ? "register" : "x-register"}; bool as 0/1; width not in IR`,
  }, losses);
  walk(module, (o) => {
    if (o.kind === "array") once("T2", `${arch.lang}/array`, "array literal has no register-level equivalent");
    if (o.kind === "member" || o.kind === "index")
      once("T2", `${arch.lang}/memory-access`, "member/index (memory access) has no register-level equivalent in subset");
  });
  once("T1", `${arch.lang}/abi`, `parameters/return via ${arch.argRegs.join(", ")} -> ${arch.retReg} (System V / AAPCS64); stack alignment at calls not guaranteed`);
  const out: string[] = [arch.header];
  const constNames = new Set<string>();
  for (const d of module.decls) if (d.kind === "const") constNames.add(d.name);

  for (const d of module.decls) {
    if (d.kind === "comment") { out.push(`# ${d.text}`); continue; }
    if (d.kind === "const" || d.kind === "enum") {
      const items = d.kind === "const" ? [[d.name, d.value] as const]
        : d.variants.map((v, i) => [v, { kind: "int", value: i } as Expr] as const);
      if (d.kind === "enum") once("T1", `${arch.lang}/enum`, "enum emitted as .set constants");
      for (const [n, v] of items) {
        if (v.kind === "int") out.push(`.set ${n}, ${v.value}`);
        else { once("T2", `${arch.lang}/const`, `constant ${n} is not an integer literal`); out.push(`# slop T2 const ${n}`); }
      }
      continue;
    }
    if (d.kind === "struct") {
      once("T1", `${arch.lang}/struct-layout`,
        `struct ${d.name} emitted as offset comments (8-byte fields assumed); layout not in IR`);
      out.push(`# struct ${d.name}: ${d.fields.map((f, i) => `${f.name}@${i * 8}`).join(", ")}`);
      continue;
    }
    if (d.kind === "import") {
      once("T1", `${arch.lang}/import`, "import emitted as .globl extern symbol");
      out.push(`.globl ${d.source.split("/").pop()}`);
      continue;
    }
    if (d.kind === "alias") { once("T1", `${arch.lang}/alias`, "type alias dropped"); continue; }
    if (d.kind === "native") {
      out.push(d.lang === arch.lang ? d.source : `# slop T2 native ${d.lang}: ${d.source}`);
      continue;
    }
    // fn
    const name = d.name === "_main" ? "main" : d.name;
    if (d.params.length > arch.argRegs.length)
      once("T2", `${arch.lang}/too-many-params`, `more than ${arch.argRegs.length} parameters need stack passing, not in subset`);
    const locals: string[] = [];
    const slotIndex = new Map<string, number>();
    const usedIndex = new Set<number>();
    const slotOf = (n: string): number => {
      const existing = slotIndex.get(n);
      if (existing !== undefined) return existing;
      // slot<N> locals (from lifting) reclaim their original frame offset,
      // aliasing the parameter copy slot when N matches an arg position.
      const m = n.match(/^slot(\d+)$/);
      let idx: number;
      if (m && parseInt(m[1]!) % 8 === 0 && parseInt(m[1]!) > 0) {
        idx = parseInt(m[1]!) / 8 - 1;
        if (usedIndex.has(idx) && ![...slotIndex.entries()].some(([k, v]) => v === idx && d.params.some((pp) => pp.name === k))) {
          idx = 0; while (usedIndex.has(idx)) idx++;
        }
      } else {
        idx = 0; while (usedIndex.has(idx)) idx++;
      }
      slotIndex.set(n, idx);
      usedIndex.add(idx);
      locals.push(n);
      return idx;
    };
    d.params.forEach((pp, i) => { slotIndex.set(pp.name, i); usedIndex.add(i); locals.push(pp.name); });
    walk(d.body, (o) => {
      if (o.kind === "let") slotOf(o.name as string);
      if (o.kind === "assign") {
        const t = o.target as Expr;
        if (t.kind === "name") slotOf(t.name);
      }
      if (o.kind === "forRange") slotOf(o.name as string);
    });
    const lines: string[] = [];
    let labelCount = 0;
    // labels are file-scope in the assembler: prefix with the function
    // name or two functions both defining .L0 fail to assemble
    const newLabel = () => `.L${d.name.replace(/[^A-Za-z0-9_]/g, "_")}_${labelCount++}`;
    const R = arch.retReg;
    // Register-named locals (from lifting asm) stay in their register;
    // scratch TMP avoids clobbering a live register local when possible.
    const callerSaved = isX86
      ? ["rax", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11"]
      : Array.from({ length: 19 }, (_, i) => `x${i}`);
    const regLocals = new Set(locals.filter((n) => callerSaved.includes(n)));
    if (regLocals.size)
      once("T1", `${arch.lang}/register-locals`,
        "register-named locals kept in caller-saved registers; calls/expression scratch may clobber them");
    const TMP = arch.tmpReg; // fixed scratch; register-locals T1 covers clobber
    const loadSlot = (n: string) => {
      if (/^__stack\d+$/.test(n)) {
        lines.push(isX86 ? `  pop ${R}` : `  ldr ${R}, [sp], #16`);
        return;
      }
      if (regLocals.has(n)) {
        if (n !== R) lines.push(`  mov ${R}, ${n}`);
        return;
      }
      const idx = slotOf(n);
      lines.push(isX86 ? `  mov ${R}, [rbp-${8 * (idx + 1)}]` : `  ldr ${R}, [x29, #${-8 * (idx + 1)}]`);
    };
    const storeSlot = (n: string) => {
      if (regLocals.has(n)) {
        if (n !== R) lines.push(`  mov ${n}, ${R}`);
        return;
      }
      const idx = slotOf(n);
      lines.push(isX86 ? `  mov [rbp-${8 * (idx + 1)}], ${R}` : `  str ${R}, [x29, #${-8 * (idx + 1)}]`);
    };
    /** Direct store of a simple value into a slot local via TMP/reg. */
    const directStore = (target: string, value: Expr): boolean => {
      if (/^__stack\d+$/.test(target) && value.kind === "name" && regLocals.has(value.name)) {
        lines.push(isX86 ? `  push ${value.name}` : `  str ${value.name}, [sp, #-16]!`);
        return true;
      }
      if (regLocals.has(target) || !locals.includes(target)) return false;
      const idx = slotOf(target);
      const mem = isX86 ? `[rbp-${8 * (idx + 1)}]` : `[x29, #${-8 * (idx + 1)}]`;
      if (value.kind === "name" && regLocals.has(value.name)) {
        lines.push(isX86 ? `  mov ${mem}, ${value.name}` : `  str ${value.name}, ${mem}`);
        return true;
      }
      if (value.kind === "int") {
        lines.push(isX86 ? `  mov ${TMP}, ${value.value}` : `  mov ${TMP}, #${value.value}`);
        lines.push(isX86 ? `  mov ${mem}, ${TMP}` : `  str ${TMP}, ${mem}`);
        return true;
      }
      if (value.kind === "name" && locals.includes(value.name)) {
        const srcIdx = slotOf(value.name);
        lines.push(isX86 ? `  mov ${TMP}, [rbp-${8 * (srcIdx + 1)}]` : `  ldr ${TMP}, [x29, #${-8 * (srcIdx + 1)}]`);
        lines.push(isX86 ? `  mov ${mem}, ${TMP}` : `  str ${TMP}, ${mem}`);
        return true;
      }
      return false;
    };
    /** Direct move of a simple value into a register local. */
    const directMov = (target: string, value: Expr): boolean => {
      if (!regLocals.has(target)) return false;
      if (value.kind === "int") {
        lines.push(isX86 ? `  mov ${target}, ${value.value}` : `  mov ${target}, #${value.value}`);
        return true;
      }
      if (value.kind === "name" && regLocals.has(value.name)) {
        if (value.name !== target) lines.push(`  mov ${target}, ${value.name}`);
        return true;
      }
      if (value.kind === "name" && /^__stack\d+$/.test(value.name)) {
        lines.push(isX86 ? `  pop ${target}` : `  ldr ${target}, [sp], #16`);
        return true;
      }
      if (value.kind === "name" && locals.includes(value.name)) {
        const idx = slotOf(value.name);
        lines.push(isX86 ? `  mov ${target}, [rbp-${8 * (idx + 1)}]` : `  ldr ${target}, [x29, #${-8 * (idx + 1)}]`);
        return true;
      }
      return false;
    };
    const pushR = () => lines.push(isX86 ? `  push ${R}` : `  str ${R}, [sp, #-16]!`);
    const popTmp = () => lines.push(isX86 ? `  pop ${TMP}` : `  ldr ${TMP}, [sp], #16`);
    const immLoad = (v: number) => {
      if (isX86) lines.push(`  mov ${R}, ${v}`);
      else if (v >= 0 && v <= 4095) lines.push(`  mov ${R}, #${v}`);
      else { once("T1", "arm64/wide-immediate", "wide immediate via ldr =literal pseudo-instruction"); lines.push(`  ldr ${R}, =${v}`); }
    };

    /** Load binary operands: LHS into R, RHS into returned register. */
    function loadOperands(e: Extract<Expr, { kind: "binary" }>): string {
        // simple RHS loads straight into TMP (no push/pop temporaries)
        const simpleRight = e.right.kind === "int" ||
          (e.right.kind === "name" && (locals.includes(e.right.name) || constNames.has(e.right.name)));
        // RHS register local is used in place as the operand register
        let effTmp = e.right.kind === "name" && regLocals.has(e.right.name) &&
          e.op !== "&&" && e.op !== "||" ? e.right.name : TMP;
        const rightRefs = new Set<string>();
        walk(e.right, (o) => { if (o.kind === "name") rightRefs.add(o.name as string); });
        const leftHasCall = JSON.stringify(e.left).includes('"kind":"call"');
        const preserveRight = (rightRefs.has(R) &&
            !(e.left.kind === "name" && e.left.name === R)) ||
          (leftHasCall && [...rightRefs].some((n) => regLocals.has(n)));
        if (preserveRight) {
          // evaluate RHS first, park it, then LHS into R
          evalExpr(e.right); pushR(); evalExpr(e.left);
          lines.push(isX86 ? `  pop ${TMP}` : `  ldr ${TMP}, [sp], #16`);
          effTmp = TMP;
        } else evalExpr(e.left);
        if (preserveRight) { /* RHS already in effTmp */ }
        else if (simpleRight) {
          if (e.right.kind === "int")
            lines.push(isX86 ? `  mov ${effTmp}, ${e.right.value}` : `  mov ${effTmp}, #${e.right.value}`);
          else if (e.right.kind === "name" && regLocals.has(e.right.name)) {
            if (e.right.name !== effTmp) lines.push(`  mov ${effTmp}, ${e.right.name}`);
          } else if (e.right.kind === "name" && locals.includes(e.right.name)) {
            const idx = slotOf(e.right.name);
            lines.push(isX86 ? `  mov ${effTmp}, [rbp-${8 * (idx + 1)}]` : `  ldr ${effTmp}, [x29, #${-8 * (idx + 1)}]`);
          } else if (e.right.kind === "name")
            lines.push(isX86 ? `  mov ${effTmp}, ${e.right.name}` : `  ldr ${effTmp}, =${e.right.name}`);
        } else {
          pushR(); evalExpr(e.right);
          lines.push(`  mov ${TMP}, ${R}`);
          popTmp2();
        }
        return effTmp;
    }

    function evalExpr(e: Expr): void {
      switch (e.kind) {
        case "int": immLoad(e.value); return;
        case "bool": once("T1", `${arch.lang}/bool`, "bool emitted as 0/1"); immLoad(e.value ? 1 : 0); return;
        case "name":
          if (locals.includes(e.name)) loadSlot(e.name);
          else if (constNames.has(e.name)) {
            if (isX86) lines.push(`  mov ${R}, ${e.name}`);
            else lines.push(`  ldr ${R}, =${e.name}`);
          } else {
            once("T1", `${arch.lang}/global-load`, `unknown name ${e.name} emitted as global load`);
            if (isX86) lines.push(`  mov ${R}, [rip+${e.name}]`);
            else lines.push(`  adrp ${R}, ${e.name}`, `  ldr ${R}, [${R}, :lo12:${e.name}]`);
          }
          return;
        case "unary":
          evalExpr(e.expr);
          if (e.op === "-") lines.push(isX86 ? `  neg ${R}` : `  neg ${R}, ${R}`);
          else if (e.op === "~") lines.push(isX86 ? `  not ${R}` : `  mvn ${R}, ${R}`);
          else if (e.op === "!") {
            if (isX86) lines.push(`  cmp ${R}, 0`, `  sete al`, `  movzx ${R}, al`);
            else lines.push(`  cmp ${R}, #0`, `  cset ${R}, eq`);
          } else { once("T2", `${arch.lang}/unary`, `unary ${e.op} not in subset`); }
          return;
        case "binary": {
          const effTmp = loadOperands(e);
          const op = e.op;
          if (op === "&&" || op === "||") {
            if (isX86) lines.push(`  cmp ${R}, 0`, `  setne al`, `  movzx ${R}, al`,
              `  cmp ${TMP}, 0`, `  setne cl`, `  movzx ${TMP}, cl`,
              `  ${op === "&&" ? "and" : "or"} ${R}, ${TMP}`);
            else lines.push(`  cmp ${R}, #0`, `  cset x10, ne`, `  cmp ${TMP}, #0`, `  cset ${TMP}, ne`,
              `  ${op === "&&" ? "and" : "orr"} ${R}, x10, ${TMP}`);
            return;
          }
          const CMP: Record<string, [string, string]> = {
            "==": ["sete", "eq"], "!=": ["setne", "ne"], "<": ["setl", "lt"],
            "<=": ["setle", "le"], ">": ["setg", "gt"], ">=": ["setge", "ge"],
          };
          if (op in CMP) {
            if (isX86) lines.push(`  cmp ${R}, ${effTmp}`, `  ${CMP[op]![0]} al`, `  movzx ${R}, al`);
            else lines.push(`  cmp ${R}, ${effTmp}`, `  cset ${R}, ${CMP[op]![1]}`);
            return;
          }
          if (op === "/" || op === "%" || op === "//") {
            once("T1", `${arch.lang}/div-trap`, "division traps on zero (x86) / yields zero (ARM64); IR semantics differ");
            if (isX86) {
              lines.push(`  cqo`, `  idiv ${effTmp}`);
              if (op === "%") lines.push(`  mov ${R}, rdx`);
            } else if (op === "%") {
              lines.push(`  sdiv x10, ${R}, ${effTmp}`, `  msub ${R}, x10, ${effTmp}, ${R}`);
            } else lines.push(`  sdiv ${R}, ${R}, ${effTmp}`);
            return;
          }
          const BINOP: Record<string, [string, string]> = {
            "+": ["add", "add"], "-": ["sub", "sub"], "*": ["imul", "mul"],
            "&": ["and", "and"], "|": ["or", "orr"], "^": ["xor", "eor"],
            "<<": ["shl", "lsl"], ">>": ["sar", "asr"],
          };
          if (op in BINOP) {
            if (isX86 && (op === "<<" || op === ">>")) {
              if (effTmp !== "rcx") lines.push(`  mov rcx, ${effTmp}`);
              lines.push(`  ${BINOP[op]![0]} ${R}, cl`);
            } else if (isX86) lines.push(`  ${BINOP[op]![0]} ${R}, ${effTmp}`);
            else lines.push(`  ${BINOP[op]![1]} ${R}, ${R}, ${effTmp}`);
            return;
          }
          once("T2", `${arch.lang}/operator`, `operator ${op} not in subset`);
          immLoad(0);
          return;
        }
        case "call": {
          if (e.callee.kind !== "name") {
            once("T2", `${arch.lang}/indirect-call`, "indirect call not in subset");
            immLoad(0); return;
          }
          if (e.args.length > arch.argRegs.length)
            once("T2", `${arch.lang}/too-many-args`, "more args than argument registers");
          const simpleArgs = e.args.every((a) => a.kind === "int" ||
            (a.kind === "name" && locals.includes(a.name))) &&
            e.args.every((a, i) => !(a.kind === "name" && regLocals.has(a.name) &&
              arch.argRegs.includes(a.name) && arch.argRegs[i] !== a.name));
          if (simpleArgs) {
            e.args.slice(0, arch.argRegs.length).forEach((a, i) => {
              if (a.kind === "int")
                lines.push(isX86 ? `  mov ${arch.argRegs[i]}, ${a.value}` : `  mov ${arch.argRegs[i]}, #${a.value}`);
              else if (a.kind === "name" && regLocals.has(a.name)) {
                if (a.name !== arch.argRegs[i]) lines.push(`  mov ${arch.argRegs[i]}, ${a.name}`);
              } else if (a.kind === "name") {
                const idx = slotOf(a.name);
                lines.push(isX86 ? `  mov ${arch.argRegs[i]}, [rbp-${8 * (idx + 1)}]`
                  : `  ldr ${arch.argRegs[i]}, [x29, #${-8 * (idx + 1)}]`);
              }
            });
          } else {
            for (let i = e.args.length - 1; i >= 0; i--) { evalExpr(e.args[i]!); pushR(); }
            for (let i = 0; i < Math.min(e.args.length, arch.argRegs.length); i++)
              lines.push(isX86 ? `  pop ${arch.argRegs[i]}` : `  ldr ${arch.argRegs[i]}, [sp], #16`);
          }
          lines.push(isX86 ? `  call ${e.callee.name}` : `  bl ${e.callee.name}`);
          return;
        }
        default:
          once("T2", `${arch.lang}/expr`, `${e.kind} expression cannot emit as ${arch.name}`);
          immLoad(0);
      }
    }
    // pop into retReg after right operand moved to tmp: stack holds left
    function popTmp2() {
      lines.push(isX86 ? `  pop ${R}` : `  ldr ${R}, [sp], #16`);
    }
    void popTmp;

    /** Jump to label when cond is false; comparisons branch directly. */
    function emitCondJump(cond: Expr, label: string): void {
      const INV: Record<string, [string, string]> = {
        "==": ["jne", "ne"], "!=": ["je", "eq"], "<": ["jge", "ge"],
        "<=": ["jg", "gt"], ">": ["jle", "le"], ">=": ["jl", "lt"],
      };
      // evaluating cond into R must not destroy a live R local
      const preserve = regLocals.has(R) && !(cond.kind === "name" && cond.name === R);
      if (preserve) pushR();
      const restore = () => {
        if (preserve) lines.push(isX86 ? `  pop ${R}` : `  ldr ${R}, [sp], #16`);
      };
      if (cond.kind === "binary" && cond.op in INV) {
        const effTmp = loadOperands(cond);
        lines.push(`  cmp ${R}, ${effTmp}`);
        restore(); // pop/ldr do not affect flags
        lines.push(isX86 ? `  ${INV[cond.op]![0]} ${label}` : `  b.${INV[cond.op]![1]} ${label}`);
        return;
      }
      evalExpr(cond);
      lines.push(isX86 ? `  cmp ${R}, 0` : `  cmp ${R}, #0`);
      restore();
      lines.push(isX86 ? `  je ${label}` : `  b.eq ${label}`);
    }

    const loopStack: { breakL: string; continueL: string }[] = [];
    function emitStmts(ss: Stmt[]): void {
      for (const s of ss) emitStmt(s);
    }
    function emitStmt(s: Stmt): void {
      switch (s.kind) {
        case "let": {
          if (s.init && (directMov(s.name, s.init) || directStore(s.name, s.init))) return;
          if (s.init) {
            const preserve = regLocals.has(R) && s.name !== R;
            if (preserve) pushR();
            evalExpr(s.init); storeSlot(s.name);
            if (preserve) lines.push(isX86 ? `  pop ${R}` : `  ldr ${R}, [sp], #16`);
          }
          else lines.push(`  # let ${s.name} (slot ${slotOf(s.name)})`);
          return;
        }
        case "assign": {
          if (s.target.kind !== "name") {
            once("T2", `${arch.lang}/assign-target`, "assignment to member/index not in subset");
            lines.push(`  # slop T2 assign target`);
            return;
          }
          const value = s.op === "=" ? s.value
            : { kind: "binary", op: s.op.slice(0, -1), left: s.target, right: s.value } as Expr;
          if (directMov(s.target.name, value) || directStore(s.target.name, value)) return;
          const preserve = regLocals.has(R) && s.target.name !== R;
          if (preserve) pushR();
          evalExpr(value); storeSlot(s.target.name);
          if (preserve) lines.push(isX86 ? `  pop ${R}` : `  ldr ${R}, [sp], #16`);
          return;
        }
        case "return":
          if (s.value) evalExpr(s.value);
          lines.push(...epilogue());
          return;
        case "expr": {
          const preserve = regLocals.has(R);
          if (preserve) pushR();
          evalExpr(s.expr);
          if (preserve) lines.push(isX86 ? `  pop ${R}` : `  ldr ${R}, [sp], #16`);
          return;
        }
        case "if": {
          const elseL = newLabel(), endL = newLabel();
          emitCondJump(s.cond, s.else ? elseL : endL);
          emitStmts(s.then);
          if (s.else) {
            lines.push(isX86 ? `  jmp ${endL}` : `  b ${endL}`, `${elseL}:`);
            emitStmts(s.else);
          }
          lines.push(`${endL}:`);
          return;
        }
        case "while": {
          const topL = newLabel(), exitL = newLabel();
          lines.push(`${topL}:`);
          emitCondJump(s.cond, exitL);
          loopStack.push({ breakL: exitL, continueL: topL });
          emitStmts(s.body);
          loopStack.pop();
          lines.push(isX86 ? `  jmp ${topL}` : `  b ${topL}`, `${exitL}:`);
          return;
        }
        case "forRange": {
          evalExpr(s.from); storeSlot(s.name);
          const topL = newLabel(), exitL = newLabel();
          lines.push(`${topL}:`);
          emitCondJump({ kind: "binary", op: s.inclusive ? "<=" : "<",
            left: { kind: "name", name: s.name }, right: s.to }, exitL);
          loopStack.push({ breakL: exitL, continueL: topL });
          emitStmts(s.body);
          loopStack.pop();
          evalExpr({ kind: "binary", op: "+", left: { kind: "name", name: s.name }, right: { kind: "int", value: 1 } });
          storeSlot(s.name);
          lines.push(isX86 ? `  jmp ${topL}` : `  b ${topL}`, `${exitL}:`);
          return;
        }
        case "forC": {
          if (s.init) emitStmt(s.init);
          const topL = newLabel(), exitL = newLabel();
          lines.push(`${topL}:`);
          if (s.cond) emitCondJump(s.cond, exitL);
          loopStack.push({ breakL: exitL, continueL: topL });
          emitStmts(s.body);
          loopStack.pop();
          if (s.step) emitStmt(s.step);
          lines.push(isX86 ? `  jmp ${topL}` : `  b ${topL}`, `${exitL}:`);
          return;
        }
        case "forEach":
          once("T2", `${arch.lang}/for-each`, "for-each cannot emit at register level");
          lines.push(`  # slop T2 for-each ${s.name}`);
          return;
        case "break": case "continue": {
          const ctx = loopStack[loopStack.length - 1];
          if (!ctx) { once("T2", `${arch.lang}/${s.kind}`, `${s.kind} outside loop`); return; }
          lines.push(isX86 ? `  jmp ${s.kind === "break" ? ctx.breakL : ctx.continueL}`
            : `  b ${s.kind === "break" ? ctx.breakL : ctx.continueL}`);
          return;
        }
        case "comment": lines.push(`  # ${s.text}`); return;
        case "native":
          lines.push(s.lang === arch.lang ? `  ${s.source}` : `  # slop T2 native ${s.lang}: ${s.source}`);
          return;
      }
    }
    const frameBytes = Math.ceil(((Math.max(0, ...usedIndex) + 1) * 8) / 16) * 16;
    const epilogue = (): string[] => isX86
      ? ["  leave", "  ret"]
      : ["  mov sp, x29", "  ldp x29, x30, [sp], #16", "  ret"];

    out.push(`.globl ${name}`, `${name}:`);
    if (isX86) {
      lines.push("  push rbp", "  mov rbp, rsp");
      if (frameBytes) lines.push(`  sub rsp, ${frameBytes}`);
    } else {
      lines.push("  stp x29, x30, [sp, #-16]!", "  mov x29, sp");
      if (frameBytes) lines.push(`  sub sp, sp, #${frameBytes}`);
    }
    const regParamCopies: [string, string][] = [];
    d.params.slice(0, arch.argRegs.length).forEach((pp, i) => {
      if (regLocals.has(pp.name)) {
        if (pp.name !== arch.argRegs[i]) regParamCopies.push([pp.name, arch.argRegs[i]!]);
        return;
      }
      const idx = slotOf(pp.name);
      lines.push(isX86 ? `  mov [rbp-${8 * (idx + 1)}], ${arch.argRegs[i]}`
        : `  str ${arch.argRegs[i]}, [x29, #${-8 * (idx + 1)}]`);
    });
    for (const [, srcReg] of regParamCopies)
      lines.push(isX86 ? `  push ${srcReg}` : `  str ${srcReg}, [sp, #-16]!`);
    for (const [dstReg] of [...regParamCopies].reverse())
      lines.push(isX86 ? `  pop ${dstReg}` : `  ldr ${dstReg}, [sp], #16`);
    emitStmts(d.body);
    // fallthrough return if body does not end with ret
    if (!lines[lines.length - 1]?.trim().endsWith("ret")) lines.push(...epilogue());
    out.push(...lines);
  }
  return { code: out.join("\n") + "\n", losses };
}

export const x86_64 = definePreset({
  schema: "slop.preset/1", id: X86.id, name: X86.name, extensions: X86.extensions,
  semantics: SEM.asm,
  lift: (s) => liftAsm(s, X86),
  emit: (m) => emitAsm(m, X86),
});
export const arm64 = definePreset({
  schema: "slop.preset/1", id: ARM64.id, name: ARM64.name, extensions: ARM64.extensions,
  semantics: SEM.asm,
  lift: (s) => liftAsm(s, ARM64),
  emit: (m) => emitAsm(m, ARM64),
});

// ================================================================ WAT =====
// WebAssembly text format. Stack machine -> expression reconstruction;
// block/loop/if + br/br_if structure into while/if. Linear memory, tables,
// SIMD and host imports are explicit T1/T2, never silent.

type Sexpr = string | Sexpr[];

function lexWat(src: string): Sexpr[] {
  const toks: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (src.startsWith(";;", i)) { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (src.startsWith("(;", i)) {
      let depth = 1; i += 2;
      while (i < src.length && depth > 0) {
        if (src.startsWith("(;", i)) { depth++; i += 2; }
        else if (src.startsWith(";)", i)) { depth--; i += 2; }
        else i++;
      }
      continue;
    }
    if (c === "(" || c === ")") { toks.push(c); i++; continue; }
    if (c === '"') {
      let j = i + 1, val = "";
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\" && src[j + 1] === "n") { val += "\n"; j += 2; }
        else if (src[j] === "\\") { val += src[j + 1]; j += 2; }
        else val += src[j++];
      }
      toks.push(JSON.stringify(val)); i = j + 1; continue;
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
      pos++; // )
      return items;
    }
    return t;
  };
  const out: Sexpr[] = [];
  while (pos < toks.length) out.push(parse());
  return out;
}

const WAT_BIN: Record<string, string> = {
  add: "+", sub: "-", mul: "*", div_s: "/", rem_s: "%", and: "&", or: "|", xor: "^",
  shl: "<<", shr_s: ">>", eq: "==", ne: "!=", lt_s: "<", le_s: "<=", gt_s: ">", ge_s: ">=",
  min: "min", max: "max", copysign: "copysign",
};
const WAT_T1_CALLS = new Set(["clz", "ctz", "popcnt", "sqrt", "abs", "ceil", "floor",
  "trunc", "nearest", "wrap_i64", "extend_i32_s", "extend_i32_u", "extend8_s", "extend16_s",
  "extend32_s", "convert_i32_s", "convert_i64_s", "trunc_f64_s", "trunc_f32_s",
  "reinterpret_i32", "reinterpret_i64", "reinterpret_f32", "reinterpret_f64",
  "demote_f64", "promote_f32", "eqz"]);

function liftWat(source: string): { module: Module; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  const top = lexWat(source);
  const decls: Decl[] = [];
  const sigs = new Map<string, { params: number; results: number }>();
  const strip = (s: string) => s.replace(/^\$/, "");
  const isStr = (s: Sexpr): s is string => typeof s === "string" && s.startsWith('"');
  const unstr = (s: string) => JSON.parse(s) as string;
  const watType = (s: string): Type => {
    if (s === "i64") once("T1", "wat/int-width", "i64 lifted as IR int; width not in IR");
    if (s === "f32") once("T1", "wat/float-width", "f32 lifted as IR float; width not in IR");
    if (s === "i32" || s === "i64") return T.int;
    if (s === "f32" || s === "f64") return T.float;
    once("T2", "wat/value-type", `value type ${s} (ref/SIMD) not in IR subset`);
    return T.any;
  };

  // module wrapper or bare fields
  let fields: Sexpr[] = top;
  if (top.length === 1 && Array.isArray(top[0]) && top[0][0] === "module")
    fields = (top[0] as Sexpr[]).slice(1).filter((f) => !(typeof f === "string" && f.startsWith("$")));

  type FnField = { name: string; params: Param[]; ret: Type; locals: string[]; bodyItems: Sexpr[]; exported: boolean };
  const fnFields: FnField[] = [];
  const exports = new Map<string, string>(); // internal name -> export name

  const parseSig = (items: Sexpr[], start: number) => {
    const params: Param[] = [];
    let ret: Type = T.void;
    let i = start;
    for (; i < items.length; i++) {
      const it = items[i]!;
      if (!Array.isArray(it)) break;
      if (it[0] === "param") {
        const rest = it.slice(1) as string[];
        if (rest[0]?.startsWith("$")) params.push({ name: strip(rest[0]), type: watType(rest[1] ?? "i32") });
        else for (const ty of rest) {
          once("T1", "wat/unnamed-param", "unnamed param synthesized as p<index>");
          params.push({ name: `p${params.length}`, type: watType(ty) });
        }
      } else if (it[0] === "result") {
        const rest = it.slice(1) as string[];
        ret = watType(rest[0] ?? "i32");
        if (rest.length > 1) once("T1", "wat/multi-result", "multiple results: only first in IR");
      } else if (it[0] === "type") {
        once("T1", "wat/type-use", "(type $t) signature reference dropped; inline signature used");
      } else break;
    }
    return { params, ret, next: i };
  };

  for (const f of fields) {
    if (!Array.isArray(f) || typeof f[0] !== "string") continue;
    const head = f[0] as string;
    if (head === "export" && isStr(f[1]!) && Array.isArray(f[2])) {
      const kind = (f[2] as Sexpr[])[0];
      const inner = strip(String((f[2] as Sexpr[])[1] ?? ""));
      if (kind === "func") exports.set(inner, unstr(f[1] as string));
      else once("T1", "wat/export", `export of ${String(kind)} dropped`);
      continue;
    }
    if (head === "import") {
      const mod = isStr(f[1]!) ? unstr(f[1] as string) : "?";
      const nm = isStr(f[2]!) ? unstr(f[2] as string) : "?";
      const desc = f[3] as Sexpr[] | undefined;
      once("T1", "wat/host-import", `host import ${mod}.${nm} lifted as import; host semantics not in IR`);
      if (desc?.[0] === "func") {
        const fname = typeof desc[1] === "string" && desc[1].startsWith("$") ? strip(desc[1]) : nm;
        const sig = parseSig(desc, typeof desc[1] === "string" && desc[1].startsWith("$") ? 2 : 1);
        sigs.set(fname, { params: sig.params.length, results: sig.ret.kind === "void" ? 0 : 1 });
        decls.push({ kind: "import", source: `${mod}.${nm}`, names: [fname] });
      } else decls.push({ kind: "import", source: `${mod}.${nm}` });
      continue;
    }
    if (head === "func") {
      let i = 1;
      let name = `func${fnFields.length}`;
      let exported = false;
      if (typeof f[i] === "string" && (f[i] as string).startsWith("$")) name = strip(f[i++] as string);
      while (Array.isArray(f[i]) && (f[i] as Sexpr[])[0] === "export") {
        exported = true;
        exports.set(name, unstr((f[i] as Sexpr[])[1] as string));
        i++;
      }
      if (Array.isArray(f[i]) && (f[i] as Sexpr[])[0] === "import") {
        once("T1", "wat/host-import", `inline import of ${name} lifted as import`);
        const sig = parseSig(f, i + 1);
        sigs.set(name, { params: sig.params.length, results: sig.ret.kind === "void" ? 0 : 1 });
        decls.push({ kind: "import", source: name, names: [name] });
        continue;
      }
      const sig = parseSig(f, i);
      i = sig.next;
      const locals: string[] = [];
      while (Array.isArray(f[i]) && (f[i] as Sexpr[])[0] === "local") {
        const rest = (f[i] as Sexpr[]).slice(1) as string[];
        if (rest[0]?.startsWith("$")) locals.push(strip(rest[0]));
        else for (const _ty of rest) {
          once("T1", "wat/unnamed-local", "unnamed local synthesized as l<index>");
          locals.push(`l${sig.params.length + locals.length}`);
        }
        i++;
      }
      sigs.set(name, { params: sig.params.length, results: sig.ret.kind === "void" ? 0 : 1 });
      fnFields.push({ name, params: sig.params, ret: sig.ret, locals, bodyItems: f.slice(i), exported });
      continue;
    }
    if (head === "global") {
      let i = 1;
      let name = `global${decls.length}`;
      if (typeof f[i] === "string" && (f[i] as string).startsWith("$")) name = strip(f[i++] as string);
      let type: Type = T.int;
      const tyItem = f[i];
      if (Array.isArray(tyItem) && tyItem[0] === "mut") {
        type = watType(String(tyItem[1]));
        once("T1", "wat/mutable-global", `mutable global ${name} lifted as const; writes not modelled`);
        i++;
      } else if (typeof tyItem === "string") { type = watType(tyItem); i++; }
      const initItems = f.slice(i);
      const value = initItems.length ? watConstExpr(initItems, once) : { kind: "int", value: 0 } as Expr;
      decls.push({ kind: "const", name, type, value, exported: true });
      continue;
    }
    if (head === "memory") {
      // Linear memory bridges to an IR array named `memory`: load/store
      // become memory[addr] index/assign (byte addressing + access width
      // are T1, reported at each access). Page count is not in IR.
      once("T1", "wat/linear-memory",
        "linear memory lifted as IR array `memory`; page count/limits not in IR");
      decls.push({ kind: "const", name: "memory", type: T.array(T.int),
        value: { kind: "array", items: [] }, exported: true });
      continue;
    }
    if (head === "type") {
      once("T1", "wat/type-decl", "function type declaration dropped; signatures inline in IR");
      continue;
    }
    if (["table", "elem", "data", "start", "tag"].includes(head)) {
      once("T2", `wat/${head}`, `${head} section has no IR equivalent`);
      decls.push({ kind: "native", source: `(${head} ...)`, lang: "wat" });
      continue;
    }
    once("T2", "wat/field", `module field ${head} not lifted`);
    decls.push({ kind: "native", source: `(${head} ...)`, lang: "wat" });
  }

  for (const ff of fnFields) {
    const localNames = [...ff.params.map((pp) => pp.name), ...ff.locals];
    const body = watSeq(ff.bodyItems, {
      sigs, localNames, once, labels: [],
    });
    // leftover stack value = implicit return
    const lets = new Map(ff.locals.map((n) =>
      [n, { kind: "let", name: n, type: T.int, mutable: true } as Extract<Stmt, { kind: "let" }>] as const));
    const rest = [...body.stmts];
    while (rest[0]?.kind === "assign" && rest[0].op === "=" &&
           rest[0].target.kind === "name" && lets.has(rest[0].target.name) &&
           !lets.get(rest[0].target.name)!.init) {
      lets.get(rest[0].target.name)!.init = rest[0].value;
      rest.shift();
    }
    const stmts: Stmt[] = [...lets.values(), ...rest];
    if (body.stack.length && ff.ret.kind !== "void")
      stmts.push({ kind: "return", value: body.stack[body.stack.length - 1]! });
    else if (body.stack.length)
      once("T1", "wat/stack-leftover", "values left on stack at end of void function dropped");
    decls.push({ kind: "fn", name: ff.name, params: ff.params, ret: ff.ret,
      body: stmts, exported: ff.exported || exports.has(ff.name) });
  }
  if (exports.size)
    once("T1", "wat/export", "exports lifted as exported flag; export names not in IR");
  return { module: { decls }, losses };
}

function watConstExpr(items: Sexpr[], once: Once): Expr {
  const first = items[0];
  if (Array.isArray(first) && typeof first[0] === "string" && first[0].endsWith(".const")) {
    const v = String(first[1]);
    return first[0].startsWith("f")
      ? { kind: "float", value: parseFloat(v) }
      : { kind: "int", value: parseInt(v) };
  }
  if (typeof first === "string" && first.endsWith(".const"))
    return { kind: "int", value: parseInt(String(items[1])) };
  once("T1", "wat/global-init", "global initializer approximated as 0");
  return { kind: "int", value: 0 };
}

type WatCtx = {
  sigs: Map<string, { params: number; results: number }>;
  localNames: string[];
  once: Once;
  labels: { name: string; kind: "block" | "loop" }[];
};

/** Flat/folded instruction sequence -> stmts + residual value stack. */
function watSeq(items: Sexpr[], ctx: WatCtx): { stmts: Stmt[]; stack: Expr[] } {
  const stmts: Stmt[] = [];
  const stack: Expr[] = [];
  const once = ctx.once;
  const pop = (): Expr => stack.pop() ?? { kind: "int", value: 0 };
  const localName = (s: string): string => {
    if (s.startsWith("$")) return s.slice(1);
    const idx = parseInt(s);
    return ctx.localNames[idx] ?? `l${idx}`;
  };

  const instr = (op: string, arg?: string): void => {
    const [ty, base] = op.includes(".") ? op.split(".", 2) as [string, string] : ["", op];
    if (base === "const") {
      const v = arg ?? "0";
      stack.push(ty.startsWith("f")
        ? { kind: "float", value: parseFloat(v) }
        : { kind: "int", value: parseInt(v) });
      return;
    }
    if (ty === "i64" || ty === "f32")
      once("T1", "wat/int-width", `${ty} arithmetic lifted as IR int/float; width not in IR`);
    if (base in WAT_BIN) {
      const b = pop(), a = pop();
      const mapped = WAT_BIN[base]!;
      if (["min", "max", "copysign"].includes(mapped)) {
        once("T1", "wat/float-op", `${op} preserved as ${mapped}() call`);
        stack.push({ kind: "call", callee: { kind: "name", name: mapped }, args: [a, b] });
      } else {
        if (base === "div_s" || base === "rem_s")
          once("T1", "wat/div-trap", "div/rem trap on zero in Wasm; IR division semantics differ");
        stack.push({ kind: "binary", op: mapped, left: a, right: b });
      }
      return;
    }
    if (base === "div_u" || base === "rem_u" || base === "shr_u" ||
        base === "lt_u" || base === "le_u" || base === "gt_u" || base === "ge_u") {
      const b = pop(), a = pop();
      once("T1", "wat/unsigned-op", `${op} lifted as signed operation`);
      const mapped = { div_u: "/", rem_u: "%", shr_u: ">>", lt_u: "<", le_u: "<=", gt_u: ">", ge_u: ">=" }[base]!;
      stack.push({ kind: "binary", op: mapped, left: a, right: b });
      return;
    }
    if (WAT_T1_CALLS.has(base) || WAT_T1_CALLS.has(op)) {
      const a = pop();
      if (base === "eqz") {
        stack.push({ kind: "binary", op: "==", left: a, right: { kind: "int", value: 0 } });
      } else {
        once("T1", "wat/conversion", `${op} preserved as call; conversion semantics not in IR`);
        stack.push({ kind: "call", callee: { kind: "name", name: base }, args: [a] });
      }
      return;
    }
    switch (op) {
      case "local.get": stack.push({ kind: "name", name: localName(arg ?? "0") }); return;
      case "local.set": {
        const v = pop();
        stmts.push({ kind: "assign", target: { kind: "name", name: localName(arg ?? "0") }, op: "=", value: v });
        return;
      }
      case "local.tee": {
        const v = pop();
        const n = localName(arg ?? "0");
        stmts.push({ kind: "assign", target: { kind: "name", name: n }, op: "=", value: v });
        stack.push({ kind: "name", name: n });
        return;
      }
      case "global.get":
        once("T1", "wat/global", "global access preserved as name; module state not in IR");
        stack.push({ kind: "name", name: (arg ?? "").replace(/^\$/, "") });
        return;
      case "global.set": {
        const v = pop();
        once("T1", "wat/global", "global write preserved as assignment; module state not in IR");
        stmts.push({ kind: "assign", target: { kind: "name", name: (arg ?? "").replace(/^\$/, "") }, op: "=", value: v });
        return;
      }
      case "call": {
        const callee = (arg ?? "").replace(/^\$/, "");
        const sig = ctx.sigs.get(callee);
        if (!sig) once("T1", "wat/unknown-call", `call to unknown ${callee}: arity guessed from stack`);
        const nArgs = sig?.params ?? 0;
        const args: Expr[] = [];
        for (let i = 0; i < nArgs; i++) args.unshift(pop());
        const call: Expr = { kind: "call", callee: { kind: "name", name: callee }, args };
        if (sig && sig.results === 0) stmts.push({ kind: "expr", expr: call });
        else stack.push(call);
        return;
      }
      case "drop": {
        const v = pop();
        if (v.kind === "call") stmts.push({ kind: "expr", expr: v });
        else once("T1", "wat/drop", "dropped pure value");
        return;
      }
      case "return": {
        // value (if any) is whatever the caller left; handled by stack at seq end
        stmts.push({ kind: "return", value: stack.length ? pop() : undefined });
        return;
      }
      case "nop": return;
      case "select": {
        const c = pop(), b = pop(), a = pop();
        once("T1", "wat/select", "select bridged to select(a, b, cond) call");
        stack.push({ kind: "call", callee: { kind: "name", name: "select" }, args: [a, b, c] });
        return;
      }
      case "br": case "br_if": {
        const target = (arg ?? "").replace(/^\$/, "");
        const label = [...ctx.labels].reverse().find((l) => l.name === target) ??
          ctx.labels[ctx.labels.length - 1 - (parseInt(arg ?? "0") || 0)];
        const jump: Stmt = label?.kind === "loop" ? { kind: "continue" } : { kind: "break" };
        if (op === "br_if") {
          const c = pop();
          stmts.push({ kind: "if", cond: c, then: [jump] });
        } else stmts.push(jump);
        return;
      }
      case "unreachable":
        once("T2", "wat/unreachable", "unreachable (trap) has no IR equivalent");
        stmts.push({ kind: "native", source: "unreachable", lang: "wat" });
        return;
      default: {
        if (/^(i32|i64|f32|f64)\.load/.test(op)) {
          const addr = pop();
          once("T1", "wat/memory-index",
            `${op} lifted as memory[addr]; byte addressing/access width/sign-extension not in IR`);
          stack.push({ kind: "index", object: { kind: "name", name: "memory" }, index: addr });
          return;
        }
        if (/^(i32|i64|f32|f64)\.store/.test(op)) {
          const v = pop(), addr = pop();
          once("T1", "wat/memory-index",
            `${op} lifted as memory[addr] = v; byte addressing/access width not in IR`);
          stmts.push({ kind: "assign",
            target: { kind: "index", object: { kind: "name", name: "memory" }, index: addr },
            op: "=", value: v });
          return;
        }
        if (op === "memory.size" || op === "memory.grow") {
          once("T1", "wat/memory-size",
            `${op} preserved as ${op.replace(".", "_")}() call; page semantics not in IR`);
          stack.push({ kind: "call", callee: { kind: "name", name: op.replace(".", "_") },
            args: op === "memory.grow" ? [pop()] : [] });
          return;
        }
        if (op.startsWith("memory.") ||
            op.includes("atomic") || ty === "v128" || op.startsWith("ref.") ||
            op === "call_indirect" || op === "return_call") {
          once("T2", "wat/memory", `${op} (linear memory/table/SIMD) has no IR equivalent`);
          if (base.startsWith("store") || op === "memory.copy" || op === "memory.fill") { pop(); pop(); }
          else if (base.startsWith("load")) { pop(); stack.push({ kind: "native", source: op, lang: "wat" }); }
          stmts.push({ kind: "native", source: op, lang: "wat" });
          return;
        }
        once("T2", "wat/instruction", `instruction ${op} not in lifted subset`);
        stmts.push({ kind: "native", source: op, lang: "wat" });
      }
    }
  };

  let i = 0;
  while (i < items.length) {
    const it = items[i]!;
    if (typeof it === "string") {
      if (it === "block" || it === "loop" || it === "if") {
        // flat form: collect until matching end (else splits if)
        let depth = 1, j = i + 1;
        let elseAt = -1;
        while (j < items.length && depth > 0) {
          const x = items[j];
          if (x === "block" || x === "loop" || x === "if") depth++;
          else if (x === "end") { depth--; if (depth === 0) break; }
          else if (x === "else" && depth === 1) elseAt = j;
          j++;
        }
        let k = i + 1;
        let label = "";
        if (typeof items[k] === "string" && (items[k] as string).startsWith("$")) label = (items[k++] as string).slice(1);
        // optional (result ..) / (param ..) folded sig
        let hasResult = false;
        while (Array.isArray(items[k]) && ["result", "param"].includes((items[k] as Sexpr[])[0] as string)) {
          if ((items[k] as Sexpr[])[0] === "result") hasResult = true;
          k++;
        }
        const thenItems = items.slice(k, elseAt >= 0 ? elseAt : j);
        const elseItems = elseAt >= 0 ? items.slice(elseAt + 1, j) : undefined;
        emitStructured(it, label, hasResult, thenItems, elseItems);
        i = j + 1;
        continue;
      }
      if (it === "end" || it === "else") { i++; continue; }
      // instruction with optional immediate
      const needsArg = /^(local\.|global\.|call$|br$|br_if$|\w+\.const$)/.test(it);
      instr(it, needsArg ? String(items[i + 1] ?? "") : undefined);
      i += needsArg ? 2 : 1;
      continue;
    }
    // folded form
    const head = it[0];
    if (head === "block" || head === "loop" || head === "if") {
      let k = 1;
      let label = "";
      if (typeof it[k] === "string" && (it[k] as string).startsWith("$")) label = (it[k++] as string).slice(1);
      let hasResult = false;
      const condItems: Sexpr[] = [];
      let thenItems: Sexpr[] | undefined;
      let elseItems: Sexpr[] | undefined;
      for (; k < it.length; k++) {
        const part = it[k]!;
        if (Array.isArray(part) && part[0] === "result") { hasResult = true; continue; }
        if (Array.isArray(part) && part[0] === "param") continue;
        if (Array.isArray(part) && part[0] === "then") { thenItems = part.slice(1); continue; }
        if (Array.isArray(part) && part[0] === "else") { elseItems = part.slice(1); continue; }
        condItems.push(part);
      }
      if (head === "if" && thenItems === undefined) {
        // folded if without then: remaining items are then-branch, cond on stack
        thenItems = condItems;
        emitStructured("if", label, hasResult, thenItems, elseItems);
      } else if (head === "if") {
        for (const c of condItems) {
          const sub = watSeq([c], ctx);
          stmts.push(...sub.stmts);
          stack.push(...sub.stack);
        }
        emitStructured("if", label, hasResult, thenItems ?? [], elseItems);
      } else {
        emitStructured(head, label, hasResult, condItems, undefined);
      }
      i++;
      continue;
    }
    if (typeof head === "string") {
      // folded instruction: operands first, then the instruction
      const needsArg = /^(local\.|global\.|call$|br$|br_if$|\w+\.const$)/.test(head);
      const operands = needsArg ? it.slice(2) : it.slice(1);
      for (const operand of operands) {
        const sub = watSeq([operand], ctx);
        stmts.push(...sub.stmts);
        stack.push(...sub.stack);
      }
      instr(head, needsArg ? String(it[1] ?? "") : undefined);
      i++;
      continue;
    }
    i++;
  }
  return { stmts, stack };

  function emitStructured(kind: string, label: string, hasResult: boolean,
    thenItems: Sexpr[], elseItems?: Sexpr[]): void {
    if (kind === "if") {
      const cond = pop();
      const then = watSeq(thenItems, ctx);
      const els = elseItems ? watSeq(elseItems, ctx) : undefined;
      stmts.push(...[]);
      if (hasResult && then.stack.length && els?.stack.length) {
        once("T1", "wat/if-result", "if with result bridged to select() call");
        stmts.push(...then.stmts, ...(els?.stmts ?? []));
        stack.push({ kind: "call", callee: { kind: "name", name: "select" },
          args: [then.stack[then.stack.length - 1]!, els.stack[els.stack.length - 1]!, cond] });
        return;
      }
      stmts.push({ kind: "if", cond, then: then.stmts, else: els?.stmts });
      if (then.stack.length) stack.push(then.stack[then.stack.length - 1]!);
      return;
    }
    const labelName = label || `__block${ctx.labels.length}`;
    const inner = watSeq(thenItems, {
      ...ctx, labels: [...ctx.labels, { name: labelName, kind: kind as "block" | "loop" }],
    });
    const targetsLabel = JSON.stringify(inner.stmts).includes('"break"') ||
      JSON.stringify(inner.stmts).includes('"continue"');
    if (!targetsLabel && !hasResult) {
      // block/loop executed once, no branch to it: inline
      stmts.push(...inner.stmts);
      stack.push(...inner.stack);
      return;
    }
    once("T1", "wat/block-loop", `${kind} structured as while(true) with break/continue${hasResult ? "; value carried by br not captured" : ""}`);
    const body = [...inner.stmts];
    if (hasResult && inner.stack.length) {
      const tmp = `__result_${labelName}`;
      body.push({ kind: "assign", target: { kind: "name", name: tmp }, op: "=",
        value: inner.stack[inner.stack.length - 1]! });
      stack.push({ kind: "name", name: tmp });
    }
    body.push({ kind: "break" });
    stmts.push({ kind: "while", cond: { kind: "bool", value: true }, body });
  }
}

function emitWat(module: Module): { code: string; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  scanEmit(module, {
    lang: "wat", float: true, string: false,
    widthNote: "IR int/float emitted as Wasm i32/f64; width not in IR",
  }, losses);
  const defined = new Set(module.decls.filter((d) => d.kind === "fn").map((d) => d.name));
  const definedRet = new Map(module.decls.filter((d) => d.kind === "fn")
    .map((d) => [(d as { name: string }).name, (d as { ret?: Type }).ret?.kind] as const));
  const globalNames = new Set(module.decls.filter((d) => d.kind === "const" || d.kind === "enum")
    .flatMap((d) => d.kind === "const" ? [d.name] : d.variants));
  const unknownCalls = new Map<string, number>();
  walk(module, (o) => {
    if (o.kind === "call") {
      const callee = o.callee as Expr;
      if (callee.kind === "name" && !defined.has(callee.name) && callee.name !== "select")
        unknownCalls.set(callee.name, Math.max(unknownCalls.get(callee.name) ?? 0,
          (o.args as Expr[]).length));
    }
    if ((o.kind === "array" && Array.isArray(o.items) && (o.items as unknown[]).length > 0) || o.kind === "member" ||
        (o.kind === "index" && (o.object as Expr).kind !== "name"))
      once("T2", "wat/memory-access", "array/member/index needs linear memory layout, not synthesized");
    if (o.kind === "index" && (o.object as { name?: string }).name === "memory")
      once("T1", "wat/memory-index", "memory[addr] emitted as i32.load; access width not in IR");
  });

  const out: string[] = ["(module"];
  for (const [name, arity] of unknownCalls) {
    once("T1", "wat/host-import", `unknown callee ${name} emitted as host import "slop".${name}`);
    out.push(`  (import "slop" "${name}" (func $${name}${" (param i32)".repeat(arity)} (result i32)))`);
  }

  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        once("T1", "wat/host-import", "import emitted as host import");
        out.push(`  (import "slop" "${d.source.split(".").pop()}" (func $${d.names?.[0] ?? d.source.split(".").pop()}))`);
        break;
      case "const": {
        if (d.name === "memory" && d.value.kind === "array") {
          once("T1", "wat/linear-memory", "IR array `memory` emitted as 1-page linear memory");
          out.push(`  (memory (export "memory") 1)`);
          break;
        }
        const isFloat = d.type?.kind === "float" || d.value.kind === "float";
        const v = d.value.kind === "int" || d.value.kind === "float" ? d.value.value : 0;
        if (d.value.kind !== "int" && d.value.kind !== "float")
          once("T2", "wat/const", `constant ${d.name} is not a numeric literal`);
        out.push(`  (global $${d.name} ${isFloat ? "f64" : "i32"} (${isFloat ? "f64" : "i32"}.const ${v}))`);
        break;
      }
      case "enum":
        once("T1", "wat/enum", "enum emitted as immutable globals");
        d.variants.forEach((v, i) => out.push(`  (global $${v} i32 (i32.const ${i}))`));
        break;
      case "struct":
        once("T2", "wat/struct", "struct needs Wasm GC or linear-memory layout; not synthesized");
        out.push(`  ;; slop T2 struct ${d.name} { ${d.fields.map((f) => f.name).join(", ")} }`);
        break;
      case "alias":
        once("T1", "wat/alias", "type alias dropped");
        break;
      case "comment": out.push(`  ;; ${d.text}`); break;
      case "native":
        out.push(d.lang === "wat" ? `  ${d.source}` : `  ;; slop T2 native ${d.lang}: ${d.source}`);
        break;
      case "fn": {
        const locals = new Set<string>();
        walk(d.body, (o) => {
          if (o.kind === "let") locals.add(o.name as string);
          if (o.kind === "assign" && (o.target as Expr).kind === "name")
            locals.add((o.target as { name: string }).name);
          if (o.kind === "forRange") locals.add(o.name as string);
        });
        for (const pp of d.params) locals.delete(pp.name);
        const paramStr = d.params.map((pp) =>
          `(param $${pp.name} ${pp.type?.kind === "float" ? "f64" : "i32"})`).join(" ");
        const resultStr = d.ret && d.ret.kind !== "void"
          ? ` (result ${d.ret.kind === "float" ? "f64" : "i32"})` : "";
        const localStr = [...locals].map((n) => `(local $${n} i32)`).join(" ");
        const lines: string[] = [];
        let labelCount = 0;
        const loopStack: { breakL: string; continueL: string }[] = [];

        const expr = (e: Expr): string => {
          switch (e.kind) {
            case "int": return `(i32.const ${e.value})`;
            case "float": return `(f64.const ${e.value})`;
            case "bool": once("T1", "wat/bool", "bool emitted as i32 0/1"); return `(i32.const ${e.value ? 1 : 0})`;
            case "name": return globalNames.has(e.name) ? `(global.get $${e.name})` : `(local.get $${e.name})`;
            case "index":
              if (e.object.kind === "name" && e.object.name === "memory")
                return `(i32.load ${expr(e.index)})`;
              once("T2", "wat/memory-access", "index of non-memory value needs a layout");
              return "(i32.const 0)";
            case "unary":
              if (e.op === "-") return `(i32.sub (i32.const 0) ${expr(e.expr)})`;
              if (e.op === "!") return `(i32.eqz ${expr(e.expr)})`;
              if (e.op === "~") return `(i32.xor ${expr(e.expr)} (i32.const -1))`;
              once("T2", "wat/unary", `unary ${e.op} not in subset`);
              return "(i32.const 0)";
            case "binary": {
              const fl = isFloatExpr(e.left) || isFloatExpr(e.right);
              const ty = fl ? "f64" : "i32";
              const OPS: Record<string, string> = {
                "+": "add", "-": "sub", "*": "mul", "/": fl ? "div" : "div_s",
                "%": "rem_s", "&": "and", "|": "or", "^": "xor", "<<": "shl", ">>": "shr_s",
                "==": "eq", "!=": "ne", "<": fl ? "lt" : "lt_s", "<=": fl ? "le" : "le_s",
                ">": fl ? "gt" : "gt_s", ">=": fl ? "ge" : "ge_s",
              };
              if (e.op === "&&" || e.op === "||") {
                once("T1", "wat/logical", `${e.op} emitted as i32.${e.op === "&&" ? "and" : "or"} on normalized operands (no short-circuit)`);
                const norm = (x: Expr) => `(i32.ne ${expr(x)} (i32.const 0))`;
                return `(i32.${e.op === "&&" ? "and" : "or"} ${norm(e.left)} ${norm(e.right)})`;
              }
              if (e.op === "/" || e.op === "%")
                once("T1", "wat/div-trap", "div/rem trap on zero in Wasm");
              const mapped = OPS[e.op];
              if (!mapped) {
                once("T2", "wat/operator", `operator ${e.op} not in subset`);
                return "(i32.const 0)";
              }
              return `(${ty}.${mapped} ${expr(e.left)} ${expr(e.right)})`;
            }
            case "call":
              if (e.callee.kind === "name" && e.callee.name === "select" && e.args.length === 3)
                return `(select ${expr(e.args[0]!)} ${expr(e.args[1]!)} ${expr(e.args[2]!)})`;
              if (e.callee.kind === "name")
                return `(call $${e.callee.name}${e.args.map((a) => " " + expr(a)).join("")})`;
              once("T2", "wat/indirect-call", "indirect call needs table, not synthesized");
              return "(i32.const 0)";
            default:
              once("T2", "wat/expr", `${e.kind} expression cannot emit as WAT`);
              return "(i32.const 0)";
          }
        };

        const emitStmts = (ss: Stmt[], depth: number): void => {
          for (const s of ss) emitStmt(s, depth);
        };
        const emitStmt = (s: Stmt, depth: number): void => {
          const pad = "  ".repeat(depth);
          switch (s.kind) {
            case "let":
              if (s.init) lines.push(`${pad}(local.set $${s.name} ${expr(s.init)})`);
              return;
            case "assign": {
              if (s.target.kind === "index" && s.target.object.kind === "name" &&
                  s.target.object.name === "memory" && s.op === "=") {
                once("T1", "wat/memory-index", "memory[addr] = v emitted as i32.store; access width not in IR");
                lines.push(`${pad}(i32.store ${expr(s.target.index)} ${expr(s.value)})`);
                return;
              }
              if (s.target.kind !== "name") {
                once("T2", "wat/assign-target", "assignment to member/index needs linear memory");
                lines.push(`${pad};; slop T2 assign target`);
                return;
              }
              const value = s.op === "=" ? s.value
                : { kind: "binary", op: s.op.slice(0, -1), left: s.target, right: s.value } as Expr;
              lines.push(`${pad}(local.set $${s.target.name} ${expr(value)})`);
              return;
            }
            case "return":
              lines.push(s.value ? `${pad}(return ${expr(s.value)})` : `${pad}(return)`);
              return;
            case "expr":
              lines.push(s.expr.kind === "call" &&
                definedRet.get((s.expr.callee as { name?: string }).name ?? "") === "void"
                ? `${pad}${expr(s.expr)}`
                : `${pad}(drop ${expr(s.expr)})`);
              return;
            case "if":
              lines.push(`${pad}(if ${expr(s.cond)}`);
              lines.push(`${pad}  (then`);
              emitStmts(s.then, depth + 2);
              lines.push(`${pad}  )`);
              if (s.else) {
                lines.push(`${pad}  (else`);
                emitStmts(s.else, depth + 2);
                lines.push(`${pad}  )`);
              }
              lines.push(`${pad})`);
              return;
            case "while": {
              const n = labelCount++;
              lines.push(`${pad}(block $exit${n}`);
              lines.push(`${pad}  (loop $top${n}`);
              lines.push(`${pad}    (br_if $exit${n} (i32.eqz ${expr(s.cond)}))`);
              loopStack.push({ breakL: `exit${n}`, continueL: `top${n}` });
              emitStmts(s.body, depth + 2);
              loopStack.pop();
              lines.push(`${pad}    (br $top${n})`);
              lines.push(`${pad}  )`);
              lines.push(`${pad})`);
              return;
            }
            case "forRange": {
              lines.push(`${pad}(local.set $${s.name} ${expr(s.from)})`);
              emitStmt({ kind: "while",
                cond: { kind: "binary", op: s.inclusive ? "<=" : "<",
                  left: { kind: "name", name: s.name }, right: s.to },
                body: [...s.body,
                  { kind: "assign", target: { kind: "name", name: s.name }, op: "+=",
                    value: { kind: "int", value: 1 } }] }, depth);
              return;
            }
            case "forC": {
              if (s.init) emitStmt(s.init, depth);
              emitStmt({ kind: "while", cond: s.cond ?? { kind: "bool", value: true },
                body: [...s.body, ...(s.step ? [s.step] : [])] }, depth);
              return;
            }
            case "forEach":
              once("T2", "wat/for-each", "for-each cannot emit without memory layout");
              lines.push(`${pad};; slop T2 for-each ${s.name}`);
              return;
            case "break": case "continue": {
              const ctx = loopStack[loopStack.length - 1];
              if (!ctx) { once("T2", `wat/${s.kind}`, `${s.kind} outside loop`); return; }
              lines.push(`${pad}(br $${s.kind === "break" ? ctx.breakL : ctx.continueL})`);
              return;
            }
            case "comment": lines.push(`${pad};; ${s.text}`); return;
            case "native":
              lines.push(s.lang === "wat" ? `${pad}${s.source}` : `${pad};; slop T2 native ${s.lang}: ${s.source}`);
              return;
          }
        };
        emitStmts(d.body, 2);
        out.push(`  (func $${d.name}${d.exported ? ` (export "${d.name}")` : ""}${paramStr ? " " + paramStr : ""}${resultStr}${localStr ? " " + localStr : ""}`);
        out.push(...lines);
        out.push("  )");
        break;
      }
    }
  }
  out.push(")");
  return { code: out.join("\n") + "\n", losses };
}

export const webassembly = definePreset({
  schema: "slop.preset/1", id: "lang/wat", name: "WebAssembly", extensions: ["wat"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "manual" },
  lift: liftWat,
  emit: emitWat,
});

// ================================================================ HDL =====
// Verilog/SystemVerilog, VHDL, Chisel. Modules/entities become IR fns
// (inputs = params, single output = return); clocking, concurrency and
// synthesis semantics are T1/T2, never silent. Chisel is a Scala-embedded
// DSL: this preset lifts the Chisel subset only — general Scala belongs to
// the Scala preset, and .scala stays registered to it (use name "chisel").

type HTok = { kind: "ident" | "num" | "str" | "punct" | "comment" | "eof"; value: string; line: number };

function lexHdl(src: string, lang: string): HTok[] {
  const toks: HTok[] = [];
  let i = 0, line = 1;
  const OPS = ["===", "!==", "=/=", "++", "--", "==", "!=", "<=", ">=", "&&", "||", "**",
    "<<", ">>", ":=", "=>", "..=", "..", "##", "+&", "-&", "->", "<-", "::", "<>",
    ";", ",", ":", ".", "(", ")", "[", "]", "{", "}", "+", "-", "*", "/", "%",
    "&", "|", "^", "~", "!", "<", ">", "=", "?", "#", "@", "'", "$"];
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (lang === "vhdl" && src.startsWith("--", i)) {
      let j = i; while (j < src.length && src[j] !== "\n") j++;
      toks.push({ kind: "comment", value: src.slice(i + 2, j).trim(), line }); i = j; continue;
    }
    if (lang !== "vhdl" && src.startsWith("//", i)) {
      let j = i; while (j < src.length && src[j] !== "\n") j++;
      toks.push({ kind: "comment", value: src.slice(i + 2, j).trim(), line }); i = j; continue;
    }
    if (src.startsWith("/*", i)) {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      line += src.slice(i, stop).split("\n").length - 1;
      toks.push({ kind: "comment", value: src.slice(i + 2, end < 0 ? stop : end).trim(), line });
      i = stop; continue;
    }
    if (c === '"') {
      let j = i + 1, val = "";
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\") { val += src[j + 1]; j += 2; } else val += src[j++];
      }
      toks.push({ kind: "str", value: val, line }); i = j + 1; continue;
    }
    // VHDL character literal '1' / '0'
    if (lang === "vhdl" && c === "'" && src[i + 2] === "'" && /[01xXzZ]/.test(src[i + 1] ?? "")) {
      const v = src[i + 1]!;
      toks.push({ kind: "num", value: v === "1" ? "1" : v === "0" ? "0" : "NaN", line });
      i += 3; continue;
    }
    if (/[0-9]/.test(c) || (c === "'" && /[sS]?[bBoOdDhH]/.test(src.slice(i + 1, i + 3)))) {
      const rest = src.slice(i);
      let m: RegExpMatchArray | null;
      if ((m = rest.match(/^(\d[\d_]*)?'[sS]?([bBoOdDhH])([0-9a-fA-FxXzZ_?]+)/))) {
        const digits = m[3]!.replace(/_/g, "");
        const radix = { b: 2, o: 8, d: 10, h: 16 }[m[2]!.toLowerCase()]!;
        const val = /[xXzZ?]/.test(digits) ? "NaN" : String(parseInt(digits, radix));
        toks.push({ kind: "num", value: val, line }); i += m[0].length; continue;
      }
      if ((m = rest.match(/^(\d+)#([0-9a-fA-F_]+)#/))) {
        toks.push({ kind: "num", value: String(parseInt(m[2]!.replace(/_/g, ""), parseInt(m[1]!))), line });
        i += m[0].length; continue;
      }
      if ((m = rest.match(/^\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d+)?/))) {
        toks.push({ kind: "num", value: m[0].replace(/_/g, ""), line }); i += m[0].length; continue;
      }
    }
    if (/[A-Za-z_$]/.test(c) || c === "`") { // _ included for Scala wildcard
      let j = i + (c === "`" ? 1 : 0);
      while (j < src.length && /[\w$]/.test(src[j]!)) j++;
      toks.push({ kind: "ident", value: src.slice(c === "`" ? i + 1 : i, j), line });
      i = j; continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) { toks.push({ kind: "punct", value: op, line }); i += op.length; continue; }
    i++;
  }
  toks.push({ kind: "eof", value: "", line });
  return toks;
}

type HOp = { prec: number; ir: string };
const HDL_OPS: Record<string, Record<string, HOp>> = {
  verilog: {
    "||": { prec: 1, ir: "||" }, "&&": { prec: 2, ir: "&&" }, "|": { prec: 3, ir: "|" },
    "^": { prec: 4, ir: "^" }, "&": { prec: 5, ir: "&" },
    "==": { prec: 6, ir: "==" }, "!=": { prec: 6, ir: "!=" },
    "===": { prec: 6, ir: "==" }, "!==": { prec: 6, ir: "!=" },
    "<": { prec: 7, ir: "<" }, "<=": { prec: 7, ir: "<=" },
    ">": { prec: 7, ir: ">" }, ">=": { prec: 7, ir: ">=" },
    "<<": { prec: 8, ir: "<<" }, ">>": { prec: 8, ir: ">>" },
    "+": { prec: 9, ir: "+" }, "-": { prec: 9, ir: "-" },
    "*": { prec: 10, ir: "*" }, "/": { prec: 10, ir: "/" }, "%": { prec: 10, ir: "%" },
    "**": { prec: 11, ir: "**" },
  },
  vhdl: {
    or: { prec: 1, ir: "||" }, xor: { prec: 1, ir: "^" },
    nor: { prec: 1, ir: "nor" }, xnor: { prec: 1, ir: "xnor" },
    and: { prec: 2, ir: "&&" }, nand: { prec: 2, ir: "nand" },
    "=": { prec: 3, ir: "==" }, "/=": { prec: 3, ir: "!=" },
    "<": { prec: 3, ir: "<" }, "<=": { prec: 3, ir: "<=" },
    ">": { prec: 3, ir: ">" }, ">=": { prec: 3, ir: ">=" },
    sll: { prec: 4, ir: "<<" }, srl: { prec: 4, ir: ">>" },
    sla: { prec: 4, ir: "<<" }, sra: { prec: 4, ir: ">>" },
    rol: { prec: 4, ir: "rol" }, ror: { prec: 4, ir: "ror" },
    "+": { prec: 5, ir: "+" }, "-": { prec: 5, ir: "-" }, "&": { prec: 5, ir: "cat" },
    "*": { prec: 6, ir: "*" }, "/": { prec: 6, ir: "/" },
    mod: { prec: 6, ir: "%" }, rem: { prec: 6, ir: "%" },
    "**": { prec: 7, ir: "**" },
  },
  chisel: {
    "||": { prec: 1, ir: "||" }, "&&": { prec: 2, ir: "&&" },
    "===": { prec: 3, ir: "==" }, "=/=": { prec: 3, ir: "!=" },
    "==": { prec: 3, ir: "==" }, "!=": { prec: 3, ir: "!=" },
    "<": { prec: 4, ir: "<" }, "<=": { prec: 4, ir: "<=" },
    ">": { prec: 4, ir: ">" }, ">=": { prec: 4, ir: ">=" },
    "|": { prec: 5, ir: "|" }, "^": { prec: 6, ir: "^" }, "&": { prec: 7, ir: "&" },
    "<<": { prec: 8, ir: "<<" }, ">>": { prec: 8, ir: ">>" },
    "+": { prec: 9, ir: "+" }, "-": { prec: 9, ir: "-" },
    "+&": { prec: 9, ir: "+" }, "-&": { prec: 9, ir: "-" },
    "*": { prec: 10, ir: "*" }, "/": { prec: 10, ir: "/" }, "%": { prec: 10, ir: "%" },
    "##": { prec: 11, ir: "cat" },
  },
};

class HP {
  pos = 0;
  constructor(public toks: HTok[], public lang: string, public once: Once) {}
  peek(k = 0): HTok { return this.toks[Math.min(this.pos + k, this.toks.length - 1)]!; }
  next(): HTok { return this.toks[this.pos++]!; }
  eof(): boolean { return this.peek().kind === "eof"; }
  is(v: string): boolean {
    return this.lang === "vhdl"
      ? this.peek().value.toLowerCase() === v.toLowerCase()
      : this.peek().value === v;
  }
  match(v: string): boolean { if (this.is(v)) { this.pos++; return true; } return false; }
  expect(v: string): void {
    if (!this.match(v))
      throw new Error(`${this.lang}: expected "${v}" got "${this.peek().value}" line ${this.peek().line}`);
  }
  ident(): string {
    const t = this.next();
    if (t.kind !== "ident") throw new Error(`${this.lang}: expected name got "${t.value}" line ${t.line}`);
    return this.lang === "vhdl" ? t.value.toLowerCase() : t.value;
  }
  skipBalanced(open: string, close: string): string {
    let depth = 0; const parts: string[] = [];
    do { const v = this.next().value; if (v === open) depth++; if (v === close) depth--; parts.push(v); }
    while (depth > 0 && !this.eof());
    return parts.join(" ");
  }
  skipToSemi(): string {
    const parts: string[] = [];
    while (!this.eof() && !this.is(";")) parts.push(this.next().value);
    this.match(";");
    return parts.join(" ");
  }

  parseExpr(minPrec = 0): Expr {
    return this.parseRest(this.parseUnary(), minPrec);
  }
  parseRest(lhs: Expr, minPrec: number): Expr {
    const ops = HDL_OPS[this.lang]!;
    for (;;) {
      if (this.lang === "verilog" && this.is("?") && minPrec === 0) {
        this.next();
        const a = this.parseExpr();
        this.expect(":");
        const b = this.parseExpr();
        this.once("T1", "verilog/ternary", "?: bridged to select(a, b, cond) call");
        lhs = { kind: "call", callee: { kind: "name", name: "select" }, args: [a, b, lhs] };
        continue;
      }
      const raw = this.lang === "vhdl" ? this.peek().value.toLowerCase() : this.peek().value;
      const op = ops[raw];
      if (!op || op.prec < minPrec) return lhs;
      this.next();
      if (raw === "===" || raw === "!==")
        this.once("T1", "verilog/case-equality", `${raw} (4-state equality) lifted as ${op.ir}`);
      if (raw === "+&" || raw === "-&")
        this.once("T1", "chisel/widening-op", `${raw} widening arithmetic lifted as ${op.ir}; width growth not in IR`);
      const rhs = this.parseExpr(op.ir === "**" ? op.prec : op.prec + 1);
      if (op.ir === "cat") {
        this.once("T1", `${this.lang}/concat`, "bit concatenation bridged to cat(a, b) call");
        lhs = { kind: "call", callee: { kind: "name", name: "cat" }, args: [lhs, rhs] };
      } else if (op.ir === "nor" || op.ir === "nand" || op.ir === "xnor") {
        const inner = op.ir === "nor" ? "||" : op.ir === "nand" ? "&&" : "^";
        lhs = { kind: "unary", op: "!", expr: { kind: "binary", op: inner, left: lhs, right: rhs } };
      } else if (op.ir === "rol" || op.ir === "ror") {
        this.once("T2", "vhdl/rotate", `${raw} rotate has no IR equivalent`);
        lhs = { kind: "call", callee: { kind: "name", name: raw }, args: [lhs, rhs] };
      } else {
        lhs = { kind: "binary", op: op.ir, left: lhs, right: rhs };
      }
    }
  }
  parseUnary(): Expr {
    const t = this.peek();
    const v = this.lang === "vhdl" ? t.value.toLowerCase() : t.value;
    if (["!", "~", "-", "+"].includes(v)) {
      this.next();
      const e = this.parseUnary();
      return v === "+" ? e : { kind: "unary", op: v === "~" && this.lang === "chisel" ? "~" : v, expr: e };
    }
    if (v === "not") { this.next(); return { kind: "unary", op: "!", expr: this.parseUnary() }; }
    if (v === "abs") {
      this.next();
      this.once("T1", "vhdl/abs", "abs preserved as call");
      return { kind: "call", callee: { kind: "name", name: "abs" }, args: [this.parseUnary()] };
    }
    if (v === "++" || v === "--") { // not lexed; kept for safety
      this.next();
      return { kind: "binary", op: v === "++" ? "+=" : "-=", left: this.parseUnary(), right: { kind: "int", value: 1 } };
    }
    return this.parsePostfix(this.parsePrimary());
  }
  parsePostfix(e: Expr): Expr {
    for (;;) {
      if (this.is(".") && this.peek(1).kind === "ident") {
        this.next();
        const field = this.ident();
        if (this.lang === "chisel" && ["U", "S", "W", "B"].includes(field)) {
          this.once("T1", "chisel/literal-width", `.${field} literal width/type not in IR`);
          if (this.is("(")) this.skipBalanced("(", ")"); // 0.U(8.W) width
          if (e.kind === "string" && /^[01]+$/.test(e.value))
            e = { kind: "int", value: parseInt(e.value, 2) };
          continue;
        }
        if (this.lang === "chisel" && e.kind === "name" && e.name === "io") {
          this.once("T1", "chisel/io", "io.<port> lifted as plain name; port direction not in IR");
          e = { kind: "name", name: field };
          continue;
        }
        e = { kind: "member", object: e, name: field };
        continue;
      }
      if (this.is("[")) {
        this.next();
        const idx = this.parseExpr();
        if (this.match(":")) {
          const lo = this.parseExpr();
          this.expect("]");
          this.once("T1", `${this.lang}/part-select`, "part-select [hi:lo] bridged to part_select(x, hi, lo) call");
          e = { kind: "call", callee: { kind: "name", name: "part_select" }, args: [e, idx, lo] };
        } else {
          this.expect("]");
          this.once("T1", `${this.lang}/bit-select`, "bit/index select lifted as IR index; width not in IR");
          e = { kind: "index", object: e, index: idx };
        }
        continue;
      }
      if (this.is("(")) {
        this.next();
        const args: Expr[] = [];
        if (!this.is(")")) {
          do {
            if (this.is(".") && this.peek(1).kind === "ident" && this.peek(2).value === "(") {
              this.next(); this.ident(); this.expect("(");
              args.push(this.parseExpr()); this.expect(")");
              this.once("T1", `${this.lang}/named-arg`, "named argument lifted positionally");
            } else if (this.peek().kind === "ident" && this.peek(1).value === "=>") {
              this.ident(); this.expect("=>");
              args.push(this.parseExpr());
              this.once("T1", `${this.lang}/named-arg`, "named association lifted positionally");
            } else args.push(this.parseExpr());
          } while (this.match(","));
        }
        this.expect(")");
        // Chisel Mux/Cat/Fill renames to IR-neutral calls
        if (this.lang === "chisel" && e.kind === "name" && e.name === "Mux" && args.length === 3) {
          this.once("T1", "chisel/mux", "Mux(cond, a, b) bridged to select(a, b, cond)");
          e = { kind: "call", callee: { kind: "name", name: "select" }, args: [args[1]!, args[2]!, args[0]!] };
        } else if (this.lang === "chisel" && e.kind === "name" &&
                   (e.name === "RegNext" || e.name === "WireDefault") && args.length >= 1) {
          // Registered delay / defaulted wire bridge to the driven value;
          // the clock edge (and reset/init value) is reported, not hidden.
          this.once("T1", e.name === "RegNext" ? "chisel/reg-next" : "chisel/wire-default",
            `${e.name}(x${args.length > 1 ? ", init" : ""}) bridged to x; ` +
            (e.name === "RegNext" ? "one-cycle registered delay + init value not in IR"
                                  : "default value when undriven not in IR"));
          e = args[0]!;
        } else if (this.lang === "chisel" && e.kind === "name" && e.name === "Cat") {
          this.once("T1", "chisel/concat", "Cat(...) bridged to cat(...) call");
          e = { kind: "call", callee: { kind: "name", name: "cat" }, args };
        } else {
          e = { kind: "call", callee: e, args };
        }
        continue;
      }
      if (this.lang === "vhdl" && this.is("'") && this.peek(1).kind === "ident") {
        this.next();
        const attr = this.ident();
        if (attr === "event" || attr === "stable") {
          this.once("T2", "vhdl/event-attribute", `'${attr} (event semantics) has no IR equivalent`);
          e = { kind: "native", source: `'${attr}`, lang: "vhdl" };
        } else if (this.is("(")) {
          // qualified expression type'(...)
          this.next();
          const inner = this.parseExpr();
          this.expect(")");
          this.once("T1", "vhdl/qualified-expr", "qualified expression lifted as value");
          e = inner;
        } else {
          this.once("T1", "vhdl/attribute", `'${attr} preserved as attr_${attr}() call`);
          e = { kind: "call", callee: { kind: "name", name: `attr_${attr}` }, args: [e] };
        }
        continue;
      }
      if (this.is("++") || this.is("--")) {
        const op = this.next().value;
        e = { kind: "binary", op: op === "++" ? "+=" : "-=", left: e, right: { kind: "int", value: 1 } };
        continue;
      }
      return e;
    }
  }
  parsePrimary(): Expr {
    const t = this.next();
    if (t.kind === "num") {
      if (t.value === "NaN") {
        this.once("T2", `${this.lang}/x-z-literal`, "X/Z (unknown/high-impedance) literal has no IR equivalent");
        return { kind: "native", source: "x/z", lang: this.lang };
      }
      return /[.eE]/.test(t.value)
        ? { kind: "float", value: parseFloat(t.value) }
        : { kind: "int", value: parseInt(t.value) };
    }
    if (t.kind === "str") {
      if (this.lang === "vhdl" && /^[01]+$/.test(t.value)) {
        this.once("T1", "vhdl/bit-string", "bit-string literal lifted as integer; width not in IR");
        return { kind: "int", value: parseInt(t.value, 2) };
      }
      return { kind: "string", value: t.value };
    }
    if (t.value === "(") {
      // VHDL aggregate (others => '0') / (a => b, ...)
      if (this.lang === "vhdl" && this.peek().kind === "ident" && this.peek(1).value === "=>") {
        let depth = 1;
        while (depth > 0 && !this.eof()) {
          const v = this.next().value;
          if (v === "(") depth++;
          if (v === ")") depth--;
        }
        this.once("T2", "vhdl/aggregate", "aggregate literal has no IR equivalent");
        return { kind: "native", source: "(aggregate)", lang: "vhdl" };
      }
      const e = this.parseExpr();
      this.expect(")");
      return this.parsePostfix(e);
    }
    if (t.value === "{" && this.lang === "verilog") {
      const first = this.parseExpr();
      if (this.is("{")) { // replication {4{a}}
        this.skipBalanced("{", "}");
        this.expect("}");
        this.once("T2", "verilog/replication", "replication {n{x}} has no IR equivalent");
        return { kind: "native", source: "{replication}", lang: "verilog" };
      }
      const items = [first];
      while (this.match(",")) items.push(this.parseExpr());
      this.expect("}");
      this.once("T1", "verilog/concat", "concatenation {a, b} lifted as array literal");
      return { kind: "array", items };
    }
    if (t.value === "$") {
      const name = this.ident();
      if (this.is("(")) this.skipBalanced("(", ")");
      this.once("T2", "verilog/system-task", `$${name} system task/function has no IR equivalent`);
      return { kind: "native", source: `$${name}`, lang: "verilog" };
    }
    if (t.kind === "ident") {
      const v = this.lang === "vhdl" ? t.value.toLowerCase() : t.value;
      if (v === "true") return { kind: "bool", value: true };
      if (v === "false") return { kind: "bool", value: false };
      return { kind: "name", name: v };
    }
    throw new Error(`${this.lang}: unexpected "${t.value}" line ${t.line}`);
  }
}

// ---------------------------------------------------------- Verilog lift

const VERILOG_TYPES: Record<string, Type> = {
  reg: T.int, wire: T.int, logic: T.int, bit: T.int, integer: T.int, int: T.int,
  longint: T.int, shortint: T.int, byte: T.int, time: T.int, genvar: T.int,
  real: T.float, shortreal: T.float, string: T.string, event: T.any,
};

function liftVerilog(source: string): { module: Module; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  let src = source;
  if (/^\s*`/m.test(src)) {
    once("T1", "verilog/compiler-directive", "`timescale/`define/`ifdef directives dropped");
    src = src.replace(/^\s*`.*$/gm, "");
  }
  if (/#\s*\d/.test(src)) once("T2", "verilog/delay", "#delay timing control has no IR equivalent");
  const p = new HP(lexHdl(src, "verilog"), "verilog", once);
  const decls: Decl[] = [];

  /** Optional [hi:lo] range + signed/unsigned; returns width note flag. */
  const skipRange = (): void => {
    if (p.is("signed") || p.is("unsigned")) {
      once("T1", "verilog/signedness", "signed/unsigned lifted as IR int");
      p.next();
    }
    if (p.is("[")) {
      p.skipBalanced("[", "]");
      once("T1", "verilog/width", "bit width [hi:lo] not in IR int");
    }
  };
  const parseType = (): Type => {
    if (p.is("struct") || p.is("union")) {
      p.next(); if (p.is("packed")) p.next();
      p.skipBalanced("{", "}");
      once("T1", "verilog/packed-struct-type", "inline packed struct type lifted as named");
      return T.named("Struct");
    }
    if (p.is("enum")) {
      p.next(); skipRange(); p.skipBalanced("{", "}");
      once("T1", "verilog/enum-type", "inline enum type lifted as named");
      return T.named("Enum");
    }
    const name = p.ident();
    skipRange();
    if (p.is("[")) { p.skipBalanced("[", "]"); return T.array(VERILOG_TYPES[name] ?? T.named(name)); }
    return VERILOG_TYPES[name] ?? T.named(name);
  };
  const isTypeStart = (): boolean =>
    p.peek().kind === "ident" && (p.peek().value in VERILOG_TYPES ||
      ["signed", "unsigned", "struct", "enum", "const", "var"].includes(p.peek().value) ||
      (/^[A-Z]/.test(p.peek().value) && p.peek(1).kind === "ident"));

  function parsePortList(): { params: Param[]; outputs: { name: string; type: Type }[] } {
    const params: Param[] = [];
    const outputs: { name: string; type: Type }[] = [];
    p.expect("(");
    if (p.match(")")) return { params, outputs };
    let dir = "input";
    do {
      if (p.is("input") || p.is("output") || p.is("inout") || p.is("ref")) {
        dir = p.next().value;
        if (dir === "inout") once("T1", "verilog/inout-port", "inout port lifted as input; bidirectional semantics not in IR");
      }
      if (p.is("wire") || p.is("reg") || p.is("logic") || p.is("var")) {
        // could be type or net kind before type: peek ahead
        if (p.peek(1).kind === "ident" && !(p.peek(1).value in VERILOG_TYPES) &&
            !["signed", "unsigned"].includes(p.peek(1).value)) {
          // logic name / wire name: type is the kind itself
        }
      }
      let type: Type = T.int;
      if (isTypeStart() && p.peek(1).kind === "ident" || p.peek().value in VERILOG_TYPES ||
          ["signed", "unsigned"].includes(p.peek().value)) {
        type = parseType();
      } else skipRange();
      const name = p.ident();
      if (p.is("[")) { p.skipBalanced("[", "]"); type = T.array(type); }
      if (p.match("=")) p.parseExpr();
      if (dir === "output") outputs.push({ name, type });
      else params.push({ name, type });
    } while (p.match(","));
    p.expect(")");
    return { params, outputs };
  }

  function parseStmt(): Stmt[] {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
    if (p.match(";")) return [];
    if (p.is("begin")) {
      p.next();
      if (p.match(":")) p.ident();
      const body: Stmt[] = [];
      while (!p.is("end") && !p.eof()) body.push(...parseStmt());
      p.expect("end");
      return body;
    }
    if (p.is("if")) {
      p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")");
      const then = parseStmt();
      const els = p.match("else") ? parseStmt() : undefined;
      return [{ kind: "if", cond, then, else: els }];
    }
    if (p.is("case") || p.is("casex") || p.is("casez")) {
      const kw = p.next().value;
      if (kw !== "case") {
        once("T2", "verilog/casex-z", `${kw} (don't-care matching) not lifted`);
        if (p.is("(")) p.skipBalanced("(", ")");
        while (!p.is("endcase") && !p.eof()) p.next();
        p.match("endcase");
        return [{ kind: "native", source: `${kw} ... endcase`, lang: "verilog" }];
      }
      p.expect("("); const scrut = p.parseExpr(); p.expect(")");
      once("T1", "verilog/case", "case bridged to if/else chain");
      const arms: { cond?: Expr; body: Stmt[] }[] = [];
      while (!p.is("endcase") && !p.eof()) {
        let cond: Expr | undefined;
        if (p.match("default")) { p.match(":"); }
        else {
          const labels = [p.parseExpr()];
          while (p.match(",")) labels.push(p.parseExpr());
          p.expect(":");
          cond = labels.map((l): Expr => ({ kind: "binary", op: "==", left: scrut, right: l }))
            .reduce((a, b) => ({ kind: "binary", op: "||", left: a, right: b }));
        }
        const body: Stmt[] = [];
        // arm body: statements until next label/default/endcase — heuristic:
        // single statement (begin/end block counts as one)
        body.push(...parseStmt());
        arms.push({ cond, body });
      }
      p.expect("endcase");
      let chain: Stmt[] | undefined;
      for (let i = arms.length - 1; i >= 0; i--) {
        const arm = arms[i]!;
        if (!arm.cond) chain = arm.body;
        else chain = [{ kind: "if", cond: arm.cond, then: arm.body, else: chain }];
      }
      return chain ?? [];
    }
    if (p.is("for")) {
      p.next(); p.expect("(");
      let init: Stmt | undefined;
      if (!p.is(";")) init = parseSimple();
      p.expect(";");
      const cond = p.is(";") ? undefined : p.parseExpr();
      p.expect(";");
      let step: Stmt | undefined;
      if (!p.is(")")) step = parseSimple();
      p.expect(")");
      return [{ kind: "forC", init, cond, step, body: parseStmt() }];
    }
    if (p.is("while")) {
      p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")");
      return [{ kind: "while", cond, body: parseStmt() }];
    }
    if (p.is("repeat")) {
      p.next(); p.expect("("); const n = p.parseExpr(); p.expect(")");
      once("T1", "verilog/repeat", "repeat(n) bridged to for-range");
      return [{ kind: "forRange", name: "__repeat", from: { kind: "int", value: 0 }, to: n, body: parseStmt() }];
    }
    if (p.is("forever")) {
      p.next();
      once("T1", "verilog/forever", "forever bridged to while(true)");
      return [{ kind: "while", cond: { kind: "bool", value: true }, body: parseStmt() }];
    }
    if (p.is("return")) {
      p.next();
      const v = p.is(";") ? undefined : p.parseExpr();
      p.match(";");
      return [{ kind: "return", value: v }];
    }
    if (p.is("break") || p.is("continue")) {
      const kw = p.next().value; p.match(";");
      return [{ kind: kw as "break" }];
    }
    if (p.is("#")) { // delay control
      p.next(); if (p.peek().kind === "num") p.next();
      else if (p.is("(")) p.skipBalanced("(", ")");
      once("T2", "verilog/delay", "#delay timing control has no IR equivalent");
      return [{ kind: "native", source: "#delay", lang: "verilog" }, ...parseStmt()];
    }
    if (p.is("wait") || p.is("fork") || p.is("disable") || p.is("->")) {
      const kw = p.next().value;
      const raw = p.skipToSemi();
      once("T2", "verilog/timing", `${kw} (timing/concurrency) has no IR equivalent`);
      return [{ kind: "native", source: `${kw} ${raw};`, lang: "verilog" }];
    }
    if (p.is("@")) { // event control @(posedge clk) stmt
      p.next(); if (p.is("(")) p.skipBalanced("(", ")");
      once("T1", "verilog/event-control", "@(...) event control dropped; clocking not in IR");
      return parseStmt();
    }
    const s = parseSimple();
    p.match(";");
    return s ? [s] : [];
  }

  function parseSimple(): Stmt | undefined {
    if (isTypeStart() && (p.peek().value in VERILOG_TYPES || p.peek(1).kind === "ident" ||
        ["signed", "unsigned", "struct", "enum"].includes(p.peek().value))) {
      const type = parseType();
      const name = p.ident();
      let ty = type;
      if (p.is("[")) { p.skipBalanced("[", "]"); ty = T.array(type); }
      const init = p.match("=") ? p.parseExpr() : undefined;
      if (p.is(",")) {
        once("T1", "verilog/multi-declarator", "additional declarators dropped from IR");
        while (p.match(",")) { p.ident(); if (p.match("=")) p.parseExpr(); }
      }
      return { kind: "let", name, type: ty, mutable: true, init };
    }
    const lhs = p.parseUnary();
    if (p.is("=") || p.is("<=")) {
      const op = p.next().value;
      if (op === "<=") once("T1", "verilog/nonblocking", "nonblocking <= lifted as assignment; delta-cycle semantics not in IR");
      return { kind: "assign", target: lhs, op: "=", value: p.parseExpr() };
    }
    if (["+=", "-=", "*=", "/=", "%="].includes(p.peek().value)) {
      const op = p.next().value;
      return { kind: "assign", target: lhs, op, value: p.parseExpr() };
    }
    const e = p.parseRest(lhs, 0);
    if (e.kind === "binary" && ["+=", "-="].includes(e.op))
      return { kind: "assign", target: e.left, op: e.op, value: e.right };
    return { kind: "expr", expr: e };
  }

  function parseFunction(isTask: boolean): Decl {
    p.next(); // function/task
    if (p.is("automatic") || p.is("static")) p.next();
    let ret: Type = isTask ? T.void : T.int;
    // optional return type: type word followed by name
    if (!isTask && isTypeStart() && p.peek(1).kind === "ident" &&
        !(p.peek(1).value === "(")) {
      // ambiguous: `function add(...)` vs `function integer add(...)`
      if (p.peek().value in VERILOG_TYPES || ["signed", "unsigned"].includes(p.peek().value) ||
          p.peek(2).value === "(" || p.peek(2).value === ";")
        ret = parseType();
    }
    const name = p.ident();
    let params: Param[] = [];
    const outputs: { name: string; type: Type }[] = [];
    if (p.is("(")) {
      const ports = parsePortList();
      params = ports.params;
      outputs.push(...ports.outputs);
    }
    p.match(";");
    const body: Stmt[] = [];
    const endKw = isTask ? "endtask" : "endfunction";
    while (!p.is(endKw) && !p.eof()) {
      if (p.is("input") || p.is("output") || p.is("inout")) {
        const dir = p.next().value;
        const type = isTypeStart() ? parseType() : T.int;
        const pname = p.ident();
        p.match(";");
        if (dir === "output") outputs.push({ name: pname, type });
        else params.push({ name: pname, type });
        continue;
      }
      body.push(...parseStmt());
    }
    p.expect(endKw);
    if (outputs.length)
      once("T1", "verilog/task-outputs", "output arguments lifted as locals; write-back not in IR");
    const assignsSelf = JSON.stringify(body).includes(`"name":"${name}"`);
    const fullBody: Stmt[] = [
      ...outputs.map((o): Stmt => ({ kind: "let", name: o.name, type: o.type, mutable: true })),
      ...body,
    ];
    if (!isTask && assignsSelf) {
      fullBody.unshift({ kind: "let", name, type: ret, mutable: true });
      fullBody.push({ kind: "return", value: { kind: "name", name } });
      once("T1", "verilog/function-return", "return-by-assignment to function name lifted as return");
    }
    return { kind: "fn", name, params, ret, body: fullBody, exported: true };
  }

  function parseModule(): void {
    p.next(); // module/macromodule
    const name = p.ident();
    if (p.is("#")) { // parameter override list
      p.next(); p.expect("(");
      while (!p.is(")") && !p.eof()) {
        if (p.is("parameter") || p.is("localparam")) p.next();
        const type = isTypeStart() && p.peek(1).kind === "ident" ? parseType() : T.int;
        const pname = p.ident();
        const value = p.match("=") ? p.parseExpr() : { kind: "int", value: 0 } as Expr;
        decls.push({ kind: "const", name: pname, type, value, exported: true });
        p.match(",");
      }
      p.expect(")");
    }
    let params: Param[] = [];
    let outputs: { name: string; type: Type }[] = [];
    if (p.is("(")) {
      // ANSI or plain name list: try port list; plain names get dir from body decls
      const save = p.pos;
      try {
        const ports = parsePortList();
        params = ports.params; outputs = ports.outputs;
      } catch {
        p.pos = save;
        p.expect("(");
        while (!p.is(")") && !p.eof()) {
          params.push({ name: p.ident(), type: T.int });
          p.match(",");
        }
        p.expect(")");
        once("T1", "verilog/non-ansi-ports", "non-ANSI port list; directions from body declarations");
      }
    }
    p.match(";");
    const body: Stmt[] = [];
    const extraDecls: Decl[] = [];
    while (!p.is("endmodule") && !p.eof()) {
      const t = p.peek();
      if (t.kind === "comment") { p.next(); body.push({ kind: "comment", text: t.value }); continue; }
      if (p.match(";")) continue;
      if (p.is("parameter") || p.is("localparam")) {
        p.next();
        const type = isTypeStart() && p.peek(1).kind === "ident" ? parseType() : T.int;
        const pname = p.ident();
        const value = p.match("=") ? p.parseExpr() : { kind: "int", value: 0 } as Expr;
        p.match(";");
        extraDecls.push({ kind: "const", name: pname, type, value, exported: true });
        continue;
      }
      if (p.is("input") || p.is("output") || p.is("inout")) {
        const dir = p.next().value;
        const type = isTypeStart() ? parseType() : T.int;
        const pname = p.ident();
        p.match(";");
        params = params.filter((pp) => pp.name !== pname);
        if (dir === "output") outputs.push({ name: pname, type });
        else params.push({ name: pname, type });
        continue;
      }
      if (p.is("assign")) {
        p.next();
        const lhs = p.parseUnary();
        p.expect("=");
        body.push({ kind: "assign", target: lhs, op: "=", value: p.parseExpr() });
        p.match(";");
        continue;
      }
      if (p.is("always") || p.is("always_ff") || p.is("always_comb") || p.is("always_latch") || p.is("initial")) {
        const kw = p.next().value;
        let sens = "";
        if (p.is("@")) { p.next(); if (p.is("(")) sens = p.skipBalanced("(", ")"); else if (p.is("*")) p.next(); }
        if (/posedge|negedge/.test(sens))
          once("T1", "verilog/clocking", `${kw} @(${sens}) sequential logic lifted as statements; clock/reset semantics not in IR`);
        else
          once("T1", "verilog/always", `${kw} block lifted as statements; concurrency not in IR`);
        body.push(...parseStmt());
        continue;
      }
      if (p.is("function")) { extraDecls.push(parseFunction(false)); continue; }
      if (p.is("task")) { extraDecls.push(parseFunction(true)); continue; }
      if (p.is("generate") || p.is("genvar") && p.peek(1).value === "generate") {
        while (!p.is("endgenerate") && !p.eof()) p.next();
        p.match("endgenerate");
        once("T2", "verilog/generate", "generate block (elaboration-time structure) not lifted");
        body.push({ kind: "native", source: "generate ... endgenerate", lang: "verilog" });
        continue;
      }
      if (p.is("defparam") || p.is("specify")) {
        const kw = p.next().value;
        if (kw === "specify") { while (!p.is("endspecify") && !p.eof()) p.next(); p.match("endspecify"); }
        else p.skipToSemi();
        once("T2", "verilog/specify-defparam", `${kw} not lifted`);
        continue;
      }
      // instantiation: Type [#(...)] inst ( ... );  |  declaration  |  stmt
      if (t.kind === "ident" && (p.peek(1).kind === "ident" || p.peek(1).value === "#") &&
          !(t.value in VERILOG_TYPES)) {
        const typeName = p.next().value;
        if (p.is("#")) { p.next(); if (p.is("(")) p.skipBalanced("(", ")"); }
        const inst = p.peek().kind === "ident" ? p.ident() : "";
        if (p.is("[")) p.skipBalanced("[", "]");
        if (p.is("(")) {
          p.skipBalanced("(", ")");
          p.match(";");
          once("T2", "verilog/instantiation", `instantiation ${typeName} ${inst} (concurrent hardware) has no IR equivalent`);
          body.push({ kind: "native", source: `${typeName} ${inst} (...);`, lang: "verilog" });
          continue;
        }
        // user-type declaration: Type name [= expr];
        const init = p.match("=") ? p.parseExpr() : undefined;
        p.match(";");
        body.push({ kind: "let", name: inst, type: T.named(typeName), mutable: true, init });
        continue;
      }
      body.push(...parseStmt());
    }
    p.expect("endmodule");
    once("T1", "verilog/module-as-fn", `module ${name} lifted as fn; concurrency/timing not in IR`);
    if (outputs.length > 1)
      once("T2", "verilog/multi-output", `module ${name} has ${outputs.length} outputs; IR fn returns one`);
    const fullBody: Stmt[] = [
      ...outputs.map((o): Stmt => ({ kind: "let", name: o.name, type: o.type, mutable: true })),
      ...body,
    ];
    if (outputs.length >= 1)
      fullBody.push({ kind: "return", value: { kind: "name", name: outputs[0]!.name } });
    decls.push(...extraDecls);
    decls.push({ kind: "fn", name, params,
      ret: outputs.length ? outputs[0]!.type : T.void, body: fullBody, exported: true });
  }

  while (!p.eof()) {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (p.match(";")) continue;
    if (p.is("module") || p.is("macromodule")) { parseModule(); continue; }
    if (p.is("function")) { decls.push(parseFunction(false)); continue; }
    if (p.is("task")) { decls.push(parseFunction(true)); continue; }
    if (p.is("package")) {
      p.next(); const name = p.ident(); p.match(";");
      once("T1", "verilog/package", `package ${name} flattened`);
      continue; // items parsed at top level until endpackage
    }
    if (p.is("endpackage")) { p.next(); continue; }
    if (p.is("import")) {
      p.next();
      const parts: string[] = [];
      while (!p.is(";") && !p.eof()) parts.push(p.next().value);
      p.match(";");
      decls.push({ kind: "import", source: parts.join("") });
      continue;
    }
    if (p.is("typedef")) {
      p.next();
      if (p.is("struct") || p.is("union")) {
        p.next(); if (p.is("packed")) p.next();
        p.expect("{");
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("}") && !p.eof()) {
          const ftype = parseType();
          const fname = p.ident();
          if (p.is("[")) p.skipBalanced("[", "]");
          p.match(";");
          fields.push({ name: fname, type: ftype });
        }
        p.expect("}");
        const name = p.ident(); p.match(";");
        decls.push({ kind: "struct", name, fields, exported: true });
        continue;
      }
      if (p.is("enum")) {
        p.next(); skipRange();
        p.expect("{");
        const variants: string[] = [];
        while (!p.is("}") && !p.eof()) {
          variants.push(p.ident());
          if (p.match("=")) p.parseExpr();
          p.match(",");
        }
        p.expect("}");
        const name = p.ident(); p.match(";");
        decls.push({ kind: "enum", name, variants, exported: true });
        continue;
      }
      const type = parseType();
      const name = p.ident(); p.match(";");
      decls.push({ kind: "alias", name, type });
      continue;
    }
    if (p.is("interface") || p.is("primitive") || p.is("program") || p.is("checker")) {
      const kw = p.next().value;
      const endKw = "end" + kw;
      while (!p.is(endKw) && !p.eof()) p.next();
      p.match(endKw);
      once("T2", `verilog/${kw}`, `${kw} block not lifted`);
      decls.push({ kind: "native", source: `${kw} ... ${endKw}`, lang: "verilog" });
      continue;
    }
    if (p.is("parameter") || p.is("localparam")) {
      p.next();
      const type = isTypeStart() && p.peek(1).kind === "ident" ? parseType() : T.int;
      const name = p.ident();
      const value = p.match("=") ? p.parseExpr() : { kind: "int", value: 0 } as Expr;
      p.match(";");
      decls.push({ kind: "const", name, type, value, exported: true });
      continue;
    }
    const bad = p.next();
    once("T2", "verilog/parse", `unrecognised top-level token "${bad.value}" line ${bad.line}`);
  }
  return { module: { decls }, losses };
}

// ------------------------------------------------------------- VHDL lift

const VHDL_TYPES: Record<string, Type> = {
  integer: T.int, natural: T.int, positive: T.int, time: T.int,
  real: T.float, boolean: T.bool, bit: T.bool, std_logic: T.bool, std_ulogic: T.bool,
  string: T.string, character: T.string,
  std_logic_vector: T.int, std_ulogic_vector: T.int, unsigned: T.int, signed: T.int,
  bit_vector: T.int,
};

function liftVhdl(source: string): { module: Module; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  const p = new HP(lexHdl(source, "vhdl"), "vhdl", once);
  const decls: Decl[] = [];
  let entity: { name: string; params: Param[]; outputs: { name: string; type: Type }[] } | null = null;

  const parseType = (): Type => {
    const name = p.ident();
    if (["std_logic", "std_ulogic"].includes(name))
      once("T1", "vhdl/std-logic", "std_logic (9-valued) lifted as bool");
    if (["std_logic_vector", "unsigned", "signed", "bit_vector"].includes(name))
      once("T1", "vhdl/vector-type", `${name} lifted as IR int; width not in IR`);
    // constraint: (7 downto 0) / range 0 to 255
    if (p.is("(")) p.skipBalanced("(", ")");
    if (p.is("range")) {
      p.next();
      while (!p.is(";") && !p.is(":=") && !p.is(")") && !p.is(",") && !p.eof()) p.next();
      once("T1", "vhdl/range", "range constraint dropped");
    }
    return VHDL_TYPES[name] ?? T.named(name);
  };

  function parsePorts(): { params: Param[]; outputs: { name: string; type: Type }[] } {
    const params: Param[] = [];
    const outputs: { name: string; type: Type }[] = [];
    p.expect("(");
    while (!p.is(")") && !p.eof()) {
      const names = [p.ident()];
      while (p.match(",")) names.push(p.ident());
      p.expect(":");
      let dir = "in";
      if (p.is("in") || p.is("out") || p.is("inout") || p.is("buffer")) {
        dir = p.next().value.toLowerCase();
        if (dir === "inout" || dir === "buffer")
          once("T1", "vhdl/inout-port", `${dir} port lifted as ${dir === "buffer" ? "output" : "input"}`);
      }
      const type = parseType();
      if (p.match(":=")) {
        p.parseExpr();
        once("T1", "vhdl/port-default", "port/generic default value not preserved");
      }
      for (const n of names) {
        if (dir === "out" || dir === "buffer") outputs.push({ name: n, type });
        else params.push({ name: n, type });
      }
      p.match(";");
    }
    p.expect(")");
    return { params, outputs };
  }

  function parseSeq(endKws: string[]): Stmt[] {
    const body: Stmt[] = [];
    while (!p.eof() && !endKws.some((k) => p.is(k))) body.push(...parseStmt());
    return body;
  }

  function parseStmt(): Stmt[] {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
    if (p.match(";")) return [];
    if (p.is("if")) {
      p.next();
      const cond = p.parseExpr();
      p.expect("then");
      const then = parseSeq(["elsif", "else", "end"]);
      const rest = (): Stmt[] | undefined => {
        if (p.is("elsif")) {
          p.next();
          const c2 = p.parseExpr();
          p.expect("then");
          const t2 = parseSeq(["elsif", "else", "end"]);
          return [{ kind: "if", cond: c2, then: t2, else: rest() }];
        }
        if (p.match("else")) {
          const b = parseSeq(["end"]);
          p.expect("end"); p.match("if");
          return b;
        }
        p.expect("end"); p.match("if");
        return undefined;
      };
      const els = rest();
      // clock edge unwrap
      if (cond.kind === "call" && cond.callee.kind === "name" &&
          ["rising_edge", "falling_edge"].includes(cond.callee.name)) {
        once("T1", "vhdl/clocking", `${cond.callee.name}(...) sequential logic lifted as statements; clock semantics not in IR`);
        return then;
      }
      return [{ kind: "if", cond, then, else: els }];
    }
    if (p.is("case")) {
      p.next(); const scrut = p.parseExpr(); p.expect("is");
      once("T1", "vhdl/case", "case bridged to if/else chain");
      const arms: { cond?: Expr; body: Stmt[] }[] = [];
      while (!p.is("end") && !p.eof()) {
        p.expect("when");
        let cond: Expr | undefined;
        if (p.match("others")) { /* default */ }
        else {
          const labels = [p.parseExpr()];
          while (p.match("|")) labels.push(p.parseExpr());
          cond = labels.map((l): Expr => ({ kind: "binary", op: "==", left: scrut, right: l }))
            .reduce((a, b) => ({ kind: "binary", op: "||", left: a, right: b }));
        }
        p.expect("=>");
        arms.push({ cond, body: parseSeq(["when", "end"]) });
      }
      p.expect("end"); p.match("case");
      let chain: Stmt[] | undefined;
      for (let i = arms.length - 1; i >= 0; i--) {
        const arm = arms[i]!;
        chain = arm.cond ? [{ kind: "if", cond: arm.cond, then: arm.body, else: chain }] : arm.body;
      }
      return chain ?? [];
    }
    if (p.is("for")) {
      p.next(); const name = p.ident(); p.expect("in");
      const from = p.parseExpr();
      if (p.is("to") || p.is("downto")) {
        const down = p.next().value.toLowerCase() === "downto";
        const to = p.parseExpr();
        p.expect("loop");
        const body = parseSeq(["end"]);
        p.expect("end"); p.match("loop");
        if (!down) {
          return [{ kind: "forRange", name, from,
            to: { kind: "binary", op: "+", left: to, right: { kind: "int", value: 1 } }, body }];
        }
        once("T1", "vhdl/downto-loop", "downto loop bridged to while with decrement");
        return [
          { kind: "let", name, type: T.int, mutable: true, init: from },
          { kind: "while", cond: { kind: "binary", op: ">=", left: { kind: "name", name }, right: to },
            body: [...body, { kind: "assign", target: { kind: "name", name }, op: "-=",
              value: { kind: "int", value: 1 } }] },
        ];
      }
      p.expect("loop");
      const body = parseSeq(["end"]);
      p.expect("end"); p.match("loop");
      return [{ kind: "forEach", name, iter: from, body }];
    }
    if (p.is("while")) {
      p.next(); const cond = p.parseExpr(); p.expect("loop");
      const body = parseSeq(["end"]);
      p.expect("end"); p.match("loop");
      return [{ kind: "while", cond, body }];
    }
    if (p.is("loop")) {
      p.next();
      const body = parseSeq(["end"]);
      p.expect("end"); p.match("loop");
      once("T1", "vhdl/loop", "loop lifted as while(true)");
      return [{ kind: "while", cond: { kind: "bool", value: true }, body }];
    }
    if (p.is("exit") || p.is("next")) {
      const kw = p.next().value.toLowerCase();
      const jump: Stmt = kw === "exit" ? { kind: "break" } : { kind: "continue" };
      if (p.match("when")) {
        const cond = p.parseExpr(); p.match(";");
        return [{ kind: "if", cond, then: [jump] }];
      }
      p.match(";");
      return [jump];
    }
    if (p.is("return")) {
      p.next();
      const v = p.is(";") ? undefined : p.parseExpr();
      p.match(";");
      return [{ kind: "return", value: v }];
    }
    if (p.is("wait") || p.is("assert") || p.is("report")) {
      const kw = p.next().value.toLowerCase();
      const raw = p.skipToSemi();
      once("T2", "vhdl/timing-assert", `${kw} has no IR equivalent`);
      return [{ kind: "native", source: `${kw} ${raw};`, lang: "vhdl" }];
    }
    if (p.is("null")) { p.next(); p.match(";"); return []; }
    if (p.is("variable") || p.is("signal") || p.is("constant")) {
      const kw = p.next().value.toLowerCase();
      const names = [p.ident()];
      while (p.match(",")) names.push(p.ident());
      p.expect(":");
      const type = parseType();
      const init = p.match(":=") ? p.parseExpr() : undefined;
      p.match(";");
      if (kw === "signal") once("T1", "vhdl/signal", "signal lifted as variable; delta-cycle semantics not in IR");
      return names.map((n): Stmt => ({ kind: "let", name: n, type, mutable: kw !== "constant", init }));
    }
    // assignment or procedure call
    const lhs = p.parseUnary();
    if (p.is(":=") || p.is("<=")) {
      const op = p.next().value;
      if (op === "<=") once("T1", "vhdl/signal-assign", "signal <= lifted as assignment; delta-cycle semantics not in IR");
      const value = p.parseExpr();
      // conditional assignment: a <= x when c else y;
      if (p.is("when")) {
        p.next(); const cond = p.parseExpr();
        let els: Expr | undefined;
        if (p.match("else")) els = p.parseExpr();
        p.match(";");
        once("T1", "vhdl/conditional-assign", "conditional signal assignment bridged to if/else");
        return [{ kind: "if", cond,
          then: [{ kind: "assign", target: lhs, op: "=", value }],
          else: els ? [{ kind: "assign", target: lhs, op: "=", value: els }] : undefined }];
      }
      p.match(";");
      return [{ kind: "assign", target: lhs, op: "=", value }];
    }
    const e = p.parseRest(lhs, 0);
    p.match(";");
    return [{ kind: "expr", expr: e }];
  }
  function parseSubprogram(): Decl {
    const kw = p.next().value.toLowerCase(); // function/procedure
    const name = p.ident();
    let params: Param[] = [];
    if (p.is("(")) {
      const ports = parsePorts();
      params = [...ports.params,
        ...ports.outputs.map((o) => ({ name: o.name, type: o.type }))];
      if (ports.outputs.length)
        once("T1", "vhdl/procedure-outs", "out parameters lifted as params; write-back not in IR");
    }
    let ret: Type = T.void;
    if (kw === "function") { p.expect("return"); ret = parseType(); }
    p.expect("is");
    const body: Stmt[] = [];
    while (!p.is("begin") && !p.eof()) body.push(...parseDeclItem());
    p.expect("begin");
    body.push(...parseSeq(["end"]));
    p.expect("end");
    if (p.is(kw)) p.next();
    if (p.peek().kind === "ident") p.next();
    p.match(";");
    return { kind: "fn", name, params, ret, body, exported: true };
  }

  /** Declarative item inside architecture/package/subprogram. Returns stmts
   *  for signal/variable decls; pushes decls for types/constants/subprograms. */
  function parseDeclItem(): Stmt[] {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
    if (p.match(";")) return [];
    if (p.is("signal") || p.is("variable")) return parseStmt();
    if (p.is("constant")) {
      p.next();
      const name = p.ident();
      p.expect(":");
      const type = parseType();
      const value = p.match(":=") ? p.parseExpr() : { kind: "int", value: 0 } as Expr;
      p.match(";");
      decls.push({ kind: "const", name, type, value, exported: true });
      return [];
    }
    if (p.is("type")) {
      p.next(); const name = p.ident(); p.expect("is");
      if (p.is("record")) {
        p.next();
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("end") && !p.eof()) {
          const fnames = [p.ident()];
          while (p.match(",")) fnames.push(p.ident());
          p.expect(":");
          const ftype = parseType();
          p.match(";");
          for (const fn of fnames) fields.push({ name: fn, type: ftype });
        }
        p.expect("end"); p.match("record"); p.match(";");
        decls.push({ kind: "struct", name, fields, exported: true });
        return [];
      }
      if (p.is("(")) {
        p.next();
        const variants: string[] = [];
        while (!p.is(")") && !p.eof()) { variants.push(p.ident()); p.match(","); }
        p.expect(")"); p.match(";");
        decls.push({ kind: "enum", name, variants, exported: true });
        return [];
      }
      // array / other type definition
      const raw = p.skipToSemi();
      once("T1", "vhdl/type-def", `type ${name} is ${raw} lifted as alias`);
      decls.push({ kind: "alias", name, type: T.array(T.int) });
      return [];
    }
    if (p.is("subtype")) {
      p.next(); const name = p.ident(); p.expect("is");
      const type = parseType();
      if (p.is("range")) { p.next(); while (!p.is(";") && !p.eof()) p.next(); }
      p.match(";");
      decls.push({ kind: "alias", name, type });
      return [];
    }
    if (p.is("function") || p.is("procedure")) {
      // declaration (ends with ;) vs body (is ... begin): lookahead for "is"
      let k = p.pos + 1, depth = 0, isBody = false;
      while (k < p.toks.length) {
        const v = p.toks[k]!.value.toLowerCase();
        if (v === "(") depth++;
        if (v === ")") depth--;
        if (depth === 0 && v === "is") { isBody = true; break; }
        if (depth === 0 && v === ";") break;
        k++;
      }
      if (isBody) { decls.push(parseSubprogram()); return []; }
      p.skipToSemi();
      once("T1", "vhdl/subprogram-decl", "subprogram declaration without body dropped");
      return [];
    }
    if (p.is("component")) {
      p.next();
      while (!p.is("end") && !p.eof()) p.next();
      p.expect("end"); p.match("component");
      if (p.peek().kind === "ident") p.next();
      p.match(";");
      once("T2", "vhdl/component", "component declaration not lifted");
      decls.push({ kind: "native", source: "component ... end component;", lang: "vhdl" });
      return [];
    }
    if (p.is("attribute") || p.is("alias") || p.is("group")) {
      const kw = p.next().value.toLowerCase();
      p.skipToSemi();
      once("T1", "vhdl/attribute-decl", `${kw} declaration dropped`);
      return [];
    }
    const bad = p.next();
    once("T2", "vhdl/parse", `unrecognised declarative token "${bad.value}" line ${bad.line}`);
    return [];
  }

  while (!p.eof()) {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (p.match(";")) continue;
    if (p.is("library")) {
      p.next(); const name = p.ident(); p.match(";");
      decls.push({ kind: "import", source: name });
      continue;
    }
    if (p.is("use")) {
      p.next();
      const parts: string[] = [];
      while (!p.is(";") && !p.eof()) parts.push(p.next().value);
      p.match(";");
      decls.push({ kind: "import", source: parts.join("") });
      continue;
    }
    if (p.is("context")) {
      p.next();
      while (!p.is("end") && !p.eof()) p.next();
      p.expect("end"); p.match("context");
      if (p.peek().kind === "ident") p.next();
      p.match(";");
      once("T1", "vhdl/context", "context clause dropped");
      continue;
    }
    if (p.is("entity")) {
      p.next(); const name = p.ident(); p.expect("is");
      let params: Param[] = [];
      let outputs: { name: string; type: Type }[] = [];
      while (!p.is("end") && !p.eof()) {
        if (p.is("generic")) {
          p.next();
          const g = parsePorts();
          for (const gp of g.params)
            decls.push({ kind: "const", name: gp.name, type: gp.type,
              value: { kind: "int", value: 0 }, exported: true });
          once("T1", "vhdl/generic", "generics lifted as constants; defaults not preserved");
          p.match(";");
          continue;
        }
        if (p.is("port")) {
          p.next();
          const ports = parsePorts();
          params = ports.params; outputs = ports.outputs;
          p.match(";");
          continue;
        }
        p.next();
      }
      p.expect("end");
      if (p.is("entity")) p.next();
      if (p.peek().kind === "ident") p.next();
      p.match(";");
      entity = { name, params, outputs };
      continue;
    }
    if (p.is("architecture")) {
      p.next(); p.ident(); p.expect("of"); const ofName = p.ident(); p.expect("is");
      const body: Stmt[] = [];
      while (!p.is("begin") && !p.eof()) body.push(...parseDeclItem());
      p.expect("begin");
      while (!p.is("end") && !p.eof()) {
        if (p.is("process")) {
          p.next();
          if (p.peek().kind === "ident" && p.peek(1).value === ":") p.next(), p.next();
          if (p.is("(")) p.skipBalanced("(", ")");
          if (p.is("is")) p.next();
          while (!p.is("begin") && !p.eof()) body.push(...parseDeclItem());
          p.expect("begin");
          once("T1", "vhdl/process", "process lifted as statements; sensitivity/concurrency not in IR");
          body.push(...parseSeq(["end"]));
          p.expect("end"); p.match("process");
          if (p.peek().kind === "ident") p.next();
          p.match(";");
          continue;
        }
        // labelled instantiation / generate: label : ...
        if (p.peek().kind === "ident" && p.peek(1).value === ":") {
          const label = p.ident(); p.expect(":");
          if (p.is("process")) continue; // handled next iteration (label dropped)
          const raw = p.skipToSemi();
          once("T2", "vhdl/instantiation", `labelled concurrent statement ${label} (instantiation/generate) not lifted`);
          body.push({ kind: "native", source: `${label} : ${raw};`, lang: "vhdl" });
          continue;
        }
        if (p.is("with")) {
          const raw = p.skipToSemi();
          once("T2", "vhdl/selected-assign", "selected signal assignment not lifted");
          body.push({ kind: "native", source: `with ${raw};`, lang: "vhdl" });
          continue;
        }
        body.push(...parseStmt());
      }
      p.expect("end");
      if (p.is("architecture")) p.next();
      if (p.peek().kind === "ident") p.next();
      p.match(";");
      const ent = entity && entity.name === ofName ? entity
        : { name: ofName, params: [] as Param[], outputs: [] as { name: string; type: Type }[] };
      once("T1", "vhdl/entity-as-fn", `entity/architecture ${ofName} lifted as fn; concurrency/timing not in IR`);
      if (ent.outputs.length > 1)
        once("T2", "vhdl/multi-output", `entity ${ofName} has ${ent.outputs.length} outputs; IR fn returns one`);
      const fullBody: Stmt[] = [
        ...ent.outputs.map((o): Stmt => ({ kind: "let", name: o.name, type: o.type, mutable: true })),
        ...body,
      ];
      if (ent.outputs.length >= 1)
        fullBody.push({ kind: "return", value: { kind: "name", name: ent.outputs[0]!.name } });
      decls.push({ kind: "fn", name: ofName, params: ent.params,
        ret: ent.outputs.length ? ent.outputs[0]!.type : T.void, body: fullBody, exported: true });
      entity = null;
      continue;
    }
    if (p.is("package")) {
      p.next();
      if (p.is("body")) p.next();
      const name = p.ident(); p.expect("is");
      once("T1", "vhdl/package", `package ${name} flattened`);
      while (!p.is("end") && !p.eof()) parseDeclItem();
      p.expect("end");
      if (p.is("package")) p.next();
      if (p.is("body")) p.next();
      if (p.peek().kind === "ident") p.next();
      p.match(";");
      continue;
    }
    const bad = p.next();
    once("T2", "vhdl/parse", `unrecognised top-level token "${bad.value}" line ${bad.line}`);
  }
  return { module: { decls }, losses };
}

// ----------------------------------------------------------- Chisel lift
// Chisel is a Scala-embedded DSL. This preset lifts the hardware subset
// (Module/Bundle/Reg/Wire/when/switch/Mux); general Scala is the Scala
// preset's job. Files are .scala on disk — that extension stays Scala's.

const CHISEL_TYPES: Record<string, Type> = {
  Int: T.int, Long: T.int, Boolean: T.bool, String: T.string,
  Double: T.float, Float: T.float, Unit: T.void,
  UInt: T.int, SInt: T.int, Bool: T.bool,
};

function liftChisel(source: string): { module: Module; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  for (const [re, tier, construct, msg] of [
    [/\b(ShiftRegister|Pipe)\s*\(/, "T2", "chisel/pipeline", "ShiftRegister/Pipe (multi-cycle pipeline) has no IR equivalent"],
    [/\b(Arbiter|RRArbiter|LockingArbiter)\s*\(/, "T2", "chisel/arbiter", "arbiter (concurrent grant logic) has no IR equivalent"],
    [/\bMuxCase\s*\(/, "T2", "chisel/mux-case", "MuxCase priority mux not lifted in this subset"],
    [/\b(SyncReadMem|Mem|Queue|Decoupled|Valid|Ready)\s*\(/, "T2", "chisel/mem-queue", "Mem/Queue/handshake interfaces have no IR equivalent"],
    [/\bDontCare\b/, "T2", "chisel/dont-care", "DontCare assignment has no IR equivalent"],
    [/\bprintf\s*\(/, "T2", "chisel/printf", "printf (simulation) has no IR equivalent"],
    [/\bassert\s*\(/, "T1", "chisel/assert", "assert preserved as call; verification semantics not in IR"],
  ] as Scan[]) if (re.test(source)) once(tier, construct, msg);

  const p = new HP(lexHdl(source, "chisel"), "chisel", once);
  const decls: Decl[] = [];
  const extraDecls: Decl[] = []; // nested defs hoisted

  const parseType = (): Type => {
    if (p.is("(")) {
      p.next();
      const parts: Type[] = [];
      if (!p.is(")")) { do { parts.push(parseType()); } while (p.match(",")); }
      p.expect(")");
      return parts.length === 1 ? parts[0]! : T.named("Tuple", parts);
    }
    let name = p.ident();
    while (p.match(".")) name = p.ident();
    if (p.is("[")) {
      p.next();
      const args: Type[] = [];
      if (!p.is("]")) { do { args.push(parseType()); } while (p.match(",")); }
      p.expect("]");
      if (["Vec", "Seq", "Array", "List", "IndexedSeq"].includes(name))
        return T.array(args[0] ?? T.any);
      if (name === "Option") return T.option(args[0] ?? T.any);
      once("T1", "chisel/generic-type", `generic type ${name}[...] lifted as named`);
      return T.named(name, args);
    }
    if (["UInt", "SInt", "Bool"].includes(name))
      once("T1", "chisel/hardware-type", `${name} lifted as IR ${name === "Bool" ? "bool" : "int"}; width not in IR`);
    return CHISEL_TYPES[name] ?? T.named(name);
  };

  /** Hardware type constructor: UInt(8.W), Bool(), Vec(4, UInt(8.W)), Flipped(..) */
  const parseHwType = (): { type: Type; flipped: boolean } => {
    const name = p.ident();
    if (name === "Flipped" && p.is("(")) {
      p.next();
      const inner = parseHwType();
      p.expect(")");
      once("T1", "chisel/flipped", "Flipped(...) direction reversal not in IR");
      return { type: inner.type, flipped: !inner.flipped };
    }
    if (name === "Vec" && p.is("(")) {
      p.next();
      p.parseExpr(); p.expect(",");
      const inner = parseHwType();
      p.expect(")");
      once("T1", "chisel/vec", "Vec(n, T) lifted as IR array; length not in IR");
      return { type: T.array(inner.type), flipped: false };
    }
    if (p.is("(")) p.skipBalanced("(", ")");
    if (["UInt", "SInt", "Bool"].includes(name))
      once("T1", "chisel/hardware-type", `${name} lifted as IR ${name === "Bool" ? "bool" : "int"}; width not in IR`);
    return { type: CHISEL_TYPES[name] ?? T.named(name), flipped: false };
  };

  function parseBlock(): Stmt[] {
    p.expect("{");
    const body: Stmt[] = [];
    while (!p.is("}") && !p.eof()) body.push(...parseStmt());
    p.expect("}");
    return body;
  }

  function parseStmt(): Stmt[] {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
    if (p.match(";")) return [];
    if (p.is("{")) return parseBlock();
    if (p.is("val") || p.is("var")) {
      const mutable = p.next().value === "var";
      const name = p.ident();
      const type = p.match(":") ? parseType() : undefined;
      p.expect("=");
      // hardware constructors
      if (p.is("RegInit") || p.is("Reg") || p.is("Wire") || p.is("WireInit")) {
        const ctor = p.next().value;
        p.expect("(");
        let init: Expr | undefined;
        let hwType: Type | undefined;
        if (ctor === "WireInit") init = p.parseExpr();
        else if (ctor === "RegInit") {
          // RegInit(0.U(8.W)) or RegInit(UInt(8.W), 0.U)
          const save = p.pos;
          try {
            const first = p.parseExpr();
            if (p.match(",")) { hwType = undefined; init = p.parseExpr(); void first; }
            else init = first;
          } catch { p.pos = save; init = p.parseExpr(); }
        } else {
          hwType = parseHwType().type;
        }
        p.expect(")");
        if (ctor.startsWith("Reg"))
          once("T1", "chisel/register", `${ctor} lifted as variable; clocking/reset semantics not in IR`);
        else once("T1", "chisel/wire", `${ctor} lifted as variable; combinational semantics not in IR`);
        return [{ kind: "let", name, type: type ?? hwType, mutable: true, init }];
      }
      if (p.is("Module")) {
        p.next();
        if (p.is("(")) p.skipBalanced("(", ")");
        once("T2", "chisel/instantiation", "Module(...) instantiation (concurrent hardware) has no IR equivalent");
        return [{ kind: "native", source: `val ${name} = Module(...)`, lang: "chisel" }];
      }
      if (p.is("IO")) {
        // handled at class level; here just consume
        p.next(); if (p.is("(")) p.skipBalanced("(", ")");
        return [];
      }
      const init = p.parseExpr();
      p.match(";");
      return [{ kind: "let", name, type, mutable, init }];
    }
    if (p.is("when")) {
      p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")");
      const then = parseBlock();
      let els: Stmt[] | undefined;
      // .elsewhen(c) { } .otherwise { }
      const chain = (): Stmt[] | undefined => {
        if (p.is(".") && p.peek(1).value === "elsewhen") {
          p.next(); p.next();
          p.expect("("); const c = p.parseExpr(); p.expect(")");
          const b = parseBlock();
          return [{ kind: "if", cond: c, then: b, else: chain() }];
        }
        if (p.is(".") && p.peek(1).value === "otherwise") {
          p.next(); p.next();
          return parseBlock();
        }
        return undefined;
      };
      els = chain();
      once("T1", "chisel/when", "when/elsewhen/otherwise lifted as if/else; last-connect semantics not in IR");
      return [{ kind: "if", cond, then, else: els }];
    }
    if (p.is("switch")) {
      p.next(); p.expect("("); const scrut = p.parseExpr(); p.expect(")");
      p.expect("{");
      once("T1", "chisel/switch", "switch/is bridged to if/else chain");
      const arms: { cond: Expr; body: Stmt[] }[] = [];
      while (!p.is("}") && !p.eof()) {
        p.expect("is"); p.expect("(");
        const labels = [p.parseExpr()];
        while (p.match(",")) labels.push(p.parseExpr());
        p.expect(")");
        const cond = labels.map((l): Expr => ({ kind: "binary", op: "==", left: scrut, right: l }))
          .reduce((a, b) => ({ kind: "binary", op: "||", left: a, right: b }));
        arms.push({ cond, body: parseBlock() });
      }
      p.expect("}");
      let chain: Stmt[] | undefined;
      for (let i = arms.length - 1; i >= 0; i--)
        chain = [{ kind: "if", cond: arms[i]!.cond, then: arms[i]!.body, else: chain }];
      return chain ?? [];
    }
    if (p.is("for")) {
      p.next(); p.expect("(");
      const name = p.ident();
      p.expect("<-");
      const from = p.parseExpr();
      if (p.is("until") || p.is("to")) {
        const inclusive = p.next().value === "to";
        const to = p.parseExpr();
        p.expect(")");
        once("T1", "chisel/for-generate", "for loop is elaboration-time generate; lifted as for-range");
        return [{ kind: "forRange", name, from, to, inclusive, body: parseBlock() }];
      }
      p.expect(")");
      return [{ kind: "forEach", name, iter: from, body: parseBlock() }];
    }
    if (p.is("while")) {
      p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")");
      once("T1", "chisel/while-host", "while is host (elaboration) code, not hardware; lifted as while");
      return [{ kind: "while", cond, body: parseBlock() }];
    }
    if (p.is("if")) {
      p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")");
      const then = parseBlock();
      const els = p.match("else") ? (p.is("if") ? parseStmt() : parseBlock()) : undefined;
      once("T1", "chisel/if-host", "if is host (elaboration) code unless both branches connect; lifted as if");
      return [{ kind: "if", cond, then, else: els }];
    }
    if (p.is("return")) {
      p.next();
      const v = p.is("}") || p.is(";") ? undefined : p.parseExpr();
      p.match(";");
      return [{ kind: "return", value: v }];
    }
    if (p.is("def")) {
      extraDecls.push(parseDef());
      once("T1", "chisel/nested-def", "nested def hoisted to top-level fn");
      return [];
    }
    // assignment / connect / expression
    const lhs = p.parseUnary();
    if (p.is(":=") || p.is("<>")) {
      const op = p.next().value;
      if (op === "<>") once("T2", "chisel/bulk-connect", "<> bulk connect has no IR equivalent");
      else once("T1", "chisel/connect", ":= connect lifted as assignment; last-connect semantics not in IR");
      const value = p.parseExpr();
      p.match(";");
      if (op === "<>")
        return [{ kind: "native", source: "<> bulk connect", lang: "chisel" }];
      return [{ kind: "assign", target: lhs, op: "=", value }];
    }
    if (p.is("=") || ["+=", "-=", "*=", "/="].includes(p.peek().value)) {
      const op = p.next().value;
      const value = p.parseExpr();
      p.match(";");
      return [{ kind: "assign", target: lhs, op, value }];
    }
    const e = p.parseRest(lhs, 0);
    p.match(";");
    if (e.kind === "binary" && ["+=", "-="].includes(e.op))
      return [{ kind: "assign", target: e.left, op: e.op, value: e.right }];
    // tail expression in def block handled by caller via return conversion
    return [{ kind: "expr", expr: e }];
  }

  function parseDef(): Decl {
    p.expect("def");
    const name = p.ident();
    if (p.is("[")) { p.skipBalanced("[", "]"); once("T1", "chisel/generics", "type parameters dropped"); }
    const params: Param[] = [];
    if (p.is("(")) {
      p.next();
      if (!p.is(")")) {
        do {
          if (p.is("implicit")) p.next();
          const pname = p.ident();
          const type = p.match(":") ? parseType() : undefined;
          const def = p.match("=") ? p.parseExpr() : undefined;
          params.push({ name: pname, type, default: def });
        } while (p.match(","));
      }
      p.expect(")");
    }
    const ret = p.match(":") ? parseType() : T.void;
    p.expect("=");
    let body: Stmt[];
    if (p.is("{")) {
      body = parseBlock();
      // tail expression -> return
      const last = body[body.length - 1];
      if (last?.kind === "expr" && ret.kind !== "void") {
        body[body.length - 1] = { kind: "return", value: last.expr };
        once("T1", "chisel/tail-expr", "tail expression lifted as return");
      }
    } else {
      body = [{ kind: "return", value: p.parseExpr() }];
    }
    return { kind: "fn", name, params, ret, body, exported: true };
  }

  function parseBundleFields(): { name: string; type: Type; dir: "in" | "out" }[] {
    const fields: { name: string; type: Type; dir: "in" | "out" }[] = [];
    p.expect("{");
    while (!p.is("}") && !p.eof()) {
      if (p.peek().kind === "comment") { p.next(); continue; }
      if (p.match(";")) continue;
      if (p.is("val") || p.is("var")) {
        p.next();
        const name = p.ident();
        if (p.match(":")) parseType();
        p.expect("=");
        let dir: "in" | "out" = "in";
        if (p.is("Input") || p.is("Output")) {
          dir = p.next().value === "Input" ? "in" : "out";
          p.expect("(");
          const hw = parseHwType();
          p.expect(")");
          fields.push({ name, type: hw.type, dir: hw.flipped ? (dir === "in" ? "out" : "in") : dir });
        } else {
          const hw = parseHwType();
          fields.push({ name, type: hw.type, dir });
        }
        p.match(";");
        continue;
      }
      p.next();
    }
    p.expect("}");
    return fields;
  }

  function parseClass(): void {
    p.next(); // class
    const name = p.ident();
    if (p.is("[")) p.skipBalanced("[", "]");
    if (p.is("(")) p.skipBalanced("(", ")"); // constructor params (host)
    let base = "";
    if (p.match("extends")) {
      base = p.ident();
      while (p.match(".")) base = p.ident();
      if (p.is("(")) p.skipBalanced("(", ")");
      while (p.is("with")) { p.next(); p.ident(); if (p.is("(")) p.skipBalanced("(", ")"); }
    }
    if (base === "Bundle") {
      const fields = parseBundleFields();
      once("T1", "chisel/bundle", `Bundle ${name} lifted as struct; port directions not in IR`);
      decls.push({ kind: "struct", name,
        fields: fields.map((f) => ({ name: f.name, type: f.type })), exported: true });
      return;
    }
    if (base !== "Module" && base !== "RawModule") {
      if (p.is("{")) p.skipBalanced("{", "}");
      once("T2", "chisel/class", `class ${name} extends ${base || "?"} not lifted (only Module/Bundle)`);
      decls.push({ kind: "native", source: `class ${name} extends ${base} { ... }`, lang: "chisel" });
      return;
    }
    p.expect("{");
    const params: Param[] = [];
    const outputs: { name: string; type: Type }[] = [];
    const body: Stmt[] = [];
    while (!p.is("}") && !p.eof()) {
      // val io = IO(new Bundle { ... }) / IO(new MyBundle)
      if ((p.is("val") || p.is("var")) && p.peek(1).value === "io" && p.peek(2).value === "=" &&
          p.peek(3).value === "IO") {
        p.next(); p.next(); p.next(); p.next(); // val io = IO
        p.expect("(");
        if (p.match("new")) {
          if (p.is("Bundle")) {
            p.next();
            for (const f of parseBundleFields()) {
              if (f.dir === "out") outputs.push({ name: f.name, type: f.type });
              else params.push({ name: f.name, type: f.type });
            }
          } else {
            const bundleName = p.ident();
            if (p.is("(")) p.skipBalanced("(", ")");
            once("T1", "chisel/io-bundle-ref", `IO(new ${bundleName}) ports not resolved; params unknown`);
          }
        }
        p.expect(")");
        p.match(";");
        continue;
      }
      body.push(...parseStmt());
    }
    p.expect("}");
    once("T1", "chisel/module-as-fn", `Module ${name} lifted as fn; concurrency/clocking not in IR`);
    if (outputs.length > 1)
      once("T2", "chisel/multi-output", `Module ${name} has ${outputs.length} outputs; IR fn returns one`);
    const fullBody: Stmt[] = [
      ...outputs.map((o): Stmt => ({ kind: "let", name: o.name, type: o.type, mutable: true })),
      ...body,
    ];
    if (outputs.length >= 1)
      fullBody.push({ kind: "return", value: { kind: "name", name: outputs[0]!.name } });
    decls.push({ kind: "fn", name, params,
      ret: outputs.length ? outputs[0]!.type : T.void, body: fullBody, exported: true });
  }

  while (!p.eof()) {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (p.match(";")) continue;
    if (p.is("import")) {
      const importLine = p.peek().line;
      p.next();
      const parts: string[] = [];
      while ((p.peek().kind === "ident" || p.is(".") || p.is("_")) &&
             p.peek().line === importLine) parts.push(p.next().value);
      if (p.is("{")) parts.push(p.skipBalanced("{", "}"));
      decls.push({ kind: "import", source: parts.join("") });
      continue;
    }
    if (p.is("package")) {
      const pkgLine = p.peek().line;
      p.next();
      const parts: string[] = [];
      while ((p.peek().kind === "ident" || p.is(".")) && p.peek().line === pkgLine)
        parts.push(p.next().value);
      once("T1", "chisel/package", `package ${parts.join("")} dropped`);
      continue;
    }
    if (p.is("class")) { parseClass(); continue; }
    if (p.is("object")) {
      p.next(); const name = p.ident();
      if (p.match("extends")) { while (!p.is("{") && !p.eof()) p.next(); }
      once("T1", "chisel/object", `object ${name} flattened; host/App semantics not in IR`);
      if (p.is("{")) {
        p.next();
        while (!p.is("}") && !p.eof()) {
          if (p.is("def")) { decls.push(parseDef()); continue; }
          if (p.is("class")) { parseClass(); continue; }
          const s = parseStmt();
          if (s.length) {
            const main = decls.find((d) => d.kind === "fn" && d.name === "_main") as
              Extract<Decl, { kind: "fn" }> | undefined;
            if (main) main.body.push(...s);
            else decls.push({ kind: "fn", name: "_main", params: [], ret: T.void, body: s });
          }
        }
        p.expect("}");
      }
      continue;
    }
    if (p.is("trait")) {
      p.next(); const name = p.ident();
      while (!p.is("{") && !p.eof()) p.next();
      if (p.is("{")) p.skipBalanced("{", "}");
      once("T2", "chisel/trait", `trait ${name} not lifted`);
      decls.push({ kind: "native", source: `trait ${name} { ... }`, lang: "chisel" });
      continue;
    }
    if (p.is("def")) { decls.push(parseDef()); continue; }
    if (p.is("val") || p.is("var")) {
      const stmts = parseStmt();
      for (const s of stmts)
        if (s.kind === "let")
          decls.push({ kind: "const", name: s.name, type: s.type,
            value: s.init ?? { kind: "int", value: 0 }, exported: true });
      continue;
    }
    const bad = p.next();
    once("T2", "chisel/parse", `unrecognised top-level token "${bad.value}" line ${bad.line}; general Scala belongs to the Scala preset`);
  }
  decls.push(...extraDecls);
  return { module: { decls }, losses };
}

// ------------------------------------------------------------- HDL emit

type HdlCfg = {
  lang: "verilog" | "vhdl" | "chisel";
  caps: Caps;
};

function emitHdl(module: Module, cfg: HdlCfg): { code: string; losses: Losses } {
  const losses = new Losses();
  const once = makeOnce(losses);
  scanEmit(module, cfg.caps, losses);
  const L = cfg.lang;
  const comment = (t: string) => L === "vhdl" ? `-- ${t}` : `// ${t}`;

  const ty = (t?: Type): string => {
    if (!t) return L === "verilog" ? "logic signed [63:0]" : L === "vhdl" ? "integer" : "UInt(64.W)";
    switch (t.kind) {
      case "int": return L === "verilog" ? "logic signed [63:0]" : L === "vhdl" ? "integer" : "UInt(64.W)";
      case "float":
        if (L === "chisel") once("T2", "chisel/float", "no floating point in Chisel hardware subset");
        else once("T1", `${L}/real`, "real is not synthesizable; emitted anyway");
        return L === "verilog" ? "real" : L === "vhdl" ? "real" : "UInt(64.W)";
      case "bool": return L === "verilog" ? "logic" : L === "vhdl" ? "boolean" : "Bool()";
      case "string": return L === "chisel" ? "String" : "string";
      case "void": return L === "vhdl" ? "integer" : "void";
      case "any": return ty(T.int);
      case "array": return L === "verilog" ? `${ty(t.of)} []` : L === "vhdl" ? ty(t.of) : `Vec(0, ${ty(t.of)})`;
      case "map":
        once("T2", `${L}/map-type`, "map type has no HDL equivalent");
        return ty(T.int);
      case "option":
        once("T1", `${L}/option`, "option emitted as plain value");
        return ty(t.of);
      case "named": return t.name;
      case "fn":
        once("T2", `${L}/fn-type`, "function type has no HDL equivalent");
        return ty(T.int);
    }
  };

  // per-fn context set during fn emit
  let paramNames = new Set<string>();
  let resultName: string | null = null;

  const expr = (e: Expr): string => {
    switch (e.kind) {
      case "int": return L === "chisel" ? `${e.value}.U` : String(e.value);
      case "float": return String(e.value);
      case "bool": return L === "chisel" ? `${e.value}.B` : String(e.value);
      case "string": return JSON.stringify(e.value);
      case "null": return "0";
      case "name":
        if (L === "chisel" && paramNames.has(e.name)) return `io.${e.name}`;
        if (L === "chisel" && e.name === resultName) return `io.${e.name}`;
        return e.name;
      case "interp":
        return e.parts.map((x) => typeof x === "string" ? JSON.stringify(x) : expr(x)).join(" + ");
      case "array":
        if (L === "verilog") return `{${e.items.map(expr).join(", ")}}`;
        if (L === "chisel") return `VecInit(${e.items.map(expr).join(", ")})`;
        once("T2", "vhdl/array-literal", "array literal needs aggregate; not synthesized");
        return "0";
      case "map":
        once("T2", `${L}/map`, "map literal has no HDL equivalent");
        return "0";
      case "unary": {
        const op = L === "vhdl" && e.op === "!" ? "not " : e.op;
        return `(${op}${expr(e.expr)})`;
      }
      case "binary": {
        let op = e.op;
        if (L === "vhdl") {
          op = { "&&": "and", "||": "or", "!=": "/=", "==": "=", "%": "mod",
            "<<": "sll", ">>": "srl", "&": "and", "|": "or", "^": "xor" }[op] ?? op;
          if (["&", "|", "^", "<<", ">>"].includes(e.op))
            once("T1", "vhdl/bitwise", "bitwise/shift on integer needs unsigned/std_logic_vector in VHDL; emitted as-is");
        }
        if (L === "chisel") {
          if (op === "==") { op = "==="; once("T1", "chisel/hw-equality", "== emitted as === (hardware equality)"); }
          if (op === "!=") { op = "=/="; once("T1", "chisel/hw-equality", "!= emitted as =/= (hardware equality)"); }
          if (op === "**") { once("T2", "chisel/pow", "no power operator in Chisel subset"); op = "*"; }
        }
        return `(${expr(e.left)} ${op} ${expr(e.right)})`;
      }
      case "call": {
        const callee = e.callee.kind === "name" ? e.callee.name : null;
        if (callee === "select" && e.args.length === 3) {
          const [a, b, c] = e.args as [Expr, Expr, Expr];
          if (L === "verilog") return `(${expr(c)} ? ${expr(a)} : ${expr(b)})`;
          if (L === "vhdl") return `(${expr(a)} when ${expr(c)} else ${expr(b)})`;
          return `Mux(${expr(c)}, ${expr(a)}, ${expr(b)})`;
        }
        if (callee === "cat") {
          if (L === "verilog") return `{${e.args.map(expr).join(", ")}}`;
          if (L === "vhdl") return `(${e.args.map(expr).join(" & ")})`;
          return `Cat(${e.args.map(expr).join(", ")})`;
        }
        if (callee === "part_select" && e.args.length === 3) {
          if (L === "verilog") return `${expr(e.args[0]!)}[${expr(e.args[1]!)}:${expr(e.args[2]!)}]`;
          once("T2", `${L}/part-select`, "part-select not synthesized for target");
          return expr(e.args[0]!);
        }
        return `${callee ?? expr(e.callee)}(${e.args.map(expr).join(", ")})`;
      }
      case "member": return `${expr(e.object)}.${e.name}`;
      case "index": return L === "vhdl"
        ? `${expr(e.object)}(${expr(e.index)})`
        : `${expr(e.object)}[${expr(e.index)}]`;
      case "lambda": case "await": case "native":
        return "0";
    }
  };

  const assignStr = (target: Expr, value: Expr): string => {
    const t = expr(target);
    if (L === "verilog") return `${t} = ${expr(value)};`;
    if (L === "chisel") return `${t} := ${expr(value)}`;
    // VHDL: output port uses <=, variables :=
    return target.kind === "name" && target.name === resultName
      ? `${t} <= ${expr(value)};` : `${t} := ${expr(value)};`;
  };

  function stmtsStr(ss: Stmt[], depth: number): string[] {
    const out: string[] = [];
    for (const s of ss) out.push(...stmtStr(s, depth));
    return out;
  }
  function stmtStr(s: Stmt, depth: number): string[] {
    const pad = "  ".repeat(depth);
    switch (s.kind) {
      case "let": {
        if (L === "verilog") {
          if (s.type?.kind === "array")
            return [`${pad}${ty(s.type.of)} ${s.name} [];`];
          return [`${pad}${ty(s.type)} ${s.name}${s.init ? ` = ${expr(s.init)}` : ""};`];
        }
        if (L === "vhdl") {
          // declared (with init) in process declarative part
          return [];
        }
        const wireTy = s.type?.kind === "bool" ? "Bool()" : "UInt(64.W)";
        return s.init
          ? [`${pad}val ${s.name} = WireInit(${expr(s.init)})`]
          : [`${pad}val ${s.name} = Wire(${wireTy})`];
      }
      case "assign": {
        const value = s.op === "=" ? s.value
          : { kind: "binary", op: s.op.slice(0, -1), left: s.target, right: s.value } as Expr;
        return [`${pad}${assignStr(s.target, value)}`];
      }
      case "return": {
        if (!s.value || !resultName) {
          if (s.value) once("T1", `${L}/return`, "return value dropped (no output port)");
          return [];
        }
        once("T1", `${L}/return-as-assign`,
          "return emitted as output assignment; statements after it still execute in hardware");
        return [`${pad}${assignStr({ kind: "name", name: resultName }, s.value)}`];
      }
      case "expr":
        return [`${pad}${expr(s.expr)}${L === "chisel" ? "" : ";"}`];
      case "if": {
        if (L === "verilog") {
          const out = [`${pad}if (${expr(s.cond)}) begin`, ...stmtsStr(s.then, depth + 1)];
          if (s.else) out.push(`${pad}end else begin`, ...stmtsStr(s.else, depth + 1));
          out.push(`${pad}end`);
          return out;
        }
        if (L === "vhdl") {
          const out = [`${pad}if ${expr(s.cond)} then`, ...stmtsStr(s.then, depth + 1)];
          let els = s.else;
          while (els?.length === 1 && els[0]!.kind === "if") {
            const inner = els[0] as Extract<Stmt, { kind: "if" }>;
            out.push(`${pad}elsif ${expr(inner.cond)} then`, ...stmtsStr(inner.then, depth + 1));
            els = inner.else;
          }
          if (els) out.push(`${pad}else`, ...stmtsStr(els, depth + 1));
          out.push(`${pad}end if;`);
          return out;
        }
        const out = [`${pad}when (${expr(s.cond)}) {`, ...stmtsStr(s.then, depth + 1)];
        if (s.else?.length === 1 && s.else[0]!.kind === "if") {
          const inner = s.else[0] as Extract<Stmt, { kind: "if" }>;
          out.push(`${pad}} .elsewhen (${expr(inner.cond)}) {`, ...stmtsStr(inner.then, depth + 1));
          if (inner.else) out.push(`${pad}} .otherwise {`, ...stmtsStr(inner.else, depth + 1));
        } else if (s.else) {
          out.push(`${pad}} .otherwise {`, ...stmtsStr(s.else, depth + 1));
        }
        out.push(`${pad}}`);
        return out;
      }
      case "while": {
        if (L === "chisel") {
          once("T2", "chisel/while", "while has no hardware equivalent (host loop only); body emitted once");
          return [`${pad}// slop T2 while (${expr(s.cond)})`, ...stmtsStr(s.body, depth)];
        }
        if (L === "verilog")
          return [`${pad}while (${expr(s.cond)}) begin`, ...stmtsStr(s.body, depth + 1), `${pad}end`];
        return [`${pad}while ${expr(s.cond)} loop`, ...stmtsStr(s.body, depth + 1), `${pad}end loop;`];
      }
      case "forRange": {
        if (L === "verilog")
          return [`${pad}for (int ${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++) begin`,
            ...stmtsStr(s.body, depth + 1), `${pad}end`];
        if (L === "vhdl")
          return [`${pad}for ${s.name} in ${expr(s.from)} to (${expr(s.to)}${s.inclusive ? "" : " - 1"}) loop`,
            ...stmtsStr(s.body, depth + 1), `${pad}end loop;`];
        once("T1", "chisel/for-generate", "for-range emitted as elaboration-time generate loop");
        return [`${pad}for (${s.name} <- ${expr(s.from)} ${s.inclusive ? "to" : "until"} ${expr(s.to)}) {`,
          ...stmtsStr(s.body, depth + 1), `${pad}}`];
      }
      case "forC": {
        const out: string[] = [];
        if (s.init) out.push(...stmtStr(s.init, depth));
        out.push(...stmtStr({ kind: "while", cond: s.cond ?? { kind: "bool", value: true },
          body: [...s.body, ...(s.step ? [s.step] : [])] }, depth));
        return out;
      }
      case "forEach": {
        if (L === "chisel") {
          once("T1", "chisel/for-generate", "for-each emitted as elaboration-time loop");
          return [`${pad}for (${s.name} <- ${expr(s.iter)}) {`, ...stmtsStr(s.body, depth + 1), `${pad}}`];
        }
        once("T2", `${L}/for-each`, "for-each over unknown-length iterable cannot emit");
        return [`${pad}${comment(`slop T2 for-each ${s.name}`)}`];
      }
      case "break": case "continue": {
        if (L === "verilog") return [`${pad}${s.kind};`];
        if (L === "vhdl") return [`${pad}${s.kind === "break" ? "exit" : "next"};`];
        once("T2", `chisel/${s.kind}`, `${s.kind} has no hardware equivalent`);
        return [`${pad}// slop T2 ${s.kind}`];
      }
      case "comment": return [`${pad}${comment(s.text)}`];
      case "native":
        return [`${pad}${s.lang === L ? s.source : comment(`slop T2 native ${s.lang}: ${s.source}`)}`];
    }
  }

  const out: string[] = [];
  if (L === "chisel") out.push("import chisel3._", "");
  if (L === "vhdl") out.push("library ieee;", "use ieee.std_logic_1164.all;", "use ieee.numeric_std.all;", "");

  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        if (L === "chisel" && d.source === "chisel3._") break; // header already emits it
        if (L === "vhdl" && ["ieee", "ieee.std_logic_1164.all", "ieee.numeric_std.all"].includes(d.source)) break;
        if (L === "verilog") { once("T1", "verilog/import", "import emitted as package import"); out.push(`import ${d.source}::*;`); }
        else if (L === "vhdl") {
          once("T1", "vhdl/import", "import emitted as library/use clause");
          out.push(d.source.includes(".") ? `use ${d.source};` : `library ${d.source};`);
        }
        else out.push(`import ${d.source}`);
        break;
      case "struct":
        if (L === "verilog")
          out.push(`typedef struct packed {\n${d.fields.map((f) => `  ${ty(f.type)} ${f.name};`).join("\n")}\n} ${d.name};`);
        else if (L === "vhdl")
          out.push(`type ${d.name} is record\n${d.fields.map((f) => `  ${f.name} : ${ty(f.type)};`).join("\n")}\nend record;`);
        else
          out.push(`class ${d.name} extends Bundle {\n${d.fields.map((f) => `  val ${f.name} = ${ty(f.type)}`).join("\n")}\n}`);
        break;
      case "enum":
        if (L === "verilog")
          out.push(`typedef enum logic [63:0] { ${d.variants.join(", ")} } ${d.name};`);
        else if (L === "vhdl")
          out.push(`type ${d.name} is (${d.variants.join(", ")});`);
        else {
          once("T1", "chisel/enum", "enum emitted as integer constants");
          out.push(d.variants.map((v, i) => `val ${v} = ${i}.U`).join("\n"));
        }
        break;
      case "const":
        if (L === "verilog") out.push(`localparam ${ty(d.type)} ${d.name} = ${expr(d.value)};`);
        else if (L === "vhdl") out.push(`constant ${d.name} : ${ty(d.type)} := ${expr(d.value)};`);
        else out.push(`val ${d.name} = ${expr(d.value)}`);
        break;
      case "alias":
        if (L === "verilog") out.push(`typedef ${ty(d.type)} ${d.name};`);
        else if (L === "vhdl") {
          once("T1", "vhdl/alias", "alias emitted as subtype");
          out.push(`subtype ${d.name} is ${ty(d.type)};`);
        } else { once("T1", "chisel/alias", "alias emitted as type alias"); out.push(`type ${d.name} = ${ty(d.type)}`); }
        break;
      case "comment": out.push(comment(d.text)); break;
      case "native":
        out.push(d.lang === L ? d.source : comment(`slop T2 native ${d.lang}: ${d.source}`));
        break;
      case "fn": {
        const isMain = d.name === "_main";
        const name = isMain ? "main" : d.name;
        paramNames = new Set(d.params.map((pp) => pp.name));
        resultName = d.ret && d.ret.kind !== "void" ? "result" : null;
        // Trailing `return <name>` where <name> is a body local: that local
        // IS the output port — name the port after it, drop let + return.
        let body = d.body;
        const lastStmt = body[body.length - 1];
        if (resultName && lastStmt?.kind === "return" && lastStmt.value?.kind === "name") {
          const rn = lastStmt.value.name;
          if (body.some((x) => x.kind === "let" && x.name === rn)) {
            resultName = rn;
            body = body.filter((x, i) => i !== body.length - 1 &&
              !(x.kind === "let" && x.name === rn));
          }
        }
        if (L === "verilog") {
          const ports = [
            ...d.params.map((pp) => `input ${ty(pp.type)} ${pp.name}`),
            ...(resultName ? [`output ${ty(d.ret)} ${resultName}`] : []),
          ];
          out.push(`module ${name}${ports.length ? `(${ports.join(", ")})` : ""};`);
          out.push(isMain ? "  initial begin" : "  always_comb begin");
          if (isMain) once("T1", "verilog/entry-point", "top-level statements emitted in initial block (simulation only)");
          else once("T1", "verilog/combinational", "fn emitted as combinational module; clocking not synthesized");
          out.push(...stmtsStr(body, 2));
          out.push("  end", "endmodule");
        } else if (L === "vhdl") {
          const ports = [
            ...d.params.map((pp) => `${pp.name} : in ${ty(pp.type)}`),
            ...(resultName ? [`${resultName} : out ${ty(d.ret)}`] : []),
          ];
          out.push(`entity ${name} is`);
          if (ports.length) out.push(`  port (${ports.join("; ")});`);
          out.push(`end entity ${name};`, "", `architecture rtl of ${name} is`, "begin",
            "  process(all)");
          const vars = new Map<string, { type?: Type; init?: Expr }>();
          walk(body, (o) => {
            if (o.kind === "let")
              vars.set(o.name as string, { type: o.type as Type, init: o.init as Expr });
            if (o.kind === "assign" && (o.target as Expr).kind === "name" &&
                !vars.has((o.target as { name: string }).name))
              vars.set((o.target as { name: string }).name, {});
          });
          for (const [v, info] of vars)
            if (!paramNames.has(v) && v !== resultName)
              out.push(`    variable ${v} : ${ty(info.type)}${info.init ? ` := ${expr(info.init)}` : ""};`);
          out.push("  begin");
          once("T1", "vhdl/combinational", "fn emitted as combinational process(all); clocking not synthesized");
          out.push(...stmtsStr(body, 2));
          out.push("  end process;", `end architecture rtl;`);
        } else {
          if (isMain) {
            once("T1", "chisel/entry-point", "top-level statements emitted as host App object");
            out.push("object Main extends App {");
            out.push(...stmtsStr(body, 1));
            out.push("}");
          } else {
            const ioFields = [
              ...d.params.map((pp) => `    val ${pp.name} = Input(${ty(pp.type)})`),
              ...(resultName ? [`    val ${resultName} = Output(${ty(d.ret)})`] : []),
            ];
            out.push(`class ${name} extends Module {`);
            out.push("  val io = IO(new Bundle {", ...ioFields, "  })");
            once("T1", "chisel/combinational", "fn emitted as combinational Module; clocking not synthesized");
            out.push(...stmtsStr(body, 1));
            out.push("}");
          }
        }
        paramNames = new Set();
        resultName = null;
        break;
      }
    }
    out.push("");
  }
  return { code: out.join("\n").trimEnd() + "\n", losses };
}

export const verilog = definePreset({
  schema: "slop.preset/1", id: "lang/verilog", name: "Verilog", extensions: ["v", "sv"],
  semantics: SEM.hdl,
  lift: liftVerilog,
  emit: (m) => emitHdl(m, { lang: "verilog", caps: {
    lang: "verilog", float: true, string: true,
    widthNote: "IR int emitted as logic signed [63:0]; width not in IR" } }),
});
export const vhdl = definePreset({
  schema: "slop.preset/1", id: "lang/vhdl", name: "VHDL", extensions: ["vhd", "vhdl"],
  semantics: SEM.hdl,
  lift: liftVhdl,
  emit: (m) => emitHdl(m, { lang: "vhdl", caps: {
    lang: "vhdl", float: true, string: true,
    widthNote: "IR int emitted as VHDL integer (32-bit); width not in IR" } }),
});
export const chisel = definePreset({
  schema: "slop.preset/1", id: "lang/chisel", name: "Chisel", extensions: ["chisel"],
  semantics: SEM.hdl,
  lift: liftChisel,
  emit: (m) => emitHdl(m, { lang: "chisel", caps: {
    lang: "chisel", float: false, string: true,
    widthNote: "IR int emitted as UInt(64.W); width not in IR" } }),
});

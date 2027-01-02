// MEGACOOK2 track lang-b: 29 registered-but-unimplemented languages.
// mercury miranda moonscript mumps nemerle objective-cpp onyx pike pl-i
// raku ring rpg scratch seed7 shen snobol supercollider terra vala vale
// vba verse vimscript whiley wren xojo xtend yorick assembly
//
// Same contract as every preset: named subset, lift -> IR -> emit, T1 for
// every bridge, T2 refusal for native-only constructs, never silent/fake,
// all 7 semantics declared truthfully. Families share engines (brace,
// keyword/end line, functional) because the grammars genuinely share shape;
// per-language config carries keywords/print/types/entry + its T2 scan.
// Scratch is a textual block listing (the .sb3 binary is refused, and
// custom blocks cannot report a value, so returning fns refuse on emit).
// Assembly is a GAS x86-64 straight-line/branch subset; print/syscall and
// memory operands refuse. Extensions already owned elsewhere are NOT
// claimed: .m (matlab/objc), .pl/.pm (perl), .sc (scala), .i (intercal),
// .asm (x86-64) — those presets keep their keys; name/id still resolve.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { definePreset, type LanguagePreset, type Semantics } from "../preset";
import { indent, lowerModule, mergeMainDecls } from "../emit";
import {
  BraceParser, expandCompoundAssign, hoistBlockLambdas, lowerNestedDecls,
  makeOnce, nativeDecl, parseExprStr, runScans, scanEmit, stripComments,
  stubUnsupported, typeStr, walk, type LiftCfg, type Once, type Scan,
  type TypeTable,
} from "./megacook-shared";

// Canonical counting loop lifted as let+while+inc (C-style for) -> forRange.
// Exact, and keeps `continue` from skipping the increment.
function canonicalForRange(decls: Decl[]): Decl[] {
  const fix = (ss: Stmt[]): Stmt[] => {
    const out: Stmt[] = [];
    for (let k = 0; k < ss.length; k++) {
      const st = ss[k]!;
      const prev = out[out.length - 1];
      if (st.kind === "while" && st.cond.kind === "binary" &&
          (st.cond.op === "<" || st.cond.op === "<=") &&
          st.cond.left.kind === "name" && prev &&
          ((prev.kind === "let" && prev.name === st.cond.left.name && prev.init) ||
           (prev.kind === "assign" && prev.op === "=" &&
            prev.target.kind === "name" && prev.target.name === st.cond.left.name))) {
        const varName = st.cond.left.name;
        const body = [...st.body];
        const last = body[body.length - 1];
        const isInc = last?.kind === "assign" && last.target.kind === "name" &&
          last.target.name === varName &&
          ((last.op === "+=" && last.value.kind === "int" && last.value.value === 1) ||
           (last.op === "=" && last.value.kind === "binary" && last.value.op === "+" &&
            last.value.left.kind === "name" && last.value.left.name === varName &&
            last.value.right.kind === "int" && last.value.right.value === 1));
        if (isInc) {
          out.pop();
          out.push({ kind: "forRange", name: varName,
            from: prev.kind === "let" ? prev.init! : (prev as Extract<Stmt, { kind: "assign" }>).value,
            to: st.cond.right, inclusive: st.cond.op === "<=",
            body: fix(body.slice(0, -1)) });
          continue;
        }
      }
      if (st.kind === "forC" && st.init?.kind === "let" && st.init.init &&
          st.cond?.kind === "binary" && (st.cond.op === "<" || st.cond.op === "<=") &&
          st.cond.left.kind === "name" && st.cond.left.name === st.init.name &&
          ((st.step?.kind === "assign" && st.step.op === "+=" &&
            st.step.target.kind === "name" &&
            st.step.target.name === st.init.name &&
            st.step.value.kind === "int" && st.step.value.value === 1) ||
           (st.step?.kind === "expr" && st.step.expr.kind === "binary" &&
            st.step.expr.op === "+=" && st.step.expr.left.kind === "name" &&
            st.step.expr.left.name === st.init.name &&
            st.step.expr.right.kind === "int" && st.step.expr.right.value === 1))) {
        out.push({ kind: "forRange", name: st.init.name, from: st.init.init,
          to: st.cond.right, inclusive: st.cond.op === "<=", body: fix(st.body) });
        continue;
      }
      const copy: any = { ...st };
      for (const key of ["then", "else", "body"])
        if (Array.isArray(copy[key])) copy[key] = fix(copy[key]);
      out.push(copy);
    }
    return out;
  };
  return decls.map((d) => d.kind === "fn" ? { ...d, body: fix(d.body) }
    : d.kind === "class" ? { ...d, methods: d.methods.map((m) => ({ ...m, body: fix(m.body) })) }
    : d);
}

const sem = (s: Semantics): Semantics => s;
const name = (n: string): Expr => ({ kind: "name", name: n });
const callE = (n: string, args: Expr[]): Expr => ({ kind: "call", callee: name(n), args });

// ---------------------------------------------------------- expr rendering
type ExprCfg = {
  lang: string; once: Once;
  op?: Record<string, string>; calls?: Record<string, string>;
  nullLit?: string; trueLit?: string; falseLit?: string;
  nameFn?: (n: string) => string;
  callFn?: (callee: Expr, args: Expr[], self: (e: Expr) => string) => string | null;
  memberFn?: (obj: Expr, field: string, self: (e: Expr) => string) => string;
  indexFn?: (obj: Expr, idx: Expr, self: (e: Expr) => string) => string;
  arrayFn?: (items: string[]) => string;
  mapFn?: (es: { key: Expr; value: Expr }[], self: (e: Expr) => string) => string;
  lambdaFn?: (e: Extract<Expr, { kind: "lambda" }>, self: (e: Expr) => string) => string;
  stringFn?: (v: string) => string;
  binFn?: (op: string, l: Expr, r: Expr, self: (e: Expr) => string) => string | null;
  newFn?: (e: Extract<Expr, { kind: "new" }>, self: (e: Expr) => string) => string;
  concatOp?: string; // string + x lowers to this operator (T1)
  interpFn?: (parts: Expr[], self: (e: Expr) => string) => string;
  ternaryFn?: (e: Extract<Expr, { kind: "ternary" }>, self: (e: Expr) => string) => string;
};
function makeEx(cfg: ExprCfg): (e: Expr) => string {
  const self = (e: Expr): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? cfg.trueLit ?? "true" : cfg.falseLit ?? "false";
      case "string": return cfg.stringFn ? cfg.stringFn(e.value) : JSON.stringify(e.value);
      case "null": return cfg.nullLit ?? "null";
      case "name": return cfg.nameFn ? cfg.nameFn(e.name) : e.name;
      case "interp": {
        cfg.once("T1", `${cfg.lang}/interp`, "string interpolation lowered to concatenation");
        const parts = e.parts.map((p) =>
          typeof p === "string" ? { kind: "string", value: p } as Expr : p);
        return cfg.interpFn ? cfg.interpFn(parts, self)
          : parts.map(self).join(` ${cfg.concatOp ?? "+"} `);
      }
      case "array": return cfg.arrayFn ? cfg.arrayFn(e.items.map(self)) : `[${e.items.map(self).join(", ")}]`;
      case "map":
        if (cfg.mapFn) return cfg.mapFn(e.entries, self);
        cfg.once("T2", `${cfg.lang}/map`, "map literal has no equivalent in this subset");
        return cfg.nullLit ?? "null";
      case "binary": {
        const custom = cfg.binFn?.(e.op, e.left, e.right, self);
        if (custom !== null && custom !== undefined) return custom;
        if (e.op === "+" && cfg.concatOp &&
            (e.left.kind === "string" || e.right.kind === "string" ||
             e.left.kind === "interp" || e.right.kind === "interp"))
          return `(${self(e.left)} ${cfg.concatOp} ${self(e.right)})`;

        if (e.op === "post++" || e.op === "post--") return `${self(e.left)}${e.op.slice(4)}`;
        if (e.op === "pre++" || e.op === "pre--") return `${e.op.slice(3)}${self(e.left)}`;
        if (e.op === "mod" && !cfg.op?.["mod"]) {
          const pct = cfg.op?.["%"] ?? "%";
          const a = self(e.left), b = self(e.right);
          return `((${a} ${pct} ${b}) + ${b}) ${pct} ${b}`;
        }
        if (e.op === ">>>" && !cfg.op?.[">>>"]) {
          const pct = cfg.op?.["%"] ?? "%";
          const shr = cfg.op?.[">>"] ?? ">>";
          const a = self(e.left), b = self(e.right);
          return `((((${a} ${pct} 4294967296) + 4294967296) ${pct} 4294967296) ${shr} (${b} ${pct} 32))`;
        }
        return `(${self(e.left)} ${cfg.op?.[e.op] ?? (e.op === ":=" ? "=" : e.op)} ${self(e.right)})`;
      }
      case "unary": return `${cfg.op?.[e.op] ?? e.op}${self(e.expr)}`;
      case "ternary": return cfg.ternaryFn ? cfg.ternaryFn(e, self)
        : `(${self(e.cond)} ? ${self(e.then)} : ${self(e.else)})`;
      case "call": {
        const custom = cfg.callFn?.(e.callee, e.args, self);
        if (custom !== null && custom !== undefined) return custom;
        const flat = e.callee.kind === "name" ? e.callee.name : null;
        if (flat && cfg.calls?.[flat]) return `${cfg.calls[flat]}(${e.args.map(self).join(", ")})`;
        return `${self(e.callee)}(${e.args.map(self).join(", ")})`;
      }
      case "member": return cfg.memberFn ? cfg.memberFn(e.object, e.name, self) : `${self(e.object)}.${e.name}`;
      case "index": return cfg.indexFn ? cfg.indexFn(e.object, e.index, self) : `${self(e.object)}[${self(e.index)}]`;
      case "lambda":
        if (cfg.lambdaFn) return cfg.lambdaFn(e, self);
        cfg.once("T2", `${cfg.lang}/lambda`, "lambda has no equivalent in this subset");
        return cfg.nullLit ?? "null";
      case "new": return cfg.newFn ? cfg.newFn(e, self)
        : `new ${self(e.callee)}(${e.args.map(self).join(", ")})`;
      case "await":
        cfg.once("T2", `${cfg.lang}/await`, "await has no equivalent in this subset");
        return self(e.expr);
      case "native":
        cfg.once("T2", `native/${e.lang}`, "native block stays home");
        return cfg.nullLit ?? "null";
    }
  };
  return self;
}

// ---------------------------------------------------------- stmt rendering
type StmtCfg = {
  lang: string; once: Once; ex: (e: Expr) => string; ty: (t?: Type) => string;
  semi?: string;
  letLine: (s: Extract<Stmt, { kind: "let" }>, ex: (e: Expr) => string, ty: (t?: Type) => string) => string;
  ifHead: (cond: string) => string; elseLine?: string; ifEnd: string;
  whileHead: (cond: string) => string; whileEnd?: string;
  forRange?: (s: Extract<Stmt, { kind: "forRange" }>, ex: (e: Expr) => string) => string;
  forEach?: (s: Extract<Stmt, { kind: "forEach" }>, ex: (e: Expr) => string) => string;
  forEnd?: string;
  comment: (text: string) => string;
  returnLine?: (v?: string) => string;
  assignOp?: string;
  breakLine?: string | null; continueLine?: string | null; // null = T2 placeholder
  assignLine?: (s: Extract<Stmt, { kind: "assign" }>, ex: (e: Expr) => string) => string;
  compound?: "c" | "expand" | "colon"; // colon: x +:= v (Seed7)
  throwLine?: (v: string) => string;
  /** indent bodies (python-shaped) instead of end markers handled by caller */
  indentBody?: boolean;
  printLine?: (args: string[]) => string; // whole-stmt print form
};
function makeStmts(cfg: StmtCfg): (ss: Stmt[]) => string {
  const semi = cfg.semi ?? "";
  const block = (head: string, body: Stmt[], end: string, els?: Stmt[], elseLine?: string) => {
    const b = body.length ? indent(render(body)) : indent(cfg.comment("pass"));
    let out = `${head}\n${b}`;
    if (els !== undefined)
      out += `\n${elseLine ?? cfg.elseLine ?? "else"}\n${els.length ? indent(render(els)) : indent(cfg.comment("pass"))}`;
    if (end) out += `\n${end}`;
    return out;
  };
  const render = (ss: Stmt[]): string => ss.map((s) => {
    switch (s.kind) {
      case "let": return cfg.letLine(s, cfg.ex, cfg.ty) + semi;
      case "assign": {
        if (cfg.assignLine) return cfg.assignLine(s, cfg.ex) + semi;
        if (s.op !== "=" && cfg.compound === "expand") {
          const val: Expr = { kind: "binary", op: s.op.slice(0, -1), left: s.target, right: s.value };
          return `${cfg.ex(s.target)} ${cfg.assignOp ?? "="} ${cfg.ex(val)}${semi}`;
        }
        if (s.op !== "=" && s.op !== ":=" && cfg.compound === "colon")
          return `${cfg.ex(s.target)} ${s.op[0]}:= ${cfg.ex(s.value)}${semi}`;
        return `${cfg.ex(s.target)} ${s.op === "=" ? cfg.assignOp ?? "=" : s.op} ${cfg.ex(s.value)}${semi}`;
      }
      case "return": return (cfg.returnLine ? cfg.returnLine(s.value ? cfg.ex(s.value) : undefined)
        : `return${s.value ? " " + cfg.ex(s.value) : ""}`) + semi;
      case "expr": {
        if (cfg.printLine && s.expr.kind === "call" && s.expr.callee.kind === "name" &&
            s.expr.callee.name === "print")
          return cfg.printLine(s.expr.args.map(cfg.ex)) + semi;
        return cfg.ex(s.expr) + semi;
      }
      case "if": return block(cfg.ifHead(cfg.ex(s.cond)), s.then, cfg.ifEnd, s.else);
      case "while": return block(cfg.whileHead(cfg.ex(s.cond)), s.body, cfg.whileEnd ?? cfg.ifEnd);
      case "forRange": {
        if (!cfg.forRange) {
          cfg.once("T2", `${cfg.lang}/for-range`, "range loop has no equivalent in this subset");
          return cfg.comment("slop T2 for-range");
        }
        return block(cfg.forRange(s, cfg.ex), s.body, cfg.forEnd ?? cfg.whileEnd ?? cfg.ifEnd);
      }
      case "forEach": {
        if (!cfg.forEach) {
          cfg.once("T2", `${cfg.lang}/for-each`, "for-each loop has no equivalent in this subset");
          return cfg.comment("slop T2 for-each");
        }
        return block(cfg.forEach(s, cfg.ex), s.body, cfg.forEnd ?? cfg.whileEnd ?? cfg.ifEnd);
      }
      case "forC": {
        // lower to init + while when the shape is the canonical counting loop
        const init = s.init ? render([s.init]) + "\n" : "";
        const body = [...s.body, ...(s.step ? [s.step] : [])];
        return init + block(cfg.whileHead(s.cond ? cfg.ex(s.cond) : cfg.ex({ kind: "bool", value: true })),
          body, cfg.whileEnd ?? cfg.ifEnd);
      }
      case "try":
        cfg.once("T2", `${cfg.lang}/try`, "try/catch not modelled by this preset; body emitted, catch dropped");
        return render(s.body);
      case "throw":
        if (cfg.throwLine) return cfg.throwLine(s.value ? cfg.ex(s.value) : '""') + semi;
        cfg.once("T2", `${cfg.lang}/throw`, "throw has no equivalent in this subset");
        return cfg.comment("slop T2 throw");
      case "break":
        if (cfg.breakLine === null) {
          cfg.once("T2", `${cfg.lang}/break`, "break has no equivalent in this subset");
          return cfg.comment("slop T2 break");
        }
        return (cfg.breakLine ?? "break") + semi;
      case "continue":
        if (cfg.continueLine === null) {
          cfg.once("T2", `${cfg.lang}/continue`, "continue has no equivalent in this subset");
          return cfg.comment("slop T2 continue");
        }
        return (cfg.continueLine ?? "continue") + semi;
      case "comment": return cfg.comment(s.text);
      case "native":
        cfg.once("T2", `native/${s.lang}`, `native ${s.lang} statement cannot leave`);
        return cfg.comment(`slop T2 native ${s.lang}: ${s.source}`);
    }
  }).join("\n");
  return render;
}

/** Emit-side shared gates: native/doc decls refuse, never silent. */
function emitDecls(
  module: Module, lang: string, losses: Losses,
  render: (d: Decl) => string | null,
): string {
  const out: string[] = [];
  for (const d of mergeMainDecls(module.decls)) {
    if (d.kind === "native") {
      losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as ${lang}`);
      continue;
    }
    if (d.kind === "doc" || d.kind === "template") {
      losses.t2(`${lang}/${d.kind}`, `${d.kind} decl has no code form in ${lang} subset`);
      continue;
    }
    const s = render(d);
    if (s !== null && s !== "") out.push(s);
  }
  return out.join("\n\n") + (out.length ? "\n" : "");
}

const hasReturn = (d: Extract<Decl, { kind: "fn" }>): boolean =>
  (!!d.ret && d.ret.kind !== "void") ||
  JSON.stringify(d.body).includes('"kind":"return"');
const MODIFIERS = new Set(["public", "private", "protected", "static", "final",
  "override", "virtual", "abstract", "export", "pub", "internal", "sealed",
  "unsafe", "extern", "inline", "async", "partial", "shared", "def_static"]);

// ---------------------------------------------------------- brace family
type BraceCfg = {
  id: string; name: string; ext: string[]; sem: Semantics;
  types: Record<string, Type>; typeTable: TypeTable;
  liftCalls?: Record<string, string>; emitCalls?: Record<string, string>;
  keywords?: Record<string, Expr>; opMap?: Record<string, string>;
  scans?: Scan[]; lineComments?: string[]; blockComments?: [string, string][];
  fnKw?: string[];                 // sub / fn / def ...
  paramStyle: "colon" | "type-first" | "space" | "bare";
  retStyle: "colon" | "arrow" | "type-first" | "space" | "none";
  typeFirst?: boolean; tailReturn?: boolean; letKws?: string[];
  classWrap?: string;              // emit fns inside this class; lift flattens
  mainStyle: "unwrap" | "main-fn" | "class-main";
  mainHead?: string;
  semi?: string;
  letLine: StmtCfg["letLine"];
  fnHead: (d: Extract<Decl, { kind: "fn" }>, ty: (t?: Type) => string) => string;
  paramEmit?: (p: Param, ty: (t?: Type) => string) => string;
  expr?: Partial<ExprCfg>;
  stmt?: Partial<StmtCfg>;
  preprocess?: (src: string, once: Once) => string;
  importRes?: [RegExp, string][];  // line -> import source group1
  importLine?: (source: string) => string;
  header?: string;
  caps?: { lambda?: boolean; map?: boolean; null?: boolean };
  /** extra emit-side T2 scan over the unlowered module (e.g. classes
   *  whose lowering would emit invalid code in this language) */
  emitScan?: (module: Module, once: Once) => void;
  qualifyCalls?: string;
  structLine?: (d: Extract<Decl, { kind: "struct" }>, ty: (t?: Type) => string) => string;
  lowerForRange?: boolean; // no counted-for: emit let+while+inc (continue T2s)
};

function bracePreset(cfg: BraceCfg): LanguagePreset {
  const liftCfg: LiftCfg = {
    lang: cfg.id, types: cfg.types, keywords: cfg.keywords, opMap: cfg.opMap,
    typeFirst: cfg.typeFirst, tailReturn: cfg.tailReturn, letKws: cfg.letKws,
    liftCalls: cfg.liftCalls,
    primaryHook: (pp) => {
      const save = pp.pos;
      // #{ k -> v } (Xtend map) / %(k => v) (Raku hash)
      if ((pp.is("#") && pp.peek(1).value === "{") ||
          (pp.is("%") && pp.peek(1).value === "(")) {
        const close = pp.is("#") ? "}" : ")";
        pp.next(); pp.next();
        const entries: { key: Expr; value: Expr }[] = [];
        while (!pp.is(close) && !pp.eof()) {
          const key = pp.parseExpr();
          if (!(pp.match("->") || pp.match("=>") || pp.match(":"))) { pp.pos = save; return null; }
          entries.push({ key, value: pp.parseExpr() });
          if (!pp.match(",")) break;
        }
        if (!pp.match(close)) { pp.pos = save; return null; }
        return { kind: "map", entries };
      }
      // lambda(params) { return e; } (Pike) / Fn.new { |p| e } (Wren)
      if (pp.is("lambda") && pp.peek(1).value === "(") {
        pp.next(); pp.next();
        const params: Param[] = [];
        while (!pp.is(")") && !pp.eof()) {
          if (pp.peek().kind === "ident" && pp.peek(1).kind === "ident") pp.next();
          params.push({ name: pp.ident() });
          if (!pp.match(",")) break;
        }
        if (!pp.match(")") || !pp.match("{")) { pp.pos = save; return null; }
        pp.match("return");
        const body = pp.parseExpr();
        pp.match(";");
        if (!pp.match("}")) { pp.pos = save; return null; }
        return { kind: "lambda", params, body };
      }
      if (pp.is("Fn") && pp.peek(1).value === "." && pp.peek(2).value === "new") {
        pp.next(); pp.next(); pp.next();
        if (!pp.match("{")) { pp.pos = save; return null; }
        const params: Param[] = [];
        if (pp.match("|")) {
          while (!pp.is("|") && !pp.eof()) {
            params.push({ name: pp.ident() });
            if (!pp.match(",")) break;
          }
          if (!pp.match("|")) { pp.pos = save; return null; }
        }
        const body = pp.parseExpr();
        if (!pp.match("}")) { pp.pos = save; return null; }
        return { kind: "lambda", params, body };
      }
      // [params | body] (Xtend lambda) — only when a top-level | exists
      if (pp.is("[") && cfg.id === "xtend") {
        let depth = 0, hasBar = false;
        for (let k = pp.pos; k < pp.toks.length; k++) {
          const v = pp.toks[k]!.value;
          if (v === "[" || v === "(" || v === "{") depth++;
          else if (v === "]" || v === ")" || v === "}") { depth--; if (!depth) break; }
          else if (depth === 1 && v === "|") { hasBar = true; break; }
        }
        if (hasBar) {
          pp.next();
          const params: Param[] = [];
          while (!pp.is("|") && !pp.eof()) {
            if (pp.peek().kind === "ident" && pp.peek(1).kind === "ident") pp.next();
            params.push({ name: pp.ident() });
            if (!pp.match(",")) break;
          }
          if (!pp.match("|")) { pp.pos = save; return null; }
          const body = pp.parseExpr();
          if (!pp.match("]")) { pp.pos = save; return null; }
          return { kind: "lambda", params, body };
        }
        return null;
      }
      // (params) => body / param => body / -> params { body } (Raku)
      if (pp.is("->")) {
        pp.next();
        const params: Param[] = [];
        while (pp.peek().kind === "ident") {
          params.push({ name: pp.ident() });
          if (!pp.match(",")) break;
        }
        if (!pp.match("{")) { pp.pos = save; return null; }
        const body = pp.parseExpr();
        pp.match(";");
        if (!pp.match("}")) { pp.pos = save; return null; }
        return { kind: "lambda", params, body };
      }
      if (pp.is("(")) {
        pp.next();
        const params: Param[] = [];
        let ok = true;
        while (!pp.is(")") && !pp.eof()) {
          if (pp.peek().kind === "ident" && pp.peek(1).kind === "ident") pp.next();
          if (pp.peek().kind !== "ident") { ok = false; break; }
          params.push({ name: pp.ident() });
          if (pp.match(":")) pp.ident();
          if (!pp.match(",")) break;
        }
        if (ok && pp.match(")") && pp.match("=>")) {
          const body = pp.is("{")
            ? (() => { pp.next(); pp.match("return"); const e = pp.parseExpr();
                pp.match(";"); return pp.match("}") ? e : null; })()
            : pp.parseExpr();
          if (body) return { kind: "lambda", params, body };
        }
        pp.pos = save;
        return null;
      }
      if (pp.peek().kind === "ident" && pp.peek(1).value === "=>") {
        const nm = pp.ident(); pp.next();
        return { kind: "lambda", params: [{ name: nm }], body: pp.parseExpr() };
      }
      return null;
    },
    stmtHook: (bp) => {
      const pp = bp.p;
      // const Type name = ... / Type[] name = ... / Type* name = ...
      if ((pp.is("const") && pp.peek(1).kind === "ident" && pp.peek(2).kind === "ident") ||
          (pp.peek().kind === "ident" &&
           (pp.peek().value in cfg.types || /^[A-Z]/.test(pp.peek().value)) &&
           ["[", "*", "<"].includes(pp.peek(1).value))) {
        const save = pp.pos;
        try {
          pp.match("const");
          const type = bp.type();
          while (pp.match("*")) { /* pointer bridged */ }
          const name = pp.ident();
          let init: Expr | undefined;
          if (pp.match("=")) init = bp.expr();
          pp.match(";");
          return [{ kind: "let", name, type, mutable: true, init }];
        } catch { pp.pos = save; }
      }
      // foreach variants + for name in/of iter (no parens) + for iter -> name
      const isForeach = pp.is("foreach");
      const isForIn = pp.is("for") &&
        ((pp.peek(1).kind === "ident" && ["in", "of", ":"].includes(pp.peek(2).value)) ||
         (pp.peek(1).value === "(" && pp.peek(2).kind === "ident" &&
          (pp.peek(3).value === "in" ||
           (pp.peek(3).kind === "ident" && pp.peek(4).value === "in"))));
      const isForArrow = pp.is("for") && cfg.id === "raku" && pp.peek(1).value !== "(";
      if (isForeach || isForIn || isForArrow) {
        pp.next();
        const paren = pp.match("(");
        let name = "", iter: Expr;
        if (isForArrow && !paren) {
          iter = bp.expr();
          if (!pp.match("->")) return null;
          name = pp.ident();
        } else if (isForeach && paren && pp.peek().kind === "ident" &&
                   pp.peek(1).value !== "in" && pp.peek(1).value !== ":" &&
                   !(pp.peek(1).kind === "ident")) {
          // foreach (iter, Type name) — Pike
          iter = bp.expr();
          if (!pp.match(",")) return null;
          if (pp.peek().kind === "ident" && pp.peek(1).kind === "ident" &&
              !["in", "of", "as"].includes(pp.peek(1).value)) bp.type();
          name = pp.ident();
        } else {
          if (pp.peek().kind === "ident" && pp.peek(1).kind === "ident" &&
              !["in", "of", "as"].includes(pp.peek(1).value)) bp.type();
          if (pp.is("var") || pp.is("let") || pp.is("const") || pp.is("my")) pp.next();
          name = pp.ident();
          if (pp.match("as")) {
            // foreach (iter as name)
            iter = { kind: "name", name };
            name = pp.ident();
          } else if (pp.match("in") || pp.match("of") || pp.match(":")) {
            iter = bp.expr();
          } else return null;
        }
        // range iter a..b / a...b / a..<b
        if (pp.is("..") || pp.is("...")) {
          const op = pp.next().value;
          const exclusive = pp.match("<");
          const to = bp.expr();
          if (paren) pp.expect(")");
          const body = pp.is("{") ? bp.block() : bp.stmt();
          return [{ kind: "forRange", name, from: iter, to,
            inclusive: op === ".." && !exclusive, body }];
        }
        if (paren) pp.expect(")");
        const body = pp.is("{") ? bp.block() : bp.stmt();
        return [{ kind: "forEach", name, iter, body }];
      }
      return null;
    },
  };
  return definePreset({
    schema: "slop.preset/1", id: `lang/${cfg.id}`, name: cfg.name,
    extensions: cfg.ext, semantics: cfg.sem,
    liftCalls: cfg.liftCalls, emitCalls: cfg.emitCalls,
    lift(source) {
      const losses = new Losses();
      const once = makeOnce(losses);
      let src = stripComments(source, cfg.lineComments ?? ["//"],
        cfg.blockComments ?? [["/*", "*/"]]);
      runScans(src, cfg.scans ?? [], once);
      const imports: Decl[] = [];
      for (const [re] of cfg.importRes ?? []) {
        src = src.replace(re, (_m, g1) => {
          imports.push({ kind: "import", source: String(g1).trim() });
          return "";
        });
      }
      if (cfg.preprocess) src = cfg.preprocess(src, once);
      const bp = new BraceParser(src, liftCfg, losses);
      const p = bp.p;
      const decls: Decl[] = [...imports];
      let mainBody: Stmt[] | null = null;
      const flushMain = () => {
        if (mainBody?.length) decls.push({ kind: "fn", name: "_main", params: [], body: mainBody });
        mainBody = null;
      };
      const skipMods = () => {
        let async = false;
        while (MODIFIERS.has(p.peek().value) || p.is("@")) {
          if (p.is("async")) async = true;
          if (p.is("@")) { p.next(); if (p.peek().kind === "ident") p.next(); }
          else p.next();
          if (p.is("(")) { let d = 0; do { const t = p.next(); if (t.value === "(") d++; if (t.value === ")") d--; } while (d > 0 && !p.eof()); }
        }
        return async;
      };
      // Try to parse one fn decl at current pos; null = not a fn head.
      const tryFn = (): Decl | null => {
        const save = p.pos;
        try {
          const async = skipMods();
          let ret: Type | undefined;
          let fname: string;
          if (cfg.fnKw?.includes(p.peek().value)) {
            p.next(); skipMods();
            // xtend: def static int add(...) — type-first after def
            if (cfg.retStyle === "type-first" && p.peek(1).kind === "ident" &&
                p.peek(2).value === "(") { ret = bp.type(); fname = p.ident(); }
            else fname = p.ident();
          } else if (p.peek(1).value === "::" && p.peek(2).value === "(") {
            fname = p.ident(); p.next(); // onyx: name :: (params) -> ret
          } else if (cfg.retStyle === "type-first" && p.peek().kind === "ident" &&
                     p.peek(1).kind === "ident" && p.peek(2).value === "(") {
            ret = bp.type(); fname = p.ident();
          } else if (p.peek().kind === "ident" && p.peek(1).value === "(" &&
                     !["if", "while", "for", "return", "switch"].includes(p.peek().value)) {
            fname = p.ident();
          } else { p.pos = save; return null; }
          if (!p.is("(")) { p.pos = save; return null; }
          const params = cfg.paramStyle === "bare"
            ? (() => { p.expect("("); const ps: Param[] = [];
                while (!p.is(")") && !p.eof()) { ps.push({ name: p.ident() }); if (!p.match(",")) break; }
                p.expect(")"); return ps; })()
            : bp.params(cfg.paramStyle);
          if (cfg.retStyle === "colon" && p.match(":")) ret = bp.type();
          else if (cfg.retStyle === "arrow" && p.match("->")) ret = bp.type();
          else if (cfg.retStyle === "space" && p.peek().kind === "ident" && !p.is("{")) ret = bp.type();
          skipMods();
          let body: Stmt[];
          if (p.is("{")) body = bp.block();
          else if (p.match("=")) { // = expr;  (vale/xtend expression body)
            const e = bp.expr(); p.match(";");
            body = [{ kind: "return", value: e }];
          } else { p.pos = save; return null; }
          if (async) once("T1", `${cfg.id}/async-fn`, "async marker bridged; body lifted as synchronous");
          return { kind: "fn", name: fname, params, ret, body };
        } catch { p.pos = save; return null; }
      };
      const parseClassDecl = (): Decl[] => {
          const kindWord = p.next().value;
          const cname = p.ident();
          while (!p.is("{") && !p.eof()) p.next(); // extends/implements header
          p.expect("{");
          const fields: { name: string; type?: Type }[] = [];
          const methods: Decl[] = [];
          const nested: Decl[] = [];
          while (!p.is("}") && !p.eof()) {
            if (p.match(";")) continue;
            skipMods();
            if (["class", "struct", "interface", "object", "actor"].includes(p.peek().value) &&
                p.peek(1).kind === "ident") { nested.push(...parseClassDecl()); continue; }
            const fn = tryFn();
            if (fn) { methods.push(fn); continue; }
            // field: type name (= init)? ;  |  var/val name: type
            const fsave = p.pos;
            try {
              skipMods();
              let ftype: Type | undefined; let fname: string;
              if (["var", "val", "let", "mut", "mutable"].includes(p.peek().value)) {
                p.next(); fname = p.ident();
                if (p.match(":")) ftype = bp.type();
                else if (p.peek().kind === "ident" && !p.is("=") && !p.is(";") && !p.is(","))
                  ftype = bp.type();
              } else if (p.peek().kind === "ident" && p.peek(1).value === ":") {
                fname = p.ident(); p.next(); ftype = bp.type();
              } else if (p.peek().kind === "ident" && p.peek(1).kind === "ident" &&
                         [";", "=", ","].includes(p.peek(2).value) &&
                         !(p.peek().value in cfg.types) && !/^[A-Z]/.test(p.peek().value)) {
                fname = p.ident(); ftype = bp.type();
              } else { ftype = bp.type(); fname = p.ident(); }
              while (p.match("*")) { /* pointer field bridged */ }
              if (p.match("=")) bp.expr();
              p.match(";"); p.match(",");
              fields.push({ name: fname, type: ftype });
            } catch {
              p.pos = fsave;
              const bad = p.next();
              once("T2", `${cfg.id}/class-member`, `unrecognised class member "${bad.value}"`);
              decls.push(nativeDecl(losses, cfg.id, "class-member", bad.value, "class member not in subset"));
            }
          }
          p.expect("}");
          p.match(";");
          if (fields.length && !methods.length && kindWord === "struct")
            return [...nested, { kind: "struct", name: cname, fields }];
          if (fields.length) {
            return [...nested, { kind: "class", name: cname, fields,
              methods: methods.map((m) => {
                const f = m as Extract<Decl, { kind: "fn" }>;
                return { name: f.name, params: f.params, ret: f.ret, body: f.body };
              }) }];
          }
          if (methods.length)
            once("T1", `${cfg.id}/class-flatten`, `class ${cname} flattened to top-level functions`);
          return [...nested, ...methods];
      };
      while (!p.eof()) {
        if (p.match(";")) continue;
        if (p.peek().kind === "comment") { p.next(); continue; }
        const save = p.pos;
        skipMods();
        if (["class", "struct", "interface", "object", "actor"].includes(p.peek().value) &&
            p.peek(1).kind === "ident") {
          flushMain();
          decls.push(...parseClassDecl());
          continue;
        }
        p.pos = save;
        const fn = tryFn();
        if (fn) { flushMain(); decls.push(fn); continue; }
        // top-level const/let -> const decl when it has an init
        if (["const", "let", "var", "my", "our"].includes(p.peek().value) &&
            p.peek(1).kind === "ident") {
          const kw = p.next().value;
          const cname = p.ident();
          let ctype: Type | undefined;
          if (p.match(":")) ctype = bp.type();
          if (p.match("=")) {
            const value = bp.expr(); p.match(";");
            flushMain();
            decls.push(kw === "const"
              ? { kind: "const", name: cname, type: ctype, value }
              : { kind: "fn", name: "_main", params: [], body: [{ kind: "let", name: cname, type: ctype, mutable: true, init: value }] });
            continue;
          }
          p.match(";");
          mainBody ??= [];
          mainBody.push({ kind: "let", name: cname, type: ctype, mutable: true });
          continue;
        }
        const before = p.pos;
        let stmts: Stmt[];
        try { stmts = bp.stmt(); }
        catch (e) {
          once("T2", `${cfg.id}/parse`, `unparseable top-level: ${(e as Error).message}`);
          flushMain();
          decls.push(nativeDecl(losses, cfg.id, "parse", p.peek().value, "unparseable top-level"));
          while (!p.eof() && !p.is("}") && !p.is(";")) p.next();
          p.match(";");
          continue;
        }
        if (p.pos === before) {
          const bad = p.next();
          once("T2", `${cfg.id}/parse`, `unrecognised token "${bad.value}" line ${bad.span.line}`);
          flushMain();
          decls.push(nativeDecl(losses, cfg.id, "parse", bad.value, "unrecognised top-level token"));
          continue;
        }
        mainBody ??= [];
        mainBody.push(...stmts);
      }
      flushMain();
      return { module: { decls: canonicalForRange(decls) }, losses };
    },
    emit(module) {
      const losses = new Losses();
      const once = makeOnce(losses);
      cfg.emitScan?.(module, once);
      // enum -> ordinal consts; class -> array-repr fns where maps are
      // unsupported (struct stays native via structLine). objective-cpp
      // is another track's preset: leave its emit exactly as-is.
      const nested = cfg.id === "objective-cpp" ? module
        : lowerNestedDecls(module, cfg.id, losses, {
            repr: cfg.caps?.map ? "map" : "array",
            struct: !cfg.structLine,
            class: !cfg.caps?.map || !cfg.structLine,
          });
      let lowered = expandCompoundAssign(lowerModule(nested, losses, cfg.id));
      if (cfg.id !== "objective-cpp")
        lowered = hoistBlockLambdas(lowered, cfg.id, losses);
      if (cfg.lowerForRange) {
        const lowerRange = (ss: Stmt[]): Stmt[] => ss.flatMap((st): Stmt[] => {
          if (st.kind === "forRange") {
            if (JSON.stringify(st.body).includes('"kind":"continue"'))
              once("T2", `${cfg.id}/for-range-continue`,
                "continue in counted for cannot lower to while (increment would be skipped)");
            return [
              { kind: "let", name: st.name, type: T.int, mutable: true, init: st.from },
              { kind: "while",
                cond: { kind: "binary", op: st.inclusive ? "<=" : "<",
                  left: name(st.name), right: st.to },
                body: [...lowerRange(st.body),
                  { kind: "assign", target: name(st.name), op: "+=",
                    value: { kind: "int", value: 1 } }] },
            ];
          }
          if (st.kind === "if") return [{ ...st, then: lowerRange(st.then),
            else: st.else ? lowerRange(st.else) : undefined }];
          if (st.kind === "while" || st.kind === "forEach")
            return [{ ...st, body: lowerRange(st.body) }];
          return [st];
        });
        lowered = { ...lowered, decls: lowered.decls.map((d) =>
          d.kind === "fn" ? { ...d, body: lowerRange(d.body) } : d) };
      }
      scanEmit(lowered, { lang: cfg.id, string: true, float: true,
        map: cfg.caps?.map ?? false, lambda: cfg.caps?.lambda ?? false,
        null: cfg.caps?.null ?? true }, losses);
      const ty = (t?: Type) => typeStr(t, cfg.typeTable);
      for (const d of lowered.decls)
        if (d.kind === "fn" && d.name !== "_main" &&
            (d.params.some((pp) => !pp.type) || (hasReturn(d) && !d.ret)))
          once("T1", `${cfg.id}/untyped`, "untyped params/return emitted with default numeric type");
      const fnNames = new Set(lowered.decls.filter((d) => d.kind === "fn").map((d) => (d as { name: string }).name));
      const ex = makeEx({ lang: cfg.id, once, calls: cfg.emitCalls, ...cfg.expr,
        ...(cfg.qualifyCalls ? { callFn: (callee: Expr, args: Expr[], self: (e: Expr) => string) =>
          callee.kind === "name" && fnNames.has(callee.name) && callee.name !== "print"
            ? `${cfg.qualifyCalls}.${callee.name}(${args.map(self).join(", ")})`
            : cfg.expr?.callFn?.(callee, args, self) ?? null } : {}),
      });
      const stmts = makeStmts({
        lang: cfg.id, once, ex, ty, semi: cfg.semi ?? ";",
        letLine: cfg.letLine,
        ifHead: (c) => `if (${c}) {`, elseLine: "} else {", ifEnd: "}",
        whileHead: (c) => `while (${c}) {`, whileEnd: "}",
        forRange: (s, e) => `for (let ${s.name} = ${e(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${e(s.to)}; ${s.name}++) {`,
        forEach: (s, e) => `for (const ${s.name} of ${e(s.iter)}) {`,
        forEnd: "}", comment: (t) => `// ${t}`,
        ...cfg.stmt,
      });
      const param = cfg.paramEmit ?? ((pp: Param) =>
        cfg.paramStyle === "type-first" ? `${ty(pp.type)} ${pp.name}`
        : cfg.paramStyle === "space" ? `${pp.name} ${ty(pp.type)}`
        : cfg.paramStyle === "bare" ? pp.name
        : `${pp.name}: ${ty(pp.type)}`);
      const fnStr = (d: Extract<Decl, { kind: "fn" }>) =>
        `${cfg.fnHead(d, ty)}\n${indent(stmts(d.body) || "// pass")}\n}`;
      const renderModule = (mod: Module) => emitDecls(mod, cfg.id, losses, (d) => {
        switch (d.kind) {
          case "fn": {
            if (d.name === "_main") {
              if (cfg.mainStyle === "unwrap") return stmts(d.body);
              if (cfg.mainStyle === "class-main")
                return fnStr({ ...d, name: "main" });
              return `${cfg.mainHead ?? "fn main() {"}\n${indent(stmts(d.body) || "// pass")}\n}`;
            }
            if (d.name === "main" && cfg.mainStyle === "unwrap") return fnStr(d);
            return fnStr(d);
          }
          case "const": return cfg.letLine(
            { kind: "let", name: d.name, type: d.type, mutable: false, init: d.value }, ex, ty) + (cfg.semi ?? ";");
          case "import":
            if (cfg.importLine) return cfg.importLine(d.source);
            once("T1", `${cfg.id}/import`, `import ${d.source} dropped; no import form in subset`);
            return `// import ${d.source}`;
          case "struct":
            if (cfg.structLine) return cfg.structLine(d, ty);
            once("T2", `${cfg.id}/struct`, "struct decl has no form in this subset");
            return `// slop T2 struct ${d.name}`;
          case "enum":
            once("T2", `${cfg.id}/enum`, "enum decl has no form in this subset");
            return `// slop T2 enum ${d.name}`;
          case "alias":
            once("T1", `${cfg.id}/alias`, `type alias ${d.name} dropped`);
            return `// type ${d.name}`;
          case "comment": return `// ${d.text}`;
          case "class": // lowerModule already flattened; direct-emit safety
            once("T1", `${cfg.id}/class-flatten`, `class ${d.name} flattened`);
            return d.methods.map((m) => fnStr({ kind: "fn", name: m.name, params: m.params, ret: m.ret, body: m.body })).join("\n\n");
          default: return null;
        }
      });
      let wrapped: string;
      if (cfg.classWrap && cfg.mainStyle === "unwrap") {
        const inside = lowered.decls.filter((d) => !(d.kind === "fn" && d.name === "_main") && d.kind !== "import" && d.kind !== "const");
        const outside = lowered.decls.filter((d) => (d.kind === "fn" && d.name === "_main") || d.kind === "import" || d.kind === "const");
        const inBody = renderModule({ decls: inside });
        const outBody = renderModule({ decls: outside });
        wrapped = (inBody.trim() ? `class ${cfg.classWrap} {\n${indent(inBody.trimEnd())}\n}\n` : "") +
          (outBody.trim() ? "\n" + outBody : "");
      } else if (cfg.classWrap) {
        const inside = lowered.decls.filter((d) => d.kind !== "const");
        const outside = lowered.decls.filter((d) => d.kind === "const");
        const inBody = renderModule({ decls: inside });
        const outBody = renderModule({ decls: outside });
        wrapped = (outBody.trim() ? outBody.trimEnd() + "\n\n" : "") +
          (inBody.trim() ? `class ${cfg.classWrap} {\n${indent(inBody.trimEnd())}\n}\n` : "");
      } else {
        wrapped = renderModule(lowered);
      }
      return { code: (cfg.header ? cfg.header + "\n" : "") + wrapped, losses };
    },
  });
}

// ---------------------------------------------------------- line family
// Keyword/end and indent languages: recursive line-block parser. Config
// regexes claim fn/if/while/for heads; everything else is let/assign/
// return/print/expr. Unclaimed lines are T2 native, never dropped.
type LineCfg = {
  id: string; name: string; ext: string[]; sem: Semantics;
  typeTable: TypeTable; types?: Record<string, Type>;
  liftCalls?: Record<string, string>; emitCalls?: Record<string, string>;
  keywords?: Record<string, Expr>; opMap?: Record<string, string>;
  scans?: Scan[]; lineComments?: string[]; blockComments?: [string, string][];
  preprocess?: (src: string, once: Once) => string;
  skipLine?: RegExp;                       // headers/footers, T1 noted once
  fnHead: RegExp;                          // groups: 1 name, 2 params, 3 ret?
  fnHeadExpr?: RegExp;                     // name(params) = expr  (one-line fn)
  fnEnd: RegExp;
  paramParse?: (s: string) => Param[];
  retParse?: (s?: string) => Type | undefined;
  ifHead: RegExp; elseIfHead?: RegExp; elseLine: RegExp; ifEnd: RegExp;
  whileHead: RegExp; whileEnd?: RegExp;
  forRange?: RegExp;                       // 1 name 2 from 3 to
  forRangeInclusive?: boolean;             // default true
  forEach?: RegExp;                        // 1 name 2 iter
  forEnd?: RegExp;
  letRe?: RegExp;                          // 1 name 2 expr?
  declRe?: RegExp;                         // 1 name (typed decl, no init)
  printRe?: RegExp;                        // 1 expr
  returnRe?: RegExp;                       // 1 expr?
  assignFix?: (line: string) => string | null; // e.g. VBA FnName = expr
  exprFix?: (s: string) => string;
  tailReturn?: boolean;
  semiStrip?: boolean;
  // emit
  fnHeadEmit: (d: Extract<Decl, { kind: "fn" }>, ty: (t?: Type) => string) => string;
  fnEndEmit: string | ((d: Extract<Decl, { kind: "fn" }>) => string);
  mainStyle: "unwrap" | "main-fn";
  mainHead?: string; mainEnd?: string;
  letLine: StmtCfg["letLine"];
  stmt: Pick<StmtCfg, "ifHead" | "elseLine" | "ifEnd" | "whileHead" | "whileEnd" |
    "forRange" | "forEach" | "forEnd" | "comment" | "returnLine" | "assignOp" |
    "breakLine" | "continueLine" | "throwLine" | "printLine" | "assignLine" | "compound">;
  primaryHook?: LiftCfg["primaryHook"];
  expr?: Partial<ExprCfg>;
  semi?: string; header?: string; footer?: string;
  importLine?: (source: string) => string;
  caps?: { lambda?: boolean; map?: boolean; null?: boolean; noStmts?: string[] };
  bodyFix?: (body: Stmt[], d: Extract<Decl, { kind: "fn" }>, once: Once) => Stmt[];
  emitBodyFix?: (body: Stmt[], d: Extract<Decl, { kind: "fn" }>, once: Once) => Stmt[];
};

function defaultParams(s: string, types: Record<string, Type>): Param[] {
  if (!s.trim()) return [];
  return s.split(",").map((part) => {
    const t = part.trim().replace(/^(in|out|ref|val|byval|byref|value)\s+/i, "");
    let m = t.match(/^([A-Za-z_]\w*)\s*:\s*(.+)$/);           // name: type
    if (m) return { name: m[1]!, type: types[m[2]!.trim()] ?? T.named(m[2]!.trim()) };
    m = t.match(/^([A-Za-z_]\w*)\s+as\s+(.+)$/i);              // name As Type
    if (m) return { name: m[1]!, type: types[m[2]!.trim()] ?? T.named(m[2]!.trim()) };
    m = t.match(/^(.+?)\s+([A-Za-z_]\w*)$/);                   // type name
    if (m && types[m[1]!.trim()]) return { name: m[2]!, type: types[m[1]!.trim()] };
    m = t.match(/^[$@%]?([A-Za-z_]\w*)$/);
    if (m) return { name: m[1]! };
    return { name: t.replace(/[^A-Za-z0-9_]/g, "_") };
  });
}

function linePreset(cfg: LineCfg): LanguagePreset {
  const types = cfg.types ?? {};
  return definePreset({
    schema: "slop.preset/1", id: `lang/${cfg.id}`, name: cfg.name,
    extensions: cfg.ext, semantics: cfg.sem,
    liftCalls: cfg.liftCalls, emitCalls: cfg.emitCalls,
    lift(source) {
      const losses = new Losses();
      const once = makeOnce(losses);
      let src = stripComments(source, cfg.lineComments ?? [], cfg.blockComments ?? []);
      runScans(src, cfg.scans ?? [], once);
      if (cfg.preprocess) src = cfg.preprocess(src, once);
      const lines = src.split("\n").map((l) => l.trimEnd());
      const liftCfg: LiftCfg = {
        lang: cfg.id, types, keywords: cfg.keywords, opMap: cfg.opMap,
        liftCalls: cfg.liftCalls, primaryHook: cfg.primaryHook,
      };
      const ex = (s: string) => parseExprStr(cfg.exprFix ? cfg.exprFix(s) : s, liftCfg, losses);
      let i = 0;
      const decls: Decl[] = [];
      let mainBody: Stmt[] = [];
      const flushMain = () => {
        if (mainBody.length) decls.push({ kind: "fn", name: "_main", params: [], body: mainBody });
        mainBody = [];
      };
      const clean = (l: string) => {
        let t = l.trim();
        if (cfg.semiStrip !== false) t = t.replace(/;$/, "").trim();
        return t;
      };
      // Parse statements until a line matching one of `ends` (not consumed).
      const parseBlock = (ends: RegExp[]): Stmt[] => {
        const out: Stmt[] = [];
        while (i < lines.length) {
          const raw = lines[i]!;
          const line = clean(raw);
          if (!line) { i++; continue; }
          if (ends.some((re) => re.test(line))) return out;
          if (cfg.skipLine?.test(line)) {
            once("T1", `${cfg.id}/header`, `header/footer line bridged: ${line}`);
            i++; continue;
          }
          let m: RegExpMatchArray | null;
          if ((m = line.match(cfg.ifHead))) {
            i++;
            const cond = ex(m[1]!);
            const then = parseBlock([cfg.elseLine, cfg.ifEnd,
              ...(cfg.elseIfHead ? [cfg.elseIfHead] : [])]);
            let els: Stmt[] | undefined;
            if (i < lines.length && cfg.elseIfHead?.test(clean(lines[i]!))) {
              const em = clean(lines[i]!).match(cfg.elseIfHead)!;
              i++;
              const econd = ex(em[1]!);
              const ethen = parseBlock([cfg.elseLine, cfg.ifEnd]);
              let eels: Stmt[] | undefined;
              if (i < lines.length && cfg.elseLine.test(clean(lines[i]!))) {
                i++; eels = parseBlock([cfg.ifEnd]);
              }
              if (i < lines.length && cfg.ifEnd.test(clean(lines[i]!))) i++;
              els = [{ kind: "if", cond: econd, then: ethen, else: eels }];
            } else if (i < lines.length && cfg.elseLine.test(clean(lines[i]!))) {
              i++;
              els = parseBlock([cfg.ifEnd]);
              if (i < lines.length && cfg.ifEnd.test(clean(lines[i]!))) i++;
            } else if (i < lines.length && cfg.ifEnd.test(clean(lines[i]!))) i++;
            out.push({ kind: "if", cond, then, else: els });
            continue;
          }
          if ((m = line.match(cfg.whileHead))) {
            i++;
            const cond = ex(m[1] ?? "true");
            const body = parseBlock([cfg.whileEnd ?? cfg.ifEnd]);
            if (i < lines.length) i++;
            out.push({ kind: "while", cond, body });
            continue;
          }
          if (cfg.forRange && (m = line.match(cfg.forRange))) {
            i++;
            const body = parseBlock([cfg.forEnd ?? cfg.whileEnd ?? cfg.ifEnd]);
            if (i < lines.length) i++;
            out.push({ kind: "forRange", name: m[1]!, from: ex(m[2]!), to: ex(m[3]!),
              inclusive: cfg.forRangeInclusive ?? true, body });
            continue;
          }
          if (cfg.forEach && (m = line.match(cfg.forEach))) {
            i++;
            const body = parseBlock([cfg.forEnd ?? cfg.whileEnd ?? cfg.ifEnd]);
            if (i < lines.length) i++;
            out.push({ kind: "forEach", name: m[1]!, iter: ex(m[2]!), body });
            continue;
          }
          i++;
          if (/^(break|exit(\s+(loop|for|do|while))?|leave|last)$/i.test(line)) { out.push({ kind: "break" }); continue; }
          if (/^(continue|next\s+loop|iterate|iter|loop)$/i.test(line)) { out.push({ kind: "continue" }); continue; }
          const fixed = cfg.assignFix?.(line);
          if (fixed !== null && fixed !== undefined) {
            out.push({ kind: "return", value: ex(fixed) });
            continue;
          }
          if ((m = line.match(cfg.returnRe ?? /^return\b\s*(.*)$/i))) {
            out.push({ kind: "return", value: m[1]?.trim() ? ex(m[1]) : undefined });
            continue;
          }
          if (cfg.printRe && (m = line.match(cfg.printRe))) {
            out.push({ kind: "expr", expr: callE("print", m[1]?.trim() ? [ex(m[1])] : []) });
            continue;
          }
          if (cfg.letRe && (m = line.match(cfg.letRe))) {
            out.push({ kind: "let", name: m[1]!, mutable: true,
              init: m[2]?.trim() ? ex(m[2]) : undefined });
            continue;
          }
          if (cfg.declRe && (m = line.match(cfg.declRe))) {
            out.push({ kind: "let", name: m[1]!, mutable: true });
            continue;
          }
          // assign: target (=|+=|...) expr   (top-level operator)
          const am = line.match(/^(?:set\s+|let\s+)?([A-Za-z_][\w.[\]"']*)\s*(\*\*:=|\/\/:=|%:=|\+:=|-:=|\*:=|\/:=|\*\*=|\/\/=|%=|\+=|-=|\*=|\/=|&=|\|=|\^=|<<=|>>=|:=|=)\s*(.+)$/);
          if (am && !/^(if|while|for)\b/i.test(line)) {
            const target = ex(am[1]!);
            out.push({ kind: "assign", target,
              op: am[2] === ":=" ? "=" : am[2]!.replace(":=", "="), value: ex(am[3]!) });
            continue;
          }
          // bare expression / call statement; must parse cleanly
          const before = losses.entries.length;
          const e = ex(line);
          if (e.kind === "native" || losses.entries.length > before) {
            out.push({ kind: "native", source: line, lang: cfg.id });
          } else out.push({ kind: "expr", expr: e });
        }
        return out;
      };
      while (i < lines.length) {
        const line = clean(lines[i]!);
        if (!line) { i++; continue; }
        if (cfg.skipLine?.test(line)) {
          once("T1", `${cfg.id}/header`, `header/footer line bridged: ${line}`);
          i++; continue;
        }
        let m: RegExpMatchArray | null;
        if (cfg.fnHeadExpr && (m = line.match(cfg.fnHeadExpr))) {
          i++; flushMain();
          decls.push({ kind: "fn", name: m[1]!,
            params: cfg.paramParse ? cfg.paramParse(m[2]!) : defaultParams(m[2]!, types),
            ret: cfg.retParse?.(m[4]),
            body: [{ kind: "return", value: ex(m[3]!) }] });
          continue;
        }
        if ((m = line.match(cfg.fnHead))) {
          i++; flushMain();
          const fname = m[1]!;
          const params = cfg.paramParse ? cfg.paramParse(m[2] ?? "") : defaultParams(m[2] ?? "", types);
          const ret = cfg.retParse ? cfg.retParse(m[3]) : (m[3] ? types[m[3].trim()] ?? T.named(m[3].trim()) : undefined);
          let body = parseBlock([cfg.fnEnd]);
          if (i < lines.length && cfg.fnEnd.test(clean(lines[i]!))) i++;
          if (cfg.tailReturn && body.length && body[body.length - 1]!.kind === "expr") {
            const last = body[body.length - 1] as Extract<Stmt, { kind: "expr" }>;
            body = [...body.slice(0, -1), { kind: "return", value: last.expr }];
          }
          const d: Extract<Decl, { kind: "fn" }> = { kind: "fn", name: fname, params, ret, body };
          if (cfg.bodyFix) d.body = cfg.bodyFix(body, d, once);
          decls.push(d);
          continue;
        }
        // top-level statement: parse one block chunk until fn head / EOF
        const chunk = parseBlock([cfg.fnHead, ...(cfg.fnHeadExpr ? [cfg.fnHeadExpr] : [])]);
        if (chunk.length) mainBody.push(...chunk);
        else if (i < lines.length) { // unclaimed line: refuse, never drop
          const bad = clean(lines[i]!); i++;
          flushMain();
          decls.push(nativeDecl(losses, cfg.id, "parse", bad, `unrecognised line: ${bad}`));
        }
      }
      flushMain();
      return { module: { decls: canonicalForRange(decls) }, losses };
    },
    emit(module) {
      const losses = new Losses();
      const once = makeOnce(losses);
      const nested = lowerNestedDecls(module, cfg.id, losses, {
        repr: cfg.caps?.map ? "map" : "array",
      });
      const lowered = hoistBlockLambdas(
        expandCompoundAssign(lowerModule(nested, losses, cfg.id)),
        cfg.id, losses);
      scanEmit(lowered, { lang: cfg.id, string: true, float: true,
        map: cfg.caps?.map ?? false, lambda: cfg.caps?.lambda ?? false,
        null: cfg.caps?.null ?? true, noStmts: cfg.caps?.noStmts }, losses);
      const ty = (t?: Type) => typeStr(t, cfg.typeTable);
      for (const d of lowered.decls)
        if (d.kind === "fn" && d.name !== "_main" &&
            (d.params.some((pp) => !pp.type) || (hasReturn(d) && !d.ret)))
          once("T1", `${cfg.id}/untyped`, "untyped params/return emitted with default numeric type");
      const ex = makeEx({ lang: cfg.id, once, calls: cfg.emitCalls, ...cfg.expr });
      const stmts = makeStmts({
        lang: cfg.id, once, ex, ty, semi: cfg.semi ?? "",
        letLine: cfg.letLine, ...cfg.stmt,
      });
      const fnStr = (d: Extract<Decl, { kind: "fn" }>) => {
        const body = cfg.emitBodyFix ? cfg.emitBodyFix(d.body, d, once) : d.body;
        const end = typeof cfg.fnEndEmit === "function" ? cfg.fnEndEmit(d) : cfg.fnEndEmit;
        return `${cfg.fnHeadEmit(d, ty)}\n${indent(stmts(body) || cfg.stmt.comment("pass"))}` +
          (end ? `\n${end}` : "");
      };
      const body = emitDecls(lowered, cfg.id, losses, (d) => {
        switch (d.kind) {
          case "fn":
            if (d.name === "_main") {
              if (cfg.mainStyle === "unwrap") return stmts(d.body);
              const end = cfg.mainEnd ?? (typeof cfg.fnEndEmit === "string" ? cfg.fnEndEmit : "");
              return `${cfg.mainHead ?? "main"}\n${indent(stmts(d.body) || cfg.stmt.comment("pass"))}` +
                (end ? `\n${end}` : "");
            }
            return fnStr(d);
          case "const": return cfg.letLine(
            { kind: "let", name: d.name, type: d.type, mutable: false, init: d.value }, ex, ty) + (cfg.semi ?? "");
          case "import":
            if (cfg.importLine) return cfg.importLine(d.source);
            once("T1", `${cfg.id}/import`, `import ${d.source} dropped; no import form in subset`);
            return cfg.stmt.comment(`import ${d.source}`);
          case "struct":
            once("T2", `${cfg.id}/struct`, "struct decl has no form in this subset");
            return cfg.stmt.comment(`slop T2 struct ${d.name}`);
          case "enum":
            once("T2", `${cfg.id}/enum`, "enum decl has no form in this subset");
            return cfg.stmt.comment(`slop T2 enum ${d.name}`);
          case "alias":
            once("T1", `${cfg.id}/alias`, `type alias ${d.name} dropped`);
            return cfg.stmt.comment(`type ${d.name}`);
          case "comment": return cfg.stmt.comment(d.text);
          case "class":
            once("T1", `${cfg.id}/class-flatten`, `class ${d.name} flattened`);
            return d.methods.map((mm) => fnStr({ kind: "fn", name: mm.name, params: mm.params, ret: mm.ret, body: mm.body })).join("\n\n");
          default: return null;
        }
      });
      return { code: (cfg.header ? cfg.header + "\n" : "") + body +
        (cfg.footer && body.trim() ? cfg.footer + "\n" : ""), losses };
    },
  });
}

const TT = (int: string, float: string, bool: string, string: string,
  voidT: string, any: string, extra: Partial<TypeTable> = {}): TypeTable =>
  ({ int, float, bool, string, void: voidT, any, ...extra });

// ============================================================ brace languages
const cTypes = (extra: Record<string, Type> = {}): Record<string, Type> => ({
  int: T.int, long: T.int, short: T.int, float: T.float, double: T.float,
  bool: T.bool, string: T.string, void: T.void, ...extra,
});
const fmtPrint = (fmt: string) => (callee: Expr, args: Expr[], self: (e: Expr) => string) =>
  callee.kind === "name" && callee.name === "print"
    ? `${fmt}(${args.map((a) => a.kind === "string" ? self(a) : `"%O\\n", ${self(a)}`).join(", ")})`
    : null;
const stripFmtPrint = (re: RegExp, label: string) => (src: string, once: Once) => {
  if (re.test(src)) once("T1", label, "printf-style format string bridged to print; format dropped");
  return src.replace(re, "print(");
};

export const nemerle = bracePreset({
  id: "nemerle", name: "Nemerle", ext: ["n"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf16", async: "future", memory: "gc" }),
  types: cTypes({ Integer: T.int, String: T.string, Boolean: T.bool }),
  typeTable: TT("int", "double", "bool", "string", "void", "int"),
  paramStyle: "colon", retStyle: "colon", tailReturn: true,
  letKws: ["def", "mutable", "let", "var"],
  liftCalls: { "System.Console.WriteLine": "print", Console_WriteLine: "print" },
  preprocess: (src) => src.replace(/System\.Console\.WriteLine\s*\(/g, "print("),
  emitCalls: { print: "System.Console.WriteLine" },
  scans: [
    [/\bmacro\b/, "T2", "nemerle/macro", "Nemerle macros are compile-time code; no IR form"],
    [/\bmatch\s*\(/, "T2", "nemerle/match", "pattern matching not in subset"],
    [/\btry\s*\{/, "T2", "nemerle/try", "try/catch not in subset"],
  ],
  classWrap: "Program", mainStyle: "class-main",
  letLine: (s, ex, ty) => `${s.mutable ? "mutable" : "def"} ${s.name}${s.type ? ` : ${ty(s.type)}` : ""}${s.init ? ` = ${ex(s.init)}` : ""}`,
  fnHead: (d, ty) => `static ${d.name}(${d.params.map((p) => `${p.name} : ${ty(p.type)}`).join(", ")}) : ${ty(d.ret)} {`,
  caps: { lambda: true, map: false },
  expr: { lambdaFn: (l, self) => `(${l.params.map((p) => p.name).join(", ")}) => ${Array.isArray(l.body) ? "{ ... }" : self(l.body)}` },
  stmt: {
    forRange: (s, e) => `for (mutable ${s.name} = ${e(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${e(s.to)}; ${s.name}++) {`,
    forEach: (s, e) => `foreach (${s.name} in ${e(s.iter)}) {`,
  },
  structLine: (d, ty) => `struct ${d.name} {\n${d.fields.map((f) => `  public mutable ${f.name} : ${ty(f.type)};`).join("\n")}\n}`,
  importLine: (s) => `using ${s};`,
});

export const onyx = bracePreset({
  id: "onyx", name: "Onyx", ext: ["onyx"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf8", async: "coroutine", memory: "manual" }),
  types: { i32: T.int, i64: T.int, u32: T.int, u64: T.int, f32: T.float, f64: T.float, bool: T.bool, str: T.string, void: T.void },
  typeTable: TT("i32", "f64", "bool", "str", "void", "i32"),
  paramStyle: "colon", retStyle: "arrow",
  letKws: ["let", "var"],
  liftCalls: { println: "print" }, emitCalls: { print: "println" },
  scans: [
    [/#directive|#load/, "T2", "onyx/directive", "compiler directives not in subset"],
    [/\bdefer\b/, "T2", "onyx/defer", "defer not in subset"],
    [/\bcomptime\b|#\{/, "T2", "onyx/comptime", "compile-time evaluation not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "main :: () {",
  letLine: (s, ex, ty) => `${s.mutable ? "var" : "let"} ${s.name}${s.type ? `: ${ty(s.type)}` : ""}${s.init ? ` = ${ex(s.init)}` : ""}`,
  fnHead: (d, ty) => `${d.name} :: (${d.params.map((p) => `${p.name}: ${ty(p.type)}`).join(", ")})${hasReturn(d) ? ` -> ${ty(d.ret)}` : ""} {`,
  caps: { lambda: true, map: false },
  expr: { lambdaFn: (l, self) => `(${l.params.map((p) => p.name).join(", ")}) => ${Array.isArray(l.body) ? "{ ... }" : self(l.body)}` },
  stmt: { forEach: (s, e) => `for ${s.name} in ${e(s.iter)} {` },
  lowerForRange: true,
  structLine: (d, ty) => `${d.name} :: struct {\n${d.fields.map((f) => `  ${f.name}: ${ty(f.type)},`).join("\n")}\n}`,
  preprocess: (src) => src.replace(/^(\w+)\s*::\s*struct\s*\{/gm, "struct $1 {"),
  importRes: [[/^\s*#load\s+"([^"]+)".*$/gm, "load"]],
  importLine: (s) => `#load "${s}"`,
});

export const pike = bracePreset({
  id: "pike", name: "Pike", ext: ["pike", "pmod"],
  sem: sem({ intOverflow: "bigint", division: "trunc", truthiness: "c-like", null: "null", string: "utf16", async: "future", memory: "gc" }),
  types: cTypes({ mixed: T.any, array: T.array(T.any), mapping: T.map(T.any, T.any) }),
  typeTable: TT("int", "float", "int", "string", "void", "mixed",
    { arrayOf: (of) => `array(${of})`, mapOf: (k, v) => `mapping(${k}:${v})` }),
  paramStyle: "type-first", retStyle: "type-first", typeFirst: true,
  letKws: ["int", "string", "float", "mixed"],
  keywords: { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    UNDEFINED: { kind: "null" } },
  preprocess: (src, once) => {
    const stripped = stripFmtPrint(/\bwrite\s*\(\s*"(?:[^"\\]|\\.)*"\s*,\s*/g, "pike/write-format")(src, once);
    // ({...}) array / ([...]) mapping literals, nested either way:
    // a naive replace leaves a stray paren on nested literals
    let out = "";
    const stack: string[] = [];
    for (let i = 0; i < stripped.length; i++) {
      const c = stripped[i]!;
      if (c === '"') {
        let j = i + 1;
        while (j < stripped.length && stripped[j] !== '"') { if (stripped[j] === "\\") j++; j++; }
        out += stripped.slice(i, j + 1); i = j; continue;
      }
      if (c === "(" && stripped[i + 1] === "{") { out += "["; stack.push("array"); i++; continue; }
      if (c === "(" && stripped[i + 1] === "[") { out += "{"; stack.push("map"); i++; continue; }
      if (c === "}" && stripped[i + 1] === ")" && stack[stack.length - 1] === "array") {
        out += "]"; stack.pop(); i++; continue;
      }
      if (c === "]" && stripped[i + 1] === ")" && stack[stack.length - 1] === "map") {
        out += "}"; stack.pop(); i++; continue;
      }
      if ("([{".includes(c)) stack.push(c);
      else if (")]}".includes(c)) stack.pop();
      out += c;
    }
    return out;
  },
  scans: [
    [/\bcatch\s*\{/, "T2", "pike/catch", "catch{} not in subset"],
    [/->\s*\w+\s*\(/, "T2", "pike/arrow-call", "-> call syntax not in subset"],
    [/\bclass\s+\w+\s*\(/, "T2", "pike/class-args", "parameterised class not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "int main() {",
  letLine: (s, ex, ty) => `${ty(s.type)} ${s.name}${s.init ? ` = ${ex(s.init)}` : ""}`,
  fnHead: (d, ty) => `${ty(d.ret)} ${d.name}(${d.params.map((p) => `${ty(p.type)} ${p.name}`).join(", ")}) {`,
  expr: {
    nullLit: "UNDEFINED", trueLit: "1", falseLit: "0",
    callFn: fmtPrint("write"),
    arrayFn: (items) => `({${items.join(", ")}})`,
    mapFn: (es, self) => `([${es.map((e) => `${self(e.key)}: ${self(e.value)}`).join(", ")}])`,
    lambdaFn: (l, self) => `lambda(${l.params.map((p) => `mixed ${p.name}`).join(", ")}) { return ${Array.isArray(l.body) ? "0" : self(l.body)}; }`,
  },
  caps: { lambda: true, map: true },
  stmt: {
    forRange: (s, e) => `for (int ${s.name} = ${e(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${e(s.to)}; ${s.name}++) {`,
    forEach: (s, e) => `foreach (${e(s.iter)}, mixed ${s.name}) {`,
  },
  structLine: (d, ty) => `class ${d.name} {\n${d.fields.map((f) => `  ${ty(f.type)} ${f.name};`).join("\n")}\n}`,
});

export const vala = bracePreset({
  id: "vala", name: "Vala", ext: ["vala", "vapi"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf8", async: "future", memory: "rc" }),
  types: cTypes({ uint: T.int, unichar: T.string, Object: T.any }),
  typeTable: TT("int", "double", "bool", "string", "void", "int"),
  paramStyle: "type-first", retStyle: "type-first", typeFirst: true,
  letKws: ["var", "let", "const"],
  preprocess: stripFmtPrint(/\bstdout\.printf\s*\(\s*"(?:[^"\\]|\\.)*"\s*,\s*/g, "vala/printf-format"),
  scans: [
    [/\bsignal\b/, "T2", "vala/signal", "GObject signals not in subset"],
    [/\bconstruct\s*\{/, "T2", "vala/construct", "construct block not in subset"],
    [/\basync\b/, "T2", "vala/async", "async methods not in subset"],
    [/\bget\s*\{|\bset\s*\{/, "T2", "vala/property", "properties not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "void main() {",
  letLine: (s, ex, ty) => s.type && s.type.kind !== "any"
    ? `${ty(s.type)} ${s.name}${s.init ? ` = ${ex(s.init)}` : ""}`
    : `var ${s.name}${s.init ? ` = ${ex(s.init)}` : ""}`,
  fnHead: (d, ty) => `${ty(d.ret)} ${d.name}(${d.params.map((p) => `${ty(p.type)} ${p.name}`).join(", ")}) {`,
  expr: {
    callFn: fmtPrint("stdout.printf"),
    lambdaFn: (l, self) => `(${l.params.map((p) => p.name).join(", ")}) => ${Array.isArray(l.body) ? "{ }" : self(l.body)}`,
  },
  caps: { lambda: true, map: false },
  stmt: {
    forRange: (s, e) => `for (int ${s.name} = ${e(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${e(s.to)}; ${s.name}++) {`,
    forEach: (s, e) => `foreach (var ${s.name} in ${e(s.iter)}) {`,
  },
  structLine: (d, ty) => `struct ${d.name} {\n${d.fields.map((f) => `  ${ty(f.type)} ${f.name};`).join("\n")}\n}`,
  importLine: (s) => `using ${s};`,
});

export const vale = bracePreset({
  id: "vale", name: "Vale", ext: ["vale"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "ownership" }),
  types: { i64: T.int, i32: T.int, int: T.int, f64: T.float, bool: T.bool, str: T.string, void: T.void },
  typeTable: TT("i64", "f64", "bool", "str", "void", "i64"),
  fnKw: ["fn"], paramStyle: "space", retStyle: "space",
  letKws: ["let", "mut"],
  liftCalls: { println: "print" }, emitCalls: { print: "println" },
  scans: [
    [/&\w+|&&/, "T2", "vale/reference", "Vale references/generational regions not in subset"],
    [/\binterface\b/, "T2", "vale/interface", "interfaces not in subset"],
    [/\bregion\b/, "T2", "vale/region", "regions not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "fn main() {",
  letLine: (s, ex) => `${s.mutable ? "mut" : "let"} ${s.name}${s.init ? ` = ${ex(s.init)}` : ""}`,
  fnHead: (d, ty) => `fn ${d.name}(${d.params.map((p) => `${p.name} ${ty(p.type)}`).join(", ")})${hasReturn(d) ? ` ${ty(d.ret)}` : ""} {`,
  caps: { lambda: false, null: false, map: false },
  stmt: { forEach: (s, e) => `for (${s.name} in ${e(s.iter)}) {` },
  lowerForRange: true,
  expr: { nullLit: "None()" },
  structLine: (d, ty) => `struct ${d.name} {\n${d.fields.map((f) => `  ${f.name} ${ty(f.type)};`).join("\n")}\n}`,
});

export const wren = bracePreset({
  id: "wren", name: "Wren", ext: ["wren"],
  sem: sem({ intOverflow: "float53", division: "float", truthiness: "python", null: "null", string: "utf8", async: "coroutine", memory: "gc" }),
  types: {},
  typeTable: TT("Num", "Num", "Bool", "String", "Null", "Object"),
  paramStyle: "bare", retStyle: "none", semi: "",
  letKws: ["var"],
  preprocess: (src, once) => {
    if (/System\.print/.test(src)) once("T1", "wren/system-print", "System.print bridged to print");
    return src.replace(/System\.print\s*\(/g, "print(").replace(/\bMain\.(\w+)\s*\(/g, "$1(");
  },
  scans: [
    [/\bFiber\b/, "T2", "wren/fiber", "fibers not in subset"],
    [/\bforeign\b/, "T2", "wren/foreign", "foreign methods not in subset"],
    [/(?<![\w])_[A-Za-z]\w*\s*=/, "T2", "wren/field", "instance fields not in subset"],
  ],
  classWrap: "Main", mainStyle: "unwrap", qualifyCalls: "Main",
  letLine: (s, ex) => `var ${s.name}${s.init ? ` = ${ex(s.init)}` : ""}`,
  fnHead: (d) => `static ${d.name}(${d.params.map((p) => p.name).join(", ")}) {`,
  expr: {
    callFn: (callee, args, self) => callee.kind === "name" && callee.name === "print"
      ? `System.print(${args.map(self).join(", ")})` : null,
    lambdaFn: (l, self) => `Fn.new { |${l.params.map((p) => p.name).join(", ")}| ${Array.isArray(l.body) ? "" : self(l.body)} }`,
    mapFn: (es, self) => `{${es.map((e) => `${self(e.key)}: ${self(e.value)}`).join(", ")}}`,
  },
  caps: { lambda: true, map: true },
  stmt: {
    forRange: (s, e) => `for (${s.name} in ${e(s.from)}${s.inclusive ? ".." : "..."}${e(s.to)}) {`,
    forEach: (s, e) => `for (${s.name} in ${e(s.iter)}) {`,
  },
  importRes: [[/^\s*import\s+"([^"]+)".*$/gm, "import"]],
  importLine: (s) => `import "${s}"`,
});

export const xtend = bracePreset({
  id: "xtend", name: "Xtend", ext: ["xtend"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf16", async: "none", memory: "gc" }),
  types: cTypes({ Integer: T.int, String: T.string, Boolean: T.bool, Object: T.any }),
  typeTable: TT("int", "double", "boolean", "String", "void", "int"),
  fnKw: ["def"], paramStyle: "type-first", retStyle: "type-first",
  typeFirst: true, semi: "", letKws: ["val", "var"],
  liftCalls: { println: "print" }, emitCalls: { print: "println" },
  scans: [
    [/\bdispatch\b/, "T2", "xtend/dispatch", "dispatch methods not in subset"],
    [/'''/, "T2", "xtend/template", "rich template strings not in subset"],
    [/\bextension\b/, "T2", "xtend/extension", "extension methods not in subset"],
  ],
  classWrap: "Main", mainStyle: "class-main",
  preprocess: (src, once) => {
    if (/\.\.</.test(src)) once("T1", "xtend/range", "range bridged to inclusive for-each");
    return src.replace(/for\s*\(\s*(\w+)\s*:\s*([^)]*?)\.\.<\s*([^)]*?)\)/g, "for ($1 in $2..<$3)")
      .replace(/for\s*\(\s*(\w+)\s*:\s*([^)]*?)\)/g, "for ($1 in $2)");
  },
  letLine: (s, ex, ty) => `${s.mutable ? "var" : "val"} ${s.type ? ty(s.type) + " " : ""}${s.name}${s.init ? ` = ${ex(s.init)}` : ""}`,
  fnHead: (d, ty) => `def static ${ty(d.ret)} ${d.name}(${d.params.map((p) => `${ty(p.type)} ${p.name}`).join(", ")}) {`,
  expr: {
    lambdaFn: (l, self) => `[${l.params.map((p) => p.name).join(", ")} | ${Array.isArray(l.body) ? "" : self(l.body)}]`,
    mapFn: (es, self) => `#{${es.map((e) => `${self(e.key)} -> ${self(e.value)}`).join(", ")}}`,
  },
  caps: { lambda: true, map: true },
  structLine: (d, ty) => `class ${d.name} {\n${d.fields.map((f) => `  ${ty(f.type)} ${f.name}`).join("\n")}\n}`,
  stmt: {
    forRange: (s, e) => `for (${s.name} : ${e(s.from)}${s.inclusive ? ".." : "..<"}${e(s.to)}) {`,
    forEach: (s, e) => `for (${s.name} : ${e(s.iter)}) {`,
  },
});

// Objective-C++: Foundation types for collections (NSArray/NSDictionary
// of NSNumber), std::string for strings (NSString* has no operator+;
// `s + @"!"` and NSLog(@"%O", int) were emitted before and do not
// compile), slopString/slopPrint helpers for concat/print of untyped
// values. The Foundation header is load-bearing: without it NSLog/
// NSString are undeclared and clang fails instead of the verify spec's
// missingEnv skip naming the absent Foundation headers (macOS/GNUstep).
const OBJCPP_HEADER = [
  "#import <Foundation/Foundation.h>",
  "#include <iostream>",
  "#include <sstream>",
  "#include <string>",
  // Overloads, not templates / message sends: the lift scans refuse
  // those in user code and must not fire on our own header.
  "static inline std::string slopString(const std::string &v) { return v; }",
  "static inline std::string slopString(NSString *v) { return v.UTF8String; }",
  "static inline std::string slopString(const char *v) { return v; }",
  "static inline std::string slopString(int v) { return std::to_string(v); }",
  "static inline std::string slopString(long v) { return std::to_string(v); }",
  "static inline std::string slopString(double v) { std::ostringstream os; os << v; return os.str(); }",
  "static inline std::string slopString(bool v) { return v ? \"true\" : \"false\"; }",
  "static inline void slopPrint(const std::string &v) { std::cout << v << std::endl; }",
  "static inline void slopPrint(NSString *v) { std::cout << v.UTF8String << std::endl; }",
  "static inline void slopPrint(const char *v) { std::cout << v << std::endl; }",
  "static inline void slopPrint(int v) { std::cout << v << std::endl; }",
  "static inline void slopPrint(long v) { std::cout << v << std::endl; }",
  "static inline void slopPrint(double v) { std::cout << v << std::endl; }",
  "static inline void slopPrint(bool v) { std::cout << (v ? \"true\" : \"false\") << std::endl; }",
].join("\n");
export const objectiveCpp = bracePreset({
  id: "objective-cpp", name: "Objective-C++", ext: ["mm"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "utf16", async: "none", memory: "rc" }),
  types: cTypes({ NSInteger: T.int, CGFloat: T.float, BOOL: T.bool, NSString: T.string,
    NSArray: T.array(T.int), NSDictionary: T.map(T.string, T.int), NSNumber: T.int }),
  typeTable: TT("int", "double", "bool", "std::string", "void", "int", {
    arrayOf: () => "NSArray*", mapOf: () => "NSDictionary*",
  }),
  paramStyle: "type-first", retStyle: "type-first", typeFirst: true,
  header: OBJCPP_HEADER,
  keywords: { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    YES: { kind: "bool", value: true }, NO: { kind: "bool", value: false },
    nil: { kind: "null" }, nullptr: { kind: "null" }, NULL: { kind: "null" } },
  liftCalls: { slopPrint: "print" },
  preprocess: (src, once) => {
    let out = src;
    // Strip our own emitted helpers/header types so emit -> lift is clean.
    out = out.replace(/^static inline (?:std::string|void) slop(?:String|Print)\([^\n]*\n/gm, "");
    out = out.replace(/\bstd::string\b/g, "NSString");
    // [(xs[0]) intValue] / [(counts["a"]) intValue] -> xs[0] / counts["a"]
    out = out.replace(/\[\(([^[\]]*(?:\[[^\]]*\])?)\) intValue\]/g, "$1");
    // for (NSNumber *v_ in xs) if (int v = [v_ intValue], true) { -> for (id v in xs) {
    out = out.replace(/for \(NSNumber \*(\w+)_ in ([^)]+)\) if \(int \1 = \1_\.intValue, true\) \{/g,
      "for (id $1 in $2) {");
    // slopString(x) is identity on lift (innermost-first, repeat)
    for (let prev = ""; prev !== out;) {
      prev = out;
      out = out.replace(/\bslopString\(([^()]*)\)/g, "$1");
    }
    out = stripFmtPrint(/\bNSLog\s*\(\s*@"(?:[^"\\]|\\.)*"\s*,\s*/g, "objective-cpp/nslog-format")(out, once);
    out = out.replace(/@"((?:[^"\\]|\\.)*)"/g, '"$1"');
    out = out.replace(/@\[/g, "[").replace(/@\{/g, "{").replace(/@\(([^()]*)\)/g, "($1)");
    out = out.replace(/\bNSString\s*\*/g, "NSString")
      .replace(/\bNSArray\s*\*/g, "NSArray")
      .replace(/\bNSDictionary\s*\*/g, "NSDictionary");
    return out;
  },
  scans: [
    [/\[\s*[A-Za-z_]\w*\s+[A-Za-z_]\w*[:\]]/, "T2", "objective-cpp/message", "Objective-C message sends not in subset"],
    [/@interface|@implementation|@property/, "T2", "objective-cpp/interface", "@interface/@implementation not in subset"],
    [/\^\s*\{|\^\s*\(/, "T2", "objective-cpp/block", "blocks not in subset"],
    [/\btemplate\s*</, "T2", "objective-cpp/template", "C++ templates not in subset"],
  ],
  emitScan: (module, once) => {
    // Class lowering emits `Counter this` / `c.bump(5)` — `this` is a
    // C++ keyword and bump is a free function, so it cannot compile.
    walk(module, (o) => {
      if (o.kind === "class")
        once("T2", "objective-cpp/class",
          "class decl has no Objective-C++ form in this subset " +
          "(@interface not modelled; lowering would emit invalid C++)");
      // translate() lowers classes before emit: the flattened form is
      // a `this` param/name, which is a C++ keyword.
      if ((o.kind === "fn" &&
           ((o.params as Param[] | undefined) ?? []).some((pp) => pp.name === "this")) ||
          (o.kind === "name" && o.name === "this"))
        once("T2", "objective-cpp/class",
          "lowered class uses `this`, a C++ keyword; classes not in subset");
      if (o.kind === "call" && (o.callee as Expr | undefined)?.kind === "member")
        once("T2", "objective-cpp/member-call",
          "member call has no Objective-C++ form in this subset");
      if (o.kind === "index" &&
          ["string", "interp"].includes((o.object as Expr | undefined)?.kind ?? ""))
        once("T2", "objective-cpp/string-index",
          "string indexing not in subset (collections unbox via intValue)");
    });
  },
  mainStyle: "main-fn", mainHead: "int main() {",
  // Untyped lets defaulted to int (`int name = @"slop"`, `int nums =
  // @[...]`): infer the obvious type from the initializer instead.
  letLine: (s, ex, ty) => {
    const inferred = !s.type && s.init ? {
      string: "std::string", interp: "std::string", array: "NSArray*",
      map: "NSDictionary*", int: "int", float: "double", bool: "bool",
      index: "int",
    }[s.init.kind] : undefined;
    const concat = !s.type && s.init?.kind === "binary" && s.init.op === "+" &&
      (s.init.left.kind === "string" || s.init.right.kind === "string" ||
       s.init.left.kind === "interp" || s.init.right.kind === "interp");
    return `${s.mutable ? "" : "const "}${concat ? "std::string" : inferred ?? ty(s.type)} ${s.name}${s.init ? ` = ${ex(s.init)}` : ""}`;
  },
  fnHead: (d, ty) => `${ty(d.ret)} ${d.name}(${d.params.map((p) => `${ty(p.type)} ${p.name}`).join(", ")}) {`,
  caps: { map: true, lambda: false },
  stmt: {
    forRange: (s, e) => `for (int ${s.name} = ${e(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${e(s.to)}; ${s.name}++) {`,
    // Fast enumeration yields NSNumber*; unbox to int for the body
    // (C++17 if-init keeps the single closing brace).
    forEach: (s, e) => `for (NSNumber *${s.name}_ in ${e(s.iter)}) if (int ${s.name} = ${s.name}_.intValue, true) {`,
  },
  expr: {
    arrayFn: (items) => `@[${items.map((i) => `@(${i})`).join(", ")}]`,
    mapFn: (es, self) => `@{${es.map((e) =>
      `${e.key.kind === "string" ? `@"${e.key.value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : `@(${self(e.key)})`}: @(${self(e.value)})`).join(", ")}}`,
    trueLit: "YES", falseLit: "NO", nullLit: "nil",
    indexFn: (obj, idx, self) =>
      `[(${self(obj)}[${idx.kind === "string"
        ? `@"${idx.value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
        : self(idx)}]) intValue]`,
    binFn: (op, l, r, self) => {
      const stringy = (e: Expr): boolean => e.kind === "string" ||
        e.kind === "interp" ||
        (e.kind === "binary" && e.op === "+" && (stringy(e.left) || stringy(e.right)));
      return op === "+" && (stringy(l) || stringy(r))
        ? `(slopString(${self(l)}) + slopString(${self(r)}))` : null;
    },
    interpFn: (parts, self) =>
      `(${parts.map((p) => `slopString(${self(p)})`).join(" + ")})`,
    callFn: (callee, args, self) => callee.kind === "name" && callee.name === "print"
      ? args.map((a) => `slopPrint(${self(a)})`).join("; ") : null,
  },
  importRes: [[/^\s*#(?:import|include)\s*[<"]([^>"]+)[>"].*$/gm, "include"]],
  importLine: (s) => s === "Foundation/Foundation.h" || s.includes("/")
    ? `#import <${s}>` : `#include <${s}>`,
  structLine: (d, ty) => `struct ${d.name} {\n${d.fields.map((f) => `  ${ty(f.type)} ${f.name};`).join("\n")}\n};`,
});

export const raku = bracePreset({
  id: "raku", name: "Raku", ext: ["raku", "rakumod"], // .pl/.pm are Perl's
  sem: sem({ intOverflow: "bigint", division: "float", truthiness: "python", null: "nil", string: "utf8", async: "promise", memory: "gc" }),
  types: { Int: T.int, Num: T.float, Rat: T.float, Bool: T.bool, Str: T.string, Any: T.any },
  typeTable: TT("Int", "Num", "Bool", "Str", "void", "Any"),
  fnKw: ["sub", "method"], paramStyle: "bare", retStyle: "arrow",
  opMap: { "~": "+" },
  letKws: ["my", "our", "state"],
  keywords: { True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    Nil: { kind: "null" } },
  preprocess: (src, once) => {
    // sigils: $name -> name outside strings (subset: scalar sigil only)
    if (/[@%][A-Za-z_]/.test(src))
      once("T2", "raku/sigil", "@/% sigils (array/hash) not in subset; scalar $ only");
    if (/\.\.\^/.test(src)) once("T1", "raku/range-exclusive", "..^ exclusive range bridged to inclusive");
    return src.replace(/\$([A-Za-z_]\w*)/g, "$1")
      .replace(/\.\.\^/g, "..")
      .replace(/\bloop\s*\(/g, "for (")
      .replace(/\blast\s*;/g, "break;").replace(/\bnext\s*;/g, "continue;")
      .replace(/-->/g, "->")
      .replace(/(^|[;{]\s*)say\s+([^;{}]+);/gm, "$1print($2);")
      .replace(/(^|[;{]\s*)note\s+([^;{}]+);/gm, "$1print($2);");
  },
  scans: [
    [/\bgrammar\b|\btoken\b|\brule\b/, "T2", "raku/grammar", "grammars not in subset"],
    [/\bgiven\b|\bwhen\b/, "T2", "raku/given-when", "given/when not in subset"],
    [/\breact\b|\bsupply\b|\bwhenever\b/, "T2", "raku/react", "react/supply not in subset"],
    [/\s~~\s/, "T2", "raku/smartmatch", "smartmatch not in subset"],
  ],
  mainStyle: "unwrap",
  letLine: (s, ex) => `my $${s.name}${s.init ? ` = ${ex(s.init)}` : ""}`,
  fnHead: (d, ty) => `sub ${d.name}(${d.params.map((p) => `$${p.name}`).join(", ")})${d.ret && d.ret.kind !== "void" ? ` --> ${ty(d.ret)}` : ""} {`,
  expr: {
    trueLit: "True", falseLit: "False", nullLit: "Nil", concatOp: "~",
    nameFn: (n) => `$${n}`,
    callFn: (callee, args, self) => {
      if (callee.kind !== "name") return null;
      if (callee.name === "print") return `say ${args.map(self).join(", ")}`;
      return `${callee.name}(${args.map(self).join(", ")})`;
    },
    lambdaFn: (l, self) => `-> ${l.params.map((p) => `$${p.name}`).join(", ")} { ${Array.isArray(l.body) ? "" : self(l.body)} }`,
    mapFn: (es, self) => `%(${es.map((e) => `${self(e.key)} => ${self(e.value)}`).join(", ")})`,
  },
  caps: { lambda: true, map: true },
  liftCalls: { say: "print" },
  stmt: {
    // assignment targets/lets already sigiled via nameFn; if/while parenless
    ifHead: (c) => `if ${c} {`, whileHead: (c) => `while ${c} {`,
    forRange: (s, e) => `loop (my $${s.name} = ${e(s.from)}; $${s.name} ${s.inclusive ? "<=" : "<"} ${e(s.to)}; $${s.name}++) {`,
    forEach: (s, e) => `for ${e(s.iter)} -> $${s.name} {`,
    breakLine: "last", continueLine: "next",
  },
  liftCalls: { say: "print" },
});

// ============================================================ line languages
const kwBool = { true: { kind: "bool", value: true } as Expr, false: { kind: "bool", value: false } as Expr };

export const ring = linePreset({
  id: "ring", name: "Ring", ext: ["ring"],
  sem: sem({ intOverflow: "float53", division: "float", truthiness: "c-like", null: "null", string: "utf8", async: "none", memory: "rc" }),
  typeTable: TT("number", "number", "number", "string", "void", "object"),
  lineComments: ["//", "#"], blockComments: [["/*", "*/"]],
  fnHead: /^func\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*$/i,
  fnEnd: /^end$/i,
  ifHead: /^if\s+(.+)$/i, elseIfHead: /^elseif\s+(.+)$/i, elseLine: /^else$/i, ifEnd: /^ok$/i,
  whileHead: /^while\s+(.+)$/i, whileEnd: /^end$/i,
  forRange: /^for\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s+to\s+(.+)$/i,
  forEach: /^for\s+([A-Za-z_]\w*)\s+in\s+(.+)$/i, forEnd: /^next$/i,
  printRe: /^see\s+(.+)$/i,
  scans: [
    [/\bswitch\b/, "T2", "ring/switch", "switch/on not in subset"],
    [/\bclass\b/, "T2", "ring/class", "classes not in subset"],
    [/\btry\b/, "T2", "ring/try", "try/catch not in subset"],
  ],
  mainStyle: "unwrap",
  fnHeadEmit: (d) => `func ${d.name}(${d.params.map((p) => p.name).join(", ")})`,
  fnEndEmit: "end",
  letLine: (s, ex) => `${s.name} = ${s.init ? ex(s.init) : "0"}`,
  stmt: {
    ifHead: (c) => `if ${c}`, elseLine: "else", ifEnd: "ok",
    whileHead: (c) => `while ${c}`, whileEnd: "end",
    forRange: (s, e) => `for ${s.name} = ${e(s.from)} to ${s.inclusive ? e(s.to) : `(${e(s.to)} - 1)`}`,
    forEach: (s, e) => `for ${s.name} in ${e(s.iter)}`, forEnd: "next",
    comment: (t) => `// ${t}`,
    breakLine: "exit", continueLine: "loop",
    printLine: (args) => `see ${args.join(" + ")}`,
  },
  expr: { trueLit: "true", falseLit: "false", nullLit: "NULL",
    op: { "==": "=" } },
  exprFix: (s) => s.replace(/(?<![<>=!])=(?!=)/g, "=="),
  keywords: { ...kwBool, NULL: { kind: "null" } },
});

/** Indent blocks -> explicit `end` lines so the line parser can claim them. */
function indentToEnd(src: string, opener: RegExp): string {
  const out: string[] = [];
  const stack: number[] = [];
  for (const raw of src.split("\n")) {
    if (!raw.trim()) continue;
    const ind = raw.length - raw.trimStart().length;
    if (/^(else|elseif|elsif)\b/.test(raw.trim()) && stack.length &&
        ind <= stack[stack.length - 1]!) {
      stack.pop(); out.push(raw.trim()); stack.push(ind); continue;
    }
    while (stack.length && ind <= stack[stack.length - 1]!) { stack.pop(); out.push("end"); }
    out.push(raw.trim());
    if (opener.test(raw.trim()) &&
        (/[:]\s*$/.test(raw.trim()) || /->\s*$/.test(raw.trim()) ||
         !/->\s*\S/.test(raw))) stack.push(ind);
  }
  while (stack.length) { stack.pop(); out.push("end"); }
  return out.join("\n");
}

export const moonscript = linePreset({
  id: "moonscript", name: "MoonScript", ext: ["moon"],
  sem: sem({ intOverflow: "float53", division: "float", truthiness: "python", null: "nil", string: "bytes", async: "coroutine", memory: "gc" }),
  typeTable: TT("number", "number", "boolean", "string", "nil", "any"),
  lineComments: ["--"],
  preprocess: (src, once) => {
    let s = src.replace(/~=/g, "!=");
    if (/\.\./.test(s)) once("T1", "moonscript/concat", ".. concatenation bridged to +");
    s = s.replace(/\.\./g, "+");
    s = s.replace(/\bclass\s+(\w+)(?:\s+extends\s+\w+)?/g, (_m) => {
      once("T2", "moonscript/class", "classes not in subset");
      return "class";
    });
    return indentToEnd(s, /^(if|while|for|else|elseif)\b|->\s*$|=>\s*$/);
  },
  fnHead: /^([A-Za-z_]\w*)\s*=\s*\(([^)]*)\)\s*->\s*$/,
  fnHeadExpr: /^([A-Za-z_]\w*)\s*=\s*\(([^)]*)\)\s*->\s*(.+)$/,
  fnEnd: /^end$/,
  ifHead: /^if\s+(.+?)(?:\s+then)?$/, elseIfHead: /^elseif\s+(.+?)(?:\s+then)?$/,
  elseLine: /^else$/, ifEnd: /^end$/,
  whileHead: /^while\s+(.+?)(?:\s+do)?$/, whileEnd: /^end$/,
  forRange: /^for\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s*,\s*(.+?)(?:\s+do)?$/,
  forEach: /^for\s+([A-Za-z_]\w*)\s+in\s+(.+?)(?:\s+do)?$/, forEnd: /^end$/,
  letRe: /^local\s+([A-Za-z_]\w*)\s*(?:=\s*(.+))?$/,
  printRe: /^print\s+(.+)$/,
  opMap: { and: "&&", or: "||", not: "!" },
  keywords: { ...kwBool, nil: { kind: "null" } },
  scans: [[/\bwith\b|\bswitch\b/, "T2", "moonscript/with-switch", "with/switch not in subset"]],
  mainStyle: "unwrap", tailReturn: true,
  fnHeadEmit: (d) => `${d.name} = (${d.params.map((p) => p.name).join(", ")}) ->`,
  fnEndEmit: "",
  letLine: (s, ex) => `local ${s.name}${s.init ? ` = ${ex(s.init)}` : ""}`,
  stmt: {
    ifHead: (c) => `if ${c}`, elseLine: "else", ifEnd: "",
    whileHead: (c) => `while ${c}`, whileEnd: "",
    forRange: (s, e) => `for ${s.name} = ${e(s.from)}, ${s.inclusive ? e(s.to) : `(${e(s.to)} - 1)`}`,
    forEach: (s, e) => `for ${s.name} in ${e(s.iter)}`, forEnd: "",
    comment: (t) => `-- ${t}`,
    printLine: (args) => `print(${args.join(", ")})`,
  },
  expr: { nullLit: "nil", concatOp: "..",
    mapFn: (es, self) => `{${es.map((e) => `[${self(e.key)}]: ${self(e.value)}`).join(", ")}}`,
    lambdaFn: (l, self) => `(${l.params.map((p) => p.name).join(", ")}) -> ${Array.isArray(l.body) ? "nil" : self(l.body)}`,
    op: { "&&": "and", "||": "or", "!": "not ", "!=": "~=" } },
  caps: { map: true, lambda: true },
  exprFix: (s) => s.replace(/\[("(?:[^"\\]|\\.)*")\]\s*:/g, "$1:"),
  primaryHook: (pp) => {
    if (!pp.is("(")) return null;
    const save = pp.pos; pp.next();
    const params: Param[] = []; let ok = true;
    while (!pp.is(")") && !pp.eof()) {
      if (pp.peek().kind !== "ident") { ok = false; break; }
      params.push({ name: pp.ident() });
      if (!pp.match(",")) break;
    }
    if (!ok || !pp.match(")") || !pp.match("->")) { pp.pos = save; return null; }
    return { kind: "lambda", params, body: pp.parseExpr() };
  },
  liftCalls: { print: "print" },
});

export const terra = linePreset({
  id: "terra", name: "Terra", ext: ["t"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "python", null: "nil", string: "bytes", async: "none", memory: "manual" }),
  types: { int: T.int, int32: T.int, int64: T.int, double: T.float, float: T.float, bool: T.bool, rawstring: T.string },
  typeTable: TT("int", "double", "bool", "rawstring", "void", "int"),
  lineComments: ["--"],
  preprocess: stripFmtPrint(/\bC\.printf\s*\(\s*"(?:[^"\\]|\\.)*"\s*,\s*/g, "terra/printf-format"),
  fnHead: /^terra\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?::\s*(\w+))?\s*$/,
  fnEnd: /^end$/,
  ifHead: /^if\s+(.+?)\s+then$/, elseIfHead: /^elseif\s+(.+?)\s+then$/,
  elseLine: /^else$/, ifEnd: /^end$/,
  whileHead: /^while\s+(.+?)\s+do$/, whileEnd: /^end$/,
  forRange: /^for\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s*,\s*(.+?)\s+do$/,
  forEach: /^for\s+([A-Za-z_]\w*)\s+in\s+(.+?)\s+do$/, forEnd: /^end$/,
  letRe: /^var\s+([A-Za-z_]\w*)(?:\s*:\s*\w+)?\s*(?:=\s*(.+))?$/,
  opMap: { and: "&&", or: "||", not: "!", "~=": "!=" },
  keywords: { ...kwBool, nil: { kind: "null" } },
  scans: [
    [/\bquote\b|\bescape\b/, "T2", "terra/quote", "quote/escape metaprogramming not in subset"],
    [/\bstruct\s+\w+\s*\{/, "T2", "terra/struct", "structs not in subset"],
    [/^\s*local\s+terra/m, "T2", "terra/local-terra", "local terra functions not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "terra main()", mainEnd: "end",
  fnHeadEmit: (d, ty) => `terra ${d.name}(${d.params.map((p) => `${p.name}: ${ty(p.type)}`).join(", ")})${hasReturn(d) ? `: ${ty(d.ret)}` : ""}`,
  fnEndEmit: "end",
  letLine: (s, ex, ty) => `var ${s.name}${s.type ? `: ${ty(s.type)}` : ""}${s.init ? ` = ${ex(s.init)}` : ""}`,
  stmt: {
    ifHead: (c) => `if ${c} then`, elseLine: "else", ifEnd: "end",
    whileHead: (c) => `while ${c} do`, whileEnd: "end",
    forRange: (s, e) => `for ${s.name} = ${e(s.from)}, ${s.inclusive ? e(s.to) : `(${e(s.to)} - 1)`} do`,
    forEach: (s, e) => `for ${s.name} in ${e(s.iter)} do`, forEnd: "end",
    comment: (t) => `-- ${t}`,
    compound: "expand", continueLine: null,
    printLine: (args) => `C.printf("%d\\n", ${args.join(", ")})`,
  },
  expr: { nullLit: "nil",
    mapFn: (es, self) => `{${es.map((e) => `[${self(e.key)}] = ${self(e.value)}`).join(", ")}}`,
    op: { "&&": "and", "||": "or", "!": "not ", "!=": "~=" } },
  caps: { map: true },
  exprFix: (s) => s.replace(/\[("(?:[^"\\]|\\.)*")\]\s*=/g, "$1:"),
});

const basicTypes: Record<string, Type> = {
  Long: T.int, Integer: T.int, Int: T.int, Double: T.float, Single: T.float,
  Boolean: T.bool, String: T.string, Variant: T.any, Object: T.any,
};
export const vba = linePreset({
  id: "vba", name: "VBA", ext: ["bas", "cls", "frm"],
  sem: sem({ intOverflow: "panic", division: "float", truthiness: "c-like", null: "null", string: "utf16", async: "none", memory: "rc" }),
  types: basicTypes,
  typeTable: TT("Long", "Double", "Boolean", "String", "Variant", "Long"),
  lineComments: ["'"],
  skipLine: /^(Option\s+Explicit|Attribute\s+.*)$/i,
  fnHead: /^(?:Public\s+|Private\s+)?(?:Function|Sub)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)(?:\s+As\s+(\w+))?\s*$/i,
  fnEnd: /^End\s+(?:Function|Sub)$/i,
  ifHead: /^If\s+(.+?)\s+Then$/i, elseIfHead: /^ElseIf\s+(.+?)\s+Then$/i,
  elseLine: /^Else$/i, ifEnd: /^End\s+If$/i,
  whileHead: /^Do\s+While\s+(.+)$/i, whileEnd: /^Loop$/i,
  forRange: /^For\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s+To\s+(.+)$/i,
  forEach: /^For\s+Each\s+([A-Za-z_]\w*)\s+In\s+(.+)$/i, forEnd: /^Next(?:\s+\w+)?$/i,
  letRe: /^Dim\s+([A-Za-z_]\w*)(?:\s+As\s+\w+)?(?:\s*=\s*(.+))?$/i,
  printRe: /^(?:Debug\.Print|MsgBox)\s+(.+)$/i,
  assignFix: (line) => {
    const m = line.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/);
    return null; // resolved in bodyFix (needs fn name); placeholder keeps shape
  },
  bodyFix: (body, d) => body.map((s) =>
    s.kind === "assign" && s.target.kind === "name" &&
    s.target.name.toLowerCase() === d.name.toLowerCase()
      ? { kind: "return", value: s.value } : s),
  emitBodyFix: (body, d) => body.map((s) =>
    s.kind === "return" && s.value
      ? { kind: "assign", target: name(d.name), op: "=", value: s.value } : s),
  opMap: { And: "&&", Or: "||", Not: "!", "<>": "!=", "&": "+" },
  keywords: { True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    Nothing: { kind: "null" }, Null: { kind: "null" } },
  exprFix: (s) => s.replace(/(?<![<>=!])=(?!=)/g, "=="),
  scans: [
    [/\bOn\s+Error\b/i, "T2", "vba/on-error", "On Error handling not in subset"],
    [/\bGoTo\b/i, "T2", "vba/goto", "GoTo not in subset"],
    [/\bDeclare\s+(?:PtrSafe\s+)?Function\b/i, "T2", "vba/declare", "WinAPI Declare not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "Sub Main()", mainEnd: "End Sub",
  fnHeadEmit: (d, ty) => hasReturn(d)
    ? `Function ${d.name}(${d.params.map((p) => `${p.name} As ${ty(p.type)}`).join(", ")}) As ${ty(d.ret)}`
    : `Sub ${d.name}(${d.params.map((p) => `${p.name} As ${ty(p.type)}`).join(", ")})`,
  fnEndEmit: (d) => hasReturn(d) ? "End Function" : "End Sub",
  letLine: (s, ex, ty) => `Dim ${s.name} As ${ty(s.type)}${s.init ? `\n${s.name} = ${ex(s.init)}` : ""}`,
  stmt: {
    ifHead: (c) => `If ${c} Then`, elseLine: "Else", ifEnd: "End If",
    whileHead: (c) => `Do While ${c}`, whileEnd: "Loop",
    forRange: (s, e) => `For ${s.name} = ${e(s.from)} To ${s.inclusive ? e(s.to) : `(${e(s.to)} - 1)`}`,
    forEach: (s, e) => `For Each ${s.name} In ${e(s.iter)}`, forEnd: "Next",
    comment: (t) => `' ${t}`,
    compound: "expand", breakLine: "Exit For", continueLine: null,
    returnLine: () => "Exit Function",
    printLine: (args) => `Debug.Print ${args.join("; ")}`,
  },
  expr: { trueLit: "True", falseLit: "False", nullLit: "Nothing", concatOp: "&",
    op: { "&&": "And", "||": "Or", "!": "Not ", "!=": "<>", "==": "=" } },
});

export const xojo = linePreset({
  id: "xojo", name: "Xojo", ext: ["xojo_code"],
  sem: sem({ intOverflow: "wrap", division: "float", truthiness: "strict-bool", null: "nil", string: "utf8", async: "none", memory: "rc" }),
  types: basicTypes,
  typeTable: TT("Integer", "Double", "Boolean", "String", "Variant", "Integer"),
  lineComments: ["//", "'"],
  fnHead: /^(?:Public\s+|Private\s+|Protected\s+)?(?:Function|Sub)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)(?:\s+As\s+(\w+))?\s*$/i,
  fnEnd: /^End\s+(?:Function|Sub)$/i,
  ifHead: /^If\s+(.+?)\s+Then$/i, elseIfHead: /^ElseIf\s+(.+?)\s+Then$/i,
  elseLine: /^Else$/i, ifEnd: /^End\s+If$/i,
  whileHead: /^While\s+(.+)$/i, whileEnd: /^Wend$/i,
  forRange: /^For\s+(?:Dim\s+)?([A-Za-z_]\w*)(?:\s+As\s+\w+)?\s*=\s*(.+?)\s+To\s+(.+)$/i,
  forEach: /^For\s+Each\s+(?:Dim\s+)?([A-Za-z_]\w*)(?:\s+As\s+\w+)?\s+In\s+(.+)$/i,
  forEnd: /^Next(?:\s+\w+)?$/i,
  letRe: /^(?:Dim|Var)\s+([A-Za-z_]\w*)(?:\s+As\s+\w+)?(?:\s*=\s*(.+))?$/i,
  printRe: /^Print\s*\((.+)\)$/i,
  opMap: { And: "&&", Or: "||", Not: "!", "<>": "!=", "&": "+" },
  keywords: { True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    Nil: { kind: "null" } },
  scans: [
    [/\bAddHandler\b/i, "T2", "xojo/addhandler", "AddHandler delegates not in subset"],
    [/\bDeclare\s+Function\b/i, "T2", "xojo/declare", "Declare (FFI) not in subset"],
    [/\bTry\b/i, "T2", "xojo/try", "Try/Catch not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "Sub Main()", mainEnd: "End Sub",
  fnHeadEmit: (d, ty) => hasReturn(d)
    ? `Function ${d.name}(${d.params.map((p) => `${p.name} As ${ty(p.type)}`).join(", ")}) As ${ty(d.ret)}`
    : `Sub ${d.name}(${d.params.map((p) => `${p.name} As ${ty(p.type)}`).join(", ")})`,
  fnEndEmit: (d) => hasReturn(d) ? "End Function" : "End Sub",
  letLine: (s, ex, ty) => `Dim ${s.name} As ${ty(s.type)}${s.init ? ` = ${ex(s.init)}` : ""}`,
  stmt: {
    ifHead: (c) => `If ${c} Then`, elseLine: "Else", ifEnd: "End If",
    whileHead: (c) => `While ${c}`, whileEnd: "Wend",
    forRange: (s, e) => `For ${s.name} As Integer = ${e(s.from)} To ${s.inclusive ? e(s.to) : `(${e(s.to)} - 1)`}`,
    forEach: (s, e) => `For Each ${s.name} As Variant In ${e(s.iter)}`, forEnd: "Next",
    comment: (t) => `// ${t}`,
    breakLine: "Exit", continueLine: "Continue",
    printLine: (args) => `Print(${args.join(", ")})`,
  },
  expr: { trueLit: "True", falseLit: "False", nullLit: "Nil", concatOp: "&",
    mapFn: (es, self) => `New Dictionary(${es.map((e) => `${self(e.key)}: ${self(e.value)}`).join(", ")})`,
    op: { "&&": "And", "||": "Or", "!": "Not ", "!=": "<>", "==": "=" } },
  caps: { map: true },
  exprFix: (s0) => {
    let s = s0.replace(/(?<![<>=!])=(?!=)/g, "==");
    for (;;) { // nested dictionaries: convert one layer per pass
      const at = s.indexOf("New Dictionary(");
      if (at < 0) return s;
      let depth = 1, done = false;
      for (let k = at + 15; k < s.length; k++) {
        if (s[k] === "(") depth++;
        if (s[k] === ")" && --depth === 0) {
          s = s.slice(0, at) + "{" + s.slice(at + 15, k) + "}" + s.slice(k + 1);
          done = true; break;
        }
      }
      if (!done) return s;
    }
  },
});

export const plI = linePreset({
  id: "pl-i", name: "PL/I", ext: ["pli", "pl1"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "manual" }),
  types: { "FIXED": T.int, "FLOAT": T.float, "BIT": T.bool, "CHAR": T.string },
  typeTable: TT("FIXED BIN(31)", "FLOAT BIN(53)", "BIT(1)", "CHAR(255) VARYING", "FIXED BIN(31)", "FIXED BIN(31)"),
  blockComments: [["/*", "*/"]],
  preprocess: (src) => src
    .replace(/\bPUT\s+SKIP\s+LIST\s*\(\s*/gi, "print(")
    .replace(/\bDCL\b/gi, "DECLARE")
    .replace(/^\s*END;\s*\n\s*ELSE\s+DO;/gim, "ELSE DO;"),
  fnHead: /^([A-Za-z_]\w*)\s*:\s*PROC(?:EDURE)?\s*(?:\(([^)]*)\))?\s*(?:RETURNS\s*\(([^)]*(?:\([^)]*\))?[^)]*)\))?\s*(?:OPTIONS\s*\([^)]*\))?\s*$/i,
  fnEnd: /^END(?:\s+\w+)?$/i,
  ifHead: /^IF\s+(.+?)\s+THEN\s+DO$/i, elseLine: /^ELSE\s+DO$/i, ifEnd: /^END$/i,
  whileHead: /^DO\s+WHILE\s*\((.+)\)$/i, whileEnd: /^END$/i,
  forRange: /^DO\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s+TO\s+(.+)$/i, forEnd: /^END$/i,
  declRe: /^DECLARE\s+([A-Za-z_]\w*)\s+.+$/i,
  returnRe: /^RETURN(?:\s*\((.+)\))?$/i,
  paramParse: (s) => s.trim() ? s.split(",").map((n) => ({ name: n.trim() })) : [],
  retParse: (s) => s ? T.int : undefined,
  keywords: { "1": { kind: "bool", value: true } },
  scans: [
    [/\bON\s+\w+\b/i, "T2", "pl-i/on-condition", "ON conditions not in subset"],
    [/\bBASED\b|\bPOINTER\b/i, "T2", "pl-i/pointer", "based/pointer storage not in subset"],
    [/\bGO\s*TO\b/i, "T2", "pl-i/goto", "GO TO not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "MAIN: PROC OPTIONS(MAIN);", mainEnd: "END MAIN;",
  semi: ";",
  fnHeadEmit: (d) => `${d.name.toUpperCase()}: PROC(${d.params.map((p) => p.name.toUpperCase()).join(", ")})${hasReturn(d) ? " RETURNS(FIXED BIN(31))" : ""};`,
  fnEndEmit: (d) => `END ${d.name.toUpperCase()};`,
  letLine: (s, ex) => `DECLARE ${s.name.toUpperCase()} FIXED BIN(31)${s.init ? `;\n${s.name.toUpperCase()} = ${ex(s.init)}` : ""}`,
  stmt: {
    ifHead: (c) => `IF ${c} THEN DO;`, elseLine: "END;\nELSE DO;", ifEnd: "END;",
    whileHead: (c) => `DO WHILE(${c});`, whileEnd: "END;",
    forRange: (s, e) => `DO ${s.name.toUpperCase()} = ${e(s.from)} TO ${s.inclusive ? e(s.to) : `(${e(s.to)} - 1)`};`,
    forEnd: "END;",
    comment: (t) => `/* ${t} */`,
    compound: "expand", breakLine: "LEAVE", continueLine: "ITERATE",
    returnLine: (v) => v ? `RETURN(${v})` : "RETURN",
    printLine: (args) => `PUT SKIP LIST(${args.join(", ")})`,
  },
  expr: { trueLit: "'1'B", falseLit: "'0'B", nullLit: "NULL", concatOp: "||",
    nameFn: (n) => n.toUpperCase(),
    callFn: (callee, args, self) => callee.kind === "name"
      ? `${callee.name.toUpperCase()}(${args.map(self).join(", ")})` : null,
    op: { "&&": "&", "||": "|", "!": "^", "!=": "^=", "==": "=" } },
  opMap: { "&": "&&", "|": "||" },
  exprFix: (s) => s.replace(/\|\|/g, "+").replace(/(?<![<>=!])=(?!=)/g, "=="),
});

export const rpg = linePreset({
  id: "rpg", name: "RPG", ext: ["rpgle", "rpg"],
  sem: sem({ intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "null", string: "bytes", async: "none", memory: "manual" }),
  types: { int: T.int, packed: T.float, ind: T.bool, varchar: T.string, char: T.string,
    "int(10)": T.int, "varchar(255)": T.string, "packed(15:5)": T.float },
  typeTable: TT("int(10)", "packed(15:5)", "ind", "varchar(255)", "int(10)", "int(10)"),
  lineComments: ["//"],
  skipLine: /^\*\*FREE$/i,
  preprocess: (src, once) => {
    // dcl-pi block inside dcl-proc: fold params into the proc head
    return src.replace(
      /dcl-proc\s+(\w+)\s*;\s*\n\s*dcl-pi\s+\*n\s+([\w()]+)\s*;\n([\s\S]*?)\n\s*end-pi\s*;/gi,
      (_m, fn, ret, params) => {
        const ps = params.split("\n").map((l: string) => l.trim().replace(/;$/, ""))
          .filter(Boolean).map((l: string) => {
            const mm = l.match(/^(\w+)\s+([\w()]+)/);
            return mm ? `${mm[1]}: ${mm[2]}` : l;
          }).join(", ");
        return `dcl-proc ${fn}[${ps}] -> ${ret};`;
      });
  },
  fnHead: /^dcl-proc\s+([A-Za-z_]\w*)\s*(?:\[([^\]]*)\]\s*->\s*([\w()]+)|\(([^)]*)\))?\s*$/i,
  fnEnd: /^end-proc$/i,
  ifHead: /^if\s+(.+)$/i, elseIfHead: /^elseif\s+(.+)$/i, elseLine: /^else$/i, ifEnd: /^endif$/i,
  whileHead: /^dow\s+(.+)$/i, whileEnd: /^enddo$/i,
  forRange: /^for\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s+to\s+(.+)$/i,
  forEach: /^for-each\s+([A-Za-z_]\w*)\s+in\s+(.+)$/i, forEnd: /^endfor$/i,
  letRe: /^dcl-s\s+([A-Za-z_]\w*)\s+[\w()]+(?:\s+inz\((.+)\))?$/i,
  printRe: /^dsply\s+(.+)$/i,
  retParse: (s) => s ? T.int : undefined,
  keywords: { "*on": { kind: "bool", value: true } },
  scans: [
    [/\bexsr\b|\bbegsr\b/i, "T2", "rpg/subroutine", "subroutines not in subset"],
    [/\bmonitor\b/i, "T2", "rpg/monitor", "monitor/on-error not in subset"],
    [/\bchain\b|\bread\b|\bwrite\b/i, "T2", "rpg/file-io", "database file I/O not in subset"],
  ],
  mainStyle: "unwrap", semi: ";", header: "**FREE",
  fnHeadEmit: (d, ty) =>
    `dcl-proc ${d.name};\n  dcl-pi *n ${ty(d.ret)};` +
    (d.params.length ? "\n" + d.params.map((p) => `    ${p.name} ${ty(p.type)} value;`).join("\n") : "") +
    `\n  end-pi;`,
  fnEndEmit: "end-proc;",
  letLine: (s, ex, ty) => `dcl-s ${s.name} ${ty(s.type)}${s.init ? ` inz(${ex(s.init)})` : ""}`,
  stmt: {
    ifHead: (c) => `if ${c};`, elseLine: "else;", ifEnd: "endif;",
    whileHead: (c) => `dow ${c};`, whileEnd: "enddo;",
    forRange: (s, e) => `for ${s.name} = ${e(s.from)} to ${s.inclusive ? e(s.to) : `(${e(s.to)} - 1)`};`,
    forEach: (s, e) => `for-each ${s.name} in ${e(s.iter)};`,
    forEnd: "endfor;", breakLine: "leave", continueLine: "iter",
    comment: (t) => `// ${t}`,
    printLine: (args) => `dsply ${args.join(" + ")}`,
  },
  expr: { trueLit: "*on", falseLit: "*off", nullLit: "*null",
    op: { "&&": "and", "||": "or", "!": "not ", "==": "=" } },
  opMap: { and: "&&", or: "||", not: "!" },
  exprFix: (s) => s.replace(/\*null\b/gi, "0").replace(/\*off\b/gi, "false")
    .replace(/\*on\b/gi, "true")
    .replace(/(?<![<>=!])=(?!=)/g, "=="),
});

export const vimscript = linePreset({
  id: "vimscript", name: "Vimscript", ext: ["vim"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "rc" }),
  typeTable: TT("Number", "Float", "Bool", "String", "Number", "Any"),
  lineComments: ['"'],
  preprocess: (src) => src
    .replace(/\ba:([A-Za-z_]\w*)/g, "$1")
    .replace(/\bl:([A-Za-z_]\w*)/g, "$1")
    .replace(/^\s*call\s+/gm, ""),
  fnHead: /^function!?\s+([A-Za-z_][\w#]*)\s*\(([^)]*)\)(?:\s+abort)?\s*$/,
  fnEnd: /^endfunction$/,
  ifHead: /^if\s+(.+)$/, elseIfHead: /^elseif\s+(.+)$/, elseLine: /^else$/, ifEnd: /^endif$/,
  whileHead: /^while\s+(.+)$/, whileEnd: /^endwhile$/,
  forEach: /^for\s+([A-Za-z_]\w*)\s+in\s+(.+)$/, forEnd: /^endfor$/,
  letRe: /^let\s+([A-Za-z_]\w*)\s*=\s*(.+)$/,
  printRe: /^echo\s+(.+)$/,
  scans: [
    [/\bexecute\b|\bexe\b/, "T2", "vimscript/execute", "execute (eval) not in subset"],
    [/^\s*set\s+\w/m, "T2", "vimscript/set-option", "editor options not in subset"],
    [/\bg:[A-Za-z_]/, "T2", "vimscript/global", "g: globals not in subset"],
  ],
  mainStyle: "unwrap",
  fnHeadEmit: (d) => `function! ${d.name}(${d.params.map((p) => p.name).join(", ")}) abort`,
  fnEndEmit: "endfunction",
  letLine: (s, ex) => `let ${s.name} = ${s.init ? ex(s.init) : "0"}`,
  stmt: {
    ifHead: (c) => `if ${c}`, elseLine: "else", ifEnd: "endif",
    whileHead: (c) => `while ${c}`, whileEnd: "endwhile",
    forRange: (s, e) => `for ${s.name} in range(${e(s.from)}, ${s.inclusive ? `(${e(s.to)} + 1)` : e(s.to)})`,
    forEach: (s, e) => `for ${s.name} in ${e(s.iter)}`, forEnd: "endfor",
    comment: (t) => `" ${t}`,
    assignLine: (s, ex) => `let ${ex(s.target)} ${s.op} ${ex(s.value)}`,
    printLine: (args) => `echo ${args.join(" . ")}`,
  },
  expr: { trueLit: "v:true", falseLit: "v:false", nullLit: "v:null", concatOp: ".",
    mapFn: (es, self) => `{${es.map((e) => `${self(e.key)}: ${self(e.value)}`).join(", ")}}`,
    lambdaFn: (l, self) => `{${l.params.map((p) => p.name).join(", ")} -> ${Array.isArray(l.body) ? "0" : self(l.body)}}`,
    op: { "&&": "&&", "||": "||", "==": "==#" } },
  caps: { map: true, lambda: true },
  exprFix: (s) => s.replace(/==#/g, "==").replace(/ \. /g, " + "),
  primaryHook: (pp) => {
    if (!pp.is("{")) return null;
    const save = pp.pos; pp.next();
    const params: Param[] = []; let ok = true;
    while (!pp.is("->") && !pp.eof()) {
      if (pp.peek().kind !== "ident") { ok = false; break; }
      params.push({ name: pp.ident() });
      if (!pp.match(",")) break;
    }
    if (!ok || !params.length || !pp.match("->")) { pp.pos = save; return null; }
    const body = pp.parseExpr();
    if (!pp.match("}")) { pp.pos = save; return null; }
    return { kind: "lambda", params, body };
  },
  keywords: { "v:true": { kind: "bool", value: true } },
});

export const whiley = linePreset({
  id: "whiley", name: "Whiley", ext: ["whiley"],
  sem: sem({ intOverflow: "bigint", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "gc" }),
  types: { int: T.int, real: T.float, bool: T.bool, string: T.string, void: T.void },
  typeTable: TT("int", "real", "bool", "string", "void", "int"),
  lineComments: ["//"],
  preprocess: (src, once) => {
    let s = src.replace(/io::println\s*\(/g, "print(");
    s = indentToEnd(s, /^(function|method|if|while|for|else)\b/);
    return s;
  },
  skipLine: /^import\s+.*$/,
  fnHead: /^(?:public\s+)?(?:function|method)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)(?:\s*->\s*(\w+))?\s*:?\s*$/,
  fnEnd: /^end$/,
  ifHead: /^if\s+(.+):$/, elseLine: /^else:$/, ifEnd: /^end$/,
  whileHead: /^while\s+(.+):$/, whileEnd: /^end$/,
  forRange: /^for\s+([A-Za-z_]\w*)\s+in\s+(.+?)\.\.(.+):$/,
  forRangeInclusive: false,
  forEach: /^for\s+([A-Za-z_]\w*)\s+in\s+(.+):$/, forEnd: /^end$/,
  letRe: /^(?:int|real|bool|string)\s+([A-Za-z_]\w*)\s*(?:=\s*(.+))?$/,
  scans: [
    [/\brequires\b|\bensures\b/, "T2", "whiley/contract", "pre/postconditions not in subset"],
    [/\bwhere\b/, "T2", "whiley/where", "where clauses not in subset"],
    [/\btype\s+\w+\s+is\b/, "T2", "whiley/type-is", "refinement types not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "method main():", mainEnd: "",
  header: "import std::io",
  fnHeadEmit: (d, ty) => `${hasReturn(d) ? "function" : "method"} ${d.name}(${d.params.map((p) => `${ty(p.type)} ${p.name}`).join(", ")})${hasReturn(d) ? ` -> ${ty(d.ret)}` : ""}:`,
  fnEndEmit: "",
  letLine: (s, ex, ty) => `${ty(s.type)} ${s.name}${s.init ? ` = ${ex(s.init)}` : ""}`,
  stmt: {
    ifHead: (c) => `if ${c}:`, elseLine: "else:", ifEnd: "",
    whileHead: (c) => `while ${c}:`, whileEnd: "",
    forRange: (s, e) => `for ${s.name} in ${e(s.from)}..${s.inclusive ? `(${e(s.to)} + 1)` : e(s.to)}:`,
    forEach: (s, e) => `for ${s.name} in ${e(s.iter)}:`, forEnd: "",
    comment: (t) => `// ${t}`,
    printLine: (args) => `io::println(${args.join(", ")})`,
  },
  expr: { nullLit: "null", concatOp: "++",
    mapFn: (es, self) => `{${es.map((e) => `${self(e.key)} => ${self(e.value)}`).join(", ")}}` },
  caps: { map: true },
  exprFix: (s) => s.replace(/=>/g, ":").replace(/\+\+/g, "+"),
  keywords: { ...kwBool, null: { kind: "null" } },
});

export const yorick = linePreset({
  id: "yorick", name: "Yorick", ext: [], // .i is INTERCAL's
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "gc" }),
  types: { long: T.int, int: T.int, double: T.float, string: T.string, void: T.void },
  typeTable: TT("long", "double", "long", "string", "void", "long"),
  blockComments: [["/*", "*/"]],
  fnHead: /^func\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*\{\s*$/,
  fnEnd: /^\}$/,
  ifHead: /^if\s*\((.+)\)\s*\{\s*$/, elseLine: /^\}\s*else\s*\{\s*$/, ifEnd: /^\}$/,
  whileHead: /^while\s*\((.+)\)\s*\{\s*$/, whileEnd: /^\}$/,
  forRange: /^for\s*\(\s*([A-Za-z_]\w*)\s*=\s*(.+?)\s*;\s*\1\s*<=?\s*(.+?)\s*;\s*\1\+\+\s*\)\s*\{\s*$/,
  forEnd: /^\}$/,
  printRe: /^write\s*,\s*(.+)$/,
  scans: [
    [/\bplg\b|\bplh\b|\bwindow\b/, "T2", "yorick/graphics", "graphics not in subset"],
    [/\binclude\b/, "T2", "yorick/include", "include not in subset"],
  ],
  mainStyle: "unwrap", semi: ";",
  fnHeadEmit: (d) => `func ${d.name}(${d.params.map((p) => p.name).join(", ")}) {`,
  fnEndEmit: "}",
  letLine: (s, ex) => `${s.name} = ${s.init ? ex(s.init) : "0"}`,
  stmt: {
    ifHead: (c) => `if (${c}) {`, elseLine: "} else {", ifEnd: "}",
    whileHead: (c) => `while (${c}) {`, whileEnd: "}",
    forRange: (s, e) => `for (${s.name} = ${e(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${e(s.to)}; ${s.name}++) {`,
    forEnd: "}",
    comment: (t) => `/* ${t} */`,
    printLine: (args) => `write, ${args.join(", ")}`,
  },
  expr: { trueLit: "1", falseLit: "0", nullLit: "[]" },
});

export const verse = linePreset({
  id: "verse", name: "Verse", ext: ["verse"],
  sem: sem({ intOverflow: "bigint", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "future", memory: "gc" }),
  types: { int: T.int, float: T.float, logic: T.bool, string: T.string, void: T.void },
  typeTable: TT("int", "float", "logic", "string", "void", "int"),
  lineComments: ["#"],
  preprocess: (src) => indentToEnd(
    src.replace(/^([A-Za-z_]\w*)\s*\(([^)]*)\)\s*:\s*(\w+)[ \t]*=[ \t]*(\S.*)$/gm,
      "versefn $1($2) = $4 :: $3"),
    /^(if|else|for)\b|=\s*$|:\s*$/),
  fnHead: /^([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?::\s*(\w+))?\s*=\s*$/,
  fnHeadExpr: /^versefn\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*=\s*(.+?)\s*::\s*(\w+)$/,
  fnEnd: /^end$/,
  ifHead: /^if\s*\((.+)\)\s*:$/, elseLine: /^else\s*:$/, ifEnd: /^end$/,
  whileHead: /^loop\s*:$/, whileEnd: /^end$/,
  forEach: /^for\s*\(\s*([A-Za-z_]\w*)\s*:=\s*(.+)\)\s*:$/, forEnd: /^end$/,
  letRe: /^var\s+([A-Za-z_]\w*)(?:\s*:\s*\w+)?\s*(?::=\s*(.+))?$/,
  printRe: /^Print\s*\((.+)\)$/,
  exprFix: (s) => {
    // map{...} -> {...}, array{...} -> [...], nested either way
    let out = "", depth: string[] = [];
    for (let i = 0; i < s.length; i++) {
      if (s.startsWith("map{", i)) { out += "{"; depth.push("}"); i += 3; continue; }
      if (s.startsWith("array{", i)) { out += "["; depth.push("]"); i += 5; continue; }
      if (s[i] === "{") depth.push("}");
      if (s[i] === "}" && depth.length) { out += depth.pop(); continue; }
      out += s[i];
    }
    return out.replace(/^set\s+/, "").replace(/=>/g, ":");
  },
  scans: [
    [/<decides>|<transacts>|<suspends>/, "T2", "verse/effect", "effect specifiers not in subset"],
    [/\?\s*$/, "T2", "verse/failure", "failure contexts not in subset"],
    [/\brace\b|\bsync\b|\branch\b/, "T2", "verse/concurrency", "race/sync/rush not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "main():void =", mainEnd: "", tailReturn: true,
  emitBodyFix: (body) => {
    const fix = (ss: Stmt[]): Stmt[] => ss.map((s): Stmt => {
      if (s.kind === "return" && s.value) return { kind: "expr", expr: s.value };
      if (s.kind === "while") return { kind: "while",
        cond: { kind: "bool", value: true },
        body: [{ kind: "if",
          cond: { kind: "unary", op: "!", expr: s.cond },
          then: [{ kind: "break" }] }, ...fix(s.body)] };
      if (s.kind === "if") return { ...s, then: fix(s.then),
        else: s.else ? fix(s.else) : undefined };
      if (s.kind === "forRange" || s.kind === "forEach")
        return { ...s, body: fix(s.body) };
      return s;
    });
    return fix(body);
  },
  bodyFix: (body) => {
    const fix = (ss: Stmt[]): Stmt[] => ss.map((s): Stmt => {
      if (s.kind === "while" && s.cond.kind === "bool" && s.cond.value &&
          s.body[0]?.kind === "if" && s.body[0].cond.kind === "unary" &&
          s.body[0].cond.op === "!" && s.body[0].then[0]?.kind === "break")
        return { kind: "while", cond: s.body[0].cond.expr, body: fix(s.body.slice(1)) };
      if (s.kind === "if") return { ...s, then: fix(s.then),
        else: s.else ? fix(s.else) : undefined };
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach")
        return { ...s, body: fix(s.body) };
      return s;
    });
    return fix(body);
  },
  fnHeadEmit: (d, ty) => `${d.name}(${d.params.map((p) => `${p.name}:${ty(p.type)}`).join(", ")}):${ty(d.ret)} =`,
  fnEndEmit: "",
  letLine: (s, ex, ty) => `var ${s.name}:${ty(s.type)}${s.init ? ` := ${ex(s.init)}` : ""}`,
  stmt: {
    ifHead: (c) => `if (${c}):`, elseLine: "else:", ifEnd: "",
    whileHead: () => "loop:", whileEnd: "",
    forRange: (s, e) => `for (${s.name} := ${e(s.from)}..${s.inclusive ? e(s.to) : `(${e(s.to)} - 1)`}):`,
    forEach: (s, e) => `for (${s.name} := ${e(s.iter)}):`, forEnd: "",
    comment: (t) => `# ${t}`,
    assignOp: ":=",
    assignLine: (s, ex) => `set ${ex(s.target)} ${s.op === "=" ? ":=" : s.op} ${ex(s.value)}`,
    breakLine: "break", continueLine: null,
    printLine: (args) => `Print(${args.join(", ")})`,
  },
  expr: { trueLit: "true", falseLit: "false", nullLit: "false",
    arrayFn: (items) => `array{${items.join(", ")}}`,
    mapFn: (es, self) => `map{${es.map((e) => `${self(e.key)} => ${self(e.value)}`).join(", ")}}` },
  keywords: kwBool,
  caps: { null: false, map: true },
});

export const seed7 = linePreset({
  id: "seed7", name: "Seed7", ext: ["sd7", "s7i"],
  sem: sem({ intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "none", string: "utf8", async: "none", memory: "gc" }),
  types: { integer: T.int, float: T.float, boolean: T.bool, string: T.string },
  typeTable: TT("integer", "float", "boolean", "string", "void", "integer"),
  blockComments: [["(*", "*)"]],
  skipLine: /^(include\s+.*|result|begin)$/,
  preprocess: (src) => src
    .replace(/^\s*var\s+(integer|float|boolean|string)\s*:\s*result\b.*$/gm, "")
    .replace(/\bresult\s*:=/g, "return ")
    .replace(/^const\s+func\s+(\w+)\s*:\s*(\w+)\s*(?:\(([^)]*)\))?\s+is\s+func\s*$/gm,
      "seed7fn $2($3) -> $1")
    .replace(/^const\s+proc\s*:\s*(\w+)\s*(?:\(([^)]*)\))?\s+is\s+func\s*$/gm,
      "seed7fn $1($2)"),
  fnHead: /^seed7fn\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?:->\s*(\w+))?\s*$/,
  fnEnd: /^end\s+func$/,
  ifHead: /^if\s+(.+?)\s+then$/, elseIfHead: /^elsif\s+(.+?)\s+then$/,
  elseLine: /^else$/, ifEnd: /^end\s+if$/,
  whileHead: /^while\s+(.+?)\s+do$/, whileEnd: /^end\s+while$/,
  forRange: /^for\s+([A-Za-z_]\w*)\s+range\s+(.+?)\s+to\s+(.+?)\s+do$/,
  forEach: /^for\s+([A-Za-z_]\w*)\s+in\s+(.+?)\s+do$/, forEnd: /^end\s+for$/,
  letRe: /^var\s+(?:integer|float|boolean|string)\s*:\s*([A-Za-z_]\w*)(?:\s+is\s+(.+))?$/,
  printRe: /^writeln\s*\((.*)\)$/,
  paramParse: (s) => s.trim() ? s.split(",").map((part) => {
    const m = part.trim().match(/^(?:in|inout|ref)\s+(\w+)\s*:\s*(\w+)$/);
    return m ? { name: m[2]!, type: ({ integer: T.int, float: T.float, boolean: T.bool, string: T.string } as Record<string, Type>)[m[1]!] } : { name: part.trim() };
  }) : [],
  retParse: (s) => s ? ({ integer: T.int, float: T.float, boolean: T.bool, string: T.string } as Record<string, Type>)[s] : undefined,
  scans: [
    [/\bconst\s+type\s*:/, "T2", "seed7/type-decl", "user type declarations not in subset"],
    [/\braise\b|\bexception\b/, "T2", "seed7/exception", "exceptions not in subset"],
    [/\bconst\s+func\s+.*\bis\s+action\b/, "T2", "seed7/action", "primitive actions not in subset"],
  ],
  mainStyle: "main-fn", mainHead: "const proc: main is func\n  begin", mainEnd: "end func;",
  semi: ";", header: 'include "seed7_05.s7i";',
  fnHeadEmit: (d, ty) => {
    const head = hasReturn(d)
      ? `const func ${ty(d.ret)}: ${d.name} (${d.params.map((p) => `in ${ty(p.type)}: ${p.name}`).join(", ")}) is func\n  result\n    var ${ty(d.ret)}: result is ${d.ret?.kind === "string" ? '""' : "0"};\n  begin`
      : `const proc: ${d.name} (${d.params.map((p) => `in ${ty(p.type)}: ${p.name}`).join(", ")}) is func\n  begin`;
    return head;
  },
  fnEndEmit: "end func;",
  emitBodyFix: (body, d, once) => {
    let returns = 0;
    const fix = (ss: Stmt[]): Stmt[] => ss.map((s) => {
      if (s.kind === "return") {
        returns++;
        return { kind: "assign", target: name("result"), op: ":=", value: s.value ?? { kind: "int", value: 0 } };
      }
      if (s.kind === "if") return { ...s, then: fix(s.then), else: s.else ? fix(s.else) : undefined };
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach")
        return { ...s, body: fix(s.body) };
      return s;
    });
    const out = fix(body);
    if (returns > 1) once("T1", "seed7/result-var", "multiple returns bridged via result variable; early-exit semantics differ");
    return out;
  },
  letLine: (s, ex, ty) => `var ${ty(s.type)}: ${s.name}${s.init ? ` is ${ex(s.init)}` : ""}`,
  stmt: {
    ifHead: (c) => `if ${c} then`, elseLine: "else", ifEnd: "end if;",
    whileHead: (c) => `while ${c} do`, whileEnd: "end while;",
    forRange: (s, e) => `for ${s.name} range ${e(s.from)} to ${s.inclusive ? e(s.to) : `(${e(s.to)} - 1)`} do`,
    forEach: (s, e) => `for ${s.name} in ${e(s.iter)} do`,
    forEnd: "end for;",
    comment: (t) => `(* ${t} *)`,
    assignOp: ":=", compound: "colon",
    breakLine: null, continueLine: null,
    printLine: (args) => `writeln(${args.join(", ")})`,
  },
  expr: { trueLit: "TRUE", falseLit: "FALSE", nullLit: '""', concatOp: "&",
    op: { "&&": "and", "||": "or", "!": "not ", "!=": "<>", "==": "=" } },
  opMap: { and: "&&", or: "||", not: "!", "<>": "!=", "&": "+" },
  exprFix: (s) => s.replace(/(?<![<>=!])=(?!=)/g, "=="),
  keywords: { TRUE: { kind: "bool", value: true }, FALSE: { kind: "bool", value: false } },
  caps: { null: false },
});

// ============================================================ custom presets
function customPreset(cfg: {
  id: string; name: string; ext: string[]; sem: Semantics;
  lift: (source: string) => { module: Module; losses: Losses };
  emit: (module: Module) => { code: string; losses: Losses };
}): LanguagePreset {
  return definePreset({ schema: "slop.preset/1", id: `lang/${cfg.id}`,
    name: cfg.name, extensions: cfg.ext, semantics: cfg.sem,
    lift: cfg.lift, emit: cfg.emit });
}
const exprOf = (lang: string, losses: Losses, extra: Partial<LiftCfg> = {}) =>
  (s: string) => parseExprStr(s, { lang, types: {}, ...extra }, losses);
/** Nested decls + compound expansion + block-lambda hoisting for the
 * custom presets, with each preset's honest caps. */
function prepCustom(module: Module, lang: string, losses: Losses,
  opts: { repr?: "map" | "array" | "none"; enum?: boolean;
          lambda?: boolean; map?: boolean; array?: boolean }): Module {
  const nested = lowerNestedDecls(module, lang, losses, {
    repr: opts.repr ?? "array", enum: opts.enum });
  const lowered = lowerModule(nested, losses, lang);
  const stubbed = stubUnsupported(lowered, lang, losses, {
    lambda: opts.lambda, map: opts.map, array: opts.array,
    placeholder: { kind: "int", value: 0 } });
  return hoistBlockLambdas(expandCompoundAssign(stubbed), lang, losses);
}

// ---- SuperCollider: ~name = { |a, b| ^a + b };  expr.postln
export const supercollider = customPreset({
  id: "supercollider", name: "SuperCollider", ext: ["scd"], // .sc is Scala's
  sem: sem({ intOverflow: "wrap", division: "float", truthiness: "strict-bool", null: "nil", string: "utf8", async: "coroutine", memory: "gc" }),
  lift(source) {
    const losses = new Losses(); const once = makeOnce(losses);
    const src = stripComments(source, ["//"], [["/*", "*/"]]);
    runScans(src, [
      [/\bSynthDef\b|\bSynth\s*\(/, "T2", "supercollider/synth", "synthesis graphs not in subset"],
      [/\bRoutine\b|\bfork\b/, "T2", "supercollider/routine", "routines/scheduling not in subset"],
      [/\bServer\b|\bs\.boot\b/, "T2", "supercollider/server", "server control not in subset"],
    ], once);
    const exRaw = exprOf("supercollider", losses, {
      keywords: { ...kwBool, nil: { kind: "null" } },
      liftCalls: {},
      primaryHook: (pp) => {
        if (!pp.is("{")) return null;
        const save = pp.pos; pp.next();
        if (!pp.match("|")) { pp.pos = save; return null; }
        const params: Param[] = [];
        while (pp.peek().kind === "ident") {
          params.push({ name: pp.ident() });
          if (!pp.match(",")) break;
        }
        if (!pp.match("|")) { pp.pos = save; return null; }
        const body = pp.parseExpr();
        if (!pp.match("}")) { pp.pos = save; return null; }
        return { kind: "lambda", params, body };
      },
    });
    const ex = (s0: string) => {
      let s = s0.replace(/~([A-Za-z_]\w*)\s*\./g, "$1")
        .replace(/\s\+\+\s/g, " + ")
        .replace(/\\([A-Za-z_]\w*)\s*:/g, '"$1":');
      for (;;) { // nested event maps: one layer per pass
        const at = s.indexOf('("');
        if (at < 0 || !/^\(\s*"(?:[^"\\]|\\.)*"\s*:/.test(s.slice(at))) break;
        let depth = 0, done = false;
        for (let k = at; k < s.length; k++) {
          if (s[k] === "(") depth++;
          if (s[k] === ")" && --depth === 0) {
            s = s.slice(0, at) + "{" + s.slice(at + 1, k) + "}" + s.slice(k + 1);
            done = true; break;
          }
        }
        if (!done) break;
      }
      return exRaw(s);
    };
    const decls: Decl[] = [];
    const main: Stmt[] = [];
    // split top-level statements on ; at brace depth 0
    const parts: string[] = []; let depth = 0, cur = "";
    for (const c of src) {
      if (c === "{") depth++;
      if (c === "}") depth--;
      if (c === ";" && depth === 0) { parts.push(cur); cur = ""; continue; }
      cur += c;
    }
    if (cur.trim()) parts.push(cur);
    const splitTop = (body: string): string[] => {
      const out: string[] = []; let depth = 0, cur = "", inStr = false;
      for (let k = 0; k < body.length; k++) {
        const c = body[k]!;
        if (inStr) { cur += c; if (c === '"' && body[k - 1] !== "\\") inStr = false; continue; }
        if (c === '"') inStr = true;
        if ("{[( ".includes(c) && c !== " ") depth++;
        if ("}])".includes(c)) depth--;
        if (c === ";" && depth === 0) { out.push(cur); cur = ""; continue; }
        cur += c;
        if (c === "}" && depth === 0) {
          const rest = body.slice(k + 1).trimStart();
          if (rest && !";.{".includes(rest[0]!)) { out.push(cur); cur = ""; }
        }
      }
      if (cur.trim()) out.push(cur);
      return out;
    };
    const braceBody = (s: string, openAt: number): [string, number] => {
      let depth = 0;
      for (let k = openAt; k < s.length; k++) {
        if (s[k] === "{") depth++;
        if (s[k] === "}" && --depth === 0) return [s.slice(openAt + 1, k), k + 1];
      }
      return [s.slice(openAt + 1), s.length];
    };
    const parseBody = (body: string): Stmt[] => {
      const out: Stmt[] = [];
      for (const raw of splitTop(body)) {
        const line = raw.trim();
        if (!line) continue;
        let m: RegExpMatchArray | null;
        if (/^if\s*\(/.test(line) && line.includes("{")) {
          const open = line.indexOf("{");
          const cond = line.slice(line.indexOf("(") + 1,
            line.lastIndexOf(")", open));
          const [thenSrc, after] = braceBody(line, open);
          const rest = line.slice(after).trim();
          let els: Stmt[] | undefined;
          if (rest.startsWith("{")) els = parseBody(braceBody(rest, 0)[0]);
          out.push({ kind: "if", cond: ex(cond), then: parseBody(thenSrc), else: els });
        } else if ((m = line.match(/^while\s*\{([\s\S]*?)\}\s*\{/))) {
          const open = line.indexOf("{", line.indexOf("}") );
          out.push({ kind: "while", cond: ex(m[1]!),
            body: parseBody(braceBody(line, open)[0]) });
        } else if ((m = line.match(/^([\s\S]+)\.do\s*\{\s*\|([A-Za-z_]\w*)\|([\s\S]*)\}$/))) {
          const iterSrc = m[1]!.trim();
          const range = iterSrc.match(/^\(([\s\S]+?)\.\.([\s\S]+)\)$/);
          const inner = parseBody(m[3]!);
          if (range) {
            const toSrc = range[2]!.trim();
            const excl = toSrc.match(/^\(([\s\S]+)\s*-\s*1\)$/);
            out.push({ kind: "forRange", name: m[2]!, from: ex(range[1]!),
              to: ex(excl ? excl[1]! : toSrc), inclusive: !excl, body: inner });
          } else out.push({ kind: "forEach", name: m[2]!, iter: ex(iterSrc), body: inner });
        }
        else if ((m = line.match(/^\^\s*(.+)$/s))) out.push({ kind: "return", value: ex(m[1]!) });
        else if ((m = line.match(/^var\s+([A-Za-z_]\w*)\s*(?:=\s*(.+))?$/s)))
          out.push({ kind: "let", name: m[1]!, mutable: true, init: m[2] ? ex(m[2]) : undefined });
        else if ((m = line.match(/^(.+)\.postln$/s)))
          out.push({ kind: "expr", expr: callE("print", [ex(m[1]!)]) });
        else if ((m = line.match(/^([A-Za-z_]\w*)\s*(\+=|-=|\*=|\/=|=)\s*(.+)$/s)))
          out.push({ kind: "assign", target: name(m[1]!), op: m[2]!, value: ex(m[3]!) });
        else if (/^break$/.test(line)) out.push({ kind: "break" });
        else if (/^continue$/.test(line)) out.push({ kind: "continue" });
        else out.push({ kind: "expr", expr: ex(line) });
      }
      return out;
    };
    for (const part of parts) {
      const t = part.trim();
      if (!t) continue;
      const m = t.match(/^~([A-Za-z_]\w*)\s*=\s*\{\s*(?:\|([^|]*)\|)?([\s\S]*)\}$/);
      if (m) {
        const params = (m[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean)
          .map((n) => ({ name: n }));
        let body = parseBody(m[3]!);
        if (body.length && body[body.length - 1]!.kind === "expr") {
          const last = body[body.length - 1] as Extract<Stmt, { kind: "expr" }>;
          body = [...body.slice(0, -1), { kind: "return", value: last.expr }];
        }
        decls.push({ kind: "fn", name: m[1]!, params, body });
      } else main.push(...parseBody(t));
    }
    if (main.length) decls.push({ kind: "fn", name: "_main", params: [], body: main });
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses(); const once = makeOnce(losses);
    const lowered = prepCustom(module, "supercollider", losses, { repr: "map" });
    scanEmit(lowered, { lang: "supercollider", string: true, float: true, map: true, lambda: true, null: true }, losses);
    const ex = makeEx({ lang: "supercollider", once, nullLit: "nil", concatOp: "++",
      mapFn: (es, self) => es.length
        ? `(\\${es.map((e) => `${e.key.kind === "string" ? e.key.value : self(e.key)}: ${self(e.value)}`).join(", \\")})`
        : "nil",
      callFn: (callee, args, self) => {
        if (callee.kind !== "name") return null;
        if (callee.name === "print") return `${self(args[0] ?? { kind: "string", value: "" })}.postln`;
        return `~${callee.name}.(${args.map(self).join(", ")})`;
      },
      lambdaFn: (l, self) => `{ |${l.params.map((p) => p.name).join(", ")}| ${Array.isArray(l.body) ? "" : self(l.body)} }`,
      ternaryFn: (e, self) => `(${self(e.cond)}).if({ ${self(e.then)} }, { ${self(e.else)} })`,
    });
    const stmts = makeStmts({ lang: "supercollider", once, ex, ty: () => "Object", semi: ";",
      letLine: (s, e) => `var ${s.name}${s.init ? ` = ${e(s.init)}` : ""}`,
      ifHead: (c) => `if (${c}) {`, elseLine: "} {", ifEnd: "}",
      whileHead: (c) => `while { ${c} } {`, whileEnd: "}",
      forRange: (s, e) => `(${e(s.from)}..${s.inclusive ? e(s.to) : `(${e(s.to)} - 1)`}).do { |${s.name}|`,
      forEach: (s, e) => `${e(s.iter)}.do { |${s.name}|`, forEnd: "}",
      comment: (t) => `// ${t}`,
      returnLine: (v) => v ? `^${v}` : "^nil",
    });
    const lowerTernary = (ss: Stmt[]): Stmt[] => ss.flatMap((st): Stmt[] => {
      if (st.kind === "return" && st.value?.kind === "ternary")
        return [{ kind: "if", cond: st.value.cond,
          then: [{ kind: "return", value: st.value.then }],
          else: [{ kind: "return", value: st.value.else }] }];
      if (st.kind === "let" && st.init?.kind === "ternary")
        return [{ ...st, init: undefined },
          { kind: "if", cond: st.init.cond,
            then: [{ kind: "assign", target: name(st.name), op: "=", value: st.init.then }],
            else: [{ kind: "assign", target: name(st.name), op: "=", value: st.init.else }] }];
      if (st.kind === "if") return [{ ...st, then: lowerTernary(st.then),
        else: st.else ? lowerTernary(st.else) : undefined }];
      if (st.kind === "while" || st.kind === "forRange" || st.kind === "forEach")
        return [{ ...st, body: lowerTernary(st.body) }];
      return [st];
    });
    const code = emitDecls(lowered, "supercollider", losses, (d) => {
      if (d.kind === "fn" && d.name !== "_main")
        return `~${d.name} = { |${d.params.map((p) => p.name).join(", ")}|\n${indent(stmts(lowerTernary(d.body)))}\n};`;
      if (d.kind === "fn") return stmts(lowerTernary(d.body));
      if (d.kind === "const") return `~${d.name} = ${ex(d.value)};`;
      if (d.kind === "comment") return `// ${d.text}`;
      once("T2", `supercollider/${d.kind}`, `${d.kind} decl has no form in subset`);
      return `// slop T2 ${d.kind}`;
    });
    return { code, losses };
  },
});

// ---- MUMPS / M: label(params) / set / write / quit, dot blocks for if
export const mumps = customPreset({
  id: "mumps", name: "MUMPS / M", ext: ["cos"], // .m is MATLAB/ObjC's
  sem: sem({ intOverflow: "float53", division: "float", truthiness: "c-like", null: "none", string: "bytes", async: "none", memory: "gc" }),
  lift(source) {
    const losses = new Losses(); const once = makeOnce(losses);
    runScans(source, [
      [/\^[A-Za-z%]/, "T2", "mumps/global", "persistent globals ^X not in subset"],
      [/^\s*(?:xecute|x)\s/im, "T2", "mumps/xecute", "XECUTE (eval) not in subset"],
      [/@[A-Za-z(]/, "T2", "mumps/indirection", "indirection @ not in subset"],
      [/\b(?:lock|job|merge|kill)\b/i, "T2", "mumps/command", "lock/job/merge/kill not in subset"],
    ], once);
    const exRaw = exprOf("mumps", losses, { opMap: { "'": "!" } });
    const ex = (s0: string) => exRaw(s0
      .replace(/'\(/g, "!(").replace(/'=/g, "!=")
      .replace(/(?<![<>=!])=(?!=)/g, "==")
      .replace(/([")])_/g, "$1+").replace(/_(["(])/g, "+$1"));
    const varNames = new Set<string>();
    const decls: Decl[] = [];
    let cur: Extract<Decl, { kind: "fn" }> | null = null;
    const main: Stmt[] = [];
    const target = () => cur ? cur.body : main;
    let ifStack: { body: Stmt[]; dots: number }[] = [];
    const pushStmt = (s: Stmt, dots: number) => {
      while (ifStack.length && dots <= ifStack[ifStack.length - 1]!.dots) ifStack.pop();
      if (ifStack.length) ifStack[ifStack.length - 1]!.body.push(s);
      else target().push(s);
    };
    for (const raw of source.split("\n")) {
      if (!raw.trim() || raw.trim().startsWith(";")) continue;
      const label = raw.match(/^([A-Za-z%][\w%]*)(?:\(([^)]*)\))?\s*(.*)$/);
      const isLabel = label && !/^\s/.test(raw) &&
        !/^(set|write|quit|if|do|for|return)\b/i.test(raw.trim());
      let rest = raw.trim();
      if (isLabel) {
        if (cur) decls.push(cur);
        cur = { kind: "fn", name: label[1]!,
          params: (label[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((n) => ({ name: n })),
          body: [] };
        ifStack = [];
        for (const pp of cur.params) varNames.add(pp.name);
        rest = (label[3] ?? "").trim();
        if (!rest) continue;
      }
      const dotPrefix = (rest.match(/^(\.(?:\s+\.)*\s*)/) ?? ["", ""])[1]!;
      const dots = (dotPrefix.match(/\./g) ?? []).length;
      rest = rest.slice(dotPrefix.length);
      if (rest.startsWith(";")) continue;
      let m: RegExpMatchArray | null;
      if ((m = rest.match(/^(?:set|s)\s+([A-Za-z%][\w%]*(?:\([^)]*\))*)\s*=\s*(.+)$/i))) {
        varNames.add(m[1]!.split("(")[0]!);
        pushStmt({ kind: "assign", target: ex(m[1]!), op: "=", value: ex(m[2]!) }, dots);
      }
      else if ((m = rest.match(/^(?:write|w)\s+(.+?)(?:\s*,\s*!)?$/i)))
        pushStmt({ kind: "expr", expr: callE("print", [ex(m[1]!)]) }, dots);
      else if ((m = rest.match(/^(?:quit|q):(.+)$/i)))
        pushStmt({ kind: "if", cond: ex(m[1]!), then: [{ kind: "break" }] }, dots);
      else if ((m = rest.match(/^(?:quit|q)(?:\s+(.+))?$/i)))
        pushStmt(m[1] ? { kind: "return", value: ex(m[1]) }
          : dots > 0 ? { kind: "break" } : { kind: "return" }, dots);
      else if ((m = rest.match(/^(?:if|i)\s+(.+)$/i))) {
        const stmt: Extract<Stmt, { kind: "if" }> = { kind: "if", cond: ex(m[1]!), then: [] };
        pushStmt(stmt, dots);
        ifStack.push({ body: stmt.then, dots });
      } else if ((m = rest.match(/^(?:for|f)\s+([A-Za-z%][\w%]*)=(.+?):1:(.+?)\s+do$/i))) {
        varNames.add(m[1]!);
        const stmt: Extract<Stmt, { kind: "forRange" }> = { kind: "forRange",
          name: m[1]!, from: ex(m[2]!), to: ex(m[3]!), inclusive: true, body: [] };
        pushStmt(stmt, dots);
        ifStack.push({ body: stmt.body, dots });
      } else if (/^(?:for|f)\s+do$/i.test(rest)) {
        const stmt: Extract<Stmt, { kind: "while" }> = { kind: "while",
          cond: { kind: "bool", value: true }, body: [] };
        pushStmt(stmt, dots);
        ifStack.push({ body: stmt.body, dots });
      } else if ((m = rest.match(/^(?:do|d)\s+([A-Za-z%][\w%]*)(?:\((.*)\))?$/i)))
        pushStmt({ kind: "expr", expr: callE(m[1]!,
          m[2] ? m[2].split(",").map((a) => ex(a.trim())) : []) }, dots);
      else {
        once("T2", "mumps/parse", `unrecognised MUMPS line: ${rest}`);
        pushStmt({ kind: "native", source: rest, lang: "mumps" }, dots);
      }
    }
    if (cur) decls.push(cur);
    if (main.length) decls.push({ kind: "fn", name: "_main", params: [], body: main });
    const fixExpr = (e: Expr): Expr => {
      if (e.kind === "call" && e.callee.kind === "name" &&
          varNames.has(e.callee.name) && e.args.length === 1)
        return { kind: "index", object: e.callee, index: fixExpr(e.args[0]!) };
      const out: any = { ...e };
      for (const k of Object.keys(out)) {
        const v = out[k];
        if (v && typeof v === "object" && "kind" in v) out[k] = fixExpr(v);
        if (Array.isArray(v)) out[k] = v.map((x: any) =>
          x && typeof x === "object" && "kind" in x ? fixExpr(x) : x);
      }
      return out;
    };
    const fixStmts = (ss: Stmt[]): Stmt[] => ss.map((st): Stmt => {
      if (st.kind === "while" && st.cond.kind === "bool" && st.cond.value &&
          st.body[0]?.kind === "if" && st.body[0].then[0]?.kind === "break" &&
          st.body[0].cond.kind === "unary")
        return { kind: "while", cond: fixExpr(st.body[0].cond.expr),
          body: fixStmts(st.body.slice(1)) };
      const out: any = { ...st };
      for (const k of Object.keys(out)) {
        const v = out[k];
        if (v && typeof v === "object" && "kind" in v) out[k] = fixExpr(v);
        if (Array.isArray(v) && ["then", "else", "body"].includes(k))
          out[k] = fixStmts(v);
      }
      return out;
    });
    for (const d of decls) if (d.kind === "fn") d.body = fixStmts(d.body);
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses(); const once = makeOnce(losses);
    const lowered = prepCustom(module, "mumps", losses, { repr: "array", lambda: false, map: false });
    scanEmit(lowered, { lang: "mumps", string: true, float: true, map: false, lambda: false, null: false }, losses);
    const ex = makeEx({ lang: "mumps", once, nullLit: '""', trueLit: "1", falseLit: "0",
      indexFn: (obj, idx, self) => `${self(obj)}(${self(idx)})`,
      binFn: (op, l, r, self) => op === "+" &&
        (l.kind === "string" || r.kind === "string" || l.kind === "interp" || r.kind === "interp")
        ? `(${self(l)}_${self(r)})` : null,
      op: { "==": "=", "!=": "'=", "&&": "&", "||": "!", "!": "'" } });
    const render = (ss: Stmt[], dots: number): string[] => {
      const pre = dots ? ". ".repeat(dots) : " ";
      const out: string[] = [];
      for (const s of ss) {
        switch (s.kind) {
          case "let": out.push(`${pre}set ${s.name}=${s.init ? ex(s.init) : '""'}`); break;
          case "assign":
            if (s.op === "=") out.push(`${pre}set ${ex(s.target)}=${ex(s.value)}`);
            else out.push(`${pre}set ${ex(s.target)}=${ex({ kind: "binary", op: s.op[0]!, left: s.target, right: s.value })}`);
            break;
          case "return": out.push(`${pre}quit${s.value ? " " + ex(s.value) : ""}`); break;
          case "expr":
            if (s.expr.kind === "call" && s.expr.callee.kind === "name" && s.expr.callee.name === "print")
              out.push(`${pre}write ${s.expr.args.map(ex).join(",")},!`);
            else if (s.expr.kind === "call" && s.expr.callee.kind === "name")
              out.push(`${pre}do ${s.expr.callee.name}(${s.expr.args.map(ex).join(",")})`);
            else { once("T2", "mumps/expr-stmt", "bare expression statement has no MUMPS form"); out.push(`${pre}; slop T2 expr`); }
            break;
          case "if":
            out.push(`${pre}if ${ex(s.cond)}`);
            out.push(...render(s.then, dots + 1));
            if (s.else) {
              once("T1", "mumps/else", "else bridged via negated if; condition evaluated twice");
              out.push(`${pre}if '(${ex(s.cond)})`);
              out.push(...render(s.else, dots + 1));
            }
            break;
          case "forRange":
            out.push(`${pre}for ${s.name}=${ex(s.from)}:1:${s.inclusive ? ex(s.to) : `(${ex(s.to)}-1)`} do`);
            out.push(...render(s.body, dots + 1));
            break;
          case "while":
            out.push(`${pre}for  do`);
            out.push(`${". ".repeat(dots + 1)}quit:'(${ex(s.cond)})`);
            out.push(...render(s.body, dots + 1));
            break;
          case "break": out.push(`${pre}quit`); break;
          case "continue":
            once("T2", "mumps/continue", "continue has no MUMPS form in subset");
            out.push(`${pre}; slop T2 continue`);
            break;
          case "forEach":
            once("T2", "mumps/for-each", "for-each over array needs $order traversal; not in subset");
            out.push(`${pre}; slop T2 for-each`);
            break;
          case "comment": out.push(`${pre}; ${s.text}`); break;
          default:
            once("T2", `mumps/${s.kind}`, `${s.kind} has no form in subset`);
            out.push(`${pre}; slop T2 ${s.kind}`);
        }
      }
      return out;
    };
    const code = emitDecls(lowered, "mumps", losses, (d) => {
      if (d.kind === "fn" && d.name !== "_main")
        return [`${d.name}(${d.params.map((p) => p.name).join(",")})`,
          ...render(d.body, 0)].join("\n");
      if (d.kind === "fn") return ["main", ...render(d.body, 0), " quit"].join("\n");
      if (d.kind === "const") return ` set ${d.name}=${ex(d.value)}`;
      if (d.kind === "comment") return `; ${d.text}`;
      once("T2", `mumps/${d.kind}`, `${d.kind} decl has no form in subset`);
      return `; slop T2 ${d.kind}`;
    });
    return { code, losses };
  },
});

// ---- SNOBOL4: DEFINE('ADD(A,B)') / label / OUTPUT = / :(RETURN)
export const snobol = customPreset({
  id: "snobol", name: "SNOBOL", ext: ["sno"],
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "none", string: "bytes", async: "none", memory: "gc" }),
  lift(source) {
    const losses = new Losses(); const once = makeOnce(losses);
    runScans(source, [
      [/\bPATTERN\b|\bSPAN\s*\(|\bBREAK\s*\(|\bANY\s*\(/i, "T2", "snobol/pattern", "pattern matching not in subset"],
      [/\bINPUT\b/, "T2", "snobol/input", "INPUT not in subset"],
      [/:\s*\(\s*(?!RETURN|END)[A-Za-z]/, "T2", "snobol/goto", "goto labels other than RETURN/END not in subset"],
    ], once);
    const exRaw = exprOf("snobol", losses);
    const ex = (s0: string) => {
      let s = s0;
      for (;;) { // chained indexes T<"a"><"b">
        const next = s.replace(/([\w\])])<([^<>]+)>/g, "$1[$2]");
        if (next === s) break;
        s = next;
      }
      return exRaw(s.replace(/([\w")])\s+(")/g, "$1 + $2")
        .replace(/(")\s+([A-Za-z_(])/g, "$1 + $2"));
    };
    const decls: Decl[] = [];
    const main: Stmt[] = [];
    let cur: Extract<Decl, { kind: "fn" }> | null = null;
    for (const raw of source.split("\n")) {
      const line = raw.replace(/\s+$/, "");
      if (!line.trim() || line.startsWith("*")) continue;
      let m: RegExpMatchArray | null;
      if ((m = line.match(/DEFINE\s*\(\s*'([A-Za-z]\w*)\(([^)]*)\)'\s*\)/i))) {
        if (cur) decls.push(cur);
        cur = { kind: "fn", name: m[1]!.toLowerCase(),
          params: m[2]!.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).map((n) => ({ name: n })),
          body: [] };
        continue;
      }
      if (/^\s*END\s*$/i.test(line)) break;
      const stmt = line.replace(/^[A-Za-z]\w*\s+/, "").trim() // strip label
        .replace(/\s*:\s*\(RETURN\)\s*$/i, " :(RETURN)");
      const target = cur ? cur.body : main;
      if ((m = stmt.match(/^OUTPUT\s*=\s*(.+)$/i)))
        target.push({ kind: "expr", expr: callE("print", [ex(m[1]!.toLowerCase())]) });
      else if (cur && (m = stmt.match(new RegExp(`^${cur.name}\\s*=\\s*(.+?)(?:\\s+:\\(RETURN\\))?$`, "i"))))
        target.push({ kind: "return", value: ex(m[1]!.toLowerCase()) });
      else if ((m = stmt.match(/^([A-Za-z]\w*(?:<[^<>]+>|\.[A-Za-z_]\w*)*)\s*=\s*(.+)$/)))
        target.push({ kind: "assign", target: ex(m[1]!.toLowerCase()), op: "=", value: ex(m[2]!.toLowerCase()) });
      else if (/:\(RETURN\)/.test(stmt) && cur)
        target.push({ kind: "return" });
      else {
        once("T2", "snobol/parse", `unrecognised SNOBOL line: ${line.trim()}`);
        target.push({ kind: "native", source: line.trim(), lang: "snobol" });
      }
    }
    if (cur) decls.push(cur);
    if (main.length) decls.push({ kind: "fn", name: "_main", params: [], body: main });
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses(); const once = makeOnce(losses);
    const lowered = prepCustom(module, "snobol", losses, { repr: "none", lambda: false, map: false, array: false });
    scanEmit(lowered, { lang: "snobol", string: true, float: true, map: false, lambda: false, null: false,
      noStmts: ["while", "forRange", "forEach", "if"] }, losses);
    const ex = makeEx({ lang: "snobol", once, nullLit: '""', trueLit: "1", falseLit: "0",
      nameFn: (n) => n.toUpperCase(),
      arrayFn: (items) => { once("T2", "snobol/array", "array literal has no SNOBOL form in subset (ARRAY() unmodelled)"); return '""'; },
      indexFn: (obj, idx, self) => `${self(obj)}<${self(idx)}>`,
      binFn: (op, l, r, self) => op === "+" &&
        (l.kind === "string" || r.kind === "string" || l.kind === "interp" || r.kind === "interp")
        ? `(${self(l)} ${self(r)})` : null,
      callFn: (callee, args, self) => callee.kind === "name"
        ? `${callee.name.toUpperCase()}(${args.map(self).join(", ")})` : null });
    const render = (ss: Stmt[], fnName?: string): string[] => ss.flatMap((s) => {
      switch (s.kind) {
        case "let": return [`        ${s.name.toUpperCase()} = ${s.init ? ex(s.init) : '""'}`];
        case "assign": return [`        ${ex(s.target)} = ${ex(s.op === "=" ? s.value
          : { kind: "binary", op: s.op[0]!, left: s.target, right: s.value })}`];
        case "return": return fnName && s.value
          ? [`        ${fnName.toUpperCase()} = ${ex(s.value)} :(RETURN)`]
          : [`        :(RETURN)`];
        case "expr":
          if (s.expr.kind === "call" && s.expr.callee.kind === "name" && s.expr.callee.name === "print")
            return [`        OUTPUT = ${s.expr.args.map(ex).join(" ")}`];
          return [`        ${ex(s.expr)}`];
        case "comment": return [`* ${s.text}`];
        default:
          once("T2", `snobol/${s.kind}`, `${s.kind} has no form in subset`);
          return [`* slop T2 ${s.kind}`];
      }
    });
    const parts: string[] = [];
    for (const d of lowered.decls) {
      if (d.kind === "fn" && d.name !== "_main") {
        parts.push(`        DEFINE('${d.name.toUpperCase()}(${d.params.map((p) => p.name.toUpperCase()).join(",")})')`);
        parts.push(...render(d.body, d.name));
      } else if (d.kind === "fn") parts.push(...render(d.body));
      else if (d.kind === "const") parts.push(`        ${d.name.toUpperCase()} = ${ex(d.value)}`);
      else if (d.kind === "comment") parts.push(`* ${d.text}`);
      else if (d.kind === "native") { losses.t2(`native/${d.lang}`, "native block cannot leave"); }
      else { once("T2", `snobol/${d.kind}`, `${d.kind} decl has no form in subset`); }
    }
    parts.push("END");
    return { code: parts.join("\n") + "\n", losses };
  },
});

// ---- Mercury: :- pred add(int::in, int::in, int::out) is det.
//      add(A, B, C) :- C = A + B.   (last out param = return value)
export const mercury = customPreset({
  id: "mercury", name: "Mercury", ext: [], // .m is MATLAB/ObjC's
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" }),
  lift(source) {
    const losses = new Losses(); const once = makeOnce(losses);
    const src = stripComments(source, ["%"], []);
    runScans(src, [
      [/:- module|:- interface|:- implementation/, "T1", "mercury/module", "module structure bridged; declarations lifted flat"],
      [/\btype\s+\w+\s*--->/, "T2", "mercury/type-decl", "algebraic type declarations not in subset"],
      [/!:/, "T2", "mercury/state-var", "state variables other than !IO not in subset"],
      [/\bpromise_pure\b|\bimpure\b/, "T2", "mercury/purity", "purity annotations not in subset"],
    ], once);
    const exRaw = exprOf("mercury", losses, { keywords: { yes: { kind: "bool", value: true }, no: { kind: "bool", value: false } } });
    const ex = (s0: string) => exRaw(s0.replace(/\+\+/g, "+")
      .replace(/\bmod\b/g, "%")
      .replace(/\b([A-Z]\w*)\b/g, (v) => v.toLowerCase()));
    const preds = new Map<string, { params: Param[]; hasOut: boolean; isMain: boolean }>();
    const decls: Decl[] = [];
    for (const rawClause of src.split(/\.\s*\n/)) {
      const clause = rawClause.trim().replace(/\.$/, "");
      if (!clause) continue;
      let m: RegExpMatchArray | null;
      if ((m = clause.match(/^:-\s*pred\s+([a-z]\w*)\s*\(([^)]*)\)/))) {
        const parts = m[2]!.split(",").map((s) => s.trim());
        const isMain = parts.some((p) => p.startsWith("io::"));
        const ins = parts.filter((p) => p.endsWith("::in"));
        const hasOut = parts.some((p) => p.endsWith("::out"));
        preds.set(m[1]!, { params: ins.map((_p, k) => ({ name: `p${k}`, type: T.int })),
          hasOut, isMain });
        continue;
      }
      if (/^:-\s*(module|interface|implementation|import_module|end_module)/.test(clause)) continue;
      if ((m = clause.match(/^:-\s*func\s+([A-Za-z_]\w*)\s*=\s*\w+$/))) continue;
      if ((m = clause.match(/^([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/)) &&
          !clause.includes(":-")) {
        decls.push({ kind: "const", name: m[1]!, value: ex(m[2]!) });
        continue;
      }
      if ((m = clause.match(/^([a-z]\w*)\s*(?:\(([^)]*)\))?\s*:-\s*([\s\S]+)$/))) {
        const fname = m[1]!;
        const args = (m[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        const pred = preds.get(fname);
        const isMain = fname === "main" || pred?.isMain;
        const inArgs = isMain ? [] : args.slice(0, pred?.hasOut ? -1 : args.length);
        const outArg = pred?.hasOut && !isMain ? args[args.length - 1] : undefined;
        const params = inArgs.map((a) => ({ name: a.toLowerCase(), type: T.int }));
        const body: Stmt[] = [];
        const goals: string[] = [];
        { let depth = 0, cur = "";
          for (const c of m[3]!) {
            if (c === "(" || c === "[") depth++;
            if (c === ")" || c === "]") depth--;
            if (c === "," && depth === 0) { goals.push(cur.trim()); cur = ""; continue; }
            cur += c;
          }
          if (cur.trim()) goals.push(cur.trim());
        }
        const goalStmts = (goalList: string[]): Stmt[] => {
          const out: Stmt[] = [];
          for (const goal of goalList) {
          let g: RegExpMatchArray | null;
          if ((g = goal.match(/^\(\s*if\s+([\s\S]+?)\s+then\s+([\s\S]+?)\s+else\s+([\s\S]+)\)$/))) {
            const splitGoals = (src: string) => {
              const gs: string[] = []; let depth = 0, cur = "";
              for (const c of src) {
                if (c === "(" || c === "[") depth++;
                if (c === ")" || c === "]") depth--;
                if (c === "," && depth === 0) { gs.push(cur.trim()); cur = ""; continue; }
                cur += c;
              }
              if (cur.trim()) gs.push(cur.trim());
              return gs;
            };
            out.push({ kind: "if", cond: ex(g[1]!),
              then: goalStmts(splitGoals(g[2]!)), else: goalStmts(splitGoals(g[3]!)) });
          } else
          if ((g = goal.match(/^io\.write_(?:int|string|line)\s*\(\s*(.+?)\s*,\s*!IO\s*\)$/)) ||
              (g = goal.match(/^io\.print_line\s*\(\s*(.+?)\s*,\s*!IO\s*\)$/)))
            out.push({ kind: "expr", expr: callE("print", [ex(g[1]!)]) });
          else if (/^io\.nl\s*\(\s*!IO\s*\)$/.test(goal) || goal === "true") continue;
          else if ((g = goal.match(/^([A-Z]\w*(?:\[[^\]]+\])+)\s*=\s*(.+)$/s))) {
            out.push({ kind: "assign", target: ex(g[1]!), op: "=",
              value: ex(g[2]!) });
          } else if ((g = goal.match(/^([A-Z]\w*)\s*=\s*(.+)$/s))) {
            const value = ex(g[2]!);
            if (outArg && g[1] === outArg) out.push({ kind: "return", value });
            else out.push({ kind: "let", name: g[1]!.toLowerCase(), mutable: false, init: value });
          } else if ((g = goal.match(/^([a-z]\w*)\s*\(([^)]*)\)$/))) {
            const cargs = g[2]!.split(",").map((s) => s.trim());
            out.push({ kind: "expr", expr: callE(g[1]!, cargs.map((a) => ex(a))) });
          } else {
            once("T2", "mercury/goal", `goal not in subset: ${goal}`);
            out.push({ kind: "native", source: goal, lang: "mercury" });
          }
          }
          return out;
        };
        body.push(...goalStmts(goals));
        decls.push({ kind: "fn", name: isMain ? "_main" : fname, params,
          ret: pred?.hasOut && !isMain ? T.int : undefined, body });
        continue;
      }
      once("T2", "mercury/parse", `unrecognised clause: ${clause.slice(0, 60)}`);
      decls.push(nativeDecl(losses, "mercury", "parse", clause, "unrecognised Mercury clause"));
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses(); const once = makeOnce(losses);
    const lowered = prepCustom(module, "mercury", losses, { repr: "array", lambda: false, map: false });
    scanEmit(lowered, { lang: "mercury", string: true, float: true, map: false, lambda: false, null: false,
      noStmts: ["while", "forRange", "forEach"] }, losses);
    const cap = (n: string) => n.charAt(0).toUpperCase() + n.slice(1);
    const fnName = (n: string) => n.charAt(0).toLowerCase() + n.slice(1);
    const ex = makeEx({ lang: "mercury", once, nullLit: "no", trueLit: "yes", falseLit: "no",
      nameFn: cap, concatOp: "++", op: { "%": "mod" },
      callFn: (callee, args, self) => callee.kind === "name"
        ? `${fnName(callee.name)}(${args.map(self).join(", ")})` : null });
    let temp = 0;
    const goals = (ss: Stmt[], outVar?: string): string[] => ss.flatMap((s) => {
      switch (s.kind) {
        case "let": return [`${cap(s.name)} = ${s.init ? ex(s.init) : "0"}`];
        case "assign":
          once("T1", "mercury/reassign", "reassignment bridged to unification; single-assignment semantics differ");
          return [`${ex(s.target)} = ${ex(s.op === "=" ? s.value
            : { kind: "binary", op: s.op[0]!, left: s.target, right: s.value })}`];
        case "return": return outVar && s.value ? [`${outVar} = ${ex(s.value)}`] : [];
        case "expr": {
          if (s.expr.kind === "call" && s.expr.callee.kind === "name" && s.expr.callee.name === "print") {
            const a = s.expr.args[0];
            if (a?.kind === "call" && a.callee.kind === "name") {
              const t = `R${temp++}`;
              return [`${a.callee.name}(${a.args.map(ex).join(", ")}, ${t})`,
                `io.write_int(${t}, !IO)`, "io.nl(!IO)"];
            }
            const wr = a && (a.kind === "string" || a.kind === "interp" ||
              (a.kind === "binary" && a.op === "+")) ? "io.write_string" : "io.write_int";
            return [`${wr}(${a ? ex(a) : "0"}, !IO)`, "io.nl(!IO)"];
          }
          return [ex(s.expr)];
        }
        case "if": {
          const then = goals(s.then, outVar).join(", ");
          const els = s.else ? goals(s.else, outVar).join(", ") : "true";
          return [`( if ${ex(s.cond)} then ${then} else ${els} )`];
        }
        case "comment": return [];
        default:
          once("T2", `mercury/${s.kind}`, `${s.kind} has no form in subset`);
          return ["true"];
      }
    });
    const parts: string[] = [":- module main.", ":- interface.", ":- import_module io.",
      ":- pred main(io::di, io::uo) is det.", ":- implementation.",
      ":- import_module int, string."];
    for (const d of lowered.decls) {
      if (d.kind === "fn" && d.name === "_main") {
        parts.push(`main(!IO) :-\n    ${goals(d.body).join(",\n    ") || "true"}.`);
      } else if (d.kind === "fn") {
        const hasRet = hasReturn(d);
        const mty = (t?: Type) => t?.kind === "string" ? "string" : t?.kind === "float" ? "float" : t?.kind === "bool" ? "bool" : "int";
        const sig = [...d.params.map((pp) => `${mty(pp.type)}::in`),
          ...(hasRet ? [`${mty(d.ret)}::out`] : [])].join(", ");
        parts.push(`:- pred ${fnName(d.name)}(${sig}) is det.`);
        const args = [...d.params.map((p) => cap(p.name)), ...(hasRet ? ["Result"] : [])].join(", ");
        parts.push(`${fnName(d.name)}(${args}) :-\n    ${goals(d.body, hasRet ? "Result" : undefined).join(",\n    ") || "true"}.`);
      } else if (d.kind === "const") {
        parts.push(`:- func ${d.name} = int.`, `${d.name} = ${ex(d.value)}.`);
      } else if (d.kind === "comment") parts.push(`% ${d.text}`);
      else if (d.kind === "native") losses.t2(`native/${d.lang}`, "native block cannot leave");
      else once("T2", `mercury/${d.kind}`, `${d.kind} decl has no form in subset`);
    }
    return { code: parts.join("\n") + "\n", losses };
  },
});

// ---- Miranda: add a b = a + b   (guards / where / list-comp refuse)
export const miranda = customPreset({
  id: "miranda", name: "Miranda", ext: [], // .m is MATLAB/ObjC's
  sem: sem({ intOverflow: "bigint", division: "floor", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" }),
  lift(source) {
    const losses = new Losses(); const once = makeOnce(losses);
    const src = stripComments(source, ["||"], []);
    runScans(src, [
      [/\[[^\]]*\|[^\]]*\]/, "T2", "miranda/list-comp", "list comprehensions not in subset"],
      [/::\s*=/, "T2", "miranda/type-decl", "algebraic type declarations not in subset"],
    ], once);
    const exRaw = exprOf("miranda", losses, { keywords: kwBool,
      primaryHook: (pp) => {
        if (!pp.is("(") || pp.peek(1).kind !== "ident") return null;
        const save = pp.pos; pp.next();
        const params: Param[] = [];
        while (pp.peek().kind === "ident") params.push({ name: pp.ident() });
        if (!params.length || !pp.match("->")) { pp.pos = save; return null; }
        const body = pp.parseExpr();
        if (!pp.match(")")) { pp.pos = save; return null; }
        return { kind: "lambda", params, body };
      } });
    const ex = (s0: string) => {
      let s = s0.replace(/\+\+/g, "+");
      for (;;) { // chained indexes g!0!1
        const next = s.replace(/([\w\]])!("[^"]*"|[A-Za-z0-9_]+)/g, "$1[$2]");
        if (next === s) break;
        s = next;
      }
      return exRaw(s);
    };
    // juxtaposition calls: f a b -> f(a, b) for known fn names (two passes)
    const lines = src.split("\n").map((l) => l.trim()).filter(Boolean);
    const fnNames = new Set<string>();
    for (const line of lines) {
      const m = line.match(/^([a-z]\w*)\s+(?:[a-z]\w*\s+)*=/);
      if (m) fnNames.add(m[1]!);
    }
    const fixCalls = (s: string) => {
      let out = s;
      for (const f of fnNames)
        out = out.replace(new RegExp(`\\b${f}\\s+((?:[A-Za-z0-9_]+|"(?:[^"\\\\]|\\\\.)*")(?:\\s+(?:[A-Za-z0-9_]+|"(?:[^"\\\\]|\\\\.)*"))*)`, "g"),
          (_m, args: string) => `${f}(${[...args.matchAll(/"(?:[^"\\]|\\.)*"|[A-Za-z0-9_]+/g)].map((x) => x[0]).join(", ")})`);
      // (f a) -> f(a): parenthesised juxtaposition (where-bound fns too)
      out = out.replace(/\(([a-z]\w*)\s+([A-Za-z0-9_]+)\)/g, "$1($2)");
      // (f a) b -> f(a)(b): call of a call result
      for (;;) {
        const next = out.replace(/\(([a-z]\w*)\s+([A-Za-z0-9_]+)\)\s*\(([A-Za-z0-9_]+)\)/,
          "$1($2)($3)")
          .replace(/\(([a-z]\w*)\s+([A-Za-z0-9_]+)\)\s+([A-Za-z0-9_]+)/,
            "$1($2)($3)");
        if (next === out) break;
        out = next;
      }
      const at = out.indexOf("show (");
      if (at >= 0) {
        let depth = 0;
        for (let k = at + 5; k < out.length; k++) {
          if (out[k] === "(") depth++;
          if (out[k] === ")" && --depth === 0) {
            out = out.slice(0, at) + "str(" + out.slice(at + 6, k) + ")" + out.slice(k + 1);
            break;
          }
        }
      }
      return out;
    };
    const decls: Decl[] = [];
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]!;
      let m: RegExpMatchArray | null;
      const guard = line.match(/^([a-z]\w*)\s+((?:[a-z]\w*\s+)+)=\s*(.+),\s*if\s+(.+)$/);
      if (guard) {
        const params = guard[2]!.trim().split(/\s+/).map((n) => ({ name: n }));
        let elseValue: Expr = { kind: "int", value: 0 };
        const next = lines[li + 1] ?? "";
        const om = next.match(new RegExp(`^${guard[1]}\\s+(?:[a-z]\\w*\\s+)+=\\s*(.+),\\s*otherwise$`));
        if (om) { elseValue = ex(fixCalls(om[1]!)); li++; }
        else once("T2", "miranda/guard", "guard without otherwise clause");
        decls.push({ kind: "fn", name: guard[1]!, params, body: [
          { kind: "if", cond: ex(fixCalls(guard[4]!)),
            then: [{ kind: "return", value: ex(fixCalls(guard[3]!)) }],
            else: [{ kind: "return", value: elseValue }] }] });
        continue;
      }
      if ((m = line.match(/^([a-z]\w*)\s+((?:[a-z]\w*\s+)+)=\s*(.+?)\s+where\s+(.+)$/))) {
        const lets: Stmt[] = m[4]!.split(";").map((part) => {
          const lm = part.trim().match(/^([a-z]\w*)\s*=\s*(.+)$/);
          return lm ? { kind: "let" as const, name: lm[1]!, mutable: false,
            init: ex(fixCalls(lm[2]!)) }
            : { kind: "native" as const, source: part.trim(), lang: "miranda" };
        });
        decls.push({ kind: "fn", name: m[1]!,
          params: m[2]!.trim().split(/\s+/).map((n) => ({ name: n })),
          body: [...lets, { kind: "return", value: ex(fixCalls(m[3]!)) }] });
      } else if ((m = line.match(/^([a-z]\w*)\s+((?:[a-z]\w*\s+)+)=\s*(.+)$/))) {
        decls.push({ kind: "fn", name: m[1]!,
          params: m[2]!.trim().split(/\s+/).map((n) => ({ name: n })),
          body: [{ kind: "return", value: ex(fixCalls(m[3]!)) }] });
      } else if ((m = line.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/))) {
        if (m[1] === "main") {
          const e = ex(fixCalls(m[2]!));
          decls.push({ kind: "fn", name: "_main", params: [],
            body: [{ kind: "expr", expr: callE("print", [e]) }] });
          once("T1", "miranda/main", "main expression bridged to print");
        } else decls.push({ kind: "const", name: m[1]!, value: ex(fixCalls(m[2]!)) });
      } else {
        once("T2", "miranda/parse", `unrecognised definition: ${line}`);
        decls.push(nativeDecl(losses, "miranda", "parse", line, "unrecognised Miranda definition"));
      }
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses(); const once = makeOnce(losses);
    const lowered = prepCustom(module, "miranda", losses, { repr: "array", map: false });
    scanEmit(lowered, { lang: "miranda", string: true, float: true, map: false, lambda: true, null: false,
      noStmts: ["while", "forRange", "forEach"] }, losses);
    const fnName = (n: string) => n.charAt(0).toLowerCase() + n.slice(1);
    const ex = makeEx({ lang: "miranda", once, nullLit: "[]", concatOp: "++",
      indexFn: (obj, idx, self) => `${self(obj)}!${self(idx)}`,
      callFn: (callee, args, self) => {
        if (callee.kind !== "name") return null;
        if (callee.name === "print") return `show (${args.map(self).join(", ")})`;
        if (callee.name === "str") return `show (${args.map(self).join(", ")})`;
        return args.length ? `(${fnName(callee.name)} ${args.map((a) => a.kind === "binary" || a.kind === "call" ? `(${self(a)})` : self(a)).join(" ")})` : fnName(callee.name);
      },
      lambdaFn: (l, self) => `(\\${l.params.map((p) => p.name).join(" ")} -> ${Array.isArray(l.body) ? "0" : self(l.body)})`,
      arrayFn: (items) => `[${items.join(", ")}]`,
    });
    const fnBody = (d: Extract<Decl, { kind: "fn" }>): string => {
      // sequential let/assign + return: versioned where-bindings
      // (z = init; z = z + 1; return z  ->  z1 where z0 = init; z1 = z0 + 1)
      const seq = d.body.slice(0, -1);
      const last = d.body[d.body.length - 1];
      if (last?.kind === "return" && seq.length &&
          seq.every((st) => st.kind === "let" ||
            (st.kind === "assign" && st.target.kind === "name"))) {
        const versions = new Map<string, string>();
        let n = 0;
        const rename = (e: Expr): Expr => {
          const out: any = { ...e };
          if (e.kind === "name" && versions.has(e.name))
            return { kind: "name", name: versions.get(e.name)! };
          for (const k of Object.keys(out)) {
            const v = out[k];
            if (v && typeof v === "object" && "kind" in v) out[k] = rename(v);
            if (Array.isArray(v)) out[k] = v.map((x: any) =>
              x && typeof x === "object" && "kind" in x ? rename(x) : x);
          }
          return out;
        };
        const binds: string[] = [];
        for (const st of seq) {
          const name0 = st.kind === "let" ? st.name
            : (st as Extract<Stmt, { kind: "assign" }>).target.kind === "name"
              ? ((st as Extract<Stmt, { kind: "assign" }>).target as Extract<Expr, { kind: "name" }>).name : "";
          const raw = st.kind === "let" ? st.init
            : (st as Extract<Stmt, { kind: "assign" }>).op === "="
              ? (st as Extract<Stmt, { kind: "assign" }>).value
              : { kind: "binary" as const,
                  op: (st as Extract<Stmt, { kind: "assign" }>).op.slice(0, -1),
                  left: (st as Extract<Stmt, { kind: "assign" }>).target,
                  right: (st as Extract<Stmt, { kind: "assign" }>).value };
          const value = raw ? ex(rename(raw)) : "0";
          const versioned = `${name0}_${n++}`;
          binds.push(`${versioned} = ${value}`);
          versions.set(name0, versioned);
        }
        once("T1", "miranda/let", "sequential locals bridged via versioned where clause");
        return `${ex(rename(last.value ?? { kind: "int", value: 0 }))} where ${binds.join("; ")}`;
      }
      const lets = d.body.filter((s) => s.kind === "let");
      const rest = d.body.filter((s) => s.kind !== "let");
      let core: string;
      if (rest.length === 1 && rest[0]!.kind === "return")
        core = ex((rest[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "int", value: 0 });
      else if (rest.length === 1 && rest[0]!.kind === "if") {
        const s = rest[0] as Extract<Stmt, { kind: "if" }>;
        const thenRet = s.then.find((x) => x.kind === "return") as Extract<Stmt, { kind: "return" }> | undefined;
        const elseRet = s.else?.find((x) => x.kind === "return") as Extract<Stmt, { kind: "return" }> | undefined;
        core = `${ex(thenRet?.value ?? { kind: "int", value: 0 })}, if ${ex(s.cond)}\n${fnName(d.name)} ${d.params.map((p) => p.name).join(" ")} = ${ex(elseRet?.value ?? { kind: "int", value: 0 })}, otherwise`;
      } else {
        once("T2", "miranda/fn-body", "multi-statement body has no Miranda form in subset");
        core = 'error "slop T2 fn-body"';
      }
      if (lets.length && !core.includes("\n")) {
        once("T1", "miranda/let", "locals bridged via where clause");
        core = `${core} where ${(lets as Extract<Stmt, { kind: "let" }>[]).map((l) =>
          `${l.name} = ${l.init ? ex(l.init) : "0"}`).join("; ")}`;
      } else if (lets.length) {
        once("T1", "miranda/let", "locals bridged via nested application");
        for (const l of lets as Extract<Stmt, { kind: "let" }>[])
          core = `((\\${l.name} -> ${core}) ${l.init ? ex(l.init) : "0"})`;
      }
      return core;
    };
    const code = emitDecls(lowered, "miranda", losses, (d) => {
      if (d.kind === "fn" && d.name === "_main") {
        const prints = d.body.filter((s) => s.kind === "expr");
        once("T1", "miranda/main", "print bridged to main expression (show)");
        return `main = ${prints.map((s) => ex((s as Extract<Stmt, { kind: "expr" }>).expr)).join(" ++ ")}`;
      }
      if (d.kind === "fn")
        return `${fnName(d.name)} ${d.params.map((p) => p.name).join(" ")}${d.params.length ? " " : ""}= ${fnBody(d)}`;
      if (d.kind === "const") return `${d.name} = ${ex(d.value)}`;
      if (d.kind === "comment") return `|| ${d.text}`;
      once("T2", `miranda/${d.kind}`, `${d.kind} decl has no form in subset`);
      return `|| slop T2 ${d.kind}`;
    });
    return { code, losses };
  },
});

// ---- Shen: (define add A B -> (+ A B))  (output "~A~%" (add 1 2))
export const shen = customPreset({
  id: "shen", name: "Shen", ext: ["shen"],
  sem: sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool", null: "none", string: "utf8", async: "none", memory: "gc" }),
  lift(source) {
    const losses = new Losses(); const once = makeOnce(losses);
    const src = stripComments(source, ["\\\\"], [["\\*", "*\\"]]);
    runScans(src, [
      [/\(datatype\b/, "T2", "shen/datatype", "sequent-calculus datatypes not in subset"],
      [/\(defmacro\b/, "T2", "shen/defmacro", "macros not in subset"],
      [/\(prolog\b/, "T2", "shen/prolog", "embedded Prolog not in subset"],
    ], once);
    type Sx = string | Sx[];
    const parseSx = (s: string): Sx[] => {
      const toks = s.replace(/([()])/g, " $1 ").split(/\s+/).filter(Boolean);
      let pos = 0;
      const read = (): Sx => {
        const t = toks[pos++]!;
        if (t === "(") { const out: Sx[] = []; while (toks[pos] !== ")") out.push(read()); pos++; return out; }
        return t;
      };
      const forms: Sx[] = [];
      while (pos < toks.length) forms.push(read());
      return forms;
    };
    const ops: Record<string, string> = { "+": "+", "-": "-", "*": "*", "/": "/",
      "=": "==", ">": ">", "<": "<", ">=": ">=", "<=": "<=", "and": "&&", "or": "||" };
    const toExpr = (x: Sx): Expr => {
      if (typeof x === "string") {
        if (/^-?\d+$/.test(x)) return { kind: "int", value: Number(x) };
        if (/^-?\d+\.\d+$/.test(x)) return { kind: "float", value: Number(x) };
        if (x === "true") return { kind: "bool", value: true };
        if (x === "false") return { kind: "bool", value: false };
        if (x.startsWith('"')) return { kind: "string", value: x.slice(1, -1) };
        return name(x.toLowerCase());
      }
      const head = x[0];
      if (typeof head === "string" && ops[head] && x.length === 3)
        return { kind: "binary", op: ops[head]!, left: toExpr(x[1]!), right: toExpr(x[2]!) };
      if (head === "if" && x.length === 4)
        return { kind: "ternary", cond: toExpr(x[1]!), then: toExpr(x[2]!), else: toExpr(x[3]!) };
      if (head === "let" && x.length === 4)
        return { kind: "call",
          callee: { kind: "lambda", params: [{ name: String(x[1]).toLowerCase() }],
            body: toExpr(x[3]!) },
          args: [toExpr(x[2]!)] };
      if (head === "/." && x.length >= 3)
        return { kind: "lambda",
          params: x.slice(1, -1).map((p) => ({ name: String(p).toLowerCase() })),
          body: toExpr(x[x.length - 1]!) };
      if (head === "@s" && x.length === 3)
        return { kind: "binary", op: "+", left: toExpr(x[1]!), right: toExpr(x[2]!) };
      if (typeof head === "string")
        return callE(head, x.slice(1).map(toExpr));
      once("T2", "shen/form", "nested form not in subset");
      return { kind: "native", source: JSON.stringify(x), lang: "shen" };
    };
    const decls: Decl[] = [];
    const main: Stmt[] = [];
    for (const form of parseSx(src)) {
      if (Array.isArray(form) && form[0] === "define") {
        const fname = String(form[1]);
        const arrow = form.indexOf("->");
        if (arrow < 0 || form.indexOf("->", arrow + 1) >= 0) {
          once("T2", "shen/pattern-match", "multi-clause pattern matching not in subset");
          decls.push(nativeDecl(losses, "shen", "pattern-match", fname, "pattern-matching define"));
          continue;
        }
        let params = form.slice(2, arrow).map(String);
        if (params.length && params[0]!.startsWith("{")) {
          once("T1", "shen/type-signature", "type signature bridged away");
          params = params.filter((p) => !p.startsWith("{") && p !== "-->");
        }
        decls.push({ kind: "fn", name: fname,
          params: params.map((p) => ({ name: p.toLowerCase() })),
          body: [{ kind: "return", value: toExpr(form[arrow + 1]!) }] });
      } else if (Array.isArray(form) && form[0] === "output") {
        main.push({ kind: "expr", expr: callE("print", form.slice(2).map(toExpr)) });
      } else if (Array.isArray(form) && form[0] === "set") {
        main.push({ kind: "assign", target: name(String(form[1]).toLowerCase()),
          op: "=", value: toExpr(form[2]!) });
      } else {
        main.push({ kind: "expr", expr: toExpr(form) });
      }
    }
    if (main.length) decls.push({ kind: "fn", name: "_main", params: [], body: main });
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses(); const once = makeOnce(losses);
    const lowered = prepCustom(module, "shen", losses, { repr: "array", map: false });
    scanEmit(lowered, { lang: "shen", string: true, float: true, map: false, lambda: true, null: false,
      noStmts: ["while", "forRange", "forEach"] }, losses);
    const cap = (n: string) => /^[a-z]$/.test(n) ? n.toUpperCase() : n;
    const ex = makeEx({ lang: "shen", once, nullLit: "()", nameFn: cap,
      binFn: (op, l, r, self) => {
        if (op === "+" && (l.kind === "string" || r.kind === "string" ||
            l.kind === "interp" || r.kind === "interp"))
          return `(@s ${self(l)} ${self(r)})`;
        const m: Record<string, string> = { "+": "+", "-": "-", "*": "*", "/": "/",
          "==": "=", "!=": "/=", ">": ">", "<": "<", ">=": ">=", "<=": "<=",
          "&&": "and", "||": "or" };
        return m[op] ? `(${m[op]} ${self(l)} ${self(r)})` : null;
      },
      ternaryFn: (e, self) => `(if ${self(e.cond)} ${self(e.then)} ${self(e.else)})`,
      callFn: (callee, args, self) => {
        if (callee.kind !== "name") return null;
        if (callee.name === "print") return `(output "~A~%" ${args.map(self).join(" ")})`;
        return `(${callee.name} ${args.map(self).join(" ")})`;
      },
      lambdaFn: (l, self) => `/. ${l.params.map((p) => cap(p.name)).join(" ")} ${Array.isArray(l.body) ? "0" : self(l.body)}`,
      arrayFn: (items) => `[${items.join(" ")}]`,
    });
    const fnBody = (d: Extract<Decl, { kind: "fn" }>): string => {
      const lets = d.body.filter((s) => s.kind === "let") as Extract<Stmt, { kind: "let" }>[];
      const rest = d.body.filter((s) => s.kind !== "let");
      let core: string;
      if (rest.length === 1 && rest[0]!.kind === "return")
        core = ex((rest[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "int", value: 0 });
      else if (rest.length === 1 && rest[0]!.kind === "if") {
        const s = rest[0] as Extract<Stmt, { kind: "if" }>;
        const tr = s.then.find((x) => x.kind === "return") as Extract<Stmt, { kind: "return" }> | undefined;
        const er = s.else?.find((x) => x.kind === "return") as Extract<Stmt, { kind: "return" }> | undefined;
        core = `(if ${ex(s.cond)} ${ex(tr?.value ?? { kind: "int", value: 0 })} ${ex(er?.value ?? { kind: "int", value: 0 })})`;
      } else {
        once("T2", "shen/fn-body", "multi-statement body has no Shen form in subset");
        core = '(error "slop T2 fn-body")';
      }
      for (const l of [...lets].reverse())
        core = `(let ${cap(l.name)} ${l.init ? ex(l.init) : "0"} ${core})`;
      return core;
    };
    const code = emitDecls(lowered, "shen", losses, (d) => {
      if (d.kind === "fn" && d.name === "_main")
        return d.body.map((s) => s.kind === "expr" ? ex(s.expr)
          : s.kind === "assign" ? `(set ${cap((s.target as { name: string }).name ?? "x")} ${ex(s.value)})`
          : `\\* slop T2 ${s.kind} *\\`).join("\n");
      if (d.kind === "fn")
        return `(define ${d.name}\n  ${d.params.map((p) => cap(p.name)).join(" ")}${d.params.length ? " " : ""}-> ${fnBody(d)})`;
      if (d.kind === "const") return `(set ${d.name} ${ex(d.value)})`;
      if (d.kind === "comment") return `\\\\ ${d.text}`;
      once("T2", `shen/${d.kind}`, `${d.kind} decl has no form in subset`);
      return `\\\\ slop T2 ${d.kind}`;
    });
    return { code, losses };
  },
});

// ---- Assembly (GAS x86-64 subset): labels = fns, rdi/rsi/rdx/rcx = params,
// rax = return, rbx/r12-r15 = locals. Memory operands, syscall, stack and
// print refuse: there is no portable print in assembly and inventing one
// (a specific OS syscall) would be fake.
const ASM_PARAMS = ["rdi", "rsi", "rdx", "rcx"];
const ASM_LOCALS = ["rbx", "r12", "r13", "r14", "r15"];
export const assembly = customPreset({
  id: "assembly", name: "Assembly", ext: ["s"], // .asm is x86-64 preset's
  sem: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "bytes", async: "none", memory: "manual" }),
  lift(source) {
    const losses = new Losses(); const once = makeOnce(losses);
    runScans(source, [
      [/\bsyscall\b|\bint\s+\$?0x/, "T2", "assembly/syscall", "syscalls are OS-specific; not in subset"],
      [/\bpush\b|\bpop\b/, "T2", "assembly/stack", "stack manipulation not in subset"],
      [/\(%r/, "T2", "assembly/memory", "memory operands not in subset"],
      [/^\s*\.(?:section|data|bss|rodata|ascii|string)/m, "T2", "assembly/data", "data sections not in subset"],
    ], once);
    const decls: Decl[] = [];
    let cur: Extract<Decl, { kind: "fn" }> | null = null;
    let regName = new Map<string, string>();
    let localCount = 0;
    let pendingCmp: { l: Expr; r: Expr } | null = null;
    let ifCtx: { stmt: Extract<Stmt, { kind: "if" }>; endLabel: string } | null = null;
    const operand = (s: string): Expr => {
      const t = s.trim();
      if (t.startsWith("$")) return { kind: "int", value: Number(t.slice(1)) };
      if (/^-?\d+$/.test(t)) return { kind: "int", value: Number(t) };
      const reg = t.replace(/^%/, "");
      if (!regName.has(reg)) {
        if (ASM_PARAMS.includes(reg) && cur) {
          const idx = ASM_PARAMS.indexOf(reg);
          while (cur.params.length <= idx) cur.params.push({ name: `p${cur.params.length}` });
          regName.set(reg, cur.params[idx]!.name);
        } else if (reg === "rax") regName.set(reg, "result");
        else regName.set(reg, `v${localCount++}`);
      }
      return name(regName.get(reg)!);
    };
    const push = (s: Stmt) => {
      if (!cur) { once("T2", "assembly/orphan", "instruction outside any label"); return; }
      if (ifCtx) ifCtx.stmt.then.push(s); else cur.body.push(s);
    };
    for (const raw of source.split("\n")) {
      const line = raw.replace(/#.*$/, "").replace(/\/\/.*$/, "").trim();
      if (!line) continue;
      let m: RegExpMatchArray | null;
      if ((m = line.match(/^(\.?[A-Za-z_][\w.]*):$/))) {
        if (m[1]!.startsWith(".")) {
          if (ifCtx && m[1] === ifCtx.endLabel) ifCtx = null;
          continue;
        }
        if (ifCtx && m[1] === ifCtx.endLabel) { ifCtx = null; continue; }
        if (cur) decls.push(cur);
        cur = { kind: "fn", name: m[1] === "_start" || m[1] === "main" ? "_main" : m[1]!,
          params: [], body: [] };
        regName = new Map(); localCount = 0; pendingCmp = null; ifCtx = null;
        continue;
      }
      if (/^\.(?:globl|global|text|type|size|intel_syntax)/.test(line)) {
        once("T1", "assembly/directive", `directive bridged away: ${line}`);
        continue;
      }
      if (!cur) {
        once("T2", "assembly/orphan", `instruction outside any label: ${line}`);
        continue;
      }
      const ins = line.match(/^(\w+)\s*(.*)$/)!;
      const op = ins[1]!.toLowerCase().replace(/q$/, "");
      const args = ins[2] ? ins[2].split(",").map((s) => s.trim()) : [];
      switch (op) {
        case "mov": {
          const dst = args[1]!.replace(/^%/, "");
          const srcE = operand(args[0]!);
          if (dst === "rax") push({ kind: "assign", target: name("result"), op: "=", value: srcE });
          else {
            const dstName = (operand(args[1]!) as { name: string }).name;
            const known = cur.body.length || cur.params.some((p) => p.name === dstName);
            push(known
              ? { kind: "assign", target: name(dstName), op: "=", value: srcE }
              : { kind: "let", name: dstName, mutable: true, init: srcE });
          }
          break;
        }
        case "add": case "sub": case "imul": case "and": case "or": case "xor": {
          const sym = { add: "+", sub: "-", imul: "*", and: "&", or: "|", xor: "^" }[op]!;
          const dst = operand(args[1]!);
          push({ kind: "assign", target: dst, op: "=",
            value: { kind: "binary", op: sym, left: dst, right: operand(args[0]!) } });
          break;
        }
        case "sal": case "sar": {
          const dst = operand(args[1]!);
          push({ kind: "assign", target: dst, op: "=",
            value: { kind: "binary", op: op === "sal" ? "<<" : ">>",
              left: dst, right: operand(args[0]!) } });
          break;
        }
        case "neg": {
          const dst = operand(args[0]!);
          push({ kind: "assign", target: dst, op: "=",
            value: { kind: "unary", op: "-", expr: dst } });
          break;
        }
        case "cqo": break;
        case "idiv": {
          // quotient in rax, remainder in rdx; modelled as result = result / divisor
          push({ kind: "assign", target: name("result"), op: "=",
            value: { kind: "binary", op: "/", left: name("result"),
              right: operand(args[0]!) } });
          once("T1", "assembly/idiv", "idiv quotient modelled; remainder in rdx not tracked");
          break;
        }
        case "inc": case "dec": {
          const dst = operand(args[0]!);
          push({ kind: "assign", target: dst, op: op === "inc" ? "+=" : "-=",
            value: { kind: "int", value: 1 } });
          break;
        }
        case "cmp": pendingCmp = { l: operand(args[1]!), r: operand(args[0]!) }; break;
        case "test": pendingCmp = { l: operand(args[0]!), r: { kind: "int", value: 0 } }; break;
        case "je": case "jne": case "jl": case "jle": case "jg": case "jge": {
          if (!pendingCmp) { once("T2", "assembly/jump", "conditional jump without cmp"); break; }
          // jump-if-X to end label  ==  if (not X) { body }
          const inv: Record<string, string> = { je: "!=", jne: "==", jl: ">=", jle: ">", jg: "<=", jge: "<" };
          const stmt: Extract<Stmt, { kind: "if" }> = { kind: "if",
            cond: { kind: "binary", op: inv[op]!, left: pendingCmp.l, right: pendingCmp.r },
            then: [] };
          cur.body.push(stmt);
          ifCtx = { stmt, endLabel: args[0]! };
          pendingCmp = null;
          break;
        }
        case "call": {
          const callArgs: Expr[] = [];
          // args were set up by preceding movs into param regs: recover
          const body = ifCtx ? ifCtx.stmt.then : cur.body;
          for (const reg of ASM_PARAMS) {
            const pn = regName.get(reg);
            const idx = [...body].reverse().findIndex((s) =>
              (s.kind === "assign" && s.target.kind === "name" && s.target.name === pn) ||
              (s.kind === "let" && s.name === pn));
            if (idx >= 0) {
              const s = body[body.length - 1 - idx]!;
              callArgs.push(s.kind === "assign" ? s.value : (s as Extract<Stmt, { kind: "let" }>).init!);
              body.splice(body.length - 1 - idx, 1);
            } else break;
          }
          push({ kind: "assign", target: name("result"), op: "=",
            value: callE(args[0]!, callArgs) });
          break;
        }
        case "ret":
          push({ kind: "return", value: name("result") });
          break;
        case "nop": break;
        case "jmp":
          once("T2", "assembly/jump", "unconditional jump not in subset");
          push({ kind: "native", source: line, lang: "assembly" });
          break;
        default:
          once("T2", "assembly/instruction", `instruction not in subset: ${op}`);
          push({ kind: "native", source: line, lang: "assembly" });
      }
    }
    if (cur) decls.push(cur);
    // drop synthetic result assignments that only feed ret
    for (const d of decls) if (d.kind === "fn") {
      d.body = d.body.filter((s, k) =>
        !(s.kind === "assign" && s.target.kind === "name" && s.target.name === "result" &&
          d.body[k + 1]?.kind === "return"));
      const last = d.body[d.body.length - 1];
      if (last?.kind === "assign" && last.target.kind === "name" && last.target.name === "result")
        d.body[d.body.length - 1] = { kind: "return", value: last.value };
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses(); const once = makeOnce(losses);
    const lowered = prepCustom(module, "assembly", losses, { repr: "none", enum: false, lambda: false, map: false, array: false });
    scanEmit(lowered, { lang: "assembly", string: false, float: false, map: false, lambda: false, null: false }, losses);
    let labelN = 0;
    const emitFn = (d: Extract<Decl, { kind: "fn" }>): string => {
      const regs = new Map<string, string>();
      d.params.forEach((p, k) => regs.set(p.name, ASM_PARAMS[k] ?? "r8"));
      let local = 0;
      const regFor = (n: string) => {
        if (!regs.has(n)) regs.set(n, ASM_LOCALS[local++] ?? "r10");
        return regs.get(n)!;
      };
      const out: string[] = [`${d.name === "_main" ? "main" : d.name}:`];
      const exprTo = (e: Expr, dst: string): void => {
        switch (e.kind) {
          case "int": out.push(`    movq $${e.value}, %${dst}`); break;
          case "name": if (regFor(e.name) !== dst) out.push(`    movq %${regFor(e.name)}, %${dst}`); break;
          case "binary": {
            if (e.op === "/" || e.op === "%" || e.op === "<<" || e.op === ">>") {
              exprTo(e.left, "rax");
              if (e.op === "<<" || e.op === ">>") {
                if (e.right.kind === "int")
                  out.push(`    ${e.op === "<<" ? "salq" : "sarq"} $${e.right.value}, %rax`);
                else {
                  exprTo(e.right, "rcx");
                  out.push(`    ${e.op === "<<" ? "salq" : "sarq"} %cl, %rax`);
                }
              } else {
                const tmp = ASM_LOCALS[local++] ?? "r11";
                exprTo(e.right, tmp);
                out.push("    cqo", `    idivq %${tmp}`);
                if (e.op === "%") out.push("    movq %rdx, %rax");
              }
              if (dst !== "rax") out.push(`    movq %rax, %${dst}`);
              break;
            }
            exprTo(e.left, dst);
            const sym: Record<string, string> = { "+": "addq", "-": "subq", "*": "imulq", "&": "andq", "|": "orq", "^": "xorq" };
            if (!sym[e.op]) { once("T2", "assembly/op", `operator ${e.op} has no form in subset`); break; }
            if (e.right.kind === "int") out.push(`    ${sym[e.op]} $${e.right.value}, %${dst}`);
            else if (e.right.kind === "name") out.push(`    ${sym[e.op]} %${regFor(e.right.name)}, %${dst}`);
            else {
              const tmp = ASM_LOCALS[local++] ?? "r11";
              exprTo(e.right, tmp);
              out.push(`    ${sym[e.op]} %${tmp}, %${dst}`);
            }
            break;
          }
          case "call": {
            if (e.callee.kind === "name" && e.callee.name === "print") {
              once("T2", "assembly/print", "no portable print in assembly; syscall is OS-specific");
              out.push("    # slop T2 print");
              break;
            }
            e.args.forEach((a, k) => exprTo(a, ASM_PARAMS[k] ?? "r8"));
            out.push(`    call ${e.callee.kind === "name" ? e.callee.name : "unknown"}`);
            if (dst !== "rax") out.push(`    movq %rax, %${dst}`);
            break;
          }
          case "unary":
            exprTo(e.expr, dst);
            if (e.op === "-") out.push(`    negq %${dst}`);
            else once("T2", "assembly/op", `unary ${e.op} has no form in subset`);
            break;
          default:
            once("T2", `assembly/${e.kind}`, `${e.kind} expression has no form in subset`);
            out.push(`    # slop T2 ${e.kind}`);
        }
      };
      const loopStack: { top: string; end: string }[] = [];
      const render = (ss: Stmt[]): void => {
        for (const s of ss) {
          switch (s.kind) {
            case "let": exprTo(s.init ?? { kind: "int", value: 0 }, regFor(s.name)); break;
            case "assign":
              if (s.target.kind === "name") {
                if (s.op === "=") exprTo(s.value, regFor(s.target.name));
                else exprTo({ kind: "binary", op: s.op[0]!, left: s.target, right: s.value }, regFor(s.target.name));
              } else once("T2", "assembly/assign-target", "only register assignment in subset");
              break;
            case "return":
              if (s.value) exprTo(s.value, "rax");
              out.push("    ret");
              break;
            case "expr": exprTo(s.expr, "rax"); break;
            case "if": {
              const c = s.cond;
              if (c.kind !== "binary" || !["==", "!=", "<", "<=", ">", ">="].includes(c.op)) {
                once("T2", "assembly/cond", "only simple comparisons branch in subset");
                break;
              }
              exprTo(c.left, "rax");
              if (c.right.kind === "int") out.push(`    cmpq $${c.right.value}, %rax`);
              else if (c.right.kind === "name") out.push(`    cmpq %${regFor(c.right.name)}, %rax`);
              else { const t = ASM_LOCALS[local++] ?? "r11"; exprTo(c.right, t); out.push(`    cmpq %${t}, %rax`); }
              const jcc: Record<string, string> = { "==": "jne", "!=": "je", "<": "jge", "<=": "jg", ">": "jle", ">=": "jl" };
              const end = `.L${labelN++}`;
              const els = s.else ? `.L${labelN++}` : end;
              out.push(`    ${jcc[c.op]} ${els}`);
              render(s.then);
              if (s.else) { out.push(`    jmp ${end}`, `${els}:`); render(s.else); }
              out.push(`${end}:`);
              break;
            }
            case "while": {
              const top = `.L${labelN++}`, end = `.L${labelN++}`;
              out.push(`${top}:`);
              loopStack.push({ top, end });
              render([{ kind: "if", cond: s.cond, then: [...s.body,
                { kind: "native", source: `jmp ${top}`, lang: "assembly" }] }]);
              loopStack.pop();
              const idx = out.findIndex((l) => l.includes("# slop T2 native"));
              if (idx >= 0) out[idx] = `    jmp ${top}`;
              out.push(`${end}:`);
              once("T1", "assembly/while", "while bridged to cmp/jcc loop");
              break;
            }
            case "forRange":
              render([
                { kind: "let", name: s.name, mutable: true, init: s.from },
                { kind: "while",
                  cond: { kind: "binary", op: s.inclusive ? "<=" : "<",
                    left: name(s.name), right: s.to },
                  body: [...s.body, { kind: "assign", target: name(s.name),
                    op: "+=", value: { kind: "int", value: 1 } }] },
              ]);
              break;
            case "break":
              if (loopStack.length) out.push(`    jmp ${loopStack[loopStack.length - 1]!.end}`);
              else { once("T2", "assembly/break", "break outside loop"); out.push("    # slop T2 break"); }
              break;
            case "continue":
              if (loopStack.length) out.push(`    jmp ${loopStack[loopStack.length - 1]!.top}`);
              else { once("T2", "assembly/continue", "continue outside loop"); out.push("    # slop T2 continue"); }
              break;
            case "comment": out.push(`    # ${s.text}`); break;
            default:
              once("T2", `assembly/${s.kind}`, `${s.kind} has no form in subset`);
              out.push(`    # slop T2 ${s.kind}`);
          }
        }
      };
      render(d.body);
      if (!out.some((l) => l.trim() === "ret")) out.push("    ret");
      return out.join("\n");
    };
    const parts: string[] = ["    .text"];
    for (const d of lowered.decls) {
      if (d.kind === "fn") {
        parts.push(`    .globl ${d.name === "_main" ? "main" : d.name}`, emitFn(d));
      } else if (d.kind === "comment") parts.push(`# ${d.text}`);
      else if (d.kind === "native") losses.t2(`native/${d.lang}`, "native block cannot leave");
      else once("T2", `assembly/${d.kind}`, `${d.kind} decl has no form in subset`);
    }
    return { code: parts.join("\n") + "\n", losses };
  },
});

// ---- Scratch: textual block listing. .sb3 is a binary zip (refused);
// custom blocks cannot report values (returning fns refuse on emit).
export const scratch = customPreset({
  id: "scratch", name: "Scratch", ext: ["sb3"],
  sem: sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool", null: "none", string: "utf16", async: "coroutine", memory: "gc" }),
  lift(source) {
    const losses = new Losses(); const once = makeOnce(losses);
    if (source.startsWith("PK\x03\x04") || source.includes("\x00")) {
      losses.t2("scratch/sb3-binary", ".sb3 is a binary zip project; only textual block listings lift");
      return { module: { decls: [{ kind: "native", source: "<sb3 binary>", lang: "scratch" }] }, losses };
    }
    runScans(source, [
      [/^when .* key pressed/m, "T2", "scratch/event", "key/mouse events not in subset"],
      [/^broadcast\b/m, "T2", "scratch/broadcast", "broadcasts not in subset"],
      [/^create clone\b/m, "T2", "scratch/clone", "clones not in subset"],
      [/^play sound\b|^move \d+ steps/m, "T2", "scratch/sprite", "sprite motion/sound blocks not in subset"],
    ], once);
    const ex = exprOf("scratch", losses, { keywords: kwBool });
    const fixExpr = (s0: string) => {
      let s = s0;
      // join reporter -> string concat
      s = s.replace(/\(join\s+([\s\S]+)\)$/, (_m, inner: string) => {
        let depth = 0;
        for (let k = 0; k < inner.length; k++) {
          if (inner[k] === "(") depth++;
          if (inner[k] === ")") depth--;
          if (depth === 0 && inner[k] === " " && inner[k + 1] === "(")
            return `(${inner.slice(0, k)} + ${inner.slice(k + 1)})`;
        }
        return s0;
      });
      // item reporter: (item (0) of [xs v]) / item (0) of (xs)
      s = s.replace(/\(?item\s+\(([^()]*)\)\s+of\s+\[([A-Za-z_]\w*)\s+v\]\)?/g, "$2[$1]");
      s = s.replace(/^not\s+<([\s\S]+)>$/, "(!($1))")
        .replace(/\bnot\s+\(/g, "!(");
      for (let k = 0; k < 6; k++) {
        const before = s;
        s = s.replace(/<not\s+<([^<>]+)>>/g, "(!($1))")
          .replace(/<([^<>]+)>/g, "($1)");
        if (s === before) break;
      }
      s = s.replace(/\(([A-Za-z_]\w*)\)/g, "$1")   // (variable) reporters
        .replace(/(?<![<>=!])=(?!=)/g, "==");
      // custom block call with several reporter args: score (12) ("hi")
      s = s.replace(/\b([A-Za-z_]\w*)\s+\(([^()]*)\)\s+\(([^()]*)\)/g, "$1($2, $3)");
      return s;
    };
    const decls: Decl[] = [];
    let cur: Stmt[] | null = null;
    let curFn: Extract<Decl, { kind: "fn" }> | null = null;
    const stack: { stmt: Extract<Stmt, { kind: "if" | "while" }>; inElse: boolean }[] = [];
    const target = (): Stmt[] => {
      if (stack.length) {
        const top = stack[stack.length - 1]!;
        return top.inElse && top.stmt.kind === "if" ? (top.stmt.else ??= []) : top.stmt.kind === "if" ? top.stmt.then : top.stmt.body;
      }
      return cur ?? (cur = []);
    };
    const flush = () => {
      if (curFn) { decls.push(curFn); curFn = null; }
      else if (cur?.length) decls.push({ kind: "fn", name: "_main", params: [], body: cur });
      cur = null; stack.length = 0;
    };
    for (const raw of source.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("//")) continue;
      let m: RegExpMatchArray | null;
      if (/^when green flag clicked$/.test(line)) { flush(); cur = []; continue; }
      if ((m = line.match(/^define\s+([A-Za-z_]\w*)((?:\s+\([A-Za-z_]\w*\))*)$/))) {
        flush();
        curFn = { kind: "fn", name: m[1]!,
          params: [...m[2]!.matchAll(/\(([A-Za-z_]\w*)\)/g)].map((x) => ({ name: x[1]! })),
          body: [] };
        cur = curFn.body;
        continue;
      }
      if ((m = line.match(/^say\s+(.+)$/)))
        target().push({ kind: "expr", expr: callE("print", [ex(fixExpr(m[1]!))]) });
      else if ((m = line.match(/^set\s+\[([A-Za-z_]\w*)\s+v\]\s+to\s+(.+)$/)))
        target().push({ kind: "assign", target: name(m[1]!), op: "=", value: ex(fixExpr(m[2]!)) });
      else if ((m = line.match(/^change\s+\[([A-Za-z_]\w*)\s+v\]\s+by\s+(.+)$/)))
        target().push({ kind: "assign", target: name(m[1]!), op: "+=", value: ex(fixExpr(m[2]!)) });
      else if ((m = line.match(/^if\s+<(.+)>\s+then$/))) {
        const stmt: Extract<Stmt, { kind: "if" }> = { kind: "if", cond: ex(fixExpr(m[1]!)), then: [] };
        target().push(stmt); stack.push({ stmt, inElse: false });
      } else if (/^else$/.test(line)) {
        if (stack.length) stack[stack.length - 1]!.inElse = true;
      } else if ((m = line.match(/^repeat until\s+<(.+)>$/))) {
        const stmt: Extract<Stmt, { kind: "while" }> = { kind: "while",
          cond: { kind: "unary", op: "!", expr: ex(fixExpr(m[1]!)) }, body: [] };
        target().push(stmt); stack.push({ stmt, inElse: false });
        once("T1", "scratch/repeat-until", "repeat until bridged to while-not");
      } else if ((m = line.match(/^repeat\s+\((.+)\)$/))) {
        const stmt: Extract<Stmt, { kind: "while" }> = { kind: "while",
          cond: { kind: "bool", value: true }, body: [] };
        target().push(stmt); stack.push({ stmt, inElse: false });
        (stmt as any).__repeatCount = m[1];
      } else if (/^end$/.test(line)) stack.pop();
      else if ((m = line.match(/^([A-Za-z_]\w*)((?:\s+\([^)]*\))*)$/)) && m[2]) {
        const args = [...m[2].matchAll(/\(([^)]*)\)/g)].map((x) => ex(fixExpr(x[1]!)));
        target().push({ kind: "expr", expr: callE(m[1]!, args) });
      } else {
        once("T2", "scratch/block", `block not in subset: ${line}`);
        target().push({ kind: "native", source: line, lang: "scratch" });
      }
    }
    flush();
    // counted repeat + counter set/change pattern -> forRange
    const fixRepeats = (ss: Stmt[]): Stmt[] => {
      const out: Stmt[] = [];
      for (let k = 0; k < ss.length; k++) {
        const st = ss[k]!;
        const prev = out[out.length - 1];
        if (st.kind === "while" && (st as any).__repeatCount !== undefined &&
            prev?.kind === "assign" && prev.op === "=" &&
            prev.target.kind === "name") {
          const counter = prev.target.name;
          const body = [...st.body];
          const last = body[body.length - 1];
          if (last?.kind === "assign" && last.op === "+=" &&
              last.target.kind === "name" && last.target.name === counter &&
              last.value.kind === "int" && last.value.value === 1) {
            out.pop();
            const countSrc = fixExpr(String((st as any).__repeatCount));
            const cm = countSrc.match(/^\(?(.+?)\s*-\s*(.+?)\)?$/);
            out.push({ kind: "forRange", name: counter, from: prev.value,
              to: cm ? ex(cm[1]!) : ex(countSrc), inclusive: false,
              body: fixRepeats(body.slice(0, -1)) });
            continue;
          }
        }
        if (st.kind === "while" && (st as any).__repeatCount !== undefined)
          once("T2", "scratch/repeat-count", "counted repeat without counter pattern; not in subset");
        const copy: any = { ...st };
        for (const key of ["then", "else", "body"])
          if (Array.isArray(copy[key])) copy[key] = fixRepeats(copy[key]);
        out.push(copy);
      }
      return out;
    };
    for (const d of decls) if (d.kind === "fn") d.body = fixRepeats(d.body);
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses(); const once = makeOnce(losses);
    const lowered = prepCustom(module, "scratch", losses, { repr: "none", lambda: false, map: false, array: false });
    scanEmit(lowered, { lang: "scratch", string: true, float: true, map: false, lambda: false, null: false }, losses);
    once("T1", "scratch/textual-listing", "emitted as textual block listing; .sb3 binary project not produced");
    const ex = makeEx({ lang: "scratch", once, nullLit: '""',
      nameFn: (n) => `(${n})`,
      callFn: (callee, args, self) => callee.kind === "name" && callee.name !== "print"
        ? `${callee.name} ${args.map((a) => `(${self(a)})`).join(" ")}` : null,
      arrayFn: (items) => { once("T2", "scratch/array", "list literal has no Scratch block in subset (list add blocks unmodelled)"); return `(${items[0] ?? "0"})`; },
      indexFn: (obj, idx, self) => obj.kind === "name"
        ? `(item (${self(idx)}) of [${obj.name} v])` : `(item (${self(idx)}) of ${self(obj)})`,
      binFn: (op, l, r, self) => {
        if (op === "+" && (l.kind === "string" || r.kind === "string" ||
            l.kind === "interp" || r.kind === "interp"))
          return `(join (${self(l)}) (${self(r)}))`;
        const m: Record<string, string> = { "+": "+", "-": "-", "*": "*", "/": "/",
          "==": "=", ">": ">", "<": "<", "&&": "and", "||": "or" };
        if (op === "!=") return `<not <(${self(l)}) = (${self(r)})>>`;
        return m[op] ? `((${self(l)}) ${m[op]} (${self(r)}))` : null;
      },
    });
    const render = (ss: Stmt[], depth: number): string[] => {
      const pad = "  ".repeat(depth);
      const out: string[] = [];
      for (const s of ss) {
        switch (s.kind) {
          case "let": out.push(`${pad}set [${s.name} v] to ${s.init ? ex(s.init) : "(0)"}`); break;
          case "assign":
            if (s.target.kind === "name" && s.op === "+=")
              out.push(`${pad}change [${s.target.name} v] by ${ex(s.value)}`);
            else if (s.target.kind === "name" && s.op === "-=")
              out.push(`${pad}change [${s.target.name} v] by ${ex({ kind: "binary", op: "-", left: { kind: "int", value: 0 }, right: s.value })}`);
            else if (s.target.kind === "name" && s.op === "=")
              out.push(`${pad}set [${s.target.name} v] to ${ex(s.value)}`);
            else if (s.target.kind === "name")
              out.push(`${pad}set [${s.target.name} v] to ${ex({ kind: "binary", op: s.op[0]!, left: s.target, right: s.value })}`);
            else once("T2", "scratch/assign-target", "only variable assignment in subset");
            break;
          case "forRange":
            out.push(`${pad}set [${s.name} v] to ${ex(s.from)}`);
            out.push(`${pad}repeat (${ex(s.inclusive
              ? { kind: "binary", op: "+", left: { kind: "binary", op: "-", left: s.to, right: s.from }, right: { kind: "int", value: 1 } }
              : { kind: "binary", op: "-", left: s.to, right: s.from })})`);
            out.push(...render(s.body, depth + 1));
            out.push(`${pad}  change [${s.name} v] by (1)`);
            out.push(`${pad}end`);
            break;
          case "expr":
            if (s.expr.kind === "call" && s.expr.callee.kind === "name" && s.expr.callee.name === "print")
              out.push(`${pad}say ${s.expr.args.map(ex).join(" ")}`);
            else out.push(`${pad}${ex(s.expr)}`);
            break;
          case "return":
            once("T2", "scratch/no-return-value", "Scratch custom blocks cannot report a value");
            out.push(`${pad}// slop T2 return`);
            break;
          case "if":
            out.push(`${pad}if <${ex(s.cond)}> then`);
            out.push(...render(s.then, depth + 1));
            if (s.else) { out.push(`${pad}else`); out.push(...render(s.else, depth + 1)); }
            out.push(`${pad}end`);
            break;
          case "while":
            if (s.cond.kind === "unary" && s.cond.op === "!") {
              out.push(`${pad}repeat until <${ex(s.cond.expr)}>`);
              out.push(...render(s.body, depth + 1));
              out.push(`${pad}end`);
            } else {
              once("T1", "scratch/while", "while bridged to repeat-until-not");
              out.push(`${pad}repeat until <not <${ex(s.cond)}>>`);
              out.push(...render(s.body, depth + 1));
              out.push(`${pad}end`);
            }
            break;
          case "comment": out.push(`${pad}// ${s.text}`); break;
          default:
            once("T2", `scratch/${s.kind}`, `${s.kind} has no block in subset`);
            out.push(`${pad}// slop T2 ${s.kind}`);
        }
      }
      return out;
    };
    const parts: string[] = ["// Scratch textual block listing (not a .sb3 binary)"];
    for (const d of lowered.decls) {
      if (d.kind === "fn" && d.name === "_main")
        parts.push("when green flag clicked", ...render(d.body, 1));
      else if (d.kind === "fn") {
        if (d.body.some((s) => s.kind === "return"))
          once("T2", "scratch/no-return-value", `function ${d.name} returns a value; Scratch custom blocks cannot report`);
        parts.push(`define ${d.name}${d.params.map((p) => ` (${p.name})`).join("")}`,
          ...render(d.body, 1));
      } else if (d.kind === "const")
        parts.push("when green flag clicked", `  set [${d.name} v] to ${ex(d.value)}`);
      else if (d.kind === "comment") parts.push(`// ${d.text}`);
      else if (d.kind === "native") losses.t2(`native/${d.lang}`, "native block cannot leave");
      else once("T2", `scratch/${d.kind}`, `${d.kind} decl has no block in subset`);
    }
    return { code: parts.join("\n") + "\n", losses };
  },
});

export const MEGACOOK2_LANG_B: Record<string, LanguagePreset> = {
  mercury, miranda, moonscript, mumps, nemerle,
  "objective-cpp": objectiveCpp, onyx, pike, "pl-i": plI, raku, ring, rpg,
  scratch, seed7, shen, snobol, supercollider, terra, vala, vale, vba,
  verse, vimscript, whiley, wren, xojo, xtend, yorick, assembly,
};

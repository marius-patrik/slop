// Hardware/IR presets round 2: SpinalHDL, Amaranth, Bluespec, RISC-V asm,
// LLVM IR, MLIR. Same contract: lift -> IR -> emit, width/clocking/concurrency
// T1, handshake/memory/CFG/traps T2 named, never silent.
// See .agents/PRD.md §6.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { definePreset, type Semantics } from "../preset";
import {
  BraceParser, indent, makeExpr, makeOnce, makeStmts, nativeDecl,
  parseExprStr, runScans, scanEmit, splitTop, stripComments, takeBraced,
  topIndex, trim, typeStr, walk, type LiftCfg, type Once,
} from "./megacook-shared";

const SEM = {
  hdl: { intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "manual" },
  asm: { intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "manual" },
} satisfies Record<string, Semantics>;

// ============================================================ SpinalHDL ====
const SPINAL_TYPES: Record<string, Type> = {
  UInt: T.int, SInt: T.int, Bits: T.int, Bool: T.bool, Int: T.int,
  Boolean: T.bool, String: T.string,
};
const SPINAL_CFG: LiftCfg = {
  lang: "spinalhdl", types: SPINAL_TYPES, letKws: ["val", "var"],
  liftCalls: { Mux: "select" },
  primaryHook: (p, once) => {
    // io.<port> -> <port>
    if (p.is("io") && p.peek(1).value === ".") {
      p.next(); p.next();
      once("T1", "spinalhdl/io", "io.<port> lifted as plain name; port direction not in IR");
      return { kind: "name", name: p.ident() };
    }
    return null;
  },
};
function spinalExpr(src: string, losses: Losses, once: Once): Expr {
  let s = src
    .replace(/===/g, "==").replace(/=\/=/g, "!=")
    .replace(/(\w+)\s*##\s*(\w+)/g, (m, a, b) => {
      once("T1", "spinalhdl/concat", "## concatenation bridged to cat() call");
      return `cat(${a}, ${b})`;
    })
    .replace(/\bMux\s*\(/g, "select(");
  // select args order is already (cond, a, b) in Spinal Mux; IR select(a,b,cond)
  const e = parseExprStr(s, SPINAL_CFG, losses);
  const fix = (x: Expr): Expr => {
    if (x.kind === "call" && x.callee.kind === "name" && x.callee.name === "select" && x.args.length === 3)
      return { kind: "call", callee: x.callee,
        args: [fix(x.args[1]!), fix(x.args[2]!), fix(x.args[0]!)] };
    if (x.kind === "binary") return { ...x, left: fix(x.left), right: fix(x.right) };
    if (x.kind === "call") return { ...x, args: x.args.map(fix) };
    if (x.kind === "unary") return { ...x, expr: fix(x.expr) };
    return x;
  };
  return fix(e);
}
function spinalType(src: string, once: Once): Type {
  const t = trim(src);
  const m = t.match(/^(UInt|SInt|Bits|Bool|Vec|HardType)\b/);
  if (m) {
    once("T1", "spinalhdl/hardware-type", `${m[1]} lifted as IR ${m[1] === "Bool" ? "bool" : "int"}; width not in IR`);
    if (m[1] === "Vec") return T.array(T.int);
    return m[1] === "Bool" ? T.bool : T.int;
  }
  return SPINAL_TYPES[t] ?? T.named(t);
}
function spinalStmts(src: string, losses: Losses, once: Once): Stmt[] {
  const out: Stmt[] = [];
  let rest = trim(src);
  while (rest.length) {
    rest = trim(rest.replace(/^;/, ""));
    if (!rest) break;
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^when\s*\(([^)]*)\)\s*\{/))) {
      const [thenSrc, after] = takeBraced(rest.slice(m[0].length - 1));
      let els: Stmt[] | undefined;
      let tail = trim(after);
      // .elsewhen(c) { } / .otherwise { }
      const chain = (s: string): [Stmt[] | undefined, string] => {
        const ew = s.match(/^\.elsewhen\s*\(([^)]*)\)\s*\{/);
        if (ew) {
          const [b, a] = takeBraced(s.slice(ew[0].length - 1));
          const [e, a2] = chain(trim(a));
          return [[{ kind: "if", cond: spinalExpr(ew[1]!, losses, once),
            then: spinalStmts(b, losses, once), else: e }], a2];
        }
        const ow = s.match(/^\.otherwise\s*\{/);
        if (ow) {
          const [b, a] = takeBraced(s.slice(ow[0].length - 1));
          return [spinalStmts(b, losses, once), a];
        }
        return [undefined, s];
      };
      [els, tail] = chain(tail);
      once("T1", "spinalhdl/when", "when/elsewhen/otherwise lifted as if/else; last-connect semantics not in IR");
      out.push({ kind: "if", cond: spinalExpr(m[1]!, losses, once),
        then: spinalStmts(thenSrc, losses, once), else: els });
      rest = tail; continue;
    }
    if ((m = rest.match(/^switch\s*\(([^)]*)\)\s*\{/))) {
      const [inner, after] = takeBraced(rest.slice(m[0].length - 1));
      once("T1", "spinalhdl/switch", "switch/is bridged to if/else chain");
      const scrut = spinalExpr(m[1]!, losses, once);
      const arms: { pat?: string; body: string }[] = [];
      let irest = trim(inner);
      while (irest.length) {
        const am = irest.match(/^is\s*\(([^)]*)\)\s*\{/) ?? irest.match(/^default\s*\{/);
        if (!am) break;
        const [b, a] = takeBraced(irest.slice(am[0].length - 1));
        arms.push({ pat: am[1], body: b });
        irest = trim(a);
      }
      const build = (i: number): Stmt[] => {
        if (i >= arms.length) return [];
        const arm = arms[i]!;
        if (!arm.pat) return spinalStmts(arm.body, losses, once);
        return [{ kind: "if",
          cond: { kind: "binary", op: "==", left: scrut,
            right: spinalExpr(arm.pat, losses, once) },
          then: spinalStmts(arm.body, losses, once), else: build(i + 1) }];
      };
      out.push(...build(0));
      rest = after; continue;
    }
    // one statement: up to newline at depth 0 (Scala semicolon optional)
    let depth = 0, cut = rest.length;
    for (let i = 0; i < rest.length; i++) {
      const c = rest[i]!;
      if ("([{".includes(c)) depth++;
      if (")]}".includes(c)) depth--;
      if (depth === 0 && (c === "\n" || c === ";")) { cut = i; break; }
    }
    const line = trim(rest.slice(0, cut));
    rest = rest.slice(cut + 1);
    if (!line) continue;
    if ((m = line.match(/^(val|var)\s+([A-Za-z_][\w]*)\s*(?::\s*([^=]+?))?\s*=\s*(Reg|RegNext|Wire|cloneOf)?\s*\(?([\s\S]*)$/))) {
      const [, kw, name, typeSrc, ctor, initSrc] = m as unknown as
        [string, string, string, string | undefined, string | undefined, string];
      if (ctor === "Reg" || ctor === "RegNext") {
        once("T1", "spinalhdl/register", `${ctor} lifted as variable; clocking/reset semantics not in IR`);
        const initM = line.match(/\binit\s*\(([^)]*)\)/);
        out.push({ kind: "let", name, mutable: true,
          type: typeSrc ? spinalType(typeSrc, once) : T.int,
          init: initM ? spinalExpr(initM[1]!, losses, once)
            : ctor === "RegNext" ? spinalExpr(initSrc.replace(/\)\s*$/, ""), losses, once)
            : undefined });
        continue;
      }
      if (ctor === "Wire") {
        once("T1", "spinalhdl/wire", "Wire lifted as variable; combinational semantics not in IR");
        out.push({ kind: "let", name, mutable: true,
          type: typeSrc ? spinalType(typeSrc, once) : T.int });
        continue;
      }
      out.push({ kind: "let", name, mutable: kw === "var",
        type: typeSrc ? spinalType(typeSrc, once) : undefined,
        init: spinalExpr(initSrc, losses, once) });
      continue;
    }
    if ((m = line.match(/^(?:io\.)?([A-Za-z_][\w.]*)\s*:=\s*([\s\S]+)$/))) {
      once("T1", "spinalhdl/connect", ":= connect lifted as assignment; last-connect semantics not in IR");
      out.push({ kind: "assign",
        target: spinalExpr(m[1]!, losses, once), op: "=",
        value: spinalExpr(m[2]!, losses, once) });
      continue;
    }
    if ((m = line.match(/^([A-Za-z_][\w.]*)\s*=\s*([\s\S]+)$/)) && !line.includes("==")) {
      out.push({ kind: "assign", target: spinalExpr(m[1]!, losses, once), op: "=",
        value: spinalExpr(m[2]!, losses, once) });
      continue;
    }
    out.push({ kind: "expr", expr: spinalExpr(line, losses, once) });
  }
  return out;
}
function liftSpinal(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const src = stripComments(source, ["//"], [["/*", "*/"]]);
  const decls: Decl[] = [];
  runScans(src, [
    [/\b(Stream|Flow|Fifo|StreamFifo)\b/, "T2", "spinalhdl/handshake", "Stream/Flow/Fifo handshake has no IR equivalent"],
    [/\bBlackBox\b/, "T2", "spinalhdl/blackbox", "BlackBox (external IP) has no IR equivalent"],
    [/\bAnalog\b/, "T2", "spinalhdl/analog", "Analog (inout) port has no IR equivalent"],
    [/\bClockDomain\b/, "T1", "spinalhdl/clock-domain", "ClockDomain dropped; clocking/reset not in IR"],
    [/\bMem\s*\(/, "T2", "spinalhdl/mem", "Mem (synchronous memory) has no IR equivalent"],
    [/\bArea\b/, "T1", "spinalhdl/area", "Area flattened; hierarchy not in IR"],
  ], once);
  let rest = src.replace(/^\s*import\s+[\w.{}, ]+$/gm, (m) => {
    decls.push({ kind: "import", source: trim(m.replace(/^\s*import\s+/, "")) });
    return "";
  });
  rest = rest.replace(/^\s*package\s+[\w.]+$/gm, "");
  while (trim(rest).length) {
    rest = trim(rest);
    let m: RegExpMatchArray | null;
    // case class Point(x: UInt, y: UInt) extends Bundle
    if ((m = rest.match(/^case\s+class\s+([A-Za-z_][\w]*)\s*\(([^)]*)\)\s*(?:extends\s+Bundle)?/))) {
      const fields = splitTop(m[2]!, ",").map((f) => {
        const fm = trim(f).match(/^(?:val\s+)?([A-Za-z_][\w]*)\s*:\s*(.+)$/);
        return fm ? { name: fm[1]!, type: spinalType(fm[2]!, once) } : { name: trim(f) };
      });
      decls.push({ kind: "struct", name: m[1]!, fields, exported: true });
      rest = rest.slice(m[0].length).replace(/^\s*\{[^}]*\}/, "");
      continue;
    }
    // object Color extends SpinalEnum { val Red, Green = newElement() }
    if ((m = rest.match(/^object\s+([A-Za-z_][\w]*)\s+extends\s+SpinalEnum\s*\{/))) {
      const [inner, after] = takeBraced(rest.slice(m[0].length - 1));
      const variants = [...inner.matchAll(/val\s+([\w,\s]+?)\s*=\s*newElement/g)]
        .flatMap((x) => splitTop(x[1]!, ","));
      decls.push({ kind: "enum", name: m[1]!, variants, exported: true });
      rest = after; continue;
    }
    // class Adder extends Component { ... }
    if ((m = rest.match(/^class\s+([A-Za-z_][\w]*)\s*(?:\([^)]*\))?\s+extends\s+Component\s*\{/))) {
      const name = m[1]!;
      const [inner, after] = takeBraced(rest.slice(m[0].length - 1));
      const ioM = inner.match(/val\s+io\s*=\s*new\s+Bundle\s*\{/);
      const params: Param[] = [];
      const outputs: { name: string; type: Type }[] = [];
      let bodySrc = inner;
      if (ioM) {
        const [bundle, afterBundle] = takeBraced(inner.slice(ioM.index! + ioM[0].length - 1));
        for (const line of bundle.split("\n").map(trim).filter(Boolean)) {
          const pm = line.match(/^val\s+([A-Za-z_][\w]*)\s*=\s*(in|out|inout)\s+(.+)$/);
          if (!pm) continue;
          const type = spinalType(pm[3]!, once);
          if (pm[2] === "in") params.push({ name: pm[1]!, type });
          else if (pm[2] === "out") outputs.push({ name: pm[1]!, type });
          else once("T2", "spinalhdl/inout", "inout port has no IR equivalent");
        }
        bodySrc = inner.slice(0, ioM.index) + afterBundle;
      }
      if (outputs.length > 1)
        once("T2", "spinalhdl/multi-output", `Component ${name} has ${outputs.length} outputs; IR fn returns one`);
      once("T1", "spinalhdl/component-as-fn", `Component ${name} lifted as fn; concurrency/clocking not in IR`);
      const body: Stmt[] = [
        ...outputs.map((o): Stmt => ({ kind: "let", name: o.name, type: o.type, mutable: true })),
        ...spinalStmts(bodySrc, losses, once),
      ];
      if (outputs.length >= 1)
        body.push({ kind: "return", value: { kind: "name", name: outputs[0]!.name } });
      decls.push({ kind: "fn", name, params, exported: true,
        ret: outputs.length ? outputs[0]!.type : T.void, body });
      rest = after; continue;
    }
    // def add(a: Int, b: Int): Int = a + b   (host fn)
    if ((m = rest.match(/^def\s+([A-Za-z_][\w]*)\s*\(([^)]*)\)\s*(?::\s*([A-Za-z_][\w]*))?\s*=\s*([^\n]+)/))) {
      const params = splitTop(m[2]!, ",").map((p) => {
        const pm = trim(p).match(/^([A-Za-z_][\w]*)\s*:\s*(.+)$/);
        return pm ? { name: pm[1]!, type: spinalType(pm[2]!, once) } : { name: trim(p) };
      });
      once("T1", "spinalhdl/host-def", "host def lifted as fn; elaboration-time semantics not in IR");
      decls.push({ kind: "fn", name: m[1]!, params, exported: true,
        ret: m[3] ? spinalType(m[3], once) : undefined,
        body: [{ kind: "return", value: spinalExpr(m[4]!, losses, once) }] });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^val\s+([A-Za-z_][\w]*)\s*(?::\s*([^=]+?))?\s*=\s*([^\n;]+)/))) {
      decls.push({ kind: "const", name: m[1]!, exported: true,
        type: m[2] ? spinalType(m[2], once) : undefined,
        value: spinalExpr(m[3]!, losses, once) });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^object\s+([A-Za-z_][\w]*)\s*(?:extends\s+\w+\s*)?\{/))) {
      const [inner, after] = takeBraced(rest.slice(m[0].length - 1));
      once("T1", "spinalhdl/object", `object ${m[1]} flattened`);
      const sub = liftSpinal(inner);
      decls.push(...sub.module.decls); losses.merge(sub.losses);
      rest = after; continue;
    }
    const nl = rest.indexOf("\n");
    const chunk = nl >= 0 ? rest.slice(0, nl) : rest;
    if (trim(chunk)) decls.push(nativeDecl(losses, "spinalhdl", "decl", chunk,
      "unrecognised SpinalHDL declaration (general Scala belongs to the Scala preset)"));
    rest = nl >= 0 ? rest.slice(nl + 1) : "";
  }
  return { module: { decls }, losses };
}
function emitSpinal(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "spinalhdl", string: false, float: false, map: false,
    widthNote: "IR int emitted as UInt(8 bits); width/signedness not in IR" }, losses);
  const hwTy = (t?: Type) => t?.kind === "bool" ? "Bool()" : t?.kind === "array" ? "Vec(UInt(8 bits), 4)"
    : t?.kind === "named" ? t.name : "UInt(8 bits)";
  const expr = makeExpr({
    op: { "==": "===", "!=": "=/=" },
    calls: { select: "Mux" },
  });
  // Mux arg order (cond, a, b): rewrite select(a,b,cond) at emit via wrapper
  const spinalExprEmit = (e: Expr): string => {
    if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "select" && e.args.length === 3)
      return `Mux(${spinalExprEmit(e.args[2]!)}, ${spinalExprEmit(e.args[0]!)}, ${spinalExprEmit(e.args[1]!)})`;
    if (e.kind === "binary")
      return `(${spinalExprEmit(e.left)} ${{ "==": "===", "!=": "=/=" }[e.op] ?? e.op} ${spinalExprEmit(e.right)})`;
    if (e.kind === "call")
      return `${e.callee.kind === "name" ? e.callee.name : spinalExprEmit(e.callee)}(${e.args.map(spinalExprEmit).join(", ")})`;
    return expr(e);
  };
  const stmts = makeStmts({
    expr: spinalExprEmit, type: hwTy, semi: "",
    letDecl: (s, ex) => s.mutable
      ? `val ${s.name} = Reg(${hwTy(s.type)})${s.init ? ` init(${ex(s.init)})` : ""}`
      : `val ${s.name} = ${s.init ? ex(s.init) : "0"}`,
    ifStmt: (cond, then, els) =>
      `when(${cond}) {\n${indent(then)}\n}${els !== undefined ? `.otherwise {\n${indent(els)}\n}` : ""}`,
    whileStmt: (cond, body) => {
      once("T2", "spinalhdl/while", "while has no hardware equivalent (host loop only)");
      return `// slop T2 while ${cond}\n${body}`;
    },
    forRange: (s, body) => {
      once("T1", "spinalhdl/for-generate", "for-range emitted as elaboration-time generate loop");
      return `for (${s.name} <- ${spinalExprEmit(s.from)} until ${spinalExprEmit(s.to)}) {\n${indent(body)}\n}`;
    },
    forEach: (s, body) => {
      once("T1", "spinalhdl/for-generate", "for-each emitted as elaboration-time loop");
      return `for (${s.name} <- ${spinalExprEmit(s.iter)}) {\n${indent(body)}\n}`;
    },
    comment: (t) => `// ${t}`,
    returnKw: "io.__out :=",
  });
  const out: string[] = ["import spinal.core._"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        if (d.source !== "spinal.core._") out.push(`import ${d.source}`); break;
      case "const": out.push(`val ${d.name} = ${spinalExprEmit(d.value)}`); break;
      case "struct":
        out.push(`case class ${d.name}(${d.fields.map((f) => `${f.name}: ${hwTy(f.type)}`).join(", ")}) extends Bundle`);
        break;
      case "enum":
        out.push(`object ${d.name} extends SpinalEnum {\n  val ${d.variants.join(", ")} = newElement()\n}`);
        break;
      case "alias":
        once("T1", "spinalhdl/alias", "alias emitted as type alias");
        out.push(`type ${d.name} = ${hwTy(d.type)}`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "native":
        out.push(d.lang === "spinalhdl" ? d.source : `// slop T2 native ${d.lang}: ${d.source}`); break;
      case "doc": once("T2", "spinalhdl/doc", "doc decl has no SpinalHDL equivalent"); break;
      case "fn": {
        once("T1", "spinalhdl/component-as-fn", "fn emitted as combinational Component; clocking not synthesized");
        const retStmt = d.body.find((s) => s.kind === "return");
        const outputName = retStmt?.kind === "return" && retStmt.value?.kind === "name"
          ? retStmt.value.name : "y";
        const body = d.body.filter((s) =>
          !(s.kind === "let" && s.name === outputName && s.mutable && !s.init) &&
          !(s.kind === "return" && s.value?.kind === "name" && s.value.name === outputName));
        out.push(`class ${d.name} extends Component {`);
        out.push("  val io = new Bundle {");
        for (const p of d.params) out.push(`    val ${p.name} = in ${hwTy(p.type)}`);
        let returnsValue = false;
        walk(d.body, (o) => { if (o.kind === "return" && o.value) returnsValue = true; });
        if ((d.ret && d.ret.kind !== "void") || returnsValue)
          out.push(`    val ${outputName} = out ${hwTy(d.ret)}`);
        out.push("  }");
        // io.<port> for params/output in body
        const ports = new Set([...d.params.map((p) => p.name), outputName]);
        const pcBody = JSON.parse(JSON.stringify(body)) as Stmt[];
        walk(pcBody, (o) => { if (o.kind === "assign" && o.op === "=") o.op = ":="; });
        const rendered = stmts(pcBody).replace(/\b([A-Za-z_][\w]*)\b/g, (m, n) =>
          ports.has(n) ? `io.${n}` : m)
          .replace(new RegExp(`io\\.io\\.`, "g"), "io.");
        out.push(indent(rendered.replace(/io\.__out/g, `io.${outputName}`)));
        out.push("}");
        break;
      }
    }
  }
  return { code: out.join("\n") + "\n", losses };
}
export const spinalhdl = definePreset({
  schema: "slop.preset/1", id: "lang/spinalhdl", name: "SpinalHDL",
  extensions: ["spinalhdl"], semantics: SEM.hdl, lift: liftSpinal, emit: emitSpinal,
});

// ============================================================== Amaranth ====
const AMARANTH_CFG: LiftCfg = {
  lang: "amaranth", types: { int: T.int, bool: T.bool, str: T.string },
  keywords: { True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    None: { kind: "null" } },
  opMap: { and: "&&", or: "||", not: "!" },
};
function amaranthExpr(src: string, losses: Losses, once: Once): Expr {
  let s = src
    .replace(/\bself\.([A-Za-z_][\w]*)/g, "$1")
    .replace(/\bMux\s*\(/g, "select(")
    .replace(/\bConst\s*\(([^,)]+)(?:,[^)]*)?\)/g, (m, v) => {
      once("T1", "amaranth/const", "Const(...) lifted as literal; shape not in IR");
      return v;
    });
  const e = parseExprStr(s, AMARANTH_CFG, losses);
  const fix = (x: Expr): Expr => {
    if (x.kind === "call" && x.callee.kind === "name" && x.callee.name === "select" && x.args.length === 3)
      return { kind: "call", callee: x.callee,
        args: [fix(x.args[1]!), fix(x.args[2]!), fix(x.args[0]!)] };
    if (x.kind === "binary") return { ...x, left: fix(x.left), right: fix(x.right) };
    if (x.kind === "call") return { ...x, args: x.args.map(fix) };
    if (x.kind === "unary") return { ...x, expr: fix(x.expr) };
    if (x.kind === "member" && x.object.kind === "name" && x.object.name === "self")
      return { kind: "name", name: x.name };
    return x;
  };
  return fix(e);
}
function liftAmaranth(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const decls: Decl[] = [];
  runScans(source, [
    [/\b(Memory|FIFO|SyncFIFO|AsyncFIFO)\s*\(/, "T2", "amaranth/memory-fifo", "Memory/FIFO has no IR equivalent"],
    [/\b(Assert|Assume|Cover)\s*\(/, "T2", "amaranth/formal", "Assert/Assume/Cover (formal) is proof, native-only"],
    [/\bClockDomain\s*\(/, "T1", "amaranth/clock-domain", "ClockDomain dropped; clocking not in IR"],
    [/m\.d\.sync/, "T1", "amaranth/sync", "m.d.sync (clocked) lifted as assignment; clock edge not in IR"],
    [/m\.d\.comb/, "T1", "amaranth/comb", "m.d.comb lifted as assignment; combinational semantics not in IR"],
  ], once);
  const lines = source.split("\n");
  let i = 0;
  const indentOf = (l: string) => l.length - l.trimStart().length;
  while (i < lines.length) {
    const line = lines[i]!;
    const t = trim(line);
    if (!t || t.startsWith("#")) { i++; continue; }
    let m: RegExpMatchArray | null;
    if (/^(from|import)\b/.test(t)) {
      decls.push({ kind: "import", source: t.replace(/^(from|import)\s+/, "").split(/\s+import\s+/)[0]! });
      i++; continue;
    }
    if ((m = t.match(/^class\s+([A-Za-z_][\w]*)\s*\(([^)]*)\)\s*:/))) {
      const name = m[1]!, bases = m[2]!;
      // collect class body (indented lines)
      const bodyLines: string[] = [];
      i++;
      while (i < lines.length && (trim(lines[i]!) === "" || indentOf(lines[i]!) > 0)) {
        bodyLines.push(lines[i]!); i++;
      }
      if (/Elaboratable/.test(bases)) {
        decls.push(liftAmaranthClass(name, bodyLines, losses, once));
      } else if (/Struct/.test(bases)) {
        const fields = bodyLines.map(trim)
          .map((l) => l.match(/^([A-Za-z_][\w]*)\s*:\s*(.+)$/)).filter(Boolean)
          .map((fm) => ({ name: fm![1]!,
            type: /bool/.test(fm![2]!) ? T.bool : T.int }));
        once("T1", "amaranth/struct", "data.Struct lifted as struct; layout/shape not in IR");
        decls.push({ kind: "struct", name, fields, exported: true });
      } else if (/Enum/.test(bases)) {
        const variants = bodyLines.map(trim)
          .map((l) => l.match(/^([A-Za-z_][\w]*)\s*=/)).filter(Boolean)
          .map((vm) => vm![1]!);
        decls.push({ kind: "enum", name, variants, exported: true });
      } else {
        decls.push(nativeDecl(losses, "amaranth", "class", `class ${name}(${bases})`,
          "non-Elaboratable class is host Python, not lifted"));
      }
      continue;
    }
    if ((m = t.match(/^def\s+([A-Za-z_][\w]*)\s*\(([^)]*)\)\s*(?:->\s*([\w\[\]]+))?\s*:/))) {
      const name = m[1]!;
      const params = splitTop(m[2]!, ",").map((p) => {
        const pm = trim(p).match(/^([A-Za-z_][\w]*)\s*(?::\s*(.+))?$/);
        return pm ? { name: pm[1]!,
          type: pm[2] ? (AMARANTH_CFG.types[trim(pm[2])] ?? T.named(trim(pm[2]))) : undefined }
          : { name: trim(p) };
      });
      const bodyLines: string[] = [];
      i++;
      while (i < lines.length && (trim(lines[i]!) === "" || indentOf(lines[i]!) > 0)) {
        bodyLines.push(trim(lines[i]!)); i++;
      }
      once("T1", "amaranth/host-def", "host def lifted as fn; elaboration-time semantics not in IR");
      const body: Stmt[] = bodyLines.filter(Boolean).map((l) => {
        const rm = l.match(/^return\s+(.+)$/);
        if (rm) return { kind: "return", value: amaranthExpr(rm[1]!, losses, once) } as Stmt;
        const am = l.match(/^([A-Za-z_][\w]*)\s*=\s*(.+)$/);
        if (am) return { kind: "let", name: am[1]!, mutable: true,
          init: amaranthExpr(am[2]!, losses, once) } as Stmt;
        return { kind: "expr", expr: amaranthExpr(l, losses, once) } as Stmt;
      });
      decls.push({ kind: "fn", name, params, exported: true,
        ret: m[3] ? (AMARANTH_CFG.types[m[3]] ?? T.named(m[3])) : undefined, body });
      continue;
    }
    if ((m = t.match(/^([A-Za-z_][\w]*)\s*=\s*(.+)$/))) {
      decls.push({ kind: "const", name: m[1]!, exported: true,
        value: amaranthExpr(m[2]!, losses, once) });
      i++; continue;
    }
    decls.push(nativeDecl(losses, "amaranth", "decl", t, "unrecognised Amaranth declaration"));
    i++;
  }
  return { module: { decls }, losses };
}
function liftAmaranthClass(name: string, bodyLines: string[],
  losses: Losses, once: Once): Decl {
  const signals = new Map<string, Type>();
  const stmts: Stmt[] = [];
  const assigned = new Set<string>();
  let section = "";
  const parseElab = (lines: string[], start: number, baseIndent: number): [Stmt[], number] => {
    const out: Stmt[] = [];
    let i = start;
    const indentOf = (l: string) => l.length - l.trimStart().length;
    while (i < lines.length) {
      const raw = lines[i]!;
      const t = trim(raw);
      if (!t) { i++; continue; }
      if (indentOf(raw) < baseIndent) break;
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^with\s+m\.(If|Elif)\s*\((.+)\)\s*:/))) {
        const [then, j] = parseElab(lines, i + 1, indentOf(raw) + 1);
        let els: Stmt[] | undefined; let k = j;
        // look ahead for Elif/Else at same indent
        while (k < lines.length && trim(lines[k]!) === "") k++;
        if (k < lines.length && indentOf(lines[k]!) === indentOf(raw) &&
            /^with\s+m\.(Elif|Else)\b/.test(trim(lines[k]!))) {
          const [e, j2] = parseElab(lines, k, indentOf(raw));
          els = e; k = j2;
        }
        out.push({ kind: "if", cond: amaranthExpr(m[2]!, losses, once), then, else: els });
        i = k; continue;
      }
      if (/^with\s+m\.Else\s*\(\)\s*:/.test(t)) {
        const [els, j] = parseElab(lines, i + 1, indentOf(raw) + 1);
        out.push(...els);
        i = j; continue;
      }
      if ((m = t.match(/^with\s+m\.Switch\s*\((.+)\)\s*:/))) {
        once("T1", "amaranth/switch", "m.Switch/m.Case bridged to if/else chain; priority/overlap not in IR");
        const scrut = amaranthExpr(m[1]!, losses, once);
        const switchIndent = indentOf(raw);
        let j = i + 1;
        const arms: { cond?: Expr; body: Stmt[] }[] = [];
        while (j < lines.length) {
          const ct = trim(lines[j]!);
          if (!ct) { j++; continue; }
          if (indentOf(lines[j]!) <= switchIndent) break;
          const caseM = ct.match(/^with\s+m\.Case\s*\((.*)\)\s*:/);
          const defM = /^with\s+m\.Default\s*\(\s*\)\s*:/.test(ct);
          if (!caseM && !defM) {
            once("T2", "amaranth/switch-body", `statement directly in m.Switch not in subset: ${ct}`);
            j++; continue;
          }
          const [body, k] = parseElab(lines, j + 1, indentOf(lines[j]!) + 1);
          const patSrc = caseM ? trim(caseM[1]!) : "";
          if (defM || patSrc === "") {
            arms.push({ body });
          } else if (/["']/.test(patSrc)) {
            once("T2", "amaranth/case-pattern", "bit-pattern m.Case has no IR equivalent");
            arms.push({ cond: { kind: "bool", value: false }, body });
          } else {
            const pats = splitTop(patSrc, ",").map((x) =>
              amaranthExpr(trim(x), losses, once));
            let cond: Expr = { kind: "binary", op: "==", left: scrut, right: pats[0]! };
            for (const pat of pats.slice(1))
              cond = { kind: "binary", op: "||", left: cond,
                right: { kind: "binary", op: "==", left: scrut, right: pat } };
            arms.push({ cond, body });
          }
          j = k;
        }
        // fold arms into if/else chain (last arm first)
        let chain: Stmt[] | undefined;
        for (let a = arms.length - 1; a >= 0; a--) {
          const arm = arms[a]!;
          chain = arm.cond
            ? [{ kind: "if", cond: arm.cond, then: arm.body, else: chain }]
            : arm.body;
        }
        if (chain) out.push(...chain);
        i = j; continue;
      }
      if (/^with\s+m\.(Case|Default)\b/.test(t)) {
        once("T2", "amaranth/case-outside-switch", "m.Case outside m.Switch has no IR equivalent");
        const [, j] = parseElab(lines, i + 1, indentOf(raw) + 1);
        out.push({ kind: "native", source: t, lang: "amaranth" });
        i = j; continue;
      }
      if ((m = t.match(/^m\.d\.(?:comb|sync)\s*\+=\s*(?:self\.)?([A-Za-z_][\w]*)\.eq\((.+)\)$/))) {
        assigned.add(m[1]!);
        out.push({ kind: "assign", target: { kind: "name", name: m[1]! }, op: "=",
          value: amaranthExpr(m[2]!, losses, once) });
        i++; continue;
      }
      if (/^m\s*=\s*Module\(\)/.test(t) || /^return\s+m$/.test(t)) { i++; continue; }
      if ((m = t.match(/^([A-Za-z_][\w]*)\s*=\s*Signal\(([^)]*)\)/))) {
        signals.set(m[1]!, /bool/.test(m[2]!) ? T.bool : T.int);
        out.push({ kind: "let", name: m[1]!, mutable: true, type: T.int });
        i++; continue;
      }
      once("T2", "amaranth/elaborate-stmt", `elaborate statement not in subset: ${t}`);
      out.push({ kind: "native", source: t, lang: "amaranth" });
      i++;
    }
    return [out, i];
  };
  for (let idx = 0; idx < bodyLines.length; idx++) {
    const t = trim(bodyLines[idx]!);
    if (/^def\s+__init__/.test(t)) section = "init";
    else if (/^def\s+elaborate/.test(t)) section = "elaborate";
    else if (/^def\s+/.test(t)) section = "other";
    else if (section === "init") {
      const m = t.match(/^self\.([A-Za-z_][\w]*)\s*=\s*Signal\(([^)]*)\)/);
      if (m) {
        signals.set(m[1]!, /bool/.test(m[2]!) ? T.bool : T.int);
        once("T1", "amaranth/signal", `Signal(${m[2]}) lifted as IR int/bool; width/shape not in IR`);
      } else if (t) {
        once("T2", "amaranth/init-stmt", `__init__ statement not in subset: ${t}`);
      }
    }
  }
  const elabStart = bodyLines.findIndex((l) => /^\s*def\s+elaborate/.test(l));
  if (elabStart >= 0) {
    const [body] = parseElab(bodyLines, elabStart + 1, 1);
    stmts.push(...body);
  }
  const outputs = [...assigned].filter((n) => signals.has(n));
  const params: Param[] = [...signals.entries()]
    .filter(([n]) => !assigned.has(n))
    .map(([n, type]) => ({ name: n, type }));
  if (outputs.length > 1)
    once("T2", "amaranth/multi-output", `Elaboratable ${name} assigns ${outputs.length} signals; IR fn returns one`);
  once("T1", "amaranth/elaboratable-as-fn", `Elaboratable ${name} lifted as fn; concurrency/clocking not in IR`);
  const body: Stmt[] = [
    ...outputs.map((n): Stmt => ({ kind: "let", name: n, type: signals.get(n), mutable: true })),
    ...stmts,
  ];
  if (outputs.length >= 1)
    body.push({ kind: "return", value: { kind: "name", name: outputs[0]! } });
  return { kind: "fn", name, params, exported: true,
    ret: outputs.length ? signals.get(outputs[0]!) : T.void, body };
}
function emitAmaranth(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "amaranth", string: false, float: false, map: false,
    widthNote: "IR int emitted as Signal(8); width/shape not in IR" }, losses);
  // Constructs with no Elaboratable form were emitted as host Python
  // (`print(add(2, 3))` inside elaborate, calling an Elaboratable as a
  // function) — syntactically plausible, semantically fake. Refuse T2.
  const fnNames = new Set(module.decls.filter((d) => d.kind === "fn")
    .map((d) => (d as { name: string }).name));
  walk(module, (o) => {
    const callee = o.callee as Expr | undefined;
    if (o.kind !== "call" || callee?.kind !== "name") return;
    if (callee.name === "print")
      once("T2", "amaranth/print",
        "print has no hardware equivalent in the Elaboratable subset");
    else if (fnNames.has(callee.name))
      once("T2", "amaranth/fn-call",
        `call to ${callee.name}() cannot emit: an Elaboratable is not a ` +
        "callable function (submodule instantiation not in subset)");
  });
  const expr = makeExpr({
    op: { "&&": "&", "||": "|" },
    trueLit: "True", falseLit: "False", nullLit: "None",
  });
  const amExpr = (e: Expr): string => {
    if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "select" && e.args.length === 3)
      return `Mux(${amExpr(e.args[2]!)}, ${amExpr(e.args[0]!)}, ${amExpr(e.args[1]!)})`;
    if (e.kind === "binary")
      return `(${amExpr(e.left)} ${{ "&&": "&", "||": "|" }[e.op] ?? e.op} ${amExpr(e.right)})`;
    if (e.kind === "call")
      return `${e.callee.kind === "name" ? e.callee.name : amExpr(e.callee)}(${e.args.map(amExpr).join(", ")})`;
    return expr(e);
  };
  const out: string[] = ["from amaranth import *"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        if (d.source !== "amaranth") out.push(`import ${d.source}`); break;
      case "const": out.push(`${d.name} = ${amExpr(d.value)}`); break;
      case "struct":
        once("T1", "amaranth/struct", "struct emitted as data.Struct; layout not in IR");
        out.push(`class ${d.name}(data.Struct):`);
        if (!d.fields.length) out.push("    pass");
        for (const f of d.fields)
          out.push(`    ${f.name}: ${f.type?.kind === "bool" ? "unsigned(1)" : "unsigned(8)"}`);
        break;
      case "enum":
        out.push(`class ${d.name}(enum.Enum, shape=unsigned(8)):`);
        if (!d.variants.length) out.push("    pass");
        d.variants.forEach((v, idx) => out.push(`    ${v} = ${idx}`));
        break;
      case "alias":
        once("T1", "amaranth/alias", "alias emitted as assignment");
        out.push(`${d.name} = Signal(8)`); break;
      case "comment": out.push(`# ${d.text}`); break;
      case "native":
        out.push(d.lang === "amaranth" ? d.source : `# slop T2 native ${d.lang}: ${d.source}`); break;
      case "doc": once("T2", "amaranth/doc", "doc decl has no Amaranth equivalent"); break;
      case "fn": {
        once("T1", "amaranth/elaboratable-as-fn", "fn emitted as Elaboratable; clocking not synthesized");
        // Output signal: reuse the returned name only for the lifted
        // Elaboratable shape (a let-local output, not a param — reusing
        // a param made clamp drive its own input `value`). Otherwise a
        // fresh `y` (suffixed on collision).
        const paramNames = new Set(d.params.map((p) => p.name));
        const letNames = new Set<string>();
        walk(d.body, (o) => { if (o.kind === "let") letNames.add(o.name as string); });
        const lastStmt = d.body[d.body.length - 1];
        const returnedLocal = lastStmt?.kind === "return" &&
          lastStmt.value?.kind === "name" && letNames.has(lastStmt.value.name) &&
          !paramNames.has(lastStmt.value.name) ? lastStmt.value.name : null;
        let outputName = returnedLocal ?? "y";
        while (!returnedLocal && (paramNames.has(outputName) || letNames.has(outputName)))
          outputName += "_out";
        const signals = new Set<string>(paramNames);
        let returnCount = 0;
        walk(d.body, (o) => { if (o.kind === "return" && o.value) returnCount++; });
        if ((d.ret && d.ret.kind !== "void") || returnCount) signals.add(outputName);
        for (const n of letNames) signals.add(n);
        // Multiple returns: only the default-first shape is synthesized
        // (final return = default comb assignment, conditional returns
        // in preceding ifs override it — last comb assignment wins).
        // Anything else would silently drop/override a return: T2.
        const defaultFirst = returnCount > 1 && lastStmt?.kind === "return" &&
          !!lastStmt.value && d.body.slice(0, -1).every((s) => s.kind === "if");
        if (returnCount > 1 && !defaultFirst)
          once("T2", "amaranth/multiple-return",
            `${d.name} has ${returnCount} return points; only a final ` +
            "return with conditional returns in preceding ifs synthesizes");
        // Elaboration-time for: range() over a Signal is not elaborable,
        // and accumulating a signal in comb is a combinational loop.
        walk(d.body, (o) => {
          if (o.kind === "forRange") {
            const lit = (e: Expr) => e.kind === "int";
            if (!lit(o.from as Expr) || !lit(o.to as Expr))
              once("T2", "amaranth/for-generate-bound",
                "for-range bound is not an elaboration-time constant " +
                "(range() over a Signal does not elaborate)");
            let accumulates = false;
            walk(o.body, (b) => {
              const target = b.target as Expr | undefined;
              if (b.kind === "assign" && target?.kind === "name" &&
                  signals.has(target.name)) accumulates = true;
            });
            if (accumulates)
              once("T2", "amaranth/for-accumulate",
                "for-range body assigns a signal each iteration; comb " +
                "accumulation is a combinational loop, not hardware");
          }
          const iter = o.iter as Expr | undefined;
          if (o.kind === "forEach" && iter?.kind === "name" &&
              signals.has(iter.name))
            once("T2", "amaranth/for-each",
              "for-each over a signal has no hardware equivalent in subset");
        });
        out.push(`class ${d.name}(Elaboratable):`);
        out.push("    def __init__(self):");
        if (!signals.size) out.push("        pass");
        for (const s of signals) out.push(`        self.${s} = Signal(8)`);
        out.push("    def elaborate(self, platform):");
        out.push("        m = Module()");
        let body = d.body.filter((s) =>
          !(s.kind === "let" && s.name === outputName && s.mutable && !s.init) &&
          !(returnedLocal && s.kind === "return" &&
            s.value?.kind === "name" && s.value.name === outputName));
        if (defaultFirst) body = [body[body.length - 1]!, ...body.slice(0, -1)];
        const sigExpr = (e: Expr) => amExpr(e).replace(/\b([a-z_][\w]*)\b/g,
          (mm, n) => signals.has(n) ? `self.${n}` : mm);
        const stmts = makeStmts({
          expr: sigExpr,
          type: () => "Signal(8)", semi: "",
          letDecl: (s, ex) => s.init
            ? `m.d.comb += self.${s.name}.eq(${ex(s.init)})` : `# signal ${s.name}`,
          ifStmt: (cond, then, els) =>
            `with m.If(${cond}):\n${indent(then)}${els !== undefined ? `\nwith m.Else():\n${indent(els)}` : ""}`,
          whileStmt: (cond, body) => {
            once("T2", "amaranth/while", "while has no hardware equivalent (host loop only)");
            return `# slop T2 while ${cond}\n${body}`;
          },
          forRange: (s, body) => {
            once("T1", "amaranth/for-generate", "for-range emitted as elaboration-time loop");
            return `for ${s.name} in range(${sigExpr(s.from)}, ${sigExpr(s.to)}):\n${indent(body)}`;
          },
          forEach: (s, body) => `for ${s.name} in ${sigExpr(s.iter)}:\n${indent(body)}`,
          comment: (t) => `# ${t}`,
          returnKw: `m.d.comb += self.${outputName}.eq`,
        });
        // assign stmts render as `self.y = expr` / `self.y += expr`;
        // rewrite both to .eq form (Signal += is not a comb assignment)
        const rendered = stmts(body).split("\n").map((l) => {
          const m = l.match(/^(\s*)(self\.[\w]+) = (.+)$/);
          if (m) return `${m[1]}m.d.comb += ${m[2]}.eq(${m[3]})`;
          const c = l.match(/^(\s*)(self\.[\w]+) (\+=|-=|\*=) (.+)$/);
          if (c) return `${c[1]}m.d.comb += ${c[2]}.eq(${c[2]} ${c[3]![0]} ${c[4]})`;
          const r = l.match(/^(\s*)m\.d\.comb \+= (self\.[\w]+)\.eq (.+)$/);
          return r ? `${r[1]}m.d.comb += ${r[2]}.eq(${r[3]})` : l;
        }).join("\n");
        out.push(rendered.split("\n").map((l) => l ? "        " + l : l).join("\n"));
        out.push("        return m");
        break;
      }
    }
  }
  return { code: out.join("\n") + "\n", losses };
}
export const amaranth = definePreset({
  schema: "slop.preset/1", id: "lang/amaranth", name: "Amaranth HDL",
  extensions: ["amaranth"], semantics: SEM.hdl, lift: liftAmaranth, emit: emitAmaranth,
});

// ============================================================== Bluespec ====
const BSV_TYPES: Record<string, Type> = {
  Bool: T.bool, String: T.string, Integer: T.int, Int: T.int, UInt: T.int,
  Bit: T.int, Action: T.void,
};
function bsvType(src: string, once: Once): Type {
  const t = trim(src);
  const m = t.match(/^([A-Za-z_][\w]*)\s*#\((.*)\)$/s);
  if (m) {
    const [, name, inner] = m as unknown as [string, string, string];
    if (["Bit", "UInt", "Int"].includes(name)) {
      once("T1", "bluespec/width", `${name}#(${inner}) lifted as IR int; width not in IR`);
      return T.int;
    }
    if (name === "Reg" || name === "Wire") {
      once("T1", "bluespec/reg-wire-type", `${name}#(...) lifted as inner type; clocking not in IR`);
      return bsvType(inner, once);
    }
    if (name === "Maybe") return T.option(bsvType(inner, once));
    if (name === "Vector") {
      const parts = splitTop(inner, ",");
      return T.array(bsvType(parts[parts.length - 1]!, once));
    }
    if (name === "ActionValue") return bsvType(inner, once);
    return T.named(name, splitTop(inner, ",").map((a) =>
      /^\d+$/.test(trim(a)) ? T.int : bsvType(a, once)));
  }
  return BSV_TYPES[t] ?? T.named(t);
}
const BSV_CFG: LiftCfg = {
  lang: "bluespec", types: BSV_TYPES, typeFirst: true, letKws: ["let"],
  liftCalls: { $display: "print" },
};
function bsvBody(src: string, losses: Losses, once: Once): Stmt[] {
  // begin/end -> braces; <= nonblocking at stmt start -> assign
  let s = src
    .replace(/\bbegin\b/g, "{").replace(/\bend\b/g, "}")
    .replace(/^(\s*[A-Za-z_][\w]*)\s*<=/gm, (m, lhs) => {
      once("T1", "bluespec/nonblocking", "<= nonblocking assign lifted as assignment; delta semantics not in IR");
      return `${lhs} =`;
    })
    .replace(/\$display/g, "print");
  // Reg#(T) x <- mkReg(init); / Wire#(T) x <- mkWire;
  s = s.replace(/(Reg|Wire)#\([^)]*\)\s+([A-Za-z_][\w]*)\s*<-\s*mk(?:Reg|Wire)\s*(?:\(([^)]*)\))?\s*;/g,
    (m, ctor, name, init) => {
      once("T1", "bluespec/register", `${ctor} lifted as variable; clocking/reset not in IR`);
      return `let ${name} = ${init ?? "0"};`;
    });
  const bp = new BraceParser(s, BSV_CFG, losses);
  return bp.stmts();
}
function liftBluespec(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const src = stripComments(source, ["//"], [["/*", "*/"]]);
  const decls: Decl[] = [];
  runScans(src, [
    [/\b(mkFIFO|mkSizedFIFO|mkBRAM|mkRegFile)\b/, "T2", "bluespec/fifo-memory", "FIFO/BRAM/RegFile has no IR equivalent"],
    [/\$finish\b/, "T2", "bluespec/finish", "$finish (simulation end) has no IR equivalent"],
    [/\btypeclass\b|\binstance\b/, "T2", "bluespec/typeclass", "typeclass/instance has no IR equivalent"],
    [/\bprovisos\b/, "T2", "bluespec/provisos", "provisos (type constraints) have no IR equivalent"],
    [/\bmkReg\b/, "T1", "bluespec/register", "mkReg lifted as variable; clocking/reset not in IR"],
  ], once);
  const fns = new Map<string, Extract<Decl, { kind: "fn" }>>();
  const order: string[] = [];
  const addFn = (fn: Extract<Decl, { kind: "fn" }>, hasBody: boolean) => {
    const prev = fns.get(fn.name);
    if (!prev) { fns.set(fn.name, fn); order.push(fn.name); }
    else if (hasBody && prev.body.length === 0) fns.set(fn.name, fn);
    else if (hasBody) {
      once("T1", "bluespec/interface-module-merge",
        `interface + module method ${fn.name} merged; scheduling/atomicity not in IR`);
      fns.set(fn.name, fn);
    }
  };
  let rest = src;
  while (trim(rest).length) {
    rest = trim(rest);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^package\s+([A-Za-z_][\w]*)\s*;/))) {
      once("T1", "bluespec/package", "package wrapper dropped");
      rest = rest.slice(m[0].length); continue;
    }
    if (/^endpackage\b/.test(rest)) { rest = rest.replace(/^endpackage\s*:?\s*\w*\s*/, ""); continue; }
    if ((m = rest.match(/^import\s+([\w:]+)\s*;/))) {
      decls.push({ kind: "import", source: m[1]! });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^typedef\s+struct\s*\{([^}]*)\}\s*([A-Za-z_][\w]*)\s*(?:deriving\s*\([^)]*\))?\s*;/))) {
      const fields = splitTop(m[1]!, ";").map((f) => {
        const fm = trim(f).match(/^([\w#()\s]+?)\s+([A-Za-z_][\w]*)$/);
        return fm ? { name: fm[2]!, type: bsvType(fm[1]!, once) } : { name: trim(f) };
      });
      decls.push({ kind: "struct", name: m[2]!, fields, exported: true });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^typedef\s+enum\s*\{([^}]*)\}\s*([A-Za-z_][\w]*)\s*(?:deriving\s*\([^)]*\))?\s*;/))) {
      decls.push({ kind: "enum", name: m[2]!, exported: true,
        variants: splitTop(m[1]!, ",").map((v) => trim(v.split("=")[0]!)) });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^typedef\s+([\w#()\s]+?)\s+([A-Za-z_][\w]*)\s*;/))) {
      decls.push({ kind: "alias", name: m[2]!, type: bsvType(m[1]!, once) });
      rest = rest.slice(m[0].length); continue;
    }
    // interface Name; method ...; endinterface
    if ((m = rest.match(/^interface\s+([A-Za-z_][\w]*)\s*;/))) {
      const endIdx = rest.search(/\bendinterface\b/);
      const inner = endIdx >= 0 ? rest.slice(m[0].length, endIdx) : "";
      once("T1", "bluespec/interface", `interface ${m[1]} methods lifted as fn declarations; scheduling not in IR`);
      for (const mm of inner.matchAll(/method\s+([\w#()\s]+?)\s+([A-Za-z_][\w]*)\s*\(((?:[^()]|\([^()]*\))*)\)\s*;/g)) {
        addFn({ kind: "fn", name: mm[2]!, exported: true,
          params: bsvParams(mm[3]!, once), ret: bsvType(mm[1]!, once), body: [] }, false);
      }
      rest = endIdx >= 0 ? rest.slice(endIdx).replace(/^endinterface\s*:?\s*\w*\s*/, "") : "";
      continue;
    }
    // module mkName(Iface); ... endmodule
    if ((m = rest.match(/^module\s+([A-Za-z_][\w]*)\s*(?:\([^)]*\))?\s*;/))) {
      const endIdx = rest.search(/\bendmodule\b/);
      const inner = endIdx >= 0 ? rest.slice(m[0].length, endIdx) : rest.slice(m[0].length);
      once("T1", "bluespec/module", `module ${m[1]} flattened; concurrency/scheduling not in IR`);
      decls.push(...liftBluespecModule(inner, losses, once, addFn));
      rest = endIdx >= 0 ? rest.slice(endIdx).replace(/^endmodule\s*:?\s*\w*\s*/, "") : "";
      continue;
    }
    // function Ret name(params); body endfunction
    if ((m = rest.match(/^function\s+([\w#()\s]+?)\s+([A-Za-z_][\w]*)\s*\(((?:[^()]|\([^()]*\))*)\)\s*;/))) {
      const endIdx = rest.search(/\bendfunction\b/);
      const inner = endIdx >= 0 ? rest.slice(m[0].length, endIdx) : "";
      addFn({ kind: "fn", name: m[2]!, exported: true,
        params: bsvParams(m[3]!, once), ret: bsvType(m[1]!, once),
        body: bsvBody(inner, losses, once) }, true);
      rest = endIdx >= 0 ? rest.slice(endIdx).replace(/^endfunction\s*:?\s*\w*\s*/, "") : "";
      continue;
    }
    // top-level const: Bit#(8) answer = 42;
    if ((m = rest.match(/^([\w#()]+)\s+([A-Za-z_][\w]*)\s*=\s*([^;]+);/))) {
      decls.push({ kind: "const", name: m[2]!, exported: true,
        type: bsvType(m[1]!, once), value: parseExprStr(m[3]!, BSV_CFG, losses) });
      rest = rest.slice(m[0].length); continue;
    }
    const semi = topIndex(rest, ";");
    const chunk = semi >= 0 ? rest.slice(0, semi + 1) : rest;
    if (trim(chunk)) decls.push(nativeDecl(losses, "bluespec", "decl", chunk,
      "unrecognised Bluespec declaration"));
    rest = semi >= 0 ? rest.slice(semi + 1) : "";
  }
  for (const name of order) {
    const fn = fns.get(name)!;
    if (fn.body.length === 0)
      losses.t2("bluespec/interface-only", `method ${name} declared in interface without module body`);
    decls.push(fn);
  }
  return { module: { decls }, losses };
}
function bsvParams(src: string, once: Once): Param[] {
  if (!trim(src)) return [];
  return splitTop(src, ",").map((p) => {
    const pm = trim(p).match(/^([\w#()\s]+?)\s+([A-Za-z_][\w]*)$/);
    return pm ? { name: pm[2]!, type: bsvType(pm[1]!, once) } : { name: trim(p) };
  });
}
function liftBluespecModule(inner: string, losses: Losses, once: Once,
  addFn: (fn: Extract<Decl, { kind: "fn" }>, hasBody: boolean) => void): Decl[] {
  const decls: Decl[] = [];
  let rest = inner;
  // module-level Reg/Wire declarations become lets prepended to first method?
  // They are state: lift as const-like lets in a synthetic decl is wrong;
  // attach as mutable lets at the start of every method/rule body is also
  // wrong. Honest subset: state decls are T1 and become module consts
  // holding the reset value; methods assign them as ordinary names.
  const stateLets: Stmt[] = [];
  rest = rest.replace(/(Reg|Wire)#\(([^)]*)\)\s+([A-Za-z_][\w]*)\s*<-\s*mk(?:Reg|Wire)\s*(?:\(([^)]*)\))?\s*;/g,
    (m, ctor, ty, name, init) => {
      stateLets.push({ kind: "let", name, mutable: true, type: bsvType(ty, once),
        init: init ? parseExprStr(init, BSV_CFG, losses) : { kind: "int", value: 0 } });
      return "";
    });
  while (trim(rest).length) {
    rest = trim(rest);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^rule\s+([A-Za-z_][\w]*)\s*(?:\(([^)]*)\))?\s*;/))) {
      const endIdx = rest.search(/\bendrule\b/);
      const bodySrc = endIdx >= 0 ? rest.slice(m[0].length, endIdx) : "";
      once("T1", "bluespec/rule", `rule ${m[1]} lifted as fn; atomicity/scheduling not in IR`);
      let body = [...stateLets, ...bsvBody(bodySrc, losses, once)];
      if (m[2]) {
        once("T1", "bluespec/rule-guard", "rule guard lifted as if condition; implicit conditions not in IR");
        body = [{ kind: "if", cond: parseExprStr(m[2], BSV_CFG, losses), then: body }];
      }
      addFn({ kind: "fn", name: m[1]!, params: [], ret: T.void, exported: true, body }, true);
      rest = endIdx >= 0 ? rest.slice(endIdx).replace(/^endrule\s*:?\s*\w*\s*/, "") : "";
      continue;
    }
    if ((m = rest.match(/^method\s+([\w#()\s]+?)\s+([A-Za-z_][\w]*)\s*\(((?:[^()]|\([^()]*\))*)\)\s*;/))) {
      const endIdx = rest.search(/\bendmethod\b/);
      const bodySrc = endIdx >= 0 ? rest.slice(m[0].length, endIdx) : "";
      addFn({ kind: "fn", name: m[2]!, exported: true,
        params: bsvParams(m[3]!, once), ret: bsvType(m[1]!, once),
        body: [...stateLets, ...bsvBody(bodySrc, losses, once)] }, true);
      rest = endIdx >= 0 ? rest.slice(endIdx).replace(/^endmethod\s*:?\s*\w*\s*/, "") : "";
      continue;
    }
    const semi = topIndex(rest, ";");
    const chunk = semi >= 0 ? rest.slice(0, semi + 1) : rest;
    if (trim(chunk)) decls.push(nativeDecl(losses, "bluespec", "module-stmt", chunk,
      "unrecognised Bluespec module statement"));
    rest = semi >= 0 ? rest.slice(semi + 1) : "";
  }
  return decls;
}
function emitBluespec(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "bluespec", string: true, float: false, map: false,
    widthNote: "IR int emitted as Bit#(8); width/signedness not in IR" }, losses);
  const ty = (t?: Type) => typeStr(t, {
    int: "Bit#(8)", float: "Bit#(8)", bool: "Bool", void: "Action",
    string: "String", any: "Bit#(8)",
    arrayOf: (of) => `Vector#(4, ${of})`, optionOf: (of) => `Maybe#(${of})`,
    mapOf: (k, v) => `Map_${k}_${v}`,
  });
  const expr = makeExpr({ calls: { print: "$display" } });
  const stmts = makeStmts({
    expr, type: ty, semi: ";",
    letDecl: (s, ex) => `${ty(s.type)} ${s.name}${s.init ? ` = ${ex(s.init)}` : ""};`,
    ifStmt: (cond, then, els) =>
      `if (${cond}) begin\n${indent(then)}\nend${els !== undefined ? ` else begin\n${indent(els)}\nend` : ""}`,
    whileStmt: (cond, body) => `while (${cond}) begin\n${indent(body)}\nend`,
    forRange: (s, body) =>
      `for (Integer ${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name} = ${s.name} + 1) begin\n${indent(body)}\nend`,
    forEach: (s, body) => {
      once("T2", "bluespec/for-each", "for-each has no Bluespec form in this subset");
      return `// slop T2 for ${s.name}\n${body}`;
    },
    comment: (t) => `// ${t}`,
  });
  const out: string[] = ["package Slop;"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`import ${d.source};`); break;
      case "const":
        out.push(`${ty(d.type)} ${d.name} = ${expr(d.value)};`); break;
      case "struct":
        out.push(`typedef struct {\n${indent(d.fields.map((f) =>
          `${ty(f.type)} ${f.name};`).join("\n"))}\n} ${d.name} deriving (Bits, Eq);`);
        break;
      case "enum":
        out.push(`typedef enum { ${d.variants.join(", ")} } ${d.name} deriving (Bits, Eq);`);
        break;
      case "alias":
        out.push(`typedef ${ty(d.type)} ${d.name};`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "native":
        out.push(d.lang === "bluespec" ? d.source : `// slop T2 native ${d.lang}: ${d.source}`);
        break;
      case "doc": once("T2", "bluespec/doc", "doc decl has no Bluespec equivalent"); break;
      case "fn": {
        out.push(`function ${ty(d.ret)} ${d.name}(${d.params.map((p) =>
          `${ty(p.type)} ${p.name}`).join(", ")});`);
        out.push(indent(stmts(d.body)));
        out.push("endfunction");
        break;
      }
    }
  }
  out.push("endpackage");
  return { code: out.join("\n") + "\n", losses };
}
export const bluespec = definePreset({
  schema: "slop.preset/1", id: "lang/bluespec", name: "Bluespec",
  extensions: ["bsv"], semantics: SEM.hdl, lift: liftBluespec, emit: emitBluespec,
});

// =============================================================== RISC-V ====
const RV_ABI = ["zero", "ra", "sp", "gp", "tp", "t0", "t1", "t2", "s0", "s1",
  "a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7", "s2", "s3", "s4", "s5",
  "s6", "s7", "s8", "s9", "s10", "s11", "t3", "t4", "t5", "t6"];
const RV_REGS = new Set(RV_ABI);
type RvInstr =
  | { kind: "label"; name: string }
  | { kind: "mov"; dst: string; src: Expr }
  | { kind: "bin"; op: string; dst: string; a: Expr; b: Expr }
  | { kind: "jcc"; cond: Expr; target: string }
  | { kind: "jmp"; target: string }
  | { kind: "call"; callee: string }
  | { kind: "ret" }
  | { kind: "native"; raw: string };
function liftRiscv(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const decls: Decl[] = [];
  type FnAcc = { name: string; instrs: RvInstr[] };
  const fns: FnAcc[] = [];
  let cur: FnAcc | null = null;
  const reg = (s: string): string | null => {
    const v = trim(s).toLowerCase();
    if (RV_REGS.has(v)) return v;
    const m = v.match(/^x(\d+)$/);
    if (m && RV_ABI[parseInt(m[1]!)]) {
      once("T1", "riscv/register-name", `x${m[1]} lifted as ABI name ${RV_ABI[parseInt(m[1]!)]}`);
      return RV_ABI[parseInt(m[1]!)]!;
    }
    if (v === "fp") return "s0";
    return null;
  };
  const operand = (s: string): Expr => {
    const v = trim(s);
    const r = reg(v);
    if (r) return r === "zero" ? { kind: "int", value: 0 } : { kind: "name", name: r };
    if (/^-?(0x[0-9a-fA-F]+|\d+)$/.test(v)) return { kind: "int", value: parseInt(v) };
    once("T1", "riscv/symbol", `symbol ${v} lifted as name`);
    return { kind: "name", name: v };
  };
  const jumpTargets = new Set<string>();
  for (const m of source.matchAll(/\b(?:j|jal|beq|bne|blt|bge|bltu|bgeu|beqz|bnez|blez|bgez|bltz|bgtz)\b[^#\n]*?,\s*([A-Za-z_.$][\w.$]*)\s*(?:#|$)/gm))
    jumpTargets.add(m[1]!);
  for (const m of source.matchAll(/^\s*(?:j|jal)\s+([A-Za-z_.$][\w.$]*)/gm))
    jumpTargets.add(m[1]!);
  const push = (i: RvInstr) => { if (cur) cur.instrs.push(i); };
  const native = (raw: string, construct: string, msg: string) => {
    once("T2", construct, msg);
    push({ kind: "native", raw });
  };
  for (let rawLine of source.split("\n")) {
    let line = trim(rawLine.replace(/#.*$/, "").replace(/\/\/.*$/, ""));
    if (!line) continue;
    for (;;) {
      const lm = line.match(/^([A-Za-z_.$][\w.$]*):\s*(.*)$/);
      if (!lm) break;
      const name = lm[1]!;
      line = trim(lm[2]!);
      const isLocal = name.startsWith(".") || jumpTargets.has(name);
      if (!isLocal) { cur = { name, instrs: [] }; fns.push(cur); }
      else {
        if (!cur) { cur = { name: "_main", instrs: [] }; fns.push(cur); }
        push({ kind: "label", name });
      }
      if (!line) break;
    }
    if (!line) continue;
    if (line.startsWith(".")) {
      const dir = line.split(/\s/)[0]!;
      if ([".text", ".globl", ".global", ".type", ".size", ".align", ".p2align",
        ".section", ".file", ".option", ".attribute"].includes(dir)) {
        once("T1", "riscv/directive", "assembler directive dropped"); continue;
      }
      const equ = line.match(/^\.(?:equ|set)\s+([A-Za-z_][\w]*)\s*,\s*(-?\d+|0x[0-9a-fA-F]+)$/);
      if (equ) {
        decls.push({ kind: "const", name: equ[1]!, type: T.int, exported: true,
          value: { kind: "int", value: parseInt(equ[2]!) } });
        continue;
      }
      once("T2", "riscv/data-directive", `${dir} data/directive not lifted`);
      decls.push({ kind: "native", source: line, lang: "riscv" });
      continue;
    }
    if (!cur) { cur = { name: "_main", instrs: [] }; fns.push(cur); }
    const sp = line.search(/\s/);
    const mn = (sp < 0 ? line : line.slice(0, sp)).toLowerCase();
    const ops = sp < 0 ? [] : splitTop(line.slice(sp + 1), ",");
    const dst = ops[0] ? reg(ops[0]) : null;
    const BIN: Record<string, string> = {
      add: "+", sub: "-", mul: "*", div: "/", rem: "%", and: "&", or: "|",
      xor: "^", sll: "<<", srl: ">>", sra: ">>",
      addi: "+", andi: "&", ori: "|", xori: "^", slli: "<<", srli: ">>", srai: ">>",
      addw: "+", subw: "-", mulw: "*", divw: "/", remw: "%", addiw: "+",
    };
    if (mn === "nop") continue;
    if (mn === "ret") { push({ kind: "ret" }); continue; }
    if (mn === "mv" && dst) { push({ kind: "mov", dst, src: operand(ops[1]!) }); continue; }
    if (mn === "li" && dst) { push({ kind: "mov", dst, src: operand(ops[1]!) }); continue; }
    if (mn === "la" && dst) {
      once("T1", "riscv/la-symbol", "la of symbol lifted as name (address)");
      push({ kind: "mov", dst, src: { kind: "name", name: trim(ops[1]!) } }); continue;
    }
    if (mn === "lui" && dst) {
      const v = parseInt(ops[1]!);
      once("T1", "riscv/lui", "lui lifted as shifted constant");
      push({ kind: "mov", dst, src: { kind: "int", value: v << 12 } }); continue;
    }
    if (mn in BIN && dst) {
      if (mn.endsWith("w")) once("T1", "riscv/word-op", `${mn} (32-bit word op) lifted as 64-bit op`);
      if (mn === "srl" || mn === "srli")
        once("T1", "riscv/logical-shift", "logical shift right lifted as >> (arithmetic)");
      if (dst === "sp") { once("T1", "riscv/frame", "stack adjustment dropped"); continue; }
      push({ kind: "bin", op: BIN[mn]!, dst, a: operand(ops[1]!), b: operand(ops[2]!) });
      continue;
    }
    if ((mn === "divu" || mn === "remu" || mn === "sltu" || mn === "sltiu") && dst) {
      once("T1", "riscv/unsigned-op", `${mn} lifted as signed operation`);
      const op = mn.startsWith("div") ? "/" : mn.startsWith("rem") ? "%" : "<";
      if (op === "<") {
        push({ kind: "mov", dst, src: { kind: "binary", op: "<",
          left: operand(ops[1]!), right: operand(ops[2]!) } });
      } else push({ kind: "bin", op, dst, a: operand(ops[1]!), b: operand(ops[2]!) });
      continue;
    }
    if ((mn === "slt" || mn === "slti") && dst) {
      push({ kind: "mov", dst, src: { kind: "binary", op: "<",
        left: operand(ops[1]!), right: operand(ops[2]!) } });
      continue;
    }
    if ((mn === "neg" || mn === "not" || mn === "seqz" || mn === "snez") && dst) {
      const src = operand(ops[1]!);
      push({ kind: "mov", dst, src: mn === "neg" ? { kind: "unary", op: "-", expr: src }
        : mn === "not" ? { kind: "unary", op: "~", expr: src }
        : { kind: "binary", op: mn === "seqz" ? "==" : "!=", left: src,
            right: { kind: "int", value: 0 } } });
      continue;
    }
    const BR: Record<string, string> = { beq: "==", bne: "!=", blt: "<", bge: ">=",
      ble: "<=", bgt: ">" };
    if (mn in BR) {
      push({ kind: "jcc", target: trim(ops[2]!),
        cond: { kind: "binary", op: BR[mn]!, left: operand(ops[0]!), right: operand(ops[1]!) } });
      continue;
    }
    if (mn === "bltu" || mn === "bgeu") {
      once("T1", "riscv/unsigned-branch", `${mn} lifted as signed branch`);
      push({ kind: "jcc", target: trim(ops[2]!),
        cond: { kind: "binary", op: mn === "bltu" ? "<" : ">=",
          left: operand(ops[0]!), right: operand(ops[1]!) } });
      continue;
    }
    const BRZ: Record<string, string> = { beqz: "==", bnez: "!=", blez: "<=",
      bgez: ">=", bltz: "<", bgtz: ">" };
    if (mn in BRZ) {
      push({ kind: "jcc", target: trim(ops[1]!),
        cond: { kind: "binary", op: BRZ[mn]!, left: operand(ops[0]!),
          right: { kind: "int", value: 0 } } });
      continue;
    }
    if (mn === "j") { push({ kind: "jmp", target: trim(ops[0]!) }); continue; }
    if (mn === "jal") {
      const target = trim(ops[ops.length - 1]!);
      if (ops.length === 1 || dst === "ra") push({ kind: "call", callee: target });
      else if (dst === "zero") push({ kind: "jmp", target });
      else native(line, "riscv/jal-link", "jal with link register other than ra not lifted");
      continue;
    }
    if (mn === "call") { push({ kind: "call", callee: trim(ops[0]!) }); continue; }
    if (mn === "jalr") {
      if ((ops[1] && reg(ops[1]) === "ra") || (dst === "zero" && ops[0] && reg(ops[0]) === "ra"))
        push({ kind: "ret" });
      else native(line, "riscv/indirect-jump", "jalr indirect jump/call has no IR equivalent");
      continue;
    }
    if (/^(lw|ld|sw|sd|lb|lbu|lh|lhu|sb|sh|flw|fld|fsw|fsd)$/.test(mn)) {
      const mem = ops.slice(1).join(",");
      const slot = mem.match(/^(-?\d+)\((sp|s0)\)$/) ??
        (ops[0] && /^sd$/.test(mn) ? null : null);
      const storeSlot = mn.startsWith("s") ? trim(ops[1] ?? "").match(/^(-?\d+)\((sp|s0)\)$/) : null;
      if (mn.startsWith("l") && dst && slot) {
        once("T1", "riscv/stack-slot", "stack slot lifted as local variable");
        push({ kind: "mov", dst, src: { kind: "name", name: `slot${Math.abs(parseInt(slot[1]!))}` } });
        continue;
      }
      if (mn.startsWith("s") && storeSlot && dst) {
        once("T1", "riscv/stack-slot", "stack slot lifted as local variable");
        push({ kind: "mov", dst: `slot${Math.abs(parseInt(storeSlot[1]!))}`,
          src: { kind: "name", name: dst } });
        continue;
      }
      native(line, "riscv/memory-operand", "load/store through pointer has no IR equivalent");
      continue;
    }
    if (mn === "ecall" || mn === "ebreak") {
      native(line, "riscv/trap", `${mn} (kernel/trap entry) has no IR equivalent`); continue;
    }
    if (/^csr/.test(mn)) { native(line, "riscv/csr", "CSR access has no IR equivalent"); continue; }
    if (/^f(add|sub|mul|div|mv|sqrt|cvt|eq|lt|le)/.test(mn) || /\bf[0-9]+\b/.test(line)) {
      native(line, "riscv/float", "floating-point instruction not in IR subset"); continue;
    }
    if (/^amo|^lr\.|^sc\./.test(mn)) {
      native(line, "riscv/atomic", "atomic instruction has no IR equivalent"); continue;
    }
    if (mn === "fence" || mn.startsWith("fence.")) {
      native(line, "riscv/fence", "fence (memory ordering) has no IR equivalent"); continue;
    }
    if (mn === "auipc") { native(line, "riscv/auipc", "auipc PC-relative address not lifted"); continue; }
    native(line, "riscv/instruction", `instruction ${mn} not in lifted subset`);
  }
  for (const f of fns) decls.push(structureRiscv(f.name, f.instrs, once));
  return { module: { decls }, losses };
}
const negateCond = (e: Expr): Expr => {
  if (e.kind === "binary") {
    const neg: Record<string, string> = { "==": "!=", "!=": "==", "<": ">=",
      ">=": "<", "<=": ">", ">": "<=" };
    if (neg[e.op]) return { ...e, op: neg[e.op]! };
  }
  return { kind: "unary", op: "!", expr: e };
};
function structureRiscv(name: string, instrs: RvInstr[], once: Once): Decl {
  const labelPos = new Map<string, number>();
  instrs.forEach((ins, i) => { if (ins.kind === "label") labelPos.set(ins.name, i); });
  const reads = (ins: RvInstr): string[] => {
    const out: string[] = [];
    const collect = (e: Expr) => walk(e, (o) => {
      if (o.kind === "name") out.push(o.name as string);
    });
    if (ins.kind === "mov") collect(ins.src);
    if (ins.kind === "bin") { collect(ins.a); collect(ins.b); }
    if (ins.kind === "jcc") collect(ins.cond);
    return out;
  };
  const writes = (ins: RvInstr): string | null =>
    ins.kind === "mov" || ins.kind === "bin" ? ins.dst
    : ins.kind === "call" ? "a0" : null;
  const argRegs = ["a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7"];
  const written0 = new Set<string>();
  const paramIdx = new Set<number>();
  const allVars = new Set<string>();
  for (const ins of instrs) {
    for (const r of reads(ins)) {
      if (RV_REGS.has(r) || /^slot\d+$/.test(r)) allVars.add(r);
      const ai = argRegs.indexOf(r);
      if (ai >= 0 && !written0.has(r)) paramIdx.add(ai);
    }
    const w = writes(ins);
    if (w) { written0.add(w); allVars.add(w); }
  }
  const maxParam = paramIdx.size ? Math.max(...paramIdx) : -1;
  const params: Param[] = [];
  for (let i = 0; i <= maxParam; i++)
    params.push({ name: argRegs[i]!, type: T.int });
  if (params.length) once("T1", "riscv/abi", "parameters inferred from a-registers read before written (heuristic arity)");
  once("T1", "riscv/registers", "registers lifted as IR variables; width/ABI not in IR");
  const paramNames = new Set(params.map((p) => p.name));
  const locals = [...allVars].filter((v) => !paramNames.has(v) && v !== "ra" && v !== "sp");

  const block = (start: number, end: number): Stmt[] => {
    const out: Stmt[] = [];
    let i = start;
    while (i < end) {
      const ins = instrs[i]!;
      if (ins.kind === "label") {
        // while pattern: label top; jcc exit; body; jmp top; label exit
        const next = instrs[i + 1];
        if (next?.kind === "jcc") {
          const exitPos = labelPos.get(next.target);
          if (exitPos !== undefined && exitPos > i && exitPos <= end) {
            const back = instrs[exitPos - 1];
            if (back?.kind === "jmp" && back.target === ins.name) {
              out.push({ kind: "while", cond: negateCond(next.cond),
                body: block(i + 2, exitPos - 1) });
              i = exitPos + 1;
              continue;
            }
          }
        }
        i++; continue;
      }
      if (ins.kind === "jcc") {
        const targetPos = labelPos.get(ins.target);
        if (targetPos !== undefined && targetPos > i && targetPos <= end) {
          // if/else: fallthrough, jmp end, label else, ..., label end
          const jmpIdx = instrs.findIndex((x, j) =>
            j > i && j < targetPos && x.kind === "jmp" &&
            (labelPos.get(x.target) ?? -1) > targetPos);
          if (jmpIdx > i) {
            const endPos = labelPos.get((instrs[jmpIdx] as { target: string }).target)!;
            out.push({ kind: "if", cond: negateCond(ins.cond),
              then: block(i + 1, jmpIdx), else: block(targetPos + 1, endPos) });
            i = endPos + 1;
            continue;
          }
          // guard / if-then: fallthrough until label
          out.push({ kind: "if", cond: negateCond(ins.cond),
            then: block(i + 1, targetPos) });
          i = targetPos + 1;
          continue;
        }
        once("T2", "riscv/goto", "unstructured conditional branch has no IR equivalent");
        out.push({ kind: "native", source: `branch ${ins.target}`, lang: "riscv" });
        i++; continue;
      }
      if (ins.kind === "jmp") {
        once("T2", "riscv/goto", "unstructured jump has no IR equivalent");
        out.push({ kind: "native", source: `j ${ins.target}`, lang: "riscv" });
        i++; continue;
      }
      if (ins.kind === "mov") {
        out.push({ kind: "assign", target: { kind: "name", name: ins.dst },
          op: "=", value: ins.src });
        i++; continue;
      }
      if (ins.kind === "bin") {
        out.push({ kind: "assign", target: { kind: "name", name: ins.dst }, op: "=",
          value: { kind: "binary", op: ins.op, left: ins.a, right: ins.b } });
        i++; continue;
      }
      if (ins.kind === "call") {
        // args are whatever a-regs were written; arity unknown: use params
        // written since last call is unknowable here, so call with a0..a1
        // only when they were assigned in this block (heuristic, reported).
        once("T1", "riscv/call-args", "call argument count inferred from a-registers; ABI arity not in IR");
        out.push({ kind: "assign", target: { kind: "name", name: "a0" }, op: "=",
          value: { kind: "call", callee: { kind: "name", name: ins.callee }, args: [] } });
        i++; continue;
      }
      if (ins.kind === "ret") {
        if (written0.has("a0") || paramNames.has("a0"))
          out.push({ kind: "return", value: { kind: "name", name: "a0" } });
        else out.push({ kind: "return" });
        i++; continue;
      }
      out.push({ kind: "native", source: ins.raw, lang: "riscv" });
      i++;
    }
    return out;
  };
  const body: Stmt[] = [
    ...locals.map((n): Stmt => ({ kind: "let", name: n, type: T.int, mutable: true })),
    ...block(0, instrs.length),
  ];
  const returnsValue = body.some((s) => s.kind === "return" && s.value);
  return { kind: "fn", name, params, exported: true,
    ret: returnsValue ? T.int : T.void, body };
}
function emitRiscv(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "riscv", string: false, float: false, map: false,
    widthNote: "IR int emitted as RV64 registers; width not in IR" }, losses);
  const out: string[] = [".text"];
  let labelCount = 0;
  for (const d of module.decls) {
    if (d.kind === "const") {
      if (d.value.kind === "int") out.push(`.equ ${d.name}, ${d.value.value}`);
      else once("T2", "riscv/const", "non-integer const has no RISC-V asm form in this subset");
      continue;
    }
    if (d.kind === "enum") {
      once("T1", "riscv/enum", "enum emitted as .equ constants");
      d.variants.forEach((v, i) => out.push(`.equ ${v}, ${i}`));
      continue;
    }
    if (d.kind === "struct") {
      once("T2", "riscv/struct", "struct needs a memory layout; not synthesized");
      out.push(`# slop T2 struct ${d.name}`); continue;
    }
    if (d.kind === "comment") { out.push(`# ${d.text}`); continue; }
    if (d.kind === "native") {
      out.push(d.lang === "riscv" ? d.source : `# slop T2 native ${d.lang}: ${d.source}`);
      continue;
    }
    if (d.kind === "import" || d.kind === "alias" || d.kind === "doc") {
      once("T1", "riscv/import", `${d.kind} dropped in asm emit`); continue;
    }
    // fn
    const argRegs = ["a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7"];
    const regOf = new Map<string, string>();
    d.params.forEach((p, i) => regOf.set(p.name, RV_REGS.has(p.name) ? p.name : argRegs[i]!));
    const savedRegs = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11"];
    let savedIdx = 0;
    const localReg = (name: string): string => {
      if (!regOf.has(name))
        regOf.set(name, RV_REGS.has(name) || /^slot\d+$/.test(name) ? name
          : savedRegs[savedIdx++] ?? "s11");
      return regOf.get(name)!;
    };
    walk(d.body, (o) => { if (o.kind === "let") localReg(o.name as string); });
    const lines: string[] = [];
    // temps must not clobber live locals/params (t0 is often a local)
    const usedRegs = new Set(regOf.values());
    const temps = ["t0", "t1", "t2", "t3", "t4", "t5", "t6",
      "s2", "s3", "s4", "s5", "s6", "s7"].filter((r) => !usedRegs.has(r));
    if (!temps.length) temps.push("t6");
    const evalExpr = (e: Expr, target: string, depth: number): void => {
      const tmp = temps[Math.min(depth, temps.length - 1)]!;
      switch (e.kind) {
        case "int": lines.push(`  li ${target}, ${e.value}`); return;
        case "bool": lines.push(`  li ${target}, ${e.value ? 1 : 0}`); return;
        case "name": {
          const r = localReg(e.name);
          if (r !== target) lines.push(`  mv ${target}, ${r}`);
          return;
        }
        case "unary":
          evalExpr(e.expr, target, depth);
          if (e.op === "-") lines.push(`  neg ${target}, ${target}`);
          else if (e.op === "~") lines.push(`  not ${target}, ${target}`);
          else if (e.op === "!") lines.push(`  seqz ${target}, ${target}`);
          else once("T2", "riscv/unary", `unary ${e.op} not in subset`);
          return;
        case "binary": {
          const BIN: Record<string, string> = { "+": "add", "-": "sub", "*": "mul",
            "/": "div", "%": "rem", "&": "and", "|": "or", "^": "xor",
            "<<": "sll", ">>": "sra" };
          const CMP: Record<string, string> = { "<": "slt", ">": "sgt" };
          if (e.op === "&&" || e.op === "||") {
            evalExpr(e.left, target, depth);
            lines.push(`  snez ${target}, ${target}`);
            evalExpr(e.right, tmp, depth + 1);
            lines.push(`  snez ${tmp}, ${tmp}`);
            lines.push(`  ${e.op === "&&" ? "and" : "or"} ${target}, ${target}, ${tmp}`);
            return;
          }
          if (e.op === "==" || e.op === "!=") {
            evalExpr(e.left, target, depth);
            evalExpr(e.right, tmp, depth + 1);
            lines.push(`  xor ${target}, ${target}, ${tmp}`);
            lines.push(`  ${e.op === "==" ? "seqz" : "snez"} ${target}, ${target}`);
            return;
          }
          if (CMP[e.op] || e.op === "<=" || e.op === ">=") {
            const op = e.op === "<=" ? ">" : e.op === ">=" ? "<" : e.op;
            evalExpr(e.left, target, depth);
            evalExpr(e.right, tmp, depth + 1);
            if (op === "<") lines.push(`  slt ${target}, ${target}, ${tmp}`);
            else lines.push(`  slt ${target}, ${tmp}, ${target}`);
            if (e.op === "<=" || e.op === ">=")
              lines.push(`  xori ${target}, ${target}, 1`);
            return;
          }
          const mn = BIN[e.op];
          if (!mn) { once("T2", "riscv/operator", `operator ${e.op} not in subset`); return; }
          if (e.right.kind === "name") {
            evalExpr(e.left, target, depth);
            lines.push(`  ${mn} ${target}, ${target}, ${localReg(e.right.name)}`);
            return;
          }
          if (e.right.kind === "int" && e.op === "-") {
            evalExpr(e.left, target, depth);
            lines.push(`  addi ${target}, ${target}, ${-e.right.value}`);
            return;
          }
          if (e.right.kind === "int" && ["+", "&", "|", "^", "<<", ">>"].includes(e.op)) {
            evalExpr(e.left, target, depth);
            const immMn = { "+": "addi", "&": "andi", "|": "ori", "^": "xori",
              "<<": "slli", ">>": "srai" }[e.op]!;
            lines.push(`  ${immMn} ${target}, ${target}, ${e.right.value}`);
            return;
          }
          evalExpr(e.left, target, depth);
          evalExpr(e.right, tmp, depth + 1);
          lines.push(`  ${mn} ${target}, ${target}, ${tmp}`);
          return;
        }
        case "call": {
          if (e.callee.kind !== "name") {
            once("T2", "riscv/indirect-call", "indirect call not in subset"); return;
          }
          e.args.forEach((a, i) => evalExpr(a, argRegs[i]!, depth + 1));
          once("T1", "riscv/call-args", "call args in a-registers; caller-saved regs not preserved in subset");
          lines.push(`  jal ${e.callee.name}`);
          if (target !== "a0") lines.push(`  mv ${target}, a0`);
          return;
        }
        case "member": case "index":
          once("T2", "riscv/memory-access", "member/index needs a memory layout; not synthesized");
          lines.push(`  li ${target}, 0`); return;
        default:
          once("T2", "riscv/expr", `${e.kind} expression cannot emit as RISC-V asm`);
          lines.push(`  li ${target}, 0`);
      }
    };
    const branchIfFalse = (cond: Expr, label: string): void => {
      if (cond.kind === "binary" && ["==", "!=", "<", ">=", "<=", ">"].includes(cond.op)) {
        const lt = temps[0]!, rt = temps[1] ?? temps[0]!;
        const lReg = cond.left.kind === "name" ? localReg(cond.left.name)
          : (evalExpr(cond.left, lt, 0), lt);
        const rReg = cond.right.kind === "name" ? localReg(cond.right.name)
          : cond.right.kind === "int" && cond.right.value === 0 ? "zero"
          : (evalExpr(cond.right, rt, 1), rt);
        const neg: Record<string, string> = { "==": "bne", "!=": "beq", "<": "bge",
          ">=": "blt", "<=": "bgt", ">": "ble" };
        lines.push(`  ${neg[cond.op]} ${lReg}, ${rReg}, ${label}`);
        return;
      }
      evalExpr(cond, temps[0]!, 0);
      lines.push(`  beqz ${temps[0]}, ${label}`);
    };
    const loopStack: { breakL: string; continueL: string }[] = [];
    const emitStmts = (ss: Stmt[]): void => { for (const s of ss) emitStmt(s); };
    const emitStmt = (s: Stmt): void => {
      switch (s.kind) {
        case "let":
          if (s.init) evalExpr(s.init, localReg(s.name), 0);
          return;
        case "assign": {
          if (s.target.kind !== "name") {
            once("T2", "riscv/assign-target", "assignment to member/index needs a memory layout");
            return;
          }
          const value = s.op === "=" ? s.value
            : { kind: "binary", op: s.op.slice(0, -1), left: s.target, right: s.value } as Expr;
          evalExpr(value, localReg(s.target.name), 0);
          return;
        }
        case "return":
          if (s.value) evalExpr(s.value, "a0", 0);
          lines.push("  ret");
          return;
        case "expr":
          evalExpr(s.expr, temps[0]!, 0);
          return;
        case "if": {
          const n = labelCount++;
          if (s.else) {
            branchIfFalse(s.cond, `.Lelse${n}`);
            emitStmts(s.then);
            lines.push(`  j .Lend${n}`);
            lines.push(`.Lelse${n}:`);
            emitStmts(s.else);
            lines.push(`.Lend${n}:`);
          } else {
            branchIfFalse(s.cond, `.Lend${n}`);
            emitStmts(s.then);
            lines.push(`.Lend${n}:`);
          }
          return;
        }
        case "while": {
          const n = labelCount++;
          lines.push(`.Ltop${n}:`);
          branchIfFalse(s.cond, `.Lexit${n}`);
          loopStack.push({ breakL: `.Lexit${n}`, continueL: `.Ltop${n}` });
          emitStmts(s.body);
          loopStack.pop();
          lines.push(`  j .Ltop${n}`);
          lines.push(`.Lexit${n}:`);
          return;
        }
        case "forRange":
          emitStmt({ kind: "let", name: s.name, mutable: true, init: s.from });
          emitStmt({ kind: "while",
            cond: { kind: "binary", op: s.inclusive ? "<=" : "<",
              left: { kind: "name", name: s.name }, right: s.to },
            body: [...s.body, { kind: "assign", target: { kind: "name", name: s.name },
              op: "+=", value: { kind: "int", value: 1 } }] });
          return;
        case "forC":
          if (s.init) emitStmt(s.init);
          emitStmt({ kind: "while", cond: s.cond ?? { kind: "bool", value: true },
            body: [...s.body, ...(s.step ? [s.step] : [])] });
          return;
        case "forEach":
          once("T2", "riscv/for-each", "for-each needs a memory layout");
          return;
        case "break": case "continue": {
          const ctx = loopStack[loopStack.length - 1];
          if (!ctx) { once("T2", `riscv/${s.kind}`, `${s.kind} outside loop`); return; }
          lines.push(`  j ${s.kind === "break" ? ctx.breakL : ctx.continueL}`);
          return;
        }
        case "comment": lines.push(`  # ${s.text}`); return;
        case "native":
          lines.push(s.lang === "riscv" ? `  ${s.source}` : `  # slop T2 native ${s.lang}: ${s.source}`);
          return;
      }
    };
    emitStmts(d.body);
    if (!d.body.some((s) => s.kind === "return")) lines.push("  ret");
    out.push(`.globl ${d.name}`);
    out.push(`${d.name}:`);
    out.push(...lines);
  }
  return { code: out.join("\n") + "\n", losses };
}
export const riscv = definePreset({
  schema: "slop.preset/1", id: "lang/riscv", name: "RISC-V", extensions: ["riscv"],
  semantics: SEM.asm, lift: liftRiscv, emit: emitRiscv,
});

// ============================================================== LLVM IR ====
function llvmType(src: string, once: Once): Type {
  const t = trim(src);
  if (/^i\d+$/.test(t)) {
    if (t !== "i64") once("T1", "llvm/int-width", `${t} lifted as IR int; width not in IR`);
    return t === "i1" ? T.bool : T.int;
  }
  if (t === "double" || t === "float" || t === "half") {
    if (t !== "double") once("T1", "llvm/float-width", `${t} lifted as IR float; width not in IR`);
    return T.float;
  }
  if (t === "void") return T.void;
  if (t === "ptr" || t.endsWith("*")) {
    once("T1", "llvm/pointer", "pointer type bridged to named ptr; pointee/aliasing not in IR");
    return T.named("ptr");
  }
  const arr = t.match(/^\[\d+\s+x\s+(.+)\]$/);
  if (arr) return T.array(llvmType(arr[1]!, once));
  if (t.startsWith("%")) return T.named(t.slice(1));
  if (t.startsWith("{")) {
    once("T1", "llvm/anon-struct", "anonymous struct type lifted as named Tuple");
    return T.named("Tuple", splitTop(t.slice(1, -1), ",").map((x) => llvmType(x, once)));
  }
  return T.named(t);
}
type LlBlock = { label: string; lines: string[] };
function liftLlvm(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const decls: Decl[] = [];
  runScans(source, [
    [/\b(undef|poison)\b/, "T2", "llvm/undef-poison", "undef/poison value has no IR equivalent"],
    [/\binvoke\b|\blandingpad\b/, "T2", "llvm/exception", "invoke/landingpad (exceptions) has no IR equivalent"],
    [/\bcall\s+.*@llvm\./, "T1", "llvm/intrinsic", "LLVM intrinsic preserved as call; intrinsic semantics not in IR"],
  ], once);
  const src = stripComments(source, [";"], []);
  let rest = src;
  while (trim(rest).length) {
    rest = trim(rest);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^%([A-Za-z_][\w.]*)\s*=\s*type\s*\{([^}]*)\}/))) {
      const types = splitTop(m[2]!, ",").map((t) => llvmType(t, once));
      decls.push({ kind: "struct", name: m[1]!, exported: true,
        fields: types.map((type, i) => ({ name: `f${i}`, type })) });
      once("T1", "llvm/struct-fields", "struct field names synthesized f0.. (LLVM types are positional)");
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^@([A-Za-z_][\w.]*)\s*=\s*(?:private\s+|internal\s+)?(constant|global)\s+([\w%\[\]{}* ]+?)\s+(-?\d+|true|false|-?\d+\.\d+)\b[^\n]*/))) {
      if (m[2] === "global")
        once("T1", "llvm/mutable-global", "mutable global lifted as const; writes not modelled");
      const type = llvmType(m[3]!, once);
      const value: Expr = m[4] === "true" || m[4] === "false"
        ? { kind: "bool", value: m[4] === "true" }
        : m[4]!.includes(".") ? { kind: "float", value: parseFloat(m[4]!) }
        : { kind: "int", value: parseInt(m[4]!) };
      decls.push({ kind: "const", name: m[1]!, type, value, exported: true });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^declare\s+[\w%\[\]{}* ]+?\s+@([A-Za-z_][\w.]*)\s*\([^)]*\)[^\n]*/))) {
      decls.push(nativeDecl(losses, "llvm", "declare", m[0],
        "declare (external function, no body) is native-only"));
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^define\s+(?:[\w]+\s+)*?([\w%\[\]{}*]+)\s+@([A-Za-z_][\w.]*)\s*\(([^)]*)\)\s*(?:#[0-9]+\s*)?\{/))) {
      const [, retSrc, name, paramsSrc] = m as unknown as [string, string, string, string];
      const [bodySrc, after] = takeBraced(rest.slice(m[0].length - 1));
      const params: Param[] = trim(paramsSrc) ? splitTop(paramsSrc, ",").map((p, i) => {
        const pm = trim(p).match(/^([\w%\[\]{}* ]+?)\s+%([A-Za-z_][\w.]*)$/);
        return pm ? { name: pm[2]!, type: llvmType(pm[1]!, once) }
          : { name: `p${i}`, type: llvmType(trim(p), once) };
      }) : [];
      const ret = llvmType(retSrc, once);
      const body = liftLlvmBody(bodySrc, params, losses, once);
      decls.push({ kind: "fn", name, params, ret, exported: true, body });
      rest = after; continue;
    }
    if ((m = rest.match(/^attributes\s+#[0-9]+\s*=\s*\{[^}]*\}/))) {
      once("T1", "llvm/attributes", "function attributes dropped");
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^(source_filename|target)\b[^\n]*/))) {
      once("T1", "llvm/module-header", "module header/target dropped");
      rest = rest.slice(m[0].length); continue;
    }
    const nl = rest.indexOf("\n");
    const chunk = nl >= 0 ? rest.slice(0, nl) : rest;
    if (trim(chunk)) decls.push(nativeDecl(losses, "llvm", "decl", chunk,
      "unrecognised LLVM IR declaration"));
    rest = nl >= 0 ? rest.slice(nl + 1) : "";
  }
  return { module: { decls }, losses };
}
function liftLlvmBody(src: string, params: Param[], losses: Losses, once: Once): Stmt[] {
  const blocks: LlBlock[] = [{ label: "entry", lines: [] }];
  for (const raw of src.split("\n")) {
    const line = trim(raw);
    if (!line) continue;
    const lm = line.match(/^([A-Za-z_][\w.]*):$/);
    if (lm) {
      const cur = blocks[blocks.length - 1]!;
      if (!cur.lines.length) cur.label = lm[1]!;
      else blocks.push({ label: lm[1]!, lines: [] });
      continue;
    }
    blocks[blocks.length - 1]!.lines.push(line);
  }
  const env = new Map<string, Expr>();
  for (const p of params) env.set(p.name, { kind: "name", name: p.name });
  const value = (s: string): Expr => {
    const t = trim(s);
    if (t.startsWith("%")) {
      const name = t.slice(1);
      return env.get(name) ?? { kind: "name", name };
    }
    if (/^-?\d+$/.test(t)) return { kind: "int", value: parseInt(t) };
    if (/^-?\d+\.\d+(e[+-]?\d+)?$/.test(t)) return { kind: "float", value: parseFloat(t) };
    if (t === "true") return { kind: "bool", value: true };
    if (t === "false") return { kind: "bool", value: false };
    if (t === "null") return { kind: "null" };
    if (t.startsWith("@")) return { kind: "name", name: t.slice(1) };
    return { kind: "name", name: t };
  };
  // operand with type prefix: "i64 %a" / "i64 10"
  const typedValue = (s: string): Expr => {
    const t = trim(s);
    const m = t.match(/^(?:i\d+|double|float|ptr|%[\w.]+)\s+([\s\S]+)$/);
    return value(m ? m[1]! : t);
  };
  const BIN: Record<string, string> = {
    add: "+", sub: "-", mul: "*", sdiv: "/", srem: "%", and: "&", or: "|",
    xor: "^", shl: "<<", ashr: ">>", fadd: "+", fsub: "-", fmul: "*", fdiv: "/",
  };
  /** Execute straight-line lines; returns terminator info. */
  const execLines = (lines: string[], out: Stmt[]):
    { term: "br" | "condbr" | "ret" | "none"; target?: string;
      cond?: Expr; thenL?: string; elseL?: string; retVal?: Expr } => {
    for (const line of lines) {
      let m: RegExpMatchArray | null;
      if ((m = line.match(/^br\s+label\s+%([\w.]+)$/)))
        return { term: "br", target: m[1] };
      if ((m = line.match(/^br\s+i1\s+([^,]+),\s*label\s+%([\w.]+),\s*label\s+%([\w.]+)$/)))
        return { term: "condbr", cond: value(m[1]!), thenL: m[2], elseL: m[3] };
      if ((m = line.match(/^ret\s+(?:void|[\w%]+(?:\s+([\s\S]+))?)$/)))
        return { term: "ret", retVal: m[1] ? value(m[1]) : undefined };
      if ((m = line.match(/^%([\w.]+)\s*=\s*phi\s+[\w%]+\s+(.+)$/))) {
        // handled by CFG structuring; record raw for caller via env marker
        env.set(m[1]!, { kind: "name", name: m[1]! });
        (execLines as unknown as { phis: Map<string, string> }).phis
          ??= new Map();
        (execLines as unknown as { phis: Map<string, string> }).phis.set(m[1]!, m[2]!);
        continue;
      }
      if ((m = line.match(/^%([\w.]+)\s*=\s*(add|sub|mul|sdiv|srem|and|or|xor|shl|ashr|fadd|fsub|fmul|fdiv)\s+(?:nsw\s+|nuw\s+|exact\s+)*[\w%]+\s+([^,]+),\s*(.+)$/))) {
        env.set(m[1]!, { kind: "binary", op: BIN[m[2]!]!,
          left: value(m[3]!), right: value(m[4]!) });
        continue;
      }
      if ((m = line.match(/^%([\w.]+)\s*=\s*(udiv|urem|lshr)\s+[\w%]+\s+([^,]+),\s*(.+)$/))) {
        once("T1", "llvm/unsigned-op", `${m[2]} lifted as signed operation`);
        env.set(m[1]!, { kind: "binary",
          op: m[2] === "udiv" ? "/" : m[2] === "urem" ? "%" : ">>",
          left: value(m[3]!), right: value(m[4]!) });
        continue;
      }
      if ((m = line.match(/^%([\w.]+)\s*=\s*(?:icmp|fcmp)\s+(\w+)\s+[\w%]+\s+([^,]+),\s*(.+)$/))) {
        const pred: Record<string, string> = { eq: "==", ne: "!=", slt: "<", sle: "<=",
          sgt: ">", sge: ">=", ult: "<", ule: "<=", ugt: ">", uge: ">=",
          olt: "<", ole: "<=", ogt: ">", oge: ">=", oeq: "==", one: "!=" };
        if (/^u/.test(m[2]!)) once("T1", "llvm/unsigned-cmp", "unsigned icmp lifted as signed comparison");
        env.set(m[1]!, { kind: "binary", op: pred[m[2]!] ?? "==",
          left: value(m[3]!), right: value(m[4]!) });
        continue;
      }
      if ((m = line.match(/^%([\w.]+)\s*=\s*select\s+i1\s+([^,]+),\s*[\w%]+\s+([^,]+),\s*[\w%]+\s+(.+)$/))) {
        env.set(m[1]!, { kind: "call", callee: { kind: "name", name: "select" },
          args: [value(m[3]!), value(m[4]!), value(m[2]!)] });
        continue;
      }
      if ((m = line.match(/^(?:%([\w.]+)\s*=\s*)?(?:tail\s+)?call\s+[\w%]+\s+@([\w.]+)\((.*)\)$/))) {
        const args = trim(m[3]!) ? splitTop(m[3]!, ",").map(typedValue) : [];
        const call: Expr = { kind: "call", callee: { kind: "name", name: m[2]! }, args };
        if (m[1]) env.set(m[1], call);
        else out.push({ kind: "expr", expr: call });
        continue;
      }
      if ((m = line.match(/^%([\w.]+)\s*=\s*(zext|sext|trunc|bitcast|fptosi|sitofp|fptrunc|fpext)\s+[\w%]+\s+(\S+)\s+to\s+[\w%]+$/))) {
        once("T1", "llvm/conversion", `${m[2]} lifted as identity; width/representation not in IR`);
        env.set(m[1]!, value(m[3]!));
        continue;
      }
      if ((m = line.match(/^%([\w.]+)\s*=\s*extractvalue\s+[\w%{} ]+?\s+(\S+),\s*(\d+)$/))) {
        once("T1", "llvm/extractvalue", "extractvalue lifted as member f<index>");
        env.set(m[1]!, { kind: "member", object: value(m[2]!), name: `f${m[3]}` });
        continue;
      }
      if (/^%[\w.]+\s*=\s*alloca\b/.test(line)) {
        const name = line.match(/^%([\w.]+)/)![1]!;
        env.set(name, { kind: "name", name });
        out.push({ kind: "let", name, type: T.int, mutable: true });
        once("T1", "llvm/alloca", "alloca lifted as local variable; stack layout not in IR");
        continue;
      }
      if ((m = line.match(/^store\s+[\w%]+\s+([^,]+),\s*ptr\s+%([\w.]+)$/))) {
        once("T1", "llvm/load-store", "store through named pointer bridged to assignment; aliasing/layout not in IR");
        out.push({ kind: "assign", target: { kind: "name", name: m[2]! }, op: "=",
          value: value(m[1]!) });
        continue;
      }
      if ((m = line.match(/^%([\w.]+)\s*=\s*load\s+[\w%]+\s*,\s*ptr\s+%([\w.]+)$/))) {
        once("T1", "llvm/load-store", "load through named pointer bridged to name; aliasing/layout not in IR");
        env.set(m[1]!, { kind: "name", name: m[2]! });
        continue;
      }
      if (/^(load|store|getelementptr|atomicrmw|cmpxchg)\b/.test(line) ||
          /=\s*(load|getelementptr|atomicrmw|cmpxchg)\b/.test(line)) {
        once("T2", "llvm/memory", "load/store/gep/atomic through pointer has no IR equivalent");
        out.push({ kind: "native", source: line, lang: "llvm" });
        continue;
      }
      once("T2", "llvm/instruction", `instruction not in lifted subset: ${line}`);
      out.push({ kind: "native", source: line, lang: "llvm" });
    }
    return { term: "none" };
  };
  const byLabel = new Map(blocks.map((b) => [b.label, b]));
  const out: Stmt[] = [];
  // entry block (may be unnamed first block)
  const entry = blocks[0]!;
  const term = execLines(entry.lines, out);
  if (term.term === "ret") {
    out.push({ kind: "return", value: term.retVal });
    return out;
  }
  if (term.term === "br" && term.target) {
    // possible while: target block has phi + condbr to body/exit, body br back
    const loop = byLabel.get(term.target);
    if (loop) {
      const loopOut: Stmt[] = [];
      const loopTerm = execLines(loop.lines, loopOut);
      const phis = (execLines as unknown as { phis?: Map<string, string> }).phis;
      if (loopTerm.term === "condbr" && loopTerm.thenL && loopTerm.elseL) {
        const bodyBlock = byLabel.get(loopTerm.thenL);
        const exitBlock = byLabel.get(loopTerm.elseL);
        if (bodyBlock && exitBlock) {
          // phi inits: [ init, %entry ], [ next, %body ]
          const phiInits: Stmt[] = [];
          const phiNextRaw = new Map<string, string>();
          if (phis) for (const [name, raw] of phis) {
            const parts = [...raw.matchAll(/\[\s*([^,\]]+),\s*%([\w.]+)\s*\]/g)];
            for (const part of parts) {
              if (part[2] === entry.label || part[2] === "entry")
                phiInits.push({ kind: "let", name, type: T.int, mutable: true,
                  init: value(part[1]!) });
              else phiNextRaw.set(name, part[1]!);
            }
            env.set(name, { kind: "name", name });
          }
          const bodyOut: Stmt[] = [];
          const bodyTerm = execLines(bodyBlock.lines, bodyOut);
          const defOrder = new Map<string, number>();
          bodyBlock.lines.forEach((l, i) => {
            const dm = l.match(/^%([\w.]+)\s*=/);
            if (dm) defOrder.set(dm[1]!, i);
          });
          const orderedNext = [...phiNextRaw.entries()].sort((a, b) =>
            (defOrder.get(trim(a[1]).replace(/^%/, "")) ?? 0) -
            (defOrder.get(trim(b[1]).replace(/^%/, "")) ?? 0));
          for (const [name, rawNext] of orderedNext) {
            // resolve after body exec so SSA names substitute to expressions
            bodyOut.push({ kind: "assign", target: { kind: "name", name },
              op: "=", value: value(rawNext) });
          }
          out.push(...phiInits);
          out.push({ kind: "while", cond: loopTerm.cond!, body: bodyOut });
          const exitOut: Stmt[] = [];
          const exitTerm = execLines(exitBlock.lines, exitOut);
          out.push(...exitOut);
          if (exitTerm.term === "ret")
            out.push({ kind: "return", value: exitTerm.retVal });
          void bodyTerm;
          return out;
        }
      }
    }
    // plain jump to a block: inline it
    const target = byLabel.get(term.target);
    if (target) {
      const t2 = execLines(target.lines, out);
      if (t2.term === "ret") out.push({ kind: "return", value: t2.retVal });
      return out;
    }
  }
  if (term.term === "condbr" && term.thenL && term.elseL) {
    const thenBlock = byLabel.get(term.thenL);
    const elseBlock = byLabel.get(term.elseL);
    if (thenBlock && elseBlock) {
      const thenOut: Stmt[] = [], elseOut: Stmt[] = [];
      const savedEnv = new Map(env);
      const thenTerm = execLines(thenBlock.lines, thenOut);
      const thenEnv = new Map(env);
      env.clear(); for (const [k, v] of savedEnv) env.set(k, v);
      const elseTerm = execLines(elseBlock.lines, elseOut);
      const elseEnv = new Map(env);
      if (thenTerm.term === "ret" && elseTerm.term === "ret") {
        out.push({ kind: "if", cond: term.cond!,
          then: [...thenOut, { kind: "return", value: thenTerm.retVal }],
          else: [...elseOut, { kind: "return", value: elseTerm.retVal }] });
        return out;
      }
      // merge block with phi
      const mergeLabel = thenTerm.target ?? elseTerm.target;
      const merge = mergeLabel ? byLabel.get(mergeLabel) : undefined;
      if (merge) {
        const phiStmts: Stmt[] = [];
        const mergeOut: Stmt[] = [];
        // pre-scan phis to know result names
        for (const line of merge.lines) {
          const pm = line.match(/^%([\w.]+)\s*=\s*phi\s+[\w%]+\s+(.+)$/);
          if (!pm) continue;
          const parts = [...pm[2]!.matchAll(/\[\s*([^,\]]+),\s*%([\w.]+)\s*\]/g)];
          const thenVal = parts.find((x) => x[2] === term.thenL);
          const elseVal = parts.find((x) => x[2] === term.elseL);
          const resolve = (raw: string | undefined, branchEnv: Map<string, Expr>) => {
            if (!raw) return { kind: "int", value: 0 } as Expr;
            const t = trim(raw);
            return t.startsWith("%") ? branchEnv.get(t.slice(1)) ?? value(t) : value(t);
          };
          phiStmts.push({ kind: "let", name: pm[1]!, type: T.int, mutable: true });
          thenOut.push({ kind: "assign", target: { kind: "name", name: pm[1]! },
            op: "=", value: resolve(thenVal?.[1], thenEnv) });
          elseOut.push({ kind: "assign", target: { kind: "name", name: pm[1]! },
            op: "=", value: resolve(elseVal?.[1], elseEnv) });
          env.set(pm[1]!, { kind: "name", name: pm[1]! });
        }
        out.push(...phiStmts);
        out.push({ kind: "if", cond: term.cond!, then: thenOut, else: elseOut });
        const mergeTerm = execLines(
          merge.lines.filter((l) => !/=\s*phi\b/.test(l)), mergeOut);
        out.push(...mergeOut);
        if (mergeTerm.term === "ret")
          out.push({ kind: "return", value: mergeTerm.retVal });
        return out;
      }
    }
  }
  once("T2", "llvm/cfg", "control-flow graph shape not in lifted subset (straight-line/if-phi/while-phi only)");
  out.push({ kind: "native", source: blocks.map((b) => b.label).join(", "), lang: "llvm" });
  return out;
}
function emitLlvm(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "llvm", string: false, float: true, map: false, null: true,
    widthNote: "IR int/float emitted as i64/double; width not in IR" }, losses);
  const ty = (t?: Type) => typeStr(t, {
    int: "i64", float: "double", bool: "i1", void: "void", string: "ptr",
    any: "i64", arrayOf: (of) => `[4 x ${of}]`, optionOf: (of) => of,
    mapOf: (k, v) => "ptr",
  });
  const out: string[] = [];
  // calls to functions not defined here (print, externs) need a declare
  // or the module does not assemble at all
  const defined = new Set(module.decls.filter((d) => d.kind === "fn")
    .map((d) => (d as Extract<Decl, { kind: "fn" }>).name));
  const externs = new Map<string, number>();
  walk(module, (o) => {
    if (o.kind !== "call") return;
    const callee = o.callee as Expr;
    if (callee.kind === "name" && !defined.has(callee.name) &&
        callee.name !== "select" && !externs.has(callee.name))
      externs.set(callee.name, (o.args as Expr[]).length);
  });
  for (const [name, argc] of externs) {
    once("T1", "llvm/extern", `call to undefined @${name} declared as i64 @${name}(i64...)`);
    out.push(`declare i64 @${name}(${Array.from({ length: argc }, () => "i64").join(", ")})`);
  }
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        once("T1", "llvm/import", "import dropped (declare not synthesized)"); break;
      case "const":
        out.push(`@${d.name} = constant ${ty(d.type)} ${d.value.kind === "bool"
          ? String(d.value.value) : d.value.kind === "int" || d.value.kind === "float"
          ? d.value.value : "0"}`);
        break;
      case "struct":
        once("T1", "llvm/struct-fields", "struct emitted as positional LLVM type; field names not in LLVM IR");
        out.push(`%${d.name} = type { ${d.fields.map((f) => ty(f.type)).join(", ")} }`);
        break;
      case "enum":
        once("T1", "llvm/enum", "enum emitted as integer constants");
        d.variants.forEach((v, i) => out.push(`@${v} = constant i64 ${i}`));
        break;
      case "alias":
        out.push(`%${d.name} = type ${ty(d.type)}`); break;
      case "comment": out.push(`; ${d.text}`); break;
      case "native":
        out.push(d.lang === "llvm" ? d.source : `; slop T2 native ${d.lang}: ${d.source}`);
        break;
      case "doc": once("T2", "llvm/doc", "doc decl has no LLVM equivalent"); break;
      case "fn": {
        // untyped ret defaults to i64 in ty(), but a body with no
        // value-return (e.g. _main) must be void or `ret void` mismatches
        const returnsValue = JSON.stringify(d.body).includes('"kind":"return"') &&
          d.body.some((s) => s.kind === "return" && s.value);
        const effRet = d.ret ?? (returnsValue ? T.int : T.void);
        out.push(`define ${ty(effRet)} @${d.name}(${d.params.map((p) =>
          `${ty(p.type)} %${p.name}`).join(", ")}) {`);
        out.push(...emitLlvmBody({ ...d, ret: effRet }, ty, once));
        out.push("}");
        break;
      }
    }
  }
  return { code: out.join("\n") + "\n", losses };
}
function emitLlvmBody(d: Extract<Decl, { kind: "fn" }>,
  ty: (t?: Type) => string, once: Once): string[] {
  const lines: string[] = ["entry:"];
  let counter = 0, labelCount = 0;
  const versions = new Map<string, string>();
  const literals = new Map<string, string>();
  for (const p of d.params) versions.set(p.name, p.name);
  const fresh = () => `v${counter++}`;
  const evalExpr = (e: Expr, into: string[]): string => {
    switch (e.kind) {
      case "int": return String(e.value);
      case "float": return String(e.value);
      case "bool": return String(e.value);
      case "string":
        once("T2", "llvm/string", "string literal needs a global; not synthesized");
        return "0";
      case "null": return "null";
      case "name": return `%${versions.get(e.name) ?? e.name}`;
      case "unary": {
        const v = evalExpr(e.expr, into);
        const r = fresh();
        if (e.op === "-") into.push(`  %${r} = sub i64 0, ${v}`);
        else if (e.op === "!") into.push(`  %${r} = icmp eq i64 ${v}, 0`);
        else if (e.op === "~") into.push(`  %${r} = xor i64 ${v}, -1`);
        else once("T2", "llvm/unary", `unary ${e.op} not in subset`);
        return `%${r}`;
      }
      case "binary": {
        const l = evalExpr(e.left, into), r0 = evalExpr(e.right, into);
        const r = fresh();
        const BIN: Record<string, string> = { "+": "add", "-": "sub", "*": "mul",
          "/": "sdiv", "%": "srem", "&": "and", "|": "or", "^": "xor",
          "<<": "shl", ">>": "ashr" };
        const CMP: Record<string, string> = { "==": "eq", "!=": "ne", "<": "slt",
          "<=": "sle", ">": "sgt", ">=": "sge" };
        if (BIN[e.op]) into.push(`  %${r} = ${BIN[e.op]} i64 ${l}, ${r0}`);
        else if (CMP[e.op]) into.push(`  %${r} = icmp ${CMP[e.op]} i64 ${l}, ${r0}`);
        else if (e.op === "&&" || e.op === "||") {
          const a = fresh(), b = fresh();
          into.push(`  %${a} = icmp ne i64 ${l}, 0`);
          into.push(`  %${b} = icmp ne i64 ${r0}, 0`);
          into.push(`  %${r} = ${e.op === "&&" ? "and" : "or"} i1 %${a}, %${b}`);
        } else once("T2", "llvm/operator", `operator ${e.op} not in subset`);
        return `%${r}`;
      }
      case "call": {
        if (e.callee.kind === "name" && e.callee.name === "select" && e.args.length === 3) {
          const c = evalExpr(e.args[2]!, into);
          const a = evalExpr(e.args[0]!, into), b = evalExpr(e.args[1]!, into);
          const r = fresh();
          into.push(`  %${r} = select i1 ${c}, i64 ${a}, i64 ${b}`);
          return `%${r}`;
        }
        if (e.callee.kind !== "name") {
          once("T2", "llvm/indirect-call", "indirect call not in subset"); return "0";
        }
        const args = e.args.map((a) => `i64 ${evalExpr(a, into)}`);
        const r = fresh();
        into.push(`  %${r} = call i64 @${e.callee.name}(${args.join(", ")})`);
        return `%${r}`;
      }
      case "member": {
        const o = evalExpr(e.object, into);
        const idx = e.name.match(/^f(\d+)$/)?.[1] ?? "0";
        const r = fresh();
        into.push(`  %${r} = extractvalue { i64, i64 } ${o}, ${idx}`);
        return `%${r}`;
      }
      default:
        once("T2", "llvm/expr", `${e.kind} expression cannot emit as LLVM IR`);
        return "0";
    }
  };
  const emitStmts = (ss: Stmt[], into: string[]): boolean => {
    // returns true if block terminated with ret/br
    for (const s of ss) if (emitStmt(s, into)) return true;
    return false;
  };
  const emitStmt = (s: Stmt, into: string[]): boolean => {
    switch (s.kind) {
      case "let": {
        if (s.init && (s.init.kind === "int" || s.init.kind === "float" ||
            s.init.kind === "bool"))
          literals.set(s.name, String(s.init.value));
        if (s.init) {
          const v = evalExpr(s.init, into);
          if (v.startsWith("%")) versions.set(s.name, v.slice(1));
          else {
            const r = fresh();
            into.push(`  %${r} = add i64 ${v}, 0`);
            versions.set(s.name, r);
          }
        } else versions.set(s.name, s.name);
        return false;
      }
      case "assign": {
        if (s.target.kind !== "name") {
          once("T2", "llvm/assign-target", "assignment to member/index needs memory");
          return false;
        }
        const value = s.op === "=" ? s.value
          : { kind: "binary", op: s.op.slice(0, -1), left: s.target, right: s.value } as Expr;
        const v = evalExpr(value, into);
        if (v.startsWith("%")) versions.set(s.target.name, v.slice(1));
        else {
          const r = fresh();
          into.push(`  %${r} = add i64 ${v}, 0`);
          versions.set(s.target.name, r);
        }
        return false;
      }
      case "return":
        into.push(s.value ? `  ret ${ty(d.ret)} ${evalExpr(s.value, into)}` : "  ret void");
        return true;
      case "expr": evalExpr(s.expr, into); return false;
      case "if": {
        const n = labelCount++;
        const cond = evalExpr(s.cond, into);
        const before = new Map(versions);
        into.push(`  br i1 ${cond}, label %then${n}, label %else${n}`);
        const thenLines: string[] = [`then${n}:`];
        const thenTerm = emitStmts(s.then, thenLines);
        const thenVersions = new Map(versions);
        versions.clear(); for (const [k, v] of before) versions.set(k, v);
        const elseLines: string[] = [`else${n}:`];
        const elseTerm = s.else ? emitStmts(s.else, elseLines) : false;
        const elseVersions = new Map(versions);
        if (!thenTerm) thenLines.push(`  br label %merge${n}`);
        if (!elseTerm) elseLines.push(`  br label %merge${n}`);
        into.push(...thenLines, ...elseLines);
        if (thenTerm && elseTerm) return true;
        into.push(`merge${n}:`);
        const names = new Set([...thenVersions.keys(), ...elseVersions.keys()]);
        for (const name of names) {
          const tv = thenVersions.get(name), ev = elseVersions.get(name);
          if (tv === ev) { if (tv) versions.set(name, tv); continue; }
          if (thenTerm) { if (ev) versions.set(name, ev); continue; }
          if (elseTerm) { if (tv) versions.set(name, tv); continue; }
          const r = fresh();
          into.push(`  %${r} = phi i64 [ %${tv ?? name}, %then${n} ], [ %${ev ?? name}, %else${n} ]`);
          versions.set(name, r);
        }
        return false;
      }
      case "while": {
        const n = labelCount++;
        const modified = new Set<string>();
        walk(s.body, (o) => {
          if (o.kind === "assign" && (o.target as Expr).kind === "name")
            modified.add((o.target as { name: string }).name);
        });
        into.push(`  br label %loop${n}`);
        const header: string[] = [`loop${n}:`];
        const phiNames = new Map<string, string>();
        for (const name of modified) {
          const r = d.params.some((p) => p.name === name) ? fresh() : name;
          phiNames.set(name, r);
          const init = literals.get(name) ?? `%${versions.get(name) ?? name}`;
          header.push(`  %${r} = phi i64 [ ${init}, %entry ], [ %__next_${name}, %body${n} ]`);
          versions.set(name, r);
        }
        const cond = evalExpr(s.cond, header);
        header.push(`  br i1 ${cond}, label %body${n}, label %exit${n}`);
        const bodyLines: string[] = [`body${n}:`];
        emitStmts(s.body, bodyLines);
        bodyLines.push(`  br label %loop${n}`);
        // patch phi backedge values
        const patched = header.map((l) => {
          let out = l;
          for (const name of modified)
            out = out.replace(`%__next_${name}`, `%${versions.get(name) ?? name}`);
          return out;
        });
        into.push(...patched, ...bodyLines, `exit${n}:`);
        for (const [name, r] of phiNames) versions.set(name, r);
        return false;
      }
      case "forRange":
        emitStmt({ kind: "let", name: s.name, mutable: true, init: s.from }, into);
        return emitStmt({ kind: "while",
          cond: { kind: "binary", op: s.inclusive ? "<=" : "<",
            left: { kind: "name", name: s.name }, right: s.to },
          body: [...s.body, { kind: "assign", target: { kind: "name", name: s.name },
            op: "+=", value: { kind: "int", value: 1 } }] }, into);
      case "forC":
        if (s.init) emitStmt(s.init, into);
        return emitStmt({ kind: "while", cond: s.cond ?? { kind: "bool", value: true },
          body: [...s.body, ...(s.step ? [s.step] : [])] }, into);
      case "forEach":
        once("T2", "llvm/for-each", "for-each needs a memory layout"); return false;
      case "break": case "continue":
        once("T2", `llvm/${s.kind}`, `${s.kind} in while not in emit subset`);
        return false;
      case "comment": into.push(`  ; ${s.text}`); return false;
      case "native":
        into.push(s.lang === "llvm" ? `  ${s.source}` : `  ; slop T2 native ${s.lang}: ${s.source}`);
        return false;
    }
  };
  const terminated = emitStmts(d.body, lines);
  if (!terminated)
    lines.push(d.ret && d.ret.kind !== "void" ? `  ret ${ty(d.ret)} 0` : "  ret void");
  return lines;
}
export const llvmIr = definePreset({
  schema: "slop.preset/1", id: "lang/llvm-ir", name: "LLVM IR", extensions: ["ll"],
  semantics: SEM.asm, lift: liftLlvm, emit: emitLlvm,
});

// ================================================================= MLIR ====
function mlirType(src: string, once: Once): Type {
  const t = trim(src);
  if (/^i\d+$/.test(t)) {
    if (t !== "i64") once("T1", "mlir/int-width", `${t} lifted as IR int; width not in IR`);
    return t === "i1" ? T.bool : T.int;
  }
  if (t === "f64" || t === "f32" || t === "f16") {
    if (t !== "f64") once("T1", "mlir/float-width", `${t} lifted as IR float; width not in IR`);
    return T.float;
  }
  if (t === "index") { once("T1", "mlir/index", "index type lifted as int"); return T.int; }
  const mem = t.match(/^memref<[^x>]*x?([^>]+)>$/);
  if (mem) return T.array(mlirType(mem[1]!, once));
  if (t.startsWith("tensor<")) {
    once("T2", "mlir/tensor", "tensor type has no IR equivalent");
    return T.named("tensor");
  }
  if (t.startsWith("!")) return T.named(t.slice(1).split(".").pop()!);
  return T.named(t);
}
function liftMlir(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  const decls: Decl[] = [];
  runScans(source, [
    [/\baffine\./, "T2", "mlir/affine", "affine dialect (polyhedral) has no IR equivalent"],
    [/\bgpu\./, "T2", "mlir/gpu", "gpu dialect has no IR equivalent"],
    [/\btensor\./, "T2", "mlir/tensor-op", "tensor ops have no IR equivalent"],
    [/\bllvm\./, "T1", "mlir/llvm-dialect", "llvm dialect ops preserved as calls; dialect semantics not in IR"],
  ], once);
  let src = stripComments(source, ["//"], []);
  src = src.replace(/^\s*module\s*\{/, "").replace(/\}\s*$/, "");
  let rest = src;
  while (trim(rest).length) {
    rest = trim(rest);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^func\.func\s+@([A-Za-z_][\w.]*)\s*\(([^)]*)\)\s*(?:->\s*([^{]+?))?\s*\{/))) {
      const [, name, paramsSrc, retSrc] = m as unknown as
        [string, string, string, string | undefined];
      const [bodySrc, after] = takeBraced(rest.slice(m[0].length - 1));
      const params: Param[] = trim(paramsSrc) ? splitTop(paramsSrc, ",").map((p) => {
        const pm = trim(p).match(/^%([A-Za-z_][\w]*)\s*:\s*(.+)$/);
        return pm ? { name: pm[1]!, type: mlirType(pm[2]!, once) } : { name: trim(p) };
      }) : [];
      const ret = retSrc ? mlirType(trim(retSrc).replace(/^\(|\)$/g, ""), once) : T.void;
      const body = liftMlirBody(bodySrc, params, losses, once);
      if (params.length === 0 && body.length === 1 && body[0]!.kind === "return" &&
          body[0]!.value && (body[0]!.value.kind === "int" || body[0]!.value.kind === "float" ||
          body[0]!.value.kind === "bool")) {
        decls.push({ kind: "const", name, type: ret, exported: true, value: body[0]!.value });
      } else {
        decls.push({ kind: "fn", name, params, ret, exported: true, body });
      }
      rest = after; continue;
    }
    if ((m = rest.match(/^!([A-Za-z_][\w]*)\s*=\s*!llvm\.struct<\(\s*([^)]*)\)>/))) {
      const types = splitTop(m[2]!, ",").map((t) => mlirType(t, once));
      once("T1", "mlir/struct-fields", "struct field names synthesized f0..");
      decls.push({ kind: "struct", name: m[1]!, exported: true,
        fields: types.map((type, i) => ({ name: `f${i}`, type })) });
      rest = rest.slice(m[0].length); continue;
    }
    const nl = rest.indexOf("\n");
    const chunk = nl >= 0 ? rest.slice(0, nl) : rest;
    if (trim(chunk)) decls.push(nativeDecl(losses, "mlir", "decl", chunk,
      "unrecognised MLIR declaration"));
    rest = nl >= 0 ? rest.slice(nl + 1) : "";
  }
  return { module: { decls }, losses };
}
function liftMlirBody(src: string, params: Param[], losses: Losses, once: Once): Stmt[] {
  const env = new Map<string, Expr>();
  for (const p of params) env.set(p.name, { kind: "name", name: p.name });
  const allocs = new Set<string>();
  const value = (s: string): Expr => {
    const t = trim(s);
    if (t.startsWith("%")) return env.get(t.slice(1)) ?? { kind: "name", name: t.slice(1) };
    if (/^-?\d+$/.test(t)) return { kind: "int", value: parseInt(t) };
    if (/^-?\d+\.\d+$/.test(t)) return { kind: "float", value: parseFloat(t) };
    if (t === "true") return { kind: "bool", value: true };
    if (t === "false") return { kind: "bool", value: false };
    return { kind: "name", name: t };
  };
  const BIN: Record<string, string> = {
    addi: "+", subi: "-", muli: "*", divsi: "/", remsi: "%", andi: "&",
    ori: "|", xori: "^", shli: "<<", shrsi: ">>",
    addf: "+", subf: "-", mulf: "*", divf: "/",
  };
  const exec = (bodySrc: string): Stmt[] => {
    const out: Stmt[] = [];
    let rest = trim(bodySrc);
    while (rest.length) {
      rest = trim(rest);
      if (!rest) break;
      let m: RegExpMatchArray | null;
      // scf.if %c -> (i64) { ... } else { ... }
      if ((m = rest.match(/^(?:%([\w]+)\s*=\s*)?scf\.if\s+(%\w+)\s*(?:->\s*\([^)]*\))?\s*\{/))) {
        const resultName = m[1];
        const cond = value(m[2]!);
        const [thenSrc, afterThen] = takeBraced(rest.slice(m[0].length - 1));
        let elseSrc = "";
        let tail = trim(afterThen);
        const elseM = tail.match(/^else\s*\{/);
        if (elseM) {
          const [e, a] = takeBraced(tail.slice(elseM[0].length - 1));
          elseSrc = e; tail = a;
        }
        const thenStmts = exec(thenSrc);
        const elseStmts = elseSrc ? exec(elseSrc) : [];
        const yieldVal = (ss: Stmt[]): Expr | undefined => {
          const y = ss.find((s) => s.kind === "return");
          return y?.kind === "return" ? y.value : undefined;
        };
        const thenYield = yieldVal(thenStmts), elseYield = yieldVal(elseStmts);
        const thenBody = thenStmts.filter((s) => s.kind !== "return");
        const elseBody = elseStmts.filter((s) => s.kind !== "return");
        if (resultName && thenYield && elseYield && !thenBody.length && !elseBody.length) {
          env.set(resultName, { kind: "call", callee: { kind: "name", name: "select" },
            args: [thenYield, elseYield, cond] });
        } else {
          out.push({ kind: "if", cond,
            then: thenYield && resultName
              ? [...thenBody, { kind: "assign", target: { kind: "name", name: resultName },
                  op: "=", value: thenYield }]
              : thenStmts,
            else: elseSrc ? (elseYield && resultName
              ? [...elseBody, { kind: "assign", target: { kind: "name", name: resultName },
                  op: "=", value: elseYield }]
              : elseStmts) : undefined });
          if (resultName) env.set(resultName, { kind: "name", name: resultName });
        }
        rest = tail; continue;
      }
      // scf.for %i = %lo to %hi step %s { ... }
      if ((m = rest.match(/^scf\.for\s+%([\w]+)\s*=\s*(%\w+|-?\d+)\s+to\s+(%\w+|-?\d+)\s+step\s+(%\w+|-?\d+)\s*(?:iter_args\([^)]*\)\s*->\s*\([^)]*\)\s*)?\{/))) {
        const [bodySrc2, after] = takeBraced(rest.slice(m[0].length - 1));
        const step = value(m[4]!);
        if (!(step.kind === "int" && step.value === 1))
          once("T2", "mlir/for-step", "scf.for step other than 1 has no IR for-range equivalent");
        env.set(m[1]!, { kind: "name", name: m[1]! });
        out.push({ kind: "forRange", name: m[1]!, from: value(m[2]!), to: value(m[3]!),
          body: exec(bodySrc2).filter((s) => s.kind !== "return") });
        rest = after; continue;
      }
      // scf.while : () -> () { cond; scf.condition(%c) } do { body; scf.yield }
      if ((m = rest.match(/^scf\.while\b[^{]*\{/))) {
        const [condSrc, afterCond] = takeBraced(rest.slice(m[0].length - 1));
        const doM = trim(afterCond).match(/^do\s*\{/);
        if (!doM) {
          once("T2", "mlir/while-form", "scf.while without do region not in subset");
          rest = afterCond; continue;
        }
        const [bodySrc2, after] = takeBraced(trim(afterCond).slice(doM[0].length - 1));
        const condStmts = exec(condSrc.replace(/scf\.condition\([^)]*\)[^\n]*/g, ""));
        void condStmts;
        const condM = condSrc.match(/scf\.condition\((%\w+)\)/);
        const cond = condM ? value(condM[1]!) : { kind: "bool", value: true } as Expr;
        out.push({ kind: "while", cond,
          body: exec(bodySrc2).filter((s) => s.kind !== "return") });
        rest = after; continue;
      }
      // one line
      const nl = rest.indexOf("\n");
      const line = trim(nl >= 0 ? rest.slice(0, nl) : rest);
      rest = nl >= 0 ? rest.slice(nl + 1) : "";
      if (!line) continue;
      if ((m = line.match(/^func\.return\s*(?:(%\w+|-?\d+)\s*:\s*[\w<>]+)?$/))) {
        out.push({ kind: "return", value: m[1] ? value(m[1]) : undefined });
        continue;
      }
      if ((m = line.match(/^scf\.yield\s*(?:(%\w+|-?\d+)\s*:\s*[\w<>]+)?$/))) {
        out.push({ kind: "return", value: m[1] ? value(m[1]) : undefined });
        continue;
      }
      if ((m = line.match(/^%([\w]+)\s*=\s*arith\.constant\s+(-?\d+(?:\.\d+)?|true|false)\s*:\s*[\w<>]+$/))) {
        env.set(m[1]!, value(m[2]!));
        continue;
      }
      if ((m = line.match(/^%([\w]+)\s*=\s*arith\.(\w+)\s+(%\w+|-?\d+),\s*(%\w+|-?\d+)\s*:\s*[\w<>]+$/))) {
        const op = BIN[m[2]!];
        if (op) {
          env.set(m[1]!, { kind: "binary", op, left: value(m[3]!), right: value(m[4]!) });
          continue;
        }
        if (["divui", "remui", "shrui"].includes(m[2]!)) {
          once("T1", "mlir/unsigned-op", `${m[2]} lifted as signed operation`);
          env.set(m[1]!, { kind: "binary",
            op: m[2] === "divui" ? "/" : m[2] === "remui" ? "%" : ">>",
            left: value(m[3]!), right: value(m[4]!) });
          continue;
        }
      }
      if ((m = line.match(/^%([\w]+)\s*=\s*arith\.cmpi\s+(\w+),\s*(%\w+|-?\d+),\s*(%\w+|-?\d+)\s*:\s*[\w<>]+$/))) {
        const pred: Record<string, string> = { eq: "==", ne: "!=", slt: "<", sle: "<=",
          sgt: ">", sge: ">=", ult: "<", ule: "<=", ugt: ">", uge: ">=" };
        if (/^u/.test(m[2]!)) once("T1", "mlir/unsigned-cmp", "unsigned cmpi lifted as signed");
        env.set(m[1]!, { kind: "binary", op: pred[m[2]!] ?? "==",
          left: value(m[3]!), right: value(m[4]!) });
        continue;
      }
      if ((m = line.match(/^%([\w]+)\s*=\s*arith\.(index_cast|extsi|extui|trunci|sitofp|fptosi)\s+(%\w+)\s*:\s*[\w<>]+\s+to\s+[\w<>]+$/))) {
        once("T1", "mlir/conversion", `${m[2]} lifted as identity; width not in IR`);
        env.set(m[1]!, value(m[3]!));
        continue;
      }
      if ((m = line.match(/^(?:%([\w]+)\s*=\s*)?func\.call\s+@([\w.]+)\(([^)]*)\)\s*:\s*\(([^)]*)\)\s*->\s*[\w<>]+$/))) {
        const args = trim(m[3]!) ? splitTop(m[3]!, ",").map(value) : [];
        const call: Expr = { kind: "call", callee: { kind: "name", name: m[2]! }, args };
        if (m[1]) env.set(m[1], call);
        else out.push({ kind: "expr", expr: call });
        continue;
      }
      if ((m = line.match(/^%([\w]+)\s*=\s*memref\.alloca\(\)\s*:\s*memref<[\w<>]+>$/))) {
        allocs.add(m[1]!);
        env.set(m[1]!, { kind: "name", name: m[1]! });
        out.push({ kind: "let", name: m[1]!, type: T.int, mutable: true });
        once("T1", "mlir/alloca", "memref.alloca lifted as local variable; layout not in IR");
        continue;
      }
      if ((m = line.match(/^memref\.store\s+(%\w+|-?\d+),\s*%([\w]+)\[\]\s*:\s*memref<[\w<>]+>$/))) {
        out.push({ kind: "assign", target: { kind: "name", name: m[2]! }, op: "=",
          value: value(m[1]!) });
        continue;
      }
      if ((m = line.match(/^%([\w]+)\s*=\s*memref\.load\s+%([\w]+)\[\]\s*:\s*memref<[\w<>]+>$/))) {
        env.set(m[1]!, { kind: "name", name: m[2]! });
        continue;
      }
      if (/memref\.(load|store)/.test(line)) {
        once("T2", "mlir/memory", "memref load/store with indices has no IR equivalent");
        out.push({ kind: "native", source: line, lang: "mlir" });
        continue;
      }
      if (/^scf\.condition/.test(line)) continue;
      once("T2", "mlir/op", `op not in lifted subset: ${line}`);
      out.push({ kind: "native", source: line, lang: "mlir" });
    }
    return out;
  };
  return exec(src);
}
function emitMlir(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "mlir", string: false, float: true, map: false,
    widthNote: "IR int/float emitted as i64/f64; width not in IR" }, losses);
  const ty = (t?: Type) => typeStr(t, {
    int: "i64", float: "f64", bool: "i1", void: "i64", string: "i64", any: "i64",
    arrayOf: (of) => `memref<4x${of}>`, optionOf: (of) => of, mapOf: () => "memref<i64>",
  });
  const out: string[] = ["module {"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        once("T1", "mlir/import", "import dropped"); break;
      case "const": {
        once("T1", "mlir/const-as-fun", "const emitted as zero-arg func.func");
        const v = d.value.kind === "int" || d.value.kind === "float" ? d.value.value
          : d.value.kind === "bool" ? String(d.value.value) : "0";
        out.push(`  func.func @${d.name}() -> ${ty(d.type)} {`);
        out.push(`    %c = arith.constant ${v} : ${ty(d.type)}`);
        out.push(`    func.return %c : ${ty(d.type)}`);
        out.push("  }");
        break;
      }
      case "struct":
        once("T1", "mlir/struct-fields", "struct emitted as !llvm.struct; field names not in MLIR type");
        out.push(`  !${d.name} = !llvm.struct<(${d.fields.map((f) => ty(f.type)).join(", ")})>`);
        break;
      case "enum":
        once("T1", "mlir/enum", "enum emitted as zero-arg constant functions");
        d.variants.forEach((v, i) => {
          out.push(`  func.func @${v}() -> i64 {`);
          out.push(`    %c = arith.constant ${i} : i64`);
          out.push("    func.return %c : i64");
          out.push("  }");
        });
        break;
      case "alias":
        out.push(`  !${d.name} = !llvm.struct<(${ty(d.type)})>`); break;
      case "comment": out.push(`  // ${d.text}`); break;
      case "native":
        out.push(d.lang === "mlir" ? `  ${d.source}` : `  // slop T2 native ${d.lang}: ${d.source}`);
        break;
      case "doc": once("T2", "mlir/doc", "doc decl has no MLIR equivalent"); break;
      case "fn": {
        out.push(`  func.func @${d.name}(${d.params.map((p) =>
          `%${p.name}: ${ty(p.type)}`).join(", ")})${d.ret && d.ret.kind !== "void"
          ? ` -> ${ty(d.ret)}` : ""} {`);
        out.push(...emitMlirBody(d, ty, once).map((l) => "  " + l));
        out.push("  }");
        break;
      }
    }
  }
  out.push("}");
  return { code: out.join("\n") + "\n", losses };
}
function emitMlirBody(d: Extract<Decl, { kind: "fn" }>,
  ty: (t?: Type) => string, once: Once): string[] {
  const lines: string[] = [];
  let counter = 0;
  const fresh = () => `v${counter++}`;
  const mutable = new Set<string>();
  walk(d.body, (o) => {
    if (o.kind === "let" && o.mutable) mutable.add(o.name as string);
    if (o.kind === "assign" && (o.target as Expr).kind === "name")
      mutable.add((o.target as { name: string }).name);
  });
  // assigned params need allocas
  for (const p of d.params) {
    if (mutable.has(p.name)) {
      lines.push(`  %${p.name}_slot = memref.alloca() : memref<i64>`);
      lines.push(`  memref.store %${p.name}, %${p.name}_slot[] : memref<i64>`);
    }
  }
  const slotOf = (name: string) =>
    d.params.some((p) => p.name === name) ? `${name}_slot` : name;
  const evalExpr = (e: Expr, into: string[]): string => {
    switch (e.kind) {
      case "int": case "float": {
        const r = fresh();
        into.push(`  %${r} = arith.constant ${e.value} : ${e.kind === "float" ? "f64" : "i64"}`);
        return `%${r}`;
      }
      case "bool": {
        const r = fresh();
        into.push(`  %${r} = arith.constant ${e.value} : i1`);
        return `%${r}`;
      }
      case "name": {
        if (mutable.has(e.name)) {
          const r = fresh();
          into.push(`  %${r} = memref.load %${slotOf(e.name)}[] : memref<i64>`);
          return `%${r}`;
        }
        return `%${e.name}`;
      }
      case "unary": {
        const v = evalExpr(e.expr, into);
        const r = fresh();
        if (e.op === "-") {
          const z = fresh();
          into.push(`  %${z} = arith.constant 0 : i64`);
          into.push(`  %${r} = arith.subi %${z}, ${v} : i64`);
        } else if (e.op === "!") {
          const z = fresh();
          into.push(`  %${z} = arith.constant 0 : i64`);
          into.push(`  %${r} = arith.cmpi eq, ${v}, %${z} : i64`);
        } else if (e.op === "~") {
          const z = fresh();
          into.push(`  %${z} = arith.constant -1 : i64`);
          into.push(`  %${r} = arith.xori ${v}, %${z} : i64`);
        } else once("T2", "mlir/unary", `unary ${e.op} not in subset`);
        return `%${r}`;
      }
      case "binary": {
        const l = evalExpr(e.left, into), r0 = evalExpr(e.right, into);
        const r = fresh();
        const BIN: Record<string, string> = { "+": "addi", "-": "subi", "*": "muli",
          "/": "divsi", "%": "remsi", "&": "andi", "|": "ori", "^": "xori",
          "<<": "shli", ">>": "shrsi" };
        const CMP: Record<string, string> = { "==": "eq", "!=": "ne", "<": "slt",
          "<=": "sle", ">": "sgt", ">=": "sge" };
        if (BIN[e.op]) into.push(`  %${r} = arith.${BIN[e.op]} ${l}, ${r0} : i64`);
        else if (CMP[e.op]) into.push(`  %${r} = arith.cmpi ${CMP[e.op]}, ${l}, ${r0} : i64`);
        else if (e.op === "&&" || e.op === "||") {
          const a = fresh(), b = fresh(), z = fresh();
          into.push(`  %${z} = arith.constant 0 : i64`);
          into.push(`  %${a} = arith.cmpi ne, ${l}, %${z} : i64`);
          into.push(`  %${b} = arith.cmpi ne, ${r0}, %${z} : i64`);
          into.push(`  %${r} = arith.${e.op === "&&" ? "andi" : "ori"} %${a}, %${b} : i1`);
        } else once("T2", "mlir/operator", `operator ${e.op} not in subset`);
        return `%${r}`;
      }
      case "call": {
        if (e.callee.kind === "name" && e.callee.name === "select" && e.args.length === 3) {
          const c = evalExpr(e.args[2]!, into);
          const thenLines: string[] = [], elseLines: string[] = [];
          const a = evalExpr(e.args[0]!, thenLines);
          const b = evalExpr(e.args[1]!, elseLines);
          const r = fresh();
          into.push(`  %${r} = scf.if ${c} -> (i64) {`);
          into.push(...thenLines.map((l) => "  " + l));
          into.push(`    scf.yield ${a} : i64`);
          into.push("  } else {");
          into.push(...elseLines.map((l) => "  " + l));
          into.push(`    scf.yield ${b} : i64`);
          into.push("  }");
          return `%${r}`;
        }
        if (e.callee.kind !== "name") {
          once("T2", "mlir/indirect-call", "indirect call not in subset"); return "%v0";
        }
        const args = e.args.map((a) => evalExpr(a, into));
        const r = fresh();
        into.push(`  %${r} = func.call @${e.callee.name}(${args.join(", ")}) : (${args.map(() => "i64").join(", ")}) -> i64`);
        return `%${r}`;
      }
      default:
        once("T2", "mlir/expr", `${e.kind} expression cannot emit as MLIR`);
        return "%v0";
    }
  };
  const emitStmts = (ss: Stmt[], into: string[]): boolean => {
    for (const s of ss) if (emitStmt(s, into)) return true;
    return false;
  };
  const emitStmt = (s: Stmt, into: string[]): boolean => {
    switch (s.kind) {
      case "let": {
        if (s.mutable) {
          into.push(`  %${s.name} = memref.alloca() : memref<i64>`);
          if (s.init) {
            const v = evalExpr(s.init, into);
            into.push(`  memref.store ${v}, %${s.name}[] : memref<i64>`);
          }
        } else if (s.init) {
          const v = evalExpr(s.init, into);
          into.push(`  %${s.name} = arith.addi ${v}, %${fresh()} : i64`);
          // NOTE: replaced below by direct alias via constant 0
          into.pop();
          const z = fresh();
          into.push(`  %${z} = arith.constant 0 : i64`);
          into.push(`  %${s.name} = arith.addi ${v}, %${z} : i64`);
        }
        return false;
      }
      case "assign": {
        if (s.target.kind !== "name") {
          once("T2", "mlir/assign-target", "assignment to member/index needs memory");
          return false;
        }
        const value = s.op === "=" ? s.value
          : { kind: "binary", op: s.op.slice(0, -1), left: s.target, right: s.value } as Expr;
        const v = evalExpr(value, into);
        into.push(`  memref.store ${v}, %${slotOf(s.target.name)}[] : memref<i64>`);
        return false;
      }
      case "return":
        into.push(s.value
          ? `  func.return ${evalExpr(s.value, into)} : ${ty(d.ret)}`
          : "  func.return");
        return true;
      case "expr": evalExpr(s.expr, into); return false;
      case "if": {
        const cond = evalExpr(s.cond, into);
        const thenLines: string[] = [], elseLines: string[] = [];
        const thenTerm = emitStmts(s.then, thenLines);
        const elseTerm = s.else ? emitStmts(s.else, elseLines) : false;
        if (thenTerm && elseTerm) {
          // both return: scf.if with yields is not valid for func.return;
          // emit as scf.if returning value then func.return
          once("T1", "mlir/if-return", "if/else returns emitted as scf.if yield + func.return");
        }
        into.push(`  scf.if ${cond} {`);
        into.push(...thenLines.map((l) => "  " + l));
        if (s.else) {
          into.push("  } else {");
          into.push(...elseLines.map((l) => "  " + l));
        }
        into.push("  }");
        return thenTerm && elseTerm;
      }
      case "while": {
        into.push("  scf.while : () -> () {");
        const condLines: string[] = [];
        const cond = evalExpr(s.cond, condLines);
        into.push(...condLines.map((l) => "  " + l));
        into.push(`    scf.condition(${cond})`);
        into.push("  } do {");
        const bodyLines: string[] = [];
        emitStmts(s.body, bodyLines);
        into.push(...bodyLines.map((l) => "  " + l));
        into.push("    scf.yield");
        into.push("  }");
        return false;
      }
      case "forRange": {
        const lo = evalExpr(s.from, into);
        const hi = evalExpr(s.to, into);
        const step = fresh();
        into.push(`  %${step} = arith.constant 1 : index`);
        const loIdx = fresh(), hiIdx = fresh();
        into.push(`  %${loIdx} = arith.index_cast ${lo} : i64 to index`);
        into.push(`  %${hiIdx} = arith.index_cast ${hi} : i64 to index`);
        into.push(`  scf.for %${s.name} = %${loIdx} to %${hiIdx} step %${step} {`);
        const bodyLines: string[] = [];
        emitStmts(s.body, bodyLines);
        into.push(...bodyLines.map((l) => "  " + l));
        into.push("  }");
        if (s.inclusive)
          once("T1", "mlir/for-inclusive", "inclusive for-range emitted as scf.for (exclusive upper bound)");
        return false;
      }
      case "forC":
        if (s.init) emitStmt(s.init, into);
        return emitStmt({ kind: "while", cond: s.cond ?? { kind: "bool", value: true },
          body: [...s.body, ...(s.step ? [s.step] : [])] }, into);
      case "forEach":
        once("T2", "mlir/for-each", "for-each needs a memory layout"); return false;
      case "break": case "continue":
        once("T2", `mlir/${s.kind}`, `${s.kind} in scf.while not in emit subset`);
        return false;
      case "comment": into.push(`  // ${s.text}`); return false;
      case "native":
        into.push(s.lang === "mlir" ? `  ${s.source}` : `  // slop T2 native ${s.lang}: ${s.source}`);
        return false;
    }
  };
  const terminated = emitStmts(d.body, lines);
  if (!terminated)
    lines.push(d.ret && d.ret.kind !== "void"
      ? `  %r = arith.constant 0 : ${ty(d.ret)}\n  func.return %r : ${ty(d.ret)}`
      : "  func.return");
  return lines;
}
export const mlir = definePreset({
  schema: "slop.preset/1", id: "lang/mlir", name: "MLIR", extensions: ["mlir"],
  semantics: SEM.asm, lift: liftMlir, emit: emitMlir,
});

export const hardware2Presets = [spinalhdl, amaranth, bluespec, riscv, llvmIr, mlir];

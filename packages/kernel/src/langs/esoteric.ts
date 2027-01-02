// Esoteric presets. Machine models are lifted EXPLICITLY to IR, never
// pattern-matched into idioms:
//   tape  (Brainfuck/Ook!):  let tape = [0]*30000; let ptr = 0; cell ops are
//          tape[ptr] = (tape[ptr] +/- n) % 256, loops while tape[ptr] != 0.
//          Brainfuck <-> Ook! is exact (same tape IR both ways).
//   stack (Whitespace/Befunge/FALSE/GolfScript/CJam/Chicken/Underload):
//          let stack = []; push = stack.append(x), pop = stack.pop(),
//          binary op = _b = stack.pop(); _a = stack.pop();
//                      stack.append(_a <op> _b).  Emitters pattern-match
//          exactly these shapes back; anything else refuses T2.
//   Whitespace is a stack+heap machine, NOT a tape machine: it lifts to the
//   stack IR above (heap = {}), and tape IR compiles TO Whitespace exactly
//   (ptr in heap[0], cells in heap[ptr+1]). The reverse (general stack/heap
//   -> tape) refuses T2 instead of pretending.
//   statement (LOLCODE/ArnoldC/Rockstar/INTERCAL/HQ9+): ordinary IR stmts.
//   combinatory (Unlambda/Lazy K/Binary Lambda): apply(f, x) call trees.
// Every preset names its subset; outside it = T2 refusal, never a guess.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewStmt as Stmt} from "../ir";
import { Losses } from "../loss";
import { definePreset, type Semantics } from "../preset";

// ---------- IR builders ----------
const int = (value: number): Expr => ({ kind: "int", value });
const str = (value: string): Expr => ({ kind: "string", value });
const name = (n: string): Expr => ({ kind: "name", name: n });
const bin = (op: string, left: Expr, right: Expr): Expr =>
  ({ kind: "binary", op, left, right });
const call = (fn: string, ...args: Expr[]): Expr =>
  ({ kind: "call", callee: name(fn), args });
const idx = (o: Expr, i: Expr): Expr => ({ kind: "index", object: o, index: i });
const letS = (n: string, init?: Expr): Stmt =>
  ({ kind: "let", name: n, mutable: true, init });
const asg = (target: Expr, value: Expr): Stmt =>
  ({ kind: "assign", target, op: "=", value });
const exprS = (e: Expr): Stmt => ({ kind: "expr", expr: e });
const main = (body: Stmt[], extra: Decl[] = []): Module =>
  ({ decls: [...extra, { kind: "fn", name: "_main", params: [], body }] });
const mainBody = (m: Module): Stmt[] | null => {
  const fns = m.decls.filter((d) => d.kind === "fn");
  if (m.decls.some((d) => d.kind !== "fn" && d.kind !== "comment")) return null;
  if (fns.length === 1 && fns[0]!.kind === "fn") return fns[0]!.body;
  return null;
};
const isName = (e: Expr, n?: string): e is Extract<Expr, { kind: "name" }> =>
  e.kind === "name" && (n === undefined || e.name === n);
const isCall = (e: Expr, fn: string) =>
  e.kind === "call" && isName(e.callee, fn);
const SEM = (p: Partial<Semantics>): Semantics => ({
  intOverflow: "bigint", division: "trunc", truthiness: "c-like",
  null: "null", string: "bytes", async: "none", memory: "manual", ...p,
});

// ---------- tape core (Brainfuck / Ook!) ----------
type TapeOp = { op: string; n: number } | { loop: TapeOp[] };
const cell = () => idx(name("tape"), name("ptr"));

function tapeLift(ops: TapeOp[], losses: Losses, lang: string): Module {
  let ioNoted = false;
  const body = (os: TapeOp[]): Stmt[] => os.map((o): Stmt => {
    if ("loop" in o) return { kind: "while", cond: bin("!=", cell(), int(0)), body: body(o.loop) };
    switch (o.op) {
      case ">": return asg(name("ptr"), bin("+", name("ptr"), int(o.n)));
      case "<": return asg(name("ptr"), bin("-", name("ptr"), int(o.n)));
      case "+": return asg(cell(), bin("%", bin("+", cell(), int(o.n)), int(256)));
      case "-": return asg(cell(), bin("%", bin("-", cell(), int(o.n)), int(256)));
      case ".": if (!ioNoted) { ioNoted = true; losses.t1(`${lang}/char-io`,
        "byte output lowered to print(chr(cell)); targets may add a newline, byte input is read_char()"); }
        return exprS(call("print", call("chr", cell())));
      case ",": if (!ioNoted) { ioNoted = true; losses.t1(`${lang}/char-io`,
        "byte input lowered to ord(read_char()); EOF behaviour is target-defined"); }
        return asg(cell(), call("ord", call("read_char")));
      default: throw new Error(`tape op ${o.op}`);
    }
  });
  return main([letS("tape", bin("*", { kind: "array", items: [int(0)] }, int(30000))),
    letS("ptr", int(0)), ...body(ops)]);
}

/** Parse a flat op string into nested tape ops, coalescing runs. */
function tapeParse(flat: string, losses: Losses, lang: string): TapeOp[] {
  const root: TapeOp[] = []; const stack: TapeOp[][] = [root];
  for (const c of flat) {
    const cur = stack[stack.length - 1]!;
    if (c === "[") { const inner: TapeOp[] = []; cur.push({ loop: inner }); stack.push(inner); }
    else if (c === "]") {
      if (stack.length === 1) losses.t2(`${lang}/unbalanced`, "']' without matching '['");
      else stack.pop();
    } else {
      const last = cur[cur.length - 1];
      if ("<>+-".includes(c) && last && "op" in last && last.op === c) last.n++;
      else cur.push({ op: c, n: 1 });
    }
  }
  if (stack.length > 1) losses.t2(`${lang}/unbalanced`, "'[' without matching ']'");
  return root;
}

/** Recognize tape IR back into ops. Returns null (+T2s) if not tape-shaped. */
function tapeMatch(m: Module, losses: Losses, lang: string): TapeOp[] | null {
  const body = mainBody(m);
  if (!body) { losses.t2(`${lang}/emit`, "only a single _main tape program emits here"); return null; }
  let ok = true;
  const delta = (e: Expr, base: (x: Expr) => boolean): number | null => {
    if (e.kind === "binary" && (e.op === "+" || e.op === "-") && base(e.left) &&
        e.right.kind === "int") return e.op === "+" ? e.right.value : -e.right.value;
    return null;
  };
  const isCell = (e: Expr) => e.kind === "index" && isName(e.object, "tape") && isName(e.index, "ptr");
  const walk = (ss: Stmt[]): TapeOp[] => {
    const out: TapeOp[] = [];
    for (const s of ss) {
      if (s.kind === "let" && (s.name === "tape" || s.name === "ptr")) continue;
      if (s.kind === "comment") continue;
      if (s.kind === "assign" && isName(s.target, "ptr")) {
        const d = delta(s.value, (x) => isName(x, "ptr"));
        if (d !== null && d !== 0) { out.push({ op: d > 0 ? ">" : "<", n: Math.abs(d) }); continue; }
      }
      if (s.kind === "assign" && isCell(s.target)) {
        const v = s.value;
        if (v.kind === "binary" && v.op === "%" && v.right.kind === "int" && v.right.value === 256) {
          const d = delta(v.left, isCell);
          if (d !== null && d !== 0) { out.push({ op: d > 0 ? "+" : "-", n: Math.abs(d) }); continue; }
        }
        if (isCall(v, "ord") && v.kind === "call" && v.args[0] &&
            isCall(v.args[0], "read_char")) { out.push({ op: ",", n: 1 }); continue; }
      }
      if (s.kind === "expr" && isCall(s.expr, "print") && s.expr.kind === "call" &&
          s.expr.args[0] && isCall(s.expr.args[0], "chr") &&
          s.expr.args[0].kind === "call" && s.expr.args[0].args[0] &&
          isCell(s.expr.args[0].args[0])) { out.push({ op: ".", n: 1 }); continue; }
      if (s.kind === "while" && s.cond.kind === "binary" && s.cond.op === "!=" &&
          isCell(s.cond.left) && s.cond.right.kind === "int" &&
          s.cond.right.value === 0) { out.push({ loop: walk(s.body) }); continue; }
      ok = false;
      losses.t2(`${lang}/emit`, `statement is not a tape operation: ${s.kind}`);
    }
    return out;
  };
  const ops = walk(body);
  return ok ? ops : null;
}
const tapeFlat = (ops: TapeOp[]): string => ops.map((o) =>
  "loop" in o ? `[${tapeFlat(o.loop)}]` : o.op.repeat(o.n)).join("");

/** Literal-output program -> tape ops: print("…") / print(chr(n)) /
 *  print(n) / let x = n; print(chr(x)). One cell, shortest +/- delta
 *  (mod 256) per byte. Returns null if any statement is not literal. */
function tapeLiteralPrint(m: Module): string | null {
  const body = mainBody(m);
  if (!body) return null;
  const vars = new Map<string, number>();
  let out = "", cellVal = 0, any = false;
  const emitByte = (b: number) => {
    const target = ((b % 256) + 256) % 256;
    const up = (target - cellVal + 256) % 256;
    out += up <= 128 ? "+".repeat(up) : "-".repeat(256 - up);
    out += "."; cellVal = target; any = true;
  };
  for (const s of body) {
    if (s.kind === "comment") continue;
    if ((s.kind === "let" || s.kind === "assign")) {
      const n = s.kind === "let" ? s.name
        : s.target.kind === "name" ? s.target.name : null;
      const v = s.kind === "let" ? s.init : s.value;
      if (n && v?.kind === "int") { vars.set(n, v.value); continue; }
      return null;
    }
    if (s.kind === "expr" && isCall(s.expr, "print") && s.expr.kind === "call") {
      const a = s.expr.args[0];
      if (a?.kind === "string") {
        if ([...a.value].some((ch) => ch.codePointAt(0)! > 255)) return null;
        for (const ch of a.value) emitByte(ch.codePointAt(0)!); continue; }
      if (a?.kind === "int") { for (const ch of String(a.value)) emitByte(ch.codePointAt(0)!); continue; }
      if (a && isCall(a, "chr") && a.kind === "call") {
        const v = a.args[0];
        if (v?.kind === "int" && v.value >= 0 && v.value <= 255) { emitByte(v.value); continue; }
        if (v?.kind === "name" && vars.has(v.name) &&
            vars.get(v.name)! >= 0 && vars.get(v.name)! <= 255) { emitByte(vars.get(v.name)!); continue; }
      }
      return null;
    }
    if (s.kind === "return" && !s.value) continue;
    return null;
  }
  return any ? out : null;
}

export const brainfuck = definePreset({
  schema: "slop.preset/1", id: "lang/brainfuck", name: "Brainfuck",
  extensions: ["bf", "b"], semantics: SEM({ intOverflow: "wrap" }),
  lift(source) {
    const losses = new Losses();
    return { module: tapeLift(tapeParse(source.replace(/[^><+\-.,[\]]/g, ""), losses, "brainfuck"), losses, "brainfuck"), losses };
  },
  emit(module) {
    const losses = new Losses();
    const ops = tapeMatch(module, losses, "brainfuck");
    if (ops) return { code: tapeFlat(ops) + "\n", losses };
    const lit = tapeLiteralPrint(module);
    if (lit !== null) return { code: lit + "\n", losses: new Losses() };
    return { code: "", losses };
  },
});

const OOK: Record<string, string> = {
  ".?": ">", "?.": "<", "..": "+", "!!": "-", "!.": ".", ".!": ",", "!?": "[", "?!": "]",
};
const OOK_REV: Record<string, string> = Object.fromEntries(
  Object.entries(OOK).map(([k, v]) => [v, k]));
export const ook = definePreset({
  schema: "slop.preset/1", id: "lang/ook", name: "Ook!", extensions: ["ook"],
  semantics: SEM({ intOverflow: "wrap" }),
  lift(source) {
    const losses = new Losses();
    const toks = [...source.matchAll(/Ook([.!?])/g)].map((m) => m[1]!);
    if (toks.length % 2) losses.t2("ook/odd", "odd number of Ook tokens");
    let flat = "";
    for (let i = 0; i + 1 < toks.length; i += 2) {
      const op = OOK[toks[i]! + toks[i + 1]!];
      if (!op) losses.t2("ook/pair", `Ook pair ${toks[i]}${toks[i + 1]} is not an instruction`);
      else flat += op;
    }
    if (!toks.length && source.trim()) losses.t2("ook/empty", "no Ook tokens in source");
    return { module: tapeLift(tapeParse(flat, losses, "ook"), losses, "ook"), losses };
  },
  emit(module) {
    const losses = new Losses();
    const ops = tapeMatch(module, losses, "ook");
    const flat = ops ? tapeFlat(ops) : tapeLiteralPrint(module);
    if (flat === null) return { code: "", losses };
    const words = [...flat].map((c) => {
      const p = OOK_REV[c]!; return `Ook${p[0]} Ook${p[1]}`;
    });
    return { code: words.join(" ") + "\n", losses: ops ? losses : new Losses() };
  },
});

// ---------- stack core ----------
const popCall = (): Expr => ({ kind: "call",
  callee: { kind: "member", object: name("stack"), name: "pop" }, args: [] });
const pushS = (e: Expr): Stmt => exprS({ kind: "call",
  callee: { kind: "member", object: name("stack"), name: "append" }, args: [e] });
const top = (back = 0): Expr => idx(name("stack"),
  back === 0 ? bin("-", call("len", name("stack")), int(1))
             : bin("-", bin("-", call("len", name("stack")), int(1)), int(back)));
const popTo = (n: string): Stmt => asg(name(n), popCall());
const stackPrologue = (heap = false): Stmt[] => [
  letS("stack", { kind: "array", items: [] }),
  ...(heap ? [letS("heap", { kind: "map", entries: [] })] : []),
  letS("_a", int(0)), letS("_b", int(0)),
];
const binOpS = (op: string): Stmt[] =>
  [popTo("_b"), popTo("_a"), pushS(bin(op, name("_a"), name("_b")))];
const cmpS = (op: string): Stmt[] =>
  [popTo("_b"), popTo("_a"), pushS(call("int", bin(op, name("_a"), name("_b"))))];
const dupS = (): Stmt => pushS(top());
const swapS = (): Stmt[] => [popTo("_a"), popTo("_b"), pushS(name("_a")), pushS(name("_b"))];
const rotS = (): Stmt[] => [popTo("_c"), popTo("_b"), popTo("_a"),
  pushS(name("_b")), pushS(name("_c")), pushS(name("_a"))];

const isPop = (s: Stmt | undefined): string | null =>
  s?.kind === "assign" && s.target.kind === "name" && s.value.kind === "call" &&
  s.value.callee.kind === "member" && isName(s.value.callee.object, "stack") &&
  s.value.callee.name === "pop" ? s.target.name : null;
const pushArg = (s: Stmt | undefined): Expr | null =>
  s?.kind === "expr" && s.expr.kind === "call" && s.expr.callee.kind === "member" &&
  isName(s.expr.callee.object, "stack") && s.expr.callee.name === "append"
    ? s.expr.args[0] ?? null : null;
const isTop = (e: Expr, back = 0): boolean =>
  JSON.stringify(e) === JSON.stringify(top(back));

/** Per-language stack-op spellings. Missing spelling = T2 on emit. */
type StackOps = {
  lang: string;
  push(e: Expr, losses: Losses): string | null;   // literal/var/block push
  dup?: string; swap?: string; drop?: string; rot?: string;
  binop?: Record<string, string>;                  // IR op -> token
  printPop?: string; printCharPop?: string;        // pop+print int / char
  storePop?(varName: string): string | null;       // assign name = pop
  storeTop?(varName: string): string | null;       // assign name = top (no pop)
  recall?(varName: string): string | null;         // push(name) when not literal
  ifElse?(then: string, els: string): string | null;   // cond already pushed
  whileLoop?(condPush: string, body: string, until?: boolean): string | null;
  exec?: string;                                   // pop+execute block
  pick?: string;                                   // pop n, push stack[-1-n]
  joiner?: string;                                 // default " "
};

/** Emit stack-shaped IR stmts. Recursive for lambda bodies / if / while. */
function emitStack(ss: Stmt[], ops: StackOps, losses: Losses): string {
  const out: string[] = [];
  const bad = (what: string) => { losses.t2(`${ops.lang}/emit`, what); };
  const pushTok = (e: Expr): string | null => {
    if (e.kind === "name" && ops.recall) { const r = ops.recall(e.name); if (r) return r; }
    if (e.kind === "lambda" && Array.isArray(e.body))
      return ops.push({ ...e, body: e.body }, losses);
    return ops.push(e, losses);
  };
  for (let i = 0; i < ss.length; i++) {
    const s = ss[i]!;
    if (s.kind === "comment") continue;
    if (s.kind === "let" && ["stack", "heap", "_a", "_b", "_c"].includes(s.name)) continue;
    // binary op: _b=pop; _a=pop; push(_a op _b)  (also int(_a cmp _b))
    const p1 = isPop(s), p2 = isPop(ss[i + 1]);
    const pa = pushArg(ss[i + 2]);
    if (p1 && p2 && pa) {
      // FALSE booleans: push(0 - int(_a cmp _b))
      if (pa.kind === "binary" && pa.op === "-" && pa.left.kind === "int" &&
          pa.left.value === 0 && isCall(pa.right, "int") && pa.right.kind === "call") {
        const cmp = pa.right.args[0];
        if (cmp?.kind === "binary" && isName(cmp.left, p2) && isName(cmp.right, p1)) {
          const tok = ops.binop?.[cmp.op];
          if (tok) { out.push(tok); i += 2; continue; }
          bad(`no ${ops.lang} comparison ${cmp.op}`); i += 2; continue;
        }
      }
      const inner = isCall(pa, "int") && pa.kind === "call" ? pa.args[0]! : pa;
      if (inner.kind === "binary" && isName(inner.left, p2) && isName(inner.right, p1)) {
        const tok = ops.binop?.[inner.op];
        if (tok) { out.push(tok); i += 2; continue; }
        bad(`no ${ops.lang} operator for ${inner.op}`); i += 2; continue;
      }
      // swap: _a=pop; _b=pop; push(_a); push(_b)
      const pa2 = pushArg(ss[i + 3]);
      if (isName(pa, p1) && pa2 && isName(pa2, p2)) {
        if (ops.swap) out.push(ops.swap); else bad("swap");
        i += 3; continue;
      }
      // rot: _c=pop; _b=pop; _a=pop; push(_b); push(_c); push(_a)
      const p3 = isPop(ss[i + 2]);
      if (p3) {
        const q1 = pushArg(ss[i + 3]), q2 = pushArg(ss[i + 4]), q3 = pushArg(ss[i + 5]);
        if (q1 && q2 && q3 && isName(q1, p2) && isName(q2, p1) && isName(q3, p3)) {
          if (ops.rot) out.push(ops.rot); else bad("rot");
          i += 5; continue;
        }
      }
    }
    // unary: _a=pop; push(f(_a)) / push(_a op const) / push(op _a)
    if (p1 && pushArg(ss[i + 1])) {
      const raw = pushArg(ss[i + 1])!;
      const e = isCall(raw, "int") && raw.kind === "call" ? raw.args[0]! : raw;
      const un = e.kind === "unary" && isName(e.expr, p1) ? e.op
        : e.kind === "binary" && e.op === "-" && e.left.kind === "int" &&
            e.left.value === 0 && isName(e.right, p1) ? "neg"
        : e.kind === "call" && e.callee.kind === "name" && e.args[0] &&
            isName(e.args[0], p1) ? e.callee.name
        : e.kind === "binary" && isName(e.left, p1) && e.right.kind === "int"
          ? `${e.op}${e.right.value}` : null;
      const tok = un ? ops.binop?.[un] : undefined;
      if (tok) { out.push(tok); i += 1; continue; }
      if (un) { bad(`no ${ops.lang} unary ${un}`); i += 1; continue; }
    }
    // pick: _a=pop; push(stack[len(stack)-1-_a])
    if (p1 && pushArg(ss[i + 1])?.kind === "index") {
      const pa = pushArg(ss[i + 1]) as Extract<Expr, { kind: "index" }>;
      if (isName(pa.object, "stack") && pa.index.kind === "binary" &&
          pa.index.op === "-" && isName(pa.index.right, p1)) {
        if (ops.pick) out.push(ops.pick); else bad("pick");
        i += 1; continue;
      }
    }
    // print pop: _a=pop; print(_a) / print(chr(_a))
    const nxt = ss[i + 1];
    if (p1 && nxt?.kind === "expr" && isCall(nxt.expr, "print") && nxt.expr.kind === "call") {
      const a = nxt.expr.args[0];
      if (a && isName(a, p1)) {
        if (ops.printPop) out.push(ops.printPop); else bad("print");
        i += 1; continue;
      }
      if (a && isCall(a, "chr") && a.kind === "call" && a.args[0] && isName(a.args[0], p1)) {
        if (ops.printCharPop) out.push(ops.printCharPop); else bad("print char");
        i += 1; continue;
      }
    }
    // store: name = pop / name = top
    if (p1 && ops.storePop && !p1.startsWith("_")) {
      const t = ops.storePop(p1); if (t) { out.push(t); continue; }
    }
    if (s.kind === "assign" && s.target.kind === "name" && isTop(s.value) && ops.storeTop) {
      const t = ops.storeTop(s.target.name); if (t) { out.push(t); continue; }
    }
    // push literal / dup / recall
    const arg = pushArg(s);
    if (arg) {
      if (isTop(arg)) { if (ops.dup) out.push(ops.dup); else bad("dup"); continue; }
      const t = pushTok(arg);
      if (t !== null) { out.push(t); continue; }
      bad(`cannot push ${arg.kind}`); continue;
    }
    // drop: stack.pop() as expr
    if (s.kind === "expr" && s.expr.kind === "call" && s.expr.callee.kind === "member" &&
        isName(s.expr.callee.object, "stack") && s.expr.callee.name === "pop") {
      if (ops.drop) out.push(ops.drop); else bad("drop"); continue;
    }
    // exec: _a=pop; _a()
    if (p1 && nxt?.kind === "expr" && nxt.expr.kind === "call" && isName(nxt.expr.callee, p1)) {
      if (ops.exec) out.push(ops.exec); else bad("execute block");
      i += 1; continue;
    }
    // print(expr) -> push + print
    if (s.kind === "expr" && isCall(s.expr, "print") && s.expr.kind === "call" && s.expr.args[0]) {
      const t = pushTok(s.expr.args[0]);
      if (t !== null && ops.printPop) { out.push(t, ops.printPop); continue; }
      bad("print"); continue;
    }
    // let/assign name = expr -> push + store
    if ((s.kind === "let" || s.kind === "assign") &&
        (s.kind === "let" ? s.init : s.value) &&
        (s.kind === "let" ? true : s.target.kind === "name")) {
      const varName = s.kind === "let" ? s.name : (s.target as Extract<Expr, { kind: "name" }>).name;
      const val = (s.kind === "let" ? s.init : s.value)!;
      const t = pushTok(val);
      const st = ops.storePop?.(varName) ?? null;
      if (t !== null && st) { out.push(t, st); continue; }
      bad(`assign ${varName}`); continue;
    }
    // lift shape: _a=pop; if (_a != 0) {...} — cond was on the stack
    if (p1 && nxt?.kind === "if" && ops.ifElse && nxt.cond.kind === "binary" &&
        nxt.cond.op === "!=" && isName(nxt.cond.left, p1)) {
      const t = ops.ifElse(emitStack(nxt.then, ops, losses),
        nxt.else ? emitStack(nxt.else, ops, losses) : "");
      if (t !== null) { out.push(t); i += 1; continue; }
      bad("if"); i += 1; continue;
    }
    // lift shape: while (true) { cond...; _a=pop; if (_a==0) break; body... }
    if (s.kind === "while" && s.cond.kind === "bool" && s.cond.value && ops.whileLoop) {
      const brk = s.body.findIndex((x) => x.kind === "if" && x.then[0]?.kind === "break" &&
        x.cond.kind === "binary" && (x.cond.op === "==" || x.cond.op === "!=") &&
        isName(x.cond.left, isPop(s.body[s.body.indexOf(x) - 1]) ?? "") &&
        x.cond.right.kind === "int" && x.cond.right.value === 0);
      if (brk > 0 && isPop(s.body[brk - 1])) {
        const until = (s.body[brk] as Extract<Stmt, { kind: "if" }>).cond.kind === "binary" &&
          ((s.body[brk] as Extract<Stmt, { kind: "if" }>).cond as Extract<Expr, { kind: "binary" }>).op === "!=";
        const condTok = emitStack(s.body.slice(0, brk - 1), ops, losses);
        const t = ops.whileLoop(condTok, emitStack(s.body.slice(brk + 1), ops, losses), until);
        if (t !== null) { out.push(t); continue; }
      }
      bad("while"); continue;
    }
    if (s.kind === "if" && ops.ifElse) {
      const condTok = pushTok(s.cond);
      const then = emitStack(s.then, ops, losses);
      const els = s.else ? emitStack(s.else, ops, losses) : "";
      const t = condTok !== null ? ops.ifElse(then, els) : null;
      if (t !== null && condTok !== null) { out.push(condTok, t); continue; }
      bad("if"); continue;
    }
    if (s.kind === "while" && ops.whileLoop) {
      const condTok = pushTok(s.cond);
      const body = emitStack(s.body, ops, losses);
      const t = condTok !== null ? ops.whileLoop(condTok, body) : null;
      if (t !== null) { out.push(t); continue; }
      bad("while"); continue;
    }
    if (s.kind === "return" && !s.value) continue; // fall off the end
    bad(`statement ${s.kind} is not stack-shaped`);
  }
  return out.filter(Boolean).join(ops.joiner ?? " ");
}
function emitStackModule(m: Module, ops: StackOps, losses: Losses): string {
  const body = mainBody(m);
  if (!body) { losses.t2(`${ops.lang}/emit`, "only a single _main stack program emits here"); return ""; }
  return emitStack(body, ops, losses);
}

// ---------- Whitespace (stack + heap) ----------
const WS = { S: " ", T: "\t", L: "\n" };
const wsNum = (n: number): string => {
  const sign = n < 0 ? WS.T : WS.S;
  const bits = n === 0 ? "" : Math.abs(n).toString(2).split("").map((b) => b === "1" ? WS.T : WS.S).join("");
  return sign + bits + WS.L;
};
const wsLabel = (id: number): string =>
  id.toString(2).split("").map((b) => b === "1" ? WS.T : WS.S).join("") + WS.L;
const WS_OP = {
  push: (n: number) => WS.S + WS.S + wsNum(n),
  dup: WS.S + WS.L + WS.S, copy: (n: number) => WS.S + WS.T + WS.S + wsNum(n),
  slide: (n: number) => WS.S + WS.T + WS.L + wsNum(n),
  swap: WS.S + WS.L + WS.T, drop: WS.S + WS.L + WS.L,
  add: WS.T + WS.S + WS.S + WS.S, sub: WS.T + WS.S + WS.S + WS.T,
  mul: WS.T + WS.S + WS.S + WS.L, div: WS.T + WS.S + WS.T + WS.S,
  mod: WS.T + WS.S + WS.T + WS.T,
  store: WS.T + WS.T + WS.S, retrieve: WS.T + WS.T + WS.T,
  label: (id: number) => WS.L + WS.S + WS.S + wsLabel(id),
  jump: (id: number) => WS.L + WS.S + WS.L + wsLabel(id),
  jz: (id: number) => WS.L + WS.T + WS.S + wsLabel(id),
  jn: (id: number) => WS.L + WS.T + WS.T + wsLabel(id),
  ret: WS.L + WS.T + WS.L, end: WS.L + WS.L + WS.L,
  printChar: WS.T + WS.L + WS.S + WS.S, printInt: WS.T + WS.L + WS.S + WS.T,
  readChar: WS.T + WS.L + WS.T + WS.S, readInt: WS.T + WS.L + WS.T + WS.T,
};

export const whitespace = definePreset({
  schema: "slop.preset/1", id: "lang/whitespace", name: "Whitespace",
  extensions: ["ws"], semantics: SEM({}),
  lift(source) {
    const losses = new Losses();
    const src = source.replace(/[^ \t\n]/g, "");
    type Ins = { op: string; n?: number; lbl?: string };
    const prog: Ins[] = [];
    let i = 0;
    const readNum = (): number => {
      const sign = src[i++] === WS.T ? -1 : 1; let v = 0;
      while (i < src.length && src[i] !== WS.L) { v = v * 2 + (src[i] === WS.T ? 1 : 0); i++; }
      i++; return sign * v;
    };
    const readLabel = (): string => {
      let s = ""; while (i < src.length && src[i] !== WS.L) s += src[i++] === WS.T ? "1" : "0";
      i++; return s;
    };
    while (i < src.length) {
      const a = src[i]!, b = src[i + 1] ?? "", c = src[i + 2] ?? "";
      if (a === WS.S && b === WS.S) { i += 2; prog.push({ op: "push", n: readNum() }); }
      else if (a === WS.S && b === WS.L && c === WS.S) { i += 3; prog.push({ op: "dup" }); }
      else if (a === WS.S && b === WS.T && c === WS.S) { i += 3; prog.push({ op: "copy", n: readNum() }); }
      else if (a === WS.S && b === WS.L && c === WS.T) { i += 3; prog.push({ op: "swap" }); }
      else if (a === WS.S && b === WS.L && c === WS.L) { i += 3; prog.push({ op: "drop" }); }
      else if (a === WS.S && b === WS.T && c === WS.L) { i += 3; prog.push({ op: "slide", n: readNum() }); }
      else if (a === WS.T && b === WS.S) {
        const op = { [WS.S + WS.S]: "+", [WS.S + WS.T]: "-", [WS.S + WS.L]: "*",
          [WS.T + WS.S]: "/", [WS.T + WS.T]: "%" }[c + (src[i + 3] ?? "")];
        i += 4;
        if (!op) losses.t2("whitespace/arith", "unknown arithmetic instruction");
        else prog.push({ op: "bin", n: 0, lbl: op });
      }
      else if (a === WS.T && b === WS.T && c === WS.S) { i += 3; prog.push({ op: "store" }); }
      else if (a === WS.T && b === WS.T && c === WS.T) { i += 3; prog.push({ op: "retrieve" }); }
      else if (a === WS.T && b === WS.L) {
        const io = c + (src[i + 3] ?? ""); i += 4;
        const kind = { [WS.S + WS.S]: "printChar", [WS.S + WS.T]: "printInt",
          [WS.T + WS.S]: "readChar", [WS.T + WS.T]: "readInt" }[io];
        if (kind) prog.push({ op: kind });
        else losses.t2("whitespace/io", "unknown IO instruction");
      }
      else if (a === WS.L) {
        const kind = b + c;
        if (kind === WS.L + WS.L) { i += 3; prog.push({ op: "end" }); break; }
        i += 3;
        if (kind === WS.T + WS.L) { prog.push({ op: "ret" }); continue; }
        const lbl = readLabel();
        const op = { [WS.S + WS.S]: "label", [WS.S + WS.T]: "call",
          [WS.S + WS.L]: "jump", [WS.T + WS.S]: "jz", [WS.T + WS.T]: "jn" }[kind];
        if (op) prog.push({ op, lbl });
        else losses.t2("whitespace/parse", `unknown flow instruction at offset ${i}`);
      }
      else { losses.t2("whitespace/parse", `unrecognized instruction at offset ${i}`); break; }
    }
    // duplicate / undefined labels refuse rather than guess
    const labelAt = new Map<string, number>();
    prog.forEach((ins, k) => {
      if (ins.op === "label") {
        if (labelAt.has(ins.lbl!)) losses.t2("whitespace/label", `duplicate label ${ins.lbl || "0"}`);
        else labelAt.set(ins.lbl!, k);
      }
    });
    for (const ins of prog)
      if (["jump", "jz", "jn", "call"].includes(ins.op) && !labelAt.has(ins.lbl!))
        losses.t2("whitespace/label", `jump to undefined label ${ins.lbl || "0"}`);
    let divNoted = false, heapNoted = false;
    const simple = (ins: Ins): Stmt[] => {
      switch (ins.op) {
        case "push": return [pushS(int(ins.n!))];
        case "dup": return [dupS()];
        case "copy": return [pushS(top(ins.n!))];
        case "swap": return swapS();
        case "drop": return [exprS(popCall())];
        case "slide": return [popTo("_a"),
          ...Array.from({ length: Math.max(0, ins.n!) }, () => exprS(popCall())),
          pushS(name("_a"))];
        case "bin": {
          const op = ins.lbl!;
          if ((op === "/" || op === "%") && !divNoted) { divNoted = true;
            losses.t1("whitespace/int-division", "Whitespace division truncates; IR / may not in float targets"); }
          return binOpS(op);
        }
        case "store": return [popTo("_b"), popTo("_a"),
          asg(idx(name("heap"), name("_a")), name("_b"))];
        case "retrieve": {
          if (!heapNoted) { heapNoted = true;
            losses.t1("whitespace/heap-default", "retrieving an unset heap cell is implementation-defined (modeled as heap[addr])"); }
          return [popTo("_a"), pushS(idx(name("heap"), name("_a")))];
        }
        case "printChar": return [popTo("_a"), exprS(call("print", call("chr", name("_a"))))];
        case "printInt": return [popTo("_a"), exprS(call("print", name("_a")))];
        case "readChar": return [popTo("_a"),
          asg(idx(name("heap"), name("_a")), call("ord", call("read_char")))];
        case "readInt": return [popTo("_a"),
          asg(idx(name("heap"), name("_a")), call("read_int"))];
        default: return [];
      }
    };
    // Structure label flow where exact:
    //  label L … jz/jn E … jump L, label E  -> while-true + break-if
    //  label L … jump L                     -> while true (no exit)
    //  jz/jn L … [jump E, label L … label E] -> if / if-else (cond popped)
    // Anything else (call/ret, stray label/jump) refuses T2 by name.
    const structure = (lo: number, hi: number): Stmt[] => {
      const out: Stmt[] = [];
      let k = lo;
      const find = (from: number, pred: (ins: Ins) => boolean) => {
        for (let j = from; j < hi; j++) if (pred(prog[j]!)) return j;
        return -1;
      };
      while (k < hi) {
        const ins = prog[k]!;
        if (ins.op === "end") { k++; continue; }
        if (ins.op === "label") {
          const back = find(k + 1, (x) => x.op === "jump" && x.lbl === ins.lbl);
          if (back > k) {
            const exitLbl = prog[back + 1]?.op === "label" ? prog[back + 1]!.lbl : null;
            const exitJump = exitLbl === null ? -1
              : find(k + 1, (x) => (x.op === "jz" || x.op === "jn") && x.lbl === exitLbl);
            if (exitJump > k && exitJump < back) {
              const condStmts = structure(k + 1, exitJump);
              const bodyStmts = structure(exitJump + 1, back);
              const breakCond = prog[exitJump]!.op === "jz"
                ? bin("==", name("_a"), int(0)) : bin("<", name("_a"), int(0));
              out.push({ kind: "while", cond: { kind: "bool", value: true }, body: [
                ...condStmts, popTo("_a"),
                { kind: "if", cond: breakCond, then: [{ kind: "break" }] },
                ...bodyStmts] });
              k = back + 2; // consume jump + exit label
              continue;
            }
            out.push({ kind: "while", cond: { kind: "bool", value: true },
              body: structure(k + 1, back) });
            k = back + 1;
            continue;
          }
          losses.t2("whitespace/control-flow",
            `label ${ins.lbl || "0"} does not structure (only loop/if label patterns lift; call/return and cross jumps refuse)`);
          k++; continue;
        }
        if (ins.op === "jz" || ins.op === "jn") {
          const target = find(k + 1, (x) => x.op === "label" && x.lbl === ins.lbl);
          if (target > k) {
            const cond = ins.op === "jz" ? bin("!=", name("_a"), int(0))
              : bin(">=", name("_a"), int(0));
            // if-else: … jump E, label L, … label E
            const jumpElse = target > k + 1 && prog[target - 1]!.op === "jump"
              ? prog[target - 1]! : null;
            const elseEnd = jumpElse
              ? find(target + 1, (x) => x.op === "label" && x.lbl === jumpElse.lbl) : -1;
            if (jumpElse && elseEnd > target) {
              out.push(popTo("_a"), { kind: "if", cond,
                then: structure(k + 1, target - 1),
                else: structure(target + 1, elseEnd) });
              k = elseEnd + 1;
            } else {
              out.push(popTo("_a"), { kind: "if", cond,
                then: structure(k + 1, target) });
              k = target + 1;
            }
            continue;
          }
          losses.t2("whitespace/control-flow",
            `conditional jump to label ${ins.lbl || "0"} does not structure`);
          k++; continue;
        }
        if (ins.op === "jump" || ins.op === "call" || ins.op === "ret") {
          losses.t2(ins.op === "ret" ? "whitespace/return" : "whitespace/control-flow",
            ins.op === "ret" ? "subroutine return is native-only in this subset"
              : `${ins.op} to label ${ins.lbl || "0"} does not structure (call/cross jumps refuse)`);
          k++; continue;
        }
        out.push(...simple(ins));
        k++;
      }
      return out;
    };
    const body = [...stackPrologue(true), ...structure(0, prog.length)];
    return { module: main(body), losses };
  },
  emit(module) {
    const losses = new Losses();
    // Tape IR compiles to Whitespace exactly: ptr in heap[0], cells heap[ptr+1].
    const tapeOps = (() => { const l = new Losses(); const t = tapeMatch(module, l, "whitespace"); return t; })();
    if (tapeOps) {
      losses.t1("whitespace/heap-default", "tape cells rely on unset heap cells reading as 0");
      let labelId = 1;
      const addr = () => WS_OP.push(0) + WS_OP.retrieve + WS_OP.push(1) + WS_OP.add;
      const emitTape = (ops: TapeOp[]): string => ops.map((o) => {
        if ("loop" in o) {
          const l = labelId++, e = labelId++;
          return WS_OP.label(l) + addr() + WS_OP.retrieve + WS_OP.jz(e) +
            emitTape(o.loop) + WS_OP.jump(l) + WS_OP.label(e);
        }
        switch (o.op) {
          case ">": return WS_OP.push(0) + WS_OP.dup + WS_OP.retrieve + WS_OP.push(o.n) + WS_OP.add + WS_OP.store;
          case "<": return WS_OP.push(0) + WS_OP.dup + WS_OP.retrieve + WS_OP.push(o.n) + WS_OP.sub + WS_OP.store;
          case "+": return addr() + WS_OP.dup + WS_OP.retrieve + WS_OP.push(o.n) + WS_OP.add +
            WS_OP.push(256) + WS_OP.mod + WS_OP.store;
          case "-": return addr() + WS_OP.dup + WS_OP.retrieve + WS_OP.push(o.n) + WS_OP.sub +
            WS_OP.push(256) + WS_OP.mod + WS_OP.store;
          case ".": return addr() + WS_OP.retrieve + WS_OP.printChar;
          case ",": return addr() + WS_OP.readChar;
          default: return "";
        }
      }).join("");
      return { code: WS_OP.push(0) + WS_OP.push(0) + WS_OP.store + emitTape(tapeOps) + WS_OP.end, losses };
    }
    // Stack IR: same shapes, Whitespace spellings, structured if/while
    // via labels. Comparisons synthesise sub + conditional jump.
    const body = mainBody(module);
    if (!body) { losses.t2("whitespace/emit", "only a single _main program emits here"); return { code: "", losses }; }
    let labelId = 1;
    const binTok: Record<string, string> = { "+": WS_OP.add, "-": WS_OP.sub, "*": WS_OP.mul, "/": WS_OP.div, "%": WS_OP.mod };
    const emitStmts = (ss: Stmt[]): string => {
      let code = "";
      for (let i = 0; i < ss.length; i++) {
        const s = ss[i]!;
        if (s.kind === "let" && ["stack", "heap", "_a", "_b", "_c"].includes(s.name)) continue;
        if (s.kind === "comment") continue;
        const p1 = isPop(s), p2 = isPop(ss[i + 1]);
        const third = ss[i + 2];
        // heap store: _b=pop; _a=pop; heap[_a]=_b
        if (p1 && p2 && third?.kind === "assign" && third.target.kind === "index" &&
            isName(third.target.object, "heap") && isName(third.target.index, p2) &&
            isName(third.value, p1)) { code += WS_OP.store; i += 2; continue; }
        // heap retrieve: _a=pop; push(heap[_a])
        const pa1 = pushArg(ss[i + 1]);
        if (p1 && pa1?.kind === "index" && isName(pa1.object, "heap") && isName(pa1.index, p1)) {
          code += WS_OP.retrieve; i += 1; continue;
        }
        // heap read: _a=pop; heap[_a]=ord(read_char()) / read_int()
        if (p1 && ss[i + 1]?.kind === "assign") {
          const as = ss[i + 1] as Extract<Stmt, { kind: "assign" }>;
          if (as.target.kind === "index" && isName(as.target.object, "heap") && isName(as.target.index, p1)) {
            if (isCall(as.value, "ord")) { code += WS_OP.readChar; i += 1; continue; }
            if (isCall(as.value, "read_int")) { code += WS_OP.readInt; i += 1; continue; }
          }
        }
        // slide: _a=pop; stack.pop() * n; push(_a)
        if (p1) {
          let n = 0;
          while (ss[i + 1 + n]?.kind === "expr" &&
              (ss[i + 1 + n] as Extract<Stmt, { kind: "expr" }>).expr.kind === "call" &&
              ((ss[i + 1 + n] as Extract<Stmt, { kind: "expr" }>).expr as Extract<Expr, { kind: "call" }>).callee.kind === "member" &&
              (((ss[i + 1 + n] as Extract<Stmt, { kind: "expr" }>).expr as Extract<Expr, { kind: "call" }>).callee as Extract<Expr, { kind: "member" }>).name === "pop")
            n++;
          const after = pushArg(ss[i + 1 + n]);
          if (n > 0 && after && isName(after, p1)) {
            code += WS_OP.slide(n); i += 1 + n; continue;
          }
        }
        // if: _a=pop; if (_a != 0 / _a >= 0 / _a == 0 / _a < 0) {…} [else {…}]
        const nxtIf = ss[i + 1];
        if (p1 && nxtIf?.kind === "if" && nxtIf.cond.kind === "binary" &&
            isName(nxtIf.cond.left, p1) && nxtIf.cond.right.kind === "int" &&
            nxtIf.cond.right.value === 0 && ["!=", ">=", "==", "<"].includes(nxtIf.cond.op)) {
          const jumpWhenFalse = nxtIf.cond.op === "!=" || nxtIf.cond.op === ">=";
          const jop = nxtIf.cond.op === "!=" || nxtIf.cond.op === "==" ? WS_OP.jz : WS_OP.jn;
          const elseLbl = labelId++, endLbl = labelId++;
          if (jumpWhenFalse) {
            code += jop(elseLbl) + emitStmts(nxtIf.then);
            if (nxtIf.else?.length)
              code += WS_OP.jump(endLbl) + WS_OP.label(elseLbl) +
                emitStmts(nxtIf.else) + WS_OP.label(endLbl);
            else code += WS_OP.label(elseLbl);
          } else {
            // jump taken = then-branch; fallthrough = else
            code += jop(elseLbl) + emitStmts(nxtIf.else ?? []) +
              WS_OP.jump(endLbl) + WS_OP.label(elseLbl) +
              emitStmts(nxtIf.then) + WS_OP.label(endLbl);
          }
          i += 1; continue;
        }
        const pa = pushArg(ss[i + 2]);
        // comparison: _b=pop; _a=pop; push(int(_a cmp _b))  (FALSE: 0-int(…))
        const cmpInner = pa?.kind === "binary" && pa.op === "-" && pa.left.kind === "int" &&
            pa.left.value === 0 && isCall(pa.right, "int") && pa.right.kind === "call"
          ? pa.right.args[0] : isCall(pa ?? int(0), "int") && pa?.kind === "call" ? pa.args[0] : null;
        if (p1 && p2 && cmpInner?.kind === "binary" &&
            isName(cmpInner.left, p2) && isName(cmpInner.right, p1) &&
            ["<", ">", "==", "!=", "<=", ">="].includes(cmpInner.op)) {
          const neg = pa!.kind === "binary"; // FALSE booleans are -1/0
          const one = neg ? -1 : 1;
          // diff = _a-_b (swap first if the test needs _b-_a); jump if diff
          // satisfies the "true" condition, push one, else push 0.
          const swapFirst = cmpInner.op === ">" || cmpInner.op === ">=";
          const jumpOp = ["<", ">"].includes(cmpInner.op) ? WS_OP.jn
            : ["==", "!="].includes(cmpInner.op) ? WS_OP.jz : WS_OP.jn;
          // <= : (a-b)-1 <0;  >= : (b-a)-1 <0 (jn tests <0 only).
          const adjust = cmpInner.op === "<=" || cmpInner.op === ">=";
          const trueLbl = labelId++, endLbl = labelId++;
          code += (swapFirst ? WS_OP.swap : "") + WS_OP.sub +
            (adjust ? WS_OP.push(1) + WS_OP.sub : "") +
            (cmpInner.op === "!="
              ? jumpOp(endLbl) + WS_OP.push(one) + WS_OP.jump(trueLbl) +
                WS_OP.label(endLbl) + WS_OP.push(0) + WS_OP.label(trueLbl)
              : jumpOp(trueLbl) + WS_OP.push(0) + WS_OP.jump(endLbl) +
                WS_OP.label(trueLbl) + WS_OP.push(one) + WS_OP.label(endLbl));
          i += 2; continue;
        }
        if (p1 && p2 && pa?.kind === "binary" && isName(pa.left, p2) && isName(pa.right, p1) && binTok[pa.op]) {
          code += binTok[pa.op]; i += 2; continue;
        }
        if (p1 && p2 && pa && isName(pa, p1) && pushArg(ss[i + 3]) && isName(pushArg(ss[i + 3])!, p2)) {
          code += WS_OP.swap; i += 3; continue;
        }
        // unary: _a=pop; push(-_a / 0-_a / int(_a==0) / ~_a)
        if (p1 && pa1) {
          const e = isCall(pa1, "int") && pa1.kind === "call" ? pa1.args[0]! : pa1;
          if ((e.kind === "unary" && e.op === "-" && isName(e.expr, p1)) ||
              (e.kind === "binary" && e.op === "-" && e.left.kind === "int" &&
               e.left.value === 0 && isName(e.right, p1))) {
            code += WS_OP.push(0) + WS_OP.swap + WS_OP.sub; i += 1; continue;
          }
          if (e.kind === "unary" && e.op === "~" && isName(e.expr, p1)) {
            // ~a = -a-1
            code += WS_OP.push(0) + WS_OP.swap + WS_OP.sub +
              WS_OP.push(1) + WS_OP.sub; i += 1; continue;
          }
          if (e.kind === "binary" && e.op === "==" && isName(e.left, p1) &&
              e.right.kind === "int" && e.right.value === 0) {
            const t = labelId++, en = labelId++;
            code += WS_OP.jz(t) + WS_OP.push(0) + WS_OP.jump(en) +
              WS_OP.label(t) + WS_OP.push(1) + WS_OP.label(en);
            i += 1; continue;
          }
          if (e.kind === "binary" && isName(e.left, p1) && e.right.kind === "int" &&
              (e.op === "+" || e.op === "-")) {
            code += WS_OP.push(e.right.value) +
              (e.op === "+" ? WS_OP.add : WS_OP.sub); i += 1; continue;
          }
        }
        if (p1 && ss[i + 1]?.kind === "expr") {
          const e = (ss[i + 1] as Extract<Stmt, { kind: "expr" }>).expr;
          if (isCall(e, "print") && e.kind === "call") {
            const a = e.args[0];
            if (a && isName(a, p1)) { code += WS_OP.printInt; i += 1; continue; }
            if (a && isCall(a, "chr")) { code += WS_OP.printChar; i += 1; continue; }
          }
        }
        // while (true) { cond…; _a=pop; if (_a==0) break; body… }
        if (s.kind === "while" && s.cond.kind === "bool" && s.cond.value) {
          const brk = s.body.findIndex((x) => x.kind === "if" &&
            x.then[0]?.kind === "break" && x.cond.kind === "binary" &&
            x.cond.op === "==");
          const topLbl = labelId++, endLbl = labelId++;
          if (brk > 0 && isPop(s.body[brk - 1])) {
            code += WS_OP.label(topLbl) + emitStmts(s.body.slice(0, brk - 1)) +
              WS_OP.jz(endLbl) + emitStmts(s.body.slice(brk + 1)) +
              WS_OP.jump(topLbl) + WS_OP.label(endLbl);
          } else if (brk === -1) {
            code += WS_OP.label(topLbl) + emitStmts(s.body) + WS_OP.jump(topLbl);
          } else {
            losses.t2("whitespace/emit", "while shape does not structure");
          }
          continue;
        }
        const arg = pushArg(s);
        if (arg) {
          if (isTop(arg)) { code += WS_OP.dup; continue; }
          const back = [1, 2, 3, 4, 5].find((n) => isTop(arg, n));
          if (back) { code += WS_OP.copy(back); continue; }
          if (arg.kind === "int") { code += WS_OP.push(arg.value); continue; }
          if (arg.kind === "string") {
            losses.t2("whitespace/push-string", "Whitespace stack holds integers only");
            continue;
          }
          losses.t2("whitespace/emit", `cannot push ${arg.kind}`); continue;
        }
        if (s.kind === "expr" && s.expr.kind === "call" && s.expr.callee.kind === "member" &&
            s.expr.callee.name === "pop") { code += WS_OP.drop; continue; }
        if (s.kind === "expr" && isCall(s.expr, "print") && s.expr.kind === "call") {
          const a = s.expr.args[0];
          if (a?.kind === "string") {
            for (const ch of a.value) code += WS_OP.push(ch.codePointAt(0)!) + WS_OP.printChar;
            continue;
          }
          if (a?.kind === "int") { code += WS_OP.push(a.value) + WS_OP.printInt; continue; }
          if (a && isCall(a, "chr") && a.kind === "call" && a.args[0]?.kind === "int") {
            code += WS_OP.push(a.args[0].value) + WS_OP.printChar; continue;
          }
        }
        if (s.kind === "return" && !s.value) continue;
        losses.t2("whitespace/emit", `statement ${s.kind} is not stack/heap-shaped`);
      }
      return code;
    };
    return { code: emitStmts(body) + WS_OP.end, losses };
  },
});

// ---------- Befunge-93 (linear subset of the grid) ----------
function befungePushInt(n: number): string | null {
  if (!Number.isInteger(n) || Math.abs(n) > 1_000_000) return null;
  if (n >= 0 && n <= 9) return String(n);
  if (n < 0) return "0" + befungePushInt(-n) + "-";
  if (n >= 32 && n <= 126 && n !== 34) return `"${String.fromCharCode(n)}"`;
  // base-9 Horner: d0 9*d1+ 9*d2+ ...
  const digits = n.toString(9).split("").map(Number);
  let out = String(digits[0]);
  for (const d of digits.slice(1)) out += `9*${d}+`;
  return out;
}
/** Befunge-93 playfield is 80x25: a longer row wraps onto itself.
 *  Wrap long linear code serpentine (v/< turn cells, alternate rows
 *  reversed). Chunks split only outside string mode; reversing a chunk
 *  reverses execution order back, string segments included. */
function befungeWrap(code: string): string {
  if (code.length <= 80) return code + "\n";
  const chunks: string[] = [];
  let cur = "", inStr = false;
  for (const c of code) {
    cur += c;
    if (c === '"') inStr = !inStr;
    if (cur.length >= 77 && !inStr) { chunks.push(cur); cur = ""; }
  }
  if (cur) chunks.push(cur);
  const rows = chunks.map((chunk, r) => {
    if (r % 2 === 0) {
      const head = r === 0 ? chunk : ">" + chunk;
      return head.padEnd(79, " ") + (r === chunks.length - 1 ? " " : "v");
    }
    const rev = [...chunk].reverse().join("");
    return (r === chunks.length - 1 ? " " : "v") +
      rev.padStart(78, " ") + "<";
  });
  return rows.join("\n") + "\n";
}
export const befunge = definePreset({
  schema: "slop.preset/1", id: "lang/befunge", name: "Befunge",
  extensions: ["befunge"], semantics: SEM({}),
  lift(source) {
    const losses = new Losses();
    const rows = source.replace(/\r/g, "").split("\n");
    const row = rows[0] ?? "";
    if (rows.slice(1).some((r) => r.trim()))
      losses.t1("befunge/dead-rows", "rows below the first are unreachable in the linear subset (direction changes refuse T2)");
    const body: Stmt[] = [...stackPrologue()];
    let divNoted = false, strMode = false;
    for (let i = 0; i < row.length; i++) {
      const c = row[i]!;
      if (strMode) {
        if (c === '"') strMode = false;
        else body.push(pushS(int(c.codePointAt(0)!)));
        continue;
      }
      if (c >= "0" && c <= "9") body.push(pushS(int(Number(c))));
      else if ("+-*%".includes(c)) body.push(...binOpS(c));
      else if (c === "/") { if (!divNoted) { divNoted = true;
          losses.t1("befunge/int-division", "Befunge / is integer division; IR / may not truncate in float targets"); }
        body.push(...binOpS("/")); }
      else if (c === "!") body.push(popTo("_a"), pushS(call("int", bin("==", name("_a"), int(0)))));
      else if (c === "`") body.push(...cmpS(">"));
      else if (c === ":") body.push(dupS());
      else if (c === "\\") body.push(...swapS());
      else if (c === "$") body.push(exprS(popCall()));
      else if (c === ".") { losses.t1("befunge/print-int", "Befunge . prints integer plus a space; lowered to print");
        body.push(popTo("_a"), exprS(call("print", name("_a")))); }
      else if (c === ",") body.push(popTo("_a"), exprS(call("print", call("chr", name("_a")))));
      else if (c === "&") body.push(pushS(call("read_int")));
      else if (c === "~") body.push(pushS(call("ord", call("read_char"))));
      else if (c === '"') strMode = true;
      else if (c === ">") { /* already heading right */ }
      else if (c === "#") i++; // bridge: skip next cell
      else if (c === "@") break;
      else if (c === " ") { /* nop */ }
      else {
        const named = { "?": "random", "p": "put", "g": "get",
          "_": "conditional", "|": "conditional" }[c];
        losses.t2(named ? `befunge/${named}` : `befunge/${c}`,
          `'${c}' (${named === "random" ? "? random direction"
            : named === "put" || named === "get" ? "self-modifying playfield access"
            : named === "conditional" ? "conditional direction"
            : "2D direction change"}) is native-only in the linear subset`);
      }
    }
    if (strMode) losses.t2("befunge/string", "unterminated string mode");
    return { module: main(body), losses };
  },
  emit(module) {
    const losses = new Losses();
    const ops: StackOps = {
      lang: "befunge", joiner: "",
      push(e) {
        if (e.kind === "int") return befungePushInt(e.value);
        if (e.kind === "call" && isCall(e, "read_int")) return "&";
        if (e.kind === "call" && isCall(e, "ord")) return "~";
        return null;
      },
      dup: ":", swap: "\\", drop: "$",
      binop: { "+": "+", "-": "-", "*": "*", "/": "/", "%": "%", ">": "`", "==0": "!",
        "neg": "0\\-" },
      printPop: ".", printCharPop: ",",
    };
    // print(string) special-case: reversed string mode + commas
    const body = mainBody(module);
    if (body) {
      const rewritten: Stmt[] = [];
      for (const s of body) {
        if (s.kind === "expr" && isCall(s.expr, "print") && s.expr.kind === "call" &&
            s.expr.args[0]?.kind === "string" && !s.expr.args[0].value.includes('"')) {
          const v = s.expr.args[0].value;
          for (const ch of v) rewritten.push(pushS(int(ch.codePointAt(0)!)));
          // stack top is last char; print in reverse via swap-free sequence is
          // impossible without extra ops, so push reversed instead:
          rewritten.length -= v.length;
          for (const ch of [...v].reverse()) rewritten.push(pushS(int(ch.codePointAt(0)!)));
          for (let k = 0; k < v.length; k++)
            rewritten.push(popTo("_a"), exprS(call("print", call("chr", name("_a")))));
        } else rewritten.push(s);
      }
      const code = emitStack(rewritten, ops, losses);
      return { code: befungeWrap(code + "@"), losses };
    }
    return { code: befungeWrap(emitStackModule(module, ops, losses) + "@"), losses };
  },
});

// ---------- HQ9+ ----------
export const BOTTLES = (() => {
  const verse = (n: number) => {
    const cur = n === 0 ? "No more bottles" : `${n} bottle${n === 1 ? "" : "s"}`;
    const next = n - 1 === 0 ? "no more bottles" : `${n - 1} bottle${n - 1 === 1 ? "" : "s"}`;
    return `${cur} of beer on the wall, ${cur.toLowerCase()} of beer.\n` +
      (n === 0 ? "Go to the store and buy some more, 99 bottles of beer on the wall.\n"
               : `Take one down and pass it around, ${next} of beer on the wall.\n`);
  };
  return Array.from({ length: 100 }, (_, k) => verse(99 - k)).join("\n");
})();
export const hq9 = definePreset({
  schema: "slop.preset/1", id: "lang/hq9", name: "HQ9+", extensions: ["hq9"],
  semantics: SEM({}),
  lift(source) {
    const losses = new Losses();
    const body: Stmt[] = [letS("acc", int(0))];
    for (const c of source) {
      if (c === "H") body.push(exprS(call("print", str("Hello, World!"))));
      else if (c === "Q") body.push(exprS(call("print", str(source))));
      else if (c === "9") body.push(exprS(call("print", str(BOTTLES))));
      else if (c === "+") body.push(asg(name("acc"), bin("+", name("acc"), int(1))));
      // every other character is a comment in HQ9+
    }
    return { module: main(body), losses };
  },
  emit(module) {
    const losses = new Losses();
    const body = mainBody(module);
    if (!body) { losses.t2("hq9/emit", "only a single _main program emits here"); return { code: "", losses }; }
    let code = "";
    for (const s of body) {
      if (s.kind === "let" && s.name === "acc") continue;
      if (s.kind === "comment") continue;
      if (s.kind === "assign" && isName(s.target, "acc")) { code += "+"; continue; }
      if (s.kind === "expr" && isCall(s.expr, "print") && s.expr.kind === "call") {
        const a = s.expr.args[0];
        if (a?.kind === "string" && a.value === "Hello, World!") { code += "H"; continue; }
        if (a?.kind === "string" && a.value === BOTTLES) { code += "9"; continue; }
        if (a?.kind === "string" && a.value === "Q" && body.length <= 2) { code += "Q"; continue; }
      }
      losses.t2("hq9/emit", "HQ9+ can only print Hello World / its own source / 99 bottles, and increment an unobservable accumulator");
    }
    return { code: code + "\n", losses };
  },
});

// ---------- FALSE ----------
export const falseLang = definePreset({
  schema: "slop.preset/1", id: "lang/false", name: "FALSE", extensions: ["false"],
  semantics: SEM({}),
  lift(source) {
    const losses = new Losses();
    let i = 0;
    const parse = (stop: string): Stmt[] => {
      const body: Stmt[] = [];
      while (i < source.length && source[i] !== stop) {
        const c = source[i]!;
        if (/\s/.test(c)) { i++; continue; }
        if (c === "{") { const e = source.indexOf("}", i); i = e < 0 ? source.length : e + 1; continue; }
        if (c >= "0" && c <= "9") {
          let n = ""; while (i < source.length && /\d/.test(source[i]!)) n += source[i++];
          body.push(pushS(int(Number(n)))); continue;
        }
        i++;
        if (c === "'") {
          if (i >= source.length) losses.t2("false/char", "unterminated character literal");
          body.push(pushS(int((source[i++] ?? "\0").codePointAt(0)!))); }
        else if (c === '"') {
          let s = ""; while (i < source.length && source[i] !== '"') s += source[i++];
          if (i >= source.length) losses.t2("false/string", "unterminated string");
          i++; body.push(exprS(call("print", str(s))));
        }
        else if (c === "[") { losses.t1("false/lambda", "lambda body is a statement list over the shared stack; expression-only targets may not preserve it");
          const inner = parse("]");
          if (source[i] !== "]") losses.t2("false/lambda", "unterminated lambda");
          i++; // consume ]
          body.push(pushS({ kind: "lambda", params: [], body: inner })); }
        else if (c >= "a" && c <= "z") {
          const nxt = source[i];
          if (nxt === ":") { i++; body.push(asg(name(c), popCall())); }
          else if (nxt === ";") { i++; body.push(pushS(name(c))); }
          else losses.t2("false/var", `bare '${c}' is not a FALSE operation (use ${c}: / ${c};)`);
        }
        else if ("+-*/".includes(c)) {
          if (c === "/") losses.t1("false/int-division", "FALSE / truncates; IR / may not in float targets");
          body.push(...binOpS(c));
        }
        else if (c === "=" || c === ">") // FALSE booleans are -1 / 0
          body.push(popTo("_b"), popTo("_a"),
            pushS(bin("-", int(0), call("int", bin(c === "=" ? "==" : ">", name("_a"), name("_b"))))));
        else if (c === "&" || c === "|") body.push(...binOpS(c));
        else if (c === "~") body.push(popTo("_a"), pushS({ kind: "unary", op: "~", expr: name("_a") }));
        else if (c === "_") body.push(popTo("_a"), pushS(bin("-", int(0), name("_a"))));
        else if (c === "$") body.push(dupS());
        else if (c === "%") body.push(exprS(popCall()));
        else if (c === "\\") body.push(...swapS());
        else if (c === "@") body.push(...rotS());
        else if (c === "ø") body.push(popTo("_a"), pushS(idx(name("stack"),
          bin("-", bin("-", call("len", name("stack")), int(1)), name("_a")))));
        else if (c === ".") body.push(popTo("_a"), exprS(call("print", name("_a"))));
        else if (c === ",") body.push(popTo("_a"), exprS(call("print", call("chr", name("_a")))));
        else if (c === "^") body.push(pushS(call("ord", call("read_char"))));
        else if (c === "ß") losses.t1("false/flush", "output flush ß dropped");
        else if (c === "!") body.push(popTo("_a"), exprS({ kind: "call", callee: name("_a"), args: [] }));
        else if (c === "?") body.push(popTo("_a"), popTo("_b"),
          { kind: "if", cond: bin("!=", name("_b"), int(0)),
            then: [exprS({ kind: "call", callee: name("_a"), args: [] })] });
        else if (c === "#") body.push(popTo("_body"), popTo("_cond"),
          { kind: "while", cond: { kind: "bool", value: true }, body: [
            exprS({ kind: "call", callee: name("_cond"), args: [] }),
            popTo("_a"),
            { kind: "if", cond: bin("==", name("_a"), int(0)), then: [{ kind: "break" }] },
            exprS({ kind: "call", callee: name("_body"), args: [] }),
          ] });
        else losses.t2(`false/${c}`, `'${c}' is not in the FALSE subset`);
      }
      return body;
    };
    return { module: main([...stackPrologue(), ...parse("\0")]), losses };
  },
  emit(module) {
    const losses = new Losses();
    const ops: StackOps = {
      lang: "false", joiner: " ",
      push(e, l) {
        if (e.kind === "int") return e.value >= 0 ? String(e.value) : `0 ${-e.value} -`;
        if (e.kind === "lambda" && Array.isArray(e.body))
          return `[${emitStack(e.body, ops, l)}]`;
        if (e.kind === "call" && isCall(e, "ord")) return "^";
        return null;
      },
      dup: "$", swap: "\\", drop: "%", rot: "@", exec: "!", pick: "ø",
      binop: { "+": "+", "-": "-", "*": "*", "/": "/", "&": "&", "|": "|", "~": "~",
        ">": ">", "==": "=", "neg": "_" },
      printPop: ".", printCharPop: ",",
      storePop: (v) => /^[a-z]$/.test(v) ? `${v}:` : null,
      recall: (v) => /^[a-z]$/.test(v) ? `${v};` : null,
    };
    // print(string) -> "string"; comparisons/cond/while need FALSE shapes:
    const body = mainBody(module);
    if (!body) { losses.t2("false/emit", "only a single _main program emits here"); return { code: "", losses }; }
    const parts: string[] = [];
    let run: Stmt[] = [];
    const flush = () => { if (run.length) parts.push(emitStack(run, ops, losses)); run = []; };
    for (let i = 0; i < body.length; i++) {
      const s = body[i]!;
      if (s.kind === "expr" && isCall(s.expr, "print") && s.expr.kind === "call" &&
          s.expr.args[0]?.kind === "string" && !s.expr.args[0].value.includes('"')) {
        flush(); parts.push(`"${s.expr.args[0].value}"`); continue;
      }
      // FALSE compare: _b=pop;_a=pop;push(0-int(_a==_b))
      const p1 = isPop(s), p2 = isPop(body[i + 1]), pa = pushArg(body[i + 2]);
      if (p1 && p2 && pa?.kind === "binary" && pa.op === "-" && pa.left.kind === "int" &&
          pa.left.value === 0 && isCall(pa.right, "int") && pa.right.kind === "call") {
        const cmp = pa.right.args[0];
        if (cmp?.kind === "binary" && (cmp.op === "==" || cmp.op === ">")) {
          flush(); parts.push(cmp.op === "==" ? "=" : ">"); i += 2; continue;
        }
      }
      // FALSE ?: _a=pop; _b=pop; if (_b != 0) { _a() }
      const n1 = body[i + 1], n2 = body[i + 2];
      if (isPop(s) === "_a" && isPop(n1) === "_b" && n2?.kind === "if" &&
          n2.then[0]?.kind === "expr") { flush(); parts.push("?"); i += 2; continue; }
      // FALSE #: _body=pop; _cond=pop; while (true) { _cond(); ...; _body() }
      if (isPop(s) === "_body" && isPop(n1) === "_cond" && n2?.kind === "while") {
        flush(); parts.push("#"); i += 2; continue;
      }
      run.push(s);
    }
    flush();
    return { code: parts.filter(Boolean).join(" ") + "\n", losses };
  },
});

// ---------- GolfScript / CJam (shared concatenative core) ----------
type GolfTok = { t: "num" | "str" | "word" | "block" | "assign"; v: string; block?: GolfTok[] };
function golfTokens(src: string, losses: Losses, lang: string): GolfTok[] {
  let i = 0;
  const parse = (stop: string): GolfTok[] => {
    const out: GolfTok[] = [];
    while (i < src.length && src[i] !== stop) {
      const c = src[i]!;
      if (/\s/.test(c)) { i++; continue; }
      if (c === "#" && lang === "golfscript") { while (i < src.length && src[i] !== "\n") i++; continue; }
      if (c === "{") { i++; const block = parse("}");
        if (src[i] !== "}") losses.t2(`${lang}/parse`, "unbalanced braces");
        i++; out.push({ t: "block", v: "", block }); continue; }
      if (c === '"' || (c === "'" && lang === "golfscript")) {
        const q = c; i++; let s = "";
        while (i < src.length && src[i] !== q) {
          if (src[i] === "\\" && i + 1 < src.length) {
            const esc = src[++i]!;
            s += { n: "\n", t: "\t", r: "\r" }[esc] ?? esc; i++;
          } else s += src[i++];
        }
        if (src[i] !== q) losses.t2(`${lang}/parse`, "unterminated string");
        i++; out.push({ t: "str", v: s }); continue;
      }
      if (c === "'" && lang === "cjam") { i++; out.push({ t: "num", v: String((src[i++] ?? "\0").codePointAt(0)) }); continue; }
      if (c === ":") {
        i++; let n = ""; while (i < src.length && /[A-Za-z0-9_]/.test(src[i]!)) n += src[i++];
        out.push({ t: "assign", v: n }); continue;
      }
      const num = src.slice(i).match(/^-?\d+(\.\d+)?/);
      const prev = out[out.length - 1];
      if (num && !(num[0].startsWith("-") && prev && (prev.t === "num" || prev.t === "word"))) {
        out.push({ t: "num", v: num[0] }); i += num[0].length; continue;
      }
      const word = lang === "cjam"
        ? src.slice(i).match(/^e[A-Za-z]|^[A-Za-z]/)
        : src.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/);
      if (word) { out.push({ t: "word", v: word[0] }); i += word[0].length; continue; }
      out.push({ t: "word", v: c }); i++;
    }
    return out;
  };
  const toks = parse("\0");
  if (i < src.length) losses.t2(`${lang}/parse`, "unbalanced braces");
  return toks;
}

function golfLift(toks: GolfTok[], losses: Losses, lang: "golfscript" | "cjam"): Stmt[] {
  const body: Stmt[] = [];
  const popLambda = (): Stmt[] | null => {
    const last = body[body.length - 1];
    const arg = last ? pushArg(last) : null;
    if (arg?.kind === "lambda" && Array.isArray(arg.body)) { body.pop(); return arg.body; }
    return null;
  };
  let divNoted = false, overloadNoted = false;
  for (const tok of toks) {
    if (tok.t === "num") { body.push(pushS(tok.v.includes(".")
      ? { kind: "float", value: Number(tok.v) } : int(Number(tok.v)))); continue; }
    if (tok.t === "str") { body.push(pushS(str(tok.v))); continue; }
    if (tok.t === "block") {
      losses.t1(`${lang}/block`, "block body is a statement list over the shared stack; expression-only targets may not preserve it");
      body.push(pushS({ kind: "lambda", params: [], body: golfLift(tok.block!, losses, lang) }));
      continue;
    }
    if (tok.t === "assign") {
      if (!/^[A-Za-z_]/.test(tok.v)) {
        losses.t2(`${lang}/assign`, `:${tok.v} (redefining a literal) is native-only in this subset`);
        continue;
      }
      // GolfScript :x does NOT pop; CJam :X pops.
      body.push(lang === "golfscript" ? asg(name(tok.v), top()) : asg(name(tok.v), popCall()));
      continue;
    }
    const w = tok.v;
    const arith = (op: string) => {
      if (!overloadNoted) { overloadNoted = true;
        losses.t1(`${lang}/overload`, `${lang} operators are type-overloaded (string/array/block forms); lifted as the integer form`); }
      if (op === "/" && !divNoted) { divNoted = true;
        losses.t1(`${lang}/int-division`, "integer division truncates; IR / may not in float targets"); }
      body.push(...binOpS(op));
    };
    if ("+-*/%".includes(w) && w.length === 1) arith(w);
    else if (w === "#" && lang === "cjam") arith("**");
    else if (w === "?" && lang === "golfscript") arith("**");
    else if (w === "<" || w === ">" || w === "=") body.push(...cmpS(w === "=" ? "==" : w));
    else if (w === "&" || w === "|" || w === "^") {
      if (lang === "cjam" && (w === "&" || w === "|")) {
        const blk = popLambda();
        if (blk) { body.push(popTo("_a"), { kind: "if",
          cond: w === "&" ? bin("!=", name("_a"), int(0)) : bin("==", name("_a"), int(0)),
          then: blk }); continue; }
      }
      body.push(...binOpS(w));
    }
    else if (w === "!") body.push(popTo("_a"), pushS(call("int", bin("==", name("_a"), int(0)))));
    else if (w === "~") {
      const blk = popLambda();
      if (blk) body.push(...blk);
      else body.push(popTo("_a"), pushS({ kind: "unary", op: "~", expr: name("_a") }));
    }
    else if (w === "(") body.push(popTo("_a"), pushS(bin("-", name("_a"), int(1))));
    else if (w === ")") body.push(popTo("_a"), pushS(bin("+", name("_a"), int(1))));
    else if (w === "." && lang === "golfscript") body.push(dupS());
    else if (w === "_" && lang === "cjam") body.push(dupS());
    else if (w === "\\") body.push(...swapS());
    else if (w === ";") body.push(exprS(popCall()));
    else if (w === "@") body.push(...rotS());
    else if (w === "print" || (w === "o" && lang === "cjam")) {
      losses.t1(`${lang}/print-newline`,
        `${w} prints without a trailing newline; lowered to print`);
      body.push(popTo("_a"), exprS(call("print", name("_a")))); }
    else if (w === "puts" || (w === "p" && lang === "cjam"))
      body.push(popTo("_a"), exprS(call("print", name("_a"))));
    else if (w === "n" && lang === "golfscript") body.push(pushS(str("\n")));
    else if (w === "l" && lang === "cjam") body.push(pushS(call("input")));
    else if (w === "q" && lang === "cjam") body.push(pushS(call("read_all")));
    else if (w === "r" && lang === "cjam") body.push(pushS(call("read_token")));
    else if (w === "abs") body.push(popTo("_a"), pushS(call("abs", name("_a"))));
    else if (w === "if" && lang === "golfscript") {
      const els = popLambda(), then = popLambda();
      if (then && els) body.push(popTo("_a"),
        { kind: "if", cond: bin("!=", name("_a"), int(0)), then, else: els });
      else losses.t2("golfscript/if", "if needs cond {then} {else} with literal blocks in this subset");
    }
    else if (w === "?" && lang === "cjam") {
      const els = popLambda(), then = popLambda();
      if (then && els) body.push(popTo("_a"),
        { kind: "if", cond: bin("!=", name("_a"), int(0)), then, else: els });
      else losses.t2("cjam/ternary", "? needs cond {then} {else} with literal blocks in this subset");
    }
    else if (w === "while" || (w === "w" && lang === "cjam")) {
      const blk = popLambda(), cond = popLambda();
      if (cond && blk) body.push({ kind: "while", cond: { kind: "bool", value: true },
        body: [...cond, popTo("_a"),
          { kind: "if", cond: bin("==", name("_a"), int(0)), then: [{ kind: "break" }] },
          ...blk] });
      else losses.t2(`${lang}/while`, "while needs {cond} {body} with literal blocks in this subset");
    }
    else if (w === "until" && lang === "golfscript") {
      const blk = popLambda(), cond = popLambda();
      if (cond && blk) body.push({ kind: "while", cond: { kind: "bool", value: true },
        body: [...cond, popTo("_a"),
          { kind: "if", cond: bin("!=", name("_a"), int(0)), then: [{ kind: "break" }] },
          ...blk] });
      else losses.t2("golfscript/until", "until needs {cond} {body} with literal blocks in this subset");
    }
    else if (w === "do" && lang === "golfscript") {
      const blk = popLambda();
      if (blk) body.push({ kind: "while", cond: { kind: "bool", value: true },
        body: [...blk, popTo("_a"),
          { kind: "if", cond: bin("==", name("_a"), int(0)), then: [{ kind: "break" }] }] });
      else losses.t2("golfscript/do", "do needs a literal {body} block in this subset");
    }
    else if (w === "$" && lang === "golfscript") {
      losses.t1("golfscript/overload",
        "$ copies the nth stack element (integer form); array/string sort form is not modeled");
      body.push(popTo("_a"), pushS(idx(name("stack"),
        bin("-", bin("-", call("len", name("stack")), int(1)), name("_a")))));
    }
    else if (w === "rand" && lang === "golfscript")
      losses.t2("golfscript/rand", "rand is nondeterministic; native-only in this subset");
    else if ((w === "zip" || w === "base") && lang === "golfscript")
      losses.t2(`golfscript/${w}`, `'${w}' (array transpose / base conversion) is native-only in this subset`);
    else if (w === "[" || w === "]" || w === ",")
      losses.t2(`${lang}/array`, `'${w}' (array mark/range/length) is native-only in this subset`);
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(w)) {
      if (lang === "cjam" && /^[A-Z]$/.test(w) || lang === "golfscript")
        body.push(pushS(name(w)));
      else losses.t2(`${lang}/builtin`, `'${w}' is a builtin outside the subset`);
    }
    else losses.t2(`${lang}/builtin`, `'${w}' is outside the ${lang} subset`);
  }
  return body;
}

function golfOps(lang: "golfscript" | "cjam", losses: Losses): StackOps {
  const ops: StackOps = {
    lang, joiner: " ",
    push(e, l) {
      if (e.kind === "int" || e.kind === "float") return String(e.value);
      if (e.kind === "string") return JSON.stringify(e.value);
      if (e.kind === "lambda" && Array.isArray(e.body))
        return `{${emitStack(e.body, ops, l)}}`;
      if (e.kind === "call" && lang === "cjam" && isCall(e, "input")) return "l";
      if (e.kind === "call" && lang === "cjam" && isCall(e, "read_all")) return "q";
      if (e.kind === "call" && lang === "cjam" && isCall(e, "read_token")) return "r";
      return null;
    },
    dup: lang === "golfscript" ? "." : "_", swap: "\\", drop: ";", rot: "@",
    pick: lang === "golfscript" ? "$" : undefined,
    binop: { "+": "+", "-": "-", "*": "*", "/": "/", "%": "%", "<": "<", ">": ">",
      "==": "=", "&": "&", "|": "|", "^": "^", "~": "~", "==0": "!",
      "**": lang === "cjam" ? "#" : "?", "-1": "(", "+1": ")",
      "abs": lang === "golfscript" ? "abs" : undefined, "neg": "0\\-" },
    printPop: lang === "golfscript" ? "puts" : "p",
    storePop: lang === "cjam" ? (v) => /^[A-Z]$/.test(v) ? `:${v}` : null : undefined,
    storeTop: lang === "golfscript" ? (v) => `:${v}` : undefined,
    recall: (v) => lang === "golfscript" || /^[A-Z]$/.test(v) ? v : null,
    ifElse: lang === "golfscript"
      ? (then, els) => `{${then}} {${els}} if`
      : (then, els) => `{${then}} {${els}} ?`,
    whileLoop: (condPush, body, until) =>
      until && lang !== "golfscript" ? null
        : `{${condPush}} {${body}} ${lang === "golfscript" ? (until ? "until" : "while") : "w"}`,
  };
  return ops;
}

export const golfscript = definePreset({
  schema: "slop.preset/1", id: "lang/golfscript", name: "GolfScript",
  extensions: ["gs"], semantics: SEM({ string: "utf8" }),
  lift(source) {
    const losses = new Losses();
    losses.t1("golfscript/implicit-io",
      "GolfScript pushes all of stdin as a string at start and prints the stack at end; modeled as stack=[read_all()], final stack print not modeled");
    const body = [letS("stack", { kind: "array", items: [call("read_all")] }),
      letS("_a", int(0)), letS("_b", int(0)),
      ...golfLift(golfTokens(source, losses, "golfscript"), losses, "golfscript")];
    return { module: main(body), losses };
  },
  emit(module) {
    const losses = new Losses();
    const body = mainBody(module);
    if (!body) { losses.t2("golfscript/emit", "only a single _main program emits here"); return { code: "", losses }; }
    const filtered = body.filter((s) => !(s.kind === "let" && s.name === "stack"));
    return { code: emitStack(filtered, golfOps("golfscript", losses), losses) + "\n", losses };
  },
});
export const cjam = definePreset({
  schema: "slop.preset/1", id: "lang/cjam", name: "CJam", extensions: ["cjam"],
  semantics: SEM({ string: "utf8" }),
  lift(source) {
    const losses = new Losses();
    losses.t1("cjam/implicit-output", "CJam prints the stack at program end; not modeled in IR");
    losses.t1("cjam/predefined-vars", "single-letter variables have predefined values (N=newline, S=space, ...); recall lifted as plain name");
    return { module: main([...stackPrologue(),
      ...golfLift(golfTokens(source, losses, "cjam"), losses, "cjam")]), losses };
  },
  emit(module) {
    const losses = new Losses();
    return { code: emitStackModule(module, golfOps("cjam", losses), losses) + "\n", losses };
  },
});

// ---------- Chicken ----------
export const chicken = definePreset({
  schema: "slop.preset/1", id: "lang/chicken", name: "Chicken",
  extensions: ["chicken"], semantics: SEM({ string: "utf8" }),
  lift(source) {
    const losses = new Losses();
    const lines = source.replace(/\r/g, "").split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    const body: Stmt[] = [...stackPrologue()];
    for (const line of lines) {
      const words = line.trim() ? line.trim().split(/\s+/) : [];
      if (words.some((w) => w !== "chicken")) {
        losses.t2("chicken/token", "only the word 'chicken' may appear"); break;
      }
      const n = words.length;
      if (n === 0) break; // exit
      else if (n === 1) body.push(pushS(str("chicken")));
      else if (n === 2) body.push(...binOpS("+"));
      else if (n === 3) body.push(...binOpS("-"));
      else if (n === 4) body.push(...binOpS("*"));
      else if (n === 5) body.push(...cmpS("=="));
      else if (n === 6 || n === 7 || n === 8)
        losses.t2(`chicken/${["", "", "", "", "", "", "load", "store", "jump"][n]}`,
          "load/store/jump touch the code-as-stack memory model and are native-only in this subset");
      else if (n === 9) body.push(popTo("_a"), pushS(call("chr", name("_a"))));
      else body.push(pushS(int(n - 10)));
    }
    // Chicken output = top of stack at exit.
    body.push(exprS(call("print", top())));
    losses.t1("chicken/output", "program output is the top of stack at exit; lowered to print(top)");
    return { module: main(body), losses };
  },
  emit(module) {
    const losses = new Losses();
    const line = (n: number) => Array(n).fill("chicken").join(" ");
    const ops: StackOps = {
      lang: "chicken", joiner: "\n",
      push(e) {
        if (e.kind === "int" && e.value >= 0) return line(e.value + 10);
        if (e.kind === "int") return [line(10), line(-e.value + 10), line(3)].join("\n");
        if (e.kind === "string" && e.value === "chicken") return line(1);
        if (e.kind === "call" && isCall(e, "chr")) return null; // handled below
        return null;
      },
      binop: { "+": line(2), "-": line(3), "*": line(4), "==": line(5) },
    };
    const body = mainBody(module);
    if (!body) { losses.t2("chicken/emit", "only a single _main program emits here"); return { code: "", losses }; }
    const parts: string[] = [];
    let run: Stmt[] = [];
    const flush = () => { if (run.length) parts.push(emitStack(run, ops, losses)); run = []; };
    for (let i = 0; i < body.length; i++) {
      const s = body[i]!;
      // char: _a=pop; push(chr(_a))
      const pa = pushArg(body[i + 1]);
      if (isPop(s) && pa && isCall(pa, "chr")) { flush(); parts.push(line(9)); i++; continue; }
      // final print(top) = exit (blank line)
      if (s.kind === "expr" && isCall(s.expr, "print") && s.expr.kind === "call" &&
          s.expr.args[0] && isTop(s.expr.args[0])) { flush(); parts.push(""); continue; }
      run.push(s);
    }
    flush();
    return { code: parts.filter((p) => p !== undefined).join("\n") + "\n", losses };
  },
});

// ---------- Underload ----------
export const underload = definePreset({
  schema: "slop.preset/1", id: "lang/underload", name: "Underload",
  extensions: ["ul"], semantics: SEM({ string: "utf8" }),
  lift(source) {
    const losses = new Losses();
    const body: Stmt[] = [...stackPrologue()];
    let i = 0;
    while (i < source.length) {
      const c = source[i]!;
      if (/\s/.test(c)) { i++; continue; }
      if (c === "(") {
        let depth = 1, s = ""; i++;
        while (i < source.length && depth > 0) {
          const ch = source[i++]!;
          if (ch === "(") { depth++; s += ch; }
          else if (ch === ")") { depth--; if (depth > 0) s += ch; }
          else s += ch;
        }
        if (depth > 0) losses.t2("underload/paren", "unbalanced parentheses");
        body.push(pushS(str(s))); continue;
      }
      i++;
      if (c === ":") body.push(dupS());
      else if (c === "~") body.push(...swapS());
      else if (c === "!") body.push(exprS(popCall()));
      else if (c === "*") body.push(...binOpS("+")); // string concat
      else if (c === "a") body.push(popTo("_a"),
        pushS(bin("+", bin("+", str("("), name("_a")), str(")"))));
      else if (c === "S") body.push(popTo("_a"), exprS(call("print", name("_a"))));
      else if (c === "^") losses.t2("underload/eval",
        "^ executes the top of stack as program text (self-modifying); native-only in this subset");
      else losses.t2(`underload/${c}`, `'${c}' is not an Underload command`);
    }
    return { module: main(body), losses };
  },
  emit(module) {
    const losses = new Losses();
    const ops: StackOps = {
      lang: "underload", joiner: "",
      push(e) {
        if (e.kind === "string" && !/[()]/.test(e.value)) return `(${e.value})`;
        return null;
      },
      dup: ":", swap: "~", drop: "!", binop: { "+": "*" }, printPop: "S",
    };
    const body = mainBody(module);
    if (!body) return { code: emitStackModule(module, ops, losses) + "\n", losses };
    const parts: string[] = [];
    let run: Stmt[] = [];
    const flush = () => { if (run.length) parts.push(emitStack(run, ops, losses)); run = []; };
    for (let i = 0; i < body.length; i++) {
      const pa = pushArg(body[i + 1]);
      // enclose: _a=pop; push("(" + _a + ")")
      if (isPop(body[i]) && pa?.kind === "binary" && pa.op === "+") {
        flush(); parts.push("a"); i++; continue;
      }
      run.push(body[i]!);
    }
    flush();
    return { code: parts.join("") + "\n", losses };
  },
});

// ---------- combinatory: Unlambda / Lazy K / Binary Lambda ----------
const apply = (f: Expr, x: Expr): Expr => call("apply", f, x);
function combinatorEmit(e: Expr, losses: Losses, lang: string,
    leaf: (e: Expr) => string | null): string {
  if (e.kind === "call" && isName(e.callee, "apply") && e.args.length === 2)
    return "`" + combinatorEmit(e.args[0]!, losses, lang, leaf) +
      combinatorEmit(e.args[1]!, losses, lang, leaf);
  const l = leaf(e);
  if (l === null) losses.t2(`${lang}/emit`, `expression ${e.kind} is not a combinator term`);
  return l ?? "";
}
function combinatorModule(m: Module, losses: Losses, lang: string,
    leaf: (e: Expr) => string | null): string {
  const body = mainBody(m);
  const stmt = body?.find((s) => s.kind === "let" && s.name === "_result") ??
    body?.find((s) => s.kind === "expr");
  const e = stmt?.kind === "let" ? stmt.init : stmt?.kind === "expr" ? stmt.expr : undefined;
  if (!e) { losses.t2(`${lang}/emit`, "expected let _result = apply(...) combinator term"); return ""; }
  return combinatorEmit(e, losses, lang, leaf) + "\n";
}

export const unlambda = definePreset({
  schema: "slop.preset/1", id: "lang/unlambda", name: "Unlambda",
  extensions: ["unl"], semantics: SEM({ string: "utf8" }),
  lift(source) {
    const losses = new Losses();
    losses.t1("unlambda/runtime", "combinators k/s/i/v/r/e and apply() are runtime helpers in target languages; .x is print_fn(\"x\")");
    let i = 0;
    const parse = (): Expr => {
      while (i < source.length && /\s/.test(source[i]!)) i++;
      if (source[i] === "#") { while (i < source.length && source[i] !== "\n") i++; return parse(); }
      const c = source[i++] ?? "";
      if (c === "`") { const f = parse(); const x = parse(); return apply(f, x); }
      if ("ksivr e".replace(" ", "").includes(c)) return name(c);
      if (c === ".") return call("print_fn", str(source[i++] ?? ""));
      if (c === "c") losses.t2("unlambda/call-cc", "c (call/cc) is native-only");
      else if (c === "d") losses.t2("unlambda/delay", "d (delay) is native-only: evaluation order cannot be represented");
      else if (c === "?" || c === "|" || c === "@")
        losses.t2("unlambda/input", `${c} (input/current-char) is native-only in this subset`);
      else losses.t2("unlambda/parse", `'${c}' is not an Unlambda term`);
      return name("v");
    };
    const term = source.trim() ? parse() : name("v");
    while (i < source.length && /\s/.test(source[i]!)) i++;
    if (i < source.length) losses.t2("unlambda/parse", "trailing input after the term");
    return { module: main([letS("_result", term)]), losses };
  },
  emit(module) {
    const losses = new Losses();
    return { code: combinatorModule(module, losses, "unlambda", (e) => {
      if (e.kind === "name" && /^[ksivre]$/.test(e.name)) return e.name;
      if (isCall(e, "print_fn") && e.kind === "call" && e.args[0]?.kind === "string")
        return "." + e.args[0].value;
      return null;
    }), losses };
  },
});

export const lazyK = definePreset({
  schema: "slop.preset/1", id: "lang/lazy-k", name: "Lazy K",
  extensions: ["lazy"], semantics: SEM({ string: "utf8" }),
  lift(source) {
    const losses = new Losses();
    losses.t1("lazy-k/io", "Lazy K IO is Church-encoded lists over stdin/stdout; only the combinator term is lifted, apply()/s/k/i are runtime helpers");
    if (/[*]/.test(source)) {
      // Iota notation: * = apply, i = iota combinator.
      losses.t1("lazy-k/iota", "iota combinator lifted as iota() runtime helper");
      let j = 0;
      const parseIota = (): Expr => {
        while (j < source.length && /\s/.test(source[j]!)) j++;
        const c = source[j++] ?? "";
        if (c === "*") { const f = parseIota(); return apply(f, parseIota()); }
        if (c === "i") return name("iota");
        losses.t2("lazy-k/parse", `'${c}' is not iota notation (* apply, i iota)`);
        return name("iota");
      };
      const term = parseIota();
      while (j < source.length && /\s/.test(source[j]!)) j++;
      if (j < source.length) losses.t2("lazy-k/parse", "trailing input after the term");
      return { module: main([letS("_result", term)]), losses };
    }
    if (/^\s*[01]+\s*$/.test(source))
      losses.t2("lazy-k/jot", "jot (0/1) notation is native-only in this subset");
    let i = 0;
    const parse = (): Expr => {
      while (i < source.length && /\s/.test(source[i]!)) i++;
      const c = source[i] ?? "";
      if (c === "`") { i++; const f = parse(); const x = parse(); return apply(f, x); }
      if (c === "(") {
        i++; let term = parse();
        for (;;) {
          while (i < source.length && /\s/.test(source[i]!)) i++;
          if (source[i] === ")" || i >= source.length) { i++; break; }
          term = apply(term, parse());
        }
        return term;
      }
      if ("SKIski".includes(c)) { i++; return name(c.toLowerCase()); }
      losses.t2("lazy-k/parse", `'${c}' is not S/K/I, backtick, or parentheses (iota/jot forms are native-only here)`);
      i++; return name("i");
    };
    const term = source.trim() ? parse() : name("i");
    while (i < source.length && /\s/.test(source[i]!)) i++;
    if (i < source.length) losses.t2("lazy-k/parse", "trailing input after the term");
    return { module: main([letS("_result", term)]), losses };
  },
  emit(module) {
    const losses = new Losses();
    const body = mainBody(module);
    const stmt = body?.find((x) => x.kind === "let" && x.name === "_result");
    const hasIota = stmt?.kind === "let" &&
      JSON.stringify(stmt.init).includes('"iota"');
    if (hasIota) {
      const enc = (e: Expr): string => {
        if (e.kind === "call" && isName(e.callee, "apply"))
          return "*" + enc(e.args[0]!) + enc(e.args[1]!);
        if (e.kind === "name" && e.name === "iota") return "i";
        losses.t2("lazy-k/emit", "mixed iota/SKI term has no single Lazy K notation");
        return "i";
      };
      return { code: enc(stmt.init!) + "\n", losses };
    }
    return { code: combinatorModule(module, losses, "lazy-k", (e) =>
      e.kind === "name" && /^[ski]$/.test(e.name) ? e.name.toUpperCase() : null), losses };
  },
});

export const binaryLambda = definePreset({
  schema: "slop.preset/1", id: "lang/binary-lambda", name: "Binary Lambda Calculus",
  extensions: ["blc"], semantics: SEM({ string: "utf8" }),
  lift(source) {
    const losses = new Losses();
    losses.t1("binary-lambda/io", "BLC IO convention (input as Church list applied to the term) is not modeled; only the term is lifted");
    const bits = source.replace(/\s/g, "");
    if (/[^01]/.test(bits)) losses.t2("binary-lambda/parse", "source must be bits (00=lambda, 01=apply, 1^n0=variable)");
    let i = 0, depth = 0;
    const parse = (env: string[]): Expr => {
      if (bits.startsWith("00", i)) {
        i += 2; const v = `x${depth++}`;
        return { kind: "lambda", params: [{ name: v }], body: parse([v, ...env]) };
      }
      if (bits.startsWith("01", i)) { i += 2; const f = parse(env); return apply(f, parse(env)); }
      let n = 0; while (bits[i] === "1") { n++; i++; }
      if (bits[i] === "0") i++; else losses.t2("binary-lambda/parse", "truncated variable");
      const v = env[n - 1];
      if (!v) { losses.t2("binary-lambda/free-var", `de Bruijn index ${n} escapes its binders`); return name("x_free"); }
      return name(v);
    };
    const term = bits ? parse([]) : name("x_free");
    if (i < bits.length) losses.t1("binary-lambda/trailing", "trailing bits after the term ignored (BLC input convention)");
    return { module: main([letS("_result", term)]), losses };
  },
  emit(module) {
    const losses = new Losses();
    const body = mainBody(module);
    const stmt = body?.find((s) => s.kind === "let" && s.name === "_result");
    if (!stmt || stmt.kind !== "let" || !stmt.init) {
      losses.t2("binary-lambda/emit", "expected let _result = <lambda term>"); return { code: "", losses };
    }
    const enc = (e: Expr, env: string[]): string => {
      if (e.kind === "lambda" && !Array.isArray(e.body))
        return "00" + enc(e.body, [e.params[0]?.name ?? "_", ...env]);
      if (e.kind === "call" && isName(e.callee, "apply"))
        return "01" + enc(e.args[0]!, env) + enc(e.args[1]!, env);
      if (e.kind === "name") {
        const n = env.indexOf(e.name);
        if (n >= 0) return "1".repeat(n + 1) + "0";
      }
      losses.t2("binary-lambda/emit", `expression ${e.kind} is not a closed lambda term`);
      return "0010"; // identity, placeholder under refusal
    };
    return { code: enc(stmt.init, []) + "\n", losses };
  },
});

// ---------- INTERCAL (subset) ----------
export const intercal = definePreset({
  schema: "slop.preset/1", id: "lang/intercal", name: "INTERCAL",
  extensions: ["i"], semantics: SEM({ intOverflow: "wrap" }),
  lift(source) {
    const losses = new Losses();
    const body: Stmt[] = [];
    let commentNoted = false;
    const varName = (v: string) => (v[0] === "." ? "dot" : "colon") + v.slice(1);
    const exprOf = (s: string): Expr => {
      s = s.trim();
      if (/^#\d+$/.test(s)) return int(Number(s.slice(1)));
      if (/^[.:]\d+$/.test(s)) return name(varName(s));
      const binM = s.match(/^([.:]\d+|#\d+)\s*([$~])\s*([.:]\d+|#\d+)$/);
      if (binM) {
        losses.t1(binM[2] === "$" ? "intercal/interleave" : "intercal/select",
          binM[2] === "$"
            ? "$ interleaves bits; lowered to interleave(a, b) runtime helper"
            : "~ selects bits; lowered to select(a, b) runtime helper");
        return call(binM[2] === "$" ? "interleave" : "select",
          exprOf(binM[1]!), exprOf(binM[3]!));
      }
      losses.t2("intercal/expr", `'${s}' (interleave $ / select ~ / unary & V ? operators) is native-only in this subset`);
      return int(0);
    };
    for (const rawLine of source.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^PLEASE GIVE UP$/i.test(line)) { body.push({ kind: "return" }); continue; }
      const m = line.match(/^(?:\(\d+\)\s*)?(?:PLEASE\s+)?DO\s+(.+)$/i);
      if (!m) {
        if (!commentNoted) { commentNoted = true;
          losses.t1("intercal/comment", "unrecognized statements are comments in INTERCAL; dropped"); }
        continue;
      }
      const rest = m[1]!.trim();
      let mm: RegExpMatchArray | null;
      if ((mm = rest.match(/^([.:]\d+)\s*<-\s*(.+)$/)))
        body.push(asg(name(varName(mm[1]!)), exprOf(mm[2]!)));
      else if ((mm = rest.match(/^READ OUT\s+(.+)$/i))) {
        losses.t1("intercal/roman", "READ OUT prints Roman numerals; lowered to print(int)");
        for (const part of mm[1]!.split("+")) body.push(exprS(call("print", exprOf(part))));
      }
      else if ((mm = rest.match(/^WRITE IN\s+([.:]\d+(?:\s*\+\s*[.:]\d+)*)$/i))) {
        losses.t1("intercal/write-in", "WRITE IN reads spelled-out digits; lowered to read_int()");
        for (const part of mm[1]!.split("+"))
          body.push(asg(name(varName(part.trim())), call("read_int")));
      }
      else if (/^(COME FROM|NEXT|RESUME|FORGET|ABSTAIN|REINSTATE|STASH|RETRIEVE|IGNORE|REMEMBER)\b/i.test(rest))
        losses.t2("intercal/control", `'${rest.split(/\s/)[0]}' (COME FROM/NEXT/ABSTAIN family) is native-only in this subset`);
      else losses.t2("intercal/statement", `'${rest}' is outside the INTERCAL subset`);
    }
    return { module: main(body), losses };
  },
  emit(module) {
    const losses = new Losses();
    const body = mainBody(module);
    if (!body) { losses.t2("intercal/emit", "only a single _main program emits here"); return { code: "", losses }; }
    const lines: string[] = [];
    const varOf = (n: string) => {
      const m = n.match(/^(dot|colon)(\d+)$/);
      return m ? (m[1] === "dot" ? "." : ":") + m[2] : null;
    };
    const exprStr = (e: Expr): string | null => {
      if (e.kind === "int") return `#${e.value}`;
      if (e.kind === "name") return varOf(e.name);
      if (e.kind === "call" && e.callee.kind === "name" &&
          (e.callee.name === "interleave" || e.callee.name === "select")) {
        const a = e.args[0] ? exprStr(e.args[0]) : null;
        const b = e.args[1] ? exprStr(e.args[1]) : null;
        if (a && b) return `${a} ${e.callee.name === "interleave" ? "$" : "~"} ${b}`;
      }
      return null;
    };
    for (const s of body) {
      if (s.kind === "comment") continue;
      if (s.kind === "return") { lines.push("PLEASE GIVE UP"); continue; }
      if ((s.kind === "let" || s.kind === "assign")) {
        const n = s.kind === "let" ? s.name : s.target.kind === "name" ? s.target.name : "";
        const v = varOf(n); const val = s.kind === "let" ? s.init : s.value;
        if (v && val && isCall(val, "read_int")) { lines.push(`DO WRITE IN ${v}`); continue; }
        const vs = val ? exprStr(val) : null;
        if (v && vs) { lines.push(`DO ${v} <- ${vs}`); continue; }
      }
      if (s.kind === "expr" && isCall(s.expr, "print") && s.expr.kind === "call") {
        const vs = s.expr.args[0] ? exprStr(s.expr.args[0]) : null;
        if (vs) { losses.t1("intercal/roman", "READ OUT prints Roman numerals");
          lines.push(`PLEASE DO READ OUT ${vs}`); continue; }
      }
      losses.t2("intercal/emit", `statement ${s.kind} has no INTERCAL subset form (arithmetic needs interleave/select)`);
    }
    if (!lines.some((l) => l.includes("GIVE UP"))) lines.push("PLEASE GIVE UP");
    return { code: lines.join("\n") + "\n", losses };
  },
});

// ---------- LOLCODE ----------
type LolTok = { t: "num" | "str" | "word"; v: string };
function lolTokens(s: string): LolTok[] {
  const out: LolTok[] = []; let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (/\s|,/.test(c)) { i++; continue; }
    if (c === '"') {
      let v = ""; i++;
      while (i < s.length && s[i] !== '"') {
        if (s.startsWith(":)", i)) { v += "\n"; i += 2; }
        else if (s.startsWith(":>", i)) { v += "\t"; i += 2; }
        else if (s.startsWith(':"', i)) { v += '"'; i += 2; }
        else if (s.startsWith("::", i)) { v += ":"; i += 2; }
        else if (s.startsWith(":(", i)) {
          const close = s.indexOf(")", i + 2);
          const hex = close > 0 ? s.slice(i + 2, close) : "";
          if (/^[0-9A-Fa-f]+$/.test(hex)) {
            v += String.fromCodePoint(parseInt(hex, 16)); i = close + 1;
          } else v += s[i++];
        }
        else v += s[i++];
      }
      i++; out.push({ t: "str", v }); continue;
    }
    const m = s.slice(i).match(/^-?\d+(\.\d+)?|^[A-Za-z_][A-Za-z0-9_]*/)!;
    out.push({ t: /^-?\d/.test(m[0]) ? "num" : "word", v: m[0] });
    i += m[0].length;
  }
  return out;
}
class LolExpr {
  pos = 0;
  constructor(public toks: LolTok[], public losses: Losses) {}
  peek(k = 0) { return this.toks[this.pos + k]?.v; }
  next() { return this.toks[this.pos++]?.v ?? ""; }
  parse(): Expr {
    const w = this.peek(), w2 = this.peek(1);
    const binKw: Record<string, string> = {
      "SUM OF": "+", "DIFF OF": "-", "PRODUKT OF": "*", "QUOSHUNT OF": "/",
      "MOD OF": "%", "BIGGR OF": "max", "SMALLR OF": "min",
      "BOTH SAEM": "==", "BOTH OF": "&&", "EITHER OF": "||", "WON OF": "^",
    };
    const kw = `${w} ${w2}`;
    if (binKw[kw]) {
      this.pos += 2; const a = this.parse();
      if (this.peek() === "AN") this.pos++;
      const b = this.parse();
      if (kw === "WON OF")
        this.losses.t1("lolcode/won", "WON OF is TROOF xor; lowered to ^ (bitwise on NUMBR)");
      return binKw[kw] === "max" || binKw[kw] === "min"
        ? call(binKw[kw]!, a, b) : bin(binKw[kw]!, a, b);
    }
    if (w === "DIFFRINT") {
      this.pos++; const a = this.parse();
      if (this.peek() === "AN") this.pos++;
      return bin("!=", a, this.parse());
    }
    if (w === "NOT") { this.pos++; return { kind: "unary", op: "!", expr: this.parse() }; }
    if (w === "MAEK") {
      this.pos++; const a = this.parse();
      if (this.peek() === "A") this.pos++;
      const ty = this.next();
      const fn = { NUMBR: "int", NUMBAR: "float", YARN: "str", TROOF: "bool" }[ty];
      if (!fn) { this.losses.t2("lolcode/maek", `MAEK ... A ${ty} is outside the subset`); return a; }
      return call(fn, a);
    }
    if (w === "SMOOSH") {
      this.pos++; this.losses.t1("lolcode/smoosh", "SMOOSH string coercion lowered to +");
      let e = this.parse();
      while (this.peek() === "AN") { this.pos++; e = bin("+", e, this.parse()); }
      if (this.peek() === "MKAY") this.pos++;
      return e;
    }
    if (w === "I" && w2 === "IZ") {
      this.pos += 2; const fn = this.next(); const args: Expr[] = [];
      while (this.peek() === "YR") {
        this.pos++; args.push(this.parse());
        if (this.peek() === "AN") this.pos++; else break;
      }
      if (this.peek() === "MKAY") this.pos++;
      return { kind: "call", callee: name(fn), args };
    }
    if ((w === "ALL" || w === "ANY") && w2 === "OF") {
      this.pos += 2;
      let e = this.parse();
      while (this.peek() === "AN") {
        this.pos++;
        e = bin(w === "ALL" ? "&&" : "||", e, this.parse());
      }
      if (this.peek() === "MKAY") this.pos++;
      return e;
    }
    const t = this.toks[this.pos++];
    if (!t) { this.losses.t2("lolcode/expr", "missing expression"); return int(0); }
    if (t.t === "num") return t.v.includes(".") ? { kind: "float", value: Number(t.v) } : int(Number(t.v));
    if (t.t === "str") {
      if (t.v.includes(":{"))
        this.losses.t2("lolcode/string-interp",
          ":{var} string interpolation is native-only in this subset");
      return str(t.v);
    }
    if (t.v === "WIN") return { kind: "bool", value: true };
    if (t.v === "FAIL") return { kind: "bool", value: false };
    if (t.v === "NOOB") return { kind: "null" };
    return name(t.v);
  }
}
const lolExpr = (s: string, losses: Losses): Expr => new LolExpr(lolTokens(s), losses).parse();

export const lolcode = definePreset({
  schema: "slop.preset/1", id: "lang/lolcode", name: "LOLCODE",
  extensions: ["lol"], semantics: SEM({ string: "utf8", truthiness: "python" }),
  lift(source) {
    const losses = new Losses();
    const rawLines = source.split("\n").map((l) => {
      const btw = l.indexOf("BTW");
      return (btw >= 0 && !l.slice(0, btw).includes('"') ? l.slice(0, btw) : l).trim();
    });
    const lines: string[] = []; let inComment = false;
    for (const l of rawLines) {
      if (l.startsWith("OBTW")) { inComment = true; continue; }
      if (l.startsWith("TLDR")) { inComment = false; continue; }
      if (!inComment && l) lines.push(l);
    }
    let i = 0; const decls: Decl[] = [];
    const parseBlock = (stops: string[]): Stmt[] => {
      const body: Stmt[] = [];
      while (i < lines.length && !stops.some((s) => lines[i]!.startsWith(s))) {
        const s = parseStmt();
        if (s) body.push(s);
      }
      return body;
    };
    const parseStmt = (): Stmt | null => {
      const line = lines[i++]!;
      let m: RegExpMatchArray | null;
      if (/^HAI\b/.test(line) || line === "KTHXBYE") return null;
      if ((m = line.match(/^I HAS A (\w+)(?: ITZ (.+))?$/)))
        return letS(m[1]!, m[2] ? lolExpr(m[2], losses) : undefined);
      if ((m = line.match(/^(\w+) IS NOW A (\w+)$/))) {
        const fn = { NUMBR: "int", NUMBAR: "float", YARN: "str", TROOF: "bool" }[m[2]!];
        if (!fn) { losses.t2("lolcode/maek", `IS NOW A ${m[2]} is outside the subset`);
          return null; }
        return asg(name(m[1]!), call(fn, name(m[1]!)));
      }
      if ((m = line.match(/^(\w+) R (.+)$/))) return asg(name(m[1]!), lolExpr(m[2]!, losses));
      if ((m = line.match(/^(VISIBLE|INVISIBLE) (.+)$/))) {
        if (m[1] === "INVISIBLE") losses.t1("lolcode/invisible", "INVISIBLE (stderr) lowered to print");
        let rest = m[2]!;
        if (rest.endsWith("!")) { rest = rest.slice(0, -1);
          losses.t1("lolcode/visible-bang", "VISIBLE ... ! suppresses the newline; print may add one"); }
        const p = new LolExpr(lolTokens(rest), losses);
        let e = p.parse();
        while (p.peek() === "AN") { p.pos++; e = bin("+", e, p.parse());
          losses.t1("lolcode/visible-an", "VISIBLE a AN b concatenates without separator; lowered to +"); }
        return exprS(call("print", e));
      }
      if ((m = line.match(/^GIMMEH (\w+)$/))) return asg(name(m[1]!), call("input"));
      if (line === "O RLY?") {
        if (lines[i]?.startsWith("YA RLY")) i++;
        const then = parseBlock(["MEBBE", "NO WAI", "OIC"]);
        let els: Stmt[] | undefined;
        const chain = (): Stmt[] | undefined => {
          if (lines[i]?.startsWith("MEBBE")) {
            const cond = lolExpr(lines[i++]!.slice(5).trim(), losses);
            const t = parseBlock(["MEBBE", "NO WAI", "OIC"]);
            return [{ kind: "if", cond, then: t, else: chain() }];
          }
          if (lines[i]?.startsWith("NO WAI")) { i++; return parseBlock(["OIC"]); }
          return undefined;
        };
        els = chain();
        if (lines[i]?.startsWith("OIC")) i++;
        return { kind: "if", cond: name("IT"), then, else: els };
      }
      if ((m = line.match(/^IM IN YR (\w+)(?: (UPPIN|NERFIN) YR (\w+))?(?: (TIL|WILE) (.+))?$/))) {
        const label = m[1]!;
        const body = parseBlock([`IM OUTTA YR ${label}`]);
        if (i < lines.length) i++;
        if (m[2]) body.push(asg(name(m[3]!), bin(m[2] === "UPPIN" ? "+" : "-", name(m[3]!), int(1))));
        const cond = m[4] ? (m[4] === "TIL"
          ? { kind: "unary", op: "!", expr: lolExpr(m[5]!, losses) } as Expr
          : lolExpr(m[5]!, losses)) : { kind: "bool", value: true } as Expr;
        return { kind: "while", cond, body };
      }
      if ((m = line.match(/^HOW IZ I (\w+)((?: YR \w+)(?: AN YR \w+)*)?$/))) {
        const params = m[2] ? [...m[2].matchAll(/YR (\w+)/g)].map((x) => ({ name: x[1]! })) : [];
        const body = parseBlock(["IF U SAY SO"]);
        if (i < lines.length) i++;
        decls.push({ kind: "fn", name: m[1]!, params, body, exported: true });
        return null;
      }
      if ((m = line.match(/^FOUND YR (.+)$/))) return { kind: "return", value: lolExpr(m[1]!, losses) };
      if (line === "GTFO") return { kind: "break" };
      if (/^(WTF\?|CAN HAS|IM IN YR.*OMG)/.test(line)) {
        losses.t2("lolcode/switch", "WTF?/OMG switch and CAN HAS imports are native-only in this subset");
        return null;
      }
      // bare expression statement sets IT
      return asg(name("IT"), lolExpr(line, losses));
    };
    const body = parseBlock([]);
    return { module: main(body, decls), losses };
  },
  emit(module) {
    const losses = new Losses();
    let loopId = 0;
    const exprStr = (e: Expr): string => {
      switch (e.kind) {
        case "int": case "float": return String(e.value);
        case "bool": return e.value ? "WIN" : "FAIL";
        case "string":
          return `"${e.value.replace(/:/g, "::").replace(/\n/g, ":)")
            .replace(/\t/g, ":>").replace(/"/g, ':"')}"`;
        case "null": return "NOOB";
        case "name": return e.name;
        case "unary":
          if (e.op === "!") return `NOT ${exprStr(e.expr)}`;
          if (e.op === "-") return `DIFF OF 0 AN ${exprStr(e.expr)}`;
          losses.t2("lolcode/unary", `unary ${e.op}`); return "0";
        case "binary": {
          const a = exprStr(e.left), b = exprStr(e.right);
          const kw: Record<string, string> = { "+": "SUM OF", "-": "DIFF OF", "*": "PRODUKT OF",
            "/": "QUOSHUNT OF", "%": "MOD OF", "==": "BOTH SAEM", "&&": "BOTH OF",
            "||": "EITHER OF", "^": "WON OF" };
          if (kw[e.op]) return `${kw[e.op]} ${a} AN ${b}`;
          if (e.op === "!=") return `DIFFRINT ${a} AN ${b}`;
          if (e.op === "<") return `DIFFRINT ${a} AN BIGGR OF ${a} AN ${b}`;
          if (e.op === ">") return `DIFFRINT ${a} AN SMALLR OF ${a} AN ${b}`;
          if (e.op === "<=") return `BOTH SAEM ${a} AN SMALLR OF ${a} AN ${b}`;
          if (e.op === ">=") return `BOTH SAEM ${a} AN BIGGR OF ${a} AN ${b}`;
          losses.t2("lolcode/op", `operator ${e.op}`); return "0";
        }
        case "call": {
          if (e.callee.kind === "name") {
            const cast = { int: "NUMBR", float: "NUMBAR", str: "YARN", bool: "TROOF" }[e.callee.name];
            if (cast && e.args[0]) return `MAEK ${exprStr(e.args[0])} A ${cast}`;
            if (e.callee.name === "max") return `BIGGR OF ${exprStr(e.args[0]!)} AN ${exprStr(e.args[1]!)}`;
            if (e.callee.name === "min") return `SMALLR OF ${exprStr(e.args[0]!)} AN ${exprStr(e.args[1]!)}`;
            return `I IZ ${e.callee.name}${e.args.map((a) => ` YR ${exprStr(a)}`).join(" AN")}${e.args.length ? " MKAY" : ""}`;
          }
          losses.t2("lolcode/call", "non-name callee"); return "0";
        }
        default:
          losses.t2(`lolcode/${e.kind}`, `${e.kind} expressions are native-only in this subset`);
          return "0";
      }
    };
    const stmtLines = (ss: Stmt[], indent: string): string[] => ss.flatMap((s): string[] => {
      switch (s.kind) {
        case "let": return [`${indent}I HAS A ${s.name}${s.init ? ` ITZ ${exprStr(s.init)}` : ""}`];
        case "assign": {
          if (s.target.kind !== "name") { losses.t2("lolcode/assign", "non-variable target"); return []; }
          if (isCall(s.value, "input")) return [`${indent}GIMMEH ${s.target.name}`];
          if (s.value.kind === "call" && s.value.callee.kind === "name" &&
              s.value.args[0] && isName(s.value.args[0], s.target.name)) {
            const ty = { int: "NUMBR", float: "NUMBAR", str: "YARN",
              bool: "TROOF" }[s.value.callee.name];
            if (ty) return [`${indent}${s.target.name} IS NOW A ${ty}`];
          }
          return [`${indent}${s.target.name} R ${exprStr(s.value)}`];
        }
        case "expr":
          if (isCall(s.expr, "print") && s.expr.kind === "call")
            return [`${indent}VISIBLE ${exprStr(s.expr.args[0] ?? str(""))}`];
          return [`${indent}${exprStr(s.expr)}`];
        case "if": {
          const head = isName(s.cond, "IT") ? [] : [`${indent}${exprStr(s.cond)}`];
          const out = [...head, `${indent}O RLY?`, `${indent}YA RLY`,
            ...stmtLines(s.then, indent + "  ")];
          if (s.else?.length === 1 && s.else[0]!.kind === "if") {
            const e = s.else[0] as Extract<Stmt, { kind: "if" }>;
            out.push(`${indent}MEBBE ${exprStr(e.cond)}`, ...stmtLines(e.then, indent + "  "));
            if (e.else) out.push(`${indent}NO WAI`, ...stmtLines(e.else, indent + "  "));
          } else if (s.else) out.push(`${indent}NO WAI`, ...stmtLines(s.else, indent + "  "));
          out.push(`${indent}OIC`);
          return out;
        }
        case "while": {
          const label = `loop${loopId++}`;
          return [`${indent}IM IN YR ${label} WILE ${exprStr(s.cond)}`,
            ...stmtLines(s.body, indent + "  "), `${indent}IM OUTTA YR ${label}`];
        }
        case "return": return [`${indent}FOUND YR ${s.value ? exprStr(s.value) : "NOOB"}`];
        case "break": return [`${indent}GTFO`];
        case "comment": return [`${indent}BTW ${s.text}`];
        default:
          losses.t2(`lolcode/${s.kind}`, `${s.kind} statements are native-only in this subset`);
          return [];
      }
    });
    const out = ["HAI 1.2"];
    for (const d of module.decls) {
      if (d.kind === "fn" && d.name !== "_main") {
        out.push(`HOW IZ I ${d.name}${d.params.map((p) => ` YR ${p.name}`).join(" AN")}`,
          ...stmtLines(d.body, "  "), "IF U SAY SO");
      } else if (d.kind === "fn") out.push(...stmtLines(d.body, ""));
      else if (d.kind === "comment") out.push(`BTW ${d.text}`);
      else losses.t2(`lolcode/${d.kind}`, `${d.kind} declarations are native-only in this subset`);
    }
    out.push("KTHXBYE");
    return { code: out.join("\n") + "\n", losses };
  },
});

// ---------- ArnoldC ----------
const ARNOLD_CHAIN: Record<string, string> = {
  "GET UP": "+", "GET DOWN": "-", "YOU'RE FIRED": "*", "HE HAD TO SPLIT": "/",
  "I LET HIM GO": "%", "YOU ARE NOT YOU YOU ARE ME": "==",
  "LET OFF SOME STEAM BENNET": ">", "CONSIDER THAT A DIVORCE": "||", "KNOCK KNOCK": "&&",
};
export const arnoldc = definePreset({
  schema: "slop.preset/1", id: "lang/arnoldc", name: "ArnoldC",
  extensions: ["arnoldc"], semantics: SEM({ string: "utf8" }),
  lift(source) {
    const losses = new Losses();
    const lines = source.split("\n").map((l) => l.trim()).filter(Boolean);
    const decls: Decl[] = [];
    let i = 0;
    const value = (s: string): Expr => {
      s = s.trim();
      if (/^-?\d+$/.test(s)) return int(Number(s));
      if (/^".*"$/.test(s)) return str(s.slice(1, -1));
      if (s === "@NO PROBLEMO") return int(1);
      if (s === "@I LIED") return int(0);
      if (/^[A-Za-z_]\w*$/.test(s)) return name(s);
      losses.t2("arnoldc/value", `'${s}' is not an ArnoldC value (number/string/@NO PROBLEMO/@I LIED/variable)`);
      return int(0);
    };
    const parseBlock = (stops: string[]): Stmt[] => {
      const body: Stmt[] = [];
      while (i < lines.length && !stops.some((s) => lines[i]!.startsWith(s))) {
        const s = parseStmt();
        if (s) body.push(s);
      }
      return body;
    };
    const parseStmt = (): Stmt | null => {
      const line = lines[i++]!;
      let m: RegExpMatchArray | null;
      if (line === "IT'S SHOWTIME" || line === "YOU HAVE BEEN TERMINATED") return null;
      if ((m = line.match(/^TALK TO THE HAND (.+)$/)))
        return exprS(call("print", value(m[1]!)));
      if ((m = line.match(/^HEY CHRISTMAS TREE (\w+)$/))) {
        const init = lines[i]?.startsWith("YOU SET US UP")
          ? value(lines[i++]!.slice("YOU SET US UP".length)) : int(0);
        return letS(m[1]!, init);
      }
      if ((m = line.match(/^I NEED YOUR CLOTHES YOUR BOOTS AND YOUR MOTORCYCLE (\w+)$/)))
        return letS(m[1]!, int(0));
      if ((m = line.match(/^GET YOUR ASS TO MARS (\w+)$/))) {
        const target = m[1]!;
        if (!lines[i]?.startsWith("DO IT NOW")) {
          losses.t2("arnoldc/assign", "GET YOUR ASS TO MARS must be followed by DO IT NOW"); return null;
        }
        const first = lines[i++]!.slice("DO IT NOW".length).trim();
        // DO IT NOW <method> <args…> : call assignment (no chain after)
        const callM = first.match(/^([A-Za-z_]\w*)((?:\s+\S+)+)$/);
        if (callM && !/^-?\d+$/.test(callM[1]!) &&
            !Object.keys(ARNOLD_CHAIN).some((k) => lines[i]?.startsWith(k + " "))) {
          const args = callM[2]!.trim().split(/\s+/).map((a) => value(a));
          return asg(name(target),
            { kind: "call", callee: name(callM[1]!), args });
        }
        let e = value(first);
        for (;;) {
          const opLine = Object.keys(ARNOLD_CHAIN).find((k) => lines[i]?.startsWith(k + " "));
          if (!opLine) break;
          const operand = value(lines[i++]!.slice(opLine.length));
          e = bin(ARNOLD_CHAIN[opLine]!, e, operand);
        }
        return asg(name(target), e);
      }
      if ((m = line.match(/^BECAUSE I'M GOING TO SAY PLEASE (.+)$/))) {
        const cond = value(m[1]!);
        const then = parseBlock(["BULLSHIT", "YOU HAVE NO RESPECT FOR LOGIC"]);
        let els: Stmt[] | undefined;
        if (lines[i]?.startsWith("BULLSHIT")) {
          i++; els = parseBlock(["YOU HAVE NO RESPECT FOR LOGIC"]);
        }
        if (i < lines.length) i++;
        return { kind: "if", cond: bin("!=", cond, int(0)), then, else: els };
      }
      if ((m = line.match(/^STICK AROUND (.+)$/))) {
        const cond = value(m[1]!);
        const body = parseBlock(["CHILL"]);
        if (i < lines.length) i++;
        return { kind: "while", cond: bin("!=", cond, int(0)), body };
      }
      if ((m = line.match(/^I'LL BE BACK (.+)$/))) return { kind: "return", value: value(m[1]!) };
      if ((m = line.match(/^LISTEN TO ME VERY CAREFULLY (\w+)$/))) {
        const params: { name: string }[] = [];
        while (lines[i]?.startsWith(
            "I NEED YOUR CLOTHES YOUR BOOTS AND YOUR MOTORCYCLE")) {
          const arg = lines[i++]!.split(/\s+/).pop()!;
          params.push({ name: arg });
        }
        const body = parseBlock(["HASTA LA VISTA"]);
        if (!lines[i]?.startsWith("HASTA LA VISTA")) {
          losses.t2("arnoldc/function",
            `method ${m[1]} has no HASTA LA VISTA, BABY terminator`);
          return null;
        }
        i++;
        decls.push({ kind: "fn", name: m[1]!, params, body, exported: true });
        return null;
      }
      if ((m = line.match(/^DO IT NOW ([A-Za-z_]\w*)((?:\s+\S+)*)$/))) {
        const args = m[2]!.trim() ? m[2]!.trim().split(/\s+/).map((a) => value(a)) : [];
        return exprS({ kind: "call", callee: name(m[1]!), args });
      }
      if (/^(HASTA LA VISTA|GIVE THESE PEOPLE AIR)/.test(line)) {
        losses.t2("arnoldc/function", `'${line}' outside a method definition`);
        return null;
      }
      losses.t2("arnoldc/statement", `'${line}' is outside the ArnoldC subset`);
      return null;
    };
    return { module: main(parseBlock([]), decls), losses };
  },
  emit(module) {
    const losses = new Losses();
    const primary = (e: Expr): string | null =>
      e.kind === "int" ? String(e.value)
      : e.kind === "string" && !e.value.includes('"') ? `"${e.value}"`
      : e.kind === "bool" ? (e.value ? "@NO PROBLEMO" : "@I LIED")
      : e.kind === "name" ? e.name : null;
    const chainLines = (target: string, e: Expr): string[] | null => {
      const first = primary(e);
      if (first) return [`GET YOUR ASS TO MARS ${target}`, `DO IT NOW ${first}`];
      if (e.kind === "binary") {
        const opLine = Object.entries(ARNOLD_CHAIN).find(([, v]) => v === e.op)?.[0];
        const right = primary(e.right);
        const left = chainLines(target, e.left);
        if (opLine && right && left) return [...left, `${opLine} ${right}`];
      }
      return null;
    };
    const stmtLines = (ss: Stmt[]): string[] => ss.flatMap((s): string[] => {
      switch (s.kind) {
        case "let": {
          const init = s.init ? primary(s.init) : "0";
          if (init) return [`HEY CHRISTMAS TREE ${s.name}`, `YOU SET US UP ${init}`];
          const chain = s.init ? chainLines(s.name, s.init) : null;
          if (chain) return [`HEY CHRISTMAS TREE ${s.name}`, "YOU SET US UP 0", ...chain];
          losses.t2("arnoldc/let", `initializer for ${s.name}`); return [];
        }
        case "assign": {
          if (s.target.kind !== "name") { losses.t2("arnoldc/assign", "non-variable target"); return []; }
          if (s.value.kind === "call" && s.value.callee.kind === "name") {
            const args = s.value.args.map((a) => primary(a));
            if (args.every((a) => a !== null))
              return [`GET YOUR ASS TO MARS ${s.target.name}`,
                `DO IT NOW ${s.value.callee.name}${args.length ? " " + args.join(" ") : ""}`];
            losses.t2("arnoldc/call", "call arguments must be values"); return [];
          }
          const chain = chainLines(s.target.name, s.value);
          if (chain) return chain;
          losses.t2("arnoldc/assign", "value is not an ArnoldC chain expression"); return [];
        }
        case "expr": {
          if (isCall(s.expr, "print") && s.expr.kind === "call") {
            const a = s.expr.args[0]!;
            const p = primary(a);
            if (p) return [`TALK TO THE HAND ${p}`];
            const chain = chainLines("_tmp", a);
            if (chain) return [...chain, "TALK TO THE HAND _tmp"];
          }
          if (s.expr.kind === "call" && s.expr.callee.kind === "name") {
            const args = s.expr.args.map((a) => primary(a));
            if (args.every((a) => a !== null))
              return [`DO IT NOW ${s.expr.callee.name}${args.length ? " " + args.join(" ") : ""}`];
          }
          losses.t2("arnoldc/expr", "only TALK TO THE HAND print / DO IT NOW call emits here"); return [];
        }
        case "if": {
          const cond = s.cond.kind === "binary" && s.cond.op === "!=" &&
            s.cond.right.kind === "int" && s.cond.right.value === 0 ? s.cond.left : s.cond;
          const p = primary(cond);
          const head = p ? [`BECAUSE I'M GOING TO SAY PLEASE ${p}`]
            : [...(chainLines("_cond", cond) ?? []), "BECAUSE I'M GOING TO SAY PLEASE _cond"];
          if (!p && !chainLines("_cond", cond)) { losses.t2("arnoldc/if", "condition"); return []; }
          return [...head, ...stmtLines(s.then),
            ...(s.else ? ["BULLSHIT", ...stmtLines(s.else)] : []),
            "YOU HAVE NO RESPECT FOR LOGIC"];
        }
        case "while": {
          const cond = s.cond.kind === "binary" && s.cond.op === "!=" &&
            s.cond.right.kind === "int" && s.cond.right.value === 0 ? s.cond.left : s.cond;
          const p = primary(cond);
          if (!p) { losses.t2("arnoldc/while", "while condition must be a variable/value (it is re-read each iteration)"); return []; }
          return [`STICK AROUND ${p}`, ...stmtLines(s.body), "CHILL"];
        }
        case "return": {
          const p = s.value ? primary(s.value) : "@I LIED";
          if (p) return [`I'LL BE BACK ${p}`];
          const chain = s.value ? chainLines("_ret", s.value) : null;
          if (chain) return [...chain, "I'LL BE BACK _ret"];
          losses.t2("arnoldc/return", "return value"); return [];
        }
        case "comment": return [];
        default:
          losses.t2(`arnoldc/${s.kind}`, `${s.kind} is native-only in this subset`); return [];
      }
    });
    const out = ["IT'S SHOWTIME"];
    const methods: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "fn" && d.name === "_main") out.push(...stmtLines(d.body));
      else if (d.kind === "fn") {
        methods.push(`LISTEN TO ME VERY CAREFULLY ${d.name}`,
          ...d.params.map((prm) =>
            `I NEED YOUR CLOTHES YOUR BOOTS AND YOUR MOTORCYCLE ${prm.name}`),
          ...stmtLines(d.body), "HASTA LA VISTA, BABY");
      }
      else if (d.kind === "comment") continue;
      else losses.t2("arnoldc/function", "declarations are native-only in this subset");
    }
    out.push("YOU HAVE BEEN TERMINATED", ...methods);
    return { code: out.join("\n") + "\n", losses };
  },
});

// ---------- Rockstar ----------
const ROCK_COMMON = ["a", "an", "the", "my", "your", "his", "her", "their"];
function rockVarName(words: string[]): string {
  return words.map((w) => w.toLowerCase()).join("_");
}
export const rockstar = definePreset({
  schema: "slop.preset/1", id: "lang/rockstar", name: "Rockstar",
  extensions: ["rock"], semantics: SEM({ string: "utf8", truthiness: "python" }),
  lift(source) {
    const losses = new Losses();
    const lines = source.split("\n").map((l) => l.trim());
    let i = 0;
    const known = new Set<string>();
    let lastVar = "";
    const decls: Decl[] = [];
    // expression parser over words
    const parseExprStr = (s: string): Expr => {
      const toks: string[] = [];
      const re = /"([^"]*)"|'([^']*)'|-?\d+(?:\.\d+)?|[A-Za-z]+|,/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(s))) toks.push(m[0]);
      let p = 0;
      const peek = (k = 0) => toks[p + k] ?? "";
      const low = (k = 0) => peek(k).toLowerCase();
      const parseOr = (): Expr => {
        let e = parseAnd();
        while (low() === "or") { p++; e = bin("||", e, parseAnd()); }
        return e;
      };
      const parseAnd = (): Expr => {
        let e = parseCmp();
        while (low() === "and") { p++; e = bin("&&", e, parseCmp()); }
        return e;
      };
      const parseCmp = (): Expr => {
        const a = parseAdd();
        const phrases: [string[], string][] = [
          [["is", "higher", "than"], ">"], [["is", "greater", "than"], ">"],
          [["is", "bigger", "than"], ">"], [["is", "stronger", "than"], ">"],
          [["is", "lower", "than"], "<"], [["is", "less", "than"], "<"],
          [["is", "smaller", "than"], "<"], [["is", "weaker", "than"], "<"],
          [["is", "as", "high", "as"], ">="], [["is", "as", "great", "as"], ">="],
          [["is", "as", "big", "as"], ">="], [["is", "as", "strong", "as"], ">="],
          [["is", "as", "low", "as"], "<="], [["is", "as", "little", "as"], "<="],
          [["is", "as", "small", "as"], "<="], [["is", "as", "weak", "as"], "<="],
          [["ain", "t"], "!="], [["isn", "t"], "!="], [["is", "not"], "!="],
          [["is"], "=="],
        ];
        for (const [words, op] of phrases) {
          if (words.every((w, k) => low(k) === w)) {
            p += words.length;
            return bin(op, a, parseAdd());
          }
        }
        return a;
      };
      const parseAdd = (): Expr => {
        let e = parseMul();
        while (["plus", "with", "minus", "without"].includes(low())) {
          const op = ["plus", "with"].includes(low()) ? "+" : "-";
          p++; e = bin(op, e, parseMul());
        }
        return e;
      };
      const parseMul = (): Expr => {
        let e = parseUnary();
        while (["times", "over"].includes(low())) {
          const op = low() === "times" ? "*" : "/";
          p++; e = bin(op, e, parseUnary());
        }
        return e;
      };
      const parseUnary = (): Expr => {
        if (low() === "not") { p++; return { kind: "unary", op: "!", expr: parseUnary() }; }
        return parsePrimary();
      };
      const parsePrimary = (): Expr => {
        const t = peek();
        if (/^-?\d/.test(t)) { p++; return t.includes(".")
          ? { kind: "float", value: Number(t) } : int(Number(t)); }
        if (t.startsWith('"') || t.startsWith("'")) { p++; return str(t.slice(1, -1)); }
        const l = low();
        if (l === "true") { p++; return { kind: "bool", value: true }; }
        if (l === "false") { p++; return { kind: "bool", value: false }; }
        if (["nothing", "nobody", "nowhere"].includes(l)) { p++; return int(0); }
        if (["it", "he", "she", "they", "him", "her", "them"].includes(l)) {
          p++;
          if (!lastVar) losses.t2("rockstar/pronoun", "pronoun with no antecedent variable");
          return name(lastVar || "it");
        }
        // function call: Name [Name…] taking a, b
        if (/^[A-Z]/.test(t)) {
          let q = p;
          while (/^[A-Z]/.test(toks[q] ?? "") &&
                 (toks[q] ?? "").toLowerCase() !== "taking") q++;
          if ((toks[q] ?? "").toLowerCase() === "taking" && q > p) {
            const fn = rockVarName(toks.slice(p, q)); p = q + 1;
            const args = [parseOr()];
            while (peek() === ",") { p++; args.push(parseOr()); }
            return { kind: "call", callee: name(fn), args };
          }
        }
        if (/^[A-Z]/.test(t) && low(1) === "taking") {
          const fn = t.toLowerCase(); p += 2;
          const args = [parseOr()];
          while (peek() === ",") { p++; args.push(parseOr()); }
          return { kind: "call", callee: name(fn), args };
        }
        // variable: longest known / common-var / proper / single word
        for (let len = Math.min(4, toks.length - p); len >= 1; len--) {
          const cand = rockVarName(toks.slice(p, p + len));
          if (known.has(cand)) { p += len; return name(cand); }
        }
        if (ROCK_COMMON.includes(l) && /^[A-Za-z]+$/.test(peek(1))) {
          const v = rockVarName([t, peek(1)]); p += 2; known.add(v); return name(v);
        }
        if (/^[A-Z]/.test(t)) {
          const words = [t]; p++;
          while (/^[A-Z]/.test(peek()) && !["taking"].includes(low())) words.push(toks[p++]!);
          const v = rockVarName(words); known.add(v); return name(v);
        }
        p++; const v = t.toLowerCase(); known.add(v); return name(v);
      };
      const e = parseOr();
      if (p < toks.length)
        losses.t2("rockstar/expr", `unparsed expression tail '${toks.slice(p).join(" ")}'`);
      return e;
    };
    const poetic = (s: string): Expr => {
      const digits = s.split(/\s+/).filter(Boolean)
        .map((w) => String(w.replace(/[^A-Za-z-]/g, "").length % 10)).join("");
      return int(Number(digits || "0"));
    };
    const parseBlock = (): Stmt[] => {
      const body: Stmt[] = [];
      while (i < lines.length && lines[i] !== "" && !/^else\b/i.test(lines[i]!)) {
        const s = parseStmt();
        if (s) body.push(s);
      }
      if (i < lines.length && lines[i] === "") i++; // blank terminates block
      return body;
    };
    const varOf = (s: string): string => {
      const v = rockVarName(s.trim().split(/\s+/));
      known.add(v); lastVar = v; return v;
    };
    const parseStmt = (): Stmt | null => {
      const raw = lines[i++]!;
      const line = raw.replace(/[.!?;]+$/, "").trim();
      let m: RegExpMatchArray | null;
      if ((m = line.match(/^(Say|Shout|Scream|Whisper)\s+(.+)$/i))) {
        if (/^whisper$/i.test(m[1]!))
          losses.t1("rockstar/whisper", "Whisper prints lowercase; lowered to print");
        return exprS(call("print", parseExprStr(m[2]!)));
      }
      if ((m = line.match(/^Listen to\s+(.+)$/i))) {
        losses.t1("rockstar/listen", "Listen reads a line (numeric input converts); lowered to input()");
        return asg(name(varOf(m[1]!)), call("input"));
      }
      if ((m = line.match(/^Put\s+(.+)\s+into\s+(.+)$/i)))
        return asg(name(varOf(m[2]!)), parseExprStr(m[1]!));
      if ((m = line.match(/^Let\s+(.+?)\s+be\s+(?:like\s+)?(.+)$/i))) {
        const rhs = /like\s/i.test(line) ? poetic(m[2]!) : parseExprStr(m[2]!);
        return asg(name(varOf(m[1]!)), rhs);
      }
      if ((m = line.match(/^(?:Build|Knock)\s+(.+?)\s+((?:up|down)(?:\s+(?:up|down))*)$/i))) {
        const n = m[2]!.split(/\s+/).length;
        const v = varOf(m[1]!);
        return asg(name(v), bin(/^build/i.test(line) ? "+" : "-", name(v), int(n)));
      }
      if ((m = line.match(/^If\s+(.+)$/i))) {
        const cond = parseExprStr(m[1]!);
        const then = parseBlock();
        let els: Stmt[] | undefined;
        if (i < lines.length && /^else\b/i.test(lines[i]!)) { i++; els = parseBlock(); }
        return { kind: "if", cond, then, else: els };
      }
      if ((m = line.match(/^(While|Until)\s+(.+)$/i))) {
        const cond0 = parseExprStr(m[2]!);
        const cond = /^until/i.test(line)
          ? { kind: "unary", op: "!", expr: cond0 } as Expr : cond0;
        return { kind: "while", cond, body: parseBlock() };
      }
      if (/^Break( it down)?$/i.test(line)) return { kind: "break" };
      if (/^(Take it to the top|Continue)$/i.test(line)) return { kind: "continue" };
      if ((m = line.match(/^Give back\s+(.+)$/i)))
        return { kind: "return", value: parseExprStr(m[1]!) };
      if ((m = line.match(/^([A-Z][A-Za-z]*(?: [A-Z][A-Za-z]*)*)\s+(?:takes|wants)\s+(.+)$/))) {
        const params = m[2]!.split(/\s*(?:,|and|&)\s*/).filter(Boolean)
          .map((p) => ({ name: varOf(p) }));
        const body = parseBlock();
        decls.push({ kind: "fn", name: rockVarName(m[1]!.split(/\s+/)),
          params, body, exported: true });
        return null;
      }
      if ((m = line.match(/^(.+?)\s+says\s+(.+)$/i)))
        return asg(name(varOf(m[1]!)), str(m[2]!));
      if ((m = line.match(/^(.+?)\s+(?:is|was|were)\s+(.+)$/i))) {
        const rhs = m[2]!.trim();
        const v = varOf(m[1]!);
        if (/^-?\d/.test(rhs) || /^["']/.test(rhs) ||
            /^(true|false|nothing|nobody|nowhere)$/i.test(rhs))
          return asg(name(v), parseExprStr(rhs));
        return asg(name(v), poetic(rhs));
      }
      if (/^[A-Z][A-Za-z]*(?: [A-Z][A-Za-z]*)*\s+taking\s+/.test(line))
        return exprS(parseExprStr(line));
      losses.t2("rockstar/statement", `'${raw}' is outside the Rockstar subset (arrays/rock/roll, ninja strings)`);
      return null;
    };
    const body: Stmt[] = [];
    while (i < lines.length) {
      if (lines[i] === "") { i++; continue; }
      const s = parseStmt();
      if (s) body.push(s);
    }
    return { module: main(body, decls), losses };
  },
  emit(module) {
    const losses = new Losses();
    const varStr = (n: string): string | null => {
      if (/^[a-z]+$/.test(n)) return n;
      const parts = n.split("_");
      if (ROCK_COMMON.includes(parts[0]!) && parts.length === 2) return parts.join(" ");
      if (parts.every((p) => /^[a-z]+$/.test(p)))
        return parts.map((p) => p[0]!.toUpperCase() + p.slice(1)).join(" ");
      return null;
    };
    const exprStr = (e: Expr): string => {
      switch (e.kind) {
        case "int": case "float": return String(e.value);
        case "bool": return e.value ? "true" : "false";
        case "string": return `"${e.value}"`;
        case "null": return "nothing";
        case "name": return varStr(e.name) ?? e.name;
        case "unary":
          if (e.op === "!") return `not ${exprStr(e.expr)}`;
          if (e.op === "-") return `nothing minus ${exprStr(e.expr)}`;
          losses.t2("rockstar/unary", `unary ${e.op}`); return "0";
        case "binary": {
          const a = exprStr(e.left), b = exprStr(e.right);
          const kw: Record<string, string> = { "+": "plus", "-": "minus", "*": "times",
            "/": "over", "==": "is", "!=": "ain't", ">": "is higher than",
            "<": "is lower than", ">=": "is as high as", "<=": "is as low as",
            "&&": "and", "||": "or" };
          if (kw[e.op]) return `${a} ${kw[e.op]} ${b}`;
          losses.t2("rockstar/op", `operator ${e.op}`); return "0";
        }
        case "call":
          if (e.callee.kind === "name")
            return `${e.callee.name.split("_").map((w) =>
              w[0]!.toUpperCase() + w.slice(1)).join(" ")} taking ${e.args.map(exprStr).join(", ")}`;
          losses.t2("rockstar/call", "non-name callee"); return "0";
        default:
          losses.t2(`rockstar/${e.kind}`, `${e.kind} is native-only in this subset`); return "0";
      }
    };
    const stmtLines = (ss: Stmt[]): string[] => ss.flatMap((s): string[] => {
      switch (s.kind) {
        case "let": case "assign": {
          const n = s.kind === "let" ? s.name
            : s.target.kind === "name" ? s.target.name : "";
          const val = s.kind === "let" ? s.init : s.value;
          const v = varStr(n);
          if (!v || !val) { losses.t2("rockstar/assign", `variable ${n}`); return []; }
          if (isCall(val, "input")) return [`Listen to ${v}`];
          if (val.kind === "binary" && (val.op === "+" || val.op === "-") &&
              isName(val.left, n) && val.right.kind === "int" && val.right.value === 1)
            return [val.op === "+" ? `Build ${v} up` : `Knock ${v} down`];
          return [`Put ${exprStr(val)} into ${v}`];
        }
        case "expr":
          if (isCall(s.expr, "print") && s.expr.kind === "call")
            return [`Say ${exprStr(s.expr.args[0] ?? str(""))}`];
          return [exprStr(s.expr)];
        case "if":
          return [`If ${exprStr(s.cond)}`, ...stmtLines(s.then), "",
            ...(s.else ? ["Else", ...stmtLines(s.else), ""] : [])];
        case "while": {
          if (s.cond.kind === "unary" && s.cond.op === "!")
            return [`Until ${exprStr(s.cond.expr)}`, ...stmtLines(s.body), ""];
          return [`While ${exprStr(s.cond)}`, ...stmtLines(s.body), ""];
        }
        case "return": return [`Give back ${s.value ? exprStr(s.value) : "nothing"}`];
        case "break": return ["Break it down"];
        case "continue": return ["Take it to the top"];
        case "comment": return [];
        default:
          losses.t2(`rockstar/${s.kind}`, `${s.kind} is native-only in this subset`); return [];
      }
    });
    const out: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "fn" && d.name !== "_main") {
        out.push(`${d.name.split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ")} takes ${d.params.map((p) => varStr(p.name) ?? p.name).join(" and ")}`,
          ...stmtLines(d.body), "");
      } else if (d.kind === "fn") out.push(...stmtLines(d.body));
      else if (d.kind === "comment") continue;
      else losses.t2(`rockstar/${d.kind}`, `${d.kind} declarations are native-only in this subset`);
    }
    return { code: out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n", losses };
  },
});

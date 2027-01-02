// Esoteric presets (5): Brainfuck, Whitespace, Befunge-93, Malbolge, Piet.
//
// Machine models lift explicitly, never idiom-matched into fake code:
//  - Brainfuck: tape/ptr statements (let tape = [0] * 30000, ptr += 1,
//    tape[ptr] += 1, while tape[ptr] != 0, print(chr(tape[ptr]))).
//  - Whitespace / Befunge / Piet: stack machine statements
//    (push(stack, x), pop(stack), heap[k] = v, print(chr(pop(stack)))).
//    Structured control flow only where it is exact (Whitespace label
//    idioms); Befunge/Piet conditional direction changes, self-modifying
//    put/get, pointer/switch and loops refuse T2 by name.
//  - Malbolge: self-modifying ternary VM lifted as an explicit
//    interpreter over malbolgeInit/crazy/rotr helpers (T1 shim), because
//    no honest structured form exists. Emit recognises the mem array.
// Emit back recognises those shapes plus print("…") string programs.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewStmt as Stmt} from "../ir";
import { Losses } from "../loss";
import { definePreset, type Semantics } from "../preset";

const name = (n: string): Expr => ({ kind: "name", name: n });
const int = (v: number): Expr => ({ kind: "int", value: v });
const str = (v: string): Expr => ({ kind: "string", value: v });
const call = (fn: string, args: Expr[]): Expr =>
  ({ kind: "call", callee: name(fn), args });
const isCall = (e: Expr, fn: string): e is Extract<Expr, { kind: "call" }> =>
  e.kind === "call" && e.callee.kind === "name" && e.callee.name === fn;
const bin = (op: string, l: Expr, r: Expr): Expr =>
  ({ kind: "binary", op, left: l, right: r });

const SEM: Semantics = { intOverflow: "wrap", division: "trunc",
  truthiness: "c-like", null: "null", string: "bytes",
  async: "none", memory: "manual" };

function mainModule(body: Stmt[]): Module {
  return { decls: [{ kind: "fn", name: "_main", params: [], body }] };
}
function mainBody(module: Module, lang: string, losses: Losses): Stmt[] {
  const fns = module.decls.filter((d) => d.kind === "fn");
  const main = fns.find((d) => d.kind === "fn" &&
    ["_main", "main"].includes(d.name)) ?? fns[0];
  for (const d of module.decls) {
    if (d === main || d.kind === "comment") continue;
    losses.t2(`${lang}/decl`, `${d.kind} declaration has no ${lang} form`);
  }
  if (!main || main.kind !== "fn") {
    losses.t2(`${lang}/empty`, `no main function to emit as ${lang}`);
    return [];
  }
  return main.body;
}

/** print("…") / print(chr(n)) statements -> literal output text. */
function printText(s: Stmt): string | null {
  if (s.kind !== "expr" || !isCall(s.expr, "print") || s.expr.args.length !== 1)
    return null;
  const a = s.expr.args[0]!;
  if (a.kind === "string") return a.value;
  if (isCall(a, "chr") && a.args[0]?.kind === "int")
    return String.fromCharCode(a.args[0].value);
  if (a.kind === "interp" && a.parts.every((p) => typeof p === "string"))
    return a.parts.join("");
  return null;
}

// --------------------------------------------------------------- Brainfuck
function liftBrainfuck(source: string) {
  const losses = new Losses();
  const ops = [...source].filter((c) => "><+-.,[]".includes(c));
  // validate bracket balance first (parse error -> T2 refusal)
  let depth = 0;
  for (const op of ops) {
    if (op === "[") depth++;
    if (op === "]" && --depth < 0) throw new Error("brainfuck: unmatched ]");
  }
  if (depth !== 0) throw new Error("brainfuck: unmatched [");
  const tapeCell: Expr = { kind: "index", object: name("tape"), index: name("ptr") };
  const parseBlock = (start: number, end: number): Stmt[] => {
    const out: Stmt[] = [];
    let i = start;
    while (i < end) {
      const op = ops[i]!;
      if ("><+-".includes(op)) {
        let n = 0;
        while (i < end && ops[i] === op) { n++; i++; }
        const target = op === ">" || op === "<" ? name("ptr") : tapeCell;
        out.push({ kind: "assign", target,
          op: op === ">" || op === "+" ? "+=" : "-=", value: int(n) });
      } else if (op === ".") {
        out.push({ kind: "expr", expr: call("print", [call("chr", [tapeCell])]) });
        i++;
      } else if (op === ",") {
        out.push({ kind: "assign", target: tapeCell, op: "=",
          value: call("ord", [call("readChar", [])]) });
        i++;
      } else if (op === "[") {
        let d = 1, j = i + 1;
        while (d > 0) { if (ops[j] === "[") d++; else if (ops[j] === "]") d--; j++; }
        out.push({ kind: "while",
          cond: bin("!=", tapeCell, int(0)),
          body: parseBlock(i + 1, j - 1) });
        i = j;
      } else i++; // ] handled by caller ranges
    }
    return out;
  };
  const body: Stmt[] = [
    { kind: "let", name: "tape", mutable: true,
      init: bin("*", { kind: "array", items: [int(0)] }, int(30000)) },
    { kind: "let", name: "ptr", mutable: true, init: int(0) },
    ...parseBlock(0, ops.length),
  ];
  losses.t1("brainfuck/cell-wrap",
    "cells wrap mod 256 and EOF/input behaviour is host-defined; IR tape cells are unbounded ints");
  return { module: mainModule(body), losses };
}

function emitBrainfuck(module: Module, losses: Losses): string {
  let out = "";
  const emitStmts = (stmts: Stmt[]) => {
    for (const s of stmts) {
      const text = printText(s);
      if (text !== null) {
        // delta-encode from a zeroed cell, one cell per char run
        let cur = 0;
        for (const ch of text) {
          const code = ch.charCodeAt(0);
          const delta = ((code - cur) % 256 + 256) % 256;
          out += delta <= 128 ? "+".repeat(delta) : "-".repeat(256 - delta);
          out += ".";
          cur = code;
        }
        continue;
      }
      switch (s.kind) {
        case "let":
          if (s.name === "tape" || s.name === "ptr") break;
          if (s.init?.kind === "int") {
            // let x = n; later print(chr(x)) is not tracked: refuse
            losses.t2("brainfuck/let",
              `variable ${s.name} has no tape-cell allocation in this subset`);
          } else
            losses.t2("brainfuck/let", `let ${s.name} has no Brainfuck form`);
          break;
        case "assign": {
          const t = s.target;
          const n = s.value.kind === "int" ? s.value.value : null;
          if (t.kind === "name" && t.name === "ptr" && n !== null &&
              (s.op === "+=" || s.op === "-="))
            out += (s.op === "+=" ? ">" : "<").repeat(n);
          else if (t.kind === "index" && t.object.kind === "name" &&
                   t.object.name === "tape" && n !== null &&
                   (s.op === "+=" || s.op === "-="))
            out += (s.op === "+=" ? "+" : "-").repeat(n);
          else if (t.kind === "index" && isCall(s.value, "ord"))
            out += ",";
          else if (t.kind === "index" && s.op === "=" && n !== null)
            out += "[-]" + "+".repeat(n % 256);
          else
            losses.t2("brainfuck/assign",
              "only ptr/tape[ptr] increments and input assign emit as Brainfuck");
          break;
        }
        case "expr":
          if (isCall(s.expr, "print") && isCall(s.expr.args[0]!, "chr"))
            out += ".";
          else
            losses.t2("brainfuck/expr", "only print(chr(tape[ptr])) emits as Brainfuck output");
          break;
        case "while":
          out += "[";
          emitStmts(s.body);
          out += "]";
          break;
        case "comment": break;
        case "return": break;
        default:
          losses.t2(`brainfuck/${s.kind}`,
            `${s.kind} statement has no Brainfuck form in this subset`);
      }
    }
  };
  emitStmts(mainBody(module, "brainfuck", losses));
  return out + "\n";
}

// ------------------------------------------------- shared stack-machine IR
type StackOp =
  | { op: "push"; value: number }
  | { op: "dup" } | { op: "copy"; n: number } | { op: "swap" }
  | { op: "discard" } | { op: "slide"; n: number }
  | { op: "add" | "sub" | "mul" | "div" | "mod" }
  | { op: "not" } | { op: "greater" } | { op: "roll" }
  | { op: "store" } | { op: "retrieve" }
  | { op: "outChar" } | { op: "outNum" } | { op: "inChar" } | { op: "inNum" }
  | { op: "label"; id: string } | { op: "call"; id: string }
  | { op: "jump"; id: string } | { op: "jumpZero"; id: string }
  | { op: "jumpNeg"; id: string } | { op: "ret" } | { op: "end" }
  | { op: "native"; source: string };

const pop = (): Expr => call("pop", [name("stack")]);
const pushE = (v: Expr): Stmt =>
  ({ kind: "expr", expr: call("push", [name("stack"), v]) });

function stackOpsToStmts(ops: StackOp[], lang: string, losses: Losses): Stmt[] {
  // Structure Whitespace-style label flow where exact:
  //  label L … jumpZero/jumpNeg L   -> while (pop != 0 / pop >= 0)
  //  jumpZero/jumpNeg L … label L   -> if (pop != 0 / pop >= 0) { … }
  //  label L … jump L               -> while true { … } (label at top)
  // Anything else (call/ret, cross jumps) is T2.
  const structure = (list: StackOp[]): Stmt[] => {
    const out: Stmt[] = [];
    let i = 0;
    while (i < list.length) {
      const op = list[i]!;
      if (op.op === "label") {
        const back = list.findIndex((x, j) => j > i &&
          x.op === "jump" && x.id === op.id);
        if (back > i) {
          const jump = list[back]!;
          const inner = structure(list.slice(i + 1, back));
          void jump;
          out.push({ kind: "while", cond: { kind: "bool", value: true },
            body: inner });
          i = back + 1;
          continue;
        }
        i++; // fallthrough label with no back-jump: no-op marker
        continue;
      }
      if (op.op === "jumpZero" || op.op === "jumpNeg") {
        const target = list.findIndex((x, j) => j > i &&
          x.op === "label" && x.id === op.id);
        if (target > i) {
          out.push({ kind: "if",
            cond: bin(op.op === "jumpZero" ? "!=" : ">=", pop(), int(0)),
            then: structure(list.slice(i + 1, target)) });
          i = target + 1;
          continue;
        }
        losses.t2(`${lang}/jump`, `jump to label ${op.id} does not structure`);
        i++;
        continue;
      }
      if (op.op === "jump" || op.op === "call" || op.op === "ret") {
        losses.t2(`${lang}/${op.op}`,
          `${op.op} flow control has no structured IR form in this subset`);
        i++;
        continue;
      }
      if (op.op === "end") { i++; continue; }
      out.push(...stackOpStmts(op, lang, losses));
      i++;
    }
    return out;
  };
  return [
    { kind: "let", name: "stack", mutable: true,
      init: { kind: "array", items: [] } },
    { kind: "let", name: "heap", mutable: true,
      init: { kind: "map", entries: [] } },
    ...structure(ops),
  ];
}

function stackOpStmts(op: StackOp, lang: string, losses: Losses): Stmt[] {
  switch (op.op) {
    case "push": return [pushE(int(op.value))];
    case "dup": return [pushE(call("peek", [name("stack")]))];
    case "copy":
      return [pushE({ kind: "index", object: name("stack"),
        index: bin("-", bin("-", call("len", [name("stack")]), int(1)), int(op.n)) })];
    case "swap": return [{ kind: "expr", expr: call("swap", [name("stack")]) }];
    case "discard": return [{ kind: "expr", expr: pop() }];
    case "slide":
      return [{ kind: "expr", expr: call("slide", [name("stack"), int(op.n)]) }];
    case "add": case "sub": case "mul": case "div": case "mod": {
      const sym = { add: "+", sub: "-", mul: "*", div: "/", mod: "%" }[op.op];
      return [
        { kind: "let", name: "_a", mutable: true, init: pop() },
        { kind: "let", name: "_b", mutable: true, init: pop() },
        pushE(bin(sym, name("_b"), name("_a"))),
      ];
    }
    case "not":
      return [pushE({ kind: "unary", op: "!", expr: pop() })];
    case "greater":
      return [
        { kind: "let", name: "_a", mutable: true, init: pop() },
        { kind: "let", name: "_b", mutable: true, init: pop() },
        pushE(bin(">", name("_b"), name("_a"))),
      ];
    case "store":
      return [
        { kind: "let", name: "_a", mutable: true, init: pop() },
        { kind: "let", name: "_b", mutable: true, init: pop() },
        { kind: "assign", op: "=", value: name("_a"),
          target: { kind: "index", object: name("heap"), index: name("_b") } },
      ];
    case "retrieve":
      return [pushE({ kind: "index", object: name("heap"), index: pop() })];
    case "outChar":
      return [{ kind: "expr", expr: call("print", [call("chr", [pop()])]) }];
    case "outNum":
      return [{ kind: "expr", expr: call("print", [pop()]) }];
    case "inChar":
      return [pushE(call("ord", [call("readChar", [])]))];
    case "inNum":
      return [pushE(call("readInt", []))];
    case "roll": {
      // Piet roll: pop rolls, pop depth, roll top depth items.
      losses.t1("piet/roll", "roll lowered to roll(stack, depth, rolls) runtime helper");
      return [
        { kind: "let", name: "_rolls", mutable: true, init: pop() },
        { kind: "let", name: "_depth", mutable: true, init: pop() },
        { kind: "expr", expr: call("roll",
          [name("stack"), name("_depth"), name("_rolls")]) },
      ];
    }
    case "native":
      losses.t2(`${lang}/native`, `native instruction: ${op.source}`);
      return [{ kind: "native", source: op.source, lang }];
    default:
      losses.t2(`${lang}/${op.op}`, `${op.op} has no stack-IR form`);
      return [];
  }
}

/** IR stmts -> stack ops (for Whitespace/Befunge/Piet emit). */
function stmtsToStackOps(stmts: Stmt[], lang: string, losses: Losses): StackOp[] {
  const ops: StackOp[] = [];
  let labelSeq = 0;
  const walk = (list: Stmt[]) => {
    for (let i = 0; i < list.length; i++) {
      const s = list[i]!;
      if (s.kind === "let" && s.name === "_rolls" &&
          list[i + 1]?.kind === "let" &&
          (list[i + 1] as Extract<Stmt, { kind: "let" }>).name === "_depth" &&
          list[i + 2]?.kind === "expr" &&
          isCall((list[i + 2] as Extract<Stmt, { kind: "expr" }>).expr, "roll")) {
        ops.push({ op: "roll" }); i += 2; continue;
      }
      const text = printText(s);
      if (text !== null) {
        for (const ch of text) {
          ops.push({ op: "push", value: ch.charCodeAt(0) }, { op: "outChar" });
        }
        continue;
      }
      // arithmetic triple: let _a = pop; let _b = pop; push(_b OP _a)
      if (s.kind === "let" && s.name === "_a" && s.init && isCall(s.init, "pop") &&
          list[i + 1]?.kind === "let" &&
          (list[i + 1] as Extract<Stmt, { kind: "let" }>).name === "_b") {
        const third = list[i + 2];
        if (third?.kind === "expr" && isCall(third.expr, "push")) {
          const v = third.expr.args[1]!;
          const symToOp: Record<string, StackOp["op"]> =
            { "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "mod", ">": "greater" };
          if (v.kind === "binary" && symToOp[v.op]) {
            ops.push({ op: symToOp[v.op] } as StackOp);
            i += 2;
            continue;
          }
        }
        if (third?.kind === "assign" && third.target.kind === "index") {
          ops.push({ op: "store" });
          i += 2;
          continue;
        }
      }
      switch (s.kind) {
        case "let":
          if (s.name === "stack" || s.name === "heap") break;
          losses.t2(`${lang}/let`, `variable ${s.name} has no stack allocation here`);
          break;
        case "expr": {
          const e = s.expr;
          if (isCall(e, "push") && e.args[1]) {
            const v = e.args[1];
            if (v.kind === "int") ops.push({ op: "push", value: v.value });
            else if (isCall(v, "peek")) ops.push({ op: "dup" });
            else if (isCall(v, "ord")) ops.push({ op: "inChar" });
            else if (isCall(v, "readInt")) ops.push({ op: "inNum" });
            else if (v.kind === "index" && v.object.kind === "name" &&
                     v.object.name === "heap") ops.push({ op: "retrieve" });
            else if (v.kind === "unary" && v.op === "!") ops.push({ op: "not" });
            else if (v.kind === "binary" && isCall(v.left, "pop") && isCall(v.right, "pop")) {
              const symToOp: Record<string, StackOp["op"]> =
                { "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "mod" };
              if (symToOp[v.op]) ops.push({ op: symToOp[v.op] } as StackOp);
              else losses.t2(`${lang}/op`, `operator ${v.op} has no stack form`);
            } else
              losses.t2(`${lang}/push`, "only literal/peek/input/heap pushes emit");
          } else if (isCall(e, "pop")) ops.push({ op: "discard" });
          else if (isCall(e, "swap")) ops.push({ op: "swap" });
          else if (isCall(e, "roll")) ops.push({ op: "roll" });
          else if (isCall(e, "slide") &&
                   (e as Extract<Expr, { kind: "call" }>).args[1]?.kind === "int")
            ops.push({ op: "slide",
              n: ((e as Extract<Expr, { kind: "call" }>).args[1] as
                Extract<Expr, { kind: "int" }>).value });
          else if (isCall(e, "print") &&
                   (e as Extract<Expr, { kind: "call" }>).args[0]) {
            const a = (e as Extract<Expr, { kind: "call" }>).args[0]!;
            if (isCall(a, "chr")) ops.push({ op: "outChar" });
            else ops.push({ op: "outNum" });
          } else
            losses.t2(`${lang}/expr`, "expression statement has no stack form");
          break;
        }
        case "if": {
          if (lang !== "whitespace") {
            losses.t2(`${lang}/if`, "conditional flow has no linear stack form here");
            break;
          }
          const end = `L${labelSeq++}`;
          // cond is pop() != 0 / pop() >= 0 in lifted shape
          const cond = s.cond;
          const neg = cond.kind === "binary" && cond.op === ">=";
          ops.push({ op: neg ? "jumpNeg" : "jumpZero", id: end });
          walk(s.then);
          if (s.else?.length) {
            const end2 = `L${labelSeq++}`;
            ops.push({ op: "jump", id: end2 }, { op: "label", id: end });
            walk(s.else);
            ops.push({ op: "label", id: end2 });
          } else ops.push({ op: "label", id: end });
          break;
        }
        case "while": {
          if (lang !== "whitespace") {
            losses.t2(`${lang}/while`, "loops have no linear stack form here");
            break;
          }
          const top = `L${labelSeq++}`;
          ops.push({ op: "label", id: top });
          walk(s.body);
          const cond = s.cond;
          if (cond.kind === "bool" && cond.value)
            ops.push({ op: "jump", id: top });
          else
            losses.t2(`${lang}/while-cond`,
              "only while-true emits; conditional loops need a do-while shape IR lacks");
          break;
        }
        case "comment": case "return": break;
        default:
          losses.t2(`${lang}/${s.kind}`, `${s.kind} statement has no stack form`);
      }
    }
  };
  walk(stmts);
  return ops;
}

// -------------------------------------------------------------- Whitespace
function liftWhitespace(source: string) {
  const losses = new Losses();
  const toks = [...source].filter((c) => c === " " || c === "\t" || c === "\n")
    .map((c) => c === " " ? "S" : c === "\t" ? "T" : "L").join("");
  const ops: StackOp[] = [];
  let i = 0;
  const readNumber = (): number => {
    if (i >= toks.length) throw new Error("whitespace: truncated number");
    const sign = toks[i++] === "T" ? -1 : 1;
    let bits = "";
    while (i < toks.length && toks[i] !== "L") bits += toks[i++] === "T" ? "1" : "0";
    i++; // LF terminator
    return sign * (bits ? parseInt(bits, 2) : 0);
  };
  const readLabel = (): string => {
    let label = "";
    while (i < toks.length && toks[i] !== "L") label += toks[i++];
    i++;
    return label || "_";
  };
  while (i < toks.length) {
    const rest = toks.slice(i);
    const eat = (prefix: string) => {
      if (rest.startsWith(prefix)) { i += prefix.length; return true; }
      return false;
    };
    if (eat("SS")) ops.push({ op: "push", value: readNumber() });
    else if (eat("STS")) ops.push({ op: "copy", n: readNumber() });
    else if (eat("STL")) ops.push({ op: "slide", n: readNumber() });
    else if (eat("SLS")) ops.push({ op: "dup" });
    else if (eat("SLT")) ops.push({ op: "swap" });
    else if (eat("SLL")) ops.push({ op: "discard" });
    else if (eat("TSSS")) ops.push({ op: "add" });
    else if (eat("TSST")) ops.push({ op: "sub" });
    else if (eat("TSSL")) ops.push({ op: "mul" });
    else if (eat("TSTS")) ops.push({ op: "div" });
    else if (eat("TSTT")) ops.push({ op: "mod" });
    else if (eat("TTS")) ops.push({ op: "store" });
    else if (eat("TTT")) ops.push({ op: "retrieve" });
    else if (eat("LSS")) ops.push({ op: "label", id: readLabel() });
    else if (eat("LST")) ops.push({ op: "call", id: readLabel() });
    else if (eat("LSL")) ops.push({ op: "jump", id: readLabel() });
    else if (eat("LTS")) ops.push({ op: "jumpZero", id: readLabel() });
    else if (eat("LTT")) ops.push({ op: "jumpNeg", id: readLabel() });
    else if (eat("LTL")) ops.push({ op: "ret" });
    else if (eat("LLL")) ops.push({ op: "end" });
    else if (eat("TLSS")) ops.push({ op: "outChar" });
    else if (eat("TLST")) ops.push({ op: "outNum" });
    else if (eat("TLTS")) ops.push({ op: "inChar" });
    else if (eat("TLTT")) ops.push({ op: "inNum" });
    else throw new Error(`whitespace: invalid instruction at token ${i}`);
  }
  return { module: mainModule(stackOpsToStmts(ops, "whitespace", losses)), losses };
}

function emitWhitespace(module: Module, losses: Losses): string {
  const ops = stmtsToStackOps(mainBody(module, "whitespace", losses),
    "whitespace", losses);
  const enc = (n: number) =>
    (n < 0 ? "T" : "S") + Math.abs(n).toString(2).replace(/0/g, "S").replace(/1/g, "T") + "L";
  const labelEnc = (id: string) =>
    [...id].map((c) => c === "L" ? "T" : "S").join("") + "L";
  let out = "";
  for (const op of ops) {
    switch (op.op) {
      case "push": out += "SS" + enc(op.value); break;
      case "copy": out += "STS" + enc(op.n); break;
      case "slide": out += "STL" + enc(op.n); break;
      case "dup": out += "SLS"; break;
      case "swap": out += "SLT"; break;
      case "discard": out += "SLL"; break;
      case "add": out += "TSSS"; break;
      case "sub": out += "TSST"; break;
      case "mul": out += "TSSL"; break;
      case "div": out += "TSTS"; break;
      case "mod": out += "TSTT"; break;
      case "store": out += "TTS"; break;
      case "retrieve": out += "TTT"; break;
      case "label": out += "LSS" + labelEnc(op.id); break;
      case "jump": out += "LSL" + labelEnc(op.id); break;
      case "jumpZero": out += "LTS" + labelEnc(op.id); break;
      case "jumpNeg": out += "LTT" + labelEnc(op.id); break;
      case "outChar": out += "TLSS"; break;
      case "outNum": out += "TLST"; break;
      case "inChar": out += "TLTS"; break;
      case "inNum": out += "TLTT"; break;
      default:
        losses.t2(`whitespace/${op.op}`, `${op.op} has no Whitespace encoding here`);
    }
  }
  out += "LLL";
  return out.replace(/S/g, " ").replace(/T/g, "\t").replace(/L/g, "\n");
}

// ---------------------------------------------------------------- Befunge
function liftBefunge(source: string) {
  const losses = new Losses();
  const grid = source.split("\n").map((row) => [...row]);
  const height = grid.length;
  const width = Math.max(...grid.map((r) => r.length), 0);
  const cell = (x: number, y: number) => grid[y]?.[x] ?? " ";
  const ops: StackOp[] = [];
  let x = 0, y = 0, dx = 1, dy = 0, stringMode = false;
  const visited = new Set<string>();
  for (let steps = 0; steps < 100000; steps++) {
    const key = `${x},${y},${dx},${dy},${stringMode}`;
    if (visited.has(key)) {
      losses.t2("befunge/loop",
        "instruction pointer revisits a cell: loops/conditionals are native-only in this subset");
      break;
    }
    visited.add(key);
    const c = cell(x, y);
    if (stringMode) {
      if (c === '"') stringMode = false;
      else ops.push({ op: "push", value: c.charCodeAt(0) });
    } else switch (c) {
      case ">": dx = 1; dy = 0; break;
      case "<": dx = -1; dy = 0; break;
      case "^": dx = 0; dy = -1; break;
      case "v": dx = 0; dy = 1; break;
      case '"': stringMode = true; break;
      case "+": ops.push({ op: "add" }); break;
      case "-": ops.push({ op: "sub" }); break;
      case "*": ops.push({ op: "mul" }); break;
      case "/": ops.push({ op: "div" }); break;
      case "%": ops.push({ op: "mod" }); break;
      case "!": ops.push({ op: "not" }); break;
      case "`": ops.push({ op: "greater" }); break;
      case ":": ops.push({ op: "dup" }); break;
      case "\\": ops.push({ op: "swap" }); break;
      case "$": ops.push({ op: "discard" }); break;
      case ".": ops.push({ op: "outNum" }); break;
      case ",": ops.push({ op: "outChar" }); break;
      case "&": ops.push({ op: "inNum" }); break;
      case "~": ops.push({ op: "inChar" }); break;
      case "#": x += dx; y += dy; break; // bridge: skip next cell
      case "@": return { module: mainModule(
        stackOpsToStmts(ops, "befunge", losses)), losses };
      case "_": case "|":
        losses.t2("befunge/conditional",
          `${c} conditional direction change is native-only in this subset`);
        return { module: mainModule(
          stackOpsToStmts([...ops, { op: "native", source: c }],
            "befunge", losses)), losses };
      case "?":
        losses.t2("befunge/random", "? random direction is native-only");
        return { module: mainModule(
          stackOpsToStmts([...ops, { op: "native", source: c }],
            "befunge", losses)), losses };
      case "p": case "g":
        losses.t2(`befunge/${c === "p" ? "put" : "get"}`,
          `${c} self-modifying grid access is native-only in this subset`);
        return { module: mainModule(
          stackOpsToStmts([...ops, { op: "native", source: c }],
            "befunge", losses)), losses };
      case " ": break;
      default:
        if (/[0-9]/.test(c)) ops.push({ op: "push", value: parseInt(c) });
        else {
          losses.t2("befunge/instruction",
            `instruction "${c}" is outside the Befunge-93 subset`);
          ops.push({ op: "native", source: c });
        }
    }
    x = (x + dx + width) % Math.max(width, 1);
    y = (y + dy + height) % Math.max(height, 1);
    if (width === 0 || height === 0) break;
  }
  losses.t2("befunge/no-halt", "no @ halt reached on the deterministic path");
  return { module: mainModule(stackOpsToStmts(ops, "befunge", losses)), losses };
}

function emitBefunge(module: Module, losses: Losses): string {
  const ops = stmtsToStackOps(mainBody(module, "befunge", losses),
    "befunge", losses);
  let row = "";
  const pushNum = (n: number): string => {
    if (n >= 0 && n <= 9) return String(n);
    // build via arithmetic: push digits with *10 + d, or 9*9+…
    if (n < 0) { losses.t1("befunge/negative", "negative push emitted as 0-n"); 
      return `0${pushNum(-n)}-`; }
    const s = String(n);
    let out = s[0]!;
    for (const d of s.slice(1)) out += "55+*" + (d === "0" ? "" : `${d}+`);
    return out;
  };
  // string runs: consecutive push+outChar become "…" string mode reversed
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    // push-run followed by outChar-run (string-mode lift shape)
    if (op.op === "push") {
      let j = i;
      const vals: number[] = [];
      while (ops[j]?.op === "push") vals.push((ops[j++] as { value: number }).value);
      let k = j, outs = 0;
      while (ops[k]?.op === "outChar") { outs++; k++; }
      if (vals.length > 1 && outs === vals.length &&
          vals.every((v) => v >= 32 && v < 127 && v !== 34)) {
        const text = vals.map((v) => String.fromCharCode(v)).join("");
        row += `"${text}"` + ",".repeat(vals.length);
        i = k - 1;
        continue;
      }
    }
    if (op.op === "push" && ops[i + 1]?.op === "outChar") {
      let text = "";
      while (i < ops.length && ops[i]!.op === "push" &&
             ops[i + 1]?.op === "outChar") {
        text += String.fromCharCode((ops[i] as { value: number }).value);
        i += 2;
      }
      i--;
      if (/^[^"\\]+$/.test(text))
        row += `"${[...text].reverse().join("")}"` + ",".repeat(text.length);
      else
        for (const ch of text) row += `${pushNum(ch.charCodeAt(0))},`;
      continue;
    }
    switch (op.op) {
      case "push": row += pushNum(op.value); break;
      case "add": row += "+"; break;
      case "sub": row += "-"; break;
      case "mul": row += "*"; break;
      case "div": row += "/"; break;
      case "mod": row += "%"; break;
      case "not": row += "!"; break;
      case "greater": row += "`"; break;
      case "dup": row += ":"; break;
      case "swap": row += "\\"; break;
      case "discard": row += "$"; break;
      case "outNum": row += "."; break;
      case "outChar": row += ","; break;
      case "inNum": row += "&"; break;
      case "inChar": row += "~"; break;
      default:
        losses.t2(`befunge/${op.op}`, `${op.op} has no Befunge-93 form here`);
    }
  }
  // serpentine wrap at 78 cols with v / < turns
  if (row.length <= 78) return row + "@\n";
  const lines: string[] = [];
  let rest = row, dirRight = true;
  while (rest.length > 76) {
    const chunk = rest.slice(0, 76);
    lines.push(dirRight ? chunk + "v" : "v" + [...chunk].reverse().join(""));
    rest = rest.slice(76);
    dirRight = !dirRight;
  }
  lines.push(dirRight ? rest + "@" : "@" + [...rest].reverse().join(""));
  losses.t1("befunge/wrap", "program wrapped serpentine; verify turn cells");
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- Malbolge
const MALBOLGE_XLAT =
  "5z]&gqtyfr$(we4{WP)H-Zn,[%\\3dL+Q;>U!pJS72FhOA1CB6v^=I_0/8|jsb9m<.TVac`uY*MK'X~xDl}REokN:#?G\"i@";
const MALBOLGE_OPS = new Set([4, 5, 23, 39, 40, 62, 68, 81]);

function liftMalbolge(source: string) {
  const losses = new Losses();
  const codes: number[] = [];
  for (const ch of source) {
    if (/\s/.test(ch)) continue;
    const code = ch.charCodeAt(0);
    const instr = (code + codes.length) % 94;
    if (code < 33 || code > 126 || !MALBOLGE_OPS.has(instr))
      throw new Error(
        `malbolge: invalid instruction at position ${codes.length} (char ${JSON.stringify(ch)})`);
    codes.push(code);
  }
  if (!codes.length) throw new Error("malbolge: empty program");
  losses.t1("malbolge/vm-lift",
    "self-modifying ternary VM lifted as an explicit interpreter; malbolgeInit/crazy/rotr/xlat helpers are a shim, not idiomatic code");
  const memIdx = (v: string): Expr =>
    ({ kind: "index", object: name("mem"), index: name(v) });
  const body: Stmt[] = [
    { kind: "let", name: "mem", mutable: true,
      init: call("malbolgeInit", [{ kind: "array", items: codes.map(int) }]) },
    { kind: "let", name: "a", mutable: true, init: int(0) },
    { kind: "let", name: "c", mutable: true, init: int(0) },
    { kind: "let", name: "d", mutable: true, init: int(0) },
    { kind: "while", cond: { kind: "bool", value: true }, body: [
      { kind: "let", name: "op", mutable: true,
        init: bin("%", bin("+", memIdx("c"), name("c")), int(94)) },
      { kind: "if", cond: bin("==", name("op"), int(81)),
        then: [{ kind: "break" }] },
      { kind: "if", cond: bin("==", name("op"), int(4)),
        then: [{ kind: "assign", target: name("c"), op: "=", value: memIdx("d") }] },
      { kind: "if", cond: bin("==", name("op"), int(5)),
        then: [{ kind: "expr", expr: call("print",
          [call("chr", [bin("%", name("a"), int(256))])]) }] },
      { kind: "if", cond: bin("==", name("op"), int(23)),
        then: [{ kind: "assign", target: name("a"), op: "=",
          value: call("malbolgeRead", []) }] },
      { kind: "if", cond: bin("==", name("op"), int(39)), then: [
        { kind: "assign", target: memIdx("d"), op: "=",
          value: call("rotr", [memIdx("d")]) },
        { kind: "assign", target: name("a"), op: "=", value: memIdx("d") }] },
      { kind: "if", cond: bin("==", name("op"), int(40)),
        then: [{ kind: "assign", target: name("d"), op: "=", value: memIdx("d") }] },
      { kind: "if", cond: bin("==", name("op"), int(62)), then: [
        { kind: "assign", target: memIdx("d"), op: "=",
          value: call("crazy", [name("a"), memIdx("d")]) },
        { kind: "assign", target: name("a"), op: "=", value: memIdx("d") }] },
      { kind: "assign", target: memIdx("c"), op: "=",
        value: call("xlat", [memIdx("c")]) },
      { kind: "assign", target: name("c"), op: "=",
        value: bin("%", bin("+", name("c"), int(1)), int(59049)) },
      { kind: "assign", target: name("d"), op: "=",
        value: bin("%", bin("+", name("d"), int(1)), int(59049)) },
    ] },
  ];
  return { module: mainModule(body), losses };
}

function emitMalbolge(module: Module, losses: Losses): string {
  const body = mainBody(module, "malbolge", losses);
  for (const s of body) {
    if (s.kind === "let" && s.name === "mem" && s.init &&
        isCall(s.init, "malbolgeInit") && s.init.args[0]?.kind === "array")
      return s.init.args[0].items
        .map((i) => i.kind === "int" ? String.fromCharCode(i.value) : "?")
        .join("") + "\n";
  }
  losses.t2("malbolge/generate",
    "generating Malbolge from arbitrary IR is not supported; only the VM-lifted mem array round-trips");
  return "";
}

// -------------------------------------------------------------------- Piet
// 18 colours: hue 0..5 (red,yellow,green,cyan,blue,magenta),
// lightness 0..2 (light,normal,dark). Command = (dhue, dlightness).
const PIET_COLORS: [number, number, number][][] = [
  [[255, 192, 192], [255, 0, 0], [192, 0, 0]],
  [[255, 255, 192], [255, 255, 0], [192, 192, 0]],
  [[192, 255, 192], [0, 255, 0], [0, 192, 0]],
  [[192, 255, 255], [0, 255, 255], [0, 192, 192]],
  [[192, 192, 255], [0, 0, 255], [0, 0, 192]],
  [[255, 192, 255], [255, 0, 255], [192, 0, 192]],
];
const PIET_COMMANDS: Record<string, StackOp["op"] | "pointer" | "switch"> = {
  "0,1": "push", "0,2": "discard", // pop
  "1,0": "add", "1,1": "sub", "1,2": "mul",
  "2,0": "div", "2,1": "mod", "2,2": "not",
  "3,0": "greater", "3,1": "pointer", "3,2": "switch",
  "4,0": "dup", "4,1": "roll", "4,2": "inNum",
  "5,0": "inChar", "5,1": "outNum", "5,2": "outChar",
};

function liftPiet(source: string) {
  const losses = new Losses();
  const toks = source.replace(/#[^\n]*/g, "").trim().split(/\s+/);
  if (toks[0] !== "P3")
    throw new Error("piet: expected an ASCII PPM (P3) image; binary P6 cannot travel as text");
  const [w, h, max] = toks.slice(1, 4).map(Number);
  const nums = toks.slice(4).map(Number);
  if (!w || !h || nums.length < w * h * 3)
    throw new Error("piet: truncated PPM pixel data");
  const scale = 255 / (max || 255);
  // cell: "black" | "white" | [hue, lightness]
  type Cell = "black" | "white" | [number, number];
  const grid: Cell[][] = [];
  for (let y = 0; y < h; y++) {
    const row: Cell[] = [];
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const rgb = [nums[i]! * scale, nums[i + 1]! * scale, nums[i + 2]! * scale];
      if (rgb.every((v) => v < 16)) row.push("black");
      else if (rgb.every((v) => v > 240)) row.push("white");
      else {
        let best: [number, number] = [0, 0], bestDist = Infinity;
        PIET_COLORS.forEach((hueRow, hue) => hueRow.forEach((c, light) => {
          const d = c.reduce((acc, v, k) => acc + (v - rgb[k]!) ** 2, 0);
          if (d < bestDist) { bestDist = d; best = [hue, light]; }
        }));
        row.push(best);
      }
    }
    grid.push(row);
  }
  const same = (a: Cell, b: Cell) =>
    a === b || (Array.isArray(a) && Array.isArray(b) &&
      a[0] === b[0] && a[1] === b[1]);
  const blockOf = (sx: number, sy: number) => {
    const color = grid[sy]![sx]!;
    const cells: [number, number][] = [];
    const seen = new Set<string>();
    const queue: [number, number][] = [[sx, sy]];
    while (queue.length) {
      const [x, y] = queue.pop()!;
      const k = `${x},${y}`;
      if (seen.has(k) || x < 0 || y < 0 || x >= w || y >= h) continue;
      if (!same(grid[y]![x]!, color)) continue;
      seen.add(k); cells.push([x, y]);
      queue.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
    }
    return { color, cells };
  };
  // DP: 0 right, 1 down, 2 left, 3 up. CC: 0 left, 1 right.
  const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]] as const;
  const exitCell = (cells: [number, number][], dp: number, cc: number) => {
    const [dx, dy] = DIRS[dp]!;
    const extreme = Math.max(...cells.map(([x, y]) => x * dx + y * dy));
    const edge = cells.filter(([x, y]) => x * dx + y * dy === extreme);
    // CC left/right picks the extreme perpendicular codel
    const perp = (c: [number, number]) => dp % 2 === 0 ? c[1] : c[0];
    const wantMin = (dp === 0 && cc === 0) || (dp === 1 && cc === 1) ||
      (dp === 2 && cc === 1) || (dp === 3 && cc === 0);
    return edge.reduce((best, c) =>
      (wantMin ? perp(c) < perp(best) : perp(c) > perp(best)) ? c : best);
  };
  const ops: StackOp[] = [];
  let x = 0, y = 0, dp = 0, cc = 0;
  const visited = new Set<string>();
  for (let steps = 0; steps < 10000; steps++) {
    const cellHere = grid[y]?.[x];
    if (!cellHere || cellHere === "black") break;
    if (cellHere === "white") {
      // slide through white in DP direction
      let nx = x, ny = y;
      while (grid[ny]?.[nx] === "white") { nx += DIRS[dp]![0]; ny += DIRS[dp]![1]; }
      if (!grid[ny]?.[nx] || grid[ny]![nx] === "black") break;
      x = nx; y = ny;
      continue;
    }
    const block = blockOf(x, y);
    const stateKey = `${block.cells[0]!.join(",")}|${dp}|${cc}|${block.cells.length}`;
    if (visited.has(stateKey)) {
      losses.t2("piet/loop",
        "execution revisits a colour block: loops are native-only in this subset");
      break;
    }
    visited.add(stateKey);
    // try to leave the block: 8 attempts (toggle CC, rotate DP, …)
    let moved = false;
    for (let attempt = 0; attempt < 8 && !moved; attempt++) {
      const [ex, ey] = exitCell(block.cells, dp, cc);
      const nx = ex + DIRS[dp]![0], ny = ey + DIRS[dp]![1];
      const next = grid[ny]?.[nx];
      if (next && next !== "black") {
        if (next !== "white") {
          const [h1, l1] = block.color as [number, number];
          const [h2, l2] = next as [number, number];
          const dh = ((h2 - h1) % 6 + 6) % 6;
          const dl = ((l2 - l1) % 3 + 3) % 3;
          if (dh !== 0 || dl !== 0) {
            const cmd = PIET_COMMANDS[`${dh},${dl}`]!;
            if (cmd === "push")
              ops.push({ op: "push", value: block.cells.length });
            else if (cmd === "pointer" || cmd === "switch") {
              losses.t2(`piet/${cmd}`,
                `${cmd} depends on runtime stack values; native-only in this subset`);
              ops.push({ op: "native", source: cmd });
              return { module: mainModule(
                stackOpsToStmts(ops, "piet", losses)), losses };
            } else ops.push({ op: cmd } as StackOp);
          }
        }
        x = nx; y = ny; moved = true;
      } else if (attempt % 2 === 0) cc = 1 - cc;
      else dp = (dp + 1) % 4;
    }
    if (!moved) break; // trapped: program ends
  }
  return { module: mainModule(stackOpsToStmts(ops, "piet", losses)), losses };
}

function emitPiet(module: Module, losses: Losses): string {
  let ops = stmtsToStackOps(mainBody(module, "piet", losses), "piet", losses);
  // normalise: first op must be a push of >= 2 (first block carries the
  // extra top-left codel); push 1 -> push 2, push 2, sub, not
  if (ops[0]?.op === "push" && ops[0].value === 1)
    ops = [{ op: "push", value: 2 }, { op: "push", value: 2 },
      { op: "sub" }, { op: "not" }, ...ops.slice(1)];
  if (!ops.length || ops[0]!.op !== "push") {
    losses.t2("piet/emit-shape",
      "Piet emit needs a program starting with a push (print/stack shape)");
    return "P3\n1 1\n255\n0 0 0\n";
  }
  const CMD_DELTA: Record<string, [number, number]> = {
    push: [0, 1], discard: [0, 2], add: [1, 0], sub: [1, 1], mul: [1, 2],
    div: [2, 0], mod: [2, 1], not: [2, 2], greater: [3, 0], dup: [4, 0],
    roll: [4, 1],
    inNum: [4, 2], inChar: [5, 0], outNum: [5, 1], outChar: [5, 2],
  };
  // blocks in a row at y=1; first block also owns (0,0) so the IP starts
  // in it; final trap block is a 3-high column entered at its middle row,
  // whose CC-chosen edge codels all face black (program terminates).
  type Block = { hue: number; light: number; width: number };
  const blocks: Block[] = [];
  let hue = 0, light = 0;
  let pendingWidth = 1;
  for (const op of ops) {
    const delta = CMD_DELTA[op.op];
    if (!delta) {
      losses.t2(`piet/${op.op}`, `${op.op} has no Piet command here`);
      continue;
    }
    if (op.op === "push") pendingWidth = Math.max(1, op.value);
    // current block (sized for a following push) then transition
    blocks.push({ hue, light, width: pendingWidth });
    pendingWidth = 1;
    hue = (hue + delta[0]) % 6;
    light = (light + delta[1]) % 3;
  }
  blocks.push({ hue, light, width: 1 }); // landing block
  // trap transition: pop (0,2) into the trap column
  const trapHue = hue, trapLight = (light + 2) % 3;
  const totalWidth = blocks.reduce((a, b) => a + b.width, 0) + 1;
  const W = totalWidth + 1, H = 3;
  const px: [number, number, number][][] = Array.from({ length: H },
    () => Array.from({ length: W }, () => [0, 0, 0] as [number, number, number]));
  let cx = 0;
  blocks.forEach((b, i) => {
    const color = PIET_COLORS[b.hue]![b.light]!;
    for (let k = 0; k < b.width; k++) px[1]![cx + k] = color;
    if (i === 0) px[0]![0] = color; // IP start codel; area counts in push
    cx += b.width;
  });
  // first block area = width + 1 (the (0,0) codel): shrink width by 1
  // (push value >= 2 guaranteed above, so width >= 2 before shrink…
  //  rebuild with adjusted first width)
  const firstPush = (ops[0] as { value: number }).value;
  if (blocks[0]!.width !== firstPush - 1) {
    blocks[0]!.width = firstPush - 1;
    return emitPietGrid(blocks, trapHue, trapLight);
  }
  return emitPietGrid(blocks, trapHue, trapLight);
}

function emitPietGrid(
  blocks: { hue: number; light: number; width: number }[],
  trapHue: number, trapLight: number,
): string {
  const totalWidth = blocks.reduce((a, b) => a + b.width, 0);
  const W = totalWidth + 2, H = 3;
  const px: [number, number, number][][] = Array.from({ length: H },
    () => Array.from({ length: W }, () => [0, 0, 0] as [number, number, number]));
  let cx = 0;
  blocks.forEach((b, i) => {
    const color = PIET_COLORS[b.hue]![b.light]!;
    for (let k = 0; k < b.width; k++) px[1]![cx + k] = color;
    if (i === 0) px[0]![0] = color;
    cx += b.width;
  });
  const trap = PIET_COLORS[trapHue]![trapLight]!;
  for (let y = 0; y < 3; y++) px[y]![totalWidth] = trap;
  const rows = px.map((row) => row.map((c) => c.join(" ")).join("  "));
  return `P3\n${W} ${H}\n255\n${rows.join("\n")}\n`;
}

// ------------------------------------------------------------------ presets
function esotericPreset(id: string, presetName: string, extensions: string[],
  lift: (src: string) => { module: Module; losses: Losses },
  emit: (module: Module, losses: Losses) => string) {
  return definePreset({
    schema: "slop.preset/1", id: `lang/${id}`, name: presetName,
    extensions, semantics: SEM, lift,
    emit(module) {
      const losses = new Losses();
      return { code: emit(module, losses), losses };
    },
  });
}

export const brainfuck = esotericPreset("brainfuck", "Brainfuck",
  ["bf", "b"], liftBrainfuck, emitBrainfuck);
export const whitespace = esotericPreset("whitespace", "Whitespace",
  ["ws"], liftWhitespace, emitWhitespace);
export const befunge = esotericPreset("befunge", "Befunge", ["befunge"],
  liftBefunge, emitBefunge);
export const malbolge = esotericPreset("malbolge", "Malbolge", ["mal"],
  liftMalbolge, emitMalbolge);
export const piet = esotericPreset("piet", "Piet", ["piet", "ppm"],
  liftPiet, emitPiet);

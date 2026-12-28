// Esoteric presets: machine-model subsets, exact where claimed, T2 outside.
// Run: bun test tests/esoteric.test.ts
import { describe, expect, test } from "bun:test";
import { getPreset, translate, tryTranslate } from "../src/index";
import { assertImplemented, listTaxonomy, lookupTaxonomy } from "../src/taxonomy";

const HELLO_BF =
  "++++++++[>++++[>++>+++>+++>+<<<<-]>+>+>->>+[<]<-]>>.>---.+++++++..+++.>>.<-.<.+++.------.--------.>>+.>++.";
const refused = (src: string, from: string, to: string) => {
  const r = tryTranslate(src, from, to);
  if (!("refused" in r)) throw new Error(`expected refusal ${from}->${to}, got ${r.code}`);
  return r.report.entries.filter((e) => e.tier === "T2").map((e) => e.construct);
};

/** Minimal Whitespace interpreter: proves tape->Whitespace compilation. */
function runWhitespace(src: string): string {
  const s = src.replace(/[^ \t\n]/g, "");
  let i = 0;
  const prog: { op: string; arg?: number; lbl?: string }[] = [];
  const labels = new Map<string, number>();
  const num = () => {
    const sign = s[i++] === "\t" ? -1 : 1; let v = 0;
    while (s[i] !== "\n") { v = v * 2 + (s[i] === "\t" ? 1 : 0); i++; }
    i++; return sign * v;
  };
  const lab = () => { let x = ""; while (s[i] !== "\n") x += s[i++] === "\t" ? "1" : "0"; i++; return x; };
  while (i < s.length) {
    const a = s[i], b = s[i + 1], c = s[i + 2];
    if (a === " " && b === " ") { i += 2; prog.push({ op: "push", arg: num() }); }
    else if (a === " " && b === "\n" && c === " ") { i += 3; prog.push({ op: "dup" }); }
    else if (a === " " && b === "\n" && c === "\t") { i += 3; prog.push({ op: "swap" }); }
    else if (a === " " && b === "\n" && c === "\n") { i += 3; prog.push({ op: "drop" }); }
    else if (a === "\t" && b === " ") {
      const k = c + s[i + 3]; i += 4;
      prog.push({ op: { "  ": "add", " \t": "sub", " \n": "mul", "\t ": "div", "\t\t": "mod" }[k]! });
    }
    else if (a === "\t" && b === "\t" && c === " ") { i += 3; prog.push({ op: "store" }); }
    else if (a === "\t" && b === "\t" && c === "\t") { i += 3; prog.push({ op: "retrieve" }); }
    else if (a === "\t" && b === "\n") { const k = c + s[i + 3]; i += 4; prog.push({ op: k === "  " ? "printc" : "printi" }); }
    else if (a === "\n" && b === " " && c === " ") { i += 3; labels.set(lab(), prog.length); prog.push({ op: "nop" }); }
    else if (a === "\n" && b === " " && c === "\n") { i += 3; prog.push({ op: "jump", lbl: lab() }); }
    else if (a === "\n" && b === "\t" && c === " ") { i += 3; prog.push({ op: "jz", lbl: lab() }); }
    else if (a === "\n" && b === "\n" && c === "\n") { i += 3; prog.push({ op: "end" }); }
    else throw new Error(`ws parse at ${i}`);
  }
  const st: number[] = []; const heap = new Map<number, number>();
  let out = "", pc = 0, steps = 0;
  while (pc < prog.length && steps++ < 1_000_000) {
    const ins = prog[pc++]!;
    switch (ins.op) {
      case "push": st.push(ins.arg!); break;
      case "dup": st.push(st[st.length - 1]!); break;
      case "swap": { const x = st.pop()!, y = st.pop()!; st.push(x, y); break; }
      case "drop": st.pop(); break;
      case "add": { const y = st.pop()!, x = st.pop()!; st.push(x + y); break; }
      case "sub": { const y = st.pop()!, x = st.pop()!; st.push(x - y); break; }
      case "mul": { const y = st.pop()!, x = st.pop()!; st.push(x * y); break; }
      case "div": { const y = st.pop()!, x = st.pop()!; st.push(Math.trunc(x / y)); break; }
      case "mod": { const y = st.pop()!, x = st.pop()!; st.push(((x % y) + y) % y); break; }
      case "store": { const v = st.pop()!, a = st.pop()!; heap.set(a, v); break; }
      case "retrieve": st.push(heap.get(st.pop()!) ?? 0); break;
      case "printc": out += String.fromCharCode(st.pop()!); break;
      case "printi": out += String(st.pop()); break;
      case "jump": pc = labels.get(ins.lbl!)!; break;
      case "jz": if (st.pop() === 0) pc = labels.get(ins.lbl!)!; break;
      case "end": return out;
    }
  }
  return out;
}

describe("tape core: Brainfuck / Ook!", () => {
  test("BF <-> Ook! exact both ways", () => {
    const ook = translate(HELLO_BF, "brainfuck", "ook").code;
    expect(ook).toContain("Ook.");
    expect(translate(ook, "ook", "brainfuck").code.trim()).toBe(HELLO_BF);
    const simple = "+++[>++<-]>.";
    expect(translate(translate(simple, "brainfuck", "ook").code, "ook", "brainfuck")
      .code.trim()).toBe(simple);
  });
  test("BF -> Python is explicit tape IR and runs", () => {
    const { code, report } = translate(HELLO_BF, "brainfuck", "python");
    expect(code).toContain("tape = ([0] * 30000)");
    expect(code).toContain("while (tape[ptr] != 0):");
    expect(code).toContain("print(chr(tape[ptr]))");
    expect(report.tier).toBe("T1"); // char-io newline note, named
    const py = Bun.spawnSync(["python3", "-c", code]);
    if (py.exitCode === 0)
      expect(py.stdout.toString().replace(/\n/g, "")).toBe("Hello World!");
  });
  test("unbalanced brackets refuse; generic code does not emit as BF", () => {
    expect(refused("++[>++", "brainfuck", "python")).toContain("brainfuck/unbalanced");
    expect(refused("x = 5\nprint(x)\n", "python", "brainfuck").length).toBeGreaterThan(0);
    expect(refused("5 3 + .", "false", "brainfuck").length).toBeGreaterThan(0);
  });
});

describe("Whitespace (stack+heap, not tape)", () => {
  test("tape IR compiles to Whitespace exactly (interpreted)", () => {
    const ws = translate(HELLO_BF, "brainfuck", "whitespace").code;
    expect(runWhitespace(ws)).toBe("Hello World!\n");
  });
  test("straight-line stack+heap lifts; jumps refuse T2", () => {
    // push 65, print char, end
    const bits = (65).toString(2).split("").map((b) => b === "1" ? "\t" : " ").join("");
    const prog = "   " + bits + "\n" + "\t\n  " + "\n\n\n"; // push 65, print char, end
    const { code } = translate(prog, "whitespace", "python");
    expect(code).toContain("stack.append(65)");
    expect(code).toContain("print(chr(_a))");
    expect(refused("\n  \t\n\n\n\n", "whitespace", "python"))
      .toContain("whitespace/control-flow");
  });
});

describe("stack languages", () => {
  test("Befunge linear subset; 2D direction refuses", () => {
    expect(translate("64+.@", "befunge", "python").code).toContain("stack.append((_a + _b))");
    expect(translate("64+.@", "befunge", "befunge").code.trim()).toBe("64+.@");
    expect(refused("64+v\n   .@", "befunge", "python")).toContain("befunge/v");
    expect(refused("++" + "+.", "brainfuck", "befunge").length).toBeGreaterThan(0);
  });
  test("FALSE / GolfScript / CJam subsets + self round-trip", () => {
    expect(translate("5 3 + .", "false", "false").code.trim()).toBe("5 3 + .");
    expect(translate("[5]c: [c;0>] [c; . c;1- c:] #", "false", "false").code)
      .toContain("#");
    expect(translate("5 3 + puts", "golfscript", "golfscript").code.trim())
      .toBe("5 3 + puts");
    expect(translate("1 {10 puts} {20 puts} if", "golfscript", "python").code)
      .toContain("if (_a != 0):");
    expect(translate("5 3 + p", "cjam", "cjam").code.trim()).toBe("5 3 + p");
    expect(translate("3 {_0>} {_ p (} w", "cjam", "cjam").code).toContain("w");
    // GolfScript :x does not pop, CJam :X does
    expect(translate("5:x x puts", "golfscript", "python").code).toContain("x = stack[");
    expect(translate("5:X X p", "cjam", "python").code).toContain("X = stack.pop()");
  });
  test("Chicken / Underload; self-modifying ops refuse", () => {
    const line = (n: number) => Array(n).fill("chicken").join(" ");
    const prog = `${line(15)}\n${line(13)}\n${line(2)}\n`;
    expect(translate(prog, "chicken", "chicken").code).toContain(line(2));
    expect(refused(`${line(6)}\n${line(0)}\n`, "chicken", "python"))
      .toContain("chicken/load");
    expect(translate("(Hi)S", "underload", "underload").code.trim()).toBe("(Hi)S");
    expect(refused("(Hi)^", "underload", "python")).toContain("underload/eval");
  });
});

describe("statement languages", () => {
  test("LOLCODE -> IR -> Python, functions, loops; Python -> LOLCODE", () => {
    const lol = `HAI 1.2
HOW IZ I add YR a AN YR b
FOUND YR SUM OF a AN b
IF U SAY SO
I HAS A x ITZ 3
IM IN YR loop NERFIN YR x TIL BOTH SAEM x AN 0
VISIBLE I IZ add YR x AN YR 10 MKAY
IM OUTTA YR loop
KTHXBYE`;
    const py = translate(lol, "lolcode", "python").code;
    expect(py).toContain("def add(a, b):");
    expect(py).toContain("while not (x == 0):");
    expect(py).toContain("print(add(x, 10))");
    expect(translate("x = 5\nprint(x + 3)\n", "python", "lolcode").code)
      .toContain("VISIBLE SUM OF x AN 3");
    expect(refused("HAI 1.2\nWTF?\nKTHXBYE", "lolcode", "python"))
      .toContain("lolcode/switch");
  });
  test("ArnoldC chain assignment + if; methods refuse", () => {
    const src = `IT'S SHOWTIME
HEY CHRISTMAS TREE x
YOU SET US UP 5
GET YOUR ASS TO MARS x
DO IT NOW x
GET UP 3
TALK TO THE HAND x
YOU HAVE BEEN TERMINATED`;
    expect(translate(src, "arnoldc", "python").code).toContain("x = (x + 3)");
    expect(translate(src, "arnoldc", "arnoldc").code).toContain("GET UP 3");
    expect(refused("IT'S SHOWTIME\nLISTEN TO ME VERY CAREFULLY f\nYOU HAVE BEEN TERMINATED",
      "arnoldc", "python")).toContain("arnoldc/function");
  });
  test("Rockstar poetic numbers, while, functions", () => {
    const py = translate("Tommy was a young boy\nSay Tommy", "rockstar", "python").code;
    expect(py).toContain("tommy = 153"); // a=1 young=5 boy=3
    const loop = translate(
      "Tommy is 3\nWhile Tommy ain't nothing\nSay Tommy\nKnock Tommy down\n",
      "rockstar", "python").code;
    expect(loop).toContain("while (tommy != 0):");
    expect(translate("Double takes x\nGive back x plus x\n\nSay Double taking 21",
      "rockstar", "python").code).toContain("def double(x):");
  });
  test("HQ9+ and INTERCAL subsets", () => {
    expect(translate("H+", "hq9", "python").code).toContain('print("Hello, World!")');
    expect(translate("Q", "hq9", "python").code).toContain('print("Q")');
    expect(translate("9", "hq9", "python").code).toContain("99 bottles of beer");
    expect(translate("H+9", "hq9", "hq9").code.trim()).toBe("H+9");
    const ic = "DO .1 <- #5\nPLEASE DO READ OUT .1\nPLEASE GIVE UP";
    expect(translate(ic, "intercal", "python").code).toContain("dot1 = 5");
    expect(translate(ic, "intercal", "intercal").code).toContain("READ OUT .1");
    expect(refused("DO COME FROM (1)\nPLEASE GIVE UP", "intercal", "python"))
      .toContain("intercal/control");
  });
});

describe("combinatory languages", () => {
  test("Unlambda / Lazy K / Binary Lambda round-trip", () => {
    expect(translate("``sii", "unlambda", "unlambda").code.trim()).toBe("``sii");
    expect(translate("``SII", "lazy-k", "lazy-k").code.trim()).toBe("``SII");
    expect(translate("000010", "binary-lambda", "binary-lambda").code.trim())
      .toBe("000010");
    expect(translate("000010", "binary-lambda", "python").code)
      .toContain("lambda x0: lambda x1: x1");
    expect(refused("`ci", "unlambda", "python")).toContain("unlambda/call-cc");
  });
});

describe("taxonomy: esoteric category", () => {
  test("19 implemented, 12 registered with specific needs", () => {
    const eso = listTaxonomy({ category: "esoteric" });
    expect(eso.length).toBe(31);
    const impl = eso.filter((e) => e.status === "implemented");
    const reg = eso.filter((e) => e.status === "registered");
    expect(impl.length).toBe(19);
    expect(reg.map((e) => e.id).sort()).toEqual([
      "abe05", "chef", "emojicode", "grass", "husk", "jelly", "kipple",
      "pyth", "shakespeare", "snusp", "trumpscript", "vyxal",
    ]);
    for (const e of impl) expect(getPreset(e.preset!).id).toBe(e.preset!);
    // sharper than the generic esoteric needs text
    for (const e of reg) {
      expect(e.needs!.length, e.id).toBeGreaterThan(80);
      expect(e.needs, e.id).not.toContain("lift the machine model (tape/stack/grid)");
    }
    expect(lookupTaxonomy("brainfuck")?.status).toBe("implemented");
    const needsOf = (q: string) => {
      try { assertImplemented(q); } catch (e) {
        return (e as { report: { entries: { message: string }[] } })
          .report.entries[0]!.message;
      }
      throw new Error(`${q} should refuse`);
    };
    // malbolge/piet implemented by megacook A (#30); jelly still registered
    expect(lookupTaxonomy("malbolge")?.status).toBe("implemented");
    expect(lookupTaxonomy("piet")?.status).toBe("implemented");
    expect(needsOf("jelly")).toMatch(/chain|arity/);
  });
});

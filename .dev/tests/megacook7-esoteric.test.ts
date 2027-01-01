// MEGACOOK7 esoteric deepening: structured Whitespace flow, BF literal
// emit, Befunge serpentine wrap, FALSE/Golf/CJam ops, LOLCODE/ArnoldC/
// Rockstar/INTERCAL/LazyK/Underload/Piet additions. Differential where an
// interpreter is trivial (BF cat/add, Whitespace, Befunge grid).
// Run: bun test tests/megacook7-esoteric.test.ts
import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/index";

const refused = (src: string, from: string, to: string) => {
  const r = tryTranslate(src, from, to);
  if (!("refused" in r)) throw new Error(`expected refusal ${from}->${to}, got ${r.code}`);
  return r.report.entries.filter((e) => e.tier === "T2").map((e) => e.construct);
};
const constructs = (src: string, from: string, to: string) =>
  translate(src, from, to).report.entries.map((e) => e.construct);

/** Brainfuck interpreter; EOF reads 0. */
function runBF(src: string, input = ""): string {
  const tape = new Array(30000).fill(0);
  let ptr = 0, pc = 0, inp = 0, out = "", steps = 0;
  const jump = new Map<number, number>();
  const stack: number[] = [];
  [...src].forEach((c, i) => {
    if (c === "[") stack.push(i);
    if (c === "]") { const j = stack.pop()!; jump.set(i, j); jump.set(j, i); }
  });
  while (pc < src.length && steps++ < 1_000_000) {
    switch (src[pc]) {
      case ">": ptr++; break;
      case "<": ptr--; break;
      case "+": tape[ptr] = (tape[ptr] + 1) % 256; break;
      case "-": tape[ptr] = (tape[ptr] + 255) % 256; break;
      case ".": out += String.fromCharCode(tape[ptr]); break;
      case ",": tape[ptr] = inp < input.length ? input.charCodeAt(inp++) : 0; break;
      case "[": if (tape[ptr] === 0) pc = jump.get(pc)!; break;
      case "]": if (tape[ptr] !== 0) pc = jump.get(pc)!; break;
    }
    pc++;
  }
  return out;
}

/** Whitespace interpreter (full instruction set used here). */
function runWS(src: string): string {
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
    else if (a === " " && b === "\t" && c === " ") { i += 3; prog.push({ op: "copy", arg: num() }); }
    else if (a === " " && b === "\t" && c === "\n") { i += 3; prog.push({ op: "slide", arg: num() }); }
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
    else if (a === "\n" && b === "\t" && c === "\t") { i += 3; prog.push({ op: "jn", lbl: lab() }); }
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
      case "copy": st.push(st[st.length - 1 - ins.arg!]!); break;
      case "slide": { const top = st.pop()!; for (let k = 0; k < ins.arg!; k++) st.pop(); st.push(top); break; }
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
      case "jn": if (st.pop()! < 0) pc = labels.get(ins.lbl!)!; break;
      case "end": return out;
    }
  }
  return out;
}
// Whitespace encoders for building source programs.
const wsNum = (n: number) =>
  (n < 0 ? "\t" : " ") +
  (n === 0 ? "" : Math.abs(n).toString(2).split("").map((b) => b === "1" ? "\t" : " ").join("")) + "\n";
const wsLbl = (id: number) =>
  id.toString(2).split("").map((b) => b === "1" ? "\t" : " ").join("") + "\n";
const WS = {
  push: (n: number) => "  " + wsNum(n), dup: " \n ", swap: " \n\t", drop: " \n\n",
  slide: (n: number) => " \t\n" + wsNum(n), sub: "\t  \t", add: "\t   ",
  printc: "\t\n  ", printi: "\t\n \t", end: "\n\n\n",
  label: (id: number) => "\n  " + wsLbl(id), jump: (id: number) => "\n \n" + wsLbl(id),
  jz: (id: number) => "\n\t " + wsLbl(id), jn: (id: number) => "\n\t\t" + wsLbl(id),
  call: (id: number) => "\n \t" + wsLbl(id),
};

/** Befunge-93 grid interpreter (80x25 torus, deterministic ops only). */
function runBefunge(src: string): string {
  const rows = src.split("\n").map((r) => r.padEnd(80, " "));
  while (rows.length < 25) rows.push(" ".repeat(80));
  let x = 0, y = 0, dx = 1, dy = 0, str = false, out = "", steps = 0;
  const st: number[] = [];
  const pop = () => st.pop() ?? 0;
  while (steps++ < 1_000_000) {
    const c = rows[y]![x]!;
    if (str) { if (c === '"') str = false; else st.push(c.charCodeAt(0)); }
    else if (c >= "0" && c <= "9") st.push(Number(c));
    else if (c === '"') str = true;
    else if (c === "+") { const b = pop(), a = pop(); st.push(a + b); }
    else if (c === "-") { const b = pop(), a = pop(); st.push(a - b); }
    else if (c === "*") { const b = pop(), a = pop(); st.push(a * b); }
    else if (c === "/") { const b = pop(), a = pop(); st.push(b === 0 ? 0 : Math.trunc(a / b)); }
    else if (c === "%") { const b = pop(), a = pop(); st.push(b === 0 ? 0 : a % b); }
    else if (c === "!") st.push(pop() === 0 ? 1 : 0);
    else if (c === "`") { const b = pop(), a = pop(); st.push(a > b ? 1 : 0); }
    else if (c === ":") st.push(st[st.length - 1] ?? 0);
    else if (c === "\\") { const b = pop(), a = pop(); st.push(b, a); }
    else if (c === "$") pop();
    else if (c === ".") out += `${pop()} `;
    else if (c === ",") out += String.fromCharCode(pop());
    else if (c === ">") { dx = 1; dy = 0; }
    else if (c === "<") { dx = -1; dy = 0; }
    else if (c === "^") { dx = 0; dy = -1; }
    else if (c === "v") { dx = 0; dy = 1; }
    else if (c === "#") { x = (x + dx + 80) % 80; y = (y + dy + 25) % 25; }
    else if (c === "@") return out;
    x = (x + dx + 80) % 80; y = (y + dy + 25) % 25;
  }
  throw new Error("befunge step limit");
}

describe("Brainfuck/Ook idioms + literal emit (differential)", () => {
  test("cat and add loops interpret; round-trip exact", () => {
    expect(runBF(",[.,]", "hello")).toBe("hello");
    expect(runBF(",>,[<+>-]<.", "\x03\x04")).toBe("\x07");
    expect(runBF("+++[>++++<-]>.")).toBe("\x0c"); // 3*4
    const ook = translate(",[.,]", "brainfuck", "ook").code;
    expect(translate(ook, "ook", "brainfuck").code.trim()).toBe(",[.,]");
  });
  test("print(string/chr/int) emits BF that prints it", () => {
    expect(runBF(translate('print("Hi!")\n', "python", "brainfuck").code)).toBe("Hi!");
    expect(runBF(translate("print(chr(65))\n", "python", "brainfuck").code)).toBe("A");
    expect(runBF(translate("x = 66\nprint(chr(x))\n", "python", "brainfuck").code)).toBe("B");
    expect(runBF(translate("H", "hq9", "brainfuck").code)).toBe("Hello, World!");
    const long = "The quick brown fox jumps over the lazy dog 0123456789";
    expect(runBF(translate(`print(${JSON.stringify(long)})\n`, "python", "brainfuck").code))
      .toBe(long);
  });
  test("non-literal print does not fake-emit as BF", () => {
    expect(refused("print(chr(y))\n", "python", "brainfuck").length).toBeGreaterThan(0);
    expect(refused("x = 5\nprint(x)\n", "python", "brainfuck").length).toBeGreaterThan(0);
  });
});

describe("Whitespace structured flow (differential)", () => {
  const countdown = WS.push(3) + WS.label(1) + WS.dup + WS.jz(2) +
    WS.dup + WS.printi + WS.push(1) + WS.sub + WS.jump(1) +
    WS.label(2) + WS.drop + WS.end;
  test("loop with jz exit lifts to while+break and round-trips", () => {
    expect(runWS(countdown)).toBe("321");
    const py = translate(countdown, "whitespace", "python").code;
    expect(py).toContain("while True:");
    expect(py).toContain("break");
    expect(runWS(translate(countdown, "whitespace", "whitespace").code)).toBe("321");
  });
  test("if/else via jz+jump; jn if; slide", () => {
    const ifElse = (n: number) => WS.push(n) + WS.jz(1) + WS.push(65) + WS.printc +
      WS.jump(2) + WS.label(1) + WS.push(66) + WS.printc + WS.label(2) + WS.end;
    expect(runWS(ifElse(0))).toBe("B");
    expect(translate(ifElse(0), "whitespace", "python").code).toContain("else:");
    expect(runWS(translate(ifElse(1), "whitespace", "whitespace").code)).toBe("A");
    expect(runWS(translate(ifElse(0), "whitespace", "whitespace").code)).toBe("B");
    const jnProg = WS.push(-5) + WS.jn(1) + WS.push(65) + WS.printc + WS.label(1) + WS.end;
    expect(runWS(jnProg)).toBe("");
    expect(translate(jnProg, "whitespace", "python").code).toContain(">= 0");
    expect(runWS(translate(jnProg, "whitespace", "whitespace").code)).toBe("");
    const slide = WS.push(1) + WS.push(2) + WS.push(3) + WS.slide(2) + WS.printi + WS.end;
    expect(runWS(slide)).toBe("3");
    expect(runWS(translate(slide, "whitespace", "whitespace").code)).toBe("3");
  });
  test("comparisons and if/while emit to Whitespace (interpreted)", () => {
    expect(runWS(translate("5 3 > puts", "golfscript", "whitespace").code)).toBe("1");
    expect(runWS(translate("3 5 > puts", "golfscript", "whitespace").code)).toBe("0");
    expect(runWS(translate("5 3 > .", "false", "whitespace").code)).toBe("-1");
    expect(runWS(translate("4 4 = .", "false", "whitespace").code)).toBe("-1");
    expect(runWS(translate("1 {65 puts} {66 puts} if", "golfscript", "whitespace").code)).toBe("65");
    expect(runWS(translate("0 {65 puts} {66 puts} if", "golfscript", "whitespace").code)).toBe("66");
    expect(runWS(translate("3 { . 0 > } { . puts 1 - } while", "golfscript", "whitespace").code))
      .toBe("321");
  });
  test("call / duplicate label / stray label refuse T2", () => {
    expect(refused(WS.call(1) + WS.label(1) + WS.end, "whitespace", "python"))
      .toContain("whitespace/control-flow");
    expect(refused(WS.label(1) + WS.label(1) + WS.end, "whitespace", "python"))
      .toContain("whitespace/label");
  });
});

describe("Befunge serpentine emit + named refusals", () => {
  test("long print wraps within 80 cols and interprets", () => {
    const msg = "abcdefghijklmnopqrstuvwxyz".repeat(4); // 104 chars
    const code = translate(`print(${JSON.stringify(msg)})\n`, "python", "befunge").code;
    for (const row of code.split("\n")) expect(row.length).toBeLessThanOrEqual(80);
    expect(code.split("\n").filter(Boolean).length).toBeGreaterThan(1);
    expect(runBefunge(code)).toBe(msg);
    expect(runBefunge(translate("64+.", "befunge", "befunge").code)).toBe("10 ");
  });
  test("random/put/get/conditional refuse by name", () => {
    expect(refused("64+?@", "befunge", "python")).toContain("befunge/random");
    expect(refused("64+p@", "befunge", "python")).toContain("befunge/put");
    expect(refused("64+_@", "befunge", "python")).toContain("befunge/conditional");
  });
});

describe("FALSE / GolfScript / CJam ops", () => {
  test("FALSE negate + pick round-trip; unterminated string refuses", () => {
    expect(translate("5 _ .", "false", "false").code.trim()).toBe("5 _ .");
    expect(translate("5 _ .", "false", "python").code).toContain("(0 - _a)");
    expect(translate("10 20 30 1 ø .", "false", "false").code).toContain("ø");
    expect(runBefunge(translate("5 _ .", "false", "befunge").code)).toBe("-5 ");
    expect(refused('"unterminated', "false", "python")).toContain("false/string");
  });
  test("GolfScript until/do/$/abs; rand/zip refuse by name", () => {
    const until = "3 { . 0 = } { . puts 1 - } until";
    expect(translate(until, "golfscript", "python").code).toContain("while True:");
    expect(translate(until, "golfscript", "golfscript").code).toContain("until");
    expect(translate("3 { . puts 1 - . } do", "golfscript", "python").code)
      .toContain("while True:");
    expect(translate("10 20 30 1 $ puts", "golfscript", "golfscript").code).toContain("$");
    expect(translate("-5 abs puts", "golfscript", "golfscript").code).toContain("abs");
    expect(refused("10 rand puts", "golfscript", "python")).toContain("golfscript/rand");
    expect(refused("[1 2] zip", "golfscript", "python")).toContain("golfscript/zip");
    expect(refused("{1 puts", "golfscript", "python")).toContain("golfscript/parse");
  });
  test("CJam read-token round-trips; print newline noted T1", () => {
    expect(translate("r p", "cjam", "cjam").code.trim()).toBe("r p");
    expect(constructs("5 o", "cjam", "python")).toContain("cjam/print-newline");
    expect(constructs("5 print", "golfscript", "python")).toContain("golfscript/print-newline");
  });
});

describe("statement languages deepened", () => {
  test("LOLCODE ALL/ANY/WON/IS NOW A/string escapes", () => {
    const src = `HAI 1.2
I HAS A x ITZ "42"
x IS NOW A NUMBR
VISIBLE ALL OF WIN AN WIN AN FAIL MKAY
VISIBLE ANY OF FAIL AN WIN MKAY
VISIBLE WON OF WIN AN FAIL
VISIBLE x
KTHXBYE`;
    const py = translate(src, "lolcode", "python").code;
    expect(py).toContain("x = int(x)");
    expect(py).toContain("and");
    expect(py).toContain("or");
    expect(py).toContain("^");
    expect(translate(src, "lolcode", "lolcode").code).toContain("IS NOW A NUMBR");
    expect(translate('print("a\\nb")\n', "python", "lolcode").code).toContain("a:)b");
    const hex = translate('HAI 1.2\nVISIBLE ":(41)"\nKTHXBYE', "lolcode", "python").code;
    expect(hex).toContain('"A"');
  });
  test("ArnoldC methods lift/emit/call", () => {
    const src = `IT'S SHOWTIME
HEY CHRISTMAS TREE result
YOU SET US UP 0
GET YOUR ASS TO MARS result
DO IT NOW double 21
TALK TO THE HAND result
YOU HAVE BEEN TERMINATED
LISTEN TO ME VERY CAREFULLY double
I NEED YOUR CLOTHES YOUR BOOTS AND YOUR MOTORCYCLE x
GET YOUR ASS TO MARS y
DO IT NOW x
GET UP x
I'LL BE BACK y
HASTA LA VISTA, BABY`;
    const py = translate(src, "arnoldc", "python").code;
    expect(py).toContain("def double(x):");
    expect(py).toContain("result = double(21)");
    const back = translate(src, "arnoldc", "arnoldc").code;
    expect(back).toContain("LISTEN TO ME VERY CAREFULLY double");
    expect(back).toContain("HASTA LA VISTA, BABY");
    expect(back).toContain("DO IT NOW double 21");
  });
  test("Rockstar multi-word functions; whisper noted", () => {
    const src = "Double Down takes x\nGive back x plus x\n\nSay Double Down taking 21";
    const py = translate(src, "rockstar", "python").code;
    expect(py).toContain("def double_down(x):");
    expect(py).toContain("print(double_down(21))");
    const back = translate(src, "rockstar", "rockstar").code;
    expect(back).toContain("Double Down takes x");
    expect(back).toContain("Double Down taking 21");
    expect(constructs("Whisper 5", "rockstar", "python")).toContain("rockstar/whisper");
  });
  test("INTERCAL interleave/select + WRITE IN list", () => {
    const src = "DO .1 <- #5 $ #3\nDO .2 <- .1 ~ #255\nPLEASE DO READ OUT .2\nPLEASE GIVE UP";
    const py = translate(src, "intercal", "python").code;
    expect(py).toContain("interleave(5, 3)");
    expect(py).toContain("select(dot1, 255)");
    const back = translate(src, "intercal", "intercal").code;
    expect(back).toContain("#5 $ #3");
    expect(back).toContain(".1 ~ #255");
    expect(translate("DO WRITE IN .1 + .2\nPLEASE GIVE UP", "intercal", "python").code)
      .toContain("dot2 = read_int()");
  });
});

describe("combinatory / misc deepened", () => {
  test("Lazy K iota round-trips; jot refuses", () => {
    expect(translate("*i*ii", "lazy-k", "lazy-k").code.trim()).toBe("*i*ii");
    expect(translate("*i*ii", "lazy-k", "python").code).toContain("iota");
    expect(refused("010", "lazy-k", "python")).toContain("lazy-k/jot");
  });
  test("Underload enclose round-trips", () => {
    expect(translate("(Hi)aS", "underload", "underload").code.trim()).toBe("(Hi)aS");
    expect(refused("(Hi)^", "underload", "python")).toContain("underload/eval");
  });
  test("Piet roll lifts and round-trips; pointer refuses", () => {
    // Build a Piet PPM row: push 3, push 2, push 1, roll, outNum.
    const COLORS: [number, number, number][][] = [
      [[255, 192, 192], [255, 0, 0], [192, 0, 0]],
      [[255, 255, 192], [255, 255, 0], [192, 192, 0]],
      [[192, 255, 192], [0, 255, 0], [0, 192, 0]],
      [[192, 255, 255], [0, 255, 255], [0, 192, 192]],
      [[192, 192, 255], [0, 0, 255], [0, 0, 192]],
      [[255, 192, 255], [255, 0, 255], [192, 0, 192]],
    ];
    const build = (ops: { delta: [number, number]; width: number }[]) => {
      let hue = 0, light = 0;
      const blocks: { hue: number; light: number; width: number }[] = [];
      for (const op of ops) {
        blocks.push({ hue, light, width: op.width });
        hue = (hue + op.delta[0]) % 6; light = (light + op.delta[1]) % 3;
      }
      blocks.push({ hue, light, width: 1 });
      const trap = COLORS[hue]![(light + 2) % 3]!;
      const total = blocks.reduce((a, b) => a + b.width, 0);
      const W = total + 2, H = 3;
      const px: [number, number, number][][] = Array.from({ length: H },
        () => Array.from({ length: W }, () => [0, 0, 0] as [number, number, number]));
      let cx = 0;
      blocks.forEach((b, idx) => {
        const color = COLORS[b.hue]![b.light]!;
        for (let k = 0; k < b.width; k++) px[1]![cx + k] = color;
        if (idx === 0) px[0]![0] = color;
        cx += b.width;
      });
      for (let y = 0; y < 3; y++) px[y]![total] = trap;
      return `P3\n${W} ${H}\n255\n${px.map((r) => r.map((c) => c.join(" ")).join("  ")).join("\n")}\n`;
    };
    const ppm = build([
      { delta: [0, 1], width: 2 }, // push 3 (width 2 + start codel)
      { delta: [0, 1], width: 2 }, // push 2
      { delta: [0, 1], width: 1 }, // push 1
      { delta: [4, 1], width: 1 }, // roll
      { delta: [5, 1], width: 1 }, // outNum
    ]);
    const py = translate(ppm, "piet", "python").code;
    expect(py).toContain("roll(stack");
    const back = translate(ppm, "piet", "piet").code;
    expect(translate(back, "piet", "python").code).toContain("roll(stack");
    const pointer = build([
      { delta: [0, 1], width: 1 }, // push 2 (width 1 + start)
      { delta: [3, 1], width: 1 }, // pointer
    ]);
    expect(refused(pointer, "piet", "python")).toContain("piet/pointer");
  });
});

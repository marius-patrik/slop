// MEGACOOK3 lane C: deepen megacook2 lang-a/lang-b (59 presets).
// Round-trip semantics: rich IR module -> preset emit -> preset lift ->
// Python emit, executed with python3 where the preset claims the whole
// module; elsewhere every missing piece must be T2-declared on emit and
// lifting our own emit must not produce undeclared parse refusals.
// Run: bun test tests/megacook3-langsab.test.ts
import { describe, expect, test } from "bun:test";
import { MEGACOOK2_LANG_A } from "../../packages/kernel/src/langs/megacook2-lang-a";
import { MEGACOOK2_LANG_B } from "../../packages/kernel/src/langs/megacook2-lang-b";
import { python } from "../../packages/kernel/src/langs/python";
import type { Module } from "../../packages/kernel/src/ir";
import type { LanguagePreset } from "../../packages/kernel/src/preset";

const ALL: LanguagePreset[] = [...MEGACOOK2_LANG_A, ...Object.values(MEGACOOK2_LANG_B)];
const byId = new Map(ALL.map((p) => [p.id.replace("lang/", ""), p]));

const name = (n: string) => ({ kind: "name" as const, name: n });
const int = (v: number) => ({ kind: "int" as const, value: v });
const str = (v: string) => ({ kind: "string" as const, value: v });
const bin = (op: string, l: any, r: any) => ({ kind: "binary" as const, op, left: l, right: r });

// score(12, "hi") prints "hi!" and returns 12; _main prints that.
const RICH: Module = {
  decls: [
    {
      kind: "fn", name: "score",
      params: [{ name: "x", type: { kind: "int" } }, { name: "label", type: { kind: "string" } }],
      ret: { kind: "int" },
      body: [
        { kind: "let", name: "xs", mutable: true, init: { kind: "array", items: [int(1), int(2), int(3)] } },
        { kind: "let", name: "total", mutable: true, init: int(0) },
        { kind: "forEach", name: "v", iter: name("xs"),
          body: [{ kind: "assign", target: name("total"), op: "+=", value: name("v") }] },
        { kind: "forRange", name: "k", from: int(0), to: int(3), inclusive: false,
          body: [{ kind: "if", cond: bin("==", name("k"), int(1)),
            then: [{ kind: "continue" }] }] },
        { kind: "while", cond: bin(">", name("total"), int(100)),
          body: [{ kind: "break" }] },
        { kind: "if", cond: bin(">", name("x"), int(10)),
          then: [{ kind: "assign", target: name("total"), op: "+=", value: int(5) }],
          else: [{ kind: "assign", target: name("total"), op: "-=", value: int(1) }] },
        { kind: "let", name: "msg", mutable: true, init: bin("+", name("label"), str("!")) },
        { kind: "let", name: "first", mutable: true,
          init: { kind: "index", object: name("xs"), index: int(0) } },
        { kind: "expr", expr: { kind: "call", callee: name("print"), args: [name("msg")] } },
        { kind: "return", value: bin("+", name("total"), name("first")) },
      ],
    },
    { kind: "fn", name: "_main", params: [], body: [
      { kind: "expr", expr: { kind: "call", callee: name("print"),
        args: [{ kind: "call", callee: name("score"), args: [int(12), str("hi")] }] } },
    ] },
  ],
};

const t2 = (losses: { entries: { tier: string; construct: string }[] }) =>
  losses.entries.filter((e) => e.tier === "T2").map((e) => e.construct);

function roundTrip(preset: LanguagePreset, mod: Module = RICH) {
  const emitted = preset.emit(mod);
  const lifted = preset.lift(emitted.code);
  const py = python.emit(lifted.module);
  return { emitted, lifted, pyCode: py.code };
}

function runPython(code0: string): string {
  // Bridged import/module headers are T1; they are not Python imports.
  let code = code0.replace(/^import .*$/gm, "");
  if (/^def main\(/m.test(code)) code += "\nmain()\n";
  if (/^def Main\(/m.test(code)) code += "\nMain()\n";
  const r = Bun.spawnSync(["python3", "-c", code], { timeout: 5000 });
  if (r.exitCode !== 0)
    throw new Error(`python failed: ${r.stderr.toString()}\n---\n${code}`);
  return r.stdout.toString();
}

describe("megacook3 langsab: rich module round-trip honesty (59 presets)", () => {
  test("59 presets present", () => {
    expect(ALL.length).toBe(59);
  });
  for (const preset of ALL) {
    const id = preset.id.replace("lang/", "");
    test(`${id}: emit has no undefined; own emit lifts without undeclared T2`, () => {
      const { emitted, lifted, pyCode } = roundTrip(preset);
      expect(emitted.code).not.toContain("undefined");
      // Assembly loop jumps are the one declared lift refusal on own emit.
      const allowed = id === "assembly" ? ["assembly/jump"] : [];
      expect(t2(lifted.losses).filter((c) => !allowed.includes(c))).toEqual([]);
      // Either score survives to Python or the loss was T2-declared on emit.
      if (!pyCode.includes("score"))
        expect(t2(emitted.losses).length).toBeGreaterThan(0);
    });
  }
});

// Presets that claim the whole rich module: execution must match exactly.
const FULL = [
  "applescript", "ballerina", "basic", "ceylon", "dbase", "gdscript",
  "harbour", "janet", "livecode", "lobster", "moonscript", "ring", "rpg",
  "supercollider", "vimscript", "wren", "xojo", "xtend",
  // forRange lowered to C-style/while: same semantics, different shape
  "c3", "hack", "nemerle", "objective-cpp", "pike", "raku", "vala", "whiley",
];
describe("megacook3 langsab: execution equivalence via Python", () => {
  test("rich module itself", () => {
    expect(runPython(python.emit(RICH).code)).toBe("hi!\n12\n");
  });
  for (const id of FULL) {
    test(`${id}: round-tripped Python prints hi! / 12`, () => {
      const preset = byId.get(id)!;
      const { emitted, pyCode } = roundTrip(preset);
      expect(t2(emitted.losses)).toEqual([]);
      expect(runPython(pyCode)).toBe("hi!\n12\n");
    });
  }
});

describe("megacook3 langsab: collections / lambda / ternary / concat", () => {
  const mod: Module = { decls: [
    { kind: "fn", name: "f", params: [{ name: "x", type: { kind: "int" } }],
      ret: { kind: "int" }, body: [
        { kind: "let", name: "m", mutable: true, init: { kind: "map", entries: [
          { key: str("a"), value: int(1) }, { key: str("b"), value: int(2) }] } },
        { kind: "let", name: "g", mutable: true, init: { kind: "lambda",
          params: [{ name: "y" }], body: bin("*", name("y"), int(2)) } },
        { kind: "let", name: "label", mutable: true,
          init: bin("+", str("n="), str("x")) },
        { kind: "return", value: { kind: "ternary",
          cond: bin(">", name("x"), int(0)),
          then: { kind: "call", callee: name("g"), args: [name("x")] },
          else: int(0) } },
      ] },
    { kind: "fn", name: "_main", params: [], body: [
      { kind: "expr", expr: { kind: "call", callee: name("print"),
        args: [{ kind: "call", callee: name("f"), args: [int(21)] }] } },
    ] },
  ] };
  // map + lambda both claimed: full execution equivalence
  for (const id of ["pike", "wren", "xtend", "raku", "moonscript", "vimscript",
                    "supercollider", "ballerina", "ceylon", "gml", "janet", "hy",
                    "gdscript"]) {
    test(`${id}: map+lambda+ternary round-trips and executes`, () => {
      const { emitted, pyCode } = roundTrip(byId.get(id)!, mod);
      expect(t2(emitted.losses)).toEqual([]);
      expect(pyCode).toContain("lambda");
      expect(runPython(pyCode)).toBe("42\n");
    });
  }
  // map claimed, lambda honestly T2
  for (const id of ["terra", "xojo", "whiley", "verse", "objective-cpp"]) {
    test(`${id}: map round-trips; lambda T2-declared`, () => {
      const { emitted, pyCode } = roundTrip(byId.get(id)!, mod);
      expect(t2(emitted.losses).some((c) => c.endsWith("/lambda"))).toBe(true);
      expect(pyCode).toContain('"a"');
    });
  }
  test("hack: dict/vec forms round-trip", () => {
    const { emitted, pyCode } = roundTrip(byId.get("hack")!, mod);
    expect(emitted.code).toContain("dict[");
    expect(pyCode).toContain('"a"');
  });
});

describe("megacook3 langsab: T2 honesty (never fake)", () => {
  const cases: [string, string][] = [
    ["angelscript", "angelscript/for-each"],
    ["bend", "bend/while"],
    ["kap", "kap/print"],
    ["scratch", "scratch/no-return-value"],
    ["assembly", "assembly/print"],
    ["terra", "terra/continue"],
    ["seed7", "seed7/break"],
    ["vale", "vale/for-range-continue"],
    ["onyx", "onyx/for-range-continue"],
    ["nemerle", "nemerle/map"],
    ["mumps", "mumps/for-each"],
    ["snobol", "snobol/if"],
    ["mercury", "mercury/while"],
    ["miranda", "miranda/fn-body"],
    ["shen", "shen/fn-body"],
  ];
  for (const [id, construct] of cases) {
    test(`${id}: refuses ${construct} on rich/collection module`, () => {
      const preset = byId.get(id)!;
      const rich = t2(preset.emit(RICH).losses);
      const coll = t2(preset.emit({ decls: [
        { kind: "fn", name: "_main", params: [], body: [
          { kind: "let", name: "m", mutable: true,
            init: { kind: "map", entries: [{ key: str("a"), value: int(1) }] } },
        ] },
      ] }).losses);
      expect([...rich, ...coll]).toContain(construct);
    });
  }
  test("compound assign is never silently dropped to plain =", () => {
    // total += 5 / total -= 1 must survive (expanded or native) everywhere
    // the surrounding if is claimed.
    for (const preset of ALL) {
      const { emitted, pyCode } = roundTrip(preset);
      if (t2(emitted.losses).some((c) => c.endsWith("/if") || c.endsWith("/fn-body")))
        continue;
      if (!pyCode.includes("total")) continue;
      expect(pyCode).not.toMatch(/total = 5\b/);
      expect(pyCode).not.toMatch(/total = 1\b/);
    }
  });
});

describe("megacook3 langsab: native lift deepening", () => {
  const liftPy = (id: string, src: string) => {
    const lifted = byId.get(id)!.lift(src);
    return { code: python.emit(lifted.module).code, losses: lifted.losses };
  };
  test("supercollider: if/while/.do lift", () => {
    const { code, losses } = liftPy("supercollider",
      "~f = { |xs|\n  var total = 0;\n  xs.do { |v|\n    total += v;\n  }\n" +
      "  if ((total > 10)) {\n    total += 5;\n  } {\n    total -= 1;\n  }\n  ^total;\n};\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain("for v in xs");
    expect(code).toContain("else:");
  });
  test("mumps: for dot-block + concat + index lift", () => {
    const { code, losses } = liftPy("mumps",
      "f(xs,label)\n set total=0\n for k=0:1:2 do\n. set total=total+xs(k)\n" +
      " set msg=label_\"!\"\n quit total\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain("for k in range(0, 2 + 1)");
    expect(code).toContain("xs[k]");
    expect(code).toContain('label + "!"');
  });
  test("mercury: if-then-else goal lift", () => {
    const { code, losses } = liftPy("mercury",
      ":- module main.\n:- interface.\n:- import_module io.\n" +
      ":- pred main(io::di, io::uo) is det.\n:- implementation.\n" +
      ":- import_module int, string.\n" +
      ":- pred f(int::in, int::out) is det.\n" +
      "f(X, Result) :-\n    ( if X > 10 then Result = 5 else Result = 1 ).\n" +
      "main(!IO) :-\n    f(12, R0),\n    io.write_int(R0, !IO),\n    io.nl(!IO).\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain("if (x > 10)");
    expect(code).toContain("else:");
  });
  test("miranda: guards + where lift", () => {
    const { code, losses } = liftPy("miranda",
      "f x = y + 1, if x > 0\nf x = 0, otherwise\n" +
      "g x = total + first where total = x + 1; first = 2\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain("if (x > 0)");
    expect(code).toContain("total = (x + 1)");
  });
  test("shen: if/let lift without fake __if/__let", () => {
    const { code, losses } = liftPy("shen",
      "(define f\n  X -> (let Y (+ X 1) (if (> Y 10) Y 0)))\n");
    expect(t2(losses)).toEqual([]);
    expect(code).not.toContain("__if");
    expect(code).not.toContain("__let");
    expect(code).toContain("lambda");
  });
  test("scratch: counted repeat + join lift", () => {
    const { code, losses } = liftPy("scratch",
      "define f (label)\n  set [total v] to 0\n  set [k v] to 0\n" +
      "  repeat ((3) - (0))\n    change [total v] by (k)\n    change [k v] by (1)\n  end\n" +
      "  say (join ((label)) (\"!\"))\n" +
      "when green flag clicked\n  f (hi)\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain("for k in range(0, 3)");
    expect(code).toContain('label + "!"');
  });
  test("verse: loop guard reconstructs while; set assign", () => {
    const { code, losses } = liftPy("verse",
      "f(x:int):int =\n  var total:int := 0\n  loop:\n" +
      "    if (!(total > 100)):\n      break\n    set total += 1\n  total\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain("while (total > 100)");
    expect(code).toContain("total += 1");
  });
  test("seed7: for-in + colon compound lift", () => {
    const { code, losses } = liftPy("seed7",
      "include \"seed7_05.s7i\";\n" +
      "const func integer: f (in integer: x) is func\n  result\n" +
      "    var integer: result is 0;\n  begin\n" +
      "    var integer: total is 0;\n" +
      "    for v in xs do\n      total +:= v;\n    end for;\n" +
      "    result := total;\n  end func;\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain("for v in xs");
    expect(code).toContain("total += v");
  });
  test("rpg: for-each + leave/iter lift", () => {
    const { code, losses } = liftPy("rpg",
      "**FREE\ndcl-proc f;\n  dcl-pi *n int(10);\n  end-pi;\n" +
      "  dcl-s total int(10) inz(0);\n" +
      "  for-each v in xs;\n    total += v;\n  endfor;\n" +
      "  return total;\nend-proc;\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain("for v in xs");
  });
  test("vimscript: lambda + dict lift", () => {
    const { code, losses } = liftPy("vimscript",
      "function! f(x) abort\n  let m = {\"a\": 1}\n  let g = {y -> y * 2}\n" +
      "  return g(a:x)\nendfunction\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain("lambda");
    expect(code).toContain('"a"');
  });
  test("moonscript: lambda + table lift", () => {
    const { code, losses } = liftPy("moonscript",
      "f = (x) ->\n  m = {[\"a\"]: 1}\n  g = (y) -> y * 2\n  g(x)\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain("lambda");
  });
  test("snobol: juxtaposition concat lift", () => {
    const { code, losses } = liftPy("snobol",
      "        DEFINE('F(LABEL)')\n        MSG = LABEL \"!\"\n" +
      "        F = MSG :(RETURN)\nEND\n");
    expect(t2(losses)).toEqual([]);
    expect(code).toContain('label + "!"');
  });
  test("assembly: div/shift emit + lift", () => {
    const preset = byId.get("assembly")!;
    const mod: Module = { decls: [
      { kind: "fn", name: "f", params: [{ name: "x", type: { kind: "int" } }],
        ret: { kind: "int" }, body: [
          { kind: "return", value: bin("+", bin("/", name("x"), int(2)),
            bin("<<", name("x"), int(1))) },
        ] },
    ] };
    const emitted = preset.emit(mod);
    expect(emitted.code).toContain("idivq");
    expect(emitted.code).toContain("salq");
    const lifted = preset.lift(emitted.code);
    expect(t2(lifted.losses)).toEqual([]);
  });
  test("nemerle/xtend: nested struct in class wrap lifts", () => {
    for (const id of ["nemerle", "xtend"]) {
      const { emitted, lifted } = roundTrip(byId.get(id)!, { decls: [
        { kind: "struct", name: "Point", fields: [
          { name: "x", type: { kind: "int" } }, { name: "y", type: { kind: "int" } }] },
        { kind: "fn", name: "make", params: [], ret: { kind: "int" }, body: [
          { kind: "return", value: int(1) }] },
      ] });
      expect(t2(emitted.losses)).toEqual([]);
      expect(t2(lifted.losses)).toEqual([]);
      expect(lifted.module.decls.some((d) =>
        (d.kind === "struct" || d.kind === "class") && d.name === "Point"))
        .toBe(true);
    }
  });
});

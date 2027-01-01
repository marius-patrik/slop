// MEGACOOK2 lang-a: 30 presets (src/langs/megacook2-lang-a.ts), imported
// directly (integrator wires src/langs/index.ts). Per language: idiomatic
// sample round-trips idempotently, crosses to Python, native-only construct
// refuses T2, Python crosses back (or refuses honestly: Bend/Kap print).
// Run: bun test tests/megacook2-lang-a.test.ts
import { describe, expect, test } from "bun:test";
import { getPreset, listPresets, translate } from "../../packages/kernel/src/index";
import { python } from "../../packages/kernel/src/langs/python";
import { MEGACOOK2_LANG_A } from "../../packages/kernel/src/langs/megacook2-lang-a";
import { Refusal } from "../../packages/kernel/src/loss";
import type { LanguagePreset } from "../../packages/kernel/src/preset";

const byId = new Map(MEGACOOK2_LANG_A.map((p) => [p.id.replace("lang/", ""), p]));

// [sample, pythonNeedle, refusalSample, refusalConstruct]
const SAMPLES: Record<string, [string, string, string, string]> = {
  angelscript: [
    `int add(int a, int b) { return a + b; }\nvoid main() { print(add(1, 2)); }`,
    "def add", `class Foo { }`, "angelscript/class"],
  applescript: [
    `on add(a, b)\n    return a + b\nend add\nlog add(1, 2)`,
    "def add", `tell application "Finder"\nend tell`, "applescript/tell"],
  ats: [
    `fun add (a: int, b: int): int = a + b\nfun main0 (): void = begin\n  println! (add (1, 2))\nend`,
    "def add", `prfun lemma (): void = ()`, "ats/proof"],
  austral: [
    `module body Main is\n    function add(a: Int, b: Int): Int is\n        return a + b;\n    end;\n    function main(): ExitCode is\n        printLn(add(1, 2));\n        return ExitSuccess();\n    end;\nend module body.`,
    "def add", `capability Root is\nend;`, "austral/capability"],
  ballerina: [
    `import ballerina/io;\npublic function add(int a, int b) returns int { return a + b; }\npublic function main() { io:println(add(1, 2)); }`,
    "def add", `public function main() { check foo(); }`, "ballerina/check"],
  basic: [
    `FUNCTION Add(a, b)\n    Add = a + b\nEND FUNCTION\nPRINT Add(1, 2)`,
    "def Add", `GOTO Skip`, "basic/goto"],
  bend: [
    `def add(a, b):\n    return a + b\n\ndef main():\n    return add(1, 2)`,
    "def add", `def f(x):\n    match x:\n        case 1:\n            return 1`,
    "bend/match"],
  c3: [
    `module app;\nimport std::io;\nfn int add(int a, int b) { return a + b; }\nfn void main() { io::printfn(add(1, 2)); }`,
    "def add", `fn void main() { defer io::printfn(1); }`, "c3/defer"],
  carp: [
    `(defn add [a Int b Int] Int (+ a b))\n(defn main [] (IO.println (add 1 2)))`,
    "def add", `(register foo (Fn [Int] Int))`, "carp/register"],
  ceylon: [
    `Integer add(Integer a, Integer b) { return a + b; }\nshared void run() { print(add(1, 2)); }`,
    "def add", `class Foo() { }`, "ceylon/class"],
  clarion: [
    `PROGRAM\nMAP\nAdd PROCEDURE(LONG,LONG),LONG\nEND\nCODE\nMESSAGE(Add(1,2))\nAdd PROCEDURE(LONG a,LONG b)\nCODE\nRETURN a + b`,
    "def Add", `MyQueue QUEUE\nEND`, "clarion/queue"],
  cone: [
    `fn add(a: i32, b: i32) -> i32 { return a + b; }\nfn main() { println(add(1, 2)); }`,
    "def add", `fn main() { region r; }`, "cone/permission"],
  cyclone: [
    `int add(int a, int b) { return a + b; }\nint main() { printf("%d\\n", add(1, 2)); return 0; }`,
    "def add", `int main() { region r; return 0; }`, "cyclone/region"],
  dbase: [
    `? Add(1, 2)\nFUNCTION Add(a, b)\nRETURN a + b`,
    "def Add", `USE customers`, "dbase/table"],
  "emacs-lisp": [
    `(defun add (a b) (+ a b))\n(message "%s" (add 1 2))`,
    "def add", `(defmacro foo () 1)`, "emacs-lisp/macro"],
  flix: [
    `def add(a: Int32, b: Int32): Int32 = a + b\ndef main(): Unit = { println(add(1, 2)) }`,
    "def add", `def main(): Unit \\ IO = { println(1) }`, "flix/effect"],
  gdscript: [
    `func add(a: int, b: int) -> int:\n    return a + b\n\nfunc _ready():\n    print(add(1, 2))`,
    "def add", `signal died`, "gdscript/signal"],
  gml: [
    `function add(a, b) { return a + b; }\nshow_debug_message(add(1, 2));`,
    "def add", `with (obj) { x = 1; }`, "gml/with"],
  grain: [
    `module Main\nlet add = (a, b) => { a + b }\nprint(add(1, 2))`,
    "def add", `let x = match y { _ => 1 }`, "grain/match"],
  hack: [
    `// strict\nfunction add(int $a, int $b): int { return $a + $b; }\n<<__EntryPoint>>\nfunction main(): void { echo add(1, 2); }`,
    "def add", `async function f(): Awaitable<void> { }`, "hack/async"],
  harbour: [
    `? Add(1, 2)\nFUNCTION Add(a, b)\nRETURN a + b`,
    "def Add", `CLASS Foo`, "harbour/class"],
  holyc: [
    `I64 Add(I64 a, I64 b) { return a + b; }\nPrint(Add(1, 2));`,
    "def Add", `asm { }`, "holyc/asm"],
  hy: [
    `(defn add [a b] (+ a b))\n(print (add 1 2))`,
    "def add", `(defmacro foo [] 1)`, "hy/macro"],
  inko: [
    `fn add(a: Int, b: Int) -> Int { a + b }\nclass async Main {\n  fn async main {\n    stdout.print(add(1, 2))\n  }\n}`,
    "def add", `trait Foo { }`, "inko/trait"],
  janet: [
    `(defn add [a b] (+ a b))\n(print (add 1 2))`,
    "def add", `(defmacro foo [] 1)`, "janet/macro"],
  kap: [
    `add ← {⍺+⍵}\nresult ← 1 add 2`,
    "def add", `x ← ⍳10`, "kap/glyph"],
  koka: [
    `fun add(a: int, b: int): int { a + b }\nfun main() { println(add(1, 2)) }`,
    "def add", `fun f(): <io> int { 1 }`, "koka/effect"],
  livecode: [
    `function add a, b\n    return a + b\nend add\nput add(1, 2)`,
    "def add", `answer "hi"`, "livecode/dialog"],
  lobster: [
    `def add(a, b):\n    return a + b\n\nprint(add(1, 2))`,
    "def add", `class Foo:\n    x = 1`, "lobster/class"],
  logo: [
    `to add :a :b\n  output :a + :b\nend\nprint add 1 2`,
    "def add", `fd 100`, "logo/turtle"],
};

const PY = `def add(a, b):\n    return a + b\n\nprint(add(1, 2))\n`;
// Python print has no plain form here: refuse T2, never fake it.
const PY_REFUSES: Record<string, string> = {
  bend: "bend/print", // IO is effect-threaded
  kap: "kap/print",   // io: effects outside subset
};

function tryCross(src: string, from: LanguagePreset, to: LanguagePreset) {
  try {
    return { code: translate(src, from, to).code, refused: false as const };
  } catch (e) {
    if (e instanceof Refusal)
      return { refused: true as const, constructs: e.report.entries.map((x) => x.construct) };
    throw e;
  }
}

describe("megacook2-lang-a presets", () => {
  test("30 presets registered, registry 455, semantics complete", () => {
    expect(MEGACOOK2_LANG_A.length).toBe(30);
    expect(Object.keys(SAMPLES).length).toBe(30);
    for (const id of Object.keys(SAMPLES)) {
      expect(byId.has(id), id).toBe(true);
      expect(getPreset(`lang/${id}`).id).toBe(`lang/${id}`);
    }
    expect(listPresets().length).toBeGreaterThanOrEqual(455); // runtime spec tests may add
    for (const p of MEGACOOK2_LANG_A)
      expect(Object.keys(p.semantics).sort()).toEqual(
        ["async", "division", "intOverflow", "memory", "null", "string", "truthiness"]);
  });

  test("owned extensions not stolen; shared .prg resolves to Harbour", () => {
    expect(getPreset("as").id).toBe("lang/actionscript");
    expect(getPreset("hh").id).toBe("lang/cpp");
    expect(getPreset("prg").id).toBe("lang/harbour");
    expect(byId.get("dbase")!.extensions).toContain("prg");
    expect(byId.get("angelscript")!.extensions).toEqual([]);
    expect(byId.get("hack")!.extensions).toEqual(["hack"]);
  });

  for (const [id, [sample, needle, refusal, construct]] of Object.entries(SAMPLES)) {
    const preset = byId.get(id)!;
    test(`${id}: round-trip emit is idempotent`, () => {
      const once = translate(sample, preset, preset).code;
      const twice = translate(once, preset, preset).code;
      expect(twice).toBe(once);
    });
    test(`${id}: crosses to python`, () => {
      expect(translate(sample, preset, python).code).toContain(needle);
    });
    test(`${id}: native-only construct refuses T2 (${construct})`, () => {
      const r = tryCross(refusal, preset, python);
      expect(r.refused).toBe(true);
      if (r.refused) expect(r.constructs).toContain(construct);
    });
    test(`python -> ${id}: ${PY_REFUSES[id] ? "refuses honestly" : "emits"}`, () => {
      const r = tryCross(PY, python, preset);
      if (PY_REFUSES[id]) {
        expect(r.refused).toBe(true);
        if (r.refused) expect(r.constructs).toContain(PY_REFUSES[id]);
      } else {
        expect(r.refused).toBe(false);
        if (!r.refused) expect(r.code.toLowerCase()).toContain("add");
      }
    });
  }

  test("control flow crosses: python if/while/for -> subset languages", () => {
    const src = `def f(n):\n    total = 0\n    for i in range(0, n):\n        if i > 2:\n            total = total + i\n    while total < 100:\n        total = total + 1\n    return total\n`;
    for (const id of ["angelscript", "ballerina", "c3", "ceylon", "cone",
      "cyclone", "flix", "gdscript", "gml", "grain", "hack", "holyc",
      "inko", "koka", "lobster", "carp", "emacs-lisp", "hy", "janet",
      "applescript", "basic", "dbase", "harbour", "livecode", "ats",
      "austral", "clarion", "logo"]) {
      const r = tryCross(src, python, byId.get(id)!);
      expect(r.refused, id).toBe(false);
    }
  });

  test("bend/kap loops refuse instead of inventing syntax", () => {
    const src = `def f(n):\n    total = 0\n    while total < n:\n        total = total + 1\n    return total\n`;
    for (const id of ["bend", "kap"]) {
      const r = tryCross(src, python, byId.get(id)!);
      expect(r.refused, id).toBe(true);
    }
  });
});

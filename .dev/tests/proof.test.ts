import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/translate";
import { irHash } from "../../packages/kernel/src/ir";
import { lean4, coq, agda, idris2, isabelle, fstar, dafny, proofPresets } from "../../packages/kernel/src/langs/proof";
import { python } from "../../packages/kernel/src/langs/python";

const constructs = (r: ReturnType<typeof tryTranslate>) =>
  "report" in r ? r.report.entries.map((e) => e.construct) : [];
const refusedWith = (src: string, from: string, construct: string) => {
  const r = tryTranslate(src, from, "python");
  expect("refused" in r).toBe(true);
  expect(constructs(r)).toContain(construct);
};

const SAMPLES: Record<string, { preset: typeof lean4; src: string; add: string }> = {
  lean: { preset: lean4, add: "def add (a : Int) (b : Int) : Int",
    src: `import Mathlib
inductive Color where
  | Red
  | Green
structure Point where
  x : Int
  y : Int
def answer : Int := 42
def add (a : Int) (b : Int) : Int :=
  a + b
def classify (n : Int) : Int :=
  if n > 10 then n else 1
def main : IO Unit := do
  IO.println "hi"
` },
  coq: { preset: coq, add: "Definition add (a : Z) (b : Z) : Z",
    src: `Require Import ZArith.
Inductive Color := Red | Green.
Record Point := { x : Z; y : Z }.
Definition answer : Z := 42.
Definition add (a : Z) (b : Z) : Z := a + b.
Definition classify (n : Z) : Z := if n >? 10 then n else 1.
` },
  agda: { preset: agda, add: "add : Int -> Int -> Int",
    src: `module Slop where
data Color : Set where
  Red : Color
  Green : Color
record Point : Set where
  field
    x : Int
    y : Int
answer : Int
answer = 42
add : Int -> Int -> Int
add a b = a + b
fact : Int -> Int
fact 0 = 1
fact n = n * fact (n - 1)
` },
  idris: { preset: idris2, add: "add : Int -> Int -> Int",
    src: `module Slop
data Color = Red | Green
record Point where
  constructor MkPoint
  x : Int
  y : Int
answer : Int
answer = 42
add : Int -> Int -> Int
add a b = a + b
main : IO ()
main = do
  putStrLn "hi"
` },
  isabelle: { preset: isabelle, add: 'fun add :: "int -> int -> int"',
    src: `theory Slop imports Main begin
datatype Color = Red | Green
record Point =
  x :: int
  y :: int
definition answer :: "int" where
  "answer = 42"
fun add :: "int -> int -> int" where
  "add a b = a + b"
end
` },
  fstar: { preset: fstar, add: "let add (a : int) (b : int) : int",
    src: `module Slop
type Color =
  | Red
  | Green
type Point = { x : int; y : int }
let answer : int = 42
let add (a : int) (b : int) : int =
  a + b
let main =
  FStar.IO.print_string "hi"
` },
  dafny: { preset: dafny, add: "function add(a: int, b: int): int",
    src: `datatype Color = Red | Green
datatype Point = Point(x: int, y: int)
const answer: int := 42
function add(a: int, b: int): int {
  a + b
}
method Main() {
  var total := add(1, 2);
  print "hi";
  while total < 10 {
    total := total + 1;
  }
}
` },
};

describe("preset metadata", () => {
  test("ids, extensions, semantics", () => {
    expect(proofPresets.map((p) => p.id)).toEqual([
      "lang/lean4", "lang/coq", "lang/agda", "lang/idris2",
      "lang/isabelle", "lang/fstar", "lang/dafny"]);
    expect(lean4.extensions).toContain("lean");
    expect(coq.extensions).toContain("v");
    expect(agda.extensions).toContain("agda");
    expect(idris2.extensions).toContain("idr");
    expect(isabelle.extensions).toContain("thy");
    expect(fstar.extensions).toContain("fst");
    expect(dafny.extensions).toContain("dfy");
    for (const p of proofPresets) {
      expect(p.semantics.truthiness).toBe("strict-bool");
      expect(p.semantics.async).toBe("none");
    }
    expect(lean4.semantics.intOverflow).toBe("bigint");
    expect(idris2.semantics.intOverflow).toBe("wrap"); // Idris2 Int is machine int
    expect(dafny.semantics.division).toBe("floor"); // Euclidean
    expect(lean4.semantics.division).toBe("trunc");
  });
  test("registered by name and extension", () => {
    expect(translate("def add (a : Int) (b : Int) : Int := a + b\n", "lean", "python").code)
      .toContain("def add(a: int, b: int) -> int:");
    expect(translate("function add(a: int, b: int): int { a + b }\n", "dfy", "lean4").code)
      .toContain("def add (a : Int) (b : Int) : Int");
    expect(translate("add : Int -> Int -> Int\nadd a b = a + b\n", "idris", "python").code)
      .toContain("def add");
    expect(translate("let add (a : int) (b : int) : int = a + b\n", "fstar", "python").code)
      .toContain("def add");
  });
});

describe("lift/emit round-trip (IR hash stable)", () => {
  for (const [lang, { preset, src, add }] of Object.entries(SAMPLES)) {
    test(lang, () => {
      const lifted = preset.lift(src);
      expect(lifted.losses.tier).not.toBe("T2");
      const emitted = preset.emit(lifted.module);
      expect(emitted.code).toContain(add);
      expect(emitted.losses.tier).not.toBe("T2");
      const relifted = preset.lift(emitted.code);
      expect(irHash(relifted.module)).toBe(irHash(lifted.module));
    });
    test(`${lang} -> python keeps decls`, () => {
      const { code } = translate(src, preset, python);
      expect(code).toContain("class Color");
      expect(code).toContain("class Point");
      expect(code).toContain("answer: int = 42");
      expect(code).toContain("def add(a: int, b: int) -> int:");
    });
  }
});

describe("cross-language through IR", () => {
  test("lean -> coq -> dafny -> agda", () => {
    const lean = "def add (a : Int) (b : Int) : Int := a + b\n";
    expect(translate(lean, "lean", "coq").code).toContain("Definition add (a : Z) (b : Z) : Z");
    expect(translate(lean, "lean", "dafny").code).toContain("function add(a: int, b: int): int");
    expect(translate(lean, "lean", "agda").code).toContain("add : Int -> Int -> Int");
    expect(translate(lean, "lean", "isabelle").code).toContain('fun add :: "int -> int -> int"');
    expect(translate(lean, "lean", "fstar").code).toContain("let add (a : int) (b : int) : int");
    expect(translate(lean, "lean", "idris2").code).toContain("add : Int -> Int -> Int");
  });
  test("python -> every proof language", () => {
    const py = "def add(a: int, b: int) -> int:\n    return a + b\n";
    for (const p of proofPresets) {
      const { code, report } = translate(py, "python", p.id);
      expect(code).toContain("add");
      expect(report.tier).not.toBe("T2");
    }
  });
  test("main/print lift to IR print", () => {
    expect(translate('def main : IO Unit := do\n  IO.println "hi"\n', "lean", "python").code)
      .toContain('print("hi")');
    expect(translate('method Main() {\n  print "hi";\n}\n', "dafny", "python").code)
      .toContain('print("hi")');
    expect(translate('main : IO ()\nmain = do\n  putStrLn "hi"\n', "idris", "python").code)
      .toContain('print("hi")');
  });
  test("while: Dafny lifts, pure proof langs refuse emit", () => {
    const py = "def f(n: int) -> int:\n    while n > 0:\n        n = n - 1\n    return n\n";
    expect(translate(py, "python", "dafny").code).toContain("while");
    const r = tryTranslate(py, "python", "agda");
    expect("refused" in r).toBe(true);
    expect(constructs(r)).toContain("agda/while");
  });
});

describe("proof constructs are native T2, never silent", () => {
  test("theorems/lemmas/tactics", () => {
    refusedWith("theorem t (a b : Int) : a + b = b + a := by omega\n", "lean", "lean/theorem");
    refusedWith("Theorem t : forall n : nat, n = n + 0.\nProof. intros n. reflexivity. Qed.\n",
      "coq", "coq/theorem");
    refusedWith('theory T imports Main begin\nlemma foo: "x + 0 = x" by simp\nend\n',
      "isabelle", "isabelle/theorem");
    refusedWith("module M\nlet l (a : int) : Lemma (requires a > 0) (ensures a = a) = ()\n",
      "fstar", "fstar/lemma-type");
    refusedWith("lemma L(x: int)\n  ensures x + 0 == x\n{\n}\n", "dafny", "dafny/lemma");
    refusedWith("def f (x : Int) : Int := by exact x\n", "lean", "lean/tactic");
  });
  test("sorry/admit/holes/axioms", () => {
    refusedWith("def f (x : Int) : Int := sorry\n", "lean", "lean/hole");
    refusedWith("Lemma l : 1 = 1. Proof. Admitted.\n", "coq", "coq/theorem");
    refusedWith("postulate\n  ax : Int\n", "agda", "agda/postulate");
    refusedWith("axiom ax : Int\n", "lean", "lean/axiom");
    refusedWith("module M\nassume val ax : int\n", "fstar", "fstar/assume");
  });
  test("proof terms and equality types", () => {
    refusedWith("module M where\nproof : 1 ≡ 1\nproof = refl\n", "agda", "agda/proof-term");
    refusedWith("proof : 1 = 1\nproof = Refl\n", "idris", "idris/proof-term");
  });
  test("spec clauses", () => {
    refusedWith("method M(x: int) returns (r: int)\n  requires x > 0\n  ensures r > x\n{\n  r := x + 1;\n}\n",
      "dafny", "dafny/spec");
    refusedWith("method M() {\n  var i := 0;\n  while i < 10\n    invariant i <= 10\n  {\n    i := i + 1;\n  }\n}\n",
      "dafny", "dafny/invariant");
    refusedWith("function F(x: int): int\n  requires x > 0\n{ x + 1 }\n", "dafny", "dafny/spec");
  });
  test("dependent/refinement/implicit types", () => {
    refusedWith("vecHead : (n : Nat) -> Vec Int n -> Int\nvecHead n xs = 0\n",
      "agda", "agda/dependent-type");
    refusedWith("def mk (n : Nat) : Fin (n + 1) := 0\n", "lean", "lean/dependent-type");
    refusedWith("module M\ntype pos = x:int{x > 0}\n", "fstar", "fstar/refinement");
    refusedWith("id : {a : Type} -> a -> a\nid x = x\n", "idris", "idris/implicit-binder");
    refusedWith("module M\nval add : a:int -> b:int -> Tot int\n", "fstar", "fstar/val");
  });
  test("match and payload ADTs", () => {
    // literal/wildcard match lowers to an if-chain (megacook deepen);
    // constructor patterns stay native T2
    expect(translate("def f (x : Int) : Int := match x with | 0 => 1 | _ => 2\n",
      "lean", "python").code).toContain("if (x == 0):");
    refusedWith("def f (x : Int) : Int := match x with | .none => 1 | .some n => n\n",
      "lean", "lean/match");
    refusedWith("Inductive T := Leaf | Node (x : Z) (l : T).\n", "coq", "coq/inductive");
    refusedWith("datatype T = Leaf | Node int\n", "dafny", "dafny/datatype");
  });
  test("native decl emit is T2 in every proof language", () => {
    for (const p of proofPresets) {
      const r = tryTranslate("theorem t : 1 = 1 := rfl\n", "lean", p.id);
      expect("refused" in r).toBe(true);
    }
  });
  test("allowLossy still reports T2", () => {
    const r = translate("theorem t : 1 = 1 := rfl\n", "lean", "python", { allowLossy: true });
    expect(r.report.tier).toBe("T2");
    expect(r.code).toContain("slop T2 native lean");
  });
});

describe("T1 bridges are reported", () => {
  test("nat -> int", () => {
    const r = translate("Definition f (n : nat) : nat := n + 1.\n", "coq", "python");
    expect(r.report.entries.map((e) => e.construct)).toContain("coq/nat");
  });
  test("module headers", () => {
    const r = translate("module M where\nanswer : Int\nanswer = 42\n", "agda", "python");
    expect(r.report.entries.map((e) => e.construct)).toContain("agda/module");
  });
});

// MEGACOOK track H: formal (TLA+/Alloy/SMT-LIB/K/Why3/SPARK/Frama-C),
// hardware/IR (SpinalHDL/Amaranth/Bluespec/RISC-V/LLVM IR/MLIR), chain
// (Vyper/Fe/Noir/Cadence) + proof/hardware/chain deepen.
// Run: bun test tests/megacook-proof-hw.test.ts
import { describe, expect, test } from "bun:test";
import {
  getPreset, irHash, listPresets, translate, tryTranslate,
} from "../../packages/kernel/src/index";
import { taxonomyStats } from "../../packages/kernel/src/taxonomy";

const NEW: [string, string, string][] = [
  // [preset id, lookup, extension]
  ["lang/tla", "tla", "tla"], ["lang/alloy", "alloy", "als"],
  ["lang/smtlib", "smtlib", "smt2"], ["lang/k-framework", "k-framework", "k"],
  ["lang/why3", "why3", "why"], ["lang/spark", "spark", "spark"],
  ["lang/frama-c", "frama-c", "frama-c"],
  ["lang/spinalhdl", "spinalhdl", "spinalhdl"],
  ["lang/amaranth", "amaranth", "amaranth"],
  ["lang/bluespec", "bluespec", "bsv"], ["lang/riscv", "riscv", "riscv"],
  ["lang/llvm-ir", "llvm-ir", "ll"], ["lang/mlir", "mlir", "mlir"],
  ["lang/vyper", "vyper", "vy"], ["lang/fe", "fe", "fe"],
  ["lang/noir", "noir", "nr"], ["lang/cadence", "cadence", "cdc"],
];

const SAMPLES: Record<string, string> = {
  tla: `---- MODULE Slop ----
EXTENDS Naturals
Point == [x: Int, y: Int]
Color == {"Red", "Green"}
answer == 42
add(a, b) == a + b
classify(n) == IF n > 10 THEN n ELSE 1
====
`,
  alloy: `module slop
sig Point {
  x: Int,
  y: Int
}
enum Color { Red, Green }
fun add[a: Int, b: Int]: Int { a + b }
pred positive[a: Int] { a > 0 }
`,
  smtlib: `(set-logic QF_LIA)
(declare-datatype Point ((mk-Point (x Int) (y Int))))
(declare-datatype Color ((Red) (Green)))
(define-const answer Int 42)
(define-fun add ((a Int) (b Int)) Int (+ a b))
(define-fun classify ((n Int)) Int (ite (> n 10) n 1))
`,
  "k-framework": `module SLOP
  syntax Int ::= add(Int, Int) [function]
  rule add(A:Int, B:Int) => A +Int B
  syntax Int ::= answer() [function]
  rule answer() => 42
  syntax Color ::= "Red" | "Green"
endmodule
`,
  why3: `module Slop
  use int.Int
  type point = { x : int; y : int }
  type color = Red | Green
  let answer : int = 42
  let add (a : int) (b : int) : int = a + b
  let classify (n : int) : int = if n > 10 then n else 1
end
`,
  spark: `package body Slop with SPARK_Mode is
   type Point is record
      X : Integer;
      Y : Integer;
   end record;
   type Color is (Red, Green);
   Answer : constant Integer := 42;
   function Add (A : Integer; B : Integer) return Integer is
   begin
      return A + B;
   end Add;
end Slop;
`,
  "frama-c": `#include <stdbool.h>
struct Point {
  int x;
  int y;
};
enum Color { Red, Green };
const int answer = 42;
int add(int a, int b) {
  return (a + b);
}
`,
  spinalhdl: `import spinal.core._
class Adder extends Component {
  val io = new Bundle {
    val a = in UInt(8 bits)
    val b = in UInt(8 bits)
    val y = out UInt(8 bits)
  }
  io.y := io.a + io.b
}
`,
  amaranth: `from amaranth import *
class Adder(Elaboratable):
    def __init__(self):
        self.a = Signal(8)
        self.b = Signal(8)
        self.y = Signal(8)
    def elaborate(self, platform):
        m = Module()
        m.d.comb += self.y.eq(self.a + self.b)
        return m
`,
  bluespec: `package Slop;
typedef struct {
  Bit#(8) x;
  Bit#(8) y;
} Point deriving (Bits, Eq);
typedef enum { Red, Green } Color deriving (Bits, Eq);
Bit#(8) answer = 42;
function Bit#(8) add(Bit#(8) a, Bit#(8) b);
  return a + b;
endfunction
endpackage
`,
  riscv: `.text
.globl add
add:
  add a0, a0, a1
  ret
`,
  "llvm-ir": `define i64 @add(i64 %a, i64 %b) {
entry:
  %sum = add i64 %a, %b
  ret i64 %sum
}
`,
  mlir: `module {
  func.func @add(%a: i64, %b: i64) -> i64 {
    %0 = arith.addi %a, %b : i64
    func.return %0 : i64
  }
}
`,
  vyper: `struct Point:
    x: uint256
    y: uint256

enum Color:
    RED
    GREEN

answer: constant(uint256) = 42

@external
def add(a: uint256, b: uint256) -> uint256:
    return a + b
`,
  fe: `contract Slop {
    struct Point {
        x: u256,
        y: u256
    }
    enum Color {
        Red,
        Green
    }
    const ANSWER: u256 = 42;
    pub fn add(a: u256, b: u256) -> u256 {
        return a + b;
    }
}
`,
  noir: `struct Point {
    x: u64,
    y: u64
}

global ANSWER: u64 = 42;

fn add(a: u64, b: u64) -> u64 {
    a + b
}
`,
  cadence: `access(all) struct Point {
    access(all) let x: Int
    access(all) let y: Int
}

access(all) enum Color: UInt8 {
    access(all) case Red
    access(all) case Green
}

access(all) let answer: Int = 42

access(all) fun add(a: Int, b: Int): Int {
    return a + b
}
`,
};

const constructs = (src: string, from: string, to = "python") => {
  const r = tryTranslate(src, from, to, { allowLossy: true });
  return r.report.entries.map((e) => `${e.tier} ${e.construct}`);
};

describe("megacook proof/hw/chain presets", () => {
  test("17 new presets registered with semantics + extensions", () => {
    for (const [id, lookup, ext] of NEW) {
      const p = getPreset(lookup);
      expect(p.id, lookup).toBe(id);
      expect(p.extensions, id).toContain(ext);
      if (id !== "lang/k-framework") // .k shared with K language; name wins
        expect(getPreset(ext).id, `.${ext}`).toBe(id);
      for (const k of ["intOverflow", "division", "truthiness", "null",
        "string", "async", "memory"] as const)
        expect(p.semantics[k], `${id} ${k}`).toBeTruthy();
    }
    expect(listPresets().length).toBeGreaterThanOrEqual(108);
    const s = taxonomyStats();
    expect(s.total).toBe(455);
    expect(s.implemented).toBe(453);
    expect(s.spec).toBe(2);
    expect(s.registered).toBe(0);
  });

  test("round-trip IR hash stable for every new preset sample", () => {
    for (const [, lookup] of NEW) {
      const p = getPreset(lookup);
      const a = p.lift(SAMPLES[lookup]!);
      const e = p.emit(a.module);
      const b = p.lift(e.code);
      expect(irHash(b.module), lookup).toBe(irHash(a.module));
      // no silent T2 in the computational subset samples
      expect(a.losses.entries.filter((x) => x.tier === "T2"), lookup).toEqual([]);
    }
  });

  test("pluscal counter round-trips", () => {
    const p = getPreset("tla");
    const src = `---- MODULE C ----
(*--algorithm Main
variables count = 0;
begin
  while count < 10 do
    count := count + 1;
  end while;
  print count;
end algorithm; *)
====
`;
    const a = p.lift(src);
    const b = p.lift(p.emit(a.module).code);
    expect(irHash(b.module)).toBe(irHash(a.module));
  });

  test("llvm while/phi stabilizes after one normalization lap", () => {
    const p = getPreset("llvm-ir");
    const src = `define i64 @sum(i64 %n) {
entry:
  br label %loop0
loop0:
  %i = phi i64 [ 0, %entry ], [ %inext, %body0 ]
  %acc = phi i64 [ 0, %entry ], [ %accnext, %body0 ]
  %c = icmp slt i64 %i, %n
  br i1 %c, label %body0, label %exit0
body0:
  %accnext = add i64 %acc, %i
  %inext = add i64 %i, 1
  br label %loop0
exit0:
  ret i64 %acc
}
`;
    const lap1 = p.lift(p.emit(p.lift(src).module).code).module;
    const lap2 = p.lift(p.emit(lap1).code).module;
    expect(irHash(lap2)).toBe(irHash(lap1));
    // semantics preserved: acc accumulates i, then i increments
    const body = JSON.stringify(lap1);
    expect(body).toContain('"name":"acc"');
    expect(body).toContain('"name":"i"');
  });

  test("cross-language: samples -> python, python -> new presets", () => {
    for (const [, lookup] of NEW) {
      const r = tryTranslate(SAMPLES[lookup]!, lookup, "python",
        { allowLossy: true });
      expect("code" in r && r.code.length > 0, lookup).toBe(true);
    }
    const py = "def add(a, b):\n    return a + b\n";
    const markers: Record<string, string> = {
      tla: "add(a, b) ==", alloy: "fun add", smtlib: "define-fun add",
      "k-framework": "rule add", why3: "let add", spark: "function add",
      "frama-c": "int add", spinalhdl: "class add", amaranth: "class add",
      bluespec: "function", riscv: "add a0, a0, a1",
      "llvm-ir": "define i64 @add", mlir: "func.func @add",
      vyper: "def add", fe: "pub fn add", noir: "fn add",
      cadence: "fun add",
    };
    for (const [, lookup] of NEW) {
      const r = tryTranslate(py, "python", lookup, { allowLossy: true });
      expect("code" in r && r.code.includes(markers[lookup]!),
        `${lookup}: ${"code" in r ? r.code : "refused"}`).toBe(true);
    }
    // formal -> formal, chain -> chain
    expect(translate(SAMPLES.tla!, "tla", "alloy").code).toContain("fun add");
    expect(translate(SAMPLES.noir!, "noir", "cadence").code)
      .toContain("fun add");
    expect(translate(SAMPLES.vyper!, "vyper", "fe", { allowLossy: true }).code)
      .toContain("pub fn add");
  });

  test("T2 named refusals: formal", () => {
    expect(constructs("---- MODULE M ----\nTHEOREM Spec => []Inv\n====\n", "tla"))
      .toContain("T2 tla/theorem");
    expect(constructs("---- MODULE M ----\nP == \\A x \\in Nat : x >= 0\n====\n", "tla"))
      .toContain("T2 tla/quantifier");
    expect(constructs("module m\nsig A {}\nfact { some A }\n", "alloy"))
      .toContain("T2 alloy/fact");
    const smt = constructs(
      "(declare-const x Int)\n(assert (> x 0))\n(check-sat)\n", "smtlib");
    expect(smt).toContain("T2 smtlib/assert");
    expect(smt).toContain("T2 smtlib/uninterpreted");
    expect(smt).toContain("T2 smtlib/solver-command");
    expect(constructs("module M\n  rule <k> X => Y </k>\nendmodule\n", "k-framework"))
      .toContain("T2 k/rewrite-rule");
    expect(constructs("module M\n  lemma foo: 1 = 1\nend\n", "why3"))
      .toContain("T2 why3/lemma");
    expect(constructs(`package body S with SPARK_Mode is
   function F (A : Integer) return Integer with Pre => A > 0 is
   begin
      return A;
   end F;
end S;
`, "spark")).toContain("T2 spark/contract");
    const acsl = constructs(
      "/*@ requires x > 0;\n    ensures \\result > 0; */\nint f(int x) { return x; }\n",
      "frama-c");
    expect(acsl).toContain("T2 frama-c/acsl-requires");
    expect(acsl).toContain("T2 frama-c/acsl-ensures");
  });

  test("T2 named refusals: hardware/IR", () => {
    expect(constructs(`import spinal.core._
import spinal.lib._
class C extends Component {
  val io = new Bundle { val s = slave Stream(UInt(8 bits)) }
}
`, "spinalhdl")).toContain("T2 spinalhdl/handshake");
    expect(constructs(`from amaranth import *
class C(Elaboratable):
    def __init__(self):
        self.y = Signal(8)
    def elaborate(self, platform):
        m = Module()
        mem = Memory(width=8, depth=16)
        m.d.comb += self.y.eq(1)
        return m
`, "amaranth")).toContain("T2 amaranth/memory-fifo");
    expect(constructs(`package P;
module mkC (Empty);
  FIFO#(Bit#(8)) f <- mkFIFO;
endmodule
endpackage
`, "bluespec")).toContain("T2 bluespec/fifo-memory");
    expect(constructs(".text\n.globl f\nf:\n  ecall\n  ret\n", "riscv"))
      .toContain("T2 riscv/trap");
    expect(constructs(".text\n.globl f\nf:\n  lw a0, 0(a1)\n  ret\n", "riscv"))
      .toContain("T2 riscv/memory-operand");
    expect(constructs(`define i64 @f(ptr %p) {
entry:
  %v = load i64, ptr %p
  ret i64 %v
}
`, "llvm-ir")).toContain("T1 llvm/load-store");
    expect(constructs(`module {
  func.func @f(%a: i64) -> i64 {
    %0 = affine.apply #affine_map<(d0) -> (d0 + 1)>(%a)
    func.return %0 : i64
  }
}
`, "mlir")).toContain("T2 mlir/affine");
  });

  test("T2 named refusals: chain", () => {
    expect(constructs("@external\ndef f() -> address:\n    return msg.sender\n", "vyper"))
      .toContain("T2 vyper/msg");
    expect(constructs("contract C {\n    pub fn f() {\n        emit Transfer(1);\n    }\n}\n", "fe"))
      .toContain("T2 fe/event-emit");
    expect(constructs("fn main(x: u64) {\n    assert(x != 0);\n}\n", "noir"))
      .toContain("T2 noir/assert");
    expect(constructs("access(all) resource NFT {\n}\n", "cadence"))
      .toContain("T2 cadence/resource");
  });

  test("amaranth switch lowers to if/else chain with scrutinee", () => {
    const r = translate(`from amaranth import *
class Sel(Elaboratable):
    def __init__(self):
        self.s = Signal(2)
        self.y = Signal(8)
    def elaborate(self, platform):
        m = Module()
        with m.Switch(self.s):
            with m.Case(0):
                m.d.comb += self.y.eq(10)
            with m.Default():
                m.d.comb += self.y.eq(30)
        return m
`, "amaranth", "python");
    expect(r.code).toContain("if (s == 0):");
    expect(r.report.entries.map((e) => e.construct)).toContain("amaranth/switch");
  });
});

describe("megacook deepen: proof tactics + literal match", () => {
  test("named tactic T2 entries", () => {
    expect(constructs(
      "theorem foo (n : Nat) : n + 0 = n := by omega\n", "lean4"))
      .toContain("T2 lean/tactic-omega");
    const coq = constructs(
      "Theorem foo : forall n, n + 0 = n.\nProof. intros n. induction n. reflexivity. Qed.\n",
      "coq");
    expect(coq).toContain("T2 coq/tactic-induction");
    expect(coq).toContain("T2 coq/tactic-reflexivity");
    expect(constructs('lemma foo: "n + 0 = n" by simp\n', "isabelle"))
      .toContain("T2 isabelle/tactic-simp");
  });

  test("literal match lowers, Nat constructor match lowers (orch-s2)", () => {
    const lit = translate(
      "def f (x : Nat) : Nat := match x with | 0 => 1 | _ => 2\n",
      "lean4", "python");
    expect(lit.code).toContain("if (x == 0):");
    // Nat.zero/Nat.succ now lower exactly (was T2 lean/match pre-#81)
    const ctor = translate(
      "def f (x : Nat) : Nat := match x with | Nat.zero => 1 | Nat.succ n => n\n",
      "lean4", "python");
    expect(ctor.code).toContain("if (x == 0):");
    expect(ctor.code).toContain("n = (x - 1)");
    expect(ctor.report.entries.map((e) => `${e.tier} ${e.construct}`))
      .not.toContain("T2 lean/match");
  });
});

describe("megacook deepen: hardware + chain scans", () => {
  test("wat linear memory store bridges", () => {
    const r = translate(
      '(module (memory (export "memory") 1) (func (export "f") (param $a i32) (param $v i32) (i32.store (local.get $a) (local.get $v))))\n',
      "wat", "python");
    expect(r.code).toContain("memory[a] = v");
    expect(r.report.entries.map((e) => e.construct))
      .toContain("wat/memory-index");
  });

  test("chisel WireDefault T1", () => {
    expect(constructs(`class C extends Module {
  val io = IO(new Bundle { val y = Output(UInt(8.W)) })
  val w = WireDefault(0.U)
  io.y := w
}
`, "chisel")).toContain("T1 chisel/wire-default");
  });

  test("arm csinc with cmp, x86 bswap/rol/xchg", () => {
    const csinc = translate(
      ".text\n.globl f\nf:\n  cmp x0, x1\n  csinc x0, x1, x2, eq\n  ret\n",
      "arm64", "python");
    expect(csinc.report.entries.map((e) => e.construct)).toContain("arm64/csinc");
    expect(constructs(".text\n.globl f\nf:\n  bswap eax\n  ret\n", "x86-64"))
      .toContain("T1 x86_64/bswap");
    expect(constructs(".text\n.globl f\nf:\n  rol eax, 3\n  ret\n", "x86-64"))
      .toContain("T1 x86_64/rotate");
    expect(constructs(".text\n.globl f\nf:\n  xchg eax, ebx\n  ret\n", "x86-64"))
      .toContain("T1 x86_64/xchg");
  });

  test("solidity/move/cairo named scans", () => {
    expect(constructs(
      "contract C {\n  receive() external payable {}\n}\n", "solidity"))
      .toContain("T2 solidity/receive-fallback");
    expect(constructs(
      "module 0x1::m {\n  spec fun f(): u64 { 1 }\n}\n", "move"))
      .toContain("T2 move/spec");
    expect(constructs(
      "#[storage]\nstruct Storage {\n  balance: u128\n}\n", "cairo"))
      .toContain("T2 cairo/storage");
  });
});

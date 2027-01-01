// Hardware presets: asm x2, WAT, shaders/GPU x6, chain x3, HDL x3.
// Run: bun test tests/hardware.test.ts
import { describe, expect, test } from "bun:test";
import { getPreset, listPresets, translate, tryTranslate } from "../../packages/kernel/src/index";

const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);
const refusedWith = (src: string, from: string, to: string, construct: string) => {
  const r = tryTranslate(src, from, to);
  expect("refused" in r).toBe(true);
  if ("refused" in r) {
    expect(r.report.tier).toBe("T2");
    expect(constructs(r)).toContain(construct);
  }
};

describe("registry", () => {
  test("all 15 hardware presets registered, resolvable by name/ext/id", () => {
    const ids = listPresets().map((p) => p.id);
    for (const id of ["lang/x86_64", "lang/arm64", "lang/wat", "lang/glsl", "lang/hlsl",
      "lang/wgsl", "lang/cuda", "lang/opencl", "lang/metal", "lang/solidity", "lang/move",
      "lang/cairo", "lang/verilog", "lang/vhdl", "lang/chisel"])
      expect(ids).toContain(id);
    expect(getPreset("asm").id).toBe("lang/x86_64");
    expect(getPreset("aarch64").id).toBe("lang/arm64");
    expect(getPreset("webassembly").id).toBe("lang/wat");
    expect(getPreset("sv").id).toBe("lang/verilog");
    expect(getPreset("sol").id).toBe("lang/solidity");
    // .scala stays with the Scala preset; Chisel resolves by name only
    expect(getPreset("scala").id).toBe("lang/scala");
    expect(getPreset("chisel").id).toBe("lang/chisel");
  });

  test("every hardware preset declares all seven semantics", () => {
    for (const name of ["x86", "arm64", "wat", "glsl", "hlsl", "wgsl", "cuda", "opencl",
      "metal", "solidity", "move", "cairo", "verilog", "vhdl", "chisel"]) {
      const s = getPreset(name).semantics;
      for (const k of ["intOverflow", "division", "truthiness", "null", "string", "async", "memory"] as const)
        expect(s[k]).toBeTruthy();
    }
  });
});

describe("x86-64 asm", () => {
  const ADD = `.intel_syntax noprefix
.globl add
add:
  mov rax, rdi
  add rax, rsi
  ret
`;
  test("lift: ABI params inferred, registers become variables, T1 reported", () => {
    const r = translate(ADD, "x86", "python");
    expect(r.code).toContain("def add(rdi: int, rsi: int) -> int:");
    expect(r.code).toContain("rax = (rax + rsi)");
    expect(r.code).toContain("return rax");
    expect(constructs(r)).toContain("x86_64/abi");
    expect(constructs(r)).toContain("x86_64/registers");
  });

  test("cmp+jcc structures into while; stack slots become locals", () => {
    const r = translate(`
sum_to:
  push rbp
  mov rbp, rsp
  mov qword ptr [rbp-8], 0
  mov rcx, 1
.L1:
  cmp rcx, rdi
  jg .L2
  add qword ptr [rbp-8], rcx
  inc rcx
  jmp .L1
.L2:
  mov rax, qword ptr [rbp-8]
  pop rbp
  ret
`, "asm", "python");
    expect(r.code).toContain("while (rcx <= rdi):");
    expect(r.code).toContain("slot8 = (slot8 + rcx)");
    expect(constructs(r)).toContain("x86_64/stack-slot");
  });

  test("emit: frame, ABI registers, labels; round-trip hash stable", () => {
    const py = `def add(a: int, b: int) -> int:\n    return a + b\n`;
    const r = translate(py, "python", "x86");
    expect(r.code).toContain(".intel_syntax noprefix");
    expect(r.code).toContain("mov [rbp-8], rdi");
    expect(r.code).toContain("add rax, rcx");
    expect(constructs(r)).toContain("x86_64/abi");
    const lap1 = translate(ADD, "x86", "x86");
    const lap2 = translate(lap1.code, "x86", "x86");
    expect(lap2.irHash).toBe(lap1.irHash);
    expect(lap2.code).toBe(lap1.code);
  });

  test("syscall / memory operand / idiv pair refuse T2", () => {
    refusedWith("main:\n  mov rax, 60\n  syscall\n", "x86", "arm64", "x86_64/trap");
    refusedWith("f:\n  mov rax, [rdi]\n  ret\n", "x86", "python", "x86_64/memory-operand");
    refusedWith("f:\n  mov rax, rdi\n  idiv rsi\n  ret\n", "x86", "python", "x86_64/div-pair");
  });
});

describe("ARM64 asm", () => {
  test("lift + while structuring + emit round-trip", () => {
    const src = `
.globl sum_to
sum_to:
  mov x1, #0
  mov x2, #1
.L1:
  cmp x2, x0
  b.gt .L2
  add x1, x1, x2
  add x2, x2, #1
  b .L1
.L2:
  mov x0, x1
  ret
`;
    const r = translate(src, "arm64", "python");
    expect(r.code).toContain("def sum_to(x0: int) -> int:");
    expect(r.code).toContain("while (x2 <= x0):");
    // first lap normalizes (preserve push/pop temps become explicit),
    // then hash + code are stable
    const lap1 = translate(src, "aarch64", "arm64");
    const lap2 = translate(lap1.code, "arm64", "arm64");
    const lap3 = translate(lap2.code, "arm64", "arm64");
    expect(lap3.irHash).toBe(lap2.irHash);
    expect(lap3.code).toBe(lap2.code);
    expect(lap1.code).toContain("stp x29, x30, [sp, #-16]!");
  });

  test("svc and pointer load refuse T2", () => {
    refusedWith("main:\n  mov x8, #93\n  svc #0\n", "arm64", "x86", "arm64/trap");
    refusedWith("f:\n  ldr x0, [x0]\n  ret\n", "arm64", "python", "arm64/memory-operand");
  });
});

describe("WebAssembly text", () => {
  const ADD = `(module
  (func $add (param $a i32) (param $b i32) (result i32)
    local.get $a
    local.get $b
    i32.add)
  (export "add" (func $add)))
`;
  test("stack machine reconstructs expressions; export is T1", () => {
    const r = translate(ADD, "wat", "python");
    expect(r.code).toContain("def add(a: int, b: int) -> int:");
    expect(r.code).toContain("return (a + b)");
    expect(constructs(r)).toContain("wat/export");
  });

  test("block/loop/br_if structures; emit folds back, hash stable", () => {
    const src = `(module (func $sum (param $n i32) (result i32)
      (local $i i32) (local $total i32)
      (block $exit
        (loop $top
          (br_if $exit (i32.gt_s (local.get $i) (local.get $n)))
          (local.set $total (i32.add (local.get $total) (local.get $i)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $top)))
      (local.get $total)))`;
    const r = translate(src, "wat", "python");
    expect(r.code).toContain("while True:");
    expect(r.code).toContain("if (i > n):");
    const lap1 = translate(ADD, "wat", "wat");
    expect(lap1.code).toContain("(i32.add (local.get $a) (local.get $b))");
    const lap2 = translate(lap1.code, "wat", "wat");
    expect(lap2.irHash).toBe(lap1.irHash);
  });

  test("linear memory bridges to memory[addr] index/assign (T1)", () => {
    const r = translate(`(module (memory 1) (func $f (param $a i32) (result i32)
      (i32.load (local.get $a))))`, "wat", "python");
    expect(r.code).toContain("memory[a]");
    expect(constructs(r)).toContain("wat/memory-index");
    expect(constructs(r)).toContain("wat/linear-memory");
    const back = translate(r.ir ? `(module (memory (export "memory") 1)
      (func $f (export "f") (param $a i32) (result i32) (i32.load (local.get $a))))` : "",
      "wat", "wat");
    expect(back.code).toContain("(memory (export \"memory\") 1)");
    expect(back.code).toContain("(i32.load (local.get $a))");
  });
});

describe("shaders + GPU C", () => {
  test("GLSL: layout/uniform/vec are T1, fn/struct/const lift", () => {
    const r = translate(`#version 450
layout(location = 0) in vec3 pos;
uniform mat4 mvp;
const float SCALE = 2.0;
struct Light { vec3 color; float intensity; };
float add(float a, float b) { return a + b; }
void main() { float x = add(pos.x, SCALE); }
`, "glsl", "python");
    expect(r.code).toContain("def add(a: float, b: float) -> float:");
    expect(r.code).toContain("class Light:");
    expect(constructs(r)).toContain("glsl/preprocessor");
    expect(constructs(r)).toContain("glsl/qualifiers");
    expect(constructs(r)).toContain("glsl/vector-type");
  });

  test("GLSL texture sample + discard refuse T2", () => {
    refusedWith(`uniform sampler2D tex;
void main() { vec4 c = texture(tex, vec2(0.0)); }`, "glsl", "hlsl", "glsl/texture-sample");
    refusedWith(`void main() { discard; }`, "glsl", "wgsl", "glsl/discard");
  });

  test("HLSL: cbuffer -> struct T1, semantics dropped T1", () => {
    const r = translate(`cbuffer Params { float scale; };
float4 main(float4 pos : SV_Position) : SV_Target { return pos * scale; }
`, "hlsl", "glsl");
    expect(r.code).toContain("struct Params");
    expect(constructs(r)).toContain("hlsl/cbuffer");
    expect(constructs(r)).toContain("hlsl/semantic");
  });

  test("WGSL: attributes/address spaces T1, texture T2", () => {
    const r = translate(`@group(0) @binding(0) var<uniform> scale: f32;
fn add(a: f32, b: f32) -> f32 { return a + b; }
@compute @workgroup_size(64) fn main() { var x = add(1.0, scale); }
`, "wgsl", "python");
    expect(r.code).toContain("def add(a: float, b: float) -> float:");
    expect(constructs(r)).toContain("wgsl/attribute");
    expect(constructs(r)).toContain("wgsl/address-space");
    refusedWith(`@group(0) @binding(0) var tex: texture_2d<f32>;
fn main() { }`, "wgsl", "glsl", "wgsl/texture");
  });

  test("CUDA: kernel + threadIdx T1, syncthreads/launch refuse T2", () => {
    const r = translate(`__global__ void add(const float* a, float* b, int n) {
  int i = threadIdx.x;
  if (i < n) { b[i] = a[i] * 2.0; }
}`, "cuda", "opencl");
    expect(r.code).toContain("b[i] = (a[i] * 2.0);");
    expect(constructs(r)).toContain("cuda/thread-index");
    expect(constructs(r)).toContain("cuda/pointer-type");
    refusedWith(`__global__ void k(float* a) { __syncthreads(); }`,
      "cuda", "opencl", "cuda/syncthreads");
    refusedWith(`__global__ void k(float* a) { }
void host(float* a) { k<<<1, 64>>>(a); }`, "cuda", "python", "cuda/launch-config");
  });

  test("OpenCL + Metal: address spaces T1, barrier T2", () => {
    const cl = translate(`__kernel void add(__global const float* a, __global float* b) {
  int i = get_global_id(0);
  b[i] = a[i] + 1.0;
}`, "opencl", "cuda");
    expect(constructs(cl)).toContain("opencl/work-item-id");
    refusedWith(`__kernel void k(__global float* a) { barrier(2); }`,
      "opencl", "cuda", "opencl/barrier");
    const mtl = translate(`#include <metal_stdlib>
using namespace metal;
kernel void add(device const float* a [[buffer(0)]], device float* b [[buffer(1)]],
                uint id [[thread_position_in_grid]]) {
  b[id] = a[id] + 1.0;
}`, "metal", "python");
    expect(mtl.code).toContain("b[id] = (a[id] + 1.0)");
    expect(constructs(mtl)).toContain("metal/attribute");
  });

  test("cross-shader: GLSL fn -> WGSL/HLSL keeps body, width T1", () => {
    const src = `float clamp01(float x) {
  if (x < 0.0) { return 0.0; }
  if (x > 1.0) { return 1.0; }
  return x;
}`;
    const w = translate(src, "glsl", "wgsl");
    expect(w.code).toContain("fn clamp01(x: f32) -> f32");
    expect(constructs(w)).toContain("wgsl/int-width");
    const h = translate(src, "glsl", "hlsl");
    expect(h.code).toContain("float clamp01(float x)");
  });
});

describe("chain languages", () => {
  test("Solidity: contract flattened T1, mapping T1, emit wraps contract", () => {
    const src = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
contract Counter {
  uint256 public total;
  mapping(address => uint256) public balances;
  function add(uint256 a, uint256 b) public pure returns (uint256) { return a + b; }
}`;
    const r = translate(src, "solidity", "python");
    expect(r.code).toContain("def add(a: int, b: int) -> int:");
    expect(constructs(r)).toContain("solidity/contract");
    expect(constructs(r)).toContain("solidity/mapping");
    const back = translate(src, "sol", "solidity");
    expect(back.code).toContain("contract Slop {");
    expect(back.code).toContain("function add(uint256 a, uint256 b) public returns (uint256)");
    const lap2 = translate(back.code, "solidity", "solidity");
    expect(lap2.irHash).toBe(back.irHash);
  });

  test("Solidity chain context refuses T2", () => {
    refusedWith(`contract C {
  function f() public view returns (address) { return msg.sender; }
}`, "solidity", "move", "solidity/msg-context");
    refusedWith(`contract C {
  function f(address to) public { payable(to).transfer(1); }
}`, "solidity", "python", "solidity/external-call");
  });

  test("Move: module/abilities T1, abort + global storage T2", () => {
    const r = translate(`module 0x1::counter {
  struct Coin has key { value: u64 }
  public fun add(a: u64, b: u64): u64 { a + b }
}`, "move", "cairo");
    expect(r.code).toContain("fn add(a: u64, b: u64) -> u64");
    expect(constructs(r)).toContain("move/abilities");
    refusedWith(`module 0x1::m {
  public fun f(x: u64): u64 { if (x == 0) { abort 1 }; x }
}`, "move", "cairo", "move/abort");
  });

  test("Cairo: struct/fn/for-range/tail-expr lift, panic T2", () => {
    const r = translate(`#[derive(Drop)]
struct Point { x: u64, y: u64 }
fn sum_to(n: u64) -> u64 {
  let mut total = 0;
  for i in 0..n { total += i; }
  total
}`, "cairo", "python");
    expect(r.code).toContain("class Point:");
    expect(r.code).toContain("for i in range(0, n):");
    expect(r.code).toContain("return total");
    refusedWith(`fn f(x: u64) -> u64 { panic!("no") }`, "cairo", "move", "cairo/panic");
  });

  test("float into Move/Cairo/Solidity refuses T2 (no float type)", () => {
    refusedWith(`def f(x: float) -> float:\n    return x * 1.5\n`, "python", "move", "move/float");
    refusedWith(`def f(x: float) -> float:\n    return x * 1.5\n`, "python", "cairo", "cairo/float");
  });
});

describe("HDL", () => {
  test("Verilog module -> fn, always_comb + width T1, emit module", () => {
    const src = `module add(input logic signed [7:0] a, input logic signed [7:0] b,
                output logic signed [7:0] y);
  always_comb begin
    y = a + b;
  end
endmodule`;
    const r = translate(src, "verilog", "python");
    expect(r.code).toContain("def add(a: int, b: int) -> int:");
    expect(r.code).toContain("y = (a + b)");
    expect(constructs(r)).toContain("verilog/module-as-fn");
    expect(constructs(r)).toContain("verilog/width");
    const back = translate(src, "sv", "verilog");
    expect(back.code).toContain("module add(input logic signed [63:0] a");
    expect(back.code).toContain("output logic signed [63:0] y");
    const lap2 = translate(back.code, "verilog", "verilog");
    expect(lap2.irHash).toBe(back.irHash);
  });

  test("Verilog clocked counter + case; delay/instantiation refuse T2", () => {
    const r = translate(`module counter(input logic clk, input logic rst,
                                     output logic [7:0] count);
  always_ff @(posedge clk) begin
    if (rst) begin
      count <= 8'd0;
    end else begin
      count <= count + 8'd1;
    end
  end
endmodule`, "verilog", "python");
    expect(r.code).toContain("count = (count + 1)");
    expect(constructs(r)).toContain("verilog/clocking");
    expect(constructs(r)).toContain("verilog/nonblocking");
    refusedWith(`module m(output logic y);
  initial begin #10 y = 1; end
endmodule`, "verilog", "vhdl", "verilog/delay");
    refusedWith(`module top(input logic clk, output logic y);
  sub u1 (.clk(clk), .y(y));
endmodule`, "verilog", "python", "verilog/instantiation");
  });

  test("VHDL entity/architecture -> fn; process + rising_edge T1", () => {
    const src = `library ieee;
use ieee.std_logic_1164.all;
entity counter is
  port (clk : in std_logic; rst : in std_logic; count : out integer);
end entity counter;
architecture rtl of counter is
  signal c : integer := 0;
begin
  process(clk)
  begin
    if rising_edge(clk) then
      if rst = '1' then
        c <= 0;
      else
        c <= c + 1;
      end if;
    end if;
  end process;
  count <= c;
end architecture rtl;`;
    const r = translate(src, "vhdl", "python");
    expect(r.code).toContain("def counter(clk: bool, rst: bool) -> int:");
    expect(r.code).toContain("c = (c + 1)");
    expect(constructs(r)).toContain("vhdl/clocking");
    expect(constructs(r)).toContain("vhdl/std-logic");
    const back = translate(src, "vhd", "vhdl");
    expect(back.code).toContain("entity counter is");
    expect(back.code).toContain("process(all)");
    const lap2 = translate(back.code, "vhdl", "vhdl");
    const lap3 = translate(lap2.code, "vhdl", "vhdl");
    expect(lap3.irHash).toBe(lap2.irHash);
  });

  test("VHDL wait refuses T2; multi-output module refuses T2", () => {
    refusedWith(`entity m is port (y : out integer); end entity m;
architecture rtl of m is
begin
  process
  begin
    wait for 10 ns;
    y <= 1;
  end process;
end architecture rtl;`, "vhdl", "verilog", "vhdl/timing-assert");
    refusedWith(`module m(input logic a, output logic y, output logic z);
  always_comb begin y = a; z = a; end
endmodule`, "verilog", "python", "verilog/multi-output");
  });

  test("Chisel Module/Bundle/Reg/when lift; emit Module; RegNext T1 delay", () => {
    const src = `import chisel3._
class Counter extends Module {
  val io = IO(new Bundle {
    val en = Input(Bool())
    val count = Output(UInt(8.W))
  })
  val reg = RegInit(0.U(8.W))
  when (io.en) {
    reg := reg + 1.U
  }
  io.count := reg
}`;
    const r = translate(src, "chisel", "python");
    expect(r.code).toContain("def Counter(en: bool) -> int:");
    expect(r.code).toContain("reg = (reg + 1)");
    expect(constructs(r)).toContain("chisel/register");
    expect(constructs(r)).toContain("chisel/when");
    expect(constructs(r)).toContain("chisel/module-as-fn");
    const back = translate(src, "chisel", "chisel");
    expect(back.code).toContain("class Counter extends Module");
    expect(back.code).toContain("val en = Input(Bool())");
    const lap2 = translate(back.code, "chisel", "chisel");
    expect(lap2.irHash).toBe(back.irHash);
    const rn = translate(`import chisel3._
class M extends Module {
  val io = IO(new Bundle { val a = Input(UInt(8.W)); val y = Output(UInt(8.W)) })
  io.y := RegNext(io.a)
}`, "chisel", "python");
    expect(constructs(rn)).toContain("chisel/reg-next");
    expect(rn.report.tier).not.toBe("T2");
  });

  test("cross-HDL: Verilog adder -> VHDL + Chisel", () => {
    const src = `module add(input logic [7:0] a, input logic [7:0] b, output logic [7:0] y);
  always_comb begin y = a + b; end
endmodule`;
    const v = translate(src, "verilog", "vhdl");
    expect(v.code).toContain("entity add is");
    expect(v.code).toContain("y <= (a + b);");
    const c = translate(src, "verilog", "chisel");
    expect(c.code).toContain("class add extends Module");
    expect(c.code).toContain("io.y := (io.a + io.b)");
  });
});

describe("emit capability honesty", () => {
  test("string/null/lambda into hardware targets refuse T2", () => {
    refusedWith(`def f() -> str:\n    return "hi"\n`, "python", "glsl", "glsl/string");
    refusedWith(`f = lambda x: x + 1\n`, "python", "wat", "wat/lambda");
  });

  test("width is always reported when int/float cross into hardware", () => {
    const r = translate(`def add(a: int, b: int) -> int:\n    return a + b\n`,
      "python", "verilog");
    expect(constructs(r)).toContain("verilog/int-width");
    expect(r.report.tier).toBe("T1");
  });

  test("allowLossy emits native blocks verbatim, still reported", () => {
    const r = translate(`void main() { discard; }`, "glsl", "glsl", { allowLossy: true });
    expect(r.code).toContain("discard;");
    expect(r.report.tier).toBe("T2");
    expect(r.report.refused).toBe(false);
  });
});

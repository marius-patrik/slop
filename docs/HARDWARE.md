# Hardware languages in slop

15 presets in `src/langs/hardware.ts`, registered by one line in
`src/langs/index.ts`. Same contract as every preset: lift → IR → emit,
T0 exact / T1 bridged-and-reported / T2 refused, loss report never silent.
Hardware is where that contract earns its keep: the IR has no width, no
registers, no address spaces, no clock, no chain — so almost everything
hardware-specific is an explicit T1 or T2 entry, by design.

## The presets

| Preset | id | Resolve by | Front-end |
|---|---|---|---|
| x86-64 ASM (Intel syntax) | `lang/x86_64` | `x86`, `asm` | ASM structuring lifter |
| ARM64 ASM (GNU) | `lang/arm64` | `arm64`, `aarch64` | ASM structuring lifter |
| WebAssembly text | `lang/wat` | `wat`, `webassembly` | s-expr stack reconstruction |
| GLSL | `lang/glsl` | `glsl`, `vert`, `frag`, `comp` | C-family |
| HLSL | `lang/hlsl` | `hlsl` | C-family |
| WGSL | `lang/wgsl` | `wgsl` | Rust-family |
| CUDA | `lang/cuda` | `cu`, `cuh` | C-family |
| OpenCL C | `lang/opencl` | `cl` | C-family |
| Metal | `lang/metal` | `metal` | C-family |
| Solidity | `lang/solidity` | `sol` | C-family |
| Move | `lang/move` | `move` | Rust-family |
| Cairo | `lang/cairo` | `cairo` | Rust-family |
| Verilog / SystemVerilog | `lang/verilog` | `v`, `sv` | HDL (Pratt) |
| VHDL | `lang/vhdl` | `vhd`, `vhdl` | HDL (Pratt) |
| Chisel | `lang/chisel` | `chisel` | HDL (Pratt) |

Chisel note: Chisel is a Scala-embedded DSL and its files are `.scala`.
That extension stays registered to the Scala preset — resolve Chisel by
name. This preset lifts the Chisel hardware subset (Module/Bundle/Reg/
Wire/when/switch/Mux); general Scala belongs to the Scala preset and is
reported as `chisel/parse` T2 here rather than silently mis-lifted.

## IR subset (all 15)

`fn` / `struct` / `const` (+ `enum`/`alias`/`import` where the target has
an equivalent), arithmetic/bitwise/comparison, `if`/`while`/for-range/
C-for, calls, member/index. Everything outside that is T1/T2 below.

## What is T1 (bridged, reported) vs T2 (refused)

### Everywhere

- **Width** — IR `int`/`float` carry no width. Every hardware emit picks
  one (i32/f32 shaders, uint256 Solidity, u64 Move/Cairo, `[63:0]`
  Verilog, 64-bit registers) and reports `<lang>/int-width`. Lifting a
  sized type (`uint8`, `i64`, `[7:0]`, `UInt(8.W)`, `felt252`) reports it
  too. There is no T0 hardware translation involving numbers; that is
  honest, not a bug.
- **No null / no string** — the semantics enum has no "absent" value, so
  shader/HDL presets declare the nearest (`null`/`bytes`) and T2 any
  actual null/string/lambda/await in the IR on emit
  (`<lang>/string`, `<lang>/null`, `<lang>/lambda`). Float into
  Move/Cairo/Solidity/Chisel is T2 (`<lang>/float`) — those targets have
  no floating point in the subset.
- **Mutable globals / storage** lift as `const` with
  `<lang>/mutable-global`; writes and storage layout are not modelled.
- **Entry points** are not synthesized: top-level statements become
  `main`/`_main` with `<lang>/entry-point`; shader stage, kernel launch
  geometry, and dispatch dimensions are T1-dropped attributes, never
  invented.

### ASM (x86-64 / ARM64)

Lift: registers and stack slots become IR variables (`slot8`, …);
parameters are inferred from argument registers read-before-written
(`x86_64/abi`, heuristic arity); `cmp`+`jcc` patterns structure back into
`if`/`while` (including a cond-evaluation prelude, substituted into the
loop condition); push/pop become `__stackN` temporaries; calls take
arguments from argument registers written so far. Sub-64-bit registers,
unsigned conditions, `lea` arithmetic, sign/zero extension are T1.

Emit: System V / AAPCS64 frame, parameters copied to stack slots,
register-named locals stay in their (caller-saved) register, expression
evaluation in `rax`/`x0` with the accumulator preserved around
condition/assignment evaluation, comparisons branch directly.

Deepen: x86 `bswap`/`rol`/`ror`/`xchg` and ARM64 `csinc`/`csneg`/
`csinv` (conditional select with increment/negate/invert false arm),
`ror`/`rev`/`clz`/`rbit`, `ubfx`/`sbfx`/`bfi`/`bfxil` lift T1 named.
RISC-V asm, LLVM IR, MLIR: docs/FORMAL-HW-CHAIN.md.

T2: syscalls/traps (`x86_64/trap`, `arm64/trap`), memory operands through
pointers (`*/memory-operand`), `idiv`/`div` register pairs, SIMD/float
instructions, indirect jumps/calls, unstructured `goto`, data directives.
Internal labels must be jump targets (`.L1`, `loop:` both work — a label
nobody jumps to starts a new function).

### WAT

Lift: flat and folded instructions, value-stack → expression
reconstruction, `block`/`loop`/`if` + `br`/`br_if` → `while(true)` with
break/continue (or a plain `if`), globals, host imports, exports (T1,
export names not in IR). Pure named operations (`select`, conversions,
`clz`, `sqrt`, …) bridge to calls T1; unsigned ops bridge to signed T1;
`div_s`/`rem_s` trap-on-zero is T1.

Emit: folded expressions, `block`/`loop`/`br_if` loops, unknown callees
become `"slop"` host imports (T1).

Linear memory bridges T1: `(memory …)` → IR `memory: array<int> = []`
(`wat/linear-memory`), `i32.load`/`i32.store` (all widths) →
`memory[addr]` / `memory[addr] = v` (`wat/memory-index`), and back;
byte addressing, access width, sign extension and page limits are not
modelled. `memory.size`/`memory.grow` bridge to calls T1.

T2: atomics, SIMD `v128`, tables/elem/data/start sections,
`call_indirect`, `unreachable`, struct (needs Wasm GC or a memory
layout — not synthesized).

### Shaders / GPU (GLSL, HLSL, WGSL, CUDA, OpenCL, Metal)

T1: address spaces and qualifiers (`uniform`, `__global__`, `device`,
`var<uniform>`, …), `layout(...)`/`[[buffer(0)]]`/`@group`/`@binding`
bindings, HLSL semantics (`: SV_Position`) and `cbuffer`→struct, vector
types (`vec3`, `float4`) as named types, swizzles as member access,
thread/block/work-item indices as names/calls (`threadIdx.x`,
`get_global_id(0)`), pointer *types* as pointee types, C casts, ternary
as `select(a, b, cond)`.

T2: texture/sampler objects and sampling, barriers/sync
(`__syncthreads`, `barrier`, `workgroupBarrier`, …), atomics/interlocked,
fragment `discard` and derivatives, CUDA `<<<grid, block>>>` launch and
runtime calls, pointer dereference/address-of (aliasing has no IR
equivalent — indexing `a[i]` lifts fine), `switch` (fallthrough).

### Chain (Solidity, Move, Cairo; Vyper/Fe/Noir/Cadence in docs/FORMAL-HW-CHAIN.md)

T1: contract/module flattening, `mapping` as IR map, visibility/entry/
abilities/`acquires`, `require`/`assert` as calls (rollback not
modelled), `block.*` context, signer/chain-context calls, Move
`move`/`copy`/references as values, Cairo attributes and tail
expressions. Solidity emit wraps in `contract Slop` with SPDX + pragma;
Move emit wraps in `module slop::slop` and synthesizes `copy, drop`
abilities (reported); Cairo emit synthesizes `#[derive(Drop)]`.

T2: `msg.sender`/`msg.value`, `tx.*`, value transfer and external calls
(`.transfer`, `.call`, …), `selfdestruct`, events/`emit`, `revert`,
inline Yul assembly, interfaces, Move `abort` and global-storage access
(`borrow_global`, `move_to`, …), Cairo `panic!`, `match`/`impl`/`trait`
in Cairo, `switch`/`match` generally. Named scans also cover Solidity
`receive`/`fallback`, `gasleft`, `create` (T2) and `payable`/`immutable`/
user-defined value types/crypto builtins/`abi.encode`/`virtual`+`override`/
`unchecked` (T1); Move `spec`, event emit, framework accounts (T2) and
`entry`/`friend`/`acquires`/vector ops (T1); Cairo storage/syscalls/
impl-trait/match (T2) and entry points/hash builtins (T1).

### HDL (Verilog, VHDL, Chisel)

Modules/entities/Modules lift as functions: inputs are parameters, the
single output is the return value. **More than one output is T2**
(`*/multi-output`) — the IR returns one value and pretending otherwise
would be silent loss. Emit is combinational only (`always_comb`,
`process(all)`, plain Chisel `Module`) and says so
(`*/combinational`); clocking is never synthesized. A trailing
`return <name>` where `<name>` is a body local names the output port
after that local.

T1: clocking (`always_ff @(posedge clk)`, `rising_edge`, `Reg`/`RegInit`
→ variable; Chisel `RegNext(x)`/`WireDefault(x, …)` → `x`,
`chisel/reg-next`/`chisel/wire-default`, one-cycle delay/init/default
not in IR; `ShiftRegister`/`Pipe`, arbiters and `MuxCase` are named T2), nonblocking `<=` / signal assignment (delta cycles not
modelled), `case`/`switch` → if/else chain, bit/part-select, sized
literals (`8'hFF`, `2'b00`, `16#FF#`), `std_logic` (9-valued) as bool,
generics/parameters as constants, Chisel `when`/`elsewhen`/`otherwise`,
`Mux`→`select`, `Cat`/`##`/`&` concatenation as `cat(...)`, widening
`+&`/`-&`, elaboration-time `for` generate loops.

T2: `#delay` and `wait`, submodule/component/`Module(...)`
instantiation, generate blocks, `casex`/`casez`, replication `{n{x}}`,
X/Z literals, VHDL aggregates and `'event`, Chisel `Mem`/
`Queue`/handshake interfaces, `DontCare`, `printf`, `while`/`break`/
`continue` on Chisel emit (host-only constructs), float on Chisel emit.

Known HDL lift limits: a Verilog `case` arm is a single statement
(`begin…end` counts as one); VHDL process declarative parts and
architecture declarations are supported, configurations are not; Chisel
`IO(new MyBundle)` ports are not resolved (T1, params unknown).

## Round-trips

Same-language lift→emit→lift is hash-stable for the subset above.
ASM loops and VHDL take one normalization lap first (preserve push/pop
temporaries and the output-port rename become explicit), then are
stable in both IR hash and emitted code. `tests/hardware.test.ts`
asserts this per family.

## Examples

```sh
bun src/cli.ts translate --from glsl --to wgsl shader.glsl
bun src/cli.ts translate --from verilog --to chisel adder.sv
bun src/cli.ts translate --from python --to x86 add.py --report
```

Anything T2 refuses with the construct named in the report;
`--allow-lossy` emits native blocks verbatim where the target is the
same language, still reported.

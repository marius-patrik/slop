# Formal / hardware / chain presets (MEGACOOK track H)

17 presets added 2026-12-28: formal 7 (`src/langs/formal.ts`),
hardware/IR 6 (`src/langs/hardware2.ts`), chain 4 (`src/langs/chain2.ts`),
sharing `src/langs/megacook-shared.ts`. Same contract as everywhere:
computational/definitional subset lifts to IR, T1 bridges reported,
proof/chain-context/clocking constructs refuse T2 **by name**, never
silent. Taxonomy: 422 → 425 formats (14 registered entries flipped to
implemented, 3 new: SMT-LIB, Frama-C, RISC-V); presets 93 → 110
(108 hand + Kotlin/Swift spec); registered-but-unimplemented 329 → 315.

Honest limit: emitted code is subset-shaped and IR-round-trip tested
only. No Lean/Coq/TLA+/Alloy/Z3/K/Why3/SPARK/Frama-C/SpinalHDL/
Amaranth/Bluespec/RISC-V/LLVM/MLIR/Vyper/Fe/Noir/Cadence toolchain
verified it in tests.

## Formal

| preset | subset | T1 bridges | T2 named |
|---|---|---|---|
| TLA+ / PlusCal (`lang/tla`, `.tla`) | record types, string-set enums, constants/operators, IF/CASE/LET, set/tuple/record literals, PlusCal variables/while/if/print | set→array, record→map, tuple→array, `a..b`→range, `f[x]`→call, implication→`!a \|\| b`, PlusCal labels dropped | theorem/lemma, ASSUME/AXIOM, INSTANCE, TLAPS BY, quantifiers, temporal `[]`/`<>`/`~>`/WF/SF, CHOOSE, EXCEPT, UNCHANGED, primed vars, CONSTANT/VARIABLE, PlusCal either/await/with/process |
| Alloy (`lang/alloy`, `.als`) | sig→struct, enum, fun, pred→bool fn, multiplicities, relation→map, `#s`→len | module dropped, pred, one/some dropped, implication | fact, assert, check/run, abstract sig, quantifiers, transitive closure |
| SMT-LIB / Z3 (`lang/smtlib`, `.smt2`) | define-fun/const, declare-datatype (enum/struct forms), arith/bool, ite→select, array select→index | set-logic dropped, BitVec width, store preserved, let→lambda app | declare-const/fun (uninterpreted), declare-sort, assert, check-sat/get-model/push/pop, recursive defs, quantifiers, datatype match |
| K Framework (`lang/k-framework`, `.k`) | `[function]` syntax + matching rule → fn, enum productions, constructor→struct (f0..), `+Int` etc., `#if`→select | module dropped, synthesized field names, variable case | grammar syntax, general rewrite rules, configuration/cells, contexts, claims, requires/ensures |
| Why3 (`lang/why3`, `.why`/`.mlw`) | record/variant types, alias, let const/fn, logic function, let-in/if, imperative while/for/assign | module/theory dropped, ref/deref, logic-as-computational | lemma/goal/axiom, predicate, ghost, val, exception, requires/ensures/variant/reads/writes, invariants, payload variants |
| SPARK (`lang/spark`, `.spark`; `.ads`/`.adb` shared with Ada) | package flatten, record/enum/subtype, const, function/procedure spec+body, if/while/for/exit | SPARK_Mode, package, param modes, Natural/Positive bounds, emit has no contract (`spark/no-contract`) | Pre/Post/Global/Depends/Contract_Cases/Type_Invariant, Ghost, loop invariant/variant, assert/assume, subtype ranges, spec-only subprograms |
| Frama-C / ACSL (`lang/frama-c`, `.frama-c`; not `.c`) | C struct/enum/typedef/fn/globals, printf→print | preprocessor dropped, pointer deref/addr-of, casts, mutable globals, emit no ACSL (`frama-c/no-acsl`) | ACSL per clause: requires/ensures/assigns/behavior/loop invariant/assigns/variant/assert/ghost/lemma/axiomatic/predicate/terminates/decreases + logic terms, prototypes |

Proof deepen (`docs/PROOF.md`): Lean/Coq/Agda/Idris/Isabelle/F*/Dafny
theorems now name each tactic used (`lean/tactic-omega`,
`coq/tactic-induction`, `isabelle/tactic-sledgehammer`, …) — still T2,
proofs are not translated. Literal/wildcard `match`/`case` lowers to
if-chains; constructor patterns/guards stay T2.

## Hardware / IR

| preset | subset | T1 bridges | T2 named |
|---|---|---|---|
| SpinalHDL (`lang/spinalhdl`; not `.scala`) | Bundle→struct, SpinalEnum, Component io in/out→params/return, when/elsewhen/otherwise, switch/is, Reg/RegNext/Wire, Mux↔select, `===`/`=/=`, `##`→cat | component-as-fn, clocking, connect `:=`, io ports, width | Stream/Flow/Fifo handshake, BlackBox, Analog, Mem, inout, multi-output |
| Amaranth (`lang/amaranth`; not `.py`) | Elaboratable signals→params/output, comb/sync eq, m.If/Elif/Else, m.Switch/m.Case→if-chain, Mux↔select, Struct/enum classes | elaboratable-as-fn, comb/sync, signal width, switch priority | Memory/FIFO, Assert/Assume/Cover, multi-output, bit-pattern Case |
| Bluespec (`lang/bluespec`, `.bsv`) | typedef struct/enum/alias, interface+module methods, functions, Reg/Wire state, rules→void fns, `$display`→print | package dropped, rule atomicity/scheduling, guards→if, width, nonblocking `<=` | FIFO/BRAM/RegFile, `$finish`, typeclass/instance, provisos, interface-only methods |
| RISC-V asm (`lang/riscv`; not `.s`) | labels, ABI regs, integer arith/logic/shift/div, branches, j/jal/call/ret, stack slots, while/if structuring, emit with direct operands | ABI param inference, registers→vars, unsigned ops, x-reg names, caller-saved calls | memory operands via pointers, ecall/ebreak, CSR, float/SIMD, atomics, fences, auipc, indirect jump/call, data directives |
| LLVM IR (`lang/llvm-ir`, `.ll`) | define/SSA arith/icmp/select/call, struct types, globals, straight-line + if-phi + while-phi CFG | width, pointer load/store→name/assign, alloca→local, conversions, attributes/header dropped, intrinsics preserved | undef/poison, invoke/landingpad, gep/atomics, other CFG shapes, declare, strings |
| MLIR (`lang/mlir`, `.mlir`) | func.func, arith ops/cmpi/constant, scf.if/for/while, func.call, memref alloca/load/store scalar slot | width, index, conversions, const-as-fun, llvm dialect preserved | affine, gpu, tensor ops/types, indexed memref load/store, unknown dialect ops |

Hardware deepen (`docs/HARDWARE.md`): WAT linear memory bridges to
`memory[addr]` T1; Chisel `RegNext`/`WireDefault` bridge T1, pipeline/
arbiter/MuxCase named T2; x86 `bswap`/`rol`/`ror`/`xchg`, ARM64
`csinc`/`csneg`/`csinv`/`ror`/`rev`/`clz`/`rbit`/bitfield ops lift T1.

Known normalization: LLVM while/phi lift→emit→lift stabilizes after
one lap (phi assign order); asserted in tests, not hidden.

## Chain

| preset | subset | T1 bridges | T2 named |
|---|---|---|---|
| Vyper (`lang/vyper`, `.vy`) | struct/enum, `constant(...)`, defs with decorators, if/elif/while/for-range, locals | decorators (visibility/ABI), storage var→const, self.* storage access, sized types, address | msg/block/tx context, send/raw_call/create, selfdestruct, log/event, interface, assert (rollback) |
| Fe (`lang/fe`, `.fe`) | contract flatten, struct/enum/const, pub fn, tail return, for-range | contract/ABI, storage field→const, self.* access, address | emit/event, msg/block context, revert |
| Noir (`lang/noir`, `.nr`) | struct, global const, alias, fn, let mut, if, for `0..n`/`0..=n`, tail return | Field→int (mod-p wrap not in IR), pub input, global, enum→consts on emit | assert (circuit constraint), unconstrained/Brillig, oracle, comptime, while on emit |
| Cadence (`lang/cadence`, `.cdc`) | contract flatten, struct/enum, let const, fun, if/while/for-in | access() modifiers, fixed-point→float, Address, for-range→while on emit | resource (linear), transaction, event/emit, create/destroy, storage/capabilities |

Chain deepen: Solidity/Move/Cairo named scans — see docs/HARDWARE.md.

## Tests

`tests/megacook-proof-hw.test.ts`: 17-preset metadata + taxonomy
counts, per-preset round-trip IR-hash stability (PlusCal included),
LLVM while normalization lap, cross-language (samples→Python,
Python→each new preset, TLA+→Alloy, Noir→Cadence, Vyper→Fe), T2 named
refusals per preset, Amaranth switch lowering, deepen (named tactics,
literal vs constructor match, WAT store, Chisel WireDefault, ARM csinc,
x86 bswap/rol/xchg, Solidity/Move/Cairo scans).

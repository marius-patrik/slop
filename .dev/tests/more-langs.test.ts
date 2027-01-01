// More languages: Odin, Carbon, Jakt, Chapel, Haxe, ActionScript, Apex,
// Noir, Leo, Tact, Cadence, FunC, Mojo, Vyper, CoffeeScript, LiveScript,
// Clarity, Pact, Delphi, ABAP, Standard ML, Tcl, AWK.
// No toolchains for these are assumed present: emitted-code + round-trip
// lift assertions only, NOT toolchain-verified.
import { describe, expect, test } from "bun:test";
import { getPreset, listPresets } from "../../packages/kernel/src/preset";
import { translate, tryTranslate } from "../../packages/kernel/src/translate";
import "../../packages/kernel/src/langs/index";
import {
  abap, actionscript, apex, awk, cadence, carbon, chapel, clarity,
  coffeescript, delphi, func, haxe, jakt, leo, livescript, mojo, noir,
  odin, pact, sml, tact, tcl, vyper,
} from "../../packages/kernel/src/langs/more-langs";

const ALL = [odin, carbon, jakt, chapel, haxe, actionscript, apex, noir, leo,
  tact, cadence, func, mojo, vyper, coffeescript, livescript, clarity, pact,
  delphi, abap, sml, tcl, awk];

const PY = `def add(a: int, b: int) -> int:
    total = a + b
    print(total)
    return total

xs = [1, 2, 3]
s = 0
for x in xs:
    s = s + x
for i in range(0, 3):
    print(i)
print(add(2, 3))
if s > 10:
    print("big")
elif s > 0:
    print("small")
else:
    print("zero")
i = 0
while i < 3:
    i += 1
print(i)
`;

// Native sample per preset: add fn + entry exercising let/if/while/for/print
// (printless contract langs omit print; loop-less langs omit loops).
const NATIVE: Record<string, string> = {
  odin: `package main
import "core:fmt"
add :: proc(a: int, b: int) -> int {
  total := a + b
  return total
}
main :: proc() {
  s := 0
  for i in 0..<3 {
    s += i
  }
  if s > 1 {
    fmt.println(add(s, 2))
  } else {
    fmt.println(0)
  }
}
`,
  carbon: `fn Add(a: i32, b: i32) -> i32 {
  var total: i32 = a + b;
  return total;
}
fn Main() {
  var s: i32 = 0;
  var i: i32 = 0;
  while (i < 3) {
    s = s + i;
    i = i + 1;
  }
  Print(Add(s, 2));
}
`,
  jakt: `function add(a: i64, b: i64) -> i64 {
  let total = a + b
  return total
}
function main() {
  mut s = 0
  for i in 0..3 {
    s += i
  }
  println(add(s, 2))
}
`,
  chapel: `proc add(a: int, b: int): int {
  var total = a + b;
  return total;
}
var s = 0;
for i in 0..<3 {
  s += i;
}
writeln(add(s, 2));
`,
  haxe: `class Main {
  static function add(a: Int, b: Int): Int {
    var total = a + b;
    return total;
  }
  static function main() {
    var s = 0;
    for (i in 0...3) {
      s += i;
    }
    trace(add(s, 2));
  }
}
`,
  actionscript: `package {
  public class Main {
    public function add(a: int, b: int): int {
      var total: int = a + b;
      return total;
    }
    public function main(): void {
      var s: int = 0;
      for (var i: int = 0; i < 3; i++) {
        s += i;
      }
      trace(add(s, 2));
    }
  }
}
`,
  apex: `public class Main {
  public static Integer add(Integer a, Integer b) {
    Integer total = a + b;
    return total;
  }
  public static void main() {
    Integer s = 0;
    for (Integer i = 0; i < 3; i++) {
      s += i;
    }
    System.debug(add(s, 2));
  }
}
`,
  noir: `fn add(a: Field, b: Field) -> Field {
  let total = a + b;
  total
}
fn main(x: Field) {
  let mut s = 0;
  for i in 0..3 {
    s += i;
  }
  println(add(s, x));
}
`,
  leo: `program main.aleo {
  transition add(a: u64, b: u64) -> u64 {
    let total: u64 = a + b;
    return total;
  }
  transition main() {
    let s: u64 = 0;
    console.log(add(s, 2));
  }
}
`,
  tact: `contract Main {
  counter: Int;
  fun add(a: Int, b: Int): Int {
    var total: Int = a + b;
    return total;
  }
  init() {
    self.counter = 0;
    dump(add(1, 2));
  }
}
`,
  cadence: `access(all) fun add(a: Int, b: Int): Int {
  let total = a + b
  return total
}
access(all) fun main() {
  var s = 0
  var i = 0
  while i < 3 {
    s = s + i
    i = i + 1
  }
  log(add(s, 2))
}
`,
  func: `int add(int a, int b) {
  int total = a + b;
  return total;
}
() recv_internal() impure {
  int s = 0;
  repeat (3) {
    s += 1;
  }
}
`,
  mojo: `def add(a: Int, b: Int) -> Int:
    var total = a + b
    return total

def main():
    var s = 0
    for i in range(0, 3):
        s += i
    print(add(s, 2))
`,
  vyper: `@external
@pure
def add(a: uint256, b: uint256) -> uint256:
    total: uint256 = a + b
    return total

@external
def __init__():
    s: uint256 = 0
    for i in range(0, 3):
        s += i
`,
  coffeescript: `add = (a, b) ->
  total = a + b
  return total
s = 0
for i in [0...3]
  s += i
console.log(add(s, 2))
`,
  livescript: `add = (a, b) ->
  total = a + b
  return total
s = 0
for i in [0...3]
  s += i
console.log(add(s, 2))
`,
  clarity: `(define-constant limit u10)
(define-public (add (a int) (b int))
  (let ((total (+ a b)))
    (print total)
    (ok total)))
(print (add 2 3))
`,
  pact: `(defconst limit 10)
(defun add (a b)
  (let ((total (+ a b)))
    total))
(add 2 3)
`,
  delphi: `program Main;
function Add(a: Integer; b: Integer): Integer;
var
  total: Integer;
begin
  total := a + b;
  Result := total;
end;
var
  s: Integer;
  i: Integer;
begin
  s := 0;
  for i := 0 to 2 do
    s := s + i;
  WriteLn(Add(s, 2));
end.
`,
  abap: `REPORT main.
FORM add USING a b.
  DATA total TYPE i.
  total = a + b.
  WRITE total.
ENDFORM.
DATA s TYPE i VALUE 0.
DATA i TYPE i VALUE 0.
WHILE i < 3.
  s = s + i.
  i = i + 1.
ENDWHILE.
WRITE s.
`,
  sml: `fun add (a : int) (b : int) : int =
  let val total = a + b in total end
val s = add 2 3
val _ = print (Int.toString s)
`,
  tcl: `proc add {a b} {
  set total [expr {$a + $b}]
  return $total
}
set s 0
for {set i 0} {$i < 3} {incr i} {
  set s [expr {$s + $i}]
}
puts [add $s 2]
`,
  awk: `function add(a, b) {
  total = a + b
  return total
}
BEGIN {
  s = 0
  for (i = 0; i < 3; i++) {
    s += i
  }
  print add(s, 2)
}
`,
};

describe("more-langs metadata", () => {
  test("23 presets, ids/extensions/semantics declared", () => {
    expect(ALL.length).toBe(23);
    const ids = ALL.map((p) => p.id);
    expect(new Set(ids).size).toBe(23);
    for (const p of ALL) {
      expect(Object.keys(p.semantics).sort()).toEqual(
        ["async", "division", "intOverflow", "memory", "null", "string", "truthiness"]);
      expect(getPreset(p.id).id).toBe(p.id); // cadence/noir/vyper replaced by megacook H chain2
      expect(listPresets().map((x) => x.id)).toContain(p.id);
    }
    expect(odin.extensions).toEqual(["odin"]);
    expect(delphi.extensions).toEqual(["dpr"]); // .pas stays Pascal
    expect(apex.extensions).toEqual(["trigger"]); // .cls stays LaTeX
    expect(sml.id).toBe("lang/sml");
    expect(func.id).toBe("lang/func");
    expect(noir.semantics.intOverflow).toBe("bigint");
    expect(clarity.semantics.null).toBe("option");
    expect(awk.semantics.intOverflow).toBe("float53");
  });
});

describe("native lift -> IR -> python", () => {
  for (const p of ALL) {
    const id = p.id.replace("lang/", "");
    test(`${id}: native sample lifts, add fn present, emits python`, () => {
      const src = NATIVE[id]!;
      const lifted = p.lift(src);
      const fns = lifted.module.decls.filter((d) => d.kind === "fn").map((d) => d.name);
      expect(fns.some((n) => n.toLowerCase() === "add"), `${id} fns=${fns}`).toBe(true);
      const py = getPreset("python").emit(lifted.module);
      expect(py.code.toLowerCase()).toContain("def add");
    });
  }
});

describe("python -> each -> relift", () => {
  const lifted = getPreset("python").lift(PY);
  for (const p of ALL) {
    const id = p.id.replace("lang/", "");
    test(`${id}: emit + relift keeps add`, () => {
      const e = p.emit(lifted.module);
      expect(e.code.length).toBeGreaterThan(20);
      const back = p.lift(e.code);
      const fns = back.module.decls.filter((d) => d.kind === "fn").map((d) => d.name);
      expect(fns.some((n) => n.toLowerCase() === "add"), `${id} fns=${fns}`).toBe(true);
    });
  }
  test("printless/loop-less targets refuse honestly, not silently", () => {
    for (const id of ["vyper", "func"]) {
      const r = tryTranslate(PY, "python", id);
      expect("refused" in r && r.refused, id).toBe(true);
      if ("refused" in r)
        expect(r.report.entries.some((e) => e.construct === `${id}/print`)).toBe(true);
    }
    for (const id of ["clarity", "pact", "sml"]) {
      const r = tryTranslate(PY, "python", id);
      expect("refused" in r && r.refused, id).toBe(true);
      if ("refused" in r)
        expect(r.report.entries.some((e) => e.construct === `${id}/loop`)).toBe(true);
    }
  });
  test("cross: odin -> mojo, tcl -> awk, clarity -> pact", () => {
    expect(translate(NATIVE.odin!, "odin", "mojo").code).toContain("def add");
    expect(translate(NATIVE.tcl!, "tcl", "awk").code).toContain("function add");
    expect(translate(NATIVE.clarity!, "clarity", "pact").code).toContain("(defun add");
    expect(translate(NATIVE.delphi!, "delphi", "python").code).toContain("def Add");
  });
});

describe("native-only constructs refuse T2", () => {
  const cases: [string, string, string][] = [
    ["odin", "main :: proc() {\n  defer fmt.println(1)\n}\n", "odin/defer"],
    ["carbon", "interface Drawable {\n  fn Draw(self);\n}\n", "carbon/generics"],
    ["chapel", "coforall loc in Locales {\n  writeln(loc);\n}\n", "chapel/parallel"],
    ["haxe", "class Main {\n  macro function build() {}\n}\n", "haxe/macro"],
    ["apex", "public class M {\n  public static void go() {\n    List<Account> a = [SELECT Id FROM Account];\n  }\n}\n", "apex/soql"],
    ["noir", "fn main(x: Field) {\n  assert(x != 0);\n}\n", "noir/assert"],
    ["leo", "program main.aleo {\n  record Token {\n    owner: address,\n  }\n}\n", "leo/record"],
    ["tact", "contract Main {\n  receive(msg: String) {}\n}\n", "tact/message"],
    ["cadence", "access(all) resource NFT {}\n", "cadence/resource"],
    ["vyper", "@external\ndef go():\n    assert msg.sender == self.owner\n", "vyper/storage-access"],
    ["clarity", "(define-public (go) (stx-transfer? u1 tx-sender 'SP123))\n", "clarity/transfer"],
    ["pact", "(defcap GOV () true)\n", "pact/capability"],
    ["delphi", "program M;\ntype TFoo = class\nend;\nbegin\nend.\n", "delphi/class"],
    ["abap", "REPORT m.\nSELECT * FROM mara INTO TABLE @DATA(t).\n", "abap/select"],
    ["sml", "structure Foo = struct val x = 1 end\n", "sml/module"],
    ["tcl", "proc go {} {\n  upvar 1 x y\n}\n", "tcl/eval"],
    ["awk", "BEGIN { print $1 }\n", "awk/field"],
    ["mojo", "def go(owned x: Int):\n    print(x)\n", "mojo/ownership"],
    ["coffeescript", "class Animal extends Base\n  speak: -> 1\n", "coffeescript/class"],
  ];
  for (const [id, src, construct] of cases) {
    test(`${id} refuses ${construct}`, () => {
      const r = tryTranslate(src, id, "python");
      expect("refused" in r && r.refused, JSON.stringify(r)).toBe(true);
      if ("refused" in r)
        expect(r.report.entries.map((e) => e.construct)).toContain(construct);
    });
  }
});

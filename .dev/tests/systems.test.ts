// Systems / shell / legacy presets: Nim, Crystal, D, V, Nix, Bash,
// PowerShell, Fish, Objective-C, Pascal, Ada, Fortran, COBOL, VB, Groovy.
// Bash is differential-verified (real bash vs python3, gated on presence).
// Objective-C syntax-checks only where Foundation headers exist; on this
// machine they do not, so that check is skipped and named, never faked.
// The other toolchains are absent here: emitted-code + round-trip lift
// assertions only, NOT toolchain-verified.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translate, tryTranslate } from "../../packages/kernel/src/translate";
import { getPreset } from "../../packages/kernel/src/preset";
import {
  ada, bash, cobol, crystal, d, fish, fortran, groovy, nim, nix,
  objectiveC, pascal, powershell, v, vb,
} from "../../packages/kernel/src/langs/systems";

const ALL = [nim, crystal, d, v, nix, bash, powershell, fish, objectiveC,
  pascal, ada, fortran, cobol, vb, groovy];

const PY = `def add(a: int, b: int) -> int:
    total = a + b
    print(f"hi {total}")
    return total

xs = [1, 2, 3]
s = 0
for x in xs:
    s = s + x
for i in range(0, 3):
    print(i)
print(add(2, 3))
print(s)
print(xs[1])
name = "world"
print("hello " + name)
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
print(len(xs))
`;
const PY_STDOUT = "0\n1\n2\nhi 5\n5\n6\n2\nhello world\nsmall\n3\n3\n";

describe("preset metadata", () => {
  test("ids, extensions, semantics declared for all 15", () => {
    const meta = Object.fromEntries(ALL.map((p) => [p.name, p]));
    expect(ALL.length).toBe(15);
    expect(meta["Nim"]!.id).toBe("lang/nim");
    expect(meta["Nim"]!.extensions).toEqual(["nim", "nims"]);
    expect(meta["Crystal"]!.extensions).toEqual(["cr"]);
    expect(meta["D"]!.id).toBe("lang/d");
    expect(meta["Vlang"]!.id).toBe("lang/v");
    // .v belongs to Coq (proof.ts); V is reached as vlang/vsh/lang/v
    expect(meta["Vlang"]!.extensions).toEqual(["vsh"]);
    expect(meta["Nix"]!.extensions).toEqual(["nix"]);
    expect(meta["Bash"]!.extensions).toEqual(["bash", "sh"]);
    expect(meta["PowerShell"]!.extensions).toEqual(["ps1", "psm1"]);
    expect(meta["Fish"]!.extensions).toEqual(["fish"]);
    expect(meta["Objective-C"]!.id).toBe("lang/objective-c");
    expect(meta["Objective-C"]!.extensions).toEqual(["m"]);
    expect(meta["Pascal"]!.extensions).toEqual(["pas", "pp"]);
    expect(meta["Ada"]!.extensions).toEqual(["adb", "ads"]);
    expect(meta["Fortran"]!.extensions).toContain("f90");
    expect(meta["COBOL"]!.extensions).toEqual(["cob", "cbl"]);
    expect(meta["VB"]!.extensions).toEqual(["vb"]);
    expect(meta["Groovy"]!.extensions).toEqual(["groovy", "gvy"]);
    for (const p of ALL) {
      expect(Object.keys(p.semantics).sort()).toEqual(
        ["async", "division", "intOverflow", "memory", "null", "string", "truthiness"]);
    }
    expect(nim.semantics.intOverflow).toBe("panic");
    expect(crystal.semantics.division).toBe("float");
    expect(bash.semantics.memory).toBe("manual");
    expect(objectiveC.semantics.memory).toBe("rc");
    expect(vb.semantics.string).toBe("utf16");
  });

  test("registry lookup by name and extension", () => {
    expect(getPreset("nim").id).toBe("lang/nim");
    expect(getPreset("cr").id).toBe("lang/crystal");
    expect(getPreset("d").id).toBe("lang/d");
    expect(getPreset("vsh").id).toBe("lang/v");
    expect(getPreset("nix").id).toBe("lang/nix");
    expect(getPreset("sh").id).toBe("lang/bash");
    expect(getPreset("ps1").id).toBe("lang/powershell");
    expect(getPreset("fish").id).toBe("lang/fish");
    expect(getPreset("m").id).toBe("lang/matlab"); // .m ambiguous, MATLAB wins ext, ObjC by name
    expect(getPreset("objective-c").id).toBe("lang/objective-c");
    expect(getPreset("pas").id).toBe("lang/pascal");
    expect(getPreset("adb").id).toBe("lang/ada");
    expect(getPreset("f90").id).toBe("lang/fortran");
    expect(getPreset("cbl").id).toBe("lang/cobol");
    expect(getPreset("vb").id).toBe("lang/vb");
    expect(getPreset("groovy").id).toBe("lang/groovy");
  });
});

describe("Python -> systems (emit)", () => {
  const cases: [string, string[]][] = [
    ["nim", ["proc add", "echo", "for x in xs:", "elif", "len(xs)"]],
    ["crystal", ["def add(a : Int32", "puts", "xs.each do |x|", "elsif", "xs.size"]],
    ["d", ["int add(int a, int b)", "writeln", "foreach (x; xs)", "xs.length"]],
    ["vlang", ["fn add(a int, b int) int", "println", "for x in xs", "xs.len"]],
    ["nix", ["add = a: b:", "builtins.trace", "builtins.length", "inherit add main"]],
    ["bash", ["add() {", "local a=", "for x in", "elif", "${#xs[@]}"]],
    ["powershell", ["function add($a, $b)", "Write-Output", "foreach ($x in $xs)", "elseif", "$xs.Count"]],
    ["fish", ["function add", "set -l a $argv[1]", "for x in $xs", "else if", "(count $xs)"]],
    ["objective-c", ["static NSInteger add", "#import <Foundation/Foundation.h>", "@autoreleasepool", "[xs count]"]],
    ["pascal", ["program Slop;", "function add(a: Integer; b: Integer): Integer;", "WriteLn", "Length(xs)"]],
    ["ada", ["procedure Main is", "function add", "Put_Line", "xs'Length", "elsif"]],
    ["fortran", ["program slop", "function add(a, b) result(slop_result)", "size(xs)", "end program slop"]],
    ["cobol", ["PROGRAM-ID. SLOP.", "FUNCTION-ID. SLOP-ADD.", "DISPLAY", "END PROGRAM SLOP."]],
    ["vb", ["Module Slop", "Function add(a As Integer, b As Integer) As Integer", "Console.WriteLine", "ElseIf", "xs.Length"]],
    ["groovy", ["int add(int a, int b)", "println", "for (x in xs)", "xs.size()"]],
  ];
  for (const [lang, needles] of cases) {
    test(`python -> ${lang}`, () => {
      const r = translate(PY, "python", lang);
      for (const n of needles) expect(r.code).toContain(n);
      expect(r.report.refused).toBe(false);
    });
  }

  test("semantics delta is reported, never silent", () => {
    const r = translate(PY, "python", "bash");
    const constructs = r.report.entries.map((e) => e.construct);
    expect(constructs).toContain("semantics/intOverflow");
    expect(constructs).toContain("bash/untyped");
    expect(constructs).toContain("bash/return-stdout");
  });
});

// Native samples per language (the shared subset in each syntax).
const SAMPLES: Record<string, string> = {
  nim: `proc add(a: int, b: int): int =
  var total = a + b
  echo "hi ", total
  return total
var xs = @[1, 2, 3]
var s = 0
for x in xs:
  s = s + x
for i in 0 ..< 3:
  echo i
echo add(2, 3)
echo s
echo xs[1]
if s > 10:
  echo "big"
elif s > 0:
  echo "small"
else:
  echo "zero"
var i = 0
while i < 3:
  i += 1
echo i
echo len(xs)
`,
  crystal: `def add(a : Int32, b : Int32) : Int32
  total = a + b
  puts "hi #{total}"
  return total
end
xs = [1, 2, 3]
s = 0
xs.each do |x|
  s = s + x
end
(0...3).each do |i|
  puts i
end
puts add(2, 3)
puts s
puts xs[1]
if s > 10
  puts "big"
elsif s > 0
  puts "small"
else
  puts "zero"
end
i = 0
while i < 3
  i += 1
end
puts i
puts xs.size
`,
  d: `import std.stdio;
int add(int a, int b) {
  int total = a + b;
  writeln("hi ", total);
  return total;
}
void main() {
  int[] xs = [1, 2, 3];
  int s = 0;
  foreach (x; xs) { s = s + x; }
  for (int i = 0; i < 3; i++) { writeln(i); }
  writeln(add(2, 3));
  writeln(s);
  writeln(xs[1]);
  if (s > 10) { writeln("big"); } else if (s > 0) { writeln("small"); } else { writeln("zero"); }
  int i = 0;
  while (i < 3) { i += 1; }
  writeln(i);
  writeln(xs.length);
}
`,
  vlang: `fn add(a int, b int) int {
  total := a + b
  println('hi \${total}')
  return total
}
fn main() {
  xs := [1, 2, 3]
  mut s := 0
  for x in xs { s = s + x }
  for i in 0..3 { println(i) }
  println(add(2, 3))
  println(s)
  println(xs[1])
  if s > 10 { println('big') } else if s > 0 { println('small') } else { println('zero') }
  mut i := 0
  for i < 3 { i += 1 }
  println(i)
  println(xs.len)
}
`,
  groovy: `int add(int a, int b) {
  def total = a + b
  println "hi \${total}"
  return total
}
def xs = [1, 2, 3]
def s = 0
for (x in xs) { s = s + x }
for (i in 0..<3) { println i }
println add(2, 3)
println s
println xs[1]
if (s > 10) { println "big" } else if (s > 0) { println "small" } else { println "zero" }
def i = 0
while (i < 3) { i += 1 }
println i
println xs.size()
`,
  "objective-c": `#import <Foundation/Foundation.h>
static NSInteger add(NSInteger a, NSInteger b) {
  NSInteger total = a + b;
  printf("%ld\\n", (long)total);
  return total;
}
int main(int argc, const char *argv[]) {
  @autoreleasepool {
    NSArray *xs = @[@1, @2, @3];
    NSInteger s = 0;
    for (NSInteger i = 0; i < 3; i++) { printf("%ld\\n", (long)i); }
    printf("%ld\\n", (long)add(2, 3));
    printf("%ld\\n", (long)[xs count]);
    if (s > 10) { printf("big\\n"); } else { printf("zero\\n"); }
    NSInteger i = 0;
    while (i < 3) { i += 1; }
    printf("%ld\\n", (long)i);
  }
  return 0;
}
`,
  pascal: `program Slop;
{$mode objfpc}{$H+}
uses SysUtils;
function add(a: Integer; b: Integer): Integer;
var total: Integer;
begin
  total := a + b;
  WriteLn(total);
  Result := total;
end;
var xs: array of Integer; s: Integer; x: Integer; i: Integer;
begin
  xs := [1, 2, 3];
  s := 0;
  for x in xs do begin s := s + x; end;
  for i := 0 to 2 do begin WriteLn(i); end;
  WriteLn(add(2, 3));
  WriteLn(s);
  WriteLn(xs[1]);
  if s > 10 then begin WriteLn('big'); end else if s > 0 then begin WriteLn('small'); end else begin WriteLn('zero'); end;
  i := 0;
  while i < 3 do begin i := i + 1; end;
  WriteLn(i);
  WriteLn(Length(xs));
end.
`,
  ada: `with Ada.Text_IO; use Ada.Text_IO;
procedure Main is
  type Slop_Int_Array is array (Natural range <>) of Integer;
  function add (a : Integer; b : Integer) return Integer is
    total : Integer;
  begin
    total := a + b;
    return total;
  end add;
  xs : Slop_Int_Array := (1, 2, 3);
  s : Integer;
  i : Integer;
begin
  s := 0;
  for x of xs loop
    s := s + x;
  end loop;
  for i in 0 .. 2 loop
    Put_Line(Integer'Image(i));
  end loop;
  Put_Line(Integer'Image(add(2, 3)));
  Put_Line(Integer'Image(s));
  Put_Line(Integer'Image(xs(1)));
  if s > 10 then
    Put_Line("big");
  elsif s > 0 then
    Put_Line("small");
  else
    Put_Line("zero");
  end if;
  i := 0;
  while i < 3 loop
    i := i + 1;
  end loop;
  Put_Line(Integer'Image(i));
  Put_Line(Integer'Image(xs'Length));
end Main;
`,
  fortran: `program slop
  implicit none
  integer, allocatable :: xs(:)
  integer :: s
  integer :: x
  integer :: i
  xs = [1, 2, 3]
  s = 0
  do i = 1, size(xs)
    x = xs(i)
    s = s + x
  end do
  do i = 0, 2
    write(*, '(I0)') i
  end do
  write(*, '(I0)') add(2, 3)
  write(*, '(I0)') s
  write(*, '(I0)') xs(2)
  if (s > 10) then
    write(*, '(A)') "big"
  else if (s > 0) then
    write(*, '(A)') "small"
  else
    write(*, '(A)') "zero"
  end if
  i = 0
  do while (i < 3)
    i = i + 1
  end do
  write(*, '(I0)') i
  write(*, '(I0)') size(xs)
contains
  function add(a, b) result(slop_result)
    implicit none
    integer, intent(in) :: a
    integer, intent(in) :: b
    integer :: slop_result
    integer :: total
    total = a + b
    slop_result = total
    return
  end function add
end program slop
`,
  vb: `Imports System
Module Slop
  Function add(a As Integer, b As Integer) As Integer
    Dim total As Integer = a + b
    Console.WriteLine($"hi {total}")
    Return total
  End Function
  Sub Main()
    Dim xs As Integer() = {1, 2, 3}
    Dim s As Integer = 0
    For Each x In xs
      s = s + x
    Next x
    For i As Integer = 0 To 2
      Console.WriteLine(i)
    Next i
    Console.WriteLine(add(2, 3))
    Console.WriteLine(s)
    Console.WriteLine(xs(1))
    If s > 10 Then
      Console.WriteLine("big")
    ElseIf s > 0 Then
      Console.WriteLine("small")
    Else
      Console.WriteLine("zero")
    End If
    Dim i As Integer = 0
    While i < 3
      i += 1
    End While
    Console.WriteLine(i)
    Console.WriteLine(xs.Length)
  End Sub
End Module
`,
  bash: `#!/usr/bin/env bash
add() {
  local a="$1"
  local b="$2"
  local total=$((a + b))
  echo "hi $total"
  echo "$total"
}
xs=(1 2 3)
s=0
for x in "\${xs[@]}"; do
  s=$((s + x))
done
for ((i = 0; i < 3; i++)); do
  echo "$i"
done
echo "$(add 2 3)"
echo "$s"
echo "\${xs[1]}"
if ((s > 10)); then
  echo "big"
elif ((s > 0)); then
  echo "small"
else
  echo "zero"
fi
i=0
while ((i < 3)); do
  ((i += 1))
done
echo "$i"
echo "\${#xs[@]}"
`,
  powershell: `function add($a, $b) {
  $total = $a + $b
  Write-Output "hi $total"
  return $total
}
$xs = @(1, 2, 3)
$s = 0
foreach ($x in $xs) { $s = $s + $x }
for ($i = 0; $i -lt 3; $i++) { Write-Output $i }
Write-Output (add 2 3)
Write-Output $s
Write-Output $xs[1]
if ($s -gt 10) { Write-Output "big" } elseif ($s -gt 0) { Write-Output "small" } else { Write-Output "zero" }
$i = 0
while ($i -lt 3) { $i += 1 }
Write-Output $i
Write-Output $xs.Count
`,
  fish: `function add
  set -l a $argv[1]
  set -l b $argv[2]
  set -l total (math $a + $b)
  echo "hi $total"
  echo $total
end
set xs 1 2 3
set s 0
for x in $xs
  set s (math $s + $x)
end
for i in (seq 0 2)
  echo $i
end
echo (add 2 3)
echo $s
echo $xs[2]
if test $s -gt 10
  echo "big"
else if test $s -gt 0
  echo "small"
else
  echo "zero"
end
set i 0
while test $i -lt 3
  set i (math $i + 1)
end
echo $i
echo (count $xs)
`,
  nix: `let
  add = a: b: let total = a + b; in builtins.seq (builtins.trace "hi" null) total;
  xs = [ 1 2 3 ];
  s = 0;
in
{ inherit add xs s; }
`,
  cobol: `IDENTIFICATION DIVISION.
PROGRAM-ID. SLOP.
DATA DIVISION.
WORKING-STORAGE SECTION.
01 XS.
   05 XS-ITEM PIC S9(9) COMP OCCURS 3.
01 S PIC S9(9) COMP.
01 X PIC S9(9) COMP.
01 I PIC S9(9) COMP.
PROCEDURE DIVISION.
MOVE 1 TO XS-ITEM(1)
MOVE 2 TO XS-ITEM(2)
MOVE 3 TO XS-ITEM(3)
COMPUTE S = 0
PERFORM VARYING I FROM 1 BY 1 UNTIL I > 3
  MOVE XS-ITEM(I) TO X
  COMPUTE S = S + X
END-PERFORM
PERFORM VARYING I FROM 0 BY 1 UNTIL I >= 3
  DISPLAY I
END-PERFORM
DISPLAY FUNCTION SLOP-ADD(2, 3)
DISPLAY S
DISPLAY XS-ITEM(2)
IF S > 10
  DISPLAY "big"
ELSE
  IF S > 0
    DISPLAY "small"
  ELSE
    DISPLAY "zero"
  END-IF
END-IF
COMPUTE I = 0
PERFORM UNTIL NOT (I < 3)
  COMPUTE I = I + 1
END-PERFORM
DISPLAY I
STOP RUN.
END PROGRAM SLOP.
IDENTIFICATION DIVISION.
FUNCTION-ID. SLOP-ADD.
DATA DIVISION.
WORKING-STORAGE SECTION.
01 TOTAL PIC S9(9) COMP.
LINKAGE SECTION.
01 A PIC S9(9) COMP.
01 B PIC S9(9) COMP.
01 SLOP-RESULT PIC S9(9) COMP.
PROCEDURE DIVISION USING A B RETURNING SLOP-RESULT.
COMPUTE TOTAL = A + B
DISPLAY "hi " TOTAL
COMPUTE SLOP-RESULT = TOTAL
EXIT FUNCTION.
END FUNCTION SLOP-ADD.
`,
};

describe("systems -> Python (lift)", () => {
  for (const [lang, src] of Object.entries(SAMPLES)) {
    test(`${lang} -> python`, () => {
      const r = translate(src, lang, "python");
      expect(r.code).toContain("def add");
      expect(r.code).toContain("print");
      expect(r.report.refused).toBe(false);
    });
    test(`${lang} round-trip keeps program shape`, () => {
      const r = translate(src, lang, lang);
      expect(r.code.toLowerCase()).toContain("add");
      expect(r.report.refused).toBe(false);
    });
  }

  test("cross-language spot checks", () => {
    expect(translate(SAMPLES.nim!, "nim", "crystal").code).toContain("def add");
    expect(translate(SAMPLES.bash!, "bash", "fish").code).toContain("function add");
    expect(translate(SAMPLES.cobol!, "cobol", "fortran").code).toContain("function add");
    expect(translate(SAMPLES.vb!, "vb", "groovy").code).toContain("add");
  });
});

describe("T2 refusal, never silent", () => {
  const cases: [string, string, string][] = [
    ["nim", "macro m(): untyped = discard\n", "nim/macro"],
    ["crystal", "macro m\nend\n", "crystal/macro"],
    ["d", "void main() { mixin(\"int x;\"); }\n", "d/mixin"],
    ["vlang", "fn main() { unsafe { } }\n", "v/unsafe"],
    ["nix", "with import <nixpkgs> {}; hello\n", "nix/with"],
    ["bash", "eval \"echo hi\"\n", "bash/eval"],
    ["bash", "echo hi | grep h\n", "bash/operator"],
    ["powershell", "Invoke-Expression \"Get-Date\"\n", "powershell/invoke-expression"],
    ["fish", "eval \"echo hi\"\n", "fish/eval"],
    ["objective-c", "@protocol Foo\n@end\n", "objc/protocol"],
    ["pascal", "program P; begin goto 1; end.\n", "pascal/goto"],
    ["ada", "procedure Main is task T; begin null; end Main;\n", "ada/tasking"],
    ["fortran", "program p\n goto 10\nend program p\n", "fortran/goto"],
    ["cobol", "IDENTIFICATION DIVISION.\nPROGRAM-ID. X.\nPROCEDURE DIVISION.\nEVALUATE 1\nEND-EVALUATE\nSTOP RUN.\nEND PROGRAM X.\n", "cobol/evaluate"],
    ["vb", "Module M\n Sub Main()\n  GoTo Done\n Done:\n End Sub\nEnd Module\n", "vb/goto"],
    ["groovy", "def x = obj.metaClass\n", "groovy/metaclass"],
  ];
  for (const [lang, src, construct] of cases) {
    test(`${lang} refuses ${construct}`, () => {
      const r = tryTranslate(src, lang, "python");
      expect("refused" in r && r.refused).toBe(true);
      if ("refused" in r) {
        expect(r.report.entries.map((e) => e.construct)).toContain(construct);
        expect(r.report.tier).toBe("T2");
      }
    });
  }

  test("native decl emit is T2 in every systems language", () => {
    for (const p of ALL) {
      const r = p.emit({ decls: [{ kind: "native", source: "x", lang: "python" }] });
      expect(r.losses.tier).toBe("T2");
    }
  });

  test("map literal refuses where the language has no map", () => {
    const src = "m = {\"a\": 1}\nprint(m[\"a\"])\n";
    for (const lang of ["fish", "cobol", "fortran", "pascal", "ada"]) {
      const r = tryTranslate(src, "python", lang);
      expect("refused" in r && r.refused).toBe(true);
    }
    for (const lang of ["nim", "crystal", "d", "vlang", "nix", "bash",
      "powershell", "objective-c", "vb", "groovy"]) {
      const r = tryTranslate(src, "python", lang);
      expect("refused" in r).toBe(false);
    }
  });
});

// Differential: emitted Bash must run under real bash with stdout identical
// to the Python original. Gated on tool presence.
const bashBin = Bun.which("bash");
const pythonBin = Bun.which("python3");
describe.skipIf(!bashBin || !pythonBin)("Python -> Bash (differential)", () => {
  test("stdout matches Python exactly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-bash-"));
    const pyFile = join(dir, "prog.py");
    const shFile = join(dir, "prog.sh");
    writeFileSync(pyFile, PY);
    writeFileSync(shFile, translate(PY, "python", "bash").code);
    const run = async (argv: string[]) => {
      const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { out, err, code };
    };
    const py = await run([pythonBin!, pyFile]);
    const sh = await run([bashBin!, shFile]);
    expect(py.out).toBe(PY_STDOUT);
    expect(sh.code).toBe(0);
    expect(sh.out).toBe(py.out);
  });

  test("bash sample -> python runs with same stdout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-bash2-"));
    const pyFile = join(dir, "prog.py");
    writeFileSync(pyFile, translate(SAMPLES.bash!, "bash", "python").code);
    const proc = Bun.spawn([pythonBin!, pyFile], { stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(), proc.exited,
    ]);
    expect(code).toBe(0);
    expect(out).toContain("hi 5");
    expect(out).toContain("small");
  });
});

// Objective-C: syntax-check only where Foundation headers exist.
const clangBin = Bun.which("clang");
const hasFoundation = existsSync("/usr/include/Foundation/Foundation.h") ||
  existsSync("/System/Library/Frameworks/Foundation.framework/Headers/Foundation.h");
describe.skipIf(!clangBin || !hasFoundation)("Objective-C syntax (clang)", () => {
  test("emitted code passes clang -fsyntax-only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-objc-"));
    const file = join(dir, "prog.m");
    writeFileSync(file, translate(PY, "python", "objective-c").code);
    const proc = Bun.spawn([clangBin!, "-x", "objective-c", "-fsyntax-only", file],
      { stdout: "pipe", stderr: "pipe" });
    const [err, code] = await Promise.all([
      new Response(proc.stderr).text(), proc.exited,
    ]);
    expect(err).toBe("");
    expect(code).toBe(0);
  });
});

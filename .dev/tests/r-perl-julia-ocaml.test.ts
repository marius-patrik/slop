import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translate, tryTranslate } from "../../packages/kernel/src/translate";
import { getPreset } from "../../packages/kernel/src/preset";
import { irHash } from "../../packages/kernel/src/ir";
import { python } from "../../packages/kernel/src/langs/python";
import { r } from "../../packages/kernel/src/langs/r";
import { perl } from "../../packages/kernel/src/langs/perl";
import { julia } from "../../packages/kernel/src/langs/julia";
import { ocaml } from "../../packages/kernel/src/langs/ocaml";

// R / Perl / Julia / OCaml presets. Perl is toolchain-verified below
// (differential vs Python, gated on perl presence). R/Julia/OCaml have no
// toolchain on this machine: emitted-code assertions + round-trip lift only,
// NOT toolchain-verified.

const PY = [
  "def add(a, b):",
  "    total = a + b",
  '    print(f"hi {total}")',
  "    return total",
  "",
  "xs = [1, 2, 3]",
  "s = 0",
  "for x in xs:",
  "    s = s + x",
  "for i in range(0, 3):",
  "    print(i)",
  "print(add(2, 3))",
  "print(s)",
  "print(xs[1])",
  'm = {"a": 1}',
  'print(m["a"])',
  'name = "world"',
  'print("hello " + name)',
  "if s > 10:",
  '    print("big")',
  "elif s > 0:",
  '    print("small")',
  "else:",
  '    print("zero")',
  "i = 0",
  "while i < 3:",
  "    i += 1",
  "print(i)",
  "print(len(xs))",
  "",
].join("\n");

describe("preset metadata", () => {
  test("ids, extensions, semantics", () => {
    expect(r.id).toBe("lang/r");
    expect(r.extensions).toEqual(["r", "R"]);
    expect(r.semantics).toEqual({
      intOverflow: "panic", division: "float", truthiness: "strict-bool",
      null: "null", string: "utf8", async: "none", memory: "gc",
    });
    expect(perl.id).toBe("lang/perl");
    expect(perl.extensions).toEqual(["pl", "pm"]);
    expect(perl.semantics).toEqual({
      intOverflow: "float53", division: "float", truthiness: "c-like",
      null: "null", string: "bytes", async: "none", memory: "rc",
    });
    expect(julia.id).toBe("lang/julia");
    expect(julia.extensions).toEqual(["jl"]);
    expect(julia.semantics).toEqual({
      intOverflow: "wrap", division: "float", truthiness: "strict-bool",
      null: "none", string: "utf8", async: "coroutine", memory: "gc",
    });
    expect(ocaml.id).toBe("lang/ocaml");
    expect(ocaml.extensions).toEqual(["ml"]);
    expect(ocaml.semantics).toEqual({
      intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
      null: "option", string: "bytes", async: "none", memory: "gc",
    });
  });

  test("registry lookup by name and extension", () => {
    expect(getPreset("r").id).toBe("lang/r");
    expect(getPreset("R").id).toBe("lang/r");
    expect(getPreset("pl").id).toBe("lang/perl");
    expect(getPreset("pm").id).toBe("lang/perl");
    expect(getPreset("jl").id).toBe("lang/julia");
    expect(getPreset("ml").id).toBe("lang/ocaml");
    expect(getPreset("ocaml").id).toBe("lang/ocaml");
  });
});

describe("Python -> Perl (emit)", () => {
  const { code } = translate(PY, python, perl);
  test("idiomatic Perl", () => {
    expect(code).toContain("use strict;");
    expect(code).toContain("sub add {");
    expect(code).toContain("my ($a, $b) = @_;");
    expect(code).toContain("my $total = ($a + $b);");
    expect(code).toContain('print(join(" ", ("hi " . ($total))), "\\n");');
    expect(code).toContain("my $xs = [1, 2, 3];");
    expect(code).toContain("for my $x (@$xs)");
    expect(code).toContain("$s = ($s + $x);"); // re-let is assign, not re-my
    expect(code).toContain("for (my $i = 0; $i < 3; $i++)");
    expect(code).toContain('my $m = {"a" => 1};');
    expect(code).toContain('$m->{"a"}');
    expect(code).toContain("$xs->[1]");
    expect(code).toContain("scalar(@$xs)");
    expect(code).toContain("} elsif (($s > 0)) {");
    expect(code).toContain("while (($i < 3))");
  });
});

describe("Perl -> Python (lift)", () => {
  const src = [
    "use strict;",
    "use warnings;",
    "sub add {",
    "  my ($a, $b) = @_;",
    "  my $total = $a + $b;",
    '  print "hi $total\\n";',
    "  return $total;",
    "}",
    "my @xs = (1, 2, 3);",
    "my $s = 0;",
    "for my $x (@xs) { $s += $x; }",
    'for my $i (0..2) { print "$i\\n"; }',
    "my %m = (a => 1);",
    'print $m{a} . "\\n";',
    'print $xs[1] . "\\n";',
    'print scalar(@xs) . "\\n";',
    'if ($s > 10) { print "big\\n"; } elsif ($s > 0) { print "small\\n"; } else { print "zero\\n"; }',
    "my $i = 0;",
    "while ($i < 3) { $i++; }",
    "say add(2, 3);",
    'my $name = "world";',
    'print "hello " . $name . "\\n";',
    "my $ref = [4, 5];",
    'print $ref->[0] . "\\n";',
    "my $href = {b => 2};",
    'print $href->{b} . "\\n";',
    "",
  ].join("\n");
  const { code } = translate(src, perl, python);
  test("lifts sigils, sub/@_, interp, foreach, range, hash", () => {
    expect(code).toContain("def add(a, b):");
    expect(code).toContain('print(f"hi {total}")');
    expect(code).toContain("xs = [1, 2, 3]");
    expect(code).toContain("for x in xs:");
    expect(code).toContain("for i in range(0, 2 + 1):");
    expect(code).toContain('m = {"a": 1}');
    expect(code).toContain('print(m["a"])');
    expect(code).toContain("print(xs[1])");
    expect(code).toContain("print(len(xs))");
    expect(code).toContain("print(add(2, 3))");
    expect(code).toContain('print(("hello " + name))');
    expect(code).toContain("print(ref[0])");
    expect(code).toContain('print(href["b"])');
  });

  test("round-trip: Perl -> Perl keeps the program shape", () => {
    const back = translate(src, perl, perl).code;
    expect(back).toContain("sub add {");
    expect(back).toContain("my ($a, $b) = @_;");
    expect(back).toContain("for my $x (@$xs)");
    expect(back).toContain('my $m = {"a" => 1};');
    expect(back).toContain("} elsif (($s > 0)) {");
  });
});

// Differential: emitted Perl must run under /usr/bin/perl with stdout
// identical to the Python original. Gated on perl presence (like the
// C/C++ compile tests gate on a compiler).
const perlBin = Bun.which("perl");
const pythonBin = Bun.which("python3");
const DIFF_PY = [
  "def add(a, b):",
  "    total = a + b",
  '    print(f"hi {total}")',
  "    return total",
  "",
  "xs = [1, 2, 3]",
  "s = 0",
  "for x in xs:",
  "    s = s + x",
  "for i in range(0, 3):",
  "    print(i)",
  "print(add(2, 3))",
  "print(s)",
  "print(xs[1])",
  "xs[0] = 9",
  "print(xs[0])",
  'm = {"a": 1}',
  'print(m["a"])',
  'name = "world"',
  'print("hello " + name)',
  'if name == "world":',
  '    print("eq")',
  "if s > 10:",
  '    print("big")',
  "elif s > 0:",
  '    print("small")',
  "else:",
  '    print("zero")',
  "i = 0",
  "while i < 10:",
  "    i += 1",
  "    if i == 3:",
  "        continue",
  "    if i > 5:",
  "        break",
  "print(i)",
  "print(len(xs))",
  "print(7 / 2)",
  "print(7 % 3)",
  "print(2 ** 10)",
  "print(int(3.7))",
  'print(str(42) + "!")',
  "f = lambda x: x * 2",
  "print(f(21))",
  "total = 0",
  "for n in range(1, 11):",
  "    total = total + n",
  "print(total)",
  'print("a", "b", 3)',
  "",
].join("\n");
const DIFF_EXPECTED =
  "0\n1\n2\nhi 5\n5\n6\n2\n9\n1\nhello world\neq\nsmall\n6\n3\n3.5\n1\n1024\n3\n42!\n42\n55\na b 3\n";

describe.skipIf(!perlBin)("emitted Perl runs (differential vs Python)", () => {
  test("Python corpus -> Perl: identical stdout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-perl-"));
    const plFile = join(dir, "prog.pl");
    await Bun.write(plFile, translate(DIFF_PY, python, perl).code);
    const run = Bun.spawnSync([perlBin!, plFile]);
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toBe(DIFF_EXPECTED);
    if (pythonBin) {
      const pyFile = join(dir, "prog.py");
      await Bun.write(pyFile, DIFF_PY);
      const pyRun = Bun.spawnSync([pythonBin, pyFile]);
      expect(pyRun.exitCode).toBe(0);
      expect(run.stdout.toString()).toBe(pyRun.stdout.toString());
    }
  });

  test("Perl -> Perl round-trip: identical stdout", async () => {
    const src = [
      "use strict;",
      "use warnings;",
      "use feature 'say';",
      "sub add {",
      "  my ($a, $b) = @_;",
      "  my $total = $a + $b;",
      '  print "hi $total\\n";',
      "  return $total;",
      "}",
      "my @xs = (1, 2, 3);",
      "my $s = 0;",
      "for my $x (@xs) { $s += $x; }",
      'for my $i (0..2) { print "$i\\n"; }',
      "my %m = (a => 1);",
      'say $m{a};',
      "say $xs[1];",
      "say scalar(@xs);",
      'if ($s > 10) { say "big"; } elsif ($s > 0) { say "small"; } else { say "zero"; }',
      "say add(2, 3);",
      "",
    ].join("\n");
    const dir = mkdtempSync(join(tmpdir(), "slop-perl-rt-"));
    const orig = join(dir, "orig.pl");
    const back = join(dir, "back.pl");
    await Bun.write(orig, src);
    await Bun.write(back, translate(src, perl, perl).code);
    const a = Bun.spawnSync([perlBin!, orig]);
    const b = Bun.spawnSync([perlBin!, back]);
    expect(a.exitCode).toBe(0);
    expect(b.exitCode).toBe(0);
    expect(b.stdout.toString()).toBe(a.stdout.toString());
  });
});

describe("Python -> R (emit, not toolchain-verified)", () => {
  const { code, report } = translate(PY, python, r);
  test("idiomatic R, 1-based index rebased", () => {
    expect(code).toContain("add <- function(a, b) {");
    expect(code).toContain("total <- (a + b)");
    expect(code).toContain('cat(paste(paste0("hi ", total), sep = " "), "\\n", sep = "")');
    expect(code).toContain("return(total)");
    expect(code).toContain("xs <- c(1, 2, 3)");
    expect(code).toContain("for (x in xs) {");
    expect(code).toContain("for (i in seq_len(max(0, (3) - (0))) + (0) - 1) {");
    expect(code).toContain("xs[[2]]"); // IR xs[1] rebased to R 1-based
    expect(code).toContain("m <- list(a = 1)");
    expect(code).toContain('m[["a"]]');
    expect(code).toContain("} else if ((s > 0)) {");
    expect(code).toContain("while ((i < 3)) {");
    expect(code).toContain("length(xs)");
    expect(report.entries.some((e) => e.construct === "r/index-base")).toBe(true);
  });
});

describe("R -> Python (lift) + round-trip", () => {
  const src = [
    "add <- function(a, b) {",
    "  total <- a + b",
    '  cat(paste0("hi ", total), "\\n")',
    "  return(total)",
    "}",
    "xs <- c(1, 2, 3)",
    "s <- 0",
    "for (x in xs) { s <- s + x }",
    "for (i in 1:3) { print(i) }",
    "while (s < 10) { s <- s + 1 }",
    'if (s > 10) { print("big") } else if (s > 0) { print("small") } else { print("zero") }',
    "print(xs[[2]])",
    "print(length(xs))",
    "m <- list(a = 1)",
    "print(m$a)",
    "",
  ].join("\n");
  test("lifts function, c(), 1:3 range, [[ ]] rebase, $ member", () => {
    const { code } = translate(src, r, python);
    expect(code).toContain("def add(a, b):");
    expect(code).toContain('print(("hi " + total))');
    expect(code).toContain("xs = [1, 2, 3]");
    expect(code).toContain("for i in range(1, 3 + 1):");
    expect(code).toContain("print(xs[1])"); // R xs[[2]] -> IR xs[1]
    expect(code).toContain("print(len(xs))");
    expect(code).toContain('m = {"a": 1}');
    expect(code).toContain('print(m["a"])'); // m is a dict in Python emit
  });
  test("round-trip IR hash stable for index rebase", () => {
    const once = r.lift("xs <- c(1, 2, 3)\nprint(xs[[2]])\n");
    const twice = r.lift(r.emit(once.module).code);
    expect(irHash(twice.module)).toBe(irHash(once.module));
  });
});

describe("Python -> Julia (emit, not toolchain-verified)", () => {
  const { code, report } = translate(PY, python, julia);
  test("idiomatic Julia, 1-based index rebased", () => {
    expect(code).toContain("function add(a, b)");
    expect(code).toContain('println("hi $(total)")');
    expect(code).toContain("return total");
    expect(code).toContain("xs = [1, 2, 3]");
    expect(code).toContain("for x in xs");
    expect(code).toContain("for i in 0:((3) - 1)");
    expect(code).toContain("println(xs[2])"); // IR xs[1] rebased
    expect(code).toContain('m = Dict("a" => 1)');
    expect(code).toContain('println(m["a"])');
    expect(code).toContain('println(("hello " * name))');
    expect(code).toContain("elseif (s > 0)");
    expect(code).toContain("while (i < 3)");
    expect(code).toContain("println(length(xs))");
    expect(report.entries.some((e) => e.construct === "julia/index-base")).toBe(true);
    expect(report.entries.some((e) => e.construct === "julia/soft-scope")).toBe(true);
  });
});

describe("Julia -> Python (lift) + round-trip", () => {
  const src = [
    "function add(a, b)",
    "    total = a + b",
    '    println("hi $(total)")',
    "    return total",
    "end",
    "double(x) = x * 2",
    "xs = [1, 2, 3]",
    "s = 0",
    "for x in xs",
    "    s += x",
    "end",
    "for i in 1:3",
    "    println(i)",
    "end",
    "while s < 10",
    "    s += 1",
    "end",
    "if s > 10",
    '    println("big")',
    "elseif s > 0",
    '    println("small")',
    "else",
    '    println("zero")',
    "end",
    "println(xs[2])",
    "println(length(xs))",
    'm = Dict("a" => 1)',
    'println(m["a"])',
    'name = "world"',
    'println("hello " * name)',
    "struct Point",
    "    x::Int64",
    "    y::Int64",
    "end",
    "",
  ].join("\n");
  test("lifts function/short-form, interp, Dict, struct, index rebase", () => {
    const { code } = translate(src, julia, python);
    expect(code).toContain("def add(a, b):");
    expect(code).toContain('print(f"hi {total}")');
    expect(code).toContain("def double(x):");
    expect(code).toContain("for i in range(1, 3 + 1):");
    expect(code).toContain("print(xs[1])"); // Julia xs[2] -> IR xs[1]
    expect(code).toContain("print(len(xs))");
    expect(code).toContain('m = {"a": 1}');
    expect(code).toContain('print(("hello " + name))');
    expect(code).toContain("class Point:");
    expect(code).toContain("x: int");
  });
  test("round-trip IR hash stable for index rebase", () => {
    const once = julia.lift("xs = [1, 2, 3]\nprintln(xs[2])\n");
    const twice = julia.lift(julia.emit(once.module).code);
    expect(irHash(twice.module)).toBe(irHash(once.module));
  });
});

describe("Python -> OCaml (emit, not toolchain-verified)", () => {
  const py = [
    "def add(a: int, b: int) -> int:",
    "    total = a + b",
    '    print(f"hi {total}")',
    "    return total",
    "",
    "xs = [1, 2, 3]",
    "s = 0",
    "for x in xs:",
    "    s = s + x",
    "for i in range(0, 3):",
    "    print(i)",
    "print(add(2, 3))",
    "print(s)",
    "print(xs[1])",
    'm = {"a": 1}',
    'print(m["a"])',
    'name = "world"',
    'print("hello " + name)',
    "if s > 10:",
    '    print("big")',
    "elif s > 0:",
    '    print("small")',
    "else:",
    '    print("zero")',
    "i = 0",
    "while i < 10:",
    "    i += 1",
    "    if i == 3:",
    "        continue",
    "    if i > 5:",
    "        break",
    "print(i)",
    "",
  ].join("\n");
  const { code } = translate(py, python, ocaml);
  test("let rec, refs for reassigned vars, exceptions for break/continue", () => {
    expect(code).toContain("exception Slop_break");
    expect(code).toContain("exception Slop_continue");
    expect(code).toContain("let rec add (a : int) (b : int) : int =");
    expect(code).toContain("let total = (a + b) in");
    expect(code).toContain('print_endline (("hi " ^ (string_of_int total)))');
    expect(code).toContain("let xs = [|1; 2; 3|]");
    expect(code).toContain("let s = ref (0)");
    expect(code).toContain("Array.iter (fun x -> (s := (!s + x); ())) xs");
    expect(code).toContain("for i = 0 to ((3) - 1) do");
    expect(code).toContain("xs.(1)");
    expect(code).toContain('Hashtbl.find m "a"');
    expect(code).toContain('print_endline (("hello " ^ name))');
    expect(code).toContain("raise Slop_continue");
    expect(code).toContain("raise Slop_break");
    expect(code).toContain("with Slop_break -> ()");
  });
});

describe("OCaml -> Python (lift) + round-trip", () => {
  const src = [
    "let rec add a b =",
    "  let total = a + b in",
    '  print_endline ("hi " ^ string_of_int total);',
    "  total",
    "let xs = [|1; 2; 3|]",
    "let s = ref 0",
    "let () = Array.iter (fun x -> s := !s + x) xs",
    "let () = for i = 0 to 2 do print_endline (string_of_int i) done",
    "let () = print_endline (string_of_int (add 2 3))",
    "let () = print_endline (string_of_int xs.(1))",
    'let name = "world"',
    'let () = print_endline ("hello " ^ name)',
    "let () =",
    '  if !s > 10 then print_endline "big"',
    '  else if !s > 0 then print_endline "small"',
    '  else print_endline "zero"',
    "type point = { mutable x : int; mutable y : int }",
    "let p = { x = 1; y = 2 }",
    "let () = print_endline (string_of_int p.x)",
    "",
  ].join("\n");
  test("lifts let rec, refs, Array.iter, for-to, record type", () => {
    const { code } = translate(src, ocaml, python);
    expect(code).toContain("def add(a, b):");
    expect(code).toContain('print(("hi " + str(total)))');
    expect(code).toContain("return total");
    expect(code).toContain("xs = [1, 2, 3]");
    expect(code).toContain("for x in xs:");
    expect(code).toContain("s = (s + x)");
    expect(code).toContain("for i in range(0, 2 + 1):");
    expect(code).toContain("print(add(2, 3))");
    expect(code).toContain("print(xs[1])");
    expect(code).toContain('print(("hello " + name))');
    expect(code).toContain("class Point:");
    expect(code).toContain('print(p["x"])'); // p is a dict in Python emit
  });
  test("round-trip: OCaml -> OCaml keeps refs and record type", () => {
    const back = translate(src, ocaml, ocaml).code;
    expect(back).toContain("let rec add a b =");
    expect(back).toContain("let s = ref (0)");
    expect(back).toContain("type point = {");
    expect(back).toContain("mutable x : int;");
  });
});

describe("unsupported constructs are refused (T2), never silent", () => {
  const cases: [string, string, string][] = [
    // [source, from, construct-or-empty]
    ["y ~ x + 1\n", "r", ""],
    ["@time f(1)\n", "julia", ""],
    ["function f(x)\n    return x\nend\nfunction f(x, y)\n    return x + y\nend\n",
      "julia", "julia/multiple-dispatch"],
    ["xs = [1, 2]\nxs.append(3)\n", "python", "ocaml/method-call"],
  ];
  for (const [src, from, construct] of cases) {
    test(`${from} refusal ${construct || "(parse)"}`, () => {
      const to = from === "python" ? "ocaml" : "python";
      const res = tryTranslate(src, from, to);
      expect("refused" in res && res.refused).toBe(true);
      if ("refused" in res) {
        expect(res.report.tier).toBe("T2");
        if (construct)
          expect(res.report.entries.some(
            (e) => e.tier === "T2" && e.construct === construct)).toBe(true);
      }
    });
  }
});

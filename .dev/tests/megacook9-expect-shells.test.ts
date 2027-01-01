// MEGACOOK9 expect+shells: expect gets a real Tcl word grammar (braced
// literal vs quoted/bare substitution, ; separators, one-line bodies),
// pattern-action expect blocks, elseif/for/foreach-$list/switch flags/
// catch/try, dict/list/string basics, named T2 for eval/namespace/scan.
// Shells: tcsh list/switch/repeat/@arith/else-if, ksh typeset -A/index
// assign/print/nameref/for-(( )), oil YSH list/dict/func/try/$[expr],
// posix case glob, batch delayed/%*/set-prompt/if-/i. T1 bridged+named,
// T2 refused by name, own-emit round-trips where the preset owns the form.
import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/index";

const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);
const refusedWith = (src: string, from: string, construct: string) => {
  const r = tryTranslate(src, from, "typescript");
  expect("refused" in r && r.refused, `${from} ${construct}`).toBe(true);
  if ("refused" in r) expect(constructs(r)).toContain(construct);
};
const roundtrip = (src: string, lang: string) => {
  const r = tryTranslate(src, lang, lang);
  expect("refused" in r && r.refused, `${lang} roundtrip`).toBeFalsy();
  return "code" in r ? r.code : "";
};

describe("expect pattern-action blocks", () => {
  test("expect { pat {body} timeout eof } lifts + round-trips", () => {
    const src = "set timeout 10\nspawn ssh host\nexpect {\n" +
      "  \"password:\" { send \"pw\\r\"; exp_continue }\n" +
      "  timeout { puts \"timed out\"; exit 1 }\n" +
      "  eof { puts done }\n}\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain('expect("password:", () => {');
    expect(ts.code).toContain("exp_continue()");
    expect(ts.code).toContain("timeout, () => {");
    expect(constructs(ts)).toContain("expect/block");
    const back = roundtrip(src, "expect");
    expect(back).toContain("expect {");
    expect(back).toContain('"password:" {');
    expect(back).toContain("timeout {");
    expect(back).toContain("exp_continue");
  });
  test("-re/-glob/-exact patterns are wrappers, not string soup", () => {
    const src = "expect -re {login: $}\nexpect -glob \"*prompt*\"\n" +
      "expect -exact \"a*b\"\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain('expect(re("login: $"))');
    expect(ts.code).toContain('expect(glob("*prompt*"))');
    const back = roundtrip(src, "expect");
    expect(back).toContain("expect -re");
    expect(back).toContain("expect -glob");
    expect(back).toContain("expect -exact");
  });
  test("per-pattern -re in block, send --, puts stderr/-nonewline", () => {
    const src = "expect {\n  -re {^ok} { puts matched }\n" +
      "  default { puts other }\n}\n" +
      "send -- \"$pw\\r\"\nputs stderr \"oops\"\n" +
      "puts -nonewline \"prompt: \"\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain('re("^ok")');
    expect(ts.code).toContain('send("--"');
    expect(ts.code).toContain('puts("stderr", "oops")');
    const back = roundtrip(src, "expect");
    expect(back).toContain("-re");
    expect(back).toContain('send -- "${pw}\\r"'); // braced interp name (orch-s3b)
    expect(back).toContain('puts stderr "oops"');
    expect(back).toContain('puts -nonewline "prompt: "');
  });
});

describe("expect Tcl grammar + control flow", () => {
  test("elseif chain, one-line proc/if/while, semicolons", () => {
    const src = "proc greet {name} { puts \"hi $name\" }\n" +
      "set x 1; puts $x\n" +
      "if {$x == 1} {\n puts one\n} elseif {$x == 2} {\n puts two\n" +
      "} else {\n puts other\n}\n" +
      "while {$x < 3} { incr x }\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain("function greet(name");
    expect(ts.code).toContain('x == 2');
    const back = roundtrip(src, "expect");
    expect(back).toContain("proc greet {name} {");
    expect(back).toContain("} elseif {$x == 2} {");
  });
  test("for, foreach $list and {k v}, proc defaults/args", () => {
    const src = "proc greet {{name world} args} {\n puts $name\n}\n" +
      "set xs {a b c}\nforeach f $xs {\n puts $f\n}\n" +
      "foreach {k v} {a 1 b 2} {\n puts $k\n}\n" +
      "for {set i 0} {$i < 3} {incr i} {\n puts $i\n}\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain("for (const f of xs)");
    expect(ts.code).toContain("for (let i = 0; (i < 3); i += 1)");
    const back = roundtrip(src, "expect");
    expect(back).toContain("foreach f $xs {");
    expect(back).toContain("foreach {k v}");
    expect(back).toContain("for {set i 0} {$i < 3} {incr i} {");
    expect(back).toContain("args");
  });
  test("braced literal does not substitute; escaped dollar is literal", () => {
    const src = "send {literal $notvar\\r}\nputs \"cost \\$5\"\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain("literal $notvar");
    expect(ts.code).not.toContain("${notvar}");
    expect(ts.code).toContain('console.log("cost $5")');
    expect(roundtrip(src, "expect")).toContain("\\$notvar");
  });
  test("switch -glob + fallthrough, catch/try round-trip", () => {
    const src = "switch -glob -- $x {\n \"h*\" { puts h }\n" +
      " default { puts other }\n}\n" +
      "switch -- $y {\n a -\n b { puts ab }\n default { puts other }\n}\n" +
      "catch { puts risky } msg\n" +
      "try {\n puts hi\n} finally {\n puts done\n}\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain('x.startsWith("h")');
    expect(ts.code).toContain('y == "a"');
    expect(ts.code).toContain("catch (msg)");
    expect(ts.code).toContain("finally");
    const back = roundtrip(src, "expect");
    expect(back).toContain("catch {");
    expect(back).toContain("} finally {");
    refusedWith("switch -regexp -- $x {\n \"^h\" { puts h }\n}\n",
      "expect", "expect/switch-regexp");
  });
});

describe("expect values: dict/list/string/expr", () => {
  test("dict create/get, join/split, lsort/lrange, string match/equal", () => {
    const src = "set d [dict create a 1 b 2]\nputs [dict get $d a]\n" +
      "set s [join $xs ,]\nset parts [split $s ,]\n" +
      "set ys [lsort $xs]\nset ok [string match \"h*\" $x]\n" +
      "set eq [string equal $a $b]\nset i [string first \"l\" $x]\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain("let d = { a: 1, b: 2 }");
    expect(ts.code).toContain("d.a");
    expect(ts.code).toContain('xs.join(",")');
    expect(ts.code).toContain('s.split(",")');
    expect(ts.code).toContain("[...xs].sort((__a, __b) =>"); // comparator: JS default sort is lexicographic
    expect(ts.code).toContain('x.startsWith("h")');
    const back = roundtrip(src, "expect");
    expect(back).toContain("[dict create");
    expect(back).toContain("[join $xs");
    expect(back).toContain("[lsort $xs]");
  });
  test("expr functions, in, array element, expect_out, format", () => {
    const src = "set a [expr {abs(-3)}]\nset b [expr {max(1, 2)}]\n" +
      "set cfg(host) example.com\nputs $cfg(host)\n" +
      "set num $expect_out(1,string)\n" +
      "if {$x in $xs} {\n puts yes\n}\n" +
      "set s [format \"%d-%s\" $n $name]\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain("Math.abs(-3)");
    expect(ts.code).toContain('cfg["host"] = "example.com"');
    expect(ts.code).toContain('expect_out["1,string"]');
    expect(ts.code).toContain("xs.includes(x)");
    const back = roundtrip(src, "expect");
    expect(back).toContain('dict set cfg "host" "example.com"'); // declare-first dict (Track C)
    expect(back).toContain("$expect_out(1,string)");
    expect(back).toContain("{$x in $xs}");
  });
  test("append/lappend multi-arg, incr by var, global/package named", () => {
    const src = "package require Expect\nlog_user 0\n" +
      "proc f {} {\n global cfg\n puts $cfg\n}\n" +
      "append s a b $c\nlappend xs a b\nincr i $step\n" +
      "send_user \"hi\\n\"\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain('s += (("a" + "b") + c)');
    expect(ts.code).toContain('xs.push("a")');
    expect(ts.code).toContain('xs.push("b")');
    expect(ts.code).toContain("i += step");
    expect(constructs(ts)).toContain("expect/package");
    expect(constructs(ts)).toContain("expect/global");
    expect(roundtrip(src, "expect")).toContain("package require Expect");
  });
  test("eval/namespace/scan/uplevel refuse by name, not generic calls", () => {
    refusedWith("eval $script\n", "expect", "expect/eval");
    refusedWith("namespace eval foo {\n proc bar {} { puts hi }\n}\n",
      "expect", "expect/namespace");
    refusedWith("scan $line \"%d\" num\n", "expect", "expect/scan");
    refusedWith("uplevel 1 { puts hi }\n", "expect", "expect/uplevel");
    refusedWith("set x [string map {a b} $y]\n", "expect", "expect/string");
  });
});

describe("tcsh list/switch/repeat/@arith", () => {
  test("word list is an array, 1-based index, $# count", () => {
    const src = "set xs = (a b c)\necho $xs[2]\necho $#xs\n" +
      "foreach f ($xs)\n echo $f\nend\n";
    const ts = translate(src, "tcsh", "typescript");
    expect(ts.code).toContain('let xs = ["a", "b", "c"]');
    expect(ts.code).toContain("xs[1]");
    expect(ts.code).toContain("xs.length");
    expect(ts.code).toContain("for (const f of xs)");
    const back = roundtrip(src, "tcsh");
    expect(back).toContain("set xs = (a b c)");
    expect(back).toContain("echo $xs[2]");
    expect(back).toContain("echo $#xs");
  });
  test("else-if, while/@, switch, repeat, single-line if", () => {
    const src = "if ($x == 1) then\n echo one\nelse if ($x == 2) then\n" +
      " echo two\nelse\n echo other\nendif\n" +
      "set i = 0\nwhile ($i < 3)\n @ i++\nend\n" +
      "switch ($x)\n case hello:\n  echo hi\n  breaksw\n" +
      " default:\n  echo other\n  breaksw\nendsw\n" +
      "repeat 3 echo hi\nif ($x == 1) echo one\n";
    const ts = translate(src, "tcsh", "typescript");
    expect(ts.code).toContain("x == 2");
    expect(ts.code).toContain("while ((i < 3))");
    expect(ts.code).toContain('x == "hello"');
    const back = roundtrip(src, "tcsh");
    expect(back).toContain("else if ($x == 2) then");
    expect(back).toContain("while ($i < 3)");
  });
  test("var modifiers and file tests refuse by name", () => {
    refusedWith("echo $file:r\n", "tcsh", "tcsh/var-modifier");
    refusedWith("if (-e file.txt) echo yes\n", "tcsh", "tcsh/file-test");
    refusedWith("alias ll 'ls -l'\n", "tcsh", "tcsh/alias");
  });
});

describe("ksh/posix assoc, case glob, for-(( )), print", () => {
  test("typeset -A, index assign, print flags, for (( ))", () => {
    const src = "typeset -A m\nm[a]=1\necho ${m[a]}\n" +
      "print -n \"hi\"\nfor ((i=0;i<3;i++)); do echo $i; done\n";
    const ts = translate(src, "ksh", "typescript");
    expect(ts.code).toContain('m["a"] = 1');
    expect(ts.code).toContain('console.log("hi")');
    expect(ts.code).toContain("for (let i = 0; (i < 3); i += 1)");
    expect(constructs(ts)).toContain("ksh/print");
    const back = roundtrip(src, "ksh");
    expect(back).toContain("typeset -A m=()");
    expect(back).toContain("m[a]=1");
    expect(back).toContain("for (( i = 0; i < 3; i += 1 )); do");
    refusedWith("nameref ref=x\necho $ref\n", "ksh", "ksh/nameref");
  });
  test("posix case glob lowers; complex glob refuses", () => {
    const src = "case $x in\n hello|hi) echo hi ;;\n h*) echo h ;;\n" +
      " *) echo other ;;\nesac\n";
    const ts = translate(src, "posix-shell", "typescript");
    expect(ts.code).toContain('x.startsWith("h")');
    expect(constructs(ts)).toContain("posix-shell/case-glob");
    refusedWith("case $x in\n [a-z]) echo hi ;;\nesac\n",
      "posix-shell", "posix-shell/case-glob");
    refusedWith("case $x in\n a) echo a ;&\n b) echo b ;;\nesac\n",
      "ksh", "ksh/case-fallthrough");
  });
  test("readonly/export without value named, readonly emits", () => {
    const src = "readonly x=1\nexport PATH\necho $x\n";
    const ts = translate(src, "posix-shell", "typescript");
    expect(ts.code).toContain("const x = 1");
    expect(constructs(ts)).toContain("posix-shell/export");
    expect(roundtrip(src, "posix-shell")).toContain("readonly x=1");
  });
});

describe("oil YSH expressions", () => {
  test("list/dict/member/$[expr] round-trip", () => {
    const src = "var xs = ['a', 'b']\necho $[len(xs)]\n" +
      "var d = {a: 1, b: 2}\necho $[d.a]\nvar y = xs[0]\n";
    const ts = translate(src, "oil", "typescript");
    expect(ts.code).toContain('let xs = ["a", "b"]');
    expect(ts.code).toContain("xs.length");
    expect(ts.code).toContain("d.a");
    const back = roundtrip(src, "oil");
    expect(back).toContain('var xs = ["a", "b"]');
    expect(back).toContain("echo $[len(xs)]");
    expect(back).toContain("var d = {a: 1, b: 2}");
    expect(back).toContain("echo $[d.a]");
  });
  test("func/return concat/try round-trip", () => {
    const src = "func greet(name) {\n return \"hi \" ++ name\n}\n" +
      "var y = greet('bob')\ntry {\n echo hi\n}\n";
    const ts = translate(src, "oil", "typescript");
    expect(ts.code).toContain("function greet(name");
    expect(ts.code).toContain('return ("hi " + name)');
    expect(ts.code).toContain("try {");
    const back = roundtrip(src, "oil");
    expect(back).toContain("func greet(name) {");
    expect(back).toContain("try {");
  });
});

describe("batch delayed/prompt/if-i", () => {
  test("delayed !VAR!, setlocal named, if /i, echo.", () => {
    const src = "setlocal enabledelayedexpansion\r\nset x=1\r\n" +
      "echo !x!\r\nif /i \"%x%\"==\"hi\" echo hi\r\necho.\r\n";
    const ts = translate(src, "batch", "typescript");
    expect(ts.code).toContain("console.log(x)");
    expect(ts.code).toContain('x == "hi"');
    expect(constructs(ts)).toContain("batch/delayed-expansion");
    expect(constructs(ts)).toContain("batch/if-i");
  });
  test("set /p, shift, for-glob, %~dp0 refuse by name", () => {
    refusedWith("set /p name=Enter name: \r\n", "batch", "batch/set-prompt");
    refusedWith("shift\r\necho %1\r\n", "batch", "batch/shift");
    refusedWith("for %%f in (*.txt) do echo %%f\r\n", "batch", "batch/for-glob");
    refusedWith("echo %~dp0\r\n", "batch", "batch/arg-modifier");
    refusedWith("for /f %%a in (file.txt) do echo %%a\r\n",
      "batch", "batch/for-f");
  });
});

// MEGACOOK5 shells track: oil proc/var root cause + proc/var/function/
// loop/pipe/redirect lowering across bash/zsh/fish/powershell/nushell/
// elvish/xonsh/posix/ksh/oil/batch/expect. T1 bridged+named, T2 refused.
import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/index";

const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);
const refusedWith = (src: string, from: string, construct: string) => {
  const r = tryTranslate(src, from, "typescript");
  expect("refused" in r && r.refused, `${from} ${construct}`).toBe(true);
  if ("refused" in r) expect(constructs(r)).toContain(construct);
};

describe("oil proc/var (pre-existing failure root cause)", () => {
  test("proc params are named and round-trip, var/const/setvar", () => {
    const src = "proc greet (name) {\n  echo \"hi $name\"\n}\n" +
      "var x = 1 + 2\nconst y = 'hi'\nsetvar x = 5\n";
    const ts = translate(src, "oil", "typescript");
    expect(ts.code).toContain("function greet(name");
    expect(ts.code).toContain("const y");
    const back = translate(src, "oil", "oil");
    expect(back.code).toContain("proc greet (name) {");
    expect(back.code).toContain("var x = 1 + 2");
    expect(back.code).toContain('const y = "hi"');
    expect(back.code).toContain("setvar x = 5");
    // named params are not positional: no false T1
    expect(constructs(back)).not.toContain("oil/params");
  });
  test("YSH brace if/for/while", () => {
    const src = "var x = 3\nif (x > 2) {\n  echo big\n} else {\n  echo small\n}\n" +
      "for f in a b {\n  echo $f\n}\nwhile (x < 5) {\n  setvar x = 5\n}\n";
    const ts = translate(src, "oil", "typescript");
    expect(ts.code).toContain("if ((x > 2))");
    expect(ts.code).toContain('for (const f of ["a", "b"])');
    const back = translate(src, "oil", "oil");
    expect(back.code).toContain("if (x > 2) {");
    expect(back.code).toContain("for f in");
    expect(back.code).toContain("while (x < 5) {");
  });
});

describe("posix/ksh", () => {
  test("arithmetic assign, elif chain, one-line for", () => {
    const src = "x=1\nx=$((x + 2))\nif [ $x -gt 2 ]; then\n  echo big\n" +
      "elif [ $x -eq 2 ]; then\n  echo two\nelse\n  echo small\nfi\n" +
      "for f in a b; do echo $f; done\n";
    const ts = translate(src, "posix-shell", "typescript");
    expect(ts.code).toContain("x = (x + 2)");
    expect(ts.code).toContain('console.log("two")');
    expect(ts.code).toContain('for (const f of ["a", "b"])');
    expect(constructs(ts)).toContain("posix-shell/elif");
    const back = translate(src, "posix-shell", "posix-shell");
    expect(back.code).toContain("for f in a b; do");
  });
  test("ksh integer + (( )) arithmetic command", () => {
    const src = "integer n=1\n(( n += 2 ))\necho $n\n";
    const ts = translate(src, "ksh", "typescript");
    expect(ts.code).toContain("n += 2");
    expect(constructs(ts)).toContain("ksh/declare");
  });
  test("export is T1 named, pipe/redirect T2 named, and-or lifts T1", () => {
    const r = translate("export NAME=world\necho $NAME\n", "posix-shell", "typescript");
    expect(r.code).toContain('let NAME = "world"');
    expect(constructs(r)).toContain("posix-shell/export");
    refusedWith("ls | grep x\n", "posix-shell", "posix-shell/pipeline");
    refusedWith("echo hi > out.txt\n", "posix-shell", "posix-shell/pipeline");
    const ao = translate("make && echo ok\ncmd || exit 1\n",
      "posix-shell", "typescript");
    expect(ao.code).toContain("if (make())");
    expect(ao.code).toContain("if (!cmd())");
    expect(constructs(ao)).toContain("posix-shell/and-or");
    refusedWith("ls | grep x\n", "ksh", "ksh/pipeline");
    refusedWith("ls | grep x\n", "oil", "oil/pipeline");
  });
});

describe("bash/zsh/fish", () => {
  test("bash bare words are strings, not variables", () => {
    const src = "name=world\nexport NAME=world\ngreet() {\n  local msg=hi\n" +
      "  echo $msg\n}\ngreet world\nxs=(a b c)\necho ${xs[1]}\n";
    const ts = translate(src, "bash", "typescript");
    expect(ts.code).toContain('let name = "world"');
    expect(ts.code).toContain('greet("world")');
    expect(ts.code).toContain('let xs = ["a", "b", "c"]');
    expect(ts.code).toContain("xs[1]");
    const back = translate(src, "bash", "bash");
    expect(back.code).toContain('greet "world"');
    refusedWith("echo hi > out.txt\n", "bash", "bash/operator");
    refusedWith("ls | grep x\n", "bash", "bash/operator");
  });
  test("zsh typeset -i, (( )), one-line for", () => {
    const src = "typeset -i n=2\nx=1\n(( x += 2 ))\necho $x\n" +
      "for f in a b; do echo $f; done\n";
    const ts = translate(src, "zsh", "typescript");
    expect(ts.code).toContain("x += 2");
    expect(ts.code).toContain('for (const f of ["a", "b"])');
    expect(constructs(ts)).toContain("zsh/declare");
    refusedWith("echo hi > out.txt\n", "zsh", "zsh/pipeline");
  });
  test("fish --argument-names (was a hang), for word list", () => {
    const src = "function greet --argument-names msg\n  echo $msg\nend\n" +
      "greet hi\nfor f in a b c\n  echo $f\nend\n";
    const ts = translate(src, "fish", "typescript");
    expect(ts.code).toContain("function greet(msg");
    expect(ts.code).toContain('for (const f of ["a", "b", "c"])');
    refusedWith("ls | grep x\n", "fish", "fish/operator");
    refusedWith("echo hi > out.txt\n", "fish", "fish/operator");
  });
});

describe("powershell/nushell/elvish/xonsh", () => {
  test("powershell function/foreach/compound, redirect+pipe T2", () => {
    const src = "function Greet { param($msg) Write-Host $msg }\n" +
      "$name = 'world'\nforeach ($f in @('a','b')) { Write-Host $f }\n" +
      "$x = 1\n$x += 2\n";
    const ts = translate(src, "powershell", "typescript");
    expect(ts.code).toContain("function Greet(msg");
    expect(ts.code).toContain("x += 2");
    // bare > is redirection in PowerShell (-gt is comparison): refuse
    refusedWith("Write-Host hello > out.txt\n", "powershell", "powershell/redirect");
    refusedWith("Get-ChildItem | Out-File x.txt\n", "powershell", "powershell/pipeline");
  });
  test("nushell let/mut, compound, one-line if/else, list for", () => {
    const src = "let x = 1\nmut y = 2\n$y += 3\nprint $y\n" +
      "if $y > 2 { print big } else { print small }\n" +
      "for f in [a b] {\n  print $f\n}\ndef greet [msg] {\n  print $msg\n}\n";
    const ts = translate(src, "nushell", "typescript");
    expect(ts.code).toContain("const x = 1");
    expect(ts.code).toContain("y += 3");
    expect(ts.code).toContain('for (const f of ["a", "b"])');
    const back = translate(src, "nushell", "nushell");
    expect(back.code).toContain("let x = 1");
    expect(back.code).toContain("mut y = 2");
    expect(back.code).toContain("for $f in [a b]");
    refusedWith("ls | where name =~ x\n", "nushell", "nushell/pipeline");
  });
  test("elvish fn/var/set, prefix comparison, list for", () => {
    const src = "fn greet {|msg|\n  put $msg\n}\nvar x = 1\nset x = 2\n" +
      "if (> $x 0) { put pos } else { put neg }\nfor f [a b] {\n  put $f\n}\n";
    const ts = translate(src, "elvish", "typescript");
    expect(ts.code).toContain("function greet(msg");
    expect(ts.code).toContain("if ((x > 0))");
    expect(ts.code).toContain('for (const f of ["a", "b"])');
    const back = translate(src, "elvish", "elvish");
    expect(back.code).toContain("if (> $x 0) {");
    expect(back.code).toContain("for f [a b]");
    refusedWith("ls | each {|x| put $x }\n", "elvish", "elvish/pipeline");
  });
  test("xonsh def/for/if, pipe T2", () => {
    const src = "def greet(msg):\n    print(msg)\nname = 'world'\n" +
      "for f in ['a', 'b']:\n    print(f)\nif name == 'world':\n    print('yes')\n";
    const ts = translate(src, "xonsh", "typescript");
    expect(ts.code).toContain("function greet(msg");
    const back = translate(src, "xonsh", "xonsh");
    expect(back.code).toContain("def greet(msg):");
    refusedWith("ls | grep x\n", "xonsh", "xonsh/pipeline");
  });
});

describe("batch/expect", () => {
  test("batch set /a arithmetic, if GTR, for %%f", () => {
    const src = "@echo off\r\nset /a X=1+2\r\necho %X%\r\n" +
      "if %X% GTR 2 echo big\r\nfor %%f in (a b) do echo %%f\r\n";
    const ts = translate(src, "batch", "typescript");
    expect(ts.code).toContain("let X = (1 + 2)");
    expect(ts.code).toContain("if ((X > 2))");
    expect(ts.code).toContain('for (const f of ["a", "b"])');
    const back = translate(src, "batch", "batch");
    expect(back.code).toContain("set /a X=1 + 2");
    expect(back.code).toContain("if %X% GTR 2");
    refusedWith("dir | findstr x\r\n", "batch", "batch/pipeline");
  });
  test("expect proc/set/foreach/if/while/incr", () => {
    const src = "proc login {user} {\n  send \"$user\\r\"\n}\n" +
      "set name world\nputs $name\n" +
      "if {$name eq \"world\"} {\n  puts yes\n} else {\n  puts no\n}\n" +
      "foreach f {a b} {\n  puts $f\n}\nset i 0\nwhile {$i < 3} {\n  incr i\n}\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain("function login(user");
    expect(ts.code).toContain("console.log(name)");
    expect(ts.code).toContain('for (const f of ["a", "b"])');
    expect(ts.code).toContain("i += 1");
    const back = translate(src, "expect", "expect");
    expect(back.code).toContain("proc login {user} {");
    expect(back.code).toContain("foreach f {a b} {");
    expect(back.code).toContain("incr i");
  });
});

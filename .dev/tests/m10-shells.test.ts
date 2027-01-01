// M10 shells+formats track: zsh subscript/brace/printf/elif-inline,
// nushell pipeline stages/if-expr/each, elvish concat, xonsh listcomp,
// plus awk inline print/builtins, tcl list/dict/string, coffee implicit
// calls, matlab end/slice/strcat, BASIC numbered lines, AppleScript
// dialog/say, Raku say-in-block, MoonScript print, VBA MsgBox.
// T1 bridged+named, T2 refused by name.
import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/index";

const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);
const refusedWith = (src: string, from: string, construct: string) => {
  const r = tryTranslate(src, from, "typescript");
  expect("refused" in r && r.refused, `${from} ${construct}`).toBe(true);
  if ("refused" in r) expect(constructs(r)).toContain(construct);
};

describe("zsh subscripts / arithmetic words / elif", () => {
  test("${xs[2]} is an index, not a literal string (was [^]] regex bug)", () => {
    const ts = translate("xs=(a b c)\necho ${xs[2]}\n", "zsh", "typescript");
    expect(ts.code).toContain("xs[1]");
    expect(ts.code).not.toContain('"${xs[2]}"');
  });
  test("negative index + subscript range are T1 slice/index", () => {
    const ts = translate(
      "xs=(a b c)\necho ${xs[-1]} ${xs[1,2]}\n", "zsh", "typescript");
    expect(ts.code).toContain("xs[(xs.length + -1)]");
    expect(ts.code).toContain("xs.slice(0, 2)");
    expect(constructs(ts)).toContain("zsh/negative-index");
    expect(constructs(ts)).toContain("zsh/subscript-range");
  });
  test("$(( 2 ** 10 )) with spaces is one argument", () => {
    const ts = translate(
      "echo $(( 2 ** 10 ))\nx=$(( (1 + 2) * 3 ))\necho $x\n",
      "zsh", "typescript");
    expect(ts.code).toContain("(2 ** 10)");
    expect(ts.code).toContain("((1 + 2) * 3)");
  });
  test("one-line if/elif/else with inline else body", () => {
    const ts = translate(
      "if (( x > 1 )); then echo big; elif (( x == 1 )); then echo one; else echo small; fi\n",
      "zsh", "typescript");
    expect(ts.code).toContain('console.log("big")');
    expect(ts.code).toContain('console.log("one")');
    expect(ts.code).toContain('console.log("small")');
    expect(ts.code).not.toContain("else(");
  });
  test("[[ a || b ]] && cmd and (( cond )) && cmd", () => {
    const ts = translate(
      "[[ $x == a || $x == b ]] && echo yes\n(( x > 3 )) && echo big\n",
      "zsh", "typescript");
    expect(ts.code).toContain('console.log("yes")');
    expect(ts.code).toContain('console.log("big")');
    expect(constructs(ts)).toContain("zsh/and-or");
  });
  test("brace expansion, print flag, printf format, ANSI-C quote", () => {
    const ts = translate(
      "echo {a,b,c} {1..3}\nprint -l a b\nprintf \"%s=%d\\n\" name 5\necho $'a\\tb'\n",
      "zsh", "typescript");
    expect(ts.code).toContain('console.log("a", "b", "c", 1, 2, 3)');
    expect(constructs(ts)).toContain("zsh/brace-expansion");
    expect(constructs(ts)).toContain("zsh/print-flag");
    expect(constructs(ts)).toContain("zsh/printf-format");
    expect(constructs(ts)).toContain("zsh/ansi-c-quote");
  });
  test("pipeline / trap still T2 named", () => {
    refusedWith("ls | grep x\n", "zsh", "zsh/pipeline");
    refusedWith("trap 'echo bye' EXIT\n", "zsh", "zsh/trap");
  });
});

describe("nushell pipeline / if-expr, elvish concat, xonsh listcomp", () => {
  test("pipeline stages: length, str upcase, where, each", () => {
    const ts = translate(
      "let xs = [1 2 3]\nprint ($xs | length)\n" +
      "let s = \"hi\" | str upcase\n" +
      "let big = $xs | where {|i| $i > 1 }\n" +
      "$xs | each {|i| print $i }\n",
      "nushell", "typescript");
    expect(ts.code).toContain("xs.length");
    expect(ts.code).toContain('"hi".toUpperCase()');
    expect(ts.code).toContain("xs.filter((i) => (i > 1))");
    expect(ts.code).toContain("for (const i of xs)");
    expect(constructs(ts)).toContain("nushell/pipeline-stage");
    expect(constructs(ts)).toContain("nushell/pipeline-each");
  });
  test("unknown pipeline stage refuses T2 by name", () => {
    refusedWith("let y = $xs | group-by name\n", "nushell",
      "nushell/pipeline");
  });
  test("if-expression is a ternary; $\"..\" works as print argument", () => {
    const ts = translate(
      "let y = if $x > 1 { 10 } else { 20 }\nprint $y\n",
      "nushell", "typescript");
    expect(ts.code).toContain("((x > 1) ? 10 : 20)");
    const greet = translate(
      "def greet [name: string] { print $\"hi ($name)\" }\ngreet bob\n",
      "nushell", "typescript");
    expect(greet.code).toContain("`hi ${name}`");
  });
  test("elvish quoted+var concatenation is interpolation", () => {
    const ts = translate(
      "fn greet {|name| put \"hi \"$name }\ngreet bob\n",
      "elvish", "typescript");
    expect(ts.code).toContain("`hi ${name}`");
  });
  test("xonsh list comprehension is filter+map; dict comp T2", () => {
    const ts = translate(
      "y = [i * 2 for i in xs if i > 0]\nprint(y)\n",
      "xonsh", "typescript");
    expect(ts.code).toContain("xs.filter((i) => (i > 0)).map((i) => (i * 2))");
    expect(constructs(ts)).toContain("xonsh/list-comprehension");
    refusedWith("d = {k: v for k in xs}\n", "xonsh", "xonsh/dict-comprehension");
  });
});

describe("awk / tcl / coffeescript (more-langs)", () => {
  test("awk inline print in BEGIN + toupper/substr builtins", () => {
    const ts = translate(
      "BEGIN { x = 5; print x; print toupper(\"hi\"); " +
      "print substr(\"hello\", 2, 3) }\n", "awk", "typescript");
    expect(ts.code).toContain("console.log(x)");
    expect(ts.code).toContain('"hi".toUpperCase()');
    expect(ts.code).toContain('"hello".slice(1, (1 + 3))');
    expect(ts.code).not.toContain("print;");
  });
  test("awk bare print is T2 named (record)", () => {
    refusedWith("BEGIN { print }\n", "awk", "awk/print-record");
  });
  test("tcl list literal, lindex end, lappend, string/dict subcommands", () => {
    const ts = translate(
      "set xs {a b c}\nputs [lindex $xs 0]\nputs [lindex $xs end]\n" +
      "lappend xs d\nputs [string toupper hello]\n" +
      "set d [dict create a 1 b 2]\nputs [dict get $d a]\n",
      "tcl", "typescript");
    expect(ts.code).toContain('let xs = ["a", "b", "c"]');
    expect(ts.code).toContain("xs[0]");
    expect(ts.code).toContain("xs[(xs.length - 1)]");
    expect(ts.code).toContain('xs.push("d")');
    expect(ts.code).toContain('"hello".toUpperCase()');
    expect(ts.code).toContain('d["a"]');
    expect(constructs(ts)).toContain("tcl/list-literal");
  });
  test("coffee implicit calls incl. nested and string arg", () => {
    const ts = translate(
      "x = 5\nconsole.log x\nconsole.log \"hi\"\n" +
      "add = (a, b) -> a + b\nconsole.log add 1, 2\n",
      "coffeescript", "typescript");
    expect(ts.code).toContain("console.log(x)");
    expect(ts.code).toContain('console.log("hi")');
    expect(ts.code).toContain("console.log(add(1, 2))");
  });
});

describe("matlab / basic / applescript / raku / moon / vba", () => {
  test("matlab xs(end), xs(1:2) slice, strcat", () => {
    const ts = translate(
      "xs = [1 2 3];\ndisp(xs(end))\ndisp(xs(1:2))\n" +
      "s = strcat('a', 'b');\ndisp(s)\n", "matlab", "typescript");
    expect(ts.code).toContain("xs[xs.length]");
    expect(ts.code).toContain("xs.slice(1, (2 + 1))");
    expect(ts.code).toContain('("a" + "b")');
    expect(constructs(ts)).toContain("matlab/end-index");
    expect(constructs(ts)).toContain("matlab/slice");
  });
  test("BASIC numbered lines lift; GOTO still T2", () => {
    const ts = translate(
      "10 PRINT \"HI\"\n20 X = 5\n30 PRINT X\n40 END\n",
      "basic", "typescript");
    expect(ts.code).toContain('console.log("HI")');
    expect(ts.code).toContain("console.log(X)");
    refusedWith("10 GOTO 30\n", "basic", "basic/goto");
  });
  test("AppleScript display dialog / say are print; tell T2", () => {
    const ts = translate(
      "set x to 5\ndisplay dialog \"hi\"\nsay \"yo\"\n",
      "applescript", "typescript");
    expect(ts.code).toContain('console.log("hi")');
    expect(ts.code).toContain('console.log("yo")');
    refusedWith("tell application \"Finder\"\nend tell\n",
      "applescript", "applescript/tell");
  });
  test("Raku say inside block, MoonScript print, VBA MsgBox", () => {
    expect(translate("my $x = 5;\nif $x > 3 { say \"big\"; }\n",
      "raku", "typescript").code).toContain('console.log("big")');
    expect(translate("x = 5\nprint x\n", "moonscript", "typescript").code)
      .toContain("console.log(x)");
    expect(translate(
      "Sub Main()\n  Dim x As Integer\n  x = 5\n  MsgBox x\nEnd Sub\n",
      "vba", "typescript").code).toContain("console.log(x)");
  });
});

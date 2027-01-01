// MEGACOOK7 shells track: case/switch, parameter expansion, test/glob,
// heredocs, and-or chains, arrays, string builtins across bash/fish/
// powershell/posix/ksh/oil/batch/expect. T1 bridged+named, T2 refused,
// own-emit round-trips T2-free for the supported constructs.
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

describe("bash case / param expansion / test", () => {
  test("case alternates + default -> if chain, round-trips", () => {
    const src = "x=hello\ncase $x in\n  hello|hi) echo hi ;;\n" +
      "  *) echo other ;;\nesac\n";
    const ts = translate(src, "bash", "typescript");
    expect(ts.code).toContain('x == "hello"');
    expect(ts.code).toContain('console.log("other")');
    expect(constructs(ts)).toContain("bash/case");
    expect(roundtrip(src, "bash")).toContain("echo \"hi\"");
    refusedWith("case $x in\n  h*) echo hi ;;\nesac\n", "bash",
      "bash/case-glob");
  });
  test("${x:-d} ${x-d} ${x:+a} replace/substring/case, quoted too", () => {
    const src = "x=hello\na=${y:-def}\nb=${y-def}\nc=${x/l/L}\n" +
      "d=${x//l/L}\ne=${x:1:3}\nf=${x^^}\ng=${y:+alt}\n" +
      "echo \"${y:-def}\"\necho \"${x/l/L}\"\n";
    const ts = translate(src, "bash", "typescript");
    expect(ts.code).toContain('y || "def"');
    expect(ts.code).toContain('y ?? "def"');
    expect(ts.code).toContain('x.replace("l", "L")');
    expect(ts.code).toContain('x.replaceAll("l", "L")');
    expect(ts.code).toContain("x.slice(1, 4)");
    expect(ts.code).toContain("x.toUpperCase()");
    const back = roundtrip(src, "bash");
    expect(back).toContain('a="${y:-def}"');
    expect(back).toContain('b="${y-def}"');
    expect(back).toContain('c="${x/l/L}"');
    expect(back).toContain('d="${x//l/L}"');
    expect(back).toContain('e="${x:1:3}"');
    expect(back).toContain('f="${x^^}"');
  });
  test("param forms outside subset refuse by name, never parse-drop", () => {
    refusedWith("x=${x#pre}\n", "bash", "bash/param-expansion");
    refusedWith("x=${x:?need}\n", "bash", "bash/param-expansion");
    refusedWith("echo ${!x}\n", "bash", "bash/param-expansion");
    refusedWith("echo \"${x@Q}\"\n", "bash", "bash/param-expansion");
  });
  test("[[ glob ]], -z/-n, -a, file test T2", () => {
    const src = "if [[ $x == h* && -n $y ]]; then\n  echo yes\nfi\n" +
      "if [ -z \"$x\" ]; then\n  echo empty\nfi\n";
    const ts = translate(src, "bash", "typescript");
    expect(ts.code).toContain('x.startsWith("h")');
    expect(ts.code).toContain('y != ""');
    expect(ts.code).toContain('x == ""');
    expect(roundtrip(src, "bash")).toContain("[[");
    refusedWith("if [[ -f f.txt ]]; then echo yes; fi\n", "bash",
      "bash/file-test");
    refusedWith("if [[ $x =~ ^h ]]; then echo yes; fi\n", "bash",
      "bash/regex-test");
  });
  test("and-or chains, (( x++ )), assoc keys", () => {
    const src = "make && echo ok\ncmd || exit 1\nx=5\n(( x++ ))\n" +
      "(( ++x ))\necho $x\n";
    const ts = translate(src, "bash", "typescript");
    expect(ts.code).toContain("if (make())");
    expect(ts.code).toContain("if (!cmd())");
    expect(ts.code).toContain("x += 1");
    expect(constructs(ts)).toContain("bash/and-or");
    expect(roundtrip(src, "bash")).toContain("if make; then");
    const assoc = translate("declare -A m=([a]=1 [b]=2)\necho ${m[a]}\n",
      "bash", "typescript");
    expect(assoc.code).toContain("a: 1");
  });
  test("heredoc/herestring lower, other targets + getopts/shift/read T2", () => {
    const src = "cat <<EOF\nhello $name\nbye\nEOF\ncat <<< \"hi\"\n";
    const ts = translate(src, "bash", "typescript");
    expect(ts.code).toContain("hello ${name}");
    expect(constructs(ts)).toContain("bash/heredoc");
    const lit = translate("cat <<'EOF'\nliteral $name\nEOF\n",
      "bash", "typescript");
    expect(lit.code).toContain("literal $name");
    refusedWith("while getopts \"ab:\" opt; do echo $opt; done\n", "bash",
      "bash/getopts");
    refusedWith("f() {\n  shift\n  echo $1\n}\n", "bash", "bash/shift");
    refusedWith("read -p \"name: \" name\n", "bash", "bash/read");
    refusedWith("mysql <<EOF\nselect 1;\nEOF\n", "bash", "bash/heredoc");
    refusedWith("diff <(ls a) <(ls b)\n", "bash", "bash/process-sub");
    refusedWith("trap 'echo bye' EXIT\n", "bash", "bash/trap");
    refusedWith("select opt in a b; do echo $opt; done\n", "bash",
      "bash/select");
  });
});

describe("fish switch / string / contains", () => {
  test("switch literal + glob + default", () => {
    const src = "switch $x\n  case hello\n    echo hi\n" +
      "  case 'h*'\n    echo h\n  case '*'\n    echo other\nend\n";
    const ts = translate(src, "fish", "typescript");
    expect(ts.code).toContain('x == "hello"');
    expect(ts.code).toContain('x.startsWith("h")');
    expect(ts.code).toContain('console.log("other")');
    expect(roundtrip(src, "fish")).toContain("string match");
  });
  test("string upper/replace, test -n, contains; file test T2", () => {
    const src = "set y (string upper $x)\nset z (string replace -a l L $x)\n" +
      "if test -n \"$x\"\n  echo yes\nend\n" +
      "if contains a $xs\n  echo in\nend\n";
    const ts = translate(src, "fish", "typescript");
    expect(ts.code).toContain("x.toUpperCase()");
    expect(ts.code).toContain('x.replaceAll("l", "L")');
    expect(ts.code).toContain("xs.includes(\"a\")");
    const back = roundtrip(src, "fish");
    expect(back).toContain("(string upper $x)");
    expect(back).toContain("test -n");
    refusedWith("if test -f f.txt\n  echo yes\nend\n", "fish",
      "fish/file-test");
    refusedWith("argparse 'h/help' -- $argv\n", "fish", "fish/argparse");
  });
});

describe("powershell switch / try / operators", () => {
  test("switch + default, break stripped", () => {
    const src = "switch ($x) { 'a' { Write-Host 'hi'; break } " +
      "default { Write-Host 'other' } }\n";
    const ts = translate(src, "powershell", "typescript");
    expect(ts.code).toContain('x == "a"');
    expect(ts.code).toContain('console.log("other")');
    expect(roundtrip(src, "powershell")).toContain("-eq");
  });
  test("try/catch/finally and do-while lift (emit try is core-lowered T2)", () => {
    const ts = translate(
      "try { Write-Host 'hi' } catch { Write-Host 'err' } " +
      "finally { Write-Host 'done' }\n", "powershell", "typescript");
    expect(ts.code).toContain("try {");
    expect(ts.code).toContain("catch (_)");
    expect(ts.code).toContain("finally");
    const dw = translate("$i = 0\ndo { Write-Host $i; $i++ } " +
      "while ($i -lt 3)\n", "powershell", "typescript");
    expect(dw.code).toContain("while (true)");
    expect(constructs(dw)).toContain("powershell/do-while");
    expect(roundtrip("$i = 0\ndo { Write-Host $i; $i++ } " +
      "while ($i -lt 3)\n", "powershell")).toContain("while ($true)");
  });
  test("-like/-contains/-join, methods canonicalized", () => {
    const src = "if ($x -like 'h*') { Write-Host 'yes' }\n" +
      "if ($xs -contains 'a') { Write-Host 'in' }\n" +
      "$y = $xs -join ','\n$z = $s.ToUpper()\n$w = $s.Substring(1, 3)\n";
    const ts = translate(src, "powershell", "typescript");
    expect(ts.code).toContain('x.startsWith("h")');
    expect(ts.code).toContain('xs.includes("a")');
    expect(ts.code).toContain('xs.join(",")');
    expect(ts.code).toContain("s.toUpperCase()");
    expect(ts.code).toContain("s.slice(1, 4)");
    const back = roundtrip(src, "powershell");
    expect(back).toContain("$x.StartsWith(\"h\")");
    expect(back).toContain("$s.ToUpper()");
    expect(back).toContain("$s.Substring(1, 3)");
    refusedWith("if ($x -match '^h') { Write-Host 'y' }\n", "powershell",
      "powershell/regex-match");
    refusedWith("if ($x -is [string]) { Write-Host 'y' }\n", "powershell",
      "powershell/type-test");
  });
});

describe("posix/ksh/oil case / param / until / arrays", () => {
  test("posix case + ${y:-def} + -n + until (was silent/T2)", () => {
    const src = "x=hello\ncase $x in\n  hello|hi) echo hi ;;\n" +
      "  *) echo other ;;\nesac\ny=${z:-def}\n" +
      "if [ -n \"$x\" ]; then\n  echo yes\nfi\n" +
      "until [ $n -gt 3 ]; do\n  echo loop\n  n=$((n + 1))\ndone\n";
    const ts = translate(src, "posix-shell", "typescript");
    expect(ts.code).toContain('x == "hello"');
    expect(ts.code).toContain('z || "def"');
    expect(ts.code).toContain("while (!(n > 3))");
    const back = roundtrip(src, "posix-shell");
    expect(back).toContain("y=${z:-def}");
    expect(back).toContain("[ -n $x ]");
    refusedWith("x=${x/l/L}\n", "posix-shell", "posix-shell/param-replace");
    refusedWith("trap 'echo bye' EXIT\n", "posix-shell",
      "posix-shell/trap");
    refusedWith("if [ -f f.txt ]; then\n  echo yes\nfi\n", "posix-shell",
      "posix-shell/file-test");
  });
  test("ksh arrays/index/len/replace/case round-trip", () => {
    const src = "xs=(a b c)\necho ${xs[1]}\necho ${#xs[@]}\n" +
      "y=${x/l/L}\ncase $x in\n  hello) echo hi ;;\nesac\n";
    const ts = translate(src, "ksh", "typescript");
    expect(ts.code).toContain('let xs = ["a", "b", "c"]');
    expect(ts.code).toContain("xs[1]");
    expect(ts.code).toContain("xs.length");
    const back = roundtrip(src, "ksh");
    expect(back).toContain("xs=(a b c)");
    expect(back).toContain("echo ${xs[1]}");
    expect(back).toContain("y=${x/l/L}");
  });
  test("oil case + posix heredoc", () => {
    const ts = translate("case $x in\n  hello) echo hi ;;\n" +
      "  *) echo other ;;\nesac\n", "oil", "typescript");
    expect(ts.code).toContain('x == "hello"');
    const hd = translate("cat <<EOF\nhello $name\nbye\nEOF\n",
      "posix-shell", "typescript");
    expect(hd.code).toContain("hello ${name}");
    expect(constructs(hd)).toContain("posix-shell/heredoc");
  });
});

describe("batch blocks / defined / substring", () => {
  test("set interp/substring/replace, == spacing, defined, blocks", () => {
    const src = "@echo off\r\nset X=hello\r\nset Y=%X%\r\n" +
      "set Z=%X:~0,3%\r\nset W=%X:l=L%\r\n" +
      "if \"%X%\"==\"hello\" echo hi\r\nif defined X echo yes\r\n" +
      "if %X%==hello (\r\n  echo big\r\n) else (\r\n  echo small\r\n)\r\n" +
      "for %%f in (a b) do (\r\n  echo %%f\r\n)\r\n";
    const ts = translate(src, "batch", "typescript");
    expect(ts.code).toContain("let Y = X");
    expect(ts.code).toContain("X.slice(0, 3)");
    expect(ts.code).toContain('X.replaceAll("l", "L")');
    expect(ts.code).toContain('X == "hello"');
    expect(ts.code).toContain("X != null");
    expect(ts.code).toContain('console.log("small")');
    expect(ts.code).toContain('for (const f of ["a", "b"])');
    const back = roundtrip(src, "batch");
    expect(back).toContain("set Z=%X:~0,3%");
    expect(back).toContain("if defined X");
    expect(back).toContain("echo %%f");
    refusedWith("if exist f.txt echo yes\r\n", "batch", "batch/exist");
  });
});

describe("expect switch / list / string / catch", () => {
  test("list, llength/lindex, string toupper, append/lappend, switch", () => {
    const src = "set xs {a b}\nputs [llength $xs]\nputs [lindex $xs 0]\n" +
      "set s hello\nputs [string toupper $s]\nlappend xs c\n" +
      "append s world\nswitch $s {\n  hello { puts hi }\n" +
      "  default { puts other }\n}\n";
    const ts = translate(src, "expect", "typescript");
    expect(ts.code).toContain('let xs = ["a", "b"]');
    expect(ts.code).toContain("xs.length");
    expect(ts.code).toContain("xs[0]");
    expect(ts.code).toContain("s.toUpperCase()");
    expect(ts.code).toContain('xs.push("c")');
    expect(ts.code).toContain('s == "hello"');
    const back = roundtrip(src, "expect");
    expect(back).toContain("set xs {a b}");
    expect(back).toContain("[llength $xs]");
    expect(back).toContain("lappend xs");
  });
  test("catch lifts to try (own-emit try is core-lowered T2)", () => {
    const ts = translate("catch { puts risky } msg\n",
      "expect", "typescript");
    expect(ts.code).toContain("try {");
    expect(ts.code).toContain("catch (msg)");
  });
});

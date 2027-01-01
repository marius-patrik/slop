// MEGACOOK8 shells track: zsh case/for-c/repeat/param-expansion/and-or/
// set/trap, nushell match/try/range/record/interp, elvish try/map/each/
// prefix-arith, xonsh try/match/f-string/append, fish set -a/-p/string
// sub-join-split/and-or-not, powershell bitwise/range/if-expr/trap,
// posix set/and-or/one-line-fn. T1 bridged+named, T2 refused by name,
// own-emit round-trips where the preset owns the form (try emit is
// core-lowered T2 for these presets, like powershell/expect before).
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

describe("zsh case / for-c / repeat / function", () => {
  test("case alternates + glob + default, round-trips as if chain", () => {
    const src = "x=hello\ncase $x in\n  hello|hi) echo hi ;;\n" +
      "  h*) echo h ;;\n  *) echo other ;;\nesac\n";
    const ts = translate(src, "zsh", "typescript");
    expect(ts.code).toContain('x == "hello"');
    expect(ts.code).toContain('x.startsWith("h")');
    expect(ts.code).toContain('console.log("other")');
    expect(constructs(ts)).toContain("zsh/case");
    expect(roundtrip(src, "zsh")).toContain('[[ "$x" == h* ]]');
    refusedWith("case $x in\n  [a-z]) echo hi ;;\nesac\n", "zsh",
      "zsh/case-glob");
  });
  test("for ((;;)), repeat, one-line function, fn after top stmts", () => {
    const src = "echo start\nfunction greet { local msg=$1; echo $msg; }\n" +
      "greet hi\nfor ((i=0;i<3;i++)); do echo $i; done\n" +
      "repeat 2; do echo hi; done\n";
    const ts = translate(src, "zsh", "typescript");
    expect(ts.code).toContain("function greet(arg1");
    expect(ts.code).toContain("for (let i = 0; (i < 3); i += 1)");
    expect(constructs(ts)).toContain("zsh/repeat");
    const back = roundtrip(src, "zsh");
    expect(back).toContain("for (( i = 0; (i < 3); i += 1 )); do");
    expect(back).toContain("greet()");
  });
});

describe("zsh arrays/maps/param expansion/arith", () => {
  test("1-based index, len, append, assoc map", () => {
    const src = "xs=(a b c)\necho $xs[2]\necho ${#xs}\nxs+=(d)\n" +
      "typeset -A m=(a 1 b 2)\necho $m[a]\n";
    const ts = translate(src, "zsh", "typescript");
    expect(ts.code).toContain("xs[1]");
    expect(ts.code).toContain("xs.length");
    expect(ts.code).toContain('xs.push("d")');
    expect(ts.code).toContain("a: 1");
    expect(ts.code).toContain('m["a"]');
    const back = roundtrip(src, "zsh");
    expect(back).toContain('echo "${xs[2]}"');
    expect(back).toContain('xs+=("d")');
    expect(back).toContain("typeset -A m=");
  });
  test("${y:-d} replace/case-modifier; ${x:?} refuses by name", () => {
    const src = "x=hello\ny=${z:-def}\nw=${x/l/L}\necho ${x:u}\n" +
      "echo \"hi ${name:-anon}\"\n";
    const ts = translate(src, "zsh", "typescript");
    expect(ts.code).toContain('z || "def"');
    expect(ts.code).toContain('x.replace("l", "L")');
    expect(ts.code).toContain("x.toUpperCase()");
    expect(constructs(ts)).toContain("zsh/param-default");
    refusedWith("echo ${name:?need}\n", "zsh", "zsh/param-expansion");
    refusedWith("echo ${x#pre}\n", "zsh", "zsh/param-expansion");
  });
  test("[[ glob && -n ]], $(( ** )), ternary; file test T2", () => {
    const src = "if [[ $x == h* && -n $y ]]; then echo yes; fi\n" +
      "x=$(( 2 ** 3 ))\ny=$(( x > 2 ? 1 : 0 ))\n";
    const ts = translate(src, "zsh", "typescript");
    expect(ts.code).toContain('x.startsWith("h")');
    expect(ts.code).toContain('y != ""');
    expect(ts.code).toContain("(2 ** 3)");
    expect(roundtrip(src, "zsh")).toContain('[[ "$x" == h* ]]');
    refusedWith("if [[ -f f.txt ]]; then echo yes; fi\n", "zsh",
      "zsh/file-test");
    refusedWith("if [[ $x =~ ^h ]]; then echo yes; fi\n", "zsh",
      "zsh/regex-test");
  });
  test("and-or lifts, set -e T1 named, trap/select T2 named", () => {
    const src = "set -e\nmake && echo ok\ncmd || exit 1\n";
    const ts = translate(src, "zsh", "typescript");
    expect(ts.code).toContain("if (make())");
    expect(ts.code).toContain("if (!cmd())");
    expect(constructs(ts)).toContain("zsh/set");
    expect(constructs(ts)).toContain("zsh/and-or");
    refusedWith("trap 'echo bye' EXIT\n", "zsh", "zsh/trap");
    refusedWith("select opt in a b; do echo $opt; done\n", "zsh",
      "zsh/select");
    refusedWith("ls | grep x\n", "zsh", "zsh/pipeline");
    refusedWith("echo hi > out.txt\n", "zsh", "zsh/pipeline");
  });
});

describe("nushell match / try / range / record / interp", () => {
  test("match alternates + default (one-line and multi-line)", () => {
    const src = "match $x { 'a' => { print hi }, " +
      "'b' | 'c' => { print yo }, _ => { print other } }\n";
    const ts = translate(src, "nushell", "typescript");
    expect(ts.code).toContain('x == "a"');
    expect(ts.code).toContain('x == "c"');
    expect(constructs(ts)).toContain("nushell/match");
    expect(roundtrip(src, "nushell")).toContain('if ($x == "a")');
    const multi = translate(
      "match $x {\n  'a' => { print hi }\n  _ => { print other }\n}\n",
      "nushell", "typescript");
    expect(multi.code).toContain('console.log("other")');
    refusedWith("match $x { $y => { print $y } }\n", "nushell",
      "nushell/match-pattern");
  });
  test("try/catch lifts (own-emit try is core-lowered T2)", () => {
    const ts = translate("try { print hi } catch { print err }\n",
      "nushell", "typescript");
    expect(ts.code).toContain("try {");
    expect(ts.code).toContain('console.log("err")');
    const multi = translate(
      "try {\n  print hi\n} catch {\n  print err\n}\n",
      "nushell", "typescript");
    expect(multi.code).toContain("catch");
  });
  test("while/for-range/loop one-line, list/record/cell/interp/def", () => {
    const src = "mut i = 0\nwhile $i < 3 { $i += 1 }\n" +
      "for f in 1..3 { print $f }\nloop { print hi; break }\n" +
      "let xs = [a b c]\nprint $xs.0\nlet m = {a: 1, b: 2}\nprint $m.a\n" +
      "let y = $\"hi ($name)\"\ndef greet [msg: string] { print $msg }\n" +
      "greet hi\n";
    const ts = translate(src, "nushell", "typescript");
    expect(ts.code).toContain("while ((i < 3))");
    expect(ts.code).toContain("for (const f of [1, 2, 3])");
    expect(ts.code).toContain("while (true)");
    expect(ts.code).toContain('const xs = ["a", "b", "c"]');
    expect(ts.code).toContain("xs[0]");
    expect(ts.code).toContain("m.a");
    expect(ts.code).toContain("`hi ${name}`");
    expect(constructs(ts)).toContain("nushell/range");
    const back = roundtrip(src, "nushell");
    expect(back).toContain("let xs = [a b c]");
    expect(back).toContain("print $xs.0");
    expect(back).toContain("let m = {a: 1, b: 2}");
    expect(back).toContain('let y = $"hi ($name)"');
    expect(back).toContain("def greet [msg: string]");
  });
  test("else-if chain, ** // mod, in-contains; pipeline T2", () => {
    const src = "if $x == 'a' { print hi } else if $x == 'b' " +
      "{ print yo } else { print other }\nlet x = 2 ** 3\n" +
      "let z = 7 mod 3\nif 'a' in $xs { print yes }\n";
    const ts = translate(src, "nushell", "typescript");
    expect(ts.code).toContain('x == "b"');
    expect(ts.code).toContain("(2 ** 3)");
    expect(ts.code).toContain("(7 % 3)");
    expect(ts.code).toContain("xs.includes");
    refusedWith("ls | where name =~ x\n", "nushell", "nushell/pipeline");
    refusedWith("print hi o> out.txt\n", "nushell", "nushell/pipeline");
  });
});

describe("elvish try / map / prefix arith / each", () => {
  test("try/except/finally lifts", () => {
    const ts = translate(
      "try { put hi } except e { put err } finally { put done }\n",
      "elvish", "typescript");
    expect(ts.code).toContain("try {");
    expect(ts.code).toContain("catch (e)");
    expect(ts.code).toContain("finally");
  });
  test("list/index/count/map literal, round-trips", () => {
    const src = "var xs = [a b c]\nput $xs[0]\nput (count $xs)\n" +
      "var m = [&a=1 &b=2]\nput $m[a]\n";
    const ts = translate(src, "elvish", "typescript");
    expect(ts.code).toContain('let xs = ["a", "b", "c"]');
    expect(ts.code).toContain("xs.length");
    expect(ts.code).toContain('m["a"]');
    const back = roundtrip(src, "elvish");
    expect(back).toContain("var m = [&a=1 &b=2]");
    expect(back).toContain("put (count $xs)");
  });
  test("prefix arith, while one-line, elif chain, fn one-line, each", () => {
    const src = "var x = 0\nwhile (< $x 3) { set x = (+ $x 1) }\n" +
      "put (+ 1 2)\n" +
      "if (== $x a) { put hi } elif (== $x b) { put yo } " +
      "else { put other }\nfn greet {|msg| put $msg }\ngreet hi\n" +
      "each {|f| put $f } [a b]\n";
    const ts = translate(src, "elvish", "typescript");
    expect(ts.code).toContain("while ((x < 3))");
    expect(ts.code).toContain("console.log((1 + 2))");
    expect(ts.code).toContain('x == "b"');
    expect(ts.code).toContain("function greet(msg");
    expect(ts.code).toContain('for (const f of ["a", "b"])');
    expect(constructs(ts)).toContain("elvish/each");
    refusedWith("ls | each {|x| put $x }\n", "elvish", "elvish/pipeline");
  });
});

describe("xonsh try / match / f-string / append", () => {
  test("try/except/finally and match lift", () => {
    const ts = translate(
      "try:\n    print('hi')\nexcept Exception as e:\n    print('err')\n" +
      "finally:\n    print('done')\n", "xonsh", "typescript");
    expect(ts.code).toContain("try {");
    expect(ts.code).toContain("catch (e)");
    const m = translate(
      "match x:\n    case 'a':\n        print('hi')\n" +
      "    case 'b' | 'c':\n        print('yo')\n    case _:\n" +
      "        print('other')\n", "xonsh", "typescript");
    expect(m.code).toContain('x == "a"');
    expect(constructs(m)).toContain("xonsh/match");
    refusedWith("match x:\n    case y:\n        print(y)\n", "xonsh",
      "xonsh/match-pattern");
  });
  test("list/index/len/append/f-string/ternary round-trip", () => {
    const src = "xs = ['a', 'b']\nprint(xs[0])\nprint(len(xs))\n" +
      "xs.append('c')\nprint(f'hi {name}')\ny = x if x > 0 else 0\n";
    const ts = translate(src, "xonsh", "typescript");
    expect(ts.code).toContain("xs.length");
    expect(ts.code).toContain('xs.push("c")');
    expect(ts.code).toContain("`hi ${name}`");
    expect(ts.code).toContain("? x : 0");
    const back = roundtrip(src, "xonsh");
    expect(back).toContain('xs.append("c")');
    expect(back).toContain('print(f"hi {name}")');
    refusedWith("ls | grep x\n", "xonsh", "xonsh/pipeline");
  });
});

describe("fish append / string builtins / and-or-not", () => {
  test("set -a/-p are push/unshift, not overwrite", () => {
    const src = "set xs a b c\nset -a xs d\nset -p xs z\necho $xs[1]\n";
    const ts = translate(src, "fish", "typescript");
    expect(ts.code).toContain('xs.push("d")');
    expect(ts.code).toContain('xs.unshift("z")');
    const back = roundtrip(src, "fish");
    expect(back).toContain('set -a xs "d"');
    expect(back).toContain('set -p xs "z"');
  });
  test("string length/sub/join/split", () => {
    const src = "set y (string length $x)\n" +
      "set z (string sub -s 2 -l 3 $x)\nset j (string join , $xs)\n" +
      "set parts (string split , $s)\n";
    const ts = translate(src, "fish", "typescript");
    expect(ts.code).toContain("x.length");
    expect(ts.code).toContain("x.slice(1, 4)");
    expect(ts.code).toContain('xs.join(",")');
    expect(ts.code).toContain('s.split(",")');
    const back = roundtrip(src, "fish");
    expect(back).toContain("(string sub -s 2 -l 3 $x)");
    expect(back).toContain("(string join");
  });
  test("and/or/not chains, bare-word test RHS, trap T2", () => {
    const src = "make; and echo ok\ncmd; or exit 1\n" +
      "not test -z \"$x\"; and echo nonempty\n" +
      "if test $x = hello\n  echo hi\nend\n";
    const ts = translate(src, "fish", "typescript");
    expect(ts.code).toContain("if (make())");
    expect(ts.code).toContain("if (!cmd())");
    expect(ts.code).toContain('x == "hello"');
    expect(constructs(ts)).toContain("fish/and-or");
    refusedWith("trap 'echo bye' EXIT\n", "fish", "fish/trap");
  });
});

describe("powershell bitwise / range / if-expr / trap", () => {
  test("-shl/-shr/-band/-bnot round-trip", () => {
    const src = "$x = 2 -shl 3\n$y = 8 -shr 1\n$z = 5 -band 3\n" +
      "$w = -bnot $x\n";
    const ts = translate(src, "powershell", "typescript");
    expect(ts.code).toContain("(2 << 3)");
    expect(ts.code).toContain("(5 & 3)");
    expect(ts.code).toContain("~x");
    const back = roundtrip(src, "powershell");
    expect(back).toContain("-shl");
    expect(back).toContain("-bnot $x");
  });
  test("range expands T1, ErrorActionPreference T1, subexpr interp", () => {
    const src = "foreach ($f in 1..3) { Write-Host $f }\n" +
      "$ErrorActionPreference = 'Stop'\n" +
      "Write-Host \"hi $name and $($x + 1)\"\n";
    const ts = translate(src, "powershell", "typescript");
    expect(ts.code).toContain("for (const f of [1, 2, 3])");
    expect(ts.code).toContain("${(x + 1)}");
    expect(constructs(ts)).toContain("powershell/range");
    expect(constructs(ts)).toContain("powershell/error-action");
    refusedWith("foreach ($f in 1..$n) { Write-Host $f }\n",
      "powershell", "powershell/range");
  });
  test("if-expression assignment; trap T2 named", () => {
    const ts = translate("$y = if ($x -gt 0) { 1 } else { 0 }\n",
      "powershell", "typescript");
    expect(ts.code).toContain("? 1 : 0");
    expect(constructs(ts)).toContain("powershell/if-expr");
    refusedWith("trap { Write-Host 'err' }\n", "powershell",
      "powershell/trap");
  });
});

describe("posix set / and-or / one-line fn / arith", () => {
  test("set -e T1, and-or lifts, exit is return", () => {
    const src = "set -e\necho hi\ncmd || exit 1\nmake && echo ok\n";
    const ts = translate(src, "posix-shell", "typescript");
    expect(ts.code).toContain("if (!cmd())");
    expect(ts.code).toContain("return 1");
    expect(constructs(ts)).toContain("posix-shell/set");
    expect(constructs(ts)).toContain("posix-shell/and-or");
    refusedWith("trap 'echo bye' EXIT\n", "posix-shell",
      "posix-shell/trap");
    refusedWith("ls | grep x\n", "posix-shell", "posix-shell/pipeline");
  });
  test("one-line fn recovers params, ${#name} emits without [@]", () => {
    const src = "greet() { echo \"hi $1\"; }\ngreet world\n" +
      "x=${#name}\necho $x\n";
    const ts = translate(src, "posix-shell", "typescript");
    expect(ts.code).toContain("function greet(arg1");
    expect(ts.code).toContain("name.length");
    const back = roundtrip(src, "posix-shell");
    expect(back).toContain('local arg1="$1"');
    expect(back).toContain("x=${#name}");
    expect(back).not.toContain("${#name[@]}");
  });
  test("ksh **/ternary/shift arith; posix ** T2 named", () => {
    const ts = translate(
      "x=$(( 2 ** 3 ))\ny=$(( x > 2 ? 1 : 0 ))\nz=$(( x << 1 ))\n",
      "ksh", "typescript");
    expect(ts.code).toContain("(2 ** 3)");
    expect(ts.code).toContain("? 1 : 0");
    expect(ts.code).toContain("(x << 1)");
    refusedWith("x=$(( 2 ** 3 ))\n", "posix-shell", "posix-shell/pow");
  });
  test("bash and-or group refuses by name, not parse error", () => {
    refusedWith("cmd || { echo fail; exit 1; }\n", "bash",
      "bash/and-or-group");
  });
});

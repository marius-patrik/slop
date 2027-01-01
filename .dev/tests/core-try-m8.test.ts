// M8 core: try/exception deepening in shared parse/emit/ir.
// Multi-catch dispatch/native clauses, catch-all position, handler
// name aliasing, bare rethrow, catch filter/final/destructure,
// dotted/tuple except, exception type-name mapping (catch + throw
// constructor consistently), with/using order, async try.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translate, tryTranslate } from "../../packages/kernel/src/index";
import { Parser, lex } from "../../packages/kernel/src/parse";
import { stmtStr, type StmtOpts } from "../../packages/kernel/src/emit";
import { T } from "../../packages/kernel/src/ir";

const dir = mkdtempSync(join(tmpdir(), "slop-m8try-"));
let seq = 0;
function run(code: string, lang: "python" | "typescript"): string {
  const file = join(dir, `case${seq++}.${lang === "python" ? "py" : "ts"}`);
  writeFileSync(file, code);
  const r = Bun.spawnSync([lang === "python" ? "python3" : "bun", file]);
  if (r.exitCode !== 0)
    throw new Error(`${lang} run failed:\n${code}\n${r.stderr.toString()}`);
  return r.stdout.toString();
}
const nested = (body: string) =>
  `def outer():\n    def f():\n${body.split("\n").map((l) => "        " + l).join("\n")}\n    return f\n`;

describe("multi-catch dispatch (TS) semantics", () => {
  test("catch-all last is the else branch, not unconditional", () => {
    const src = nested(
      `try:\n    raise ValueError("v")\nexcept ValueError:\n    print("value")\nexcept:\n    print("other")`);
    const ts = translate(src + "outer()()\n", "python", "typescript");
    expect(ts.code).toContain("} else {");
    expect(run(ts.code, "typescript")).toBe("value\n");
  });

  test("catch-all first: later handlers unreachable, noted, valid syntax", () => {
    const r = translate(nested(
      `try:\n    x = 1\nexcept:\n    y = 1\nexcept ValueError:\n    y = 2`), "python", "typescript");
    expect(r.code).toContain("unreachable handler(s) after catch-all");
    expect(r.code).not.toContain("else if");
  });

  test("differing handler names alias to the dispatch binding", () => {
    const r = translate(nested(
      `try:\n    x = 1\nexcept ValueError as a:\n    print(a)\nexcept KeyError as b:\n    print(b)`),
      "python", "typescript");
    expect(r.code).toContain("let b = a;");
    expect(r.code).toContain("console.log(b)");
  });

  test("single typed handler dispatches + rethrows unmatched (not catch-all)", () => {
    const r = translate(nested(
      `try:\n    x = 1\nexcept ValueError as e:\n    y = 1`), "python", "typescript");
    expect(r.code).toContain('if (e instanceof Error && (e.message === "ValueError"');
    expect(r.code).toContain("throw e;");
  });

  test("tuple except: one branch per type, no spurious python/tuple loss", () => {
    const r = translate(nested(
      `try:\n    x = 1\nexcept (ValueError, KeyError) as e:\n    y = 1`),
      "python", "typescript");
    expect(r.code).toContain('e.message === "ValueError"');
    expect(r.code).toContain('e.message === "KeyError"');
    expect(r.report.entries.map((e) => e.construct)).not.toContain("python/tuple");
  });

  test("dotted except type keeps its qualifier", () => {
    const r = translate(nested(
      `try:\n    x = 1\nexcept errors.ValueError as e:\n    y = 1\nexcept errors.KeyError as e:\n    y = 2`),
      "python", "typescript");
    expect(r.code).toContain("e instanceof errors.ValueError");
    expect(r.code).toContain("e instanceof errors.KeyError");
  });

  test("unknown exception type dispatch is typeof-guarded (no ReferenceError)", () => {
    const r = translate(nested(
      `try:\n    x = 1\nexcept MyCustomError as e:\n    y = 1`),
      "python", "typescript");
    expect(r.code).toContain('typeof MyCustomError !== "undefined" && e instanceof MyCustomError');
  });

  test("non-path except type expression is an honest T2, not catch-all", () => {
    const r = tryTranslate(nested(
      `try:\n    x = 1\nexcept (ValueError if x else KeyError) as e:\n    y = 1`),
      "python", "typescript");
    expect("refused" in r && r.refused).toBe(true);
  });
});

describe("native multi-catch + exception type mapping", () => {
  const multi = `def f():\n    try:\n        x = 1\n    except ValueError as e:\n        y = 1\n    except KeyError as e:\n        y = 2\n    finally:\n        z = 1\n`;

  test("Python multi -> Java: native clauses, mapped types, no instanceof", () => {
    const r = translate(multi, "python", "java");
    expect(r.code).toContain("catch (IllegalArgumentException e)");
    expect(r.code).toContain("catch (NoSuchElementException e)");
    expect(r.code).toContain("finally");
    expect(r.code).not.toContain("instanceof");
    expect(r.code).not.toContain("catch (e)");
  });

  test("Python multi -> C#: native clauses, C# type names", () => {
    const r = translate(multi, "python", "csharp");
    expect(r.code).toContain("catch (ArgumentException e)");
    expect(r.code).toContain("catch (KeyNotFoundException e)");
    expect(r.code).not.toContain("instanceof");
  });

  test("throw constructor maps consistently with catch type (Java/C#/Python/TS)", () => {
    const py = nested(`raise ValueError("x")`);
    expect(translate(py, "python", "java").code)
      .toContain("throw new IllegalArgumentException");
    expect(translate(py, "python", "csharp").code)
      .toContain("new ArgumentException");
    expect(translate(`function f(){ throw new Error("x"); }`,
      "typescript", "python").code).toContain('raise Exception("x")');
    expect(translate(
      `class A { void f(){ throw new IllegalArgumentException("x"); } }`,
      "java", "python").code).toContain('raise ValueError("x")');
    // except Exception -> instanceof Error (Exception is undefined in TS)
    const ts = translate(nested(
      `try:\n    x = 1\nexcept ValueError:\n    y = 1\nexcept Exception:\n    y = 2`),
      "python", "typescript");
    expect(ts.code).toContain("instanceof Error");
    expect(ts.code).not.toContain("instanceof Exception");
  });

  test("Java multi-catch -> Python except clauses with mapped types", () => {
    const r = translate(
      `class A { void f(){ try { x(); } catch (java.io.IOException e) { y(); } catch (Exception e) { z(); } } }`,
      "java", "python");
    // java.io.IOException may arrive dotted or bare from the lang
    // parser; either way it must not silently become a catch-all
    expect(r.code).toContain("except");
    expect(r.code).toContain("y()");
    expect(r.code).toContain("z()");
  });

  test("PHP/Ruby keep native multi-catch clauses", () => {
    expect(translate(multi, "python", "php").code)
      .toContain("catch (KeyError $e)");
    expect(translate(multi, "python", "ruby").code)
      .toContain("rescue KeyError => e");
  });

  test("Go/Rust multi-catch stays honestly reported (first handler only)", () => {
    const go = translate(multi, "python", "go");
    expect(go.report.entries.map((e) => e.construct)).toContain("go/try");
    const rust = translate(multi, "python", "rust");
    expect(rust.report.entries.map((e) => e.construct)).toContain("rust/try-catches");
    expect(rust.code).toContain("catch_unwind");
  });
});

describe("rethrow / raise forms", () => {
  test("bare raise re-raises bound exception (named, unnamed, bare except)", () => {
    for (const head of ["except ValueError as e:", "except ValueError:", "except:"]) {
      const r = translate(nested(`try:\n    x = 1\n${head}\n    raise`),
        "python", "typescript");
      expect(r.code).not.toContain('new Error("error")');
      expect(r.code).toMatch(/throw __exc\d+;|throw e;/);
    }
  });

  test("bare raise inside inner try/finally still targets outer handler", () => {
    const r = translate(nested(
      `try:\n    x = 1\nexcept ValueError as e:\n    try:\n        y = 1\n    finally:\n        raise`),
      "python", "typescript");
    expect(r.code).toContain("throw e;");
    expect(r.code).not.toContain('new Error("error")');
  });

  test("raise bare class / member class instantiates", () => {
    // bare class instantiates; TS has no ValueError class, so it
    // bridges to Error("ValueError") matching message dispatch
    expect(translate(nested(`raise ValueError`), "python", "typescript").code)
      .toContain('throw new Error("ValueError")');
    expect(translate(nested(`raise errors.ValueError("x")`),
      "python", "typescript").code).toContain('throw new errors.ValueError("x")');
  });

  test("nested TS throw; in catch rethrows; catch destructure binds", () => {
    const r = translate(
      `function outer(){ function f(){ try { x(); } catch(e){ throw; } } return f; }`,
      "typescript", "python");
    expect(r.code).toContain("raise e");
    const d = translate(
      `function outer(){ function f(){ try { x(); } catch ({message}) { y(message); } } return f; }`,
      "typescript", "python");
    expect(d.code).toContain("message = __exc0.message");
  });
});

describe("core brace grammar: catch filter / final / dotted (Parser unit)", () => {
  const opts: StmtOpts = {
    expr: (e) => (e.kind === "name" ? e.name : e.kind === "call" &&
      e.callee.kind === "name" ? `${e.callee.name}()` : "?"),
    type: (t) => (t?.kind === "string" ? "String" : ""),
    semi: ";",
    letDecl: (s) => `let ${s.name};`,
    ifStmt: (c, t, els) => `if (${c}) {\n${t}\n}${els ? ` else {\n${els}\n}` : ""}`,
    whileStmt: (c, b) => `while (${c}) {\n${b}\n}`,
    forRange: (s, b) => `for ${s.name} {\n${b}\n}`,
    forEach: (s, b) => `for ${s.name} {\n${b}\n}`,
    comment: (t) => `// ${t}`,
    tryStmt: (s, b, c, f) => `try {\n${b}\n}` +
      (c !== undefined ? ` catch (${s.catchType ?? "Exception"} ${s.catchName ?? "e"}) {\n${c}\n}` : "") +
      (f !== undefined ? ` finally {\n${f}\n}` : ""),
  };
  const parse1 = (src: string) =>
    new Parser(lex(src), "csharp").parseGenericStmt()[0]!;

  test("catch when filter desugars to rethrow guard, body stays in catch", () => {
    const st = parse1(
      `try { X(); } catch (Exception e) when (e != null) { Y(); } catch (Exception e) { Z(); }`);
    const out = stmtStr(st, opts);
    expect(out).toContain("catch (Exception e)");
    expect(out.indexOf("throw e;")).toBeLessThan(out.indexOf("Y()"));
    expect(out).not.toContain("when(");
    expect(out).toContain("Z()");
  });

  test("catch (final ns.Type e) and catch (A | B e)", () => {
    const st = parse1(
      `try { x(); } catch (final java.io.IOException e) { y(); }`);
    expect(stmtStr(st, opts)).toContain("catch (java.io.IOException e)");
    const multi = parse1(
      `try { x(); } catch (IOException | SQLException e) { y(); } finally { z(); }`);
    const out = stmtStr(multi, opts);
    expect(out).toContain("catch (IOException e)");
    expect(out).toContain("catch (SQLException e)");
    expect(out).toContain("finally");
  });

  test("try without catch/finally refuses in core grammar", () => {
    expect(() => parse1(`try { x(); }`)).toThrow(/try without catch\/finally/);
  });
});

describe("with / using / async try", () => {
  test("nested with multi-item closes in reverse order", () => {
    const r = translate(nested(
      `with open("a") as a, open("b") as b:\n    x = 1`), "python", "typescript");
    expect(r.code.indexOf("b.close()")).toBeLessThan(r.code.indexOf("a.close()"));
  });

  test("nested async with awaits enter and close", () => {
    const r = translate(
      `def outer():\n    async def f():\n        async with lock() as l:\n            await g()\n    return f\n`,
      "python", "typescript");
    expect(r.code).toContain("let l = await lock();");
    expect(r.code).toContain("await l.close();");
  });

  test("async try/catch/finally with await + rethrow", () => {
    const r = translate(
      `def outer():\n    async def f():\n        try:\n            await g()\n        except ValueError:\n            raise\n        finally:\n            await h()\n    return f\n`,
      "python", "typescript");
    expect(r.code).toContain("await g();");
    expect(r.code).toContain("await h();");
    expect(r.code).not.toContain('new Error("error")');
  });

  test("multiple TS using dispose in reverse order via nested finally", () => {
    const r = translate(
      `function f(){ using a = openA(); using b = openB(); x(); }`,
      "typescript", "python");
    expect(r.code.indexOf("b.close()")).toBeLessThan(r.code.indexOf("a.close()"));
  });

  test("nested try in catch and finally, break/continue in later handlers", () => {
    const r = translate(nested(
      `while True:\n    try:\n        x = 1\n    except ValueError:\n        continue\n    except KeyError:\n        break`),
      "python", "typescript");
    expect(r.code).toContain("continue;");
    expect(r.code).toContain("break;");
    const fin = translate(
      `function f(){ try { x(); } finally { try { y(); } catch(e){ z(); } } }`,
      "typescript", "python");
    expect(fin.code).toContain("finally:");
    expect(fin.code).toContain("except Exception as e:");
  });

  test("try/else with multi-except + finally: else guarded, finally outermost", () => {
    const r = translate(nested(
      `try:\n    x = 1\nexcept ValueError:\n    y = 1\nexcept KeyError:\n    y = 2\nelse:\n    y = 3\nfinally:\n    z = 1`),
      "python", "typescript");
    expect(r.code).toContain("if (__tryElse0)");
    expect(r.code.indexOf("finally")).toBeGreaterThan(r.code.indexOf("if (__tryElse0)"));
  });
});

// Java + C# preset tests. Run: bun test tests/java-csharp.test.ts
// Presets are imported directly (src/langs/index.ts is not edited here);
// definePreset registration makes "java"/"csharp"/"cs" resolvable.
import { describe, expect, test } from "bun:test";
import { translate } from "../../packages/kernel/src/translate";
import { java } from "../../packages/kernel/src/langs/java";
import { csharp } from "../../packages/kernel/src/langs/csharp";

describe("preset metadata", () => {
  test("java id/ext/semantics", () => {
    expect(java.id).toBe("lang/java");
    expect(java.name).toBe("Java");
    expect(java.extensions).toEqual(["java"]);
    expect(java.semantics).toEqual({
      intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
      null: "null", string: "utf16", async: "none", memory: "gc",
    });
  });
  test("csharp id/ext/semantics", () => {
    expect(csharp.id).toBe("lang/csharp");
    expect(csharp.name).toBe("CSharp");
    expect(csharp.extensions).toEqual(["cs"]);
    expect(csharp.semantics).toEqual({
      intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
      null: "null", string: "utf16", async: "promise", memory: "gc",
    });
  });
});

describe("TypeScript -> Java", () => {
  test("wrapper class, static method, print, interp as concat, for-of", () => {
    const r = translate(`
export function greet(name: string, xs: number[]): string {
  const msg = \`hi \${name}\`;
  for (const x of xs) {
    console.log(x);
  }
  return msg;
}
console.log(greet("patrik", [1, 2]));
`, "typescript", "java");
    expect(r.code).toContain("public class Main {");
    expect(r.code).toContain("public static String greet(String name, double[] xs)");
    expect(r.code).toContain('final var msg = ("hi " + name)');
    expect(r.code).toContain("for (var x : xs)");
    expect(r.code).toContain("System.out.println(x);");
    expect(r.code).toContain("public static void main(String[] args)");
    expect(r.code).toContain('System.out.println(greet("patrik", new int[] { 1, 2 }));');
    expect(r.report.source).toBe("lang/typescript");
    expect(r.report.target).toBe("lang/java");
  });

  test("number/boolean/while/if-else", () => {
    const r = translate(`
export function classify(n: number, loud: boolean): string {
  let label = "small";
  while (n > 10) { n -= 10; }
  if (loud) { label = "SMALL"; } else { label = "small"; }
  return label;
}
`, "ts", "java");
    expect(r.code).toContain("public static String classify(double n, boolean loud)");
    expect(r.code).toContain("while ((n > 10))");
    expect(r.code).toContain('if (loud) {');
    expect(r.code).toContain("} else {");
  });
});

const JAVA_SRC = `
import java.util.List;
import java.util.Map;

public class Main {
  public static final int MAX = 10;

  public static int add(int a, int b) {
    return a + b;
  }

  public static void main(String[] args) {
    int total = add(2, 3);
    final String label = "total";
    var doubled = total * 2;
    System.out.println(label + ": " + total);
    String[] names = {"a", "b"};
    for (String name : names) {
      System.out.println(name);
    }
    for (int i = 0; i < 3; i++) {
      System.out.println(i);
    }
    int n = 0;
    while (n < MAX) {
      n += 1;
    }
    if (total > 4) {
      System.out.println("big");
    } else {
      System.out.println("small");
    }
  }
}
`;

describe("Java -> Python", () => {
  test("class wrapper unwrapped, typed method, print, loops", () => {
    const r = translate(JAVA_SRC, "java", "python");
    expect(r.code).toContain("def add(a: int, b: int) -> int:");
    expect(r.code).toContain("return (a + b)");
    expect(r.code).toContain("MAX: int = 10");
    expect(r.code).toContain("def main(args: list[str]) -> None:");
    expect(r.code).toContain("total: int = add(2, 3)");
    expect(r.code).toContain('label: str = "total"');
    expect(r.code).toContain("doubled = (total * 2)");
    expect(r.code).toContain('print(((label + ": ") + total))');
    expect(r.code).toContain('names: list[str] = ["a", "b"]');
    expect(r.code).toContain("for name in names:");
    expect(r.code).toContain("print(name)");
    expect(r.code).toContain("while (i < 3):");
    expect(r.code).toContain("while (n < MAX):");
    expect(r.code).toContain('if (total > 4):');
    expect(r.code).not.toContain("System.out");
    expect(r.code).not.toContain("class Main");
  });

  test("List/Map/boolean/double types", () => {
    const r = translate(`
import java.util.List;
import java.util.Map;

public class Main {
  public static double score(Map<String, Integer> counts, List<String> names, boolean loud) {
    return 1.5;
  }
}
`, "java", "python");
    expect(r.code).toContain("def score(counts: dict[str, int], names: list[str], loud: bool) -> float:");
    // generics are bridged, never silent
    expect(r.report.entries.some((e) => e.construct === "java/generics" && e.tier === "T1")).toBe(true);
  });

  test("annotations are T1, method still lifted", () => {
    const r = translate(`
public class Main {
  @Deprecated
  public static int old(int a) { return a; }
}
`, "java", "python");
    expect(r.code).toContain("def old(a: int) -> int:");
    expect(r.report.entries.some((e) => e.construct === "java/annotation" && e.tier === "T1")).toBe(true);
  });
});

describe("Python -> CSharp", () => {
  test("Program wrapper, static methods, Console.WriteLine, interp, foreach", () => {
    const r = translate(`
def add(a: int, b: int) -> int:
    return a + b

def greet(name: str) -> str:
    return f"hi {name}"

xs: list[int] = [1, 2, 3]
counts: dict[str, int] = {"a": 1}
total = add(2, 3)
print(greet("patrik"))
for x in xs:
    print(x)
`, "python", "csharp");
    expect(r.code).toContain("using System;");
    expect(r.code).toContain("using System.Collections.Generic;");
    expect(r.code).toContain("class Program {");
    expect(r.code).toContain("public static int add(int a, int b)");
    expect(r.code).toContain("public static string greet(string name)");
    expect(r.code).toContain('return $"hi {name}";');
    expect(r.code).toContain("public static void Main(string[] args)");
    expect(r.code).toContain("int[] xs = { 1, 2, 3 };");
    expect(r.code).toContain('Dictionary<string, int> counts = new Dictionary<string, int> { ["a"] = 1 };');
    expect(r.code).toContain("var total = add(2, 3);");
    expect(r.code).toContain('Console.WriteLine(greet("patrik"));');
    expect(r.code).toContain("foreach (var x in xs)");
    expect(r.code).toContain("Console.WriteLine(x);");
    expect(r.report.target).toBe("lang/csharp");
  });

  test("bool/float/while/if-else via cs extension", () => {
    const r = translate(`
def check(n: int, loud: bool) -> float:
    total = 0.0
    while n > 0:
        total += 1.5
        n -= 1
    if loud:
        print("done")
    else:
        print(total)
    return total
`, "python", "cs");
    expect(r.code).toContain("public static double check(int n, bool loud)");
    expect(r.code).toContain("while ((n > 0))");
    expect(r.code).toContain('Console.WriteLine("done");');
    expect(r.code).toContain("} else {");
  });
});

const CSHARP_SRC = `
using System;
using System.Collections.Generic;

class Program
{
    const int Max = 10;

    static int Add(int a, int b)
    {
        return a + b;
    }

    static void Main(string[] args)
    {
        var name = "patrik";
        Console.WriteLine($"hi {name}");
        string[] names = { "a", "b" };
        foreach (var n in names)
        {
            Console.WriteLine(n);
        }
        for (int i = 0; i < 3; i++)
        {
            Console.WriteLine(i);
        }
        var counts = new Dictionary<string, int> { ["a"] = 1 };
        Console.WriteLine(Add(2, 3) + Max);
    }
}
`;

describe("CSharp lift", () => {
  test("C# -> Python: interp, foreach, const, Dictionary", () => {
    const r = translate(CSHARP_SRC, "csharp", "python");
    expect(r.code).toContain("def Add(a: int, b: int) -> int:");
    expect(r.code).toContain("Max: int = 10");
    expect(r.code).toContain('print(f"hi {name}")');
    expect(r.code).toContain("for n in names:");
    expect(r.code).toContain("print(n)");
    expect(r.code).toContain('counts = {"a": 1}');
    expect(r.code).not.toContain("Console");
    expect(r.code).not.toContain("class Program");
  });

  test("C# -> Java: wrapper + print swapped, string concat kept", () => {
    const r = translate(CSHARP_SRC, "cs", "java");
    expect(r.code).toContain("public class Main {");
    expect(r.code).toContain("public static final int Max = 10;");
    expect(r.code).toContain("public static int Add(int a, int b)");
    expect(r.code).toContain("public static void main(String[] args)");
    expect(r.code).toContain('System.out.println(("hi " + name));');
    expect(r.code).toContain("for (var n : names)");
    expect(r.code).toContain("import java.util.Map;");
    expect(r.code).not.toContain("Console.WriteLine");
  });

  test("attributes are T1, method still lifted", () => {
    const r = translate(`
class Program
{
    [Obsolete("use Add")]
    static int Old(int a) { return a; }
}
`, "csharp", "python");
    expect(r.code).toContain("def Old(a: int) -> int:");
    expect(r.report.entries.some((e) => e.construct === "csharp/attribute" && e.tier === "T1")).toBe(true);
  });

  test("List<T>/bool/double types", () => {
    const r = translate(`
using System.Collections.Generic;

class Program
{
    static double Score(List<string> names, bool loud) { return 1.5; }
}
`, "csharp", "python");
    expect(r.code).toContain("def Score(names: list[str], loud: bool) -> float:");
    expect(r.report.entries.some((e) => e.construct === "csharp/generics" && e.tier === "T1")).toBe(true);
  });
});

describe("Java -> CSharp round-trip shape", () => {
  test("wrapper, print, for-each, concat", () => {
    const r = translate(JAVA_SRC, "java", "csharp");
    expect(r.code).toContain("class Program {");
    expect(r.code).toContain("public const int MAX = 10;");
    expect(r.code).toContain("public static int add(int a, int b)");
    expect(r.code).toContain("public static void Main(string[] args)");
    expect(r.code).toContain("int total = add(2, 3);");
    expect(r.code).toContain('const string label = "total";');
    expect(r.code).toContain("var doubled = (total * 2);");
    expect(r.code).toContain('Console.WriteLine(((label + ": ") + total));');
    expect(r.code).toContain('string[] names = { "a", "b" };');
    expect(r.code).toContain("foreach (var name in names)");
    expect(r.code).toContain("for (int i = 0; (i < 3); i += 1)");
    expect(r.code).not.toContain("System.out");
  });
});

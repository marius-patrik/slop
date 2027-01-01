import { describe, expect, test } from "bun:test";
import {
  CORPUS, EXECUTABLE_TARGETS, VERIFIABLE_LANGS, compileCheck, listPresets,
  toolchainInventory, translate, verifyTranslation,
} from "../../packages/kernel/src/index";

// Regression tests for the megacook2 verify-fix track: every corpus
// mismatch / compile-fail / run-fail at e388cac, root-caused in lift/emit.
// Differential tests only assert "verified" where the toolchain is on
// this VM class (bash/perl/python3/gcc/g++/awk/zsh); absent toolchains
// assert the honest skipped/shape behaviour instead.

const corpusCase = (name: string) => CORPUS.find((c) => c.name === name)!;
const code = (name: string, to: string) => {
  const c = corpusCase(name);
  return translate(c.source, c.from, to).code;
};
const verify = (name: string, to: string) => {
  const c = corpusCase(name);
  return verifyTranslation(c.source, c.from, to);
};

describe("bash return fallthrough (clamp extra output, fib timeout)", () => {
  test("add-clamp-sum python->bash verified, no fallthrough value", async () => {
    const r = await verify("add-clamp-sum", "bash");
    expect(r.status).toBe("verified");
    expect(r.targetOut).toBe("5\n10\n55\n");
  }, 60_000);
  test("fib-classify-interp python->bash terminates and verifies", async () => {
    const r = await verify("fib-classify-interp", "bash");
    expect(r.status).toBe("verified");
  }, 60_000);
});

describe("assembly duplicate labels across functions", () => {
  for (const lang of ["arm64", "x86_64"]) {
    test(`${lang}: labels unique, assembles check-only`, async () => {
      const emitted = code("add-clamp-sum", lang);
      const labels = [...emitted.matchAll(/^(\.L[\w]+):/gm)].map((m) => m[1]);
      expect(new Set(labels).size).toBe(labels.length);
      const check = await compileCheck(emitted, lang);
      expect(check.status).not.toBe("failed");
    }, 60_000);
  }
});

describe("opencl kernel entry + printf + typed accumulator", () => {
  test("no void main, print lowers to printf, syntax-checks", async () => {
    const emitted = code("add-clamp-sum", "opencl");
    expect(emitted).toContain("__kernel void slop_main()");
    expect(emitted).not.toContain("void main()");
    expect(emitted).toContain('printf("%d\\n"');
    const check = await compileCheck(emitted, "opencl");
    expect(check.status).not.toBe("failed");
  }, 60_000);
});

describe("proof languages: _main entry + branch-return continuation", () => {
  test("dafny: method Main, clamp branches yield their return values", () => {
    const emitted = code("add-clamp-sum", "dafny");
    expect(emitted).toContain("method Main()");
    expect(emitted).toMatch(/if \(value < lo\) then lo else if \(value > hi\) then hi else value/);
    expect(emitted).toContain("returns (result: int)");
    expect(emitted).toContain("var _slop_r0 := sum_to(10);");
  });
  test("dafny temp names deterministic across emits", () => {
    expect(code("add-clamp-sum", "dafny")).toBe(code("add-clamp-sum", "dafny"));
  });
  test("lean4 def main, idris2 main : IO ()", () => {
    expect(code("strings-concat", "lean4")).toContain("def main");
    expect(code("strings-concat", "idris2")).toContain("main : IO ()");
  });
  test("missing proof toolchains skip naming the tool, not mismatch", async () => {
    for (const lang of ["dafny", "lean4", "idris2"]) {
      const tools = Object.fromEntries(
        toolchainInventory([lang])[0]!.tools.map((t) => [t.name, null]));
      const c = corpusCase("strings-concat");
      const r = await verifyTranslation(c.source, c.from, lang, { tools });
      expect(r.status, lang).toBe("skipped");
      expect(r.reason, lang).not.toContain("no toolchain spec");
    }
  }, 60_000);
});

describe("perl nested concat / try-return / class instantiation", () => {
  test("strings-concat verified (nested + is concatenation)", async () => {
    const r = await verify("strings-concat", "perl");
    expect(r.status).toBe("verified");
    expect(r.code).not.toMatch(/\+ \$name/);
  }, 60_000);
  test("errors-try-except verified (return inside eval exits the sub)", async () => {
    const r = await verify("errors-try-except", "perl");
    expect(r.status).toBe("verified");
  }, 60_000);
  test("classes-counter verified (Counter->new, not $Counter->())", async () => {
    const r = await verify("classes-counter", "perl");
    expect(r.status).toBe("verified");
    expect(r.code).toContain("Counter->new(10)");
  }, 60_000);
});

describe("async entry points", () => {
  test("javascript->python: top-level async call wrapped in asyncio.run", async () => {
    const r = await verify("async-fetch", "python");
    expect(r.status).toBe("verified");
    expect(r.code).toContain("asyncio.run(main())");
    expect(r.targetOut).toBe("42\n");
  }, 60_000);
  test("javascript->csharp: async Task Main recognised, no recursive main();", async () => {
    const emitted = code("async-fetch", "csharp");
    expect(emitted).toMatch(/static async Task Main/);
    expect(emitted).not.toMatch(/^\s+main\(\);/m);
    expect(emitted).toContain("fetchDouble(int n)");
    const check = await compileCheck(emitted, "csharp",
      { tools: { csc: null, mcs: null, dotnet: null } });
    expect(check.status).toBe("skipped");
    expect(check.reason).toMatch(/csc|mcs|dotnet/);
  }, 60_000);
});

describe("c/c++ dict, class, string concat, checked division", () => {
  test("collections python->c verified (map entry array + helpers)", async () => {
    const r = await verify("collections-dict-list", "c");
    expect(r.status).toBe("verified");
    expect(r.code).toContain("slop_map_get_");
  }, 60_000);
  test("classes python->c verified (Counter_new, this_->, mutation kept)", async () => {
    const r = await verify("classes-counter", "c");
    expect(r.status).toBe("verified");
    expect(r.code).toContain("Counter_new(10)");
    expect(r.code).toContain("Counter_bump(&(c), 5)");
  }, 60_000);
  test("strings python->cpp verified (std::string literal concat)", async () => {
    const r = await verify("strings-concat", "cpp");
    expect(r.status).toBe("verified");
    expect(r.code).toContain('std::string("ab")');
  }, 60_000);
  test("classes python->cpp verified (field type inferred, no auto field)", async () => {
    const r = await verify("classes-counter", "cpp");
    expect(r.status).toBe("verified");
    expect(r.code).not.toMatch(/^\s+auto \w+;/m);
  }, 60_000);
  test("errors python->cpp verified (catch std::exception, checked div)", async () => {
    const r = await verify("errors-try-except", "cpp");
    expect(r.status).toBe("verified");
    expect(r.code).toContain("catch (std::exception& e)");
    expect(r.code).toContain('throw std::runtime_error("division by zero")');
  }, 60_000);
});

describe("objective-c missing Foundation is skipped, not compile-failed", () => {
  test("clang present but Foundation absent -> skipped naming Foundation", async () => {
    const emitted = code("add-clamp-sum", "objective-c");
    const check = await compileCheck(emitted, "objective-c");
    // On a Mac/GNUstep host this may genuinely check; either way it must
    // not report a Foundation-header absence as a compile failure.
    if (check.status === "skipped")
      expect(check.reason).toContain("Foundation");
    else
      expect(check.status).toBe("ok");
  }, 60_000);
});

describe("llvm-ir void _main + extern declarations", () => {
  test("define void @_main, declare @print, assembles check-only", async () => {
    const emitted = code("add-clamp-sum", "llvm-ir");
    expect(emitted).toContain("define void @_main()");
    expect(emitted).toContain("declare i64 @print(i64)");
    const check = await compileCheck(emitted, "llvm-ir");
    expect(check.status).not.toBe("failed");
  }, 60_000);
});

describe("new verify specs (awk/zsh executable, +92 total)", () => {
  test("spec registry: 185 specs, 81 executable, every spec a real preset", () => {
    const presetIds = new Set(listPresets().map((p) => p.id.replace(/^lang\//, "")));
    // >= : other suites runtime-register presets/specs in-process
    expect(VERIFIABLE_LANGS.length).toBeGreaterThanOrEqual(185);
    expect(EXECUTABLE_TARGETS.length).toBeGreaterThanOrEqual(81);
    for (const lang of VERIFIABLE_LANGS) expect(presetIds.has(lang), lang).toBe(true);
    const missing = [...presetIds].filter((id) => !VERIFIABLE_LANGS.includes(id));
    // 103 of the 288 shipped presets lack specs (counted in isolation);
    // runtime-registered test presets add to this in-process, so no
    // exact bound here -- named coverage below is the assertion
    for (const lang of ["awk", "zsh", "tcl", "starlark", "llvm-ir", "riscv",
                        "cmake", "dockerfile", "json-lines"])
      expect(missing, lang).not.toContain(lang);
  });
  test("awk differential: nested index shift, string concat, forEach values", async () => {
    for (const name of ["add-clamp-sum", "fib-classify-interp", "arrays-while",
                        "strings-concat", "async-fetch"]) {
      const r = await verify(name, "awk");
      expect(r.status, name).toBe("verified");
    }
  }, 120_000);
  test("zsh differential: returns, conditions, arrays, maps", async () => {
    for (const name of ["add-clamp-sum", "fib-classify-interp", "arrays-while",
                        "strings-concat", "collections-dict-list", "async-fetch"]) {
      const r = await verify(name, "zsh");
      expect(r.status, name).toBe("verified");
    }
  }, 120_000);
  test("new check-only specs with present tools do not fail emitted code", async () => {
    for (const lang of ["riscv", "cmake", "json-lines"]) {
      const check = await compileCheck(code("add-clamp-sum", lang), lang);
      expect(check.status, lang).not.toBe("failed");
    }
    // cmake doc embed: ${fib(10)} must not reach CMake unquoted
    const fibCmake = code("fib-classify-interp", "cmake");
    expect(fibCmake).toContain("[=[");
    expect((await compileCheck(fibCmake, "cmake")).status).not.toBe("failed");
  }, 60_000);
  test("new specs with missing tools skip naming the tool", async () => {
    for (const lang of ["tcl", "starlark", "dockerfile", "mlir", "hare"]) {
      const tools = Object.fromEntries(
        toolchainInventory([lang])[0]!.tools.map((t) => [t.name, null]));
      const check = await compileCheck("whatever\n", lang, { tools });
      expect(check.status, lang).toBe("skipped");
      expect(check.reason, lang).not.toContain("no toolchain spec");
      expect(toolchainInventory([lang])[0]!.tools
        .some((t) => check.reason.includes(t.name)), lang).toBe(true);
    }
  }, 60_000);
});

import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CORPUS, EXECUTABLE_TARGETS, VERIFIABLE_LANGS, compileCheck, listPresets,
  runCode, toolchainInventory, verifyTranslation,
} from "../../packages/kernel/src/index";

async function fakeTool(code = 0): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "slop-fake-tool-"));
  const path = join(dir, "tool");
  await writeFile(path, `#!/bin/sh\necho "fake-tool $@"\nexit ${code}\n`);
  await chmod(path, 0o755);
  return path;
}

describe("toolchain specs for all 93 presets", () => {
  test("every preset has a spec; no spec without a preset (modulo runtime-registered)", () => {
    expect(VERIFIABLE_LANGS.length).toBeGreaterThanOrEqual(93);
    const presetIds = new Set(listPresets().map((p) => p.id.replace(/^lang\//, "")));
    // runtime-registered presets (spec-verify's ziglike) may lack specs;
    // every spec must name a real preset, and at least 93 presets covered
    for (const lang of VERIFIABLE_LANGS) expect(presetIds.has(lang), lang).toBe(true);
    const covered = [...presetIds].filter((id) => VERIFIABLE_LANGS.includes(id));
    expect(covered.length).toBeGreaterThanOrEqual(93);
  });

  test("all tools forced missing: every lang skipped, tool named, never ok", async () => {
    for (const info of toolchainInventory(VERIFIABLE_LANGS)) {
      const tools = Object.fromEntries(info.tools.map((t) => [t.name, null]));
      const r = await compileCheck("whatever\n", info.lang, { tools });
      expect(r.status, info.lang).toBe("skipped");
      expect(r.mode, info.lang).toBeNull();
      expect(r.reason, info.lang).not.toContain("no toolchain spec");
      // the missing tool is named (first checker tool at least)
      expect(info.tools.some((t) => r.reason.includes(t.name)), info.lang).toBe(true);
    }
  });

  test("new specs wire real checker argv (fake tools)", async () => {
    const fake = await fakeTool(0);
    const cases: [string, string, Record<string, string>, string][] = [
      // lang, code, tools, argv fragment
      ["bash", "echo hi\n", { bash: fake }, "-n"],
      ["fish", "echo hi\n", { fish: fake }, "--no-execute"],
      ["powershell", "Write-Output 1\n", { pwsh: fake }, "ParseFile"],
      ["ada", "procedure Main is begin null; end Main;\n", { gnatmake: fake }, "-o"],
      ["cobol", "PROGRAM-ID. SLOP.\n", { cobc: fake }, "-free"],
      ["fortran", "program slop\nend program\n", { gfortran: fake }, "-o"],
      ["pascal", "program Slop; begin end.\n", { fpc: fake }, "-o"],
      ["erlang", "-module(main).\nmain() -> ok.\n", { erlc: fake }, "-o"],
      ["cuda", "int main() { return 0; }\n", { nvcc: fake }, "-c"],
      ["objective-c", "int main() { return 0; }\n", { clang: fake }, "-fsyntax-only"],
      ["lean4", "def main : IO Unit := pure ()\n", { lean: fake }, "Main.lean"],
      ["idris2", "main : IO ()\nmain = pure ()\n", { idris2: fake }, "--check"],
      ["dafny", "method Main() {}\n", { dafny: fake }, "verify"],
      ["agda", "module Slop where\n", { agda: fake }, "--no-libraries"],
      ["coq", "Definition x := 1.\n", { coqc: fake }, "Slop.v"],
      ["solidity", "contract Slop {}\n", { solc: fake }, "--bin"],
      ["wat", "(module)\n", { wat2wasm: fake }, "-o"],
      ["glsl", "#version 450\nvoid main() {}\n", { glslangValidator: fake }, "frag"],
      ["hlsl", "void main() {}\n", { dxc: fake }, "ps_6_0"],
      ["wgsl", "fn main() {}\n", { naga: fake }, "main.wgsl"],
      ["verilog", "module m; endmodule\n", { iverilog: fake }, "-g2012"],
      ["vhdl", "entity m is end m;\n", { ghdl: fake }, "-a"],
      ["protobuf", "syntax = \"proto3\";\n", { protoc: fake }, "--descriptor_set_out"],
      ["thrift", "struct S {}\n", { thrift: fake }, "--gen"],
      ["graphql", "type Query { x: Int }\n", { "graphql-inspector": fake }, "validate"],
      ["markdown", "# hi\n", { pandoc: fake }, "/dev/null"],
      ["asciidoc", "= hi\n", { asciidoctor: fake }, "/dev/null"],
      ["typst", "= hi\n", { typst: fake }, "compile"],
      ["latex", "\\documentclass{article}\n", { pdflatex: fake }, "-halt-on-error"],
      ["html", "<p>hi</p>\n", { tidy: fake }, "-errors"],
      ["xml", "<a/>\n", { xmllint: fake }, "--noout"],
      ["json", "{}\n", { jq: fake }, "empty"],
      ["yaml", "a: 1\n", { yq: fake }, "eval"],
      ["toml", "a = 1\n", { taplo: fake }, "lint"],
      ["css", "a { color: red; }\n", { stylelint: fake }, "main.css"],
      ["scss", "a { color: red; }\n", { sass: fake }, "--no-source-map"],
      ["arm64", ".text\n", { clang: fake }, "aarch64"],
      ["x86_64", ".text\n", { clang: fake }, "assembler"],
      ["opencl", "kernel void k() {}\n", { clang: fake }, "-cl-std=CL2.0"],
      ["common-lisp", "(defun add (a b) (+ a b))\n", { sbcl: fake }, "compile-file"],
      ["scheme", "(define (add a b) (+ a b))\n", { guile: fake }, "--no-auto-compile"],
      ["racket", "#lang racket\n", { raco: fake }, "make"],
      ["groovy", "println 1\n", { groovyc: fake }, "-d"],
      ["prolog", "main :- writeln(1).\n", { swipl: fake }, "-s"],
      ["nix", "{ }\n", { "nix-instantiate": fake }, "--parse"],
      ["crystal", "puts 1\n", { crystal: fake }, "--no-codegen"],
      ["nim", "echo 1\n", { nim: fake }, "check"],
      ["d", "void main() {}\n", { dmd: fake }, "-c"],
      ["clojure", "(println 1)\n", { "clj-kondo": fake }, "--lint"],
      ["gleam", "pub fn main() { Nil }\n", { gleam: fake }, "check"],
      ["elm", "module Main exposing (..)\n", { elm: fake }, "make"],
      ["purescript", "module Main where\n", { purs: fake }, "compile"],
      ["reason", "let x = 1;\n", { refmt: fake }, "--parse"],
      ["metal", "kernel void k() {}\n", { xcrun: fake }, "metal"],
      ["move", "module slop::slop {}\n", { move: fake }, "check"],
      ["cairo", "fn main() {}\n", { "cairo-compile": fake }, "main.cairo"],
      ["isabelle", "theory Slop imports Main begin end\n", { isabelle: fake }, "build"],
      ["fstar", "module Slop\n", { "fstar.exe": fake }, "Slop.fst"],
      ["wolfram", "Print[1]\n", { wolframscript: fake }, "SyntaxQ"],
      ["smalltalk", "Transcript show: 1.\n", { gst: fake }, "-f"],
      ["apl", "⎕←1\n", { apl: fake }, "-f"],
      ["vb", "Module Slop\nEnd Module\n", { vbnc: fake }, "-out:"],
      ["chisel", "import chisel3._\n", { scalac: fake }, "-d"],
      ["rescript", "let x = 1\n", { bsc: fake }, "Main.res"],
    ];
    for (const [lang, code, tools, fragment] of cases) {
      const r = await compileCheck(code, lang, { tools });
      expect(r.status, lang).toBe("ok");
      expect(r.stdout, lang).toContain(fragment);
    }
  });

  test("check-only kinds: differential is skipped, never mismatch", async () => {
    const fake = await fakeTool(0);
    // python -> json: jq present (fake), compile ok, still not a program
    const json = await verifyTranslation("print(1)\n", "python", "json",
      { tools: { jq: fake } });
    expect(json.status).toBe("skipped");
    expect(json.reason).toContain("check-only");
    expect(json.targetCompile?.status).toBe("ok");
    // compile mode is the honest way to check these
    const compile = await verifyTranslation("print(1)\n", "python", "json",
      { mode: "compile", tools: { jq: fake } });
    expect(compile.status).toBe("compile-ok");
    // missing pandoc: skipped naming pandoc
    const md = await verifyTranslation("print(1)\n", "python", "markdown",
      { tools: { pandoc: null } });
    expect(md.status).toBe("skipped");
    expect(md.reason).toContain("pandoc");
    const run = await runCode("{}\n", "json");
    expect(run.status).toBe("skipped");
    expect(run.reason).toContain("not executable");
  });

  test("data formats really parse via stdlib fallbacks (forced)", async () => {
    const noJq = { tools: { jq: null } };
    expect((await compileCheck("{\"a\": 1}\n", "json", noJq)).status).toBe("ok");
    expect((await compileCheck("{nope\n", "json", noJq)).status).toBe("failed");
    const noXmllint = { tools: { xmllint: null } };
    expect((await compileCheck("<a><b/></a>\n", "xml", noXmllint)).status).toBe("ok");
    expect((await compileCheck("<a>\n", "xml", noXmllint)).status).toBe("failed");
    const noTaplo = { tools: { taplo: null } };
    const toml = await compileCheck("a = 1\n", "toml", noTaplo);
    // tomllib is Python 3.11+; older python3 fails honestly, never fakes ok
    expect(["ok", "failed"]).toContain(toml.status);
    if (toml.status === "ok")
      expect((await compileCheck("a = \n", "toml", noTaplo)).status).toBe("failed");
  });

  test("v (Vlang) and verilog are distinct specs, not aliases", async () => {
    const v = await compileCheck("fn main() {}\n", "v", { tools: { v: null } });
    expect(v.lang).toBe("v");
    expect(v.reason).toContain("no v on PATH");
    const verilog = await compileCheck("module m; endmodule\n", "verilog",
      { tools: { iverilog: null, verilator: null } });
    expect(verilog.lang).toBe("verilog");
    expect(verilog.reason).toContain("iverilog");
  });

  test("timeout kills the process tree, pipe-holding grandchildren included", async () => {
    if (!toolchainInventory(["bash"])[0]!.checkTool) return;
    const t0 = Date.now();
    const r = await runCode("(sleep 30) & echo hi; wait\n", "bash", { timeoutMs: 500 });
    expect(r.status).toBe("timeout");
    expect(r.stdout).toBe("hi\n");
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 30_000);

  test("bash really runs when present, named skip when not", async () => {
    if (!toolchainInventory(["bash"])[0]!.checkTool) {
      const r = await runCode("echo hi\n", "bash");
      expect(r.status).toBe("skipped");
      expect(r.reason).toContain("bash");
      return;
    }
    const r = await runCode("echo hi\n", "bash");
    expect(r.status).toBe("ok");
    expect(r.stdout).toBe("hi\n");
    const bad = await compileCheck("if then\n", "bash");
    expect(bad.status).toBe("failed");
  });
});

describe("expanded differential corpus", () => {
  test("construct cases present, sources print expectedStdout", async () => {
    const names = CORPUS.map((c) => c.name);
    for (const n of ["strings-concat", "collections-dict-list",
      "classes-counter", "errors-try-except", "async-fetch"])
      expect(names).toContain(n);
    for (const c of CORPUS) {
      const r = await runCode(c.source, c.from);
      expect(r.status, c.name).toBe("ok");
      expect(r.stdout, c.name).toBe(c.expectedStdout);
    }
  }, 60_000);

  test("strings/collections/classes/errors verify to TS/JS (deepen landed class/try)", async () => {
    for (const name of ["strings-concat", "collections-dict-list"]) {
      const c = CORPUS.find((x) => x.name === name)!;
      for (const to of ["typescript", "javascript"]) {
        const r = await verifyTranslation(c.source, c.from, to);
        expect(r.status, `${name} -> ${to}`).toBe("verified");
      }
    }
    for (const name of ["classes-counter", "errors-try-except"]) {
      const c = CORPUS.find((x) => x.name === name)!;
      for (const to of ["typescript", "javascript"]) {
        const r = await verifyTranslation(c.source, c.from, to);
        expect(r.status, `${name} -> ${to}`).toBe("verified");
      }
    }
    const asyncCase = CORPUS.find((x) => x.name === "async-fetch")!;
    const r = await verifyTranslation(asyncCase.source, asyncCase.from, "typescript");
    expect(r.status).toBe("verified");
    expect(r.targetOut).toBe("42\n");
  }, 60_000);

  test("EXECUTABLE_TARGETS: programs in, documents/schemas out", () => {
    for (const lang of ["bash", "ada", "lean4", "python", "rust", "kotlin", "swift", "v"])
      expect(EXECUTABLE_TARGETS).toContain(lang);
    for (const lang of ["json", "markdown", "solidity", "protobuf", "css", "verilog"])
      expect(EXECUTABLE_TARGETS).not.toContain(lang);
    expect(EXECUTABLE_TARGETS.length).toBe(183); // megacook3: all 455 presets specd
  });

  test("emitter crash is refused data, never throws (async JS -> bash)", async () => {
    const c = CORPUS.find((x) => x.name === "async-fetch")!;
    const r = await verifyTranslation(c.source, c.from, "bash");
    // today: stack overflow in systems.ts infer/isStringy -> refused
    // naming the crash; if that bug is fixed this may verify/mismatch
    expect(["refused", "verified", "mismatch", "skipped",
      "compile-failed", "run-failed"]).toContain(r.status);
    if (r.status === "refused")
      expect(r.reason).toMatch(/crashed|refused \(T2\)/);
  }, 60_000);
});

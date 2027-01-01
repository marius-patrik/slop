import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXECUTABLE_TARGETS, VERIFIABLE_LANGS, canonicalLang, compileCheck,
  listPresets, runCode, toolchainInventory, translate, verifyTranslation,
} from "../../packages/kernel/src/index";

// megacook3 verify lane: specs for the 270 presets that had none
// (185 -> 455 specs; 453 preset-backed + kotlin/swift spec-first).
// 183 executable (differential possible), 272 check-only.
// Real-tool assertions are guarded on the tool actually being present;
// absent toolchains assert the honest skipped+named behaviour.

async function fakeTool(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "slop-fake-tool-"));
  const path = join(dir, "tool");
  await writeFile(path, `#!/bin/sh\necho "fake-tool $@"\nexit 0\n`);
  await chmod(path, 0o755);
  return path;
}

const present = (lang: string) =>
  toolchainInventory([lang])[0]!.checkMode !== null;

describe("megacook3 spec coverage: every preset has a spec", () => {
  test("455 specs, 183 executable, 272 check-only, no preset left spec-less", () => {
    // >= : other suites runtime-register presets in-process
    expect(VERIFIABLE_LANGS.length).toBeGreaterThanOrEqual(455);
    expect(EXECUTABLE_TARGETS.length).toBeGreaterThanOrEqual(183);
    const inv = toolchainInventory(VERIFIABLE_LANGS);
    expect(inv.filter((i) => !i.executable).length)
      .toBeGreaterThanOrEqual(272);
    const presetIds = new Set(
      listPresets().map((p) => p.id.replace(/^lang\//, "")));
    const covered = [...presetIds].filter((id) =>
      VERIFIABLE_LANGS.includes(id));
    expect(covered.length).toBeGreaterThanOrEqual(453);
    // named spot-checks across the megacook2/new-preset waves
    for (const lang of ["posix-shell", "sed", "jq", "yq", "expect", "raku",
                        "bqn", "brainfuck", "vala", "boogie", "rego",
                        "systemverilog", "yul", "ini", "dotenv", "jsonc",
                        "jupyter", "makefile", "ssh-config", "systemd-unit",
                        "regex-python", "bson", "cbor", "aiken", "futhark",
                        "kicad", "promql", "tex", "objective-cpp", "amaranth"])
      expect(VERIFIABLE_LANGS, lang).toContain(lang);
  });

  test("all tools forced missing: every spec skipped, tool named, never ok", async () => {
    for (const info of toolchainInventory(VERIFIABLE_LANGS)) {
      const tools = Object.fromEntries(info.tools.map((t) => [t.name, null]));
      const r = await compileCheck("whatever\n", info.lang, { tools });
      expect(r.status, info.lang).toBe("skipped");
      expect(r.mode, info.lang).toBeNull();
      expect(r.reason, info.lang).not.toContain("no toolchain spec");
      expect(info.tools.some((t) => r.reason.includes(t.name)), info.lang)
        .toBe(true);
    }
  }, 60_000);

  test("tool-name collisions avoided (coreutils/package-manager impostors)", () => {
    const toolsOf = (lang: string) =>
      toolchainInventory([lang])[0]!.tools.map((t) => t.name);
    expect(toolsOf("false")).toEqual(["false-interpreter"]); // not /usr/bin/false
    expect(toolsOf("factor")).toEqual(["factor-lang"]);      // not coreutils factor
    expect(toolsOf("grass")).toEqual(["grass-lang"]);        // not GRASS GIS
    expect(toolsOf("yarn")).toEqual(["ysc"]);                // not yarn (npm)
    expect(toolsOf("flux")).toEqual(["flux-lang"]);          // not a bare flux binary
    expect(toolsOf("vba")).toEqual(["vba"]);                 // not vbnc (VB.NET)
  });

  test("tex: direct spec exists, translate targets canonicalize to latex", async () => {
    expect(canonicalLang("tex")).toBe("latex");
    const r = await compileCheck("\\bye\n", "tex", { tools: { pdftex: null } });
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("pdftex");
  });
});

describe("megacook3 checker argv wiring (fake tools)", () => {
  test("representative new specs wire real argv", async () => {
    const fake = await fakeTool();
    const cases: [string, Record<string, string>, string][] = [
      ["posix-shell", { sh: fake }, "-n"],
      ["ksh", { ksh: fake }, "-n"],
      ["sed", { sed: fake }, "-f"],
      ["jq", { jq: fake }, "-n"],
      ["yq", { yq: fake }, "--from-file"],
      ["raku", { raku: fake }, "-c"],
      ["bend", { bend: fake }, "check"],
      ["vala", { valac: fake }, "-o"],
      ["ats", { patscc: fake }, "-o"],
      ["boogie", { boogie: fake }, "main.bpl"],
      ["rego", { opa: fake }, "check"],
      ["systemverilog", { iverilog: fake }, "-g2012"],
      ["yul", { solc: fake }, "--strict-assembly"],
      ["makefile", { make: fake }, "-n"],
      ["ssh-config", { ssh: fake }, "-G"],
      ["systemd-unit", { "systemd-analyze": fake }, "verify"],
      ["ansible", { "ansible-playbook": fake }, "--syntax-check"],
      ["puppet", { puppet: fake }, "validate"],
      ["aiken", { aiken: fake }, "check"],
      ["futhark", { futhark: fake }, "check"],
      ["spin", { spin: fake }, "-a"],
      ["promela", { spin: fake }, "-a"],
      ["nickel", { nickel: fake }, "typecheck"],
      ["flatbuffers", { flatc: fake }, "--cpp"],
      ["capnproto", { capnp: fake }, "compile"],
      ["brainfuck", { bf: fake }, "main.bf"],
      ["lolcode", { lci: fake }, "main.lol"],
      ["wren", { wren_cli: fake }, "main.wren"],
    ];
    for (const [lang, tools, fragment] of cases) {
      if (lang === "spin") continue; // promela covers spin; no spin preset
      const r = await compileCheck("whatever\n", lang, { tools });
      expect(r.status, lang).toBe("ok");
      expect(r.stdout, lang).toContain(fragment);
    }
  }, 60_000);
});

describe("megacook3 real tools on this machine class (guarded)", () => {
  // Valid must pass, invalid must fail — a checker that accepts both is
  // a rubber stamp. Each row runs only when its tool is actually present.
  const rows: [string, string, string][] = [
    ["posix-shell", "echo hi\n", "if then\n"],
    ["sed", "s/a/b/\n", "s/a/b\n"],
    ["jq", ". + 1\n", ". +\n"],
    ["expect", "puts hi\n", "proc {\n"],
    ["assembly", ".text\n.globl f\nf:\n ret\n", "this is not asm !!!\n"],
    ["makefile", "all:\n\techo hi\n", "this is not make !!!\n"],
    ["ssh-config", "Host example\n  HostName example.com\n",
     "Host\n  BadOptionXYZ yes\n"],
    ["systemd-unit",
     "[Unit]\nDescription=x\n[Service]\nExecStart=/bin/true\n" +
     "[Install]\nWantedBy=multi-user.target\n",
     "[Service]\nExecStart=\n[Bad\n"],
    ["ini", "[s]\na=1\n", "[s\na=1\n"],
    ["dotenv", "A=1\n# c\nexport B=2\n", "not a line\n"],
    ["properties", "a=1\n", "justakey\n"],
    ["editorconfig", "root=true\n[*]\nindent_style=space\n", "[*\n"],
    ["jupyter", '{"cells":[],"nbformat":4}\n', '{"nope":1}\n'],
    ["jsonc", '{"a":1, // hi\n}\n', '{"a":}\n'],
    ["mongodb-aggregation", '[{"$match":{}}]\n', '{"not":"array"}\n'],
    ["dita", "<topic><title>x</title></topic>\n", "<topic>\n"],
    ["xslt", '<xsl:stylesheet xmlns:xsl=' +
     '"http://www.w3.org/1999/XSL/Transform" version="1.0"/>\n', "<html/>\n"],
    ["icalendar", "BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR\n",
     "VERSION:2.0\n"],
    ["vcard", "BEGIN:VCARD\nVERSION:3.0\nFN:x\nEND:VCARD\n", "FN:x\n"],
    ["bbcode", "[b]hi[/b]\n", "[b]hi[/i]\n"],
    ["rtf", "{\\rtf1 hi}\n", "not rtf\n"],
    ["regex-python", "a+b*\n", "a(\n"],
    ["regex-js", "a+b*\n", "a(\n"],
    ["regex-pcre", "a+b*\n", "a(\n"],
    ["bson", "hello\n", "aGVsbG8=\n"], // valid row replaced below
  ];
  test("valid passes and invalid fails for present checkers", async () => {
    const src = "def add(a: int, b: int) -> int:\n    return a + b\n" +
      "print(add(2, 3))\n";
    for (const [lang, valid, invalid] of rows) {
      if (!present(lang)) continue;
      const code = lang === "bson" ? translate(src, "python", "bson").code
        : valid;
      const v = await compileCheck(code, lang);
      expect(v.status, `${lang} valid: ${v.reason}`).toBe("ok");
      const inv = await compileCheck(invalid, lang);
      expect(inv.status, `${lang} invalid must fail`).toBe("failed");
    }
    // base64 binary formats: emitted code really validates
    for (const lang of ["cbor", "messagepack"]) {
      if (!present(lang)) continue;
      const code = translate(src, "python", lang).code;
      expect((await compileCheck(code, lang)).status, lang).toBe("ok");
      expect((await compileCheck("////\n", lang)).status, lang).toBe("failed");
    }
  }, 120_000);

  test("executable runners really run (posix-shell/sed/jq/expect)", async () => {
    const runs: [string, string, string, string][] = [
      ["posix-shell", "echo hi\n", "", "hi\n"],
      ["sed", "s/a/b/\n", "aaa\n", "baa\n"],
      ["jq", ". + 1\n", "", "1\n"],
      ["expect", "puts hi\n", "", "hi\n"],
    ];
    for (const [lang, code, stdin, stdout] of runs) {
      if (!present(lang)) continue;
      const r = await runCode(code, lang, { stdin });
      expect(r.status, lang).toBe("ok");
      expect(r.stdout, lang).toBe(stdout);
    }
  }, 60_000);

  test("check-only targets: differential skipped, never mismatch", async () => {
    const src = "print(1)\n";
    for (const to of ["jsonc", "makefile", "ini"]) {
      const r = await verifyTranslation(src, "python", to);
      // T2-refuse (ini) is also an honest verdict; the makefile doc
      // embed now emits a commented listing over a no-op target that
      // make -n accepts (megacook4). The invariant is never
      // mismatch/verified for check-only
      expect(["skipped", "refused", "compile-failed"],
        `${to}: ${r.reason}`).toContain(r.status);
      expect(r.verified).toBe(false);
    }
  }, 60_000);

  test("python->posix-shell/expect differential is a real verdict", async () => {
    // Emitted posix-shell/expect currently never call _main, so this is a
    // mismatch today; if the emitter is fixed it becomes verified. Either
    // way it must be a differential verdict, not a skip: sh/expect exist.
    const src = "def add(a: int, b: int) -> int:\n    return a + b\n" +
      "print(add(2, 3))\n";
    for (const to of ["posix-shell", "expect"]) {
      if (!present(to)) continue;
      const r = await verifyTranslation(src, "python", to);
      expect(["verified", "mismatch"], `${to}: ${r.reason}`).toContain(r.status);
    }
  }, 60_000);
});

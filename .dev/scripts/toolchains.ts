// Toolchain detection + install plan for the verify specs.
//
//   bun .dev/.dev/scripts/toolchains.ts [--json] [--lang rust,go] [--core]
//                             [--executable] [--force-missing go,rustc]
//                             [--check] [--install-plan] [--install]
// --core restricts scope to CORE_TARGETS (src/corpus.ts): the 13
// mainstream languages. Checkable-but-not-runnable languages (checker
// present, runner tool missing — javac without java, ocamlc without
// ocaml) are reported and their runner tools join the install plan:
// checkable alone never differentially verifies anything.
//
// Detection is the same inventory verify uses (src/verify.ts): a language
// is checkable only when a checker binary is really on PATH, runnable
// only when a full runner tool set is present. Missing = named, never
// rounded up to present.
//
// --install-plan prints the exact package-manager commands that would
// install the mapped missing tools (dry run, installs nothing).
// --install actually runs them (apt-get on Linux, brew on macOS) for
// mapped tools only, then re-inventories and reports what is STILL
// missing — a package that installed but did not put the expected
// binary on PATH is reported missing, not assumed fixed. Tools with no
// known package are listed as manual with a hint where one is known;
// they are never silently dropped from the plan.
//
// Exit: 0 ok · 2 usage · 4 --check/--install with tools still missing.
import "../../packages/kernel/src/index";
import { toolchainInventory, VERIFIABLE_LANGS } from "../../packages/kernel/src/verify";
import { CORE_TARGETS } from "../../packages/kernel/src/corpus";

/** tool -> [apt package, brew package, manual hint]. null = no package
 *  in that manager (use the hint). Only tools whose package really
 *  provides the named binary are mapped; a wrong package would fake
 *  coverage, so unmapped stays manual. */
const PACKAGES: Record<string, [string | null, string | null, string?]> = {
  go: ["golang-go", "go"], rustc: ["rustc", "rust"],
  javac: ["default-jdk-headless", "openjdk"], java: ["default-jre-headless", "openjdk"],
  php: ["php-cli", "php"], ruby: ["ruby", "ruby"],
  lua: ["lua5.4", "lua"], luac: ["lua5.4", "lua"],
  ghc: ["ghc", "ghc"], runhaskell: ["ghc", "ghc"],
  elixir: ["elixir", "elixir"], elixirc: ["elixir", "elixir"],
  julia: ["julia", "julia"], ocamlc: ["ocaml-nox", "ocaml"], ocaml: ["ocaml-nox", "ocaml"],
  Rscript: ["r-base", "r"], fish: ["fish", "fish"], zsh: ["zsh", "zsh"],
  tcsh: ["tcsh", "tcsh"], ksh: ["ksh", "ksh"], bash: ["bash", "bash"],
  sbcl: ["sbcl", "sbcl"], clisp: ["clisp", "clisp"],
  guile: ["guile-3.0", "guile"], raco: ["racket", "racket"], racket: ["racket", "racket"],
  groovyc: ["groovy", "groovy"], octave: ["octave", "octave"], "octave-cli": ["octave", "octave"],
  swipl: ["swi-prolog", "swi-prolog"], gst: ["gnu-smalltalk", null],
  crystal: ["crystal", "crystal"], nim: ["nim", "nim"],
  gnatmake: ["gnat", null], cobc: ["gnucobol", "gnu-cobol"],
  gfortran: ["gfortran", "gcc"], erlc: ["erlang", "erlang"],
  pandoc: ["pandoc", "pandoc"], xmllint: ["libxml2-utils", "libxml2"],
  fpc: ["fpc", "fpc"], iverilog: ["iverilog", "icarus-verilog"],
  verilator: ["verilator", "verilator"], protoc: ["protobuf-compiler", "protobuf"],
  thrift: ["thrift-compiler", "thrift"], tidy: ["tidy", "tidy-html5"],
  zig: ["zig", "zig"], scalac: ["scala", "scala"], scala: ["scala", "scala"],
  kotlinc: ["kotlin", "kotlin"], dart: [null, "dart-sdk", "apt: Google Dart apt repo"],
  swiftc: [null, null, "Xcode / swift.org toolchain"], swift: [null, null, "Xcode / swift.org toolchain"],
  tsc: [null, null, "npm i -g typescript"], sqlfluff: [null, null, "pipx install sqlfluff"],
  "clj-kondo": [null, "borkdude/brew/clj-kondo", "github.com/clj-kondo/clj-kondo releases"],
  dotnet: ["dotnet-sdk-8.0", "dotnet"], mcs: ["mono-mcs", "mono"], csc: ["mono-mcs", "mono"],
  vbnc: ["mono-vbnc", "mono"], sqlite3: ["sqlite3", "sqlite"], jq: ["jq", "jq"],
  expect: ["expect", "expect"], gawk: ["gawk", "gawk"], awk: ["gawk", "gawk"],
  clang: ["clang", "llvm"], gcc: ["gcc", "gcc"], "g++": ["g++", "gcc"],
  node: ["nodejs", "node"], python3: ["python3", "python@3"], perl: ["perl", "perl"],
  make: ["make", "make"], cmake: ["cmake", "cmake"], tclsh: ["tcl", "tcl-tk"],
  elvish: ["elvish", "elvish"], nu: [null, "nushell", "cargo install nu"],
  xonsh: ["xonsh", "xonsh"], z3: ["z3", "z3"], jsonnet: ["jsonnet", "jsonnet"],
  dot: ["graphviz", "graphviz"], lilypond: ["lilypond", "lilypond"],
  plantuml: ["plantuml", "plantuml"], nginx: ["nginx", "nginx"],
  meson: ["meson", "meson"], ninja: ["ninja-build", "ninja"],
  gradle: ["gradle", "gradle"], haxe: ["haxe", "haxe"],
  maxima: ["maxima", "maxima"], gap: ["gap", "gap"], gp: ["pari-gp", "pari"],
  valac: ["vala", "vala"], raku: ["rakudo", "rakudo"], janet: ["janet", "janet"],
  vim: ["vim", "vim"], emacs: ["emacs", "emacs"],
  solc: [null, "solidity", "npm i -g solc / solc-select"],
  wat2wasm: ["wabt", "wabt"], glslangValidator: ["glslang-tools", "glslang"],
  ghdl: ["ghdl", "ghdl"], lean: [null, null, "elan (leanprover.github.io)"],
  agda: ["agda", "agda"], coqc: ["coq", "coq"],
  asciidoctor: ["asciidoctor", "asciidoctor"],
  rst2html: ["python3-docutils", "docutils"],
  pdflatex: ["texlive-latex-base", null, "brew: mactex (large)"],
  tectonic: [null, "tectonic"], typst: [null, "typst", "cargo install typst-cli"],
  elm: [null, null, "npm i -g elm"], purs: [null, null, "npm i -g purescript"],
  gleam: [null, "gleam", "gleam.run getting-started"],
  stylelint: [null, null, "npm i -g stylelint"],
  sass: [null, "sass/sass/sass", "npm i -g sass"],
  yq: [null, "yq", "apt yq is a different tool (python wrapper); use mikefarah/yq"],
  pwsh: [null, "powershell", "Microsoft apt repo / snap"],
  apl: [null, null, "dyalog.com / gnu apl"], wolframscript: [null, null, "Wolfram Engine"],
  idris2: [null, null, "pack / idris-lang.org"], dafny: [null, "dafny"],
  cue: [null, "cue"], dhall: [null, "dhall"], terraform: [null, "terraform"],
  hadolint: [null, "hadolint"], hlint: [null, "hlint"],
};

const args = process.argv.slice(2);
function usage(msg: string): never {
  console.error(`toolchains: ${msg}`);
  console.error("usage: bun .dev/.dev/scripts/toolchains.ts [--json] [--lang a,b] [--core] [--executable] " +
    "[--force-missing tool,...] [--check] [--install-plan] [--install]");
  process.exit(2);
}
const known = new Set(["--json", "--lang", "--core", "--executable", "--force-missing",
  "--check", "--install-plan", "--install"]);
for (const a of args) if (a.startsWith("--") && !known.has(a)) usage(`unknown flag ${a}`);
function flag(name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) usage(`${name} needs a value`);
  return v;
}
const json = args.includes("--json");
const langs = args.includes("--core") ? CORE_TARGETS
  : flag("--lang")?.split(",").filter(Boolean);
if (langs) for (const l of langs)
  if (!VERIFIABLE_LANGS.includes(l)) usage(`unknown language "${l}" (no verify spec)`);
const forceMissing = flag("--force-missing")?.split(",").filter(Boolean) ?? [];
const toolsOpt = Object.fromEntries(forceMissing.map((t) => [t, null]));
const platform = process.platform === "darwin" ? "brew" : "apt";
const pkgIdx = platform === "brew" ? 1 : 0;

function inventory() {
  let inv = toolchainInventory(langs ?? VERIFIABLE_LANGS, { tools: toolsOpt });
  if (args.includes("--executable")) inv = inv.filter((t) => t.executable);
  return inv;
}

function report(inv: ReturnType<typeof inventory>) {
  const missingByTool = new Map<string, string[]>();
  for (const t of inv) {
    if (t.checkMode !== null) continue; // checkable via some checker
    // One tool per language in the plan: the first checker with a mapped
    // package, else the first checker. Listing every alternative
    // (csc+mcs+dotnet for csharp) would install all of them for one lang.
    const pick = t.tools.find((tool) => PACKAGES[tool.name]?.[pkgIdx]) ?? t.tools[0];
    if (!pick) continue;
    const a = missingByTool.get(pick.name) ?? [];
    a.push(t.lang);
    missingByTool.set(pick.name, a);
  }
  const missing = [...missingByTool.entries()]
    .map(([tool, ls]) => ({
      tool, langs: ls.sort(), unlocks: ls.length,
      package: PACKAGES[tool]?.[pkgIdx] ?? null,
      hint: PACKAGES[tool]?.[2] ?? null,
    }))
    .sort((a, b) => b.unlocks - a.unlocks || a.tool.localeCompare(b.tool));
  // Checkable but not runnable: a checker exists, every runner tool
  // set has a missing member. Differential verify still skips these,
  // so the missing runner tools are install-plan items too.
  const notRunnable = inv
    .filter((t) => t.executable && t.checkMode !== null && t.runnable === false)
    .map((t) => ({ lang: t.lang, checkTool: t.checkTool,
      missingRunnerTools: (t.runnerTools ?? []).filter((r) => !r.path).map((r) => r.name) }));
  const runnerPackages = [...new Set(notRunnable
    .flatMap((t) => t.missingRunnerTools)
    .map((tool) => PACKAGES[tool]?.[pkgIdx]).filter(Boolean))] as string[];
  const packages = [...new Set([
    ...missing.map((m) => m.package).filter(Boolean), ...runnerPackages])] as string[];
  const installCommand = packages.length
    ? platform === "apt"
      ? ["sudo", "apt-get", "install", "-y", ...packages.sort()]
      : ["brew", "install", ...packages.sort()]
    : null;
  return {
    platform,
    specs: inv.length,
    executable: inv.filter((t) => t.executable).length,
    checkOnly: inv.filter((t) => !t.executable).length,
    checkable: inv.filter((t) => t.checkMode !== null).length,
    checkableExecutingChecker: inv.filter((t) => t.checkExecutesCode).length,
    runnable: inv.filter((t) => t.runnable === true).length,
    differentialPossible: inv.filter(
      (t) => t.executable && t.presetRegistered && t.checkMode && t.runnable).length,
    missingTools: missing,
    checkableNotRunnable: notRunnable,
    manualTools: missing.filter((m) => !m.package),
    installCommand,
    languages: inv.map((t) => ({
      lang: t.lang, executable: t.executable, presetRegistered: t.presetRegistered,
      checkMode: t.checkMode, checkTool: t.checkTool,
      checkExecutesCode: t.checkExecutesCode ?? null, runnable: t.runnable,
    })),
  };
}

let r = report(inventory());

if (args.includes("--install")) {
  if (!r.installCommand) {
    console.error("toolchains: nothing mapped to install (all missing tools are manual)");
  } else {
    const cmd = r.installCommand;
    console.error(`toolchains: running ${cmd.join(" ")}`);
    const proc = Bun.spawn(cmd, { stdout: "inherit", stderr: "inherit", stdin: "inherit" });
    const code = await proc.exited;
    console.error(`toolchains: install exited ${code}; re-inventorying (PATH is the truth)`);
    r = report(inventory());
  }
}

if (json) {
  console.log(JSON.stringify(r, null, 2));
} else {
  console.log(`toolchains: ${r.checkable}/${r.specs} checkable ` +
    `(${r.checkableExecutingChecker} only via a checker that executes code), ` +
    `${r.differentialPossible}/${r.executable} executable languages can differentially verify here`);
  if (r.missingTools.length) {
    console.log("missing checker tools (install = unlock, ranked):");
    for (const m of r.missingTools)
      console.log(`  ${m.unlocks} lang${m.unlocks > 1 ? "s" : ""}\t${m.tool}\t` +
        (m.package ? `${platform}: ${m.package}` : `manual${m.hint ? ` (${m.hint})` : ""}`) +
        `\t[${m.langs.slice(0, 8).join(", ")}${m.langs.length > 8 ? ", …" : ""}]`);
  } else console.log("no missing checker tools in scope");
  if (r.checkableNotRunnable.length)
    console.log("checkable but NOT runnable (runner missing, differential still skips): " +
      r.checkableNotRunnable.map((t) =>
        `${t.lang} (checks via ${t.checkTool}, needs ${t.missingRunnerTools.join("/")})`).join(", "));
  if (args.includes("--install-plan") || args.includes("--install")) {
    console.log(r.installCommand
      ? `install plan (${platform}): ${r.installCommand.join(" ")}`
      : "install plan: no mapped packages");
    if (r.manualTools.length)
      console.log(`manual (no ${platform} package mapped): ` +
        r.manualTools.map((m) => m.tool + (m.hint ? ` (${m.hint})` : "")).join(", "));
  }
}
const stillMissing = r.missingTools.length > 0;
process.exit((args.includes("--check") || args.includes("--install")) && stillMissing ? 4 : 0);

// Remaining-format presets (src/langs/formats.ts): markup/data/schema/
// config/build/shell/stylesheet/hardware/proof. Run: bun test tests/formats.test.ts
import { describe, expect, test } from "bun:test";
import {
  Refusal, getPreset, irHash, translate, tryTranslate,
} from "../../packages/kernel/src/index";
import { lookupTaxonomy } from "../../packages/kernel/src/taxonomy";

const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);
const hashOf = (src: string, lang: string) =>
  irHash(getPreset(lang).lift(src).module);

const FORMATS = [
  "bbcode", "creole", "textile", "wikitext", "pod",
  "json5", "jsonc", "json-lines", "ini", "properties", "csv", "tsv", "edn",
  "avro", "json-schema", "openapi", "capnproto",
  "dotenv", "editorconfig", "dockerfile", "nginx-config", "systemd-unit",
  "makefile", "cmake", "bazel", "just",
  "zsh", "nushell", "elvish", "xonsh",
  "less", "sass", "stylus",
  "amaranth", "spinalhdl", "bluespec",
  "tla", "alloy", "why3", "k-framework",
];

describe("registry", () => {
  test("all 40 format presets resolve and are implemented in taxonomy", () => {
    expect(FORMATS.length).toBe(40);
    for (const lang of FORMATS) {
      expect(getPreset(lang).id, lang).toBe(`lang/${lang}`);
      const entry = lookupTaxonomy(lang);
      expect(entry?.status, lang).toBe("implemented");
      expect(entry?.preset, lang).toBe(`lang/${lang}`);
    }
  });
  test("extensions resolve (shared ones stay with their first owner)", () => {
    expect(getPreset("json5").id).toBe("lang/json5");
    expect(getPreset("mk").id).toBe("lang/makefile");
    expect(getPreset("nu").id).toBe("lang/nushell");
    expect(getPreset("avsc").id).toBe("lang/avro");
    expect(getPreset("sv").id).toBe("lang/verilog"); // not stolen
    expect(getPreset("sh").id).toBe("lang/bash"); // not stolen
  });
});

describe("markup", () => {
  test("bbcode round-trip + to markdown", () => {
    const src = "[h1]Hi[/h1]\n\nA [b]bold[/b] [url=https://x.dev]link[/url].\n\n[list]\n[*]one\n[*]two\n[/list]";
    const back = translate(src, "bbcode", "bbcode");
    expect(back.code).toContain("[h1]Hi[/h1]");
    expect(back.code).toContain("[list]");
    const md = translate(src, "bbcode", "markdown");
    expect(md.code).toContain("# Hi");
    expect(md.code).toContain("**bold**");
    expect(md.code).toContain("- one");
  });
  test("bbcode unknown tag is T1, contents kept", () => {
    const r = translate("[color=red]hot[/color]", "bbcode", "markdown");
    expect(r.code).toContain("hot");
    expect(constructs(r)).toContain("bbcode/color");
  });
  test("creole/textile/wikitext/pod headings, emphasis, lists, links", () => {
    expect(translate("= T\n\n**b** //e//", "creole", "markdown").code)
      .toContain("# T");
    expect(translate("h1. T\n\n*b* _e_", "textile", "markdown").code)
      .toContain("**b**");
    expect(translate("== T ==\n\n'''b''' [[Page|link]]", "wikitext", "markdown").code)
      .toContain("## T");
    expect(translate("=head1 T\n\nB<b> L<x|https://x.dev>", "pod", "markdown").code)
      .toContain("# T");
    const pod = translate("# T\n\n- one\n- two", "markdown", "pod");
    expect(pod.code).toContain("=over");
    expect(pod.code).toContain("=item * one");
    expect(pod.code).toContain("=back");
  });
  test("wikitext template refuses T2 cross-format, verbatim at home", () => {
    const src = "Hello {{Infobox|name=x}} world";
    const r = tryTranslate(src, "wikitext", "markdown");
    expect("refused" in r && r.refused).toBe(true);
    const home = tryTranslate(src, "wikitext", "wikitext", { allowLossy: true });
    expect("code" in home && home.code).toContain("{{Infobox");
  });
  test("markdown -> wikitext/creole/textile/bbcode", () => {
    const md = "# Hi\n\nA **bold** [link](https://x.dev).\n\n- one";
    expect(translate(md, "markdown", "wikitext").code).toContain("'''bold'''");
    expect(translate(md, "markdown", "creole").code).toContain("= Hi");
    expect(translate(md, "markdown", "textile").code).toContain("h1. Hi");
    expect(translate(md, "markdown", "bbcode").code).toContain("[b]bold[/b]");
  });
});

describe("data", () => {
  test("json5/jsonc relaxations lift to the same IR as json", () => {
    const json = '{"name":"demo","ports":[80,443]}';
    expect(hashOf("{name: 'demo', ports: [80, 443,]}", "json5"))
      .toBe(hashOf(json, "json"));
    expect(hashOf('{"name": "demo", // c\n "ports": [80, 443,]}', "jsonc"))
      .toBe(hashOf(json, "json"));
    expect(translate("{a: 1}", "json5", "yaml").code).toContain("a: 1");
  });
  test("json-lines <-> json array", () => {
    const r = translate('{"a":1}\n{"a":2}', "json-lines", "json");
    expect(JSON.parse(r.code)).toEqual([{ a: 1 }, { a: 2 }]);
    expect(translate('[{"a":1}]', "json", "json-lines").code).toBe('{"a":1}\n');
  });
  test("ini/properties/dotenv/editorconfig/systemd are string-valued", () => {
    const ini = translate("[server]\nport = 8080", "ini", "json");
    expect(JSON.parse(ini.code)).toEqual({ server: { port: "8080" } });
    const props = translate("app.name=demo\napp.port=8080", "properties", "json");
    expect(JSON.parse(props.code)).toEqual(
      { "app.name": "demo", "app.port": "8080" });
    const env = translate('{"port":8080}', "json", "dotenv");
    expect(env.code).toContain("port=8080"); // keys preserved, not uppercased
    expect(env.report.tier).toBe("T1"); // type stringification reported
    const unit = translate(
      "[Service]\nExecStart=/bin/a\nExecStart=/bin/b", "systemd-unit", "json");
    expect(JSON.parse(unit.code).Service.ExecStart).toEqual(["/bin/a", "/bin/b"]);
    expect(translate("root = true\n\n[*]\nindent_size = 2",
      "editorconfig", "ini").code).toContain("[*]");
  });
  test("csv/tsv quoting, header objects, type loss reported", () => {
    const r = translate('name,age\n"Ada, A.",36', "csv", "json");
    expect(JSON.parse(r.code)).toEqual([{ name: "Ada, A.", age: "36" }]);
    const back = translate('[{"name":"Ada","age":36}]', "json", "csv");
    expect(back.code).toContain("Ada,36");
    expect(back.report.tier).toBe("T1");
    expect(translate("a\tb\n1\t2", "tsv", "csv").code).toContain("a,b");
  });
  test("edn keywords/sets are T1, values survive", () => {
    const r = translate('{:name "demo" :tags #{:a :b}}', "edn", "json");
    const v = JSON.parse(r.code);
    expect(v.name).toBe("demo");
    expect(v.tags).toEqual(["a", "b"]);
    expect(constructs(r)).toContain("edn/set");
    expect(translate('{"name":"demo"}', "json", "edn").code).toContain(":name");
  });
  test("invalid data refuses instead of guessing", () => {
    expect(() => translate("{not json5", "json5", "json")).toThrow(Refusal);
    expect(() => translate('{"a":}', "jsonc", "json")).toThrow(Refusal);
  });
});

describe("schema", () => {
  const AVRO = JSON.stringify({ type: "record", name: "User", fields: [
    { name: "name", type: "string" }, { name: "age", type: ["null", "int"] }] });
  test("avro <-> json-schema <-> capnproto share struct IR", () => {
    const js = translate(AVRO, "avro", "json-schema");
    expect(js.code).toContain('"User"');
    expect(js.code).toContain('"name"');
    const capnp = translate(js.code, "json-schema", "capnproto");
    expect(capnp.code).toContain("struct User");
    expect(capnp.code).toContain("name @0 :Text;");
    const back = translate(capnp.code, "capnproto", "avro");
    expect(JSON.parse(back.code).name).toBe("User");
  });
  test("avro protocol messages become fns; fn emits back as protocol", () => {
    const proto = JSON.stringify({ protocol: "Demo", types: [],
      messages: { greet: { request: [{ name: "who", type: "string" }],
        response: "string" } } });
    const r = translate(proto, "avro", "avro");
    expect(JSON.parse(r.code).messages.greet.response).toBe("string");
  });
  test("openapi operations -> fn, schemas -> struct, route loss T1", () => {
    const src = [
      "openapi: 3.0.3", "info: {title: D, version: '1'}", "paths:",
      "  /users:", "    get:", "      operationId: listUsers",
      "      responses:", "        '200':", "          description: OK",
      "components:", "  schemas:", "    User:", "      type: object",
      "      properties:", "        name: {type: string}",
      "      required: [name]",
    ].join("\n");
    const r = translate(src, "openapi", "openapi");
    expect(r.code).toContain("listUsers");
    expect(r.code).toContain("User");
    expect(constructs(r)).toContain("openapi/route");
    // operations have no JSON Schema form: refused, not dropped
    expect("refused" in tryTranslate(src, "openapi", "json-schema")).toBe(true);
    const schemasOnly = src.split("paths:")[0] + "paths: {}\n" +
      src.slice(src.indexOf("components:"));
    expect(translate(schemasOnly, "openapi", "json-schema").code)
      .toContain('"User"');
  });
  test("capnproto enum/interface/union", () => {
    const src = "enum Role { admin @0; user @1; }\n" +
      "interface Greeter {\n  greet @0 (who :Text) -> (result :Text);\n}";
    const r = translate(src, "capnproto", "capnproto");
    expect(r.code).toContain("enum Role");
    expect(r.code).toContain("greet @0");
    const union = tryTranslate(
      "struct S {\n  union {\n    a @0 :Int32;\n    b @1 :Text;\n  }\n}",
      "capnproto", "avro");
    expect("refused" in union && union.refused).toBe(true);
  });
  test("schema -> protobuf via shared decls", () => {
    const r = translate("struct User {\n  name @0 :Text;\n}",
      "capnproto", "protobuf");
    expect(r.code).toContain("message User");
  });
});

describe("config", () => {
  test("dockerfile instructions round-trip and bridge to yaml", () => {
    const src = "FROM oven/bun:1\nWORKDIR /app\nRUN bun install";
    expect(translate(src, "dockerfile", "dockerfile").code).toContain("FROM oven/bun:1");
    const y = translate(src, "dockerfile", "yaml");
    expect(y.code).toContain("instruction: FROM");
    const env = translate('{"port":"8080"}', "json", "dockerfile");
    expect(env.code).toContain("ENV PORT=8080");
    expect(env.report.tier).toBe("T1");
  });
  test("nginx nested blocks <-> json", () => {
    const src = "server {\n  listen 80;\n  location / {\n    proxy_pass http://x;\n  }\n}";
    const j = translate(src, "nginx-config", "json");
    expect(JSON.parse(j.code).server["location /"].proxy_pass).toBe("http://x");
    expect(translate(j.code, "json", "nginx-config").code).toContain("listen 80;");
  });
});

describe("build", () => {
  const MAKE = "CC = cc\n\nbuild: main.o\n\t$(CC) -o app main.o\n\ntest: build\n\t./app --test";
  test("makefile <-> just share targets/deps/commands", () => {
    const just = translate(MAKE, "makefile", "just");
    expect(just.code).toContain("build: main.o");
    expect(just.code).toContain("./app --test");
    const back = translate(just.code, "just", "makefile");
    expect(back.code).toContain("test: build");
    expect(back.code).toContain("\t./app --test");
  });
  test("cmake <-> bazel share targets/srcs/deps", () => {
    const bazel = translate(
      "add_executable(app main.c)\ntarget_link_libraries(app util)",
      "cmake", "bazel");
    expect(bazel.code).toContain("cc_binary(");
    expect(bazel.code).toContain('deps = [":util"]');
    const cmake = translate(bazel.code, "bazel", "cmake");
    expect(cmake.code).toContain("add_executable(app main.c)");
    expect(cmake.code).toContain("target_link_libraries(app util)");
  });
  test("make conditionals refuse T2; recipes to bazel are T1", () => {
    const cond = tryTranslate("ifeq ($(OS),Windows)\nall:\n\techo win\nendif",
      "makefile", "just");
    expect("refused" in cond && cond.refused).toBe(true);
    const r = translate(MAKE, "makefile", "bazel");
    expect(r.report.tier).toBe("T1");
    expect(constructs(r)).toContain("bazel/commands");
  });
});

describe("shell", () => {
  test("zsh fn/params/if and cross to nushell/bash", () => {
    const src = "greet() {\n  echo \"hi $1\"\n}\ngreet world";
    const nu = translate(src, "zsh", "nushell");
    expect(nu.code).toContain("def greet [arg1]");
    expect(nu.code).toContain("greet world");
    const back = translate(nu.code, "nushell", "zsh");
    expect(back.code).toContain("greet()");
    const cond = translate(
      "name=world\nif [[ $name == world ]]; then\n  echo yes\nfi",
      "zsh", "zsh");
    expect(cond.code).toContain("if [[");
    expect(cond.code).toContain("fi");
  });
  test("elvish/xonsh fns, assignments, bare commands", () => {
    const elv = translate("fn greet {|who|\n  put $who\n}\nvar name = world",
      "elvish", "elvish");
    expect(elv.code).toContain("fn greet {|who|");
    expect(elv.code).toContain('var name = "world"');
    const xon = translate("def greet(who):\n    print(who)\nls -la",
      "xonsh", "xonsh");
    expect(xon.code).toContain("def greet(who):");
    expect(xon.code).toContain("ls -la");
    const nu = translate("def greet [who: string] {\n  print $who\n}",
      "nushell", "elvish");
    expect(nu.code).toContain("fn greet {|who|");
  });
  test("pipelines/redirection refuse T2 in every shell", () => {
    for (const lang of ["zsh", "nushell", "elvish", "xonsh"]) {
      const r = tryTranslate("ls | grep foo", lang, "bash");
      expect("refused" in r && r.refused, lang).toBe(true);
    }
  });
});

describe("stylesheet", () => {
  test("less/sass/stylus vars + nesting, cross to css/scss", () => {
    const less = "@brand: red;\n.card {\n  color: @brand;\n  .title { font-weight: bold; }\n}";
    const css = translate(less, "less", "css");
    expect(css.code).toContain("--brand: red");
    expect(css.code).toContain("var(--brand)");
    const sass = "$brand: red\n.card\n  color: $brand";
    expect(translate(sass, "sass", "less").code).toContain("@brand: red;");
    expect(translate(sass, "sass", "less").code).toContain("color: @brand;");
    const styl = "brand = red\n.card\n  color brand";
    expect(translate(styl, "stylus", "scss").code).toContain("$brand: red;");
    expect(translate(styl, "stylus", "scss").code).toContain("color: $brand;");
    expect(translate(".card { color: red; }", "css", "sass").code)
      .toContain(".card\n  color: red");
  });
  test("less mixin refuses T2 cross-format", () => {
    const r = tryTranslate(".rounded(@r) { border-radius: @r; }",
      "less", "css");
    expect("refused" in r && r.refused).toBe(true);
  });
});

describe("hardware", () => {
  test("amaranth/spinalhdl/bluespec module subset cross-translates", () => {
    const spinal = "class C extends Component {\n  val io = new Bundle {\n" +
      "    val en = in Bool()\n    val out = out Bool()\n  }\n  io.out := io.en\n}";
    const ama = translate(spinal, "spinalhdl", "amaranth");
    expect(ama.code).toContain("class C(Elaboratable)");
    expect(ama.code).toContain("m.d.comb += self.out.eq(self.en)"); // megacook H hardware2
    const bsv = translate(spinal, "spinalhdl", "bluespec");
    expect(bsv.code).toContain("function Bool C(Bool en);");
    expect(bsv.code).toContain("return out;");
    const back = translate(
      "class C(Elaboratable):\n    def elaborate(self, platform):\n" +
      "        m = Module()\n        out = Signal()\n" +
      "        m.d.comb += out.eq(en)\n        return m",
      "amaranth", "spinalhdl");
    expect(back.code).toContain("class C extends Component");
  });
  test("bluespec rules refuse T2; interface lifts to struct", () => {
    const src = "interface Counter;\n  method Bit#(8) value();\nendinterface\n" +
      "module mkCounter(Counter);\n  rule tick;\n    count <= count + 1;\n  endrule\nendmodule";
    const r = tryTranslate(src, "bluespec", "amaranth");
    expect("refused" in r && r.refused).toBe(true);
    const home = tryTranslate(src, "bluespec", "bluespec", { allowLossy: true });
    expect("code" in home && home.code).toContain("rule tick");
  });
});

describe("proof", () => {
  test("tla/alloy/why3 definitions cross-translate", () => {
    const why = translate("---- MODULE M ----\nDouble(x) == x + x\n====",
      "tla", "why3");
    expect(why.code).toContain("let Double (x : int) = (x + x)"); // megacook H formal
    const alloy = translate(
      "module M\n  type user = { name: string; age: int }\nend",
      "why3", "alloy");
    expect(alloy.code).toContain("sig user");
    const tla = translate("sig User {\n  name: one String\n}", "alloy", "tla");
    expect(tla.code).toContain("MODULE");
    expect(tla.code).toContain("User ==");
  });
  test("theorems/facts/lemmas/rules refuse T2, verbatim at home", () => {
    const tlaThm = "---- MODULE M ----\nTHEOREM Spec => []TypeOK\n====";
    expect("refused" in tryTranslate(tlaThm, "tla", "why3")).toBe(true);
    const alloyFact = "sig User {}\nfact { some User }";
    expect("refused" in tryTranslate(alloyFact, "alloy", "tla")).toBe(true);
    const whyLemma = "module M\n  lemma foo: 1 = 1\nend";
    expect("refused" in tryTranslate(whyLemma, "why3", "tla")).toBe(true);
    const kRule = "module DEMO\n  syntax Color ::= \"red\" | \"blue\"\n" +
      "  rule <k> 1 => 2 ... </k>\nendmodule";
    expect("refused" in tryTranslate(kRule, "k-framework", "tla")).toBe(true);
    const home = tryTranslate(kRule, "k-framework", "k-framework",
      { allowLossy: true });
    expect("code" in home && home.code).toContain("rule <k>");
    expect("code" in home && home.code).toContain('syntax Color ::= "red" | "blue"');
  });
  test("k-framework syntax enum + imports", () => {
    const r = translate(
      "module DEMO\n  imports INT\n  syntax Color ::= \"red\" | \"green\"\nendmodule",
      "k-framework", "k-framework");
    expect(r.code).toContain("imports INT");
    expect(r.code).toContain("syntax Color");
  });
});

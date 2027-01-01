// Markup/data/schema/diagram/regex/grammar presets (MEGACOOK track G).
// Run: bun test tests/markup-data.test.ts
import { describe, expect, test } from "bun:test";
import {
  getPreset, irHash, listPresets, translate, tryTranslate,
} from "../../packages/kernel/src/index";
import { lookupTaxonomy } from "../../packages/kernel/src/taxonomy";

export const SAMPLES: Record<string, string> = {
  bibtex: `@article{knuth1984, author={Donald Knuth}, title={Literate {P}rogramming}, year={1984}}\n@book{taocp, author={Donald Knuth}, title={The Art}, year=1968}\n`,
  csv: `name,age,city\n"Ada, A.",36,London\nBob,41,"New\nYork"\n`,
  tsv: `name\tage\nAda\t36\nBob\t41\n`,
  ini: `host = localhost\n[server]\nport = 8080\ntags = a\ntags = b\n[db]\nname = main\n`,
  dotenv: `# comment\nexport HOST=localhost\nGREETING="hello world"\nEMPTY=\n`,
  properties: `host=localhost\nmsg=hello\\u0020world\npath=/a/b\n`,
  plist: `<?xml version="1.0"?><plist version="1.0"><dict><key>name</key><string>demo</string><key>count</key><integer>3</integer><key>ratio</key><real>1.5</real><key>on</key><true/><key>tags</key><array><string>a</string></array></dict></plist>`,
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="10" y="10" width="80" height="80" fill="red"/><text x="50" y="55">Hi</text></svg>`,
  mermaid: `flowchart TD\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]\n  B -.-> D[Retry]\n`,
  plantuml: `@startuml\ncomponent "Web App" as web\ncomponent DB\nweb --> DB : queries\n@enduml\n`,
  "graphviz-dot": `digraph G { A [label="Start"]; B [shape=diamond, label="Ok?"]; A -> B; B -> C [label="yes"]; }`,
  d2: `web: Web App\ndb: Database\nweb -> db: queries\n`,
  "regex-pcre": String.raw`/(?<word>\w+)-(?P<num>\d+)(?=\s)/i`,
  "regex-js": String.raw`/(?<word>\w+)-(\d+)$/gim`,
  "regex-python": String.raw`(?i)(?P<word>\w+)-(?P<num>\d+)`,
  "regex-rust": String.raw`r"(?<word>\w+)-(?<num>\d+)"`,
  "regex-go": "`(?P<word>\\w+)-(?P<num>\\d+)`",
  "regex-re2": String.raw`(?i)(?<word>\w+)-(?<num>\d+)`,
  ebnf: `expr = term, { ("+" | "-"), term };\nterm = number | "(", expr, ")";\nnumber = digit, { digit };\n`,
  peg: `Expr <- Term (('+' / '-') Term)*\nTerm <- Number / '(' Expr ')'\nNumber <- [0-9]+\n`,
  antlr: `grammar Expr;\nexpr: term (('+' | '-') term)*;\nterm: NUMBER | '(' expr ')';\nNUMBER: [0-9]+;\n`,
  "tree-sitter": `module.exports = grammar({\n  name: 'expr',\n  rules: {\n    expr: $ => seq($.term, repeat(seq(choice('+', '-'), $.term))),\n    term: $ => choice($.number, seq('(', $.expr, ')')),\n    number: $ => /[0-9]+/,\n  },\n});\n`,
  "json-schema": JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $defs: {
      User: { type: "object",
        properties: { id: { type: "integer" }, name: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          role: { $ref: "#/$defs/Role" } },
        required: ["id", "name", "tags"] },
      Role: { type: "string", enum: ["ADMIN", "USER"] },
    },
    $ref: "#/$defs/User",
  }),
  openapi: JSON.stringify({
    openapi: "3.1.0", info: { title: "t", version: "1" },
    paths: { "/users/{id}": { get: {
      operationId: "getUser",
      parameters: [{ name: "id", in: "path", required: true,
        schema: { type: "integer" } }],
      responses: { "200": { description: "ok",
        content: { "application/json":
          { schema: { $ref: "#/components/schemas/User" } } } } },
    } } },
    components: { schemas: { User: { type: "object",
      properties: { id: { type: "integer" }, name: { type: "string" } },
      required: ["id", "name"] } } },
  }),
  asyncapi: JSON.stringify({
    asyncapi: "2.6.0", info: { title: "t", version: "1" },
    channels: { userSignedUp: { subscribe: {
      operationId: "onUserSignedUp",
      message: { payload: { $ref: "#/components/schemas/User" } },
    } } },
    components: { schemas: { User: { type: "object",
      properties: { id: { type: "integer" } }, required: ["id"] } } },
  }),
  avro: JSON.stringify({ type: "record", name: "User", fields: [
    { name: "id", type: "long" }, { name: "name", type: "string" },
    { name: "nick", type: ["null", "string"] },
    { name: "tags", type: { type: "array", items: "string" } },
  ] }),
  capnproto: `struct User {\n  id @0 :Int64;\n  name @1 :Text;\n  tags @2 :List(Text);\n}\nenum Role { admin @0; user @1; }\ninterface Api { getUser @0 (id :Int64) -> (result :User); }\n`,
  flatbuffers: `table User {\n  id: long;\n  name: string;\n  nick: string = null;\n  tags: [string];\n}\nenum Role: int { Admin, User }\nroot_type User;\n`,
  "parquet-schema": `message User {\n  REQUIRED INT64 id;\n  REQUIRED BYTE_ARRAY name (STRING);\n  OPTIONAL BYTE_ARRAY nick (STRING);\n  OPTIONAL group tags (LIST) {\n    REPEATED group list {\n      REQUIRED BYTE_ARRAY element (STRING);\n    }\n  }\n}\n`,
  icalendar: `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//x//y//EN\r\nBEGIN:VEVENT\r\nUID:1@example.com\r\nSUMMARY:Meet\\, greet\r\nDTSTART:20261228T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
  vcard: `BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Patrik Marius\r\nEMAIL;TYPE=home:a@example.com\r\nEND:VCARD\r\n`,
  geojson: JSON.stringify({ type: "FeatureCollection", features: [
    { type: "Feature", geometry: { type: "Point", coordinates: [15.83, 50.21] },
      properties: { name: "Hradec" } },
    { type: "Feature",
      geometry: { type: "LineString", coordinates: [[15.8, 50.2], [15.9, 50.3]] },
      properties: { name: "Route" } },
  ] }),
  kml: `<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>Hradec</name><Point><coordinates>15.83,50.21</coordinates></Point></Placemark></Document></kml>`,
  gpx: `<?xml version="1.0"?><gpx version="1.1" creator="x"><wpt lat="50.21" lon="15.83"><name>Hradec</name></wpt><trk><name>Route</name><trkseg><trkpt lat="50.2" lon="15.8"/><trkpt lat="50.3" lon="15.9"/></trkseg></trk></gpx>`,
  "abc-notation": `X:1\nT:Scale\nM:4/4\nL:1/8\nK:C\nC2 D2 E2 F2 G2 A2 B2 c2 |]\n`,
  lilypond: `\\header { title = "Scale" }\n{ \\time 4/4 \\key c \\major c'4 d'4 e'4 f'4 g'4 a'4 b'4 c''4 }\n`,
  musicxml: `<?xml version="1.0"?><score-partwise version="4.0"><work><work-title>Scale</work-title></work><part-list><score-part id="P1"><part-name>Music</part-name></score-part></part-list><part id="P1"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note><note><pitch><step>D</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note></measure></part></score-partwise>`,
};

const hashOf = (src: string, lang: string) =>
  irHash(getPreset(lang).lift(src).module);
const constructs = (r: { report: { entries: { construct: string }[] } }) =>
  r.report.entries.map((e) => e.construct);

describe("registry", () => {
  test("37 new presets resolve; taxonomy agrees; MIDI now implemented", () => {
    const ids = listPresets().map((p) => p.id);
    for (const lang of Object.keys(SAMPLES)) {
      expect(ids, lang).toContain(`lang/${lang}`);
      expect(getPreset(lang).id).toBe(`lang/${lang}`);
      expect(lookupTaxonomy(lang)?.status, lang).toBe("implemented");
      expect(lookupTaxonomy(lang)?.preset, lang).toBe(`lang/${lang}`);
    }
    expect(Object.keys(SAMPLES).length).toBe(37);
    // MIDI is binary; megacook2 shipped a real SMF codec (base64 surface,
    // T1-reported), so it is implemented, not registered.
    expect(lookupTaxonomy("midi")?.status).toBe("implemented");
    expect(getPreset("midi").id).toBe("lang/midi");
  });
});

describe("self round-trip is IR-hash stable", () => {
  test.each(Object.keys(SAMPLES))("%s", (lang) => {
    const src = SAMPLES[lang]!;
    const r = translate(src, lang, lang);
    expect(hashOf(r.code, lang), `${lang} emitted:\n${r.code}`)
      .toBe(hashOf(src, lang));
  });
});

describe("data cross pairs", () => {
  test("csv <-> json <-> tsv keeps rows (strings, no invented numbers)", () => {
    const json = translate(SAMPLES.csv!, "csv", "json");
    expect(JSON.parse(json.code)).toEqual([
      { name: "Ada, A.", age: "36", city: "London" },
      { name: "Bob", age: "41", city: "New\nYork" },
    ]);
    const tsv = tryTranslate(json.code, "json", "tsv");
    // embedded newline has no TSV form: refused, not mangled
    expect("refused" in tsv && constructs(tsv)).toContain("tsv/cell");
  });
  test("ini/dotenv/properties/plist cross through the data model", () => {
    expect(translate(SAMPLES.ini!, "ini", "json").code).toContain('"port": "8080"');
    expect(translate(SAMPLES.dotenv!, "dotenv", "properties").code)
      .toContain("GREETING=hello world");
    expect(translate(SAMPLES.properties!, "properties", "dotenv").code)
      .toContain('msg="hello world"');
    const plistJson = JSON.parse(translate(SAMPLES.plist!, "plist", "json").code);
    expect(plistJson).toEqual({ name: "demo", count: 3, ratio: 1.5, on: true, tags: ["a"] });
    expect(translate(JSON.stringify(plistJson), "json", "plist").code)
      .toContain("<integer>3</integer>");
    // nested -> flat is reported, not silent
    const flat = translate(SAMPLES.ini!, "ini", "dotenv");
    expect(constructs(flat)).toContain("dotenv/nested");
    expect(flat.code).toContain("server_port=8080");
  });
  test("bibtex entries cross to json and back", () => {
    const json = JSON.parse(translate(SAMPLES.bibtex!, "bibtex", "json").code);
    expect(json.entries[0]).toEqual({ type: "article", key: "knuth1984",
      fields: { author: "Donald Knuth", title: "Literate {P}rogramming", year: "1984" } });
    expect(translate(JSON.stringify(json), "json", "bibtex").code)
      .toContain("@article{knuth1984,");
  });
  test("shape mismatches refuse T2 naming the shape", () => {
    const r = tryTranslate(`{"a":1}`, "json", "csv");
    expect("refused" in r && constructs(r)).toContain("csv/shape");
    const r2 = tryTranslate(`# Hi\n`, "markdown", "bibtex");
    expect("refused" in r2 && constructs(r2)).toContain("bibtex/shape");
  });
});

describe("diagrams cross through the graph model", () => {
  test("mermaid -> dot/d2/plantuml keeps nodes, edges, labels", () => {
    const dot = translate(SAMPLES.mermaid!, "mermaid", "graphviz-dot");
    expect(dot.code).toContain('A -> B');
    expect(dot.code).toContain('label="yes"');
    expect(dot.code).toContain("shape=diamond");
    const d2 = translate(SAMPLES.mermaid!, "mermaid", "d2");
    expect(d2.code).toContain("A -> B");
    expect(d2.code).toContain("B -> C: yes");
    const puml = translate(SAMPLES.mermaid!, "mermaid", "plantuml");
    expect(puml.code).toContain("@startuml");
    expect(puml.code).toContain("A --> B");
    const back = translate(dot.code, "graphviz-dot", "mermaid");
    expect(back.code).toContain("flowchart TD");
    expect(back.code).toContain("-->|yes|");
  });
  test("sequence diagrams stay sequence mermaid <-> plantuml", () => {
    const seq = `sequenceDiagram\n  participant A as Alice\n  A->>B: hello\n`;
    const puml = translate(seq, "mermaid", "plantuml");
    expect(puml.code).toContain('participant "Alice" as A');
    const back = translate(puml.code, "plantuml", "mermaid");
    expect(back.code).toContain("sequenceDiagram");
    expect(back.code).toContain("hello");
  });
  test("unsupported diagram types refuse", () => {
    const r = tryTranslate(`pie title Pets\n  "Dogs" : 3\n`, "mermaid", "d2");
    expect("refused" in r && constructs(r)).toContain("mermaid/diagram-type");
  });
});

describe("regex flavors", () => {
  test("named groups convert python <-> js; flags reported", () => {
    const js = translate(SAMPLES["regex-python"]!, "regex-python", "regex-js");
    expect(js.code).toContain("(?<word>");
    expect(js.code).toContain("/i");
    const py = translate(SAMPLES["regex-js"]!, "regex-js", "regex-python");
    expect(py.code).toContain("(?P<word>");
    expect(constructs(py)).toContain("regex-python/flag-g");
  });
  test("lookaround/backrefs refuse into linear-time engines", () => {
    const r = tryTranslate(String.raw`/(a)(?=\1)/`, "regex-js", "regex-rust");
    expect("refused" in r).toBe(true);
    if ("refused" in r) {
      expect(constructs(r)).toContain("regex-rust/lookaround");
      expect(constructs(r)).toContain("regex-rust/backreference");
    }
    const ok = translate(SAMPLES["regex-rust"]!, "regex-rust", "regex-go");
    expect(ok.code).toContain("(?<word>");
    const re2 = translate(SAMPLES["regex-go"]!, "regex-go", "regex-re2");
    expect(re2.code).toContain("(?<word>");
  });
});

describe("grammars cross through the rule model", () => {
  test("ebnf -> peg -> antlr -> tree-sitter -> ebnf keeps rules", () => {
    const peg = translate(SAMPLES.ebnf!, "ebnf", "peg");
    expect(peg.code).toContain("expr <-");
    expect(peg.code).toContain("digit*");
    const antlr = translate(SAMPLES.peg!, "peg", "antlr");
    expect(antlr.code).toContain("grammar Grammar;");
    expect(antlr.code).toContain("Expr:");
    const ts = translate(SAMPLES.antlr!, "antlr", "tree-sitter");
    expect(ts.code).toContain("expr: $ =>");
    expect(ts.code).toContain("$.term");
    const ebnf = translate(SAMPLES["tree-sitter"]!, "tree-sitter", "ebnf");
    expect(ebnf.code).toContain("expr =");
    expect(constructs(ebnf)).toContain("ebnf/grammar-name");
  });
  test("PEG predicates refuse into EBNF/ANTLR", () => {
    const r = tryTranslate(`A <- !'x' .\n`, "peg", "ebnf");
    expect("refused" in r && constructs(r)).toContain("ebnf/predicate");
  });
});

describe("schemas cross through decls (incl. existing GraphQL/Protobuf)", () => {
  test("json-schema -> avro/capnproto/flatbuffers/parquet keeps fields", () => {
    for (const to of ["avro", "capnproto", "flatbuffers", "parquet-schema"]) {
      const r = translate(SAMPLES["json-schema"]!, "json-schema", to);
      expect(r.code, to).toContain("User");
      expect(r.code, to).toContain("tags");
    }
    const gql = translate(SAMPLES["json-schema"]!, "json-schema", "graphql");
    expect(gql.code).toContain("type User");
    const proto = translate(SAMPLES.avro!, "avro", "protobuf");
    expect(proto.code).toContain("message User");
  });
  test("openapi operation -> asyncapi/json-schema refusal honesty", () => {
    const asyncapi = translate(SAMPLES.openapi!, "openapi", "asyncapi");
    expect(asyncapi.code).toContain("getUser");
    const r = tryTranslate(SAMPLES.openapi!, "openapi", "json-schema");
    expect("refused" in r && constructs(r)).toContain("json-schema/operation");
    const capnp = translate(SAMPLES.openapi!, "openapi", "capnproto");
    expect(capnp.code).toContain("interface Api");
    expect(capnp.code).toContain("getUser");
  });
  test("schema -> typescript struct; fn body -> schema refuses", () => {
    const ts = translate(SAMPLES.avro!, "avro", "typescript");
    expect(ts.code).toContain("User");
    const r = tryTranslate(
      `export function add(a: number, b: number): number { return a + b; }\n`,
      "typescript", "avro");
    expect("refused" in r && constructs(r)).toContain("avro/fn-body");
  });
});

describe("calendar/contacts/geo/music", () => {
  test("icalendar/vcard components; cross-kind refuses", () => {
    const json = JSON.parse(translate(SAMPLES.icalendar!, "icalendar", "json").code);
    expect(json.components[0].type).toBe("VEVENT");
    expect(json.components[0].props.SUMMARY).toBe("Meet, greet");
    const r = tryTranslate(SAMPLES.vcard!, "vcard", "icalendar");
    expect("refused" in r && constructs(r)).toContain("icalendar/vcard");
    const r2 = tryTranslate(SAMPLES.icalendar!, "icalendar", "vcard");
    expect("refused" in r2 && constructs(r2)).toContain("vcard/component");
  });
  test("geojson <-> kml/gpx converts features", () => {
    const kml = translate(SAMPLES.geojson!, "geojson", "kml");
    expect(kml.code).toContain("<Placemark>");
    expect(kml.code).toContain("15.83,50.21");
    const gpx = translate(SAMPLES.geojson!, "geojson", "gpx");
    expect(gpx.code).toContain(`lat="50.21"`);
    expect(gpx.code).toContain("<trk>");
    const fromKml = JSON.parse(translate(SAMPLES.kml!, "kml", "geojson").code);
    expect(fromKml.features[0].geometry).toEqual(
      { type: "Point", coordinates: [15.83, 50.21] });
    const fromGpx = JSON.parse(translate(SAMPLES.gpx!, "gpx", "geojson").code);
    expect(fromGpx.features.length).toBe(2);
    expect(fromGpx.features[1].geometry.type).toBe("LineString");
    const kmlToGpx = translate(SAMPLES.kml!, "kml", "gpx");
    expect(kmlToGpx.code).toContain("<gpx");
  });
  test("music crosses abc/lilypond/musicxml with pitches intact", () => {
    const lily = translate(SAMPLES["abc-notation"]!, "abc-notation", "lilypond");
    expect(lily.code).toContain("c'4");
    expect(lily.code).toContain("c''4");
    const abc = translate(SAMPLES.lilypond!, "lilypond", "abc-notation");
    expect(abc.code).toContain("T:Scale");
    expect(abc.code).toContain("C2");
    const xml = translate(SAMPLES["abc-notation"]!, "abc-notation", "musicxml");
    expect(xml.code).toContain("<score-partwise");
    expect(xml.code).toContain("<step>C</step>");
    const back = translate(xml.code, "musicxml", "abc-notation");
    expect(back.code).toContain("C2");
  });
  test("svg is an element tree; wrong root refuses", () => {
    const xml = translate(SAMPLES.svg!, "svg", "xml");
    expect(xml.code).toContain("<rect");
    const r = tryTranslate(`<html><body>x</body></html>`, "svg", "xml");
    expect("refused" in r && constructs(r)).toContain("svg/root");
  });
});

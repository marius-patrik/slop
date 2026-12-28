// Taxonomy registry + misc presets (MATLAB/Wolfram/Prolog/Smalltalk/APL/
// GraphQL/Protobuf/Thrift). Run: bun test tests/taxonomy.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  Refusal, getPreset, irHash, listPresets, translate, tryTranslate,
} from "../src/index";
import {
  TAXONOMY, assertImplemented, extensionConflicts, findByExtension,
  isImplemented, listTaxonomy, lookupTaxonomy, taxonomyStats,
} from "../src/taxonomy";

const norm = (s: string) =>
  s.trim().toLowerCase().replace(/^\./, "").replace(/[\s_-]+/g, "");

describe("taxonomy registry", () => {
  test("200+ entries across every required category", () => {
    const s = taxonomyStats();
    expect(s.total).toBeGreaterThanOrEqual(200);
    expect(s.implemented + s.spec + s.registered).toBe(s.total);
    for (const cat of ["language", "markup", "data", "query", "config",
      "hardware", "proof", "esoteric", "schema", "shell", "stylesheet",
      "template", "build"] as const)
      expect(listTaxonomy({ category: cat }).length, cat).toBeGreaterThan(0);
    // spot-check breadth: one known name per required bucket
    for (const q of ["html", "json", "cypher", "nix", "verilog", "tla",
      "brainfuck", "css", "bash", "handlebars", "makefile", "avro"])
      expect(lookupTaxonomy(q)?.status, q).toBe("registered");
  });

  test("no duplicate ids; no alias/name shadows another entry", () => {
    const ids = TAXONOMY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of TAXONOMY)
      expect(e.id).toMatch(/^[a-z][a-z0-9-]*$/);
    const seen = new Map<string, string>();
    for (const e of TAXONOMY) {
      for (const k of [e.id, e.name, ...e.aliases]) {
        const n = norm(k);
        const prev = seen.get(n);
        expect(prev === undefined || prev === e.id,
          `"${k}" claimed by ${prev} and ${e.id}`).toBe(true);
        seen.set(n, e.id);
      }
    }
  });

  test("every entry is fully described", () => {
    for (const e of TAXONOMY) {
      expect(e.name.length, e.id).toBeGreaterThan(0);
      expect(e.paradigm.length, e.id).toBeGreaterThan(0);
      expect(Array.isArray(e.aliases), e.id).toBe(true);
      expect(Array.isArray(e.extensions), e.id).toBe(true);
      for (const ext of e.extensions)
        expect(ext, `${e.id} ext`).not.toStartWith(".");
      if (e.status === "registered") {
        expect(e.preset, e.id).toBeUndefined();
        expect(e.needs?.length, e.id).toBeGreaterThan(20);
      } else {
        expect(e.preset, e.id).toStartWith("lang/");
      }
    }
  });

  test("implemented/spec entries mirror the real preset registry exactly", () => {
    const presets = listPresets();
    const presetIds = new Set(presets.map((p) => p.id));
    const claimed = TAXONOMY.filter(isImplemented);
    // every claimed preset exists, every preset is claimed once
    for (const e of claimed) expect(presetIds.has(e.preset!), e.id).toBe(true);
    expect(new Set(claimed.map((e) => e.preset)).size).toBe(claimed.length);
    // Other test files register fixture presets (e.g. Ziglike) in-process;
    // those are fine. What must never happen: a live preset for an entry
    // the taxonomy calls registered, or a claimed preset that is missing.
    for (const p of presets) {
      const entry = TAXONOMY.find((e) => e.preset === p.id) ??
        lookupTaxonomy(p.name);
      if (entry) expect(isImplemented(entry), `${p.id} vs ${entry.id}`).toBe(true);
    }
    expect(presets.filter((p) => claimed.some((e) => e.preset === p.id)).length)
      .toBe(claimed.length);
    // spec status is exactly the presetFromSpec pair
    expect(listTaxonomy({ status: "spec" }).map((e) => e.id).sort())
      .toEqual(["kotlin", "swift"]);
    // taxonomy extensions are claimed by the preset, except shared ones
    // deliberately left to another preset (.pl Perl, .m MATLAB, .h C, ...)
    const shared = new Set(extensionConflicts().map((c) => c.extension));
    for (const e of claimed) {
      const preset = getPreset(e.preset!);
      for (const ext of e.extensions)
        if (!shared.has(ext))
          expect(preset.extensions, `${e.id} .${ext}`).toContain(ext);
    }
  });

  test("docs/TAXONOMY.md table covers exactly the registry", () => {
    const doc = readFileSync(new URL("../docs/TAXONOMY.md", import.meta.url), "utf8");
    const rows = [...doc.matchAll(/^\| ([a-z][a-z0-9-]*) \|/gm)].map((m) => m[1]);
    // status-contract table rows are not ids; registry rows are the rest
    const ids = new Set(TAXONOMY.map((e) => e.id));
    const docIds = rows.filter((r) => ids.has(r!));
    expect(new Set(docIds).size).toBe(TAXONOMY.length);
    expect([...docIds].sort()).toEqual([...ids].sort());
    expect(doc).toContain(`${TAXONOMY.length} formats`);
  });

  test("extension conflicts are reported, not resolved", () => {
    const conflicts = extensionConflicts();
    expect(conflicts.length).toBeGreaterThan(10);
    const byExt = new Map(conflicts.map((c) => [c.extension, c.ids]));
    expect(byExt.get("m")).toContain("matlab");
    expect(byExt.get("m")).toContain("objective-c");
    expect(byExt.get("m")).toContain("wolfram");
    expect(byExt.get("pl")).toEqual(["perl", "prolog", "raku"]);
    expect(byExt.get("h")).toEqual(["c", "objective-c"]);
    expect(byExt.get("v")).toContain("verilog");
    expect(byExt.get("v")).toContain("coq");
    // deterministic + complete: recompute independently
    const claims = new Map<string, string[]>();
    for (const e of TAXONOMY)
      for (const ext of e.extensions)
        claims.set(ext, [...(claims.get(ext) ?? []), e.id]);
    for (const [ext, claimants] of claims)
      if (claimants.length > 1)
        expect(byExt.get(ext), ext).toEqual([...claimants].sort());
      else expect(byExt.has(ext), ext).toBe(false);
    expect(findByExtension(".m").map((e) => e.id)).toContain("matlab");
  });

  test("lookup: id/name/alias/unambiguous-ext; ambiguous ext is undefined", () => {
    expect(lookupTaxonomy("octave")?.id).toBe("matlab");
    expect(lookupTaxonomy("Mathematica")?.id).toBe("wolfram");
    expect(lookupTaxonomy("objective c")?.id).toBe("objective-c");
    expect(lookupTaxonomy("C++")?.id).toBe("cpp");
    expect(lookupTaxonomy("c-sharp")?.id).toBe("csharp");
    expect(lookupTaxonomy(".proto")?.id).toBe("protobuf");
    expect(lookupTaxonomy("gql")).toBeUndefined(); // GraphQL vs ISO GQL
    expect(lookupTaxonomy("m")).toBeUndefined();
    expect(lookupTaxonomy("pl")).toBeUndefined();
    expect(lookupTaxonomy("no-such-language-xyz")).toBeUndefined();
  });

  test("assertImplemented: preset entries pass, registered refuse T2 naming needs", () => {
    expect(assertImplemented("matlab").preset).toBe("lang/matlab");
    expect(assertImplemented("kotlin").status).toBe("spec");
    expect(assertImplemented("graphql").preset).toBe("lang/graphql");
    for (const q of ["brainfuck", "verilog", "tla", "html", "cypher", "nix"]) {
      let err: unknown;
      try { assertImplemented(q); } catch (e) { err = e; }
      expect(err, q).toBeInstanceOf(Refusal);
      const report = (err as Refusal).report;
      expect(report.schema).toBe("slop.loss/1");
      expect(report.tier).toBe("T2");
      expect(report.refused).toBe(true);
      expect(report.entries[0]!.code).toBe("SLOP-LOSS-002");
      expect(report.entries[0]!.message).toContain("Needed:");
      expect(report.entries[0]!.message).toContain("semantics");
    }
    expect(() => assertImplemented("no-such-language-xyz"))
      .toThrow(/not in the taxonomy/);
  });

  test("registered entries are unreachable by translate (no fake translation)", () => {
    for (const q of ["brainfuck", "ada", "html", "verilog"]) {
      expect(() => getPreset(q)).toThrow(/unknown language/);
      expect(() => translate("whatever", q, "python")).toThrow(/unknown language/);
    }
  });
});

// ---------------------------------------------------------------------------
const ADD: Record<string, string> = {
  matlab: "function y = add(a, b)\n  y = a + b;\nend\n",
  wolfram: "add[a_, b_] := a + b\n",
  prolog: "add(A, B, R) :- R is A + B.\n",
  smalltalk: "Object >> add: a with: b [ ^ a + b ]\n",
  apl: "add←{⍺+⍵}\n",
};
const SCHEMA: Record<string, string> = {
  graphql: "type User { id: ID! name: String! tags: [String!]! }\n" +
    "enum Role { ADMIN USER }\ntype Query { user(id: ID!): User }\n",
  protobuf: 'syntax = "proto3";\n' +
    "message User { int64 id = 1; string name = 2; repeated string tags = 3; }\n" +
    "enum Role { ADMIN = 0; USER = 1; }\n" +
    "service Api { rpc GetUser (User) returns (User); }\n",
  thrift: "struct User { 1: required i64 id, 2: required string name, " +
    "3: required list<string> tags }\n" +
    "enum Role { ADMIN, USER }\n" +
    "service Api { User getUser(1: i64 id) }\n",
};

describe("misc program presets: cross pairs", () => {
  test("add crosses every program-misc pair and back to python", () => {
    for (const from of Object.keys(ADD)) {
      for (const to of Object.keys(ADD)) {
        if (from === to) continue;
        const r = translate(ADD[from]!, from, to);
        expect(r.code, `${from}->${to}`).toContain("add");
        expect(r.report.refused).toBe(false);
      }
      const py = translate(ADD[from]!, from, "python");
      expect(py.code, `${from}->python`).toMatch(/def add(_with)?\(a, b\)/);
      expect(py.code).toContain("return");
    }
  });

  test("aliases resolve: octave, mathematica, proto", () => {
    expect(translate(ADD.matlab!, "octave", "python").code).toContain("def add");
    expect(translate(ADD.wolfram!, "mathematica", "python").code).toContain("def add");
    expect(translate(SCHEMA.protobuf!, "proto", "thrift").code).toContain("struct User");
  });

  test("loops/print cross matlab -> wolfram/smalltalk/apl/python", () => {
    const src = `function total = sumTo(n)
  total = 0;
  for i = 1:n
    total = total + i;
  end
end
disp(sumTo(10));
`;
    expect(translate(src, "matlab", "wolfram").code).toContain("Do[");
    expect(translate(src, "matlab", "wolfram").code).toContain("Print[sumTo[10]]");
    expect(translate(src, "matlab", "smalltalk").code).toContain("to: n do:");
    expect(translate(src, "matlab", "smalltalk").code).toContain("Transcript show:");
    expect(translate(src, "matlab", "apl").code).toContain(":For i :In");
    expect(translate(src, "matlab", "apl").code).toContain("⎕←");
    expect(translate(src, "matlab", "python").code).toContain("for i in range(1, n + 1):");
  });

  test("smalltalk script + apl dfn + wolfram Module lift", () => {
    const st = translate(
      "| total |\ntotal := 0.\n1 to: 10 do: [ :i | total := total + i ].\n" +
      "Transcript show: total.\n", "smalltalk", "python");
    expect(st.code).toContain("total = 0");
    expect(st.code).toContain("print(total)");
    const apl = translate("sum←{+/⍵}\n⎕←sum 1 2 3\n", "apl", "python");
    expect(apl.code).toContain("def sum(b):");
    const wl = translate(
      "f[x_] := Module[{y = x * 2}, y + 1]\nPrint[f[3]]\n", "wolfram", "python");
    expect(wl.code).toContain("def f(x):");
    expect(wl.code).toContain("print(f(3))");
  });

  test("round-trip IR hash stable for misc program presets", () => {
    for (const lang of Object.keys(ADD)) {
      // hash stable after the first cycle (output-var conventions settle)
      let py = translate(ADD[lang]!, lang, "python");
      for (let i = 0; i < 2; i++) {
        const back = translate(py.code, "python", lang);
        const next = translate(back.code, lang, "python");
        if (i === 1) expect(irHash(next.ir), lang).toBe(irHash(py.ir));
        py = next;
      }
    }
  });
});

describe("misc schema presets: cross pairs", () => {
  test("User/Role/operation cross every schema pair", () => {
    for (const from of Object.keys(SCHEMA)) {
      for (const to of Object.keys(SCHEMA)) {
        if (from === to) continue;
        const r = translate(SCHEMA[from]!, from, to);
        expect(r.code, `${from}->${to}`).toContain("User");
        expect(r.code, `${from}->${to}`).toContain("Role");
        expect(r.code, `${from}->${to}`).toContain("tags");
        expect(r.report.tier).toBe("T1"); // bridges reported, never silent T0
      }
    }
  });

  test("schema -> typescript struct/enum; python class -> graphql", () => {
    const ts = translate(SCHEMA.graphql!, "graphql", "typescript");
    expect(ts.code).toContain("interface User");
    expect(ts.code).toContain("enum Role");
    const gql = translate("class User:\n    id: int\n    name: str\n",
      "python", "graphql");
    expect(gql.code).toContain("type User");
    expect(gql.code).toContain("id: Int!");
  });

  test("fn body emitted to schema refuses T2 (no fake schema translation)", () => {
    for (const to of Object.keys(SCHEMA)) {
      const r = tryTranslate(ADD.matlab!, "matlab", to);
      expect("refused" in r, to).toBe(true);
      if ("refused" in r)
        expect(r.report.entries.map((e) => e.construct)).toContain(`${to}/fn-body`);
    }
  });

  test("schema round-trip: graphql -> thrift -> graphql keeps fields", () => {
    const th = translate(SCHEMA.graphql!, "graphql", "thrift");
    const back = translate(th.code, "thrift", "graphql");
    expect(back.code).toContain("type User");
    expect(back.code).toContain("tags: [String!]!");
    expect(back.code).toContain("enum Role");
  });
});

describe("misc refusals are precise T2, not parse mush", () => {
  const REFUSALS: [string, string, string][] = [
    ["prolog", "parent(tom, bob).\nparent(bob, ann).\n", "prolog/multiple-clauses"],
    ["prolog", "f(X) :- !, g(X).\n", "prolog/cut"],
    ["graphql", "query { user { id } }\n", "graphql/executable"],
    ["graphql", "union U = A | B\n", "graphql/union"],
    ["wolfram", "f[x_] := Which[x > 0, 1, True, 0]\n", "wolfram/functional"],
    ["apl", "x←1∘.+2\n", "apl/operator"],
    ["smalltalk", "Transcript show: 'a'; cr.\n", "smalltalk/cascade"],
    ["matlab", "switch x\n  case 1\n    disp(1);\nend\n", "matlab/control"],
    ["protobuf", "message M { oneof x { string a = 1; } }\n", "protobuf/oneof"],
    ["thrift", "senum S { 'a' }\n", "thrift/senum"],
  ];
  for (const [from, src, construct] of REFUSALS) {
    test(`${from} refuses ${construct}`, () => {
      const r = tryTranslate(src, from, "python");
      expect("refused" in r).toBe(true);
      if ("refused" in r) {
        expect(r.report.tier).toBe("T2");
        expect(r.report.entries.map((e) => e.construct)).toContain(construct);
      }
    });
  }

  test("prolog loop emit refuses (recursion required), allowLossy still reports", () => {
    const src = "def f(n: int) -> int:\n    total = 0\n    for i in range(1, n + 1):\n        total = total + i\n    return total\n";
    const r = tryTranslate(src, "python", "prolog");
    expect("refused" in r).toBe(true);
    if ("refused" in r)
      expect(r.report.entries.map((e) => e.construct)).toContain("prolog/loop");
    const lossy = translate(src, "python", "prolog", { allowLossy: true });
    expect(lossy.report.tier).toBe("T2");
    expect(lossy.report.refused).toBe(false);
  });
});

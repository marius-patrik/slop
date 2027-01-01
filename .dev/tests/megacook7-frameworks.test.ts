// MEGACOOK7 frameworks: new categories templating/llm/vectordb/
// messaging/editor/spreadsheet/hashing (+47 base, +276 pairs),
// generated pair coverage, alias-collision inventory for the new
// synonyms, deliberate gaps unmapped (handlebars render, anthropic
// embeddings, vercelai client, hashlib digests, pulsar subscribe,
// monaco document model). Every concept in the new tables carries a
// T1/T2 note, asserted per derived pair. Alias-level only: every
// rename T1, notes surface as fw/note.
// Run: bun test tests/megacook7-frameworks.test.ts
import { describe, expect, test } from "bun:test";
import {
  FRAMEWORK_GROUPS, frameworkAliasCollisions, frameworkPairCoverage,
  getAliasMap, getFramework, listFrameworks, translateFramework,
  validateFrameworkRegistry,
} from "../../packages/kernel/src/index";

const unmapped = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias-unmapped")
    .map((e) => e.message.split(" ")[0]);
const notes = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/note").map((e) => e.message);

const NEW_CATEGORIES = [
  "templating", "llm", "vectordb", "messaging", "editor",
  "spreadsheet", "hashing",
] as const;

describe("megacook7 registry", () => {
  test("498 base + 4552 pairs = 5050 (was 364/3370 before megacook8); coverage generated", () => {
    const cov = frameworkPairCoverage();
    expect(cov.base).toBe(498); // was 434 before megacook9
    expect(cov.pairs).toBe(4552); // was 4156 before megacook9
    expect(cov.base + cov.pairs).toBe(listFrameworks().length);
    expect(cov.derivedPairs).toBe(4554); // + cypress<->playwright x2
    expect(cov.overlaps).toEqual([
      { pair: "cypress->playwright", categories: ["e2e", "testing"] },
      { pair: "playwright->cypress", categories: ["e2e", "testing"] },
    ]);
    expect(cov.derivedPairs - cov.pairs).toBe(cov.overlaps.length);
    expect(Object.keys(cov.categories).length).toBe(64); // was 56 before megacook9
    expect(validateFrameworkRegistry()).toEqual([]);
    expect(FRAMEWORK_GROUPS.templating).toEqual([
      "ejs", "pug", "handlebars", "nunjucks", "mustache", "jinja2",
      "twig", "erb", "liquidjs"]);
    expect(cov.categories.templating).toEqual({ members: 9, derivedPairs: 72 });
    expect(cov.categories.llm).toEqual({ members: 7, derivedPairs: 42 });
    expect(cov.categories.vectordb).toEqual({ members: 6, derivedPairs: 30 });
    expect(cov.categories.messaging).toEqual({ members: 6, derivedPairs: 30 });
    expect(cov.categories.editor).toEqual({ members: 7, derivedPairs: 42 });
    expect(cov.categories.spreadsheet).toEqual({ members: 6, derivedPairs: 30 });
    expect(cov.categories.hashing).toEqual({ members: 6, derivedPairs: 30 });
    expect(getFramework("jinja2").lang).toBe("python");
    expect(getFramework("twig").lang).toBe("php");
    expect(getFramework("erb").lang).toBe("ruby");
    expect(getFramework("excelize").lang).toBe("go");
    expect(getFramework("poi").lang).toBe("java");
    expect(getFramework("openpyxl").lang).toBe("python");
    expect(getFramework("hashlib").lang).toBe("python");
    // Cross-category pairs still have no preset, reported not faked.
    expect(getAliasMap("handlebars", "openai")).toBeUndefined();
    expect(getAliasMap("bcrypt", "pinecone")).toBeUndefined();
    expect(getAliasMap("monaco", "exceljs")).toBeUndefined();
    expect(getAliasMap("kafkajs", "quill")).toBeUndefined();
  });

  test("every new pair: aliases non-empty and every alias carries a T1/T2 note", () => {
    const members = new Set(NEW_CATEGORIES.flatMap((c) => FRAMEWORK_GROUPS[c]!));
    const pairs = listFrameworks().filter((f) => {
      if (!f.id.includes("->")) return false;
      const [from, to] = f.id.slice(3).split("->");
      return members.has(from!) && members.has(to!);
    });
    expect(pairs.length).toBe(276);
    for (const p of pairs) {
      const aliases = Object.entries(p.aliases ?? {});
      expect(aliases.length).toBeGreaterThan(0);
      for (const [name] of aliases) {
        const note = p.notes?.[name];
        expect(note, `${p.id} alias ${name} has no concept note`).toBeDefined();
        expect(note).toMatch(/^T[12] /);
      }
    }
  });

  test("alias-collision inventory covers new synonyms; all resolve", () => {
    const collisions = frameworkAliasCollisions();
    expect(collisions).toContainEqual(
      { pair: "pinecone->qdrant", target: "client.delete",
        sources: ["index.deleteAll", "index.deleteMany", "index.deleteOne"] });
    expect(collisions).toContainEqual(
      { pair: "jinja2->twig", target: "FilesystemLoader",
        sources: ["DictLoader", "FileSystemLoader", "PackageLoader"] });
    expect(collisions).toContainEqual(
      { pair: "kafkajs->nats", target: "connect",
        sources: ["consumer.connect", "producer.connect"] });
    expect(collisions).toContainEqual(
      { pair: "weaviate->pinecone", target: "index.query",
        sources: ["collection.query.hybrid", "collection.query.nearText",
          "collection.query.nearVector"] });
    expect(collisions).toContainEqual(
      { pair: "excelize->sheetjs", target: "writeFile",
        sources: ["f.Save", "f.SaveAs"] });
    expect(collisions).toContainEqual(
      { pair: "pulsar->mqtt", target: "client.end",
        sources: ["client.close", "consumer.close", "producer.close"] });
    for (const c of collisions) {
      const [from, to] = c.pair.split("->");
      const map = getAliasMap(from!, to!)!;
      for (const s of c.sources) expect(map[s]).toBe(c.target);
    }
  });

  test("many-to-one collapse in a new pair is reported, not silent", () => {
    const r = translateFramework(
      `import { Pinecone } from "@pinecone-database/pinecone";\nindex.deleteOne("a");\nindex.deleteMany([]);\n`,
      "pinecone", "qdrant");
    expect(r.code).toContain(`client.delete("a")`);
    expect(r.code).toContain("client.delete([])");
    expect(r.report.entries.some((e) => e.construct === "fw/alias-collision"
      && e.message.includes("client.delete"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T1 vectordb delete"))).toBe(true);
  });
});

describe("templating: ejs/pug/handlebars/nunjucks/mustache/jinja2/twig/erb/liquidjs", () => {
  test("handlebars -> ejs: compile identity, registerHelper unmapped T2 note", () => {
    const r = translateFramework(
      `import { compile, registerHelper } from "handlebars";\nconst t = compile("hi");\nregisterHelper("x", fn);\n`,
      "handlebars", "ejs");
    expect(r.code).toContain(`import { compile, registerHelper } from "ejs"`);
    expect(unmapped(r)).toEqual(["registerHelper"]);
    expect(notes(r).some((n) => n.startsWith("T2 template helper"))).toBe(true);
    expect(r.report.tier).toBe("T1");
  });

  test("handlebars has no render; compile bridges to jinja2/twig/liquidjs", () => {
    // A compiled handlebars template is called; there is no render name
    // to rename into, and no render name to rename out of.
    expect(getAliasMap("ejs", "handlebars")?.render).toBeUndefined();
    expect(getAliasMap("handlebars", "jinja2")).toEqual({ compile: "env.from_string" });
    expect(getAliasMap("handlebars", "twig")?.compile).toBe("twig.createTemplate");
    expect(getAliasMap("handlebars", "liquidjs")?.compile).toBe("engine.parse");
    expect(getAliasMap("mustache", "liquidjs")?.parse).toBe("engine.parse");
    expect(getAliasMap("mustache", "liquidjs")?.render).toBe("engine.render");
    expect(getAliasMap("erb", "ejs")?.["erb.result"]).toBe("render");
    expect(getAliasMap("jinja2", "nunjucks")?.Environment).toBe("Environment");
    expect(getAliasMap("twig", "jinja2")?.FilesystemLoader).toBe("FileSystemLoader");
  });

  test("jinja2 -> twig cross-language: loader and template.render rename", () => {
    const r = translateFramework(
      `from jinja2 import Environment, FileSystemLoader\ndef f(template):\n    return template.render(name)\n`,
      "jinja2", "twig");
    expect(r.code).toContain("FilesystemLoader");
    expect(r.code).toContain("$twig->render($name)");
    expect(notes(r).some((n) => n.startsWith("T2 template render"))).toBe(true);
  });
});

describe("llm: openai/anthropic/vercelai/langchain/llamaindex/ollama/cohere", () => {
  test("openai -> anthropic: client and chat rename, embeddings have no alias", () => {
    const r = translateFramework(
      `import { OpenAI } from "openai";\nconst client = OpenAI();\nconst r = client.chat.completions.create({});\nconst e = client.embeddings.create({});\n`,
      "openai", "anthropic");
    expect(r.code).toContain(`import { Anthropic } from "@anthropic-ai/sdk"`);
    expect(r.code).toContain("client.messages.create({})");
    // Anthropic has no embeddings API: kept verbatim, no alias faked.
    expect(r.code).toContain("client.embeddings.create({})");
    expect(getAliasMap("openai", "anthropic")?.["client.embeddings.create"])
      .toBeUndefined();
    expect(notes(r).some((n) => n.startsWith("T2 llm chat"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T2 llm client"))).toBe(true);
  });

  test("vercelai has no client; embed bridges to llamaindex, generateText unmapped", () => {
    const r = translateFramework(
      `import { generateText, embed } from "ai";\nconst r = generateText({});\nconst v = embed({});\n`,
      "vercelai", "llamaindex");
    expect(r.code).toContain("embedding.getTextEmbedding({})");
    expect(r.code).toContain("generateText({})"); // verbatim
    expect(unmapped(r)).toContain("generateText");
    expect(getAliasMap("openai", "vercelai")?.OpenAI).toBeUndefined();
    expect(getAliasMap("langchain", "vercelai")?.["model.stream"]).toBe("streamText");
    expect(getAliasMap("ollama", "cohere")?.["ollama.chat"]).toBe("cohere.chat");
    expect(getAliasMap("cohere", "openai")?.["cohere.rerank"]).toBeUndefined();
  });
});

describe("vectordb: pinecone/weaviate/qdrant/chroma/milvus/lancedb", () => {
  test("pinecone -> qdrant client/upsert/query; weaviate connect synonyms", () => {
    expect(getAliasMap("pinecone", "qdrant")?.Pinecone).toBe("QdrantClient");
    expect(getAliasMap("pinecone", "qdrant")?.["index.upsert"]).toBe("client.upsert");
    expect(getAliasMap("pinecone", "qdrant")?.["index.query"]).toBe("client.query");
    expect(getAliasMap("weaviate", "lancedb")?.["weaviate.connectToLocal"])
      .toBe("connect");
    expect(getAliasMap("chroma", "milvus")?.["collection.add"]).toBe("client.insert");
    expect(getAliasMap("lancedb", "chroma")?.["table.search"]).toBeUndefined();
    expect(getAliasMap("milvus", "pinecone")?.["client.flush"]).toBeUndefined();
  });
});

describe("messaging: kafkajs/amqplib/nats/zeromq/pulsar/mqtt", () => {
  test("kafkajs -> nats: subscribe renames, Kafka client unmapped", () => {
    const r = translateFramework(
      `import { Kafka } from "kafkajs";\nconst kafka = Kafka({});\nconsumer.subscribe({});\n`,
      "kafkajs", "nats");
    expect(r.code).toContain("nc.subscribe({})");
    expect(r.code).toContain("Kafka({})"); // verbatim
    expect(unmapped(r)).toEqual(["Kafka"]);
    expect(notes(r).some((n) => n.startsWith("T2 messaging client"))).toBe(true);
  });

  test("pulsar subscribe is consumer creation, not subscribe; mqtt close bridges", () => {
    expect(getAliasMap("mqtt", "pulsar")).toEqual({ "client.end": "client.close" });
    expect(getAliasMap("pulsar", "mqtt")?.["client.subscribe"]).toBeUndefined();
    expect(getAliasMap("amqplib", "pulsar")?.["channel.ack"])
      .toBe("consumer.acknowledge");
    expect(getAliasMap("zeromq", "nats")?.Publisher).toBeUndefined();
    expect(getAliasMap("nats", "mqtt")?.["nc.publish"]).toBe("client.publish");
  });
});

describe("editor: codemirror/monaco/tiptap/quill/lexical/slate/prosemirror", () => {
  test("codemirror -> prosemirror identity view/state; focus bridges all", () => {
    const r = translateFramework(
      `import { EditorView, EditorState } from "@codemirror/view";\nconst v = EditorView({});\nview.focus();\n`,
      "codemirror", "prosemirror");
    expect(r.code).toContain(`from "prosemirror-state"`);
    expect(r.code).toContain("EditorView({})");
    expect(getAliasMap("codemirror", "monaco")?.["view.focus"]).toBe("editor.focus");
    expect(getAliasMap("tiptap", "lexical")?.["editor.commands.focus"])
      .toBe("editor.focus");
    expect(getAliasMap("slate", "quill")?.["ReactEditor.focus"]).toBe("quill.focus");
    expect(getAliasMap("lexical", "slate")?.createEditor).toBe("createEditor");
    expect(getAliasMap("monaco", "tiptap")?.["monaco.editor.create"]).toBeUndefined();
    expect(getAliasMap("quill", "prosemirror")?.["quill.getContents"]).toBeUndefined();
  });
});

describe("spreadsheet: exceljs/sheetjs/openpyxl/excelize/poi/phpspreadsheet", () => {
  test("exceljs -> openpyxl cross-language: sheet create and save rename", () => {
    const r = translateFramework(
      `import { Workbook } from "exceljs";\nconst workbook = Workbook();\nworkbook.addWorksheet("s");\nworkbook.xlsx.writeFile("f.xlsx");\n`,
      "exceljs", "openpyxl");
    expect(r.code).toContain("from openpyxl import Workbook");
    expect(r.code).toContain(`wb.create_sheet("s")`);
    expect(r.code).toContain(`wb.save("f.xlsx")`);
    expect(notes(r).some((n) => n.startsWith("T1 spreadsheet save"))).toBe(true);
  });

  test("sheetjs data names and poi workbook synonyms", () => {
    expect(getAliasMap("sheetjs", "exceljs")?.["utils.json_to_sheet"]).toBeUndefined();
    expect(getAliasMap("poi", "openpyxl")?.HSSFWorkbook).toBe("Workbook");
    expect(getAliasMap("excelize", "poi")?.OpenFile).toBe("WorkbookFactory.create");
    expect(getAliasMap("phpspreadsheet", "excelize")?.["IOFactory::load"])
      .toBe("OpenFile");
  });
});

describe("hashing: bcrypt/bcryptjs/argon2/passlib/hashlib/libsodium", () => {
  test("bcrypt -> argon2: compare -> verify, genSalt unmapped", () => {
    const r = translateFramework(
      `import { hash, compare, genSalt } from "bcrypt";\nconst h = hash(pw, 10);\nconst ok = compare(pw, h);\n`,
      "bcrypt", "argon2");
    expect(r.code).toContain(`import { hash, verify, genSalt } from "argon2"`);
    expect(r.code).toContain("verify(pw, h)");
    expect(unmapped(r)).toEqual(["genSalt"]);
    expect(notes(r).some((n) => n.startsWith("T2 password salt"))).toBe(true);
  });

  test("hashlib digests are not password hashes; pbkdf2_hmac is the hash entry", () => {
    const r = translateFramework(
      `from hashlib import sha256, pbkdf2_hmac\ndef f(pw):\n    return pbkdf2_hmac("sha256", pw, salt, 1000)\n`,
      "hashlib", "bcrypt");
    expect(r.code).toContain(`hash("sha256", pw, salt, 1000)`);
    expect(unmapped(r)).toEqual(["sha256"]);
    expect(notes(r).some((n) => n.startsWith("T2 sha256 digest"))).toBe(true);
    expect(getAliasMap("bcrypt", "hashlib")).toEqual({ hash: "pbkdf2_hmac" });
    expect(getAliasMap("argon2", "passlib")?.needsRehash)
      .toBe("pwd_context.needs_update");
    expect(getAliasMap("libsodium", "argon2")?.["crypto_pwhash_str_verify"])
      .toBe("verify");
  });
});

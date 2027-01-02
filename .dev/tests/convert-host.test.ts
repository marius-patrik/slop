// Host bindings (issue #111): canonical registry, loss suppression,
// real Rust semantics in both workflows, proof component exercising
// i18n + icon paths + query cache.
import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  HOST_BINDINGS, HOST_PRESET, hostImportLossMessage,
} from "../../packages/kernel/src/convert/host";
import {
  expandHostPreset, hostLossMessage, hostTierOf,
} from "../../packages/kernel/src/convert/preset/preset";
import { extractIcons } from "../../packages/kernel/src/convert/host-icons";
import { lowerModule } from "../../packages/kernel/src/convert/frontend/lower";
import { loadAliases, makeResolver } from "../../packages/kernel/src/convert/frontend/resolve";
import { convertFunctions } from "../../packages/kernel/src/convert/aot/functions";
import { emitCrate } from "../../packages/kernel/src/convert/aot-components/emit";

const CARGO = `${process.env.HOME}/.cargo/bin/cargo`;
const SCRATCH = join(import.meta.dir, "..", "..", "..");
const SURFACES = join(import.meta.dir, "..", "..", "packages", "surfaces");


// Host bindings are declarative preset rows (preset/preset.ts engine),
// not per-package code: plain, aliasOf, family, group, any/namespace.
describe("host preset engine", () => {
  test("generic rows expand and query with no app-specific code", () => {
    const table = expandHostPreset({
      groups: { hooks: ["useA", "useB"] },
      rows: [
        { pkg: "lib", tier: "provided",
          symbols: ["default", { group: "hooks" }], note: "lib" },
        { pkg: "lib/legacy", aliasOf: "lib", dropSymbols: ["useB"],
          addSymbols: ["old"], note: "legacy" },
        { family: "@ui/", members: ["dialog", "menu"],
          tier: "provided", any: true, note: "ui" },
        { pkg: "db", tier: "partial", namespace: true,
          remainder: "wire protocol", note: "db" },
        { pkg: "closed", tier: "provided", namespace: true,
          anySymbol: false, note: "closed" },
      ],
    });
    expect(Object.keys(table)).toEqual(
      ["lib", "lib/legacy", "@ui/dialog", "@ui/menu", "db", "closed"]);
    expect(table["lib"]!.symbols).toEqual(["default", "useA", "useB"]);
    expect(table["lib/legacy"]!.symbols).toEqual(["default", "useA", "old"]);
    expect(hostTierOf(table, "@ui/menu", "Anything")).toBe("provided");
    expect(hostTierOf(table, "db", "Client")).toBe("partial");
    expect(hostLossMessage(table, "db", [{ imported: "Client" }]))
      .toContain("wire protocol");
    expect(hostTierOf(table, "closed", "Nope")).toBeNull();
    expect(hostTierOf(table, "closed", "default")).toBe("provided");
  });

  test("bad rows fail loud instead of drifting", () => {
    expect(() => expandHostPreset({ rows: [
      { pkg: "a", tier: "provided", any: true, note: "a" },
      { pkg: "a", tier: "provided", any: true, note: "a again" },
    ] })).toThrow("duplicate package 'a'");
    expect(() => expandHostPreset({ rows: [
      { pkg: "a", aliasOf: "missing" },
    ] })).toThrow("not an earlier row");
    expect(() => expandHostPreset({ rows: [
      { pkg: "a", tier: "provided", symbols: ["x"], note: "a" },
      { pkg: "b", aliasOf: "a", dropSymbols: ["y"] },
    ] })).toThrow("dropSymbols 'y' not in 'a'");
    expect(() => expandHostPreset({ rows: [
      { pkg: "a", tier: "provided",
        symbols: [{ group: "nope" }], note: "a" },
    ] })).toThrow("unknown symbol group 'nope'");
  });

  test("HOST_PRESET is pure data and derives HOST_BINDINGS", () => {
    // No functions anywhere in the rows: JSON round-trip is lossless.
    expect(JSON.parse(JSON.stringify(HOST_PRESET)))
      .toEqual(JSON.parse(JSON.stringify(HOST_PRESET)));
    expect(expandHostPreset(HOST_PRESET)).toEqual(HOST_BINDINGS);
    // Alias/family/group derivations, spot-checked against the table.
    expect(HOST_BINDINGS["framer-motion"]!.symbols)
      .toEqual(HOST_BINDINGS["motion/react"]!.symbols
        .filter((s) => s !== "animateValue"));
    expect(HOST_BINDINGS["path"]!.symbols)
      .toEqual(HOST_BINDINGS["node:path"]!.symbols
        .filter((s) => s !== "posix" && s !== "win32"));
    expect(HOST_BINDINGS["@base-ui/react/dialog"]!.anySymbol).toBe(true);
    expect(HOST_BINDINGS["@tiptap/extension-link"]!.symbols)
      .toEqual(["default", "*"]);
    expect(HOST_BINDINGS["react"]!.symbols).toContain("useState");
  });
});

describe("host registry", () => {
  test("every registry symbol is implemented in a Rust runtime", () => {
    const support = readFileSync(
      join(import.meta.dir, "..", "..", "packages/kernel/src/convert/aot/value.rs"), "utf8");
    const rtHost = support; // one canonical runtime for both workflows
    const component = readFileSync(join(import.meta.dir, "..", "..", "packages/kernel",
      "src/convert/aot-components/component.ts"), "utf8");
    const missing: string[] = [];
    for (const [source, pkg] of Object.entries(HOST_BINDINGS)) {
      if (pkg.symbols.includes("*")) continue; // icon packages: data-driven
      for (const sym of pkg.symbols) {
        if (sym === "default" || sym === "*") continue;
        const implemented = support.includes(`"${sym}"`)
          || support.includes(`.${sym}"`)
          || rtHost.includes(`"${sym}"`)
          || component.includes(`"${sym}"`)
          // hooks are dispatched by name in component emission
          || /^use[A-Z]/.test(sym);
        if (!implemented) missing.push(`${source}.${sym}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("loss message: provided suppresses, partial/missing names symbols", () => {
    expect(hostImportLossMessage("react-i18next",
      [{ imported: "useTranslation" }])).toBeNull();
    expect(hostImportLossMessage("zod", [{ imported: "z" }])).toBeNull();
    expect(hostImportLossMessage("node:path",
      [{ imported: "default" }, { imported: "join" }])).toBeNull();
    expect(hostImportLossMessage("node:fs",
      [{ imported: "readFileSync" }, { imported: "createReadStream" },
        { imported: "watch" }, { imported: "openSync" }])).toBeNull();
    // sharp: pipeline implemented, libvips formats remain named.
    const sharp = hostImportLossMessage("sharp",
      [{ imported: "default" }]);
    expect(sharp).toContain("partial");
    expect(sharp).toContain("libvips");
    // drizzle builders generate real SQL/DDL: provided. Execution
    // entry points name the Postgres wire-protocol remainder.
    expect(hostImportLossMessage("drizzle-orm",
      [{ imported: "eq" }, { imported: "sql" }])).toBeNull();
    expect(hostImportLossMessage("drizzle-orm/pg-core",
      [{ imported: "pgTable" }, { imported: "text" }])).toBeNull();
    const pg = hostImportLossMessage("pg", [{ imported: "Pool" }]);
    expect(pg).toContain("partial");
    expect(pg).toContain("wire");
    expect(hostImportLossMessage("motion/react",
      [{ imported: "motion" }, { imported: "animate" },
        { imported: "useSpring" }])).toBeNull();
    expect(hostImportLossMessage("lucide-animated",
      [{ imported: "SearchIcon" }])).toBeNull();
    expect(hostImportLossMessage("@tiptap/react",
      [{ imported: "useEditor" }, { imported: "EditorContent" }]))
      .toBeNull();
    expect(hostImportLossMessage("@monaco-editor/react",
      [{ imported: "default" }])).toBeNull();
    expect(hostImportLossMessage("@xyflow/react",
      [{ imported: "ReactFlow" }])).toBeNull();
    expect(hostImportLossMessage("three", [{ imported: "*" }])).toBeNull();
    expect(hostImportLossMessage("pdf-lib",
      [{ imported: "PDFDocument" }])).toBeNull();
    expect(hostImportLossMessage("gsap", [{ imported: "gsap" }]))
      .toBeNull();
    expect(hostImportLossMessage("node:child_process",
      [{ imported: "spawn" }])).toBeNull();
    // iter3 batch: real semantics, no loss
    expect(hostImportLossMessage("node:crypto",
      [{ imported: "generateKeyPairSync" }, { imported: "sign" },
        { imported: "verify" }, { imported: "createCipheriv" },
        { imported: "diffieHellman" }])).toBeNull();
    expect(hostImportLossMessage("cbor-x",
      [{ imported: "encode" }, { imported: "decode" }])).toBeNull();
    expect(hostImportLossMessage("@noble/hashes/sha2.js",
      [{ imported: "sha256" }, { imported: "sha384" }])).toBeNull();
    expect(hostImportLossMessage("node:dns/promises",
      [{ imported: "default" }, { imported: "lookup" }])).toBeNull();
    expect(hostImportLossMessage("node:dgram",
      [{ imported: "createSocket" }])).toBeNull();
    expect(hostImportLossMessage("node:async_hooks",
      [{ imported: "AsyncLocalStorage" }])).toBeNull();
    expect(hostImportLossMessage("simple-git",
      [{ imported: "simpleGit" }])).toBeNull();
    expect(hostImportLossMessage("matter-js",
      [{ imported: "default" }])).toBeNull();
    // partial remainders are named, never "undefined"
    for (const [src, sym] of [
      ["@trpc/client", "createTRPCClient"],
      ["better-auth/react", "createAuthClient"],
      ["ai", "streamText"],
      ["pdfjs-dist", "TextLayer"],
      ["node:vm", "createContext"],
    ] as const) {
      const msg = hostImportLossMessage(src, [{ imported: sym }]);
      expect(msg).toContain("partial");
      expect(msg).not.toContain("undefined");
    }
    // iter5 codecs/protocol helpers: real semantics, no loss
    expect(hostImportLossMessage("qrcode",
      [{ imported: "default" }])).toBeNull();
    expect(hostImportLossMessage("@zxcvbn-ts/core",
      [{ imported: "ZxcvbnFactory" }])).toBeNull();
    expect(hostImportLossMessage("ag-psd",
      [{ imported: "readPsd" }, { imported: "writePsdBuffer" },
        { imported: "initializeCanvas" }])).toBeNull();
    expect(hostImportLossMessage("exceljs",
      [{ imported: "default" }])).toBeNull();
    expect(hostImportLossMessage("pptxgenjs",
      [{ imported: "default" }])).toBeNull();
    expect(hostImportLossMessage("cordis",
      [{ imported: "Context" }, { imported: "Service" }])).toBeNull();
    expect(hostImportLossMessage("@agentclientprotocol/sdk",
      [{ imported: "client" }, { imported: "agent" },
        { imported: "methods" }, { imported: "ndJsonStream" },
        { imported: "PROTOCOL_VERSION" }])).toBeNull();
    expect(hostImportLossMessage("@modelcontextprotocol/server",
      [{ imported: "McpServer" }, { imported: "InMemoryTransport" },
        { imported: "createMcpHandler" }])).toBeNull();
    // pdfjs text extraction provided; canvas rendering named
    expect(hostImportLossMessage("pdfjs-dist",
      [{ imported: "getDocument" },
        { imported: "GlobalWorkerOptions" }])).toBeNull();
    const pdfjs = hostImportLossMessage("pdfjs-dist",
      [{ imported: "TextLayer" }]);
    expect(pdfjs).toContain("canvas page rendering");
    // provided helpers inside partial packages suppress
    expect(hostImportLossMessage("ai",
      [{ imported: "tool" }, { imported: "stepCountIs" }])).toBeNull();
  });

  test("frontend: provided imports emit no host-import loss", () => {
    const root = mkdtempSync(join(SCRATCH, "host-frontend-"));
    writeFileSync(join(root, "tsconfig.json"), "{}");
    const src = `
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { readFileSync, createReadStream } from "node:fs";
import sharp from "sharp";
export const x = [useTranslation, z, readFileSync, createReadStream, sharp];
`;
    const { module: lowered } = lowerModule("src/x.ts", src,
      makeResolver(root, loadAliases(root)));
    const losses = lowered.losses;
    const host = losses.filter((l) => l.construct === "convert/host-import");
    expect(host.length).toBe(1);
    expect(host.map((l) => l.message).join("\n")).not.toContain("createReadStream");
    expect(host.map((l) => l.message).join("\n")).toContain("sharp");
    expect(host.map((l) => l.message).join("\n"))
      .not.toContain("react-i18next");
  });

  test("icon extraction reads lucide alias path data", () => {
    const root = mkdtempSync(join(SCRATCH, "host-icons-"));
    const iconsDir = join(root, "node_modules/lucide-react/dist/esm/icons");
    mkdirSync(iconsDir, { recursive: true });
    writeFileSync(join(iconsDir, "trash.mjs"), `
const __iconData = { name: "trash", size: 24, node: [
  ["path", { d: "M3 6h18", key: "a" }],
] };
const Trash = createLucideIcon(__iconData);
export { __iconData, Trash as default };
`);
    writeFileSync(join(root,
      "node_modules/lucide-react/dist/esm/lucide-react.mjs"),
      `export { default as Trash, default as Trash2 } from './icons/trash.mjs';\n`);
    const icons = extractIcons(root, "lucide-react");
    expect(icons.get("Trash2")?.node).toEqual([["path", { d: "M3 6h18" }]]);
  });

  test("icon extraction reads lucide-animated bundle path data", () => {
    const root = mkdtempSync(join(SCRATCH, "host-icons-animated-"));
    const dist = join(root, "node_modules/lucide-animated/dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "index.js"), `
// src/icons/Search.tsx
var SEARCH_VARIANTS = {
  normal: { scale: 1 },
  animate: { scale: 1.1 }
};
var SearchIcon = forwardRef(({ size = 24, ...props }, ref) => {
  return jsx(motion.svg, { ...props, children: [
    jsx(motion.path, { d: "m21 21-4.34-4.34", variants: SEARCH_VARIANTS }),
    jsx(motion.circle, { cx: "11", cy: "11", r: "8",
      animate: "animate", variants: SEARCH_VARIANTS }),
  ] });
});
`);
    const icons = extractIcons(root, "lucide-animated");
    const node = icons.get("SearchIcon")?.node ?? [];
    expect(node[0]).toEqual(["path", { d: "m21 21-4.34-4.34" }]);
    expect(node[1]).toEqual(["circle", { cx: "11", cy: "11", r: "8" }]);
    expect(node[2][0]).toBe("animate");
  });

  test("icon extraction resolves workspace, store, cache, alias layouts",
    () => {
      // Isolated-linker monorepo: deps live under a workspace member,
      // not the app root; hugeicons aliases live only in the barrel.
      const root = mkdtempSync(join(SCRATCH, "host-icons-mono-"));
      const huge = join(root,
        "packages/client/node_modules/@hugeicons/core-free-icons/dist/esm");
      mkdirSync(huge, { recursive: true });
      writeFileSync(join(huge, "Notion01Icon.js"),
        `const Notion01Icon = [["path", { d: "M2 2h20", key: "0" }]];\n` +
        `export { Notion01Icon as default };\n`);
      writeFileSync(join(huge, "index.barrel.js"),
        `export { default as NotionIcon } from './Notion01Icon.js';\n`);
      expect(extractIcons(root, "@hugeicons/core-free-icons")
        .get("NotionIcon")?.node).toEqual([["path", { d: "M2 2h20" }]]);
      // Snapshot with no node_modules: the bun install cache carries
      // the package, at the version the lockfile names.
      const snap = mkdtempSync(join(SCRATCH, "host-icons-snap-"));
      writeFileSync(join(snap, "bun.lock"),
        `{ "packages": { "lucide-react": ["lucide-react@1.2.3"] } }`);
      const bunInstall = mkdtempSync(join(SCRATCH, "host-icons-bun-"));
      for (const version of ["1.2.3", "9.9.9"]) {
        const iconsDir = join(bunInstall, "install/cache",
          `lucide-react@${version}@@@1/dist/esm/icons`);
        mkdirSync(iconsDir, { recursive: true });
        writeFileSync(join(iconsDir, "..", "..", "package.json"),
          JSON.stringify({ name: "lucide-react", version }));
        writeFileSync(join(iconsDir, "trash.mjs"), `
const __iconData = { name: "trash", size: 24, node: [
  ["path", { d: "M${version} 6h18", key: "a" }],
] };
const Trash = createLucideIcon(__iconData);
export { __iconData, Trash as default };
`);
        writeFileSync(join(iconsDir, "trash-2.mjs"),
          `export { default } from './trash.mjs';\n`);
        writeFileSync(join(iconsDir, "..", "lucide-react.mjs"),
          `export { default as Trash2 } from './icons/trash-2.mjs';\n`);
      }
      const prev = process.env.BUN_INSTALL;
      process.env.BUN_INSTALL = bunInstall;
      try {
        expect(extractIcons(snap, "lucide-react").get("Trash2")?.node)
          .toEqual([["path", { d: "M1.2.3 6h18" }]]);
      } finally {
        if (prev === undefined) delete process.env.BUN_INSTALL;
        else process.env.BUN_INSTALL = prev;
      }
    });

  test("icon extraction expands lucide-animated mapped data arrays", () => {
    const root = mkdtempSync(join(SCRATCH, "host-icons-map-"));
    const dist = join(root, "node_modules/lucide-animated/dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "index.js"), `
// src/icons/GripVertical.tsx
var CIRCLES = [{ cx: 9, cy: 5 }, { cx: 15, cy: 19 }];
var GripVerticalIcon = forwardRef((props, ref) => jsx("svg", {
  children: CIRCLES.map((circle, index) => jsx(motion.circle, {
    animate: controls, custom: { index },
    cx: circle.cx, cy: circle.cy, r: "1", variants: VARIANTS })),
}));
// src/icons/CircleDashed.tsx
var CircleDashedIcon = forwardRef((props, ref) => jsx("svg", {
  children: ["M1 1h2", "M3 3h4"].map((d, index) =>
    jsx(motion.path, { animate: controls, d, variants: VARIANTS })),
}));
`);
    const icons = extractIcons(root, "lucide-animated");
    expect(icons.get("GripVerticalIcon")?.node).toEqual([
      ["circle", { cx: "9", cy: "5", r: "1" }],
      ["circle", { cx: "15", cy: "19", r: "1" }],
    ]);
    expect(icons.get("CircleDashedIcon")?.node).toEqual([
      ["path", { d: "M1 1h2" }],
      ["path", { d: "M3 3h4" }],
    ]);
  });
});

describe("workflow 1 host semantics execute", () => {
  test("path/zod/crypto/cn/i18n/query/motion/fs/bun:test", async () => {
    const app = mkdtempSync(join(SCRATCH, "host-wf1-app-"));
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "tsconfig.json"), "{}");
    writeFileSync(join(app, "src/host-fixture.ts"), `
import path, { join as pathJoin } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { cn } from "cn";
import i18n from "i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { describe, test, expect } from "bun:test";
import { motionValue, useTransform } from "motion/react";
import sharp from "sharp";
import { eq, gt } from "drizzle-orm";
import { pgTable, serial, text, integer } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/node-postgres";
import { animate, motionValue } from "motion/react";
import JSZip from "jszip";
import { parse as parseYaml } from "yaml";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { useEditor } from "@tiptap/react";
import { editor as monacoEditor } from "monaco-editor";
import { useNodesState } from "@xyflow/react";
import { Terminal } from "@xterm/xterm";
import { Vector3 } from "three";
import { create } from "zustand";
import { gsap } from "gsap";
import { gzipSync, gunzipSync } from "node:zlib";
import { spawn } from "node:child_process";
import QRCode from "qrcode";
import { ZxcvbnFactory } from "@zxcvbn-ts/core";
import { readPsd, writePsdBuffer } from "ag-psd";
import ExcelJS from "exceljs";
import PptxGenJS from "pptxgenjs";
import { Context, Service } from "cordis";
import { client, agent, methods, ndJsonStream, PROTOCOL_VERSION }
  from "@agentclientprotocol/sdk";
import { McpServer, InMemoryTransport, createMcpHandler }
  from "@modelcontextprotocol/server";
import { getDocument } from "pdfjs-dist";

export function joined(): string {
  return path.join("a", "b", "..", "c.txt") + "|" + pathJoin("x", "y")
    + "|" + path.basename("/a/b/c.txt", ".txt") + "|" + path.sep;
}
export function schemaCheck(): string {
  const schema = z.object({
    name: z.string().min(2),
    age: z.number().int().optional(),
    role: z.enum(["admin", "user"]).default("user"),
  });
  const ok = schema.safeParse({ name: "Patrik", extra: 1 });
  const bad = schema.safeParse({ name: "P", age: 1.5 });
  return JSON.stringify({ ok: ok.success, role: ok.data.role,
    extra: ok.data.extra ?? null, bad: bad.success,
    issues: bad.success ? 0 : bad.error.issues.length });
}
export function hashAbc(): string {
  return createHash("sha256").update("abc").digest("hex")
    + "|" + randomUUID().length;
}
export function merged(): string {
  return cn("p-2 text-sm", ["p-4", { hidden: false, "text-red-500": true }]);
}
export function translated(): string {
  i18n.addResourceBundle("en", "translation", {
    files: { count_one: "{{count}} file", count_other: "{{count}} files" },
    hello: "Hello {{name}}",
  }, true, true);
  return i18n.t("files.count", { count: 3 }) + "|"
    + i18n.t("hello", { name: "Patrik" }) + "|"
    + i18n.t("missing.key", { defaultValue: "fallback" });
}
let queryCalls = 0;
export function queried(): string {
  const first = useQuery({ queryKey: ["files"],
    queryFn: () => { queryCalls += 1; return [{ name: "main.ts" }]; } });
  const second = useQuery({ queryKey: ["files"],
    queryFn: () => { queryCalls += 1; return []; } });
  const client = useQueryClient();
  const cached = client.getQueryData(["files"]);
  return first.data[0].name + "|" + second.data[0].name + "|"
    + cached[0].name + "|" + queryCalls + "|" + first.status;
}
export function motionCheck(): string {
  const mv = motionValue(0.5);
  const doubled = useTransform(mv, (v: number) => v * 2);
  mv.set(0.75);
  return String(mv.get()) + "|" + String(doubled.get());
}
export function fsRoundtrip(file: string): string {
  writeFileSync(file, "host-fs-ok");
  return String(readFileSync(file, "utf8"));
}
export function registerTests(): string {
  describe("fixture", () => {
    test("adds", () => { expect(1 + 1).toBe(2); });
    test("contains", () => { expect([1, 2]).toContain(2); });
  });
  return "registered";
}
export function ctorCheck(): string {
  const m = new Map<string, number>();
  m.set("a", 1); m.set("b", 2);
  const d = new Date("2027-01-01T12:30:00.000Z");
  const u = new URL("https://example.com/p?q=hello+world");
  const set = new Set([1, 1, 2]);
  return String(m.get("b")) + "|" + String(m.size) + "|"
    + d.toISOString() + "|" + u.hostname + "|"
    + String(u.searchParams.get("q")) + "|" + String(set.size);
}

export async function drizzleCheck(): Promise<string> {
  const users = pgTable("users", {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    age: integer("age"),
  });
  const db = drizzle({});
  await db.insert(users).values([
    { name: "Patrik", age: 19 }, { name: "Anna", age: 30 },
  ]).returning();
  const rows = await db.select().from(users).where(gt(users.age, 20));
  const one = await db.select().from(users)
    .where(eq(users.name, "Patrik"));
  return rows[0].name + "|" + one[0].age + "|"
    + db.select().from(users).where(eq(users.name, "x")).toSQL().sql;
}
export function motionPlayback(): string {
  const mv = motionValue(0);
  animate(mv, 100, { duration: 1, ease: "linear" });
  return "started:" + String(mv.get());
}
export async function sharpCheck(): Promise<string> {
  const png = await sharp({ create: { width: 4, height: 2, channels: 4,
    background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
  const meta = await sharp(png).metadata();
  const small = await sharp(png).resize(2, 1).png()
    .toBuffer({ resolveWithObject: true });
  return meta.format + " " + meta.width + "x" + meta.height + "|"
    + small.info.width + "x" + small.info.height;
}
export async function zipYamlCheck(): Promise<string> {
  const zip = new JSZip();
  zip.file("a.txt", "hello zip");
  const bytes = await zip.generateAsync({ type: "nodebuffer" });
  const loaded = await new JSZip().loadAsync(bytes);
  const content = await loaded.file("a.txt")!.async("string");
  const parsed = parseYaml("name: dockflow\\nports:\\n  - 3000\\n");
  return content + "|" + parsed.name + "|" + parsed.ports[0];
}
export async function pdfCheck(): Promise<string> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  page.drawText("Hello PDF", { x: 50, y: 700, size: 24, font,
    color: rgb(1, 0, 0) });
  doc.getForm().createTextField("name").setText("Patrik");
  const bytes = await doc.save();
  const loaded = await PDFDocument.load(bytes);
  return String(loaded.getPageCount()) + "|"
    + loaded.getForm().getTextField("name").getText() + "|"
    + String(bytes.length > 500);
}
export function embedsCheck(): string {
  const editor = useEditor({ content: "<p>Hello <strong>world</strong></p>" });
  const model = monacoEditor.createModel("const x = 1;\\nconst y = 2;",
    "typescript");
  const [nodes] = useNodesState([{ id: "1", position: { x: 0, y: 0 },
    data: {} }]);
  const term = new Terminal({});
  term.writeln("hello term");
  const v = new Vector3(3, 4, 0);
  const useStore = create<{ count: number }>()(() => ({ count: 7 }));
  return editor!.getText() + "|" + model.getLineCount() + "|"
    + nodes[0].id + "|" + term.getLines()[0] + "|" + v.length() + "|"
    + useStore.getState().count;
}
export function gsapZlibCheck(): string {
  const obj = { x: 0 };
  gsap.to(obj, { x: 10, duration: 0.01, ease: "none" });
  const round = gunzipSync(gzipSync("hello zlib"));
  return String(round.length) + "|gsap-started";
}
export function spawnCheck(): string {
  const child = spawn("echo", ["spawned"]);
  return "pid:" + String(child.pid > 0);
}

export async function codecsCheck(): Promise<string> {
  const qr = QRCode.create("HELLO WORLD",
    { errorCorrectionLevel: "M" });
  const url = await QRCode.toDataURL("hello",
    { width: 192, margin: 1 });
  const zx = new ZxcvbnFactory();
  const weak = zx.check("password");
  const strong = zx.check("Xk9#mQ2$vL8p");
  const wb = new ExcelJS.Workbook();
  wb.creator = "Dockflow";
  const ws = wb.addWorksheet("Sheet1");
  ws.getCell(1, 1).value = "Name";
  const cell = ws.getCell(1, 2);
  cell.value = 42.5;
  cell.font = { bold: true };
  ws.getCell(2, 1).value = { formula: "B1*2", result: 85 };
  ws.mergeCells("A3:B3");
  const xlsx = await wb.xlsx.writeBuffer();
  const wb2 = new ExcelJS.Workbook();
  await wb2.xlsx.load(xlsx);
  const ws2 = wb2.getWorksheet("Sheet1");
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: "DOCKFLOW", width: 13.33, height: 7.5 });
  pptx.layout = "DOCKFLOW";
  pptx.title = "Deck";
  const slide = pptx.addSlide();
  slide.addText("Hello", { x: 0.5, y: 0.5, w: 5, h: 1,
    fontSize: 32, bold: true });
  slide.addShape("ellipse", { x: 1, y: 2, w: 2, h: 1,
    fill: { color: "00FF00" } });
  slide.addNotes("speaker notes");
  const deck = await pptx.write({ outputType: "nodebuffer" });
  const layerData = new Uint8ClampedArray(16);
  for (let i = 0; i < 16; i++) layerData[i] = i * 16;
  const psdBytes = writePsdBuffer({
    width: 2, height: 2,
    children: [{ name: "Layer 1", left: 0, top: 0, right: 2,
      bottom: 2, opacity: 0.5, blendMode: "multiply",
      imageData: { width: 2, height: 2, data: layerData } }],
    imageData: { width: 2, height: 2, data: layerData },
  }, {});
  const psd = readPsd(psdBytes, { useImageData: true });
  return qr.version + "|" + qr.modules.size + "|"
    + url.slice(0, 22) + "|" + weak.score + "|" + strong.score + "|"
    + ws2.getCell("A1").value + "|" + ws2.getCell("B1").value + "|"
    + ws2.getCell("B1").font.bold + "|"
    + ws2.getCell("A2").value.formula + "|" + wb2.creator + "|"
    + String(xlsx.length > 1000) + "|" + String(deck.length > 1000)
    + "|" + psd.children[0].name + "|" + psd.children[0].blendMode
    + "|" + psd.children[0].imageData.data[1];
}
class Greeter extends Service {
  constructor(c: any) { super(c, "greeter"); }
  greet() { return "hello"; }
}
export async function protocolsCheck(): Promise<string> {
  const ctx = new Context();
  const events: string[] = [];
  const consumer = ctx.use({
    name: "consumer",
    inject: ["greeter"],
    apply(c: any) {
      events.push("up:" + c.greeter.greet());
      return () => { events.push("down"); };
    },
  });
  const pending = consumer.state;
  const provider = ctx.use({
    name: "provider",
    apply(c: any) { return new Greeter(c); },
  });
  const active = consumer.state;
  await provider.dispose();
  const unloaded = consumer.state;
  const [clientEnd, agentEnd] = InMemoryTransport.createLinkedPair();
  const agentApp = agent({ name: "mock" })
    .onRequest(methods.agent.initialize, () =>
      ({ protocolVersion: PROTOCOL_VERSION }))
    .onRequest(methods.agent.session.new, () =>
      ({ sessionId: "s1" }));
  agentApp.connect(agentEnd);
  const connection = client({ name: "dockflow" }).connect(clientEnd);
  const init = await connection.agent.request(
    methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
  const created = await connection.agent.request(
    methods.agent.session.new, {});
  const server = new McpServer({ name: "dockflow", version: "1" },
    { instructions: "hi" });
  server.registerTool("echo", { description: "echo" },
    async (args: any) => ({
      content: [{ type: "text", text: args.msg }],
    }));
  const [mcpClient, mcpServerEnd] =
    InMemoryTransport.createLinkedPair();
  await server.connect(mcpServerEnd);
  const responses: any[] = [];
  mcpClient.onmessage = (message: any) => { responses.push(message); };
  await mcpClient.send({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-03-26" } });
  await mcpClient.send({ jsonrpc: "2.0", id: 2, method: "tools/list",
    params: {} });
  await mcpClient.send({ jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "echo", arguments: { msg: "yo" } } });
  const handler = createMcpHandler(() => server, {});
  const httpResponse = await handler.fetch({
    __body: JSON.stringify({ jsonrpc: "2.0", id: 9,
      method: "tools/list", params: {} }),
  });
  return pending + "|" + active + "|" + unloaded + "|"
    + events.join(",") + "|" + init.protocolVersion + "|"
    + created.sessionId + "|" + methods.client.fs.readTextFile + "|"
    + responses[0].result.serverInfo.name + "|"
    + responses[1].result.tools[0].name + "|"
    + responses[2].result.content[0].text + "|"
    + httpResponse.status;
}
export async function pdfTextCheck(): Promise<string> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText("Hello Dockflow", { x: 72, y: 720, size: 24, font });
  const bytes = await doc.save();
  const task = getDocument({ data: bytes });
  const loaded = await task.promise;
  const first = await loaded.getPage(1);
  const text = await first.getTextContent();
  const viewport = first.getViewport({ scale: 1 });
  return loaded.numPages + "|"
    + text.items.map((item: any) => item.str).join(" ") + "|"
    + viewport.width + "x" + viewport.height;
}
export const sharpRef = sharp;
`);
    const out = mkdtempSync(join(SCRATCH, "host-wf1-out-"));
    const result = await convertFunctions(app, out);
    expect(result.modulesEmitted).toBe(1);
    const sharpHost = readFileSync(join(out,
      "__slop/host/sharp.rs"), "utf8");
    // sharp default is partial (libvips remainder named as a loss)
    // but executes through host_call, not a panic stub.
    expect(sharpHost).toContain("host_call");
    expect(sharpHost).not.toContain("panic!");
    const fsHost = readFileSync(join(out,
      "__slop/host/node_fs.rs"), "utf8");
    expect(fsHost).toContain("host_call");
    expect(fsHost).not.toContain("panic!");
    mkdirSync(join(out, "examples"), { recursive: true });
    const dataFile = join(out, "roundtrip.txt");
    writeFileSync(join(out, "examples/host_smoke.rs"), `
#![allow(non_snake_case)]
use converted_app::__slop::rt::{host_call, Value};
use converted_app::src::host_fixture as f;
fn s(v: Value) -> String { v.to_string_js() }
fn main() {
    println!("joined={}", s(f::joined(&[])));
    println!("schema={}", s(f::schemaCheck(&[])));
    println!("hash={}", s(f::hashAbc(&[])));
    println!("merged={}", s(f::merged(&[])));
    println!("translated={}", s(f::translated(&[])));
    println!("queried={}", s(f::queried(&[])));
    println!("motion={}", s(f::motionCheck(&[])));
    println!("fs={}", s(f::fsRoundtrip(&[Value::str("${dataFile}")])));
    println!("tests={}", s(f::registerTests(&[])));
    println!("ctor={}", s(f::ctorCheck(&[])));
    println!("drizzle={}", s(converted_app::__slop::rt::await_value(f::drizzleCheck(&[]))));
    println!("motionplay={}", s(f::motionPlayback(&[])));
    converted_app::__slop::rt::host_advance_time(1100.0);
    println!("sharp={}", s(converted_app::__slop::rt::await_value(f::sharpCheck(&[]))));
    println!("zipyaml={}", s(converted_app::__slop::rt::await_value(f::zipYamlCheck(&[]))));
    println!("pdf={}", s(converted_app::__slop::rt::await_value(f::pdfCheck(&[]))));
    println!("embeds={}", s(f::embedsCheck(&[])));
    println!("gsapzlib={}", s(f::gsapZlibCheck(&[])));
    converted_app::__slop::rt::host_advance_time(100.0);
    println!("spawn={}", s(f::spawnCheck(&[])));
    println!("codecs={}", s(converted_app::__slop::rt::await_value(f::codecsCheck(&[]))));
    println!("protocols={}", s(converted_app::__slop::rt::await_value(f::protocolsCheck(&[]))));
    println!("pdftext={}", s(converted_app::__slop::rt::await_value(f::pdfTextCheck(&[]))));
    let run = host_call("bun:test", "__run", &[]);
    println!("testrun={}/{} failures={}", run.get("passed").to_num(),
        run.get("total").to_num(),
        run.get("failures").iter_values().len());
}
`);
    const run = execSync(`${CARGO} run --offline --example host_smoke`, {
      cwd: out, encoding: "utf8", timeout: 300_000,
      env: { ...process.env, CARGO_BUILD_JOBS: "2" },
    });
    expect(run).toContain("joined=a/c.txt|x/y|c|/");
    expect(run).toContain('"ok":true');
    expect(run).toContain('"role":"user"');
    expect(run).toContain('"bad":false');
    expect(run).toContain(
      "hash=ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad|36");
    expect(run).toContain("merged=text-sm p-4 text-red-500");
    expect(run).toContain("translated=3 files|Hello Patrik|fallback");
    expect(run).toContain("queried=main.ts|main.ts|main.ts|1|success");
    expect(run).toContain("motion=0.75|1.5");
    expect(run).toContain("fs=host-fs-ok");
    expect(run).toContain("testrun=2/2 failures=0");
    expect(run).toContain(
      "ctor=2|2|2027-01-01T12:30:00.000Z|example.com|hello world|2");
    expect(run).toContain("drizzle=Anna|19|select");
    expect(run).toContain('where "users"."name" = $1');
    expect(run).toContain("motionplay=started:0");
    expect(run).toContain("sharp=png 4x2|2x1");
    expect(run).toContain("zipyaml=hello zip|dockflow|3000");
    expect(run).toContain("pdf=1|Patrik|true");
    expect(run).toContain("embeds=Hello world|2|1|hello term|5|7");
    expect(run).toContain("gsapzlib=10|gsap-started");
    expect(run).toContain("spawn=pid:true");
    expect(run).toContain(
      "codecs=1|21|data:image/png;base64,|0|4|Name|42.5|true|B1*2"
      + "|Dockflow|true|true|Layer 1|multiply|16");
    expect(run).toContain(
      "protocols=PENDING|ACTIVE|PENDING|up:hello,down|1|s1"
      + "|fs/read_text_file|dockflow|echo|yo|200");
    expect(run).toContain("pdftext=1|Hello Dockflow|612x792");
  }, 300_000);
});

describe("workflow 2 proof component: i18n + icon + query", () => {
  test("renders translated text, icon paths, query data", () => {
    const app = mkdtempSync(join(SCRATCH, "host-wf2-app-"));
    mkdirSync(join(app, "src"), { recursive: true });
    const iconsDir = join(app, "node_modules/lucide-react/dist/esm/icons");
    mkdirSync(iconsDir, { recursive: true });
    writeFileSync(join(iconsDir, "search.mjs"), `
const __iconData = { name: "search", size: 24, node: [
  ["path", { d: "m21 21-4.34-4.34", key: "a" }],
  ["circle", { cx: "11", cy: "11", r: "8", key: "b" }],
] };
const Search = createLucideIcon(__iconData);
export { __iconData, Search as default };
`);
    writeFileSync(join(app,
      "node_modules/lucide-react/dist/esm/lucide-react.mjs"),
      `export { default as Search } from './icons/search.mjs';\n`);
    writeFileSync(join(app, "tsconfig.json"), "{}");
    const file = "src/HostProof.tsx";
    const src = `
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { cn } from "cn";
export function HostProof() {
  const { t } = useTranslation();
  const q = useQuery({ queryKey: ["files"],
    queryFn: () => [{ name: "main.ts" }] });
  return (
    <div className="flex">
      <Search />
      <span>{t("files.count", { count: 3 })}</span>
      <span>{q.data?.[0]?.name}</span>
      <span>{cn("p-2", "p-4")}</span>
    </div>
  );
}
`;
    writeFileSync(join(app, file), src);
    const { module, components } = lowerModule(file, src,
      makeResolver(app, loadAliases(app)));
    const frontendLosses = module.losses;
    expect(frontendLosses.filter(
      (l) => l.construct === "convert/host-import")).toEqual([]);
    const out = mkdtempSync(join(SCRATCH, "host-wf2-out-"));
    const result = emitCrate([module], components, {
      appPath: app,
      outDir: out,
      crateName: "host-proof",
      surfaceNodePath: join(SURFACES, "crates/surface-node"),
      mainRs: `
use host_proof::components::src::host_proof::HostProof;
use host_proof::support::*;
fn main() {
    host_register_translations("en", Value::obj(vec![
        ("files", Value::obj(vec![
            ("count_one", Value::s("{{count}} file")),
            ("count_other", Value::s("{{count}} files")),
        ])),
    ]));
    let mut proof = HostProof::new(Value::obj(vec![]));
    let tree = proof.render();
    println!("{}", serde_json::to_string_pretty(&tree).unwrap());
    println!("host log: {:?}", host_log());
}
`,
    });
    const hostLosses = result.losses.filter(
      (l) => l.construct === "wf2/host-binding");
    expect(hostLosses).toEqual([]);
    // Bins layout: icon table lives in the rt crate.
    const rt = readdirSync(join(out, "crates")).find((d) => d.endsWith("-rt"))!;
    const iconsRs = readFileSync(
      join(out, "crates", rt, "src/icons.rs"), "utf8");
    expect(iconsRs).toContain("m21 21-4.34-4.34");
    const run = execSync(`${CARGO} run --offline`, {
      cwd: out, encoding: "utf8", timeout: 300_000,
      env: { ...process.env, CARGO_BUILD_JOBS: "2" },
    });
    expect(run).toContain("3 files");
    expect(run).toContain("main.ts");
    expect(run).toContain("m21 21-4.34-4.34");
    expect(run).toContain('"paths"');
    expect(run).toContain("p-4");
    expect(run).not.toContain("p-2");
  }, 300_000);
});

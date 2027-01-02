// Server track: registry extraction + Zod->JSON Schema + generators.
// Run: bun test tests/convert-server.test.ts tests/convert-server-generate.test.ts
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractRegistry } from "../../packages/kernel/src/convert/server/extract";
import type { Registry } from "../../packages/kernel/src/convert/server/types";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "slop-convert-server-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const FIXTURE = {
  "packages/server/src/procedure.ts": `
export const t = {} as any;
export const protectedProcedure = {} as any;
export const publicProcedure = {} as any;
export const hostProcedure = {} as any;
`,
  "packages/server/src/inputs.ts": `
import { z } from "zod";
export const MAX_NAME = 64;
export const pageInput = z.object({
  limit: z.number().int().min(1).max(100).default(20),
  cursor: z.string().uuid().optional(),
});
export const kindEnum = z.enum(["file", "folder"] as const);
const baseShape = { workspaceId: z.string().uuid() };
export const renameInput = z.object({
  ...baseShape,
  name: z.string().trim().min(1).max(MAX_NAME),
  kind: kindEnum,
  tags: z.array(z.string()).max(2 * 4).optional(),
  meta: z.record(z.string(), z.unknown()).nullable(),
});
export function boundedText(max: number) {
  return z.string().max(max);
}
`,
  "packages/server/src/files.ts": `
import { z } from "zod";
import { boundedText, pageInput, renameInput } from "./inputs";
import { hostProcedure, protectedProcedure, t } from "./procedure";

export const filesRouter = t.router({
  list: protectedProcedure.input(pageInput).query(async () => []),
  /** Rename a file. */
  rename: protectedProcedure.input(renameInput).mutation(async () => ({})),
  remove: hostProcedure
    .input(z.object({ id: z.string(), note: boundedText(10).optional() }))
    .mutation(async () => ({})),
  ping: publicProcedureShim.query(async () => "pong"),
});
const publicProcedureShim = protectedProcedure;
export const extraProcedures = {
  search: protectedProcedure
    .input(z.object({ q: z.string() }).optional())
    .query(async () => []),
};
`,
  "packages/server/src/trpc.ts": `
import { extraProcedures, filesRouter } from "./files";
import { publicProcedure, t } from "./procedure";

export const appRouter = t.router({
  health: publicProcedure.query(async () => ({ ok: true })),
  files: filesRouter,
  filesAlias: filesRouter,
  nested: t.router({ ...extraProcedures }),
});
`,
};

describe("extractRegistry on fixture", () => {
  const registry: Registry = extractRegistry(fixture(FIXTURE));
  const byId = new Map(registry.procedures.map((p) => [p.id, p]));

  test("composes router paths incl. alias, nested router and spread", () => {
    expect([...byId.keys()].sort()).toEqual([
      "files.list", "files.ping", "files.remove", "files.rename",
      "filesAlias.list", "filesAlias.ping", "filesAlias.remove", "filesAlias.rename",
      "health", "nested.search",
    ]);
    expect(byId.get("health")!.auth).toBe("public");
    expect(byId.get("files.remove")!.auth).toBe("host");
    expect(byId.get("files.rename")!.kind).toBe("mutation");
    expect(byId.get("files.rename")!.description).toBe("Rename a file.");
    expect(byId.get("files.list")!.file).toBe("packages/server/src/files.ts");
  });

  test("zod object -> JSON Schema with defaults, formats, required", () => {
    const schema = byId.get("files.list")!.inputSchema!;
    expect(schema.type).toBe("object");
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(props.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 100, default: 20 });
    expect(props.cursor).toMatchObject({ type: "string", format: "uuid" });
    // limit has a default and cursor is optional: neither is required input
    expect(schema.required).toBeUndefined();
    expect(byId.get("files.list")!.inputExact).toBe(true);
  });

  test("shape spread, enum const, const bound, arithmetic bound, record, nullable", () => {
    const p = byId.get("files.rename")!;
    const props = (p.inputSchema!.properties as Record<string, Record<string, unknown>>);
    expect(props.workspaceId).toMatchObject({ format: "uuid" });
    expect(props.name).toMatchObject({ minLength: 1, maxLength: 64 });
    expect(props.kind).toMatchObject({ enum: ["file", "folder"] });
    expect(props.tags).toMatchObject({ type: "array", maxItems: 8 });
    expect(props.meta).toMatchObject({ anyOf: [{ type: "object" }, { type: "null" }] });
    // .trim() is exact: transform wraps the input schema, chain order
    // preserved (min/max validate the trimmed string), no loss.
    expect(props.name).toMatchObject({ "x-slop-transform": "trim" });
    expect(p.inputExact).toBe(true);
    expect(registry.losses.some((l) => l.construct === "zod-chain/trim")).toBe(false);
  });

  test("schema helper call resolves with parameter substitution", () => {
    const props = byId.get("files.remove")!.inputSchema!.properties as Record<string, Record<string, unknown>>;
    expect(props.note).toMatchObject({ type: "string", maxLength: 10 });
  });

  test("optional whole input is marked, not dropped", () => {
    expect(byId.get("nested.search")!.inputSchema!["x-slop-optional"]).toBe(true);
  });

  test("stats add up", () => {
    const s = registry.stats;
    expect(s.reachable).toBe(10);
    expect(s.queries + s.mutations).toBe(10);
    expect(s.byAuth.public + s.byAuth.protected + s.byAuth.host).toBe(10);
    expect(s.schemaCoveragePct).toBeGreaterThan(0);
    expect(s.zodConstructors[0]![1]).toBeGreaterThan(0);
  });
});

const DOCKFLOW = join(process.env.HOME ?? "", "workspace/dockflow");
describe.skipIf(!existsSync(join(DOCKFLOW, "packages/server/src/trpc.ts")))(
  "extractRegistry on real DockFlow (read-only)",
  () => {
    test("full scan numbers", () => {
      const registry = extractRegistry(DOCKFLOW);
      const s = registry.stats;
      console.log(
        `dockflow scan: reachable=${s.reachable} q=${s.queries} m=${s.mutations} ` +
        `auth=${JSON.stringify(s.byAuth)} coverage=${s.schemaCoveragePct}% ` +
        `defs=${s.definitionsFound} unreachable=${s.unreachable.length} files=${s.filesScanned}`,
      );
      expect(s.reachable).toBeGreaterThan(3000);
      expect(s.queries + s.mutations).toBe(s.reachable);
      expect(s.byAuth.public).toBeGreaterThan(0);
      expect(s.byAuth.host).toBeGreaterThan(0);
      expect(s.schemaCoveragePct).toBeGreaterThan(50);
      // every unreachable definition is named with file:line
      for (const u of s.unreachable) expect(u.file).toContain("packages/server/src/");
      // no duplicate ids survive composition
      expect(new Set(registry.procedures.map((p) => p.id)).size).toBe(s.reachable);
    }, 60_000);
  },
);

import { validateSchema } from "../../packages/kernel/src/convert/server/zod-schema";

describe("zod transform validation semantics", () => {
  const name = { type: "object", required: ["name"], properties: {
    name: { type: "string", "x-slop-transform": "trim",
      "x-slop-input": { type: "string" }, minLength: 1, maxLength: 64 } } };
  test("trim applied before minLength: whitespace-only rejected", () => {
    expect(validateSchema(name, { name: "   " }).ok).toBe(false);
    const r = validateSchema(name, { name: "  Ada  " });
    expect(r.ok).toBe(true);
    expect(r.value).toEqual({ name: "Ada" });
  });
  test("constraint before trim validates the raw string", () => {
    const s = { type: "string", "x-slop-transform": "toLowerCase",
      "x-slop-input": { type: "string", minLength: 3 }, maxLength: 2 };
    expect(validateSchema(s, "AB").ok).toBe(false); // raw too short
    expect(validateSchema(s, "ABC").ok).toBe(false); // lowered too long
    const t = { type: "string", "x-slop-transform": "trim",
      "x-slop-input": { type: "string", minLength: 3 }, minLength: 1 };
    expect(validateSchema(t, " a ").value).toBe("a");
    expect(validateSchema(t, " a ").ok).toBe(true);
  });
});

describe("zod refine predicates -> exact JSON Schema", () => {
  const registry = extractRegistry(fixture({
    "packages/server/src/procedure.ts": `
export const t = {} as any;
export const protectedProcedure = {} as any;
`,
    "packages/server/src/inputs.ts": `
import { z } from "zod";
const SHA_RE = /^[0-9a-f]{64}$/;
export function isSha(value: string): boolean {
  return SHA_RE.test(value);
}
function guardy(value: string): boolean {
  if (!value) return false;
  return value.length > 2;
}
export const exactInput = z.object({
  sha: z.string().refine(isSha, "sha"),
  nonzero: z.number().refine((value) => value !== 0),
  ref: z.string().refine((v) => !v.includes("..") && !v.endsWith("/")),
  repo: z.string().refine((value) => value !== "." && value !== ".."),
  path: z.string().refine((value) => !value.startsWith("/") && !value.split("/").includes("..")),
  host: z.string().refine((value) => !value.startsWith("-") && !/\\s/.test(value)),
  name: z.string().refine((value) => value.trim().length > 0),
  headers: z.record(z.string(), z.string()).refine((h) => Object.keys(h).length <= 8),
  kind: z.string().refine((v) => ["a", "b"].includes(v)),
  even: z.number().refine((v) => v % 2 === 0),
  tags: z.array(z.string()).refine((v) => v.every((x) => x.length > 0)),
  bounded: z.number().refine((v) => v >= 1 && v <= 10),
  cast: z.enum(["a", "b"]).transform((k) => k as "a" | "b"),
  nonneg: z.number().superRefine((v, ctx) => {
    if (v < 0) ctx.addIssue({ code: "custom", message: "negative" });
  }),
});
export const oneOfInput = z.object({
  a: z.string().optional(),
  b: z.number().optional(),
}).refine((value) => Object.values(value).filter((entry) => entry !== undefined).length === 1);
export const crossInput = z.object({
  x: z.enum(["a", "b"]),
  y: z.enum(["a", "b"]),
}).refine((v) => v.x === v.y);
export const lossyInput = z.object({
  code: z.string().refine((code) => Buffer.byteLength(code, "utf8") <= 10),
  guard: z.string().refine(guardy),
  grid: z.object({ points: z.array(z.number()), u: z.number(), v: z.number() })
    .refine((doc) => doc.points.length === doc.u * doc.v),
});
const LIMITS = { pageMax: 250 };
const KINDS = ["alpha", "beta"] as const;
const PRESETS = { flat: 1, warm: 2 } as const;
function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}
const WIKI_EXTENSIONS = [".md", ".markdown"];
function wikiExtension(path: string): string | null {
  const lower = path.toLowerCase();
  return WIKI_EXTENSIONS.find((ext) => lower.endsWith(ext)) ?? null;
}
function isWikiPath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\\\")) return false;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return false;
  }
  if (segments[0] === ".git") return false;
  return wikiExtension(path) !== null;
}
export const exact2Input = z.object({
  limit: z.number().int().min(1).max(LIMITS.pageMax),
  ceil: z.string().max(Math.ceil(100 * 1.4)),
  kinds: z.array(z.enum([...KINDS, "all"])).max(KINDS.length),
  preset: z.enum([...Object.keys(PRESETS), "custom"]),
  doc: z.object({}).refine((doc) => serializedBytes(doc) <= 64),
  wiki: z.string().refine(isWikiPath),
  clip: z.object({
    text: z.string().nullable().optional(),
    html: z.string().nullable().optional(),
  }).refine((item) =>
    (item.text?.length ?? 0) + (item.html?.length ?? 0) <= 10),
  range: z.object({ start: z.number(), end: z.number() })
    .superRefine((v, ctx) => {
      if (v.start < 0) ctx.addIssue({ code: "custom", message: "neg" });
      if (v.end < v.start) ctx.addIssue({ code: "custom", message: "order" });
    }),
});
`,
    "packages/server/src/files.ts": `
import { crossInput, exact2Input, exactInput, lossyInput, oneOfInput } from "./inputs";
import { protectedProcedure, t } from "./procedure";
export const filesRouter = t.router({
  exact: protectedProcedure.input(exactInput).query(async () => []),
  oneOf: protectedProcedure.input(oneOfInput).query(async () => []),
  cross: protectedProcedure.input(crossInput).query(async () => []),
  lossy: protectedProcedure.input(lossyInput).query(async () => []),
  exact2: protectedProcedure.input(exact2Input).query(async () => []),
});
`,
    "packages/server/src/trpc.ts": `
import { filesRouter } from "./files";
import { t } from "./procedure";
export const appRouter = t.router({ files: filesRouter });
`,
  }));
  const byId = new Map(registry.procedures.map((p) => [p.id, p]));
  const props = (id: string) =>
    byId.get(id)!.inputSchema!.properties as Record<string, Record<string, unknown>>;

  test("recognisable predicates convert exactly, no refine loss", () => {
    const p = props("files.exact");
    expect(p.sha).toMatchObject({ type: "string", pattern: "^[0-9a-f]{64}$" });
    expect(p.nonzero).toMatchObject({ not: { const: 0 } });
    expect(p.repo).toMatchObject({ not: { const: "." }, allOf: [{ not: { const: ".." } }] });
    expect(p.headers).toMatchObject({ maxProperties: 8 });
    expect(p.kind).toMatchObject({ enum: ["a", "b"] });
    expect(p.even).toMatchObject({ multipleOf: 2 });
    expect(p.tags).toMatchObject({ items: { type: "string", minLength: 1 } });
    expect(p.bounded).toMatchObject({ minimum: 1, maximum: 10 });
    expect(p.cast).toMatchObject({ enum: ["a", "b"] });
    expect(p.nonneg).toMatchObject({ minimum: 0 });
    expect(byId.get("files.exact")!.inputExact).toBe(true);
  });

  test("converted schemas accept/reject like the predicates", () => {
    const p = props("files.exact");
    const ok = (field: string, v: unknown) => validateSchema(p[field]!, v).ok;
    expect(ok("sha", "a".repeat(64))).toBe(true);
    expect(ok("sha", "xyz")).toBe(false);
    expect(ok("nonzero", 0)).toBe(false);
    expect(ok("nonzero", 3)).toBe(true);
    expect(ok("ref", "feature/x")).toBe(true);
    expect(ok("ref", "a..b")).toBe(false);
    expect(ok("ref", "trailing/")).toBe(false);
    expect(ok("path", "a/b")).toBe(true);
    expect(ok("path", "/a")).toBe(false);
    expect(ok("path", "a/../b")).toBe(false);
    expect(ok("path", "a/..b")).toBe(true);
    expect(ok("host", "example.com")).toBe(true);
    expect(ok("host", "-bad")).toBe(false);
    expect(ok("host", "has space")).toBe(false);
    expect(ok("name", "   ")).toBe(false);
    expect(ok("name", " x ")).toBe(true);
    expect(ok("headers", { a: "1" })).toBe(true);
    expect(ok("headers", Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [`h${i}`, "v"])))).toBe(false);
    expect(ok("even", 4)).toBe(true);
    expect(ok("even", 3)).toBe(false);
    expect(ok("tags", ["a"])).toBe(true);
    expect(ok("tags", [""])).toBe(false);
  });

  test("defined-count and enum cross-field refines convert", () => {
    const oneOf = byId.get("files.oneOf")!;
    expect(oneOf.inputExact).toBe(true);
    expect(validateSchema(oneOf.inputSchema!, { a: "x" }).ok).toBe(true);
    expect(validateSchema(oneOf.inputSchema!, { b: 1 }).ok).toBe(true);
    expect(validateSchema(oneOf.inputSchema!, {}).ok).toBe(false);
    expect(validateSchema(oneOf.inputSchema!, { a: "x", b: 1 }).ok).toBe(false);
    const cross = byId.get("files.cross")!;
    expect(cross.inputExact).toBe(true);
    expect(validateSchema(cross.inputSchema!, { x: "a", y: "a" }).ok).toBe(true);
    expect(validateSchema(cross.inputSchema!, { x: "a", y: "b" }).ok).toBe(false);
  });

  test("byte-length, guard-clause and cross-field refines convert exactly", () => {
    expect(byId.get("files.lossy")!.inputExact).toBe(true);
    const refineLosses = registry.losses.filter(
      (l) => l.construct === "zod-chain/refine"
        || l.construct === "zod-chain/superRefine"
        || l.construct === "zod-chain/max"
        || l.construct === "zod/enum");
    expect(refineLosses.length).toBe(0);
    const p = props("files.lossy");
    const ok = (field: string, v: unknown) => validateSchema(p[field]!, v).ok;
    // byte length, not char length: 6 two-byte chars = 12 bytes > 10
    expect(ok("code", "é".repeat(5))).toBe(true);
    expect(ok("code", "é".repeat(6))).toBe(false);
    expect(ok("guard", "")).toBe(false);
    expect(ok("guard", "ab")).toBe(false);
    expect(ok("guard", "abc")).toBe(true);
    expect(ok("grid", { points: [1, 2, 3, 4], u: 2, v: 2 })).toBe(true);
    expect(ok("grid", { points: [1, 2, 3], u: 2, v: 2 })).toBe(false);
  });

  test("max/enum resolution and multi-guard validators convert exactly", () => {
    expect(byId.get("files.exact2")!.inputExact).toBe(true);
    const p = props("files.exact2");
    const ok = (field: string, v: unknown) => validateSchema(p[field]!, v).ok;
    expect(p.limit).toMatchObject({ maximum: 250 });
    expect(p.ceil).toMatchObject({ maxLength: 140 });
    expect(ok("kinds", ["alpha", "all"])).toBe(true);
    expect(ok("kinds", ["alpha", "beta", "all"])).toBe(false); // max 2
    expect(ok("kinds", ["nope"])).toBe(false);
    expect(ok("preset", "warm")).toBe(true);
    expect(ok("preset", "custom")).toBe(true);
    expect(ok("preset", "loud")).toBe(false);
    expect(ok("doc", { a: "x".repeat(10) })).toBe(true);
    expect(ok("doc", { a: "x".repeat(100) })).toBe(false);
    expect(ok("wiki", "guide/intro.md")).toBe(true);
    expect(ok("wiki", "guide/INTRO.MD")).toBe(true);
    expect(ok("wiki", "/abs.md")).toBe(false);
    expect(ok("wiki", "a//b.md")).toBe(false);
    expect(ok("wiki", "a/../b.md")).toBe(false);
    expect(ok("wiki", ".git/config.md")).toBe(false);
    expect(ok("wiki", "guide/intro.txt")).toBe(false);
    expect(ok("clip", { text: "12345", html: "12345" })).toBe(true);
    expect(ok("clip", { text: "123456", html: "12345" })).toBe(false);
    expect(ok("clip", {})).toBe(true);
    expect(ok("range", { start: 1, end: 2 })).toBe(true);
    expect(ok("range", { start: -1, end: 2 })).toBe(false);
    expect(ok("range", { start: 3, end: 2 })).toBe(false);
  });
});

// Live dispatch: convert a tRPC fixture whole, then clap + axum + MCP
// each execute real converted handlers through the one registry.
describe("live dispatch through the canonical registry", () => {
  test("clap, axum and MCP execute converted procedures; auth/effects enforced", async () => {
    const { convertApp } = await import("../../packages/kernel/src/convert/driver/convert");
    const { execSync } = await import("node:child_process");
    const { homedir } = await import("node:os");
    const work = join(homedir(), "workspace", "tmp-work");
    const app = fixture({
      "tsconfig.json": "{}",
      "packages/server/src/procedure.ts": `
import { initTRPC, TRPCError } from "@trpc/server";
export const t = initTRPC.context<any>().meta<{ hostAccess?: boolean }>().create();
export const publicProcedure = t.procedure;
export const protectedProcedure = t.procedure.use(({ ctx, next }: any) => {
  if (!ctx.session) throw new TRPCError({ code: "UNAUTHORIZED", message: "Sign in required" });
  return next({ ctx: { ...ctx, authedAs: ctx.session.user.id } });
});
export const hostProcedure = protectedProcedure
  .meta({ hostAccess: true })
  .use(({ ctx, next }: any) => {
    if (ctx.session.user.id !== "host")
      throw new TRPCError({ code: "FORBIDDEN", message: "host access required" });
    return next({ ctx });
  });
`,
      "packages/server/src/trpc.ts": `
import { z } from "zod";
import { t, publicProcedure, protectedProcedure, hostProcedure } from "./procedure";
export const appRouter = t.router({
  health: publicProcedure.query(() => ({ ok: true })),
  math: t.router({
    add: publicProcedure.input(z.object({ a: z.number(), b: z.number() }))
      .query(({ input }: any) => ({ sum: input.a + input.b })),
  }),
  files: t.router({
    copy: protectedProcedure
      .input(z.object({ fileId: z.string(), destination: z.string() }))
      .mutation(({ ctx, input }: any) =>
        ({ copied: input.fileId, to: input.destination, by: ctx.authedAs })),
    deleteFile: hostProcedure.input(z.object({ fileId: z.string() }))
      .mutation(({ input }: any) => ({ deleted: input.fileId })),
  }),
});
`,
    });
    const out = mkdtempSync(join(work, "slop-dispatch-out-"));
    const result = await convertApp({ appPath: app, outDir: out, force: true });
    expect(result.summary.procedures).toBe(4);
    const proof = mkdtempSync(join(work, "slop-dispatch-proof-"));
    mkdirSync(join(proof, "src"), { recursive: true });
    writeFileSync(join(proof, "Cargo.toml"), `
[package]
name = "dispatch-proof"
version = "0.1.0"
edition = "2021"
[dependencies]
converted-app = { path = ${JSON.stringify(join(out, "functions-rust"))} }
axum = "0.8"
tokio = { version = "1", features = ["full"] }
clap = { version = "4", features = ["suggestions"] }
clap_complete = "4"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
[workspace]
`);
    writeFileSync(join(proof, "src", "main.rs"), `
#[path = ${JSON.stringify(join(out, "server", "cli.rs"))}]
mod cli;
#[path = ${JSON.stringify(join(out, "server", "axum.rs"))}]
mod axum_surface;
use converted_app::__slop::registry;
use converted_app::__slop::rt::Value;
fn ctx(user: Option<&str>) -> Value {
    let session = match user {
        Some(u) => Value::object(vec![("user".into(),
            Value::object(vec![("id".into(), Value::str(u))]))]),
        None => Value::Null,
    };
    Value::object(vec![
        ("session".into(), session),
        ("headers".into(), Value::object(vec![])),
        ("idempotencyKey".into(), Value::Undefined),
        ("requestId".into(), Value::Undefined),
    ])
}
#[tokio::main]
async fn main() {
    assert_eq!(registry::PROCEDURES.len(), 4);
    assert_eq!(registry::mapped_procedures(), 4);
    println!("mapped 4/4");
    assert_eq!(cli::run_converted(ctx(Some("patrik")), [
        "dockflow", "files", "copy", "--file-id", "f1",
        "--destination", "/tmp/f1-copy", "--output", "json"]), 0);
    assert_eq!(cli::run_converted(ctx(None), [
        "dockflow", "files", "copy", "--file-id", "f1",
        "--destination", "/tmp/f1-copy", "--output", "json"]), 4);
    let app = axum_surface::rpc_router();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let post = |path: &'static str, body: String, user: Option<&'static str>| async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        let auth = user.map(|u| format!("x-slop-session-user: {u}\\r\\n"))
            .unwrap_or_default();
        let req = format!("POST {path} HTTP/1.1\\r\\nhost: x\\r\\ncontent-type: application/json\\r\\n{auth}content-length: {}\\r\\nconnection: close\\r\\n\\r\\n{body}", body.len());
        s.write_all(req.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        out.split("\\r\\n\\r\\n").nth(1).unwrap_or("").trim().to_string()
    };
    let r = post("/rpc/math.add", "{\\"a\\":2,\\"b\\":40}".into(), None).await;
    println!("axum math.add {r}");
    assert!(r.contains("\\"sum\\":42"), "{r}");
    let r = post("/rpc/files.copy",
        "{\\"fileId\\":\\"f1\\",\\"destination\\":\\"/x\\"}".into(), Some("patrik")).await;
    println!("axum copy {r}");
    assert!(r.contains("\\"by\\":\\"patrik\\""), "{r}");
    let r = post("/rpc/files.copy",
        "{\\"fileId\\":\\"f1\\",\\"destination\\":\\"/x\\"}".into(), None).await;
    assert!(r.contains("UNAUTHORIZED"), "{r}");
    let r = post("/rpc/math.add", "{\\"a\\":\\"no\\",\\"b\\":1}".into(), None).await;
    assert!(r.contains("BAD_REQUEST"), "{r}");
    let gated = post("/mcp",
        "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":2,\\"method\\":\\"tools/call\\",\\"params\\":{\\"name\\":\\"dockflow_files_deleteFile\\",\\"arguments\\":{\\"fileId\\":\\"f9\\"}}}".into(),
        Some("host")).await;
    println!("mcp gated {gated}");
    assert!(gated.contains("\\"gated\\":true"), "{gated}");
    let token = serde_json::from_str::<serde_json::Value>(&gated).unwrap()
        ["result"]["structuredContent"]["_confirm"].as_str().unwrap().to_string();
    let body = format!("{{\\"jsonrpc\\":\\"2.0\\",\\"id\\":3,\\"method\\":\\"tools/call\\",\\"params\\":{{\\"name\\":\\"dockflow_files_deleteFile\\",\\"arguments\\":{{\\"fileId\\":\\"f9\\",\\"_confirm\\":{}}}}}}}",
        serde_json::to_string(&token).unwrap());
    let r = post("/mcp", body, Some("host")).await;
    println!("mcp confirmed {r}");
    assert!(r.contains("\\"deleted\\":\\"f9\\""), "{r}");
    println!("dispatch proof ok");
}
`);
    const run = execSync(
      `${process.env.HOME}/.cargo/bin/cargo run --quiet`,
      { cwd: proof, encoding: "utf8", timeout: 600_000,
        env: { ...process.env, CARGO_BUILD_JOBS: "2" } });
    console.log(run);
    expect(run).toContain("mapped 4/4");
    expect(run).toContain("dispatch proof ok");
    // The generated app/ binary itself links functions+components+
    // surfaces and dispatches: no hand-written proof crate needed.
    execSync(`${process.env.HOME}/.cargo/bin/cargo build --offline -p converted-app-bin`,
      { cwd: out, encoding: "utf8", timeout: 600_000,
        env: { ...process.env, CARGO_BUILD_JOBS: "2" } });
    const bin = join(out, "target", "debug", "converted-app-bin");
    const procs = execSync(`${bin} procedures`, { encoding: "utf8" });
    expect(procs).toContain("4 registered, 4 mapped");
    const help = execSync(`${bin} --help`, { encoding: "utf8" });
    expect(help).toContain("files");
    const cliOut = execSync(
      `${bin} math add --a 2 --b 40 --output json`, { encoding: "utf8" });
    expect(cliOut).toContain('"sum": 42');
  }, 660_000);
});

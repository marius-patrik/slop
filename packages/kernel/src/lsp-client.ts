// Real LSP client — Content-Length framed JSON-RPC over stdio
// (ADR-02.5 / design §7A.3). This is the piece docs/PRESETS-LSP.md
// listed as not done: harvestViaTransport() took an injected
// transport and nothing could talk to an actual server.
//
// The client is deliberately small and honest:
//   - spawnLspServer(command, args, opts) -> LspClient (an LspTransport
//     plus notification/diagnostic access), so harvestViaTransport and
//     harvestViaSpawner work against live servers unchanged.
//   - Server->client requests (workspace/configuration, registerCapability,
//     ...) are answered with null/empty defaults and recorded; a server
//     that needs real answers will say so in its diagnostics, which we
//     collect rather than hide.
//   - publishDiagnostics notifications are collected per URI — they are
//     the verification oracle: emitted code is opened in the target
//     language's own server and must come back diagnostic-clean, or
//     every diagnostic lands in the loss report (§7A.3).
//   - Every request has a timeout; a hung server is an error naming the
//     method, never a silent hang.
//
// The bottom half is the mirror image: a generated LSP *server* for
// slop IR documents (createIrLspServer / serveIrLsp), derived from
// the IR tag tables in ir.ts so the editor surface can never drift
// from the one canonical node set.

import type { LspTransport } from "./lsp-bootstrap";
import {
  CONVERT_SCHEMA, EXPR_TAGS, IR_SCHEMA, IR_TAG_MAP, STMT_TAGS,
} from "./ir";

export type LspDiagnostic = {
  range?: { start: { line: number; character: number };
            end: { line: number; character: number } };
  severity?: number; // 1 Error 2 Warning 3 Information 4 Hint
  code?: string | number;
  source?: string;
  message: string;
};

export type LspClientOptions = {
  cwd?: string;
  env?: Record<string, string>;
  /** Per-request timeout, ms. Default 30_000. */
  timeoutMs?: number;
};

export interface LspClient extends LspTransport {
  request(method: string, params?: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  dispose(): Promise<void>;
  /** Diagnostics received so far for a URI (publishDiagnostics). */
  diagnostics(uri: string): LspDiagnostic[];
  /** Wait until diagnostics for `uri` arrive (or timeout -> what we have). */
  waitDiagnostics(uri: string, timeoutMs?: number): Promise<LspDiagnostic[]>;
  /** Server->client requests we answered with defaults, by method. */
  serverRequests: string[];
  /** stderr tail, for diagnosing a server that died. */
  stderrTail(): string;
}

/** Encode one JSON-RPC message with LSP Content-Length framing. */
export function frameMessage(message: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(message));
  const head = new TextEncoder().encode(
    `Content-Length: ${body.length}\r\n\r\n`);
  const out = new Uint8Array(head.length + body.length);
  out.set(head); out.set(body, head.length);
  return out;
}

/**
 * Incremental LSP frame parser: feed chunks, get whole messages.
 * Tolerates split headers/bodies and extra headers (Content-Type).
 * A malformed header block is a hard error — guessing at framing
 * would silently desynchronise every later message.
 */
export class LspFrameParser {
  private buf = new Uint8Array(0);
  push(chunk: Uint8Array): unknown[] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf); merged.set(chunk, this.buf.length);
    this.buf = merged;
    const messages: unknown[] = [];
    for (;;) {
      const headerEnd = indexOfHeaderEnd(this.buf);
      if (headerEnd < 0) break;
      const header = new TextDecoder().decode(this.buf.slice(0, headerEnd));
      const match = /content-length:\s*(\d+)/i.exec(header);
      if (!match)
        throw new Error(`SLOP-LSP-101 malformed LSP header: ${JSON.stringify(header)}`);
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (this.buf.length < bodyStart + length) break;
      const body = new TextDecoder().decode(
        this.buf.slice(bodyStart, bodyStart + length));
      this.buf = this.buf.slice(bodyStart + length);
      messages.push(JSON.parse(body));
    }
    return messages;
  }
}

function indexOfHeaderEnd(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++)
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10)
      return i;
  return -1;
}

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
};

/** Spawn a language server over stdio and speak LSP to it. */
export function spawnLspServer(
  command: string, args: string[] = [], opts: LspClientOptions = {},
): LspClient {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const proc = Bun.spawn([command, ...args], {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const pending = new Map<number, Pending>();
  const diagnosticsByUri = new Map<string, LspDiagnostic[]>();
  const diagWaiters = new Map<string, ((d: LspDiagnostic[]) => void)[]>();
  const serverRequests: string[] = [];
  let stderrText = "";
  let nextId = 1;
  let dead: Error | null = null;

  const failAll = (e: Error) => {
    if (dead) return;
    dead = e;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(e); }
    pending.clear();
  };

  const send = (message: unknown) => {
    if (dead) throw dead;
    proc.stdin.write(frameMessage(message));
    proc.stdin.flush?.();
  };

  const onMessage = (raw: unknown) => {
    const msg = raw as {
      id?: number; method?: string; params?: unknown;
      result?: unknown; error?: { code: number; message: string };
    };
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error)
        p.reject(new Error(
          `SLOP-LSP-102 ${p.method} error ${msg.error.code}: ${msg.error.message}`));
      else p.resolve(msg.result ?? null);
      return;
    }
    if (msg.method === "textDocument/publishDiagnostics") {
      const params = msg.params as { uri: string; diagnostics: LspDiagnostic[] };
      diagnosticsByUri.set(params.uri, params.diagnostics ?? []);
      const waiters = diagWaiters.get(params.uri) ?? [];
      diagWaiters.delete(params.uri);
      for (const w of waiters) w(diagnosticsByUri.get(params.uri)!);
      return;
    }
    if (msg.id !== undefined && msg.method !== undefined) {
      // Server -> client request. Answer with the neutral default and
      // record it: configuration answers shape server behaviour, so
      // what we were asked is part of the harvest evidence.
      serverRequests.push(msg.method);
      const result = msg.method === "workspace/configuration"
        ? ((msg.params as { items?: unknown[] })?.items ?? []).map(() => null)
        : null;
      try { send({ jsonrpc: "2.0", id: msg.id, result }); } catch { /* dead */ }
    }
    // Other notifications (window/logMessage, $/progress, ...) are
    // deliberately dropped: they are not harvest evidence.
  };

  void (async () => {
    const parser = new LspFrameParser();
    try {
      for await (const chunk of proc.stdout as AsyncIterable<Uint8Array>)
        for (const message of parser.push(chunk)) onMessage(message);
      failAll(new Error(
        `SLOP-LSP-103 ${command} closed stdout; stderr tail: ${stderrText.slice(-400)}`));
    } catch (e) {
      failAll(e instanceof Error ? e : new Error(String(e)));
    }
  })();
  void (async () => {
    try {
      for await (const chunk of proc.stderr as AsyncIterable<Uint8Array>)
        stderrText = (stderrText + new TextDecoder().decode(chunk)).slice(-4000);
    } catch { /* stderr closing is not an error */ }
  })();

  return {
    serverRequests,
    stderrTail: () => stderrText.slice(-1000),
    diagnostics: (uri) => diagnosticsByUri.get(uri) ?? [],
    waitDiagnostics(uri, waitMs = 10_000) {
      const have = diagnosticsByUri.get(uri);
      if (have) return Promise.resolve(have);
      return new Promise((resolve) => {
        const timer = setTimeout(
          () => resolve(diagnosticsByUri.get(uri) ?? []), waitMs);
        const waiters = diagWaiters.get(uri) ?? [];
        waiters.push((d) => { clearTimeout(timer); resolve(d); });
        diagWaiters.set(uri, waiters);
      });
    },
    request(method, params) {
      if (dead) return Promise.reject(dead);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(
            `SLOP-LSP-104 ${method} timed out after ${timeoutMs}ms ` +
            `(${command}); stderr tail: ${stderrText.slice(-400)}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer, method });
        try { send({ jsonrpc: "2.0", id, method, params }); }
        catch (e) { pending.delete(id); clearTimeout(timer); reject(e as Error); }
      });
    },
    notify(method, params) {
      send({ jsonrpc: "2.0", method, params });
    },
    async dispose() {
      try {
        await Promise.race([
          this.request("shutdown"),
          new Promise((r) => setTimeout(r, 2_000)),
        ]);
        this.notify("exit");
      } catch { /* already dead */ }
      try { proc.stdin.end(); } catch { /* ignore */ }
      const exited = await Promise.race([
        proc.exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 2_000)),
      ]);
      if (!exited) proc.kill();
      failAll(new Error(`SLOP-LSP-103 ${command} disposed`));
    },
  };
}

/**
 * Diagnostics oracle (§7A.3 transform evidence): open emitted code in
 * the target language's own server and collect its diagnostics.
 * Clean = no severity-1 diagnostics. The caller puts every returned
 * diagnostic into the loss report; nothing is filtered here.
 */
export async function checkWithLsp(
  client: LspClient,
  opts: { uri: string; languageId: string; source: string;
          waitMs?: number },
): Promise<LspDiagnostic[]> {
  client.notify("textDocument/didOpen", {
    textDocument: { uri: opts.uri, languageId: opts.languageId,
                    version: 1, text: opts.source },
  });
  const diagnostics = await client.waitDiagnostics(opts.uri, opts.waitMs);
  client.notify("textDocument/didClose", { textDocument: { uri: opts.uri } });
  return diagnostics;
}

// ------------------------------------------------------------------
// Generated LSP server for slop IR documents (`slop.ir/1`).
//
// A document is IR JSON text in any of the shapes ir.ts defines: a
// Module, a ConvertBundle (`slop.convert/1`, modules[]), or a
// `{ schema: "slop.ir/1", ... }` wrapper around either (module fields
// inline, a `module` object, or `modules[]`). Everything the server
// knows about the node vocabulary is derived from EXPR_TAGS /
// STMT_TAGS / IR_TAG_MAP — there is no second, hand-maintained tag
// list here to drift from the canonical IR. The only local tables
// map declaration tags to editor concepts (SymbolKind, token type),
// and a tag only becomes a declaration symbol if STMT_TAGS carries it.
//
// Positions are exact, not searched-for: documents are parsed by a
// small span-tracking JSON parser, so a declaration's range is the
// `name` string node of that declaration object, references are the
// string nodes equal to the name, and an unknown-tag diagnostic
// points at the offending `k` value itself.

export type IrLspPosition = { line: number; character: number };
export type IrLspRange = { start: IrLspPosition; end: IrLspPosition };

export interface IrLspServer {
  /** Feed one JSON-RPC message; get back the responses and
   *  notifications it produces (possibly none, possibly several —
   *  didOpen/didChange answer with publishDiagnostics). */
  handle(message: unknown): unknown[];
  readonly exited: boolean;
  /** LSP exit code once `exit` arrived: 0 after shutdown, else 1. */
  readonly exitCode: number | null;
  readonly shutdownReceived: boolean;
}

export type IrLspServeOptions = {
  /** Framed input; defaults to process.stdin. */
  input?: AsyncIterable<Uint8Array | string>;
  /** Framed output sink; defaults to process.stdout. */
  write?: (chunk: Uint8Array) => void | Promise<void>;
  /** Call process.exit(exitCode) when the loop ends. Default false:
   *  the caller owns the process, serveIrLsp just returns the code. */
  exit?: boolean;
};

/** Semantic-token legend, advertised in initialize and used to encode
 *  textDocument/semanticTokens/full. Standard LSP token type names. */
export const IR_LSP_TOKEN_TYPES = [
  "function", "class", "enum", "interface", "struct", "type",
  "variable", "namespace", "enumMember", "method", "property",
] as const;
export const IR_LSP_TOKEN_MODIFIERS = ["declaration", "readonly"] as const;

const EXPR_TAG_SET: ReadonlySet<string> = new Set(EXPR_TAGS);
const STMT_TAG_SET: ReadonlySet<string> = new Set(STMT_TAGS);
const tokenTypeIndex = (name: (typeof IR_LSP_TOKEN_TYPES)[number]) =>
  IR_LSP_TOKEN_TYPES.indexOf(name);

// Declaration statement tags -> editor concepts. SymbolKind /
// CompletionItemKind numbers are the LSP enumerations. This table
// says how a declaration *renders*; which tags exist, and whether a
// tag is a statement at all, comes from STMT_TAGS alone.
type DeclSpec = {
  symbolKind: number; completionKind: number;
  tokenType: (typeof IR_LSP_TOKEN_TYPES)[number]; readonly?: boolean;
};
const DECL_SPECS: Record<string, DeclSpec> = {
  fnDecl: { symbolKind: 12, completionKind: 3, tokenType: "function" },
  classDecl: { symbolKind: 5, completionKind: 7, tokenType: "class" },
  enum: { symbolKind: 10, completionKind: 13, tokenType: "enum" },
  structDecl: { symbolKind: 23, completionKind: 22, tokenType: "struct" },
  enumDecl: { symbolKind: 10, completionKind: 13, tokenType: "enum" },
  traitDecl: { symbolKind: 11, completionKind: 8, tokenType: "interface" },
  implDecl: { symbolKind: 5, completionKind: 7, tokenType: "class" },
  typeAlias: { symbolKind: 26, completionKind: 25, tokenType: "type" },
  constDecl: { symbolKind: 14, completionKind: 21, tokenType: "variable",
    readonly: true },
};
// Child collections of a declaration -> how each child renders.
const CHILD_SPECS: Record<string, DeclSpec & { label: string }> = {
  members: { label: "member", symbolKind: 22, completionKind: 20,
    tokenType: "enumMember" },
  variants: { label: "variant", symbolKind: 22, completionKind: 20,
    tokenType: "enumMember" },
  fields: { label: "field", symbolKind: 8, completionKind: 5,
    tokenType: "property" },
  methods: { label: "method", symbolKind: 6, completionKind: 2,
    tokenType: "method" },
};

// ---- span-tracking JSON ----

type JsonEntry = { key: string; keyNode: JsonNode; value: JsonNode };
type JsonNode = {
  start: number; end: number; value: unknown;
  entries?: JsonEntry[]; items?: JsonNode[];
};

class JsonSpanError extends Error {
  constructor(message: string, readonly offset: number) {
    super(message);
  }
}

/** Parse JSON keeping the exact span of every value and object key.
 *  String tokens are decoded by JSON.parse itself, so escapes and
 *  surrogate pairs mean exactly what JSON means. Duplicate keys keep
 *  every entry; field() reads the last, matching JSON.parse. */
function parseJsonSpans(text: string): JsonNode {
  let pos = 0;
  const fail = (message: string): never => {
    throw new JsonSpanError(`${message} at offset ${pos}`, pos);
  };
  const skipWs = () => {
    while (pos < text.length && " \t\n\r".includes(text[pos]!)) pos++;
  };
  const parseString = (): JsonNode => {
    const start = pos;
    pos++; // opening quote
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === "\\") { pos += 2; continue; }
      if (ch === '"') {
        pos++;
        try {
          return { start, end: pos,
            value: JSON.parse(text.slice(start, pos)) as string };
        } catch { return fail("invalid string literal"); }
      }
      if (ch < " ") fail("control character in string literal");
      pos++;
    }
    return fail("unterminated string literal");
  };
  const parseValue = (): JsonNode => {
    skipWs();
    const start = pos;
    const ch = text[pos];
    if (ch === "{") {
      pos++;
      const entries: JsonEntry[] = [];
      const value: Record<string, unknown> = {};
      skipWs();
      if (text[pos] === "}") { pos++; return { start, end: pos, value, entries }; }
      for (;;) {
        skipWs();
        if (text[pos] !== '"') fail("expected object key string");
        const keyNode = parseString();
        skipWs();
        if (text[pos] !== ":") fail("expected ':' after object key");
        pos++;
        const entryValue = parseValue();
        const key = keyNode.value as string;
        entries.push({ key, keyNode, value: entryValue });
        value[key] = entryValue.value;
        skipWs();
        if (text[pos] === ",") { pos++; continue; }
        if (text[pos] === "}") { pos++; break; }
        fail("expected ',' or '}' in object");
      }
      return { start, end: pos, value, entries };
    }
    if (ch === "[") {
      pos++;
      const items: JsonNode[] = [];
      skipWs();
      if (text[pos] === "]") {
        pos++;
        return { start, end: pos, value: [], items };
      }
      for (;;) {
        items.push(parseValue());
        skipWs();
        if (text[pos] === ",") { pos++; continue; }
        if (text[pos] === "]") { pos++; break; }
        fail("expected ',' or ']' in array");
      }
      return { start, end: pos, value: items.map((i) => i.value), items };
    }
    if (ch === '"') return parseString();
    for (const [literal, literalValue] of
      [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(literal, pos)) {
        pos += literal.length;
        return { start, end: pos, value: literalValue };
      }
    }
    const number = /-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y;
    number.lastIndex = pos;
    const match = number.exec(text);
    if (match) {
      pos += match[0].length;
      return { start, end: pos, value: Number(match[0]) };
    }
    return fail(ch === undefined
      ? "unexpected end of JSON input"
      : `unexpected character ${JSON.stringify(ch)}`);
  };
  const root = parseValue();
  skipWs();
  if (pos !== text.length) fail("trailing content after JSON value");
  return root;
}

const field = (node: JsonNode | undefined, key: string):
  JsonNode | undefined => {
  if (!node?.entries) return undefined;
  for (let i = node.entries.length - 1; i >= 0; i--)
    if (node.entries[i]!.key === key) return node.entries[i]!.value;
  return undefined;
};
const fieldStr = (node: JsonNode | undefined, key: string):
  string | undefined => {
  const value = field(node, key)?.value;
  return typeof value === "string" ? value : undefined;
};
const fieldItems = (node: JsonNode | undefined, key: string): JsonNode[] =>
  field(node, key)?.items ?? [];

// ---- document analysis ----

type IrDecl = {
  name: string;
  /** Statement tag, or "import" / "type" / "<tag>/<child>" for the
   *  declaration kinds that are not body statements. */
  tag: string;
  detail: string;
  symbolKind: number;
  completionKind: number;
  tokenType: number;
  readonly: boolean;
  nameNode: JsonNode;
  moduleId: string;
  moduleStart: number;
  moduleEnd: number;
  children: IrDecl[];
};

type StringOccurrence = {
  node: JsonNode; value: string;
  /** Object key this string is the value of; null in arrays/root. */
  field: string | null;
};

type IrDocument = {
  uri: string; text: string; version?: number;
  lineStarts: number[];
  root: JsonNode | null;
  diagnostics: LspDiagnostic[];
  decls: IrDecl[];
  strings: StringOccurrence[];
  keys: { node: JsonNode; key: string }[];
};

function positionAt(doc: IrDocument, offset: number): IrLspPosition {
  const clamped = Math.max(0, Math.min(offset, doc.text.length));
  let lo = 0, hi = doc.lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (doc.lineStarts[mid]! <= clamped) lo = mid; else hi = mid - 1;
  }
  return { line: lo, character: clamped - doc.lineStarts[lo]! };
}

function rangeAt(doc: IrDocument, start: number, end: number): IrLspRange {
  return { start: positionAt(doc, start), end: positionAt(doc, end) };
}

/** Range of a string node's contents (inside the quotes) — where an
 *  editor underlines a name or a tag. Non-string nodes: whole span. */
function nodeRange(doc: IrDocument, node: JsonNode): IrLspRange {
  return typeof node.value === "string" && node.end - node.start >= 2
    ? rangeAt(doc, node.start + 1, node.end - 1)
    : rangeAt(doc, node.start, node.end);
}

function offsetAt(doc: IrDocument, position: IrLspPosition): number {
  const line = Math.max(0, Math.min(position.line,
    doc.lineStarts.length - 1));
  return Math.min(doc.lineStarts[line]! + Math.max(0, position.character),
    doc.text.length);
}

/** Names bound by a Pattern node (var declarations): name patterns,
 *  nested object/array/default/rest patterns, and `rest` bindings. */
function patternNames(node: JsonNode | undefined,
  out: { name: string; node: JsonNode }[]): void {
  if (!node?.entries) return;
  const nameNode = field(node, "name");
  if (fieldStr(node, "k") === "name" && typeof nameNode?.value === "string")
    out.push({ name: nameNode.value, node: nameNode });
  const restNode = field(node, "rest");
  if (typeof restNode?.value === "string")
    out.push({ name: restNode.value, node: restNode });
  for (const prop of fieldItems(node, "props"))
    patternNames(field(prop, "value"), out);
  for (const item of fieldItems(node, "items")) patternNames(item, out);
  patternNames(field(node, "pattern"), out);
}

function analyzeDocument(uri: string, text: string,
  version?: number): IrDocument {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++)
    if (text[i] === "\n") lineStarts.push(i + 1);
  const doc: IrDocument = {
    uri, text, version, lineStarts, root: null,
    diagnostics: [], decls: [], strings: [], keys: [],
  };
  let root: JsonNode;
  try {
    root = parseJsonSpans(text);
  } catch (e) {
    const offset = e instanceof JsonSpanError ? e.offset : 0;
    doc.diagnostics.push({
      range: rangeAt(doc, offset, Math.min(offset + 1, text.length)),
      severity: 1, code: "SLOP-LSP-200", source: "slop-ir",
      message: `invalid-json: ${e instanceof Error ? e.message : String(e)}`,
    });
    return doc;
  }
  doc.root = root;

  // Index every string value and object key, in document order.
  const indexStrings = (node: JsonNode, parentField: string | null) => {
    if (typeof node.value === "string")
      doc.strings.push({ node, value: node.value, field: parentField });
    for (const entry of node.entries ?? []) {
      doc.keys.push({ node: entry.keyNode, key: entry.key });
      indexStrings(entry.value, entry.key);
    }
    for (const item of node.items ?? []) indexStrings(item, null);
  };
  indexStrings(root, null);

  // Unknown expr/stmt tags, walked recursively. Pattern subtrees are
  // exempt: Pattern `k` values (wildcard, tuplePat, ...) are a third
  // vocabulary with no exported tag table in ir.ts, so checking them
  // against EXPR_TAGS/STMT_TAGS would flag valid IR. A subtree is a
  // pattern position when it sits under `pattern`/`catchParam`, or is
  // the `left` of a forIn/forOf or the `target` of an assign (the
  // three places the IR types put a Pattern where a Stmt/Expr could
  // also stand). Expressions nested inside a pattern (defaults,
  // computed keys) are therefore not tag-checked; that is the named
  // cost of having no pattern tag table to derive from.
  const checkTags = (node: JsonNode, inPattern: boolean) => {
    const tag = fieldStr(node, "k");
    if (tag !== undefined && !inPattern &&
        !EXPR_TAG_SET.has(tag) && !STMT_TAG_SET.has(tag)) {
      doc.diagnostics.push({
        range: nodeRange(doc, field(node, "k")!),
        severity: 1, code: "SLOP-LSP-201", source: "slop-ir",
        message: `unknown-tag: "${tag}" is neither an expr tag ` +
          `(EXPR_TAGS, ${EXPR_TAGS.length}) nor a stmt tag ` +
          `(STMT_TAGS, ${STMT_TAGS.length}) in ${IR_SCHEMA}`,
      });
    }
    for (const entry of node.entries ?? []) {
      const patternPosition = entry.key === "pattern" ||
        entry.key === "catchParam" ||
        (entry.key === "left" && (tag === "forIn" || tag === "forOf")) ||
        (entry.key === "target" && tag === "assign");
      checkTags(entry.value, inPattern || patternPosition);
    }
    for (const item of node.items ?? []) checkTags(item, inPattern);
  };
  checkTags(root, false);

  // Module nodes, whichever document shape this is.
  const modulesField = field(root, "modules");
  const moduleField = field(root, "module");
  const moduleNodes = modulesField?.items ??
    (moduleField?.entries ? [moduleField] : [root]);

  // Missing/unknown schema and missing module id: named warnings,
  // never errors — a bare Module is still readable IR, it just does
  // not say which schema it claims or which module it is.
  const schema = fieldStr(root, "schema");
  if (schema === undefined) {
    doc.diagnostics.push({
      range: rangeAt(doc, root.start, Math.min(root.start + 1, root.end)),
      severity: 2, code: "SLOP-LSP-202", source: "slop-ir",
      message: `missing-schema: document has no "schema" field ` +
        `(expected "${IR_SCHEMA}" or "${CONVERT_SCHEMA}")`,
    });
  } else if (schema !== IR_SCHEMA && schema !== CONVERT_SCHEMA) {
    doc.diagnostics.push({
      range: nodeRange(doc, field(root, "schema")!),
      severity: 2, code: "SLOP-LSP-203", source: "slop-ir",
      message: `unknown-schema: "${schema}" is not "${IR_SCHEMA}" ` +
        `or "${CONVERT_SCHEMA}"`,
    });
  }
  moduleNodes.forEach((moduleNode, index) => {
    if (!fieldStr(moduleNode, "id")) {
      doc.diagnostics.push({
        range: rangeAt(doc, moduleNode.start,
          Math.min(moduleNode.start + 1, moduleNode.end)),
        severity: 2, code: "SLOP-LSP-204", source: "slop-ir",
        message: `missing-id: module ${index} has no "id" ` +
          `(path relative to the conversion root)`,
      });
    }
  });

  // Declarations: imports, types, and body declaration statements.
  const makeDecl = (partial: Omit<IrDecl, "children">,
    children: IrDecl[] = []): IrDecl => ({ ...partial, children });
  for (const moduleNode of moduleNodes) {
    const moduleId = fieldStr(moduleNode, "id") ?? "";
    const at = { moduleId, moduleStart: moduleNode.start,
      moduleEnd: moduleNode.end };

    for (const imp of fieldItems(moduleNode, "imports")) {
      const source = fieldStr(imp, "source") ?? "";
      const bindings = fieldItems(imp, "bindings");
      if (bindings.length === 0) {
        const sourceNode = field(imp, "source");
        if (sourceNode && source)
          doc.decls.push(makeDecl({
            name: source, tag: "import",
            detail: `side-effect import of "${source}"`,
            symbolKind: 2, completionKind: 9,
            tokenType: tokenTypeIndex("namespace"), readonly: true,
            nameNode: sourceNode, ...at,
          }));
        continue;
      }
      for (const binding of bindings) {
        const localNode = field(binding, "local");
        if (typeof localNode?.value !== "string") continue;
        const imported = fieldStr(binding, "imported") ?? localNode.value;
        doc.decls.push(makeDecl({
          name: localNode.value, tag: "import",
          detail: `import { ${imported} } from "${source}"` +
            (field(binding, "typeOnly")?.value === true ? " (type only)" : ""),
          symbolKind: 2, completionKind: 9,
          tokenType: tokenTypeIndex("namespace"), readonly: true,
          nameNode: localNode, ...at,
        }));
      }
    }

    for (const typeDecl of fieldItems(moduleNode, "types")) {
      const nameNode = field(typeDecl, "name");
      if (typeof nameNode?.value !== "string") continue;
      const kind = fieldStr(typeDecl, "kind") ?? "alias";
      doc.decls.push(makeDecl({
        name: nameNode.value, tag: "type", detail: `type ${kind}`,
        symbolKind: kind === "interface" ? 11 : kind === "enum-type" ? 10 : 26,
        completionKind: kind === "interface" ? 8 : kind === "enum-type" ? 13 : 25,
        tokenType: tokenTypeIndex(
          kind === "interface" ? "interface" : kind === "enum-type" ? "enum" : "type"),
        readonly: true, nameNode, ...at,
      }));
    }

    for (const stmt of fieldItems(moduleNode, "body")) {
      const tag = fieldStr(stmt, "k");
      if (tag === undefined || !STMT_TAG_SET.has(tag)) continue;
      if (tag === "var") {
        const varKind = fieldStr(stmt, "kind") ?? "let";
        for (const declarator of fieldItems(stmt, "decls")) {
          const names: { name: string; node: JsonNode }[] = [];
          patternNames(field(declarator, "pattern"), names);
          for (const { name, node } of names)
            doc.decls.push(makeDecl({
              name, tag, detail: `${varKind} declaration`,
              symbolKind: varKind === "const" ? 14 : 13,
              completionKind: varKind === "const" ? 21 : 6,
              tokenType: tokenTypeIndex("variable"),
              readonly: varKind === "const", nameNode: node, ...at,
            }));
        }
        continue;
      }
      const spec = DECL_SPECS[tag];
      if (!spec) continue;
      // implDecl is named by the type it implements; every other
      // declaration statement carries its name in `name`.
      const nameNode = field(stmt, tag === "implDecl" ? "ty" : "name");
      if (typeof nameNode?.value !== "string") continue;
      const detail = tag === "implDecl"
        ? (fieldStr(stmt, "trait")
          ? `impl ${fieldStr(stmt, "trait")} for ${nameNode.value}`
          : `impl ${nameNode.value}`)
        : `${tag} declaration` +
          (fieldStr(stmt, "ty") ? `: ${fieldStr(stmt, "ty")}` : "");
      const children: IrDecl[] = [];
      const childCollections: [string, JsonNode[]][] = [
        ["members", fieldItems(stmt, "members")],
        ["variants", fieldItems(stmt, "variants")],
        ["fields", fieldItems(stmt, "fields")],
        ["methods", fieldItems(stmt, "methods")],
        // classDecl members live on the class expression.
        ["members", fieldItems(field(stmt, "class"), "members")],
      ];
      for (const [collection, items] of childCollections) {
        const childSpec = CHILD_SPECS[collection]!;
        for (const item of items) {
          const childName = field(item, "name");
          if (typeof childName?.value !== "string") continue;
          // Class members render by their member kind, not as enum
          // members: fields are properties, the rest are methods.
          const memberKind = fieldStr(item, "kind");
          const isClassMember = tag === "classDecl";
          children.push(makeDecl({
            name: childName.value, tag: `${tag}/${collection}`,
            detail: isClassMember
              ? `class ${memberKind ?? "member"}`
              : `${tag} ${childSpec.label}`,
            symbolKind: isClassMember
              ? (memberKind === "field" ? 8 : 6) : childSpec.symbolKind,
            completionKind: isClassMember
              ? (memberKind === "field" ? 5 : 2) : childSpec.completionKind,
            tokenType: tokenTypeIndex(isClassMember
              ? (memberKind === "field" ? "property" : "method")
              : childSpec.tokenType),
            readonly: false, nameNode: childName, ...at,
          }));
        }
      }
      children.sort((a, b) => a.nameNode.start - b.nameNode.start);
      doc.decls.push(makeDecl({
        name: nameNode.value, tag, detail,
        symbolKind: spec.symbolKind, completionKind: spec.completionKind,
        tokenType: tokenTypeIndex(spec.tokenType),
        readonly: spec.readonly ?? false, nameNode, ...at,
      }, children));
    }
  }
  doc.decls.sort((a, b) => a.nameNode.start - b.nameNode.start);
  doc.diagnostics.sort((a, b) =>
    (a.range!.start.line - b.range!.start.line) ||
    (a.range!.start.character - b.range!.start.character));
  return doc;
}

function flattenDecls(decls: IrDecl[]): IrDecl[] {
  return decls.flatMap((decl) => [decl, ...flattenDecls(decl.children)]);
}

// String fields whose values are vocabulary, not name occurrences:
// a declaration named "const" does not make every var kind a
// reference to it, and a tag string is never a reference.
const NON_REFERENCE_FIELDS: ReadonlySet<string> = new Set([
  "k", "schema", "kind", "op", "construct", "id",
]);

function occurrencesOf(doc: IrDocument, name: string): StringOccurrence[] {
  return doc.strings.filter((occ) => occ.value === name &&
    !(occ.field !== null && NON_REFERENCE_FIELDS.has(occ.field)));
}

/** Hover text for an IR tag, derived from the tag tables and the
 *  preset-projection map — no per-tag prose to keep in sync. */
function tagDescription(tag: string): string {
  const parts: string[] = [];
  const exprIndex = (EXPR_TAGS as readonly string[]).indexOf(tag);
  const stmtIndex = (STMT_TAGS as readonly string[]).indexOf(tag);
  if (exprIndex >= 0)
    parts.push(`expr tag (\`EXPR_TAGS[${exprIndex}]\` of ${EXPR_TAGS.length})`);
  if (stmtIndex >= 0)
    parts.push(`stmt tag (\`STMT_TAGS[${stmtIndex}]\` of ${STMT_TAGS.length})`);
  if (parts.length === 0)
    return `**${tag}** — unknown tag: in neither \`EXPR_TAGS\` ` +
      `nor \`STMT_TAGS\` of \`${IR_SCHEMA}\``;
  const aliases: string[] = [];
  for (const [section, map] of Object.entries(IR_TAG_MAP))
    for (const [projectionTag, canonicalTag] of Object.entries(map))
      if (canonicalTag === tag) aliases.push(`${section}/${projectionTag}`);
  return `**${tag}** — \`${IR_SCHEMA}\` ${parts.join(" and ")}` +
    (aliases.length
      ? `. Preset-projection tags deriving from it: ` +
        aliases.map((a) => `\`${a}\``).join(", ")
      : "");
}

// ---- the server ----

/**
 * Pure IR LSP handler: feed JSON-RPC messages, get responses and
 * notifications back. No I/O, so it is testable in-process and
 * embeddable; serveIrLsp() is the stdio loop around it.
 */
export function createIrLspServer(): IrLspServer {
  const documents = new Map<string, IrDocument>();
  let shutdownReceived = false;
  let exited = false;
  let exitCode: number | null = null;

  const result = (id: unknown, value: unknown) =>
    ({ jsonrpc: "2.0", id, result: value });
  const error = (id: unknown, code: number, message: string) =>
    ({ jsonrpc: "2.0", id, error: { code, message } });
  const publish = (doc: IrDocument) => ({
    jsonrpc: "2.0", method: "textDocument/publishDiagnostics",
    params: { uri: doc.uri, version: doc.version,
      diagnostics: doc.diagnostics },
  });

  const docAndOffset = (params: Record<string, unknown>) => {
    const uri = (params.textDocument as { uri?: string } | undefined)?.uri;
    const doc = uri ? documents.get(uri) : undefined;
    const position = params.position as IrLspPosition | undefined;
    return { uri, doc,
      offset: doc && position ? offsetAt(doc, position) : 0 };
  };
  const stringAt = (doc: IrDocument, offset: number) =>
    doc.strings.find((occ) => occ.node.start < offset &&
      offset < occ.node.end);
  const declsNamed = (doc: IrDocument, name: string, offset: number) => {
    const named = flattenDecls(doc.decls).filter((d) => d.name === name);
    const sameModule = named.filter((d) =>
      d.moduleStart <= offset && offset < d.moduleEnd);
    return sameModule.length ? sameModule : named;
  };

  const handle = (message: unknown): unknown[] => {
    if (!message || typeof message !== "object") return [];
    const msg = message as {
      id?: unknown; method?: unknown; params?: Record<string, unknown>;
    };
    if (typeof msg.method !== "string") return []; // a response; not ours
    const { id, method } = msg;
    const params = msg.params ?? {};
    const isRequest = id !== undefined && id !== null;

    if (method === "exit") {
      exited = true;
      exitCode = shutdownReceived ? 0 : 1;
      return [];
    }
    if (shutdownReceived) {
      // Per LSP: after shutdown, only `exit` is honoured; requests
      // get InvalidRequest, other notifications are dropped.
      return isRequest
        ? [error(id, -32600, "server is shut down; send exit")]
        : [];
    }

    try {
      switch (method) {
        case "initialize":
          return [result(id, {
            capabilities: {
              textDocumentSync: { openClose: true, change: 1 }, // Full
              documentSymbolProvider: true,
              hoverProvider: true,
              definitionProvider: true,
              referencesProvider: true,
              completionProvider: { triggerCharacters: ['"'] },
              semanticTokensProvider: {
                legend: {
                  tokenTypes: [...IR_LSP_TOKEN_TYPES],
                  tokenModifiers: [...IR_LSP_TOKEN_MODIFIERS],
                },
                full: true,
              },
              diagnosticProvider: {
                interFileDependencies: false,
                workspaceDiagnostics: false,
              },
            },
            serverInfo: { name: "slop-ir-lsp", version: "0.1.0" },
          })];
        case "initialized":
        case "$/cancelRequest":
        case "textDocument/didSave":
          return [];
        case "shutdown":
          shutdownReceived = true;
          return isRequest ? [result(id, null)] : [];
        case "textDocument/didOpen": {
          const textDocument = params.textDocument as
            { uri: string; text: string; version?: number };
          const doc = analyzeDocument(textDocument.uri,
            textDocument.text ?? "", textDocument.version);
          documents.set(doc.uri, doc);
          return [publish(doc)];
        }
        case "textDocument/didChange": {
          const textDocument = params.textDocument as
            { uri: string; version?: number };
          const changes = (params.contentChanges ?? []) as
            { text?: string }[];
          // Full sync: the last change carries the whole document.
          const text = [...changes].reverse()
            .find((change) => typeof change.text === "string")?.text;
          if (text === undefined) return [];
          const doc = analyzeDocument(textDocument.uri, text,
            textDocument.version);
          documents.set(doc.uri, doc);
          return [publish(doc)];
        }
        case "textDocument/didClose": {
          const uri = (params.textDocument as { uri: string }).uri;
          documents.delete(uri);
          return [{
            jsonrpc: "2.0", method: "textDocument/publishDiagnostics",
            params: { uri, diagnostics: [] },
          }];
        }
        case "textDocument/documentSymbol": {
          const { doc } = docAndOffset(params);
          if (!doc) return [result(id, [])];
          const symbol = (decl: IrDecl): unknown => ({
            name: decl.name, detail: decl.detail, kind: decl.symbolKind,
            range: nodeRange(doc, decl.nameNode),
            selectionRange: nodeRange(doc, decl.nameNode),
            children: decl.children.map(symbol),
          });
          return [result(id, doc.decls.map(symbol))];
        }
        case "textDocument/hover": {
          const { doc, offset } = docAndOffset(params);
          if (!doc) return [result(id, null)];
          const key = doc.keys.find((k) =>
            k.node.start < offset && offset < k.node.end);
          if (key) {
            const value = key.key === "k"
              ? `\`k\` — IR node tag field; value must be an ` +
                `\`EXPR_TAGS\` (${EXPR_TAGS.length}) or \`STMT_TAGS\` ` +
                `(${STMT_TAGS.length}) tag of \`${IR_SCHEMA}\``
              : `\`${key.key}\` — field of a \`${IR_SCHEMA}\` document`;
            return [result(id, {
              contents: { kind: "markdown", value },
              range: nodeRange(doc, key.node),
            })];
          }
          const occ = stringAt(doc, offset);
          if (!occ) return [result(id, null)];
          let value: string | null = null;
          if (occ.field === "k") value = tagDescription(occ.value);
          else if (occ.field === "schema")
            value = occ.value === IR_SCHEMA
              ? `**${IR_SCHEMA}** — the one canonical slop IR schema`
              : occ.value === CONVERT_SCHEMA
                ? `**${CONVERT_SCHEMA}** — whole-app ConvertBundle ` +
                  `document in the one canonical IR`
                : `**${occ.value}** — unknown schema (expected ` +
                  `\`${IR_SCHEMA}\` or \`${CONVERT_SCHEMA}\`)`;
          else {
            const decl = flattenDecls(doc.decls)
              .find((d) => d.nameNode === occ.node) ??
              declsNamed(doc, occ.value, offset)[0];
            if (decl)
              value = `**${decl.name}** — ${decl.detail}` +
                (decl.moduleId ? ` in module \`${decl.moduleId}\`` : "");
          }
          return [result(id, value === null ? null : {
            contents: { kind: "markdown", value },
            range: nodeRange(doc, occ.node),
          })];
        }
        case "textDocument/definition": {
          const { doc, uri, offset } = docAndOffset(params);
          const occ = doc ? stringAt(doc, offset) : undefined;
          if (!doc || !occ) return [result(id, null)];
          const locations = declsNamed(doc, occ.value, offset).map(
            (decl) => ({ uri, range: nodeRange(doc, decl.nameNode) }));
          return [result(id, locations.length ? locations : null)];
        }
        case "textDocument/references": {
          const { doc, uri, offset } = docAndOffset(params);
          const occ = doc ? stringAt(doc, offset) : undefined;
          if (!doc || !occ) return [result(id, [])];
          const includeDeclaration =
            (params.context as { includeDeclaration?: boolean } | undefined)
              ?.includeDeclaration !== false;
          const declarationNodes = new Set(
            flattenDecls(doc.decls)
              .filter((d) => d.name === occ.value)
              .map((d) => d.nameNode));
          const locations = occurrencesOf(doc, occ.value)
            .filter((o) => includeDeclaration ||
              !declarationNodes.has(o.node))
            .map((o) => ({ uri, range: nodeRange(doc, o.node) }));
          return [result(id, locations)];
        }
        case "textDocument/semanticTokens/full": {
          const { doc } = docAndOffset(params);
          if (!doc) return [result(id, { data: [] })];
          const decls = flattenDecls(doc.decls)
            .sort((a, b) => a.nameNode.start - b.nameNode.start);
          const data: number[] = [];
          let prevLine = 0, prevCharacter = 0;
          for (const decl of decls) {
            const start = positionAt(doc, decl.nameNode.start + 1);
            const length = Math.max(1,
              decl.nameNode.end - decl.nameNode.start - 2);
            data.push(
              start.line - prevLine,
              start.line === prevLine
                ? start.character - prevCharacter : start.character,
              length, decl.tokenType,
              1 | (decl.readonly ? 2 : 0), // declaration | readonly?
            );
            prevLine = start.line;
            prevCharacter = start.character;
          }
          return [result(id, { data })];
        }
        case "textDocument/completion": {
          const { doc } = docAndOffset(params);
          const items: unknown[] = [];
          const seen = new Set<string>();
          const add = (item: { label: string; kind: number;
            detail: string }) => {
            const key = `${item.label}\0${item.detail}`;
            if (seen.has(key)) return;
            seen.add(key);
            items.push({ ...item, insertText: item.label });
          };
          // Every tag from both tables; tags in both (block,
          // unsupported) complete once, saying so.
          for (const tag of new Set([...EXPR_TAGS, ...STMT_TAGS])) {
            const inExpr = EXPR_TAG_SET.has(tag);
            const inStmt = STMT_TAG_SET.has(tag);
            add({ label: tag, kind: 14, // Keyword
              detail: `${IR_SCHEMA} ` +
                (inExpr && inStmt ? "expr+stmt tag"
                  : inExpr ? "expr tag" : "stmt tag") });
          }
          add({ label: IR_SCHEMA, kind: 12, detail: "IR document schema" });
          add({ label: CONVERT_SCHEMA, kind: 12,
            detail: "ConvertBundle document schema" });
          if (doc)
            for (const decl of flattenDecls(doc.decls))
              add({ label: decl.name, kind: decl.completionKind,
                detail: decl.detail +
                  (decl.moduleId ? ` in ${decl.moduleId}` : "") });
          return [result(id, { isIncomplete: false, items })];
        }
        case "textDocument/diagnostic": {
          const { doc } = docAndOffset(params);
          return [result(id, {
            kind: "full", items: doc?.diagnostics ?? [],
          })];
        }
        default:
          return isRequest
            ? [error(id, -32601, `method not found: ${method}`)]
            : [];
      }
    } catch (e) {
      return isRequest
        ? [error(id, -32603,
          `SLOP-LSP-205 ${method} failed: ` +
          (e instanceof Error ? e.message : String(e)))]
        : [];
    }
  };

  return {
    handle,
    get exited() { return exited; },
    get exitCode() { return exitCode; },
    get shutdownReceived() { return shutdownReceived; },
  };
}

/**
 * Stdio loop for the IR LSP server, reusing the client's framing
 * (LspFrameParser / frameMessage). Resolves with the LSP exit code:
 * 0 when shutdown preceded exit (or EOF), 1 otherwise. A malformed
 * frame is a hard error — guessing at framing would desynchronise
 * every later message, same rule as the client.
 */
export async function serveIrLsp(
  opts: IrLspServeOptions = {},
): Promise<number> {
  const server = createIrLspServer();
  const parser = new LspFrameParser();
  const input = opts.input ??
    (process.stdin as AsyncIterable<Uint8Array>);
  const write = opts.write ??
    ((chunk: Uint8Array) => { process.stdout.write(chunk); });
  const encoder = new TextEncoder();
  outer:
  for await (const chunk of input) {
    const bytes = typeof chunk === "string"
      ? encoder.encode(chunk) : chunk;
    for (const message of parser.push(bytes)) {
      for (const outgoing of server.handle(message))
        await write(frameMessage(outgoing));
      if (server.exited) break outer;
    }
  }
  const code = server.exitCode ??
    (server.shutdownReceived ? 0 : 1);
  if (opts.exit) process.exit(code);
  return code;
}

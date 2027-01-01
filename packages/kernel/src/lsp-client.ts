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

import type { LspTransport } from "./lsp-bootstrap";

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

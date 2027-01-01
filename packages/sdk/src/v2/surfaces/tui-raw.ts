// Raw-terminal TUI runner over TuiSession: alternate screen, hidden
// cursor, full redraw per key, terminal ALWAYS restored (quit, error,
// input end). Tab / Shift-Tab cycle registry instances (multi-instance
// routing in the TUI); Ctrl-C quits. IO is injected so the whole loop
// is testable without a TTY; serveRawTui wires process stdin/stdout.
import { Registry } from "./registry.ts";
import { createTuiSession, type TuiSession } from "./tui.ts";

export const ANSI = {
  enter: "\x1b[?1049h\x1b[?25l", // alt screen + hide cursor
  exit: "\x1b[?25h\x1b[?1049l", // show cursor + main screen
  home: "\x1b[H\x1b[2J",
} as const;

/** Split a raw input chunk into keys TuiSession understands.
 *  Escape sequences collapse to named keys; unknown sequences are
 *  dropped, never leaked into text fields as garbage. */
export function decodeKeys(chunk: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < chunk.length; i++) {
    const c = chunk[i]!;
    if (c === "\x1b") {
      const rest = chunk.slice(i);
      const seq = /^\x1b(\[[0-9;]*[A-Za-z~]|O[A-Za-z])/.exec(rest);
      if (seq) {
        const name = { "\x1b[Z": "shift-tab", "\x1b[A": "up", "\x1b[B": "down", "\x1b[C": "right", "\x1b[D": "left" }[seq[0]];
        if (name) keys.push(name);
        i += seq[0].length - 1;
      } else keys.push("\x1b"); // bare Esc
      continue;
    }
    if (c === "\x03") { keys.push("ctrl-c"); continue; }
    if (c === "\t") { keys.push("tab"); continue; }
    keys.push(c);
  }
  return keys;
}

export interface RawTuiIo {
  input: AsyncIterable<string | Uint8Array>;
  write: (s: string) => void | Promise<void>;
  /** Enable/disable raw mode (TTY only); called true at start, false in finally. */
  setRaw?: (raw: boolean) => void;
}

export async function runRawTui(registry: Registry, startId: string, io: RawTuiIo): Promise<{ id: string }> {
  const ids = registry.names();
  if (!ids.length) throw new Error("runRawTui: registry has no instances");
  let index = Math.max(0, ids.indexOf(registry.instance(startId).id));
  let session: TuiSession = createTuiSession(registry, ids[index]!);
  const frame = (body: string) => {
    const tabs = registry.instances()
      .map((inst, i) => (i === index ? `[${inst.id}]` : ` ${inst.id} `)).join(" ");
    return `${ANSI.home}${tabs}  (tab: switch instance)\n${body}\n`;
  };
  io.setRaw?.(true);
  try {
    await io.write(ANSI.enter + frame(session.render()));
    const dec = new TextDecoder();
    for await (const chunk of io.input) {
      const text = typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });
      for (const key of decodeKeys(text)) {
        if (key === "ctrl-c") return { id: ids[index]! };
        if (key === "tab" || key === "shift-tab") {
          index = (index + (key === "tab" ? 1 : ids.length - 1)) % ids.length;
          session = createTuiSession(registry, ids[index]!);
          await io.write(frame(session.render()));
          continue;
        }
        if (key === "up" || key === "down" || key === "left" || key === "right") continue;
        const res = await session.handleKey(key);
        await io.write(frame(res.output));
        if (res.quit) return { id: ids[index]! };
      }
    }
    return { id: ids[index]! };
  } finally {
    await io.write(ANSI.exit);
    io.setRaw?.(false);
  }
}

/** Run on this process's TTY (Bun/Node). Refuses named when not a TTY. */
export async function serveRawTui(registry: Registry, startId: string): Promise<{ id: string }> {
  const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (v: boolean) => void };
  if (!stdin.isTTY || !stdin.setRawMode)
    throw new Error("serveRawTui: stdin is not a TTY (use createTuiSession / runRawTui with injected io)");
  const Bun = (globalThis as any).Bun;
  if (!Bun) throw new Error("serveRawTui requires Bun stdin stream (or pass io to runRawTui)");
  return runRawTui(registry, startId, {
    input: Bun.stdin.stream(),
    write: (s) => { process.stdout.write(s); },
    setRaw: (raw) => stdin.setRawMode!(raw),
  });
}

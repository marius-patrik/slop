// TUI mode of the v2 registry: boxed text view + numbered actions,
// plus a real raw-terminal runner.
//
// Key-session API (unchanged): createTuiSession / TuiSession.handleKey /
// sendKeys / render. Keys: 1-9 select+start an action, arrows/Tab move
// the selection, Enter starts the selected action; then each input
// field is prompted in schema order (type value, Enter commits, empty =
// default, Esc cancels, Backspace/Delete/Left/Right/Home/End edit).
// Actions with no fields dispatch at once. q/Esc quits when not
// editing; Ctrl-C/Ctrl-D quit anywhere. Dispatch goes through the
// registry, so validation/errors/state are identical to CLI/MCP/API; a
// failed action shows the shared error and leaves state untouched.
//
// Terminal runner: runTuiV2(registry, component, options?) drives a
// session from a real TTY (process.stdin/stdout by default): raw mode,
// alternate screen + hidden cursor (both adjustable, auto on TTY),
// resize redraw, escape-sequence parsing across chunk boundaries.
// Raw mode / cursor / alternate screen are restored on quit, EOF,
// abort, signal and error — exactly once, prior raw state included.
// Non-TTY streams still work (piped keys, EOF ends); requireTty turns
// that into an error instead. Limits: no mouse, no bracketed paste
// (pasted text arrives as keys), width math counts code points (wide
// CJK/emoji may misalign), no scrollback/history, Ctrl-Z not handled.
import { renderText } from "../jsx-runtime.ts";
import type { Schema } from "../schema.ts";
import {
  Registry, asSurfaceError, coerceString, fieldUsage, inputFields,
} from "./registry.ts";

export interface TuiKeyResult {
  output: string; quit: boolean;
  /** set when this key completed a dispatch (success or shared error) */
  dispatched?: { component: string; action: string; result?: unknown; state: unknown; error?: { code: string; message: string } };
}

export interface TuiSessionOptions {
  /** terminal columns; render truncates the box to fit (adjustable via resize) */
  width?: number;
  /** terminal rows; render clips to fit, keeping header + prompt/footer */
  height?: number;
}

// --- key parsing -----------------------------------------------------------

export interface TuiKeyEvent {
  /** "ArrowUp" | "Enter" | "Escape" | "CtrlC" | ... or the printable char itself */
  name: string;
  /** raw sequence as received */
  sequence: string;
  /** printable character, when the key carries one */
  char?: string;
  ctrl?: boolean; alt?: boolean; shift?: boolean;
}

const CSI_TILDE: Record<number, string> = {
  1: "Home", 2: "Insert", 3: "Delete", 4: "End", 5: "PageUp", 6: "PageDown",
  7: "Home", 8: "End", 11: "F1", 12: "F2", 13: "F3", 14: "F4", 15: "F5",
  17: "F6", 18: "F7", 19: "F8", 20: "F9", 21: "F10", 23: "F11", 24: "F12",
};
const CSI_FINAL: Record<string, string> = {
  A: "ArrowUp", B: "ArrowDown", C: "ArrowRight", D: "ArrowLeft",
  E: "Begin", F: "End", H: "Home", P: "F1", Q: "F2", R: "F3", S: "F4",
};
const SS3_FINAL: Record<string, string> = {
  ...CSI_FINAL, P: "F1", Q: "F2", R: "F3", S: "F4",
};

function mods(param: string | undefined): Pick<TuiKeyEvent, "ctrl" | "alt" | "shift"> {
  const m = Number(param ?? 1);
  if (!Number.isFinite(m) || m <= 1) return {};
  const bits = m - 1;
  return { shift: !!(bits & 1), alt: !!(bits & 2), ctrl: !!(bits & 4) };
}

/** Incremental terminal key parser: escape sequences split across
 *  chunks are held until complete; a lone Esc is held until flush()
 *  (the runner flushes after escapeTimeoutMs, and on EOF). */
export class TuiKeyParser {
  #buf = "";
  #dec = new TextDecoder();
  #swallowLf = false;

  get hasPending(): boolean { return this.#buf.length > 0; }

  push(chunk: string | Uint8Array): TuiKeyEvent[] {
    let s = typeof chunk === "string" ? chunk : this.#dec.decode(chunk, { stream: true });
    if (this.#swallowLf) { this.#swallowLf = false; if (s.startsWith("\n")) s = s.slice(1); }
    this.#buf += s;
    const out: TuiKeyEvent[] = [];
    for (;;) {
      const ev = this.#next(false);
      if (!ev) break;
      out.push(ev);
    }
    return out;
  }

  /** Resolve held bytes: lone Esc -> Escape, partial CSI/SS3 -> Unknown. */
  flush(): TuiKeyEvent[] {
    const out: TuiKeyEvent[] = [];
    for (;;) {
      const ev = this.#next(true);
      if (!ev) break;
      out.push(ev);
    }
    return out;
  }

  #take(n: number): string { const s = this.#buf.slice(0, n); this.#buf = this.#buf.slice(n); return s; }

  #next(flush: boolean): TuiKeyEvent | null {
    const b = this.#buf;
    if (!b) return null;
    const c = b[0]!;

    if (c === "\x1b") {
      if (b.length === 1) {
        if (!flush) return null; // could start a sequence; wait
        return { name: "Escape", sequence: this.#take(1) };
      }
      const c2 = b[1]!;
      if (c2 === "[") { // CSI: params/intermediates then final 0x40-0x7e
        let i = 2;
        while (i < b.length && !(b[i]! >= "@" && b[i]! <= "~")) i++;
        if (i >= b.length) {
          if (!flush) return null;
          return { name: "Unknown", sequence: this.#take(b.length) };
        }
        const seq = this.#take(i + 1);
        const final = seq[seq.length - 1]!;
        const params = seq.slice(2, -1).split(";");
        if (final === "Z") return { name: "ShiftTab", sequence: seq, shift: true };
        if (final === "~") {
          const name = CSI_TILDE[Number(params[0])] ?? "Unknown";
          return { name, sequence: seq, ...mods(params[1]) };
        }
        if (final === "u") { // kitty CSI-u: codepoint;modifier
          const cp = Number(params[0]);
          const m = mods(params[1]);
          if (m.ctrl && cp >= 97 && cp <= 122)
            return { name: `Ctrl${String.fromCharCode(cp - 32)}`, sequence: seq, ...m };
          if (cp === 27) return { name: "Escape", sequence: seq, ...m };
          if (cp === 13) return { name: "Enter", sequence: seq, ...m };
          if (cp === 127) return { name: "Backspace", sequence: seq, ...m };
          if (cp >= 32) { const ch = String.fromCodePoint(cp); return { name: ch, char: ch, sequence: seq, ...m }; }
          return { name: "Unknown", sequence: seq, ...m };
        }
        return { name: CSI_FINAL[final] ?? "Unknown", sequence: seq, ...mods(params[1]) };
      }
      if (c2 === "O") { // SS3
        if (b.length < 3) {
          if (!flush) return null;
          return { name: "Unknown", sequence: this.#take(b.length) };
        }
        const seq = this.#take(3);
        return { name: SS3_FINAL[seq[2]!] ?? "Unknown", sequence: seq };
      }
      if (c2 === "\x1b") return { name: "Escape", sequence: this.#take(1) };
      // Alt+key
      const ch = String.fromCodePoint(b.codePointAt(1)!);
      const seq = this.#take(1 + ch.length);
      if (ch === "\r" || ch === "\n") return { name: "Enter", sequence: seq, alt: true };
      if (ch === "\x7f" || ch === "\b") return { name: "Backspace", sequence: seq, alt: true };
      if (ch === "\t") return { name: "Tab", sequence: seq, alt: true };
      return { name: ch, char: ch >= " " ? ch : undefined, sequence: seq, alt: true };
    }

    if (c === "\r") {
      if (b[1] === "\n") return { name: "Enter", sequence: this.#take(2) };
      this.#swallowLf = b.length === 1; // CRLF may be split across chunks
      return { name: "Enter", sequence: this.#take(1) };
    }
    if (c === "\n") return { name: "Enter", sequence: this.#take(1) };
    if (c === "\t") return { name: "Tab", sequence: this.#take(1) };
    if (c === "\x7f" || c === "\b") return { name: "Backspace", sequence: this.#take(1) };
    if (c < " ") { // C0 control: Ctrl-A..Ctrl-Z etc.
      const seq = this.#take(1);
      const code = seq.charCodeAt(0);
      const name = code >= 1 && code <= 26 ? `Ctrl${String.fromCharCode(64 + code)}` : "Unknown";
      return { name, sequence: seq, ctrl: true };
    }
    const ch = String.fromCodePoint(b.codePointAt(0)!);
    return { name: ch, char: ch, sequence: this.#take(ch.length) };
  }
}

/** Parse a complete chunk at once (held Esc/partial sequence flushed). */
export function parseTuiKeys(chunk: string | Uint8Array): TuiKeyEvent[] {
  const p = new TuiKeyParser();
  return [...p.push(chunk), ...p.flush()];
}

const KEY_ALIASES: Record<string, string> = {
  esc: "Escape", escape: "Escape", enter: "Enter", return: "Enter",
  backspace: "Backspace", delete: "Delete", del: "Delete", tab: "Tab",
  "shift+tab": "ShiftTab", shifttab: "ShiftTab", space: " ",
  up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
  arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft", arrowright: "ArrowRight",
  home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown",
  "ctrl+c": "CtrlC", ctrlc: "CtrlC", "ctrl+d": "CtrlD", ctrld: "CtrlD",
  "ctrl+a": "CtrlA", ctrla: "CtrlA", "ctrl+e": "CtrlE", ctrle: "CtrlE",
  "ctrl+u": "CtrlU", ctrlu: "CtrlU", "ctrl+k": "CtrlK", ctrlk: "CtrlK",
};

function normalizeKey(key: string | TuiKeyEvent): TuiKeyEvent[] {
  if (typeof key !== "string") return [key];
  const alias = KEY_ALIASES[key.toLowerCase()];
  if (alias) return [{ name: alias, sequence: key, char: alias.length === 1 ? alias : undefined }];
  return parseTuiKeys(key);
}

// --- key session -----------------------------------------------------------

interface Pending {
  action: string; fields: [string, Schema<unknown>][];
  index: number; input: Record<string, unknown>; buffer: string; cursor: number;
}

export class TuiSession {
  #pending: Pending | null = null;
  #note = "";
  #selected = 0;
  #width?: number;
  #height?: number;

  constructor(private registry: Registry, private component: string, options: TuiSessionOptions = {}) {
    registry.def(component); // fail fast on unknown component, shared message
    this.resize(options.width, options.height);
  }

  get selectedIndex(): number { return this.#selected; }
  get selectedAction(): string | undefined {
    return Object.keys(this.registry.def(this.component).actions)[this.#selected];
  }
  get width(): number | undefined { return this.#width; }
  get height(): number | undefined { return this.#height; }

  /** Adjust to a new terminal size (undefined = unconstrained). */
  resize(width?: number, height?: number): void {
    this.#width = width && width > 0 ? Math.floor(width) : undefined;
    this.#height = height && height > 0 ? Math.floor(height) : undefined;
  }

  render(): string {
    const def = this.registry.def(this.component);
    const inst = this.registry.instance(this.component);
    const actions = Object.entries(def.actions);
    if (this.#selected >= actions.length) this.#selected = Math.max(0, actions.length - 1);
    const lines: string[] = [def.name];
    if (def.description) lines.push(def.description);
    lines.push("", ...renderText(inst.view()).split("\n").filter(Boolean));
    lines.push("", `state: ${JSON.stringify(inst.state)}`);
    if (this.#note) lines.push("", this.#note);
    if (this.#pending) {
      const p = this.#pending;
      const [fname, f] = p.fields[p.index]!;
      lines.push("", `${p.action} ${fieldUsage(fname, f)}`);
      lines.push(`> ${p.buffer.slice(0, p.cursor)}▌${p.buffer.slice(p.cursor)}`);
      lines.push("type value, Enter commits (empty = default), Esc cancels");
    } else {
      lines.push("");
      actions.forEach(([name, a], i) => {
        const fields = inputFields(def, name).map(([n, f]) => fieldUsage(n, f)).join(" ");
        const desc = (a as { description?: string }).description;
        lines.push(`${i === this.#selected ? ">" : " "} [${i + 1}] ${name}${fields ? ` ${fields}` : ""}${desc ? ` - ${desc}` : ""}`);
      });
      lines.push("", "press 1-9 to run an action, arrows + Enter to select, q to quit");
    }
    let inner = lines;
    if (this.#height && this.#height >= 3 && inner.length > this.#height - 2) {
      const budget = this.#height - 2;
      inner = budget <= 2 ? inner.slice(-budget)
        : [inner[0]!, "…", ...inner.slice(-(budget - 2))];
    }
    const natural = Math.max(...inner.map((l) => [...l].length), 0);
    const width = this.#width ? Math.min(natural, Math.max(1, this.#width - 4)) : natural;
    const fit = (l: string) => {
      const chars = [...l];
      const s = chars.length > width ? chars.slice(0, Math.max(0, width - 1)).join("") + "…" : l;
      return s + " ".repeat(Math.max(0, width - [...s].length));
    };
    return [`┌${"─".repeat(width + 2)}┐`,
            ...inner.map((l) => `│ ${fit(l)} │`),
            `└${"─".repeat(width + 2)}┘`].join("\n");
  }

  async #dispatch(action: string, input: Record<string, unknown>): Promise<TuiKeyResult> {
    try {
      const res = await this.registry.dispatch(this.component, action, input);
      this.#note = `> ${action} = ${JSON.stringify(res.result)}`;
      return { output: this.render(), quit: false,
               dispatched: { component: res.component, action, result: res.result, state: res.state } };
    } catch (e) {
      const se = asSurfaceError(e);
      this.#note = `error: ${se.message}`;
      return { output: this.render(), quit: false,
               dispatched: { component: this.component, action, state: this.registry.state(this.component), error: se.toJSON() } };
    }
  }

  async #start(action: string): Promise<TuiKeyResult> {
    const fields = inputFields(this.registry.def(this.component), action);
    if (!fields.length) return this.#dispatch(action, {});
    this.#pending = { action, fields, index: 0, input: {}, buffer: "", cursor: 0 };
    this.#note = "";
    return { output: this.render(), quit: false };
  }

  #move(delta: number): TuiKeyResult {
    const n = Object.keys(this.registry.def(this.component).actions).length;
    if (n) this.#selected = ((this.#selected + delta) % n + n) % n;
    return { output: this.render(), quit: false };
  }

  async #handleEvent(ev: TuiKeyEvent): Promise<TuiKeyResult> {
    const { name } = ev;
    if (name === "CtrlC" || name === "CtrlD") {
      this.#pending = null;
      return { output: `${this.render()}\nbye`, quit: true };
    }

    if (this.#pending) {
      const p = this.#pending;
      const done = (): TuiKeyResult => ({ output: this.render(), quit: false });
      if (name === "Escape") { this.#pending = null; this.#note = "cancelled"; return done(); }
      if (name === "Backspace") {
        if (p.cursor > 0) { p.buffer = p.buffer.slice(0, p.cursor - 1) + p.buffer.slice(p.cursor); p.cursor--; }
        return done();
      }
      if (name === "Delete") { p.buffer = p.buffer.slice(0, p.cursor) + p.buffer.slice(p.cursor + 1); return done(); }
      if (name === "ArrowLeft") { p.cursor = Math.max(0, p.cursor - 1); return done(); }
      if (name === "ArrowRight") { p.cursor = Math.min(p.buffer.length, p.cursor + 1); return done(); }
      if (name === "Home" || name === "CtrlA") { p.cursor = 0; return done(); }
      if (name === "End" || name === "CtrlE") { p.cursor = p.buffer.length; return done(); }
      if (name === "CtrlU") { p.buffer = p.buffer.slice(p.cursor); p.cursor = 0; return done(); }
      if (name === "CtrlK") { p.buffer = p.buffer.slice(0, p.cursor); return done(); }
      if (name === "Enter") {
        const [fname, f] = p.fields[p.index]!;
        try {
          if (p.buffer.trim() !== "") p.input[fname] = coerceString(f, p.buffer.trim(), fname);
          // empty: omit — shared schema validation applies default / reports required
        } catch (e) {
          const se = asSurfaceError(e);
          this.#pending = null; this.#note = `error: ${se.message}`;
          return { output: this.render(), quit: false,
                   dispatched: { component: this.component, action: p.action, state: this.registry.state(this.component), error: se.toJSON() } };
        }
        p.buffer = ""; p.cursor = 0; p.index++;
        if (p.index < p.fields.length) return done();
        this.#pending = null;
        return this.#dispatch(p.action, p.input);
      }
      if (ev.char !== undefined && !ev.ctrl && !ev.alt) {
        p.buffer = p.buffer.slice(0, p.cursor) + ev.char + p.buffer.slice(p.cursor);
        p.cursor += ev.char.length;
        return done();
      }
      return done(); // arrows up/down, Tab, F-keys...: no-op while editing
    }

    if (name === "q" || name === "Q" || name === "Escape")
      return { output: `${this.render()}\nbye`, quit: true };
    if (name === "ArrowDown" || name === "ArrowRight" || name === "Tab") return this.#move(1);
    if (name === "ArrowUp" || name === "ArrowLeft" || name === "ShiftTab") return this.#move(-1);
    if (name === "Home" || name === "PageUp") { this.#selected = 0; return { output: this.render(), quit: false }; }
    if (name === "End" || name === "PageDown") {
      this.#selected = Math.max(0, Object.keys(this.registry.def(this.component).actions).length - 1);
      return { output: this.render(), quit: false };
    }
    if (name === "Enter") {
      const action = this.selectedAction;
      if (!action) { this.#note = "no action selected"; return { output: this.render(), quit: false }; }
      return this.#start(action);
    }
    if (/^[1-9]$/.test(name)) {
      const action = Object.keys(this.registry.def(this.component).actions)[Number(name) - 1];
      if (!action) { this.#note = `no action [${name}]`; return { output: this.render(), quit: false }; }
      this.#selected = Number(name) - 1;
      return this.#start(action);
    }
    this.#note = `unknown key: ${JSON.stringify(ev.sequence)} (1-9 run an action, q quits)`;
    return { output: this.render(), quit: false };
  }

  /** One key: a char ("1", "q"), a named key ("ArrowDown", "Enter",
   *  "Escape", "CtrlC"), a raw sequence ("\x1b[B", "\x03"), a parsed
   *  TuiKeyEvent, or a short sequence processed in order. */
  async handleKey(key: string | TuiKeyEvent): Promise<TuiKeyResult> {
    let last: TuiKeyResult = { output: this.render(), quit: false };
    for (const ev of normalizeKey(key)) {
      last = await this.#handleEvent(ev);
      if (last.quit) break;
    }
    return last;
  }

  /** Feed a key sequence (chars and/or escape sequences; "\n" = Enter).
   *  Returns last result. */
  async sendKeys(keys: string): Promise<TuiKeyResult> {
    let last: TuiKeyResult = { output: this.render(), quit: false };
    for (const ev of parseTuiKeys(keys)) {
      last = await this.#handleEvent(ev);
      if (last.quit) break;
    }
    return last;
  }
}

export function createTuiSession(registry: Registry, component: string, options?: TuiSessionOptions): TuiSession {
  return new TuiSession(registry, component, options);
}
export function renderTuiV2(registry: Registry, component: string, options?: TuiSessionOptions): string {
  return new TuiSession(registry, component, options).render();
}

// --- raw-terminal runner ---------------------------------------------------

/** Structural subset of process.stdin (Node/Bun) — fake streams in tests. */
export interface TuiTerminalInput {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  setEncoding?(encoding: string): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  resume?(): unknown;
  pause?(): unknown;
}

/** Structural subset of process.stdout (Node/Bun) — fake streams in tests. */
export interface TuiTerminalOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(chunk: string): unknown;
  on?(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

export interface RunTuiOptions {
  input?: TuiTerminalInput;
  output?: TuiTerminalOutput;
  /** default: auto (on when input is a TTY with setRawMode); true forces, false disables */
  rawMode?: boolean;
  /** default: auto (on when output is a TTY); true forces, false disables */
  alternateScreen?: boolean;
  /** default: follows alternateScreen */
  hideCursor?: boolean;
  /** redraw in place (home + clear) per frame; default: output TTY or alternate screen */
  clearOnRender?: boolean;
  /** throw before touching anything unless input+output are TTYs */
  requireTty?: boolean;
  /** ms to wait for the rest of an escape sequence before a lone Esc
   *  counts as Escape (default 30; 0 = only flush on next input/EOF) */
  escapeTimeoutMs?: number;
  /** pause input on exit so the process can end (default true) */
  pauseOnExit?: boolean;
  /** SIGINT/SIGTERM restore+exit; default true only for process.stdin */
  handleSignals?: boolean;
  signal?: AbortSignal;
  onKey?: (event: TuiKeyEvent, result: TuiKeyResult) => void;
  onResize?: (columns: number | undefined, rows: number | undefined) => void;
}

export interface RunTuiResult {
  quit: boolean;
  reason: "quit" | "ctrl-c" | "eof" | "aborted" | "signal";
  keys: number;
  dispatched: number;
  last?: TuiKeyResult;
}

const ALT_ENTER = "\x1b[?1049h", ALT_EXIT = "\x1b[?1049l";
const CURSOR_HIDE = "\x1b[?25l", CURSOR_SHOW = "\x1b[?25h";

/** Drive an existing session from a terminal until quit/EOF/abort.
 *  Restores raw mode, cursor and alternate screen on every exit path;
 *  rethrows input/render/write errors after restoring. */
export async function runTuiSession(session: TuiSession, options: RunTuiOptions = {}): Promise<RunTuiResult> {
  const proc = (globalThis as any).process;
  const input: TuiTerminalInput | undefined = options.input ?? proc?.stdin;
  const output: TuiTerminalOutput | undefined = options.output ?? proc?.stdout;
  if (!input || !output) throw new Error("runTuiV2: no terminal streams (pass input/output)");
  if (options.requireTty && !(input.isTTY && output.isTTY))
    throw new Error("runTuiV2: input/output is not a TTY (requireTty)");
  const escapeTimeoutMs = options.escapeTimeoutMs ?? 30;
  if (!(escapeTimeoutMs >= 0)) throw new Error("runTuiV2: escapeTimeoutMs must be >= 0");
  if (options.signal?.aborted)
    return { quit: false, reason: "aborted", keys: 0, dispatched: 0 };

  const raw = options.rawMode ?? !!(input.isTTY && input.setRawMode);
  if (raw && !input.setRawMode) throw new Error("runTuiV2: rawMode requested but input has no setRawMode");
  const alt = options.alternateScreen ?? !!output.isTTY;
  const hideCursor = options.hideCursor ?? alt;
  const clear = options.clearOnRender ?? (!!output.isTTY || alt);
  const priorRaw = !!input.isRaw;

  let keys = 0, dispatched = 0, last: TuiKeyResult | undefined;
  let settled = false, cleaned = false, entered = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const parser = new TuiKeyParser();
  let queue: Promise<void> = Promise.resolve();
  let resolveDone!: (r: RunTuiResult) => void;
  let rejectDone!: (e: unknown) => void;
  const done = new Promise<RunTuiResult>((res, rej) => { resolveDone = res; rejectDone = rej; });

  const off = (stream: any, event: string, fn: (...args: any[]) => void) => {
    if (stream?.off) stream.off(event, fn);
    else if (stream?.removeListener) stream.removeListener(event, fn);
  };

  function cleanup(): void {
    if (cleaned) return;
    cleaned = true;
    if (timer) { clearTimeout(timer); timer = undefined; }
    off(input, "data", onData); off(input, "end", onEnd);
    off(input, "close", onEnd); off(input, "error", onError);
    off(output, "resize", onResize);
    if (options.signal) options.signal.removeEventListener("abort", onAbort);
    if (signalHandlers && proc?.off) for (const [sig, fn] of signalHandlers) proc.off(sig, fn);
    let firstError: unknown;
    if (entered) {
      try { output!.write((hideCursor ? CURSOR_SHOW : "") + (alt ? ALT_EXIT : "")); }
      catch (e) { firstError ??= e; }
    }
    if (raw) {
      try { input!.setRawMode!(priorRaw); } catch (e) { firstError ??= e; }
    }
    if (options.pauseOnExit ?? true) {
      try { input!.pause?.(); } catch (e) { firstError ??= e; }
    }
    if (firstError) throw firstError;
  }

  function finish(reason: RunTuiResult["reason"], quit: boolean): void {
    if (settled) return;
    settled = true;
    try {
      cleanup();
      // final frame was inside the alternate screen: leave a trace outside it
      if (alt && entered && quit) output!.write("bye\n");
    } catch (e) { rejectDone(e); return; }
    resolveDone({ quit, reason, keys, dispatched, last });
  }
  function fail(e: unknown): void {
    if (settled) return;
    settled = true;
    try { cleanup(); } catch { /* original error wins */ }
    rejectDone(e);
  }

  function draw(outputText: string): void {
    const frame = outputText.replace(/\n/g, "\r\n");
    output!.write((clear ? "\x1b[H\x1b[2J" : "") + frame + "\r\n");
  }

  async function processEvents(events: TuiKeyEvent[]): Promise<void> {
    for (const ev of events) {
      if (settled) return;
      const result = await session.handleKey(ev);
      keys++;
      if (result.dispatched) dispatched++;
      last = result;
      options.onKey?.(ev, result);
      if (settled) return; // aborted/signalled mid-dispatch: terminal already restored
      draw(result.output);
      if (result.quit) { finish(ev.name === "CtrlC" ? "ctrl-c" : "quit", true); return; }
    }
  }
  function enqueue(events: TuiKeyEvent[]): void {
    if (!events.length || settled) return;
    queue = queue.then(() => processEvents(events)).catch(fail);
  }
  function armEscapeTimer(): void {
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (!parser.hasPending || escapeTimeoutMs === 0 || settled) return;
    timer = setTimeout(() => { timer = undefined; enqueue(parser.flush()); }, escapeTimeoutMs);
    (timer as any)?.unref?.();
  }

  function onData(chunk: string | Uint8Array): void {
    if (timer) { clearTimeout(timer); timer = undefined; }
    enqueue(parser.push(chunk));
    armEscapeTimer();
  }
  function onEnd(): void {
    if (timer) { clearTimeout(timer); timer = undefined; }
    const rest = parser.flush();
    queue = queue.then(async () => {
      await processEvents(rest);
      finish("eof", false);
    }).catch(fail);
  }
  function onError(e: unknown): void { fail(e); }
  function onResize(): void {
    if (settled) return;
    session.resize(output!.columns, output!.rows);
    options.onResize?.(output!.columns, output!.rows);
    queue = queue.then(() => { if (!settled) draw(session.render()); }).catch(fail);
  }
  function onAbort(): void { finish("aborted", false); }

  const handleSignals = options.handleSignals ?? (!options.input && !!proc?.on);
  const signalHandlers: [string, () => void][] | null = handleSignals && proc?.on
    ? [["SIGINT", () => finish("ctrl-c", true)], ["SIGTERM", () => finish("signal", true)]]
    : null;

  try {
    if (raw) input.setRawMode!(true);
    entered = true; // from here cleanup must undo cursor/alt even if the write fails partway
    if (alt || hideCursor) output.write((alt ? ALT_ENTER : "") + (hideCursor ? CURSOR_HIDE : ""));
    if (output.columns !== undefined || output.rows !== undefined)
      session.resize(output.columns ?? session.width, output.rows ?? session.height);
    input.on("data", onData); input.on("end", onEnd);
    input.on("close", onEnd); input.on("error", onError);
    output.on?.("resize", onResize);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (signalHandlers) for (const [sig, fn] of signalHandlers) proc.on(sig, fn);
    input.resume?.();
    draw(session.render());
  } catch (e) {
    fail(e);
  }
  return done;
}

/** Run a component's TUI on the terminal (see runTuiSession). */
export async function runTuiV2(registry: Registry, component: string, options: RunTuiOptions = {}): Promise<RunTuiResult> {
  return runTuiSession(createTuiSession(registry, component), options);
}

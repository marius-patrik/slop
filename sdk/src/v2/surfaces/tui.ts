// TUI mode of the v2 registry: boxed text view + numbered actions.
// Keys: 1-9 select an action, then each input field is prompted in
// schema order (type value, Enter commits, empty = default, Esc
// cancels, Backspace edits). Actions with no fields dispatch at once.
// q/Esc quits when not editing. Dispatch goes through the registry, so
// validation/errors/state are identical to CLI/MCP/API; a failed action
// shows the shared error and leaves state untouched.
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

export class TuiSession {
  #pending: { action: string; fields: [string, Schema<unknown>][]; index: number; input: Record<string, unknown>; buffer: string } | null = null;
  #note = "";

  constructor(private registry: Registry, private component: string) {
    registry.def(component); // fail fast on unknown component, shared message
  }

  render(): string {
    const def = this.registry.def(this.component);
    const inst = this.registry.instance(this.component);
    const lines: string[] = [def.name];
    if (def.description) lines.push(def.description);
    lines.push("", ...renderText(inst.view()).split("\n").filter(Boolean));
    lines.push("", `state: ${JSON.stringify(inst.state)}`);
    if (this.#note) lines.push("", this.#note);
    if (this.#pending) {
      const [fname, f] = this.#pending.fields[this.#pending.index]!;
      lines.push("", `${this.#pending.action} ${fieldUsage(fname, f)}`);
      lines.push(`> ${this.#pending.buffer}`);
      lines.push("type value, Enter commits (empty = default), Esc cancels");
    } else {
      lines.push("");
      Object.entries(def.actions).forEach(([name, a], i) => {
        const fields = inputFields(def, name).map(([n, f]) => fieldUsage(n, f)).join(" ");
        lines.push(`[${i + 1}] ${name}${fields ? ` ${fields}` : ""}${a.description ? ` - ${a.description}` : ""}`);
      });
      lines.push("", "press 1-9 to run an action, q to quit");
    }
    const width = Math.max(...lines.map((l) => [...l].length), 0);
    return [`┌${"─".repeat(width + 2)}┐`,
            ...lines.map((l) => `│ ${l.padEnd(width)} │`),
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

  async handleKey(key: string): Promise<TuiKeyResult> {
    if (this.#pending) {
      const p = this.#pending;
      if (key === "\x1b") { this.#pending = null; this.#note = "cancelled"; return { output: this.render(), quit: false }; }
      if (key === "\x7f" || key === "\b") { p.buffer = p.buffer.slice(0, -1); return { output: this.render(), quit: false }; }
      if (key === "\r" || key === "\n" || key === "Enter") {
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
        p.buffer = ""; p.index++;
        if (p.index < p.fields.length) return { output: this.render(), quit: false };
        this.#pending = null;
        return this.#dispatch(p.action, p.input);
      }
      if (key.length === 1 && key >= " ") { p.buffer += key; return { output: this.render(), quit: false }; }
      return { output: this.render(), quit: false };
    }

    const k = key.trim();
    if (k === "q" || k === "Q" || key === "\x1b")
      return { output: `${this.render()}\nbye`, quit: true };
    if (/^[1-9]$/.test(k)) {
      const def = this.registry.def(this.component);
      const action = Object.keys(def.actions)[Number(k) - 1];
      if (!action) { this.#note = `no action [${k}]`; return { output: this.render(), quit: false }; }
      const fields = inputFields(def, action);
      if (!fields.length) return this.#dispatch(action, {});
      this.#pending = { action, fields, index: 0, input: {}, buffer: "" };
      this.#note = "";
      return { output: this.render(), quit: false };
    }
    this.#note = `unknown key: ${JSON.stringify(key)} (1-9 run an action, q quits)`;
    return { output: this.render(), quit: false };
  }

  /** Feed a key sequence (each char a key; "\n" = Enter). Returns last result. */
  async sendKeys(keys: string): Promise<TuiKeyResult> {
    let last: TuiKeyResult = { output: this.render(), quit: false };
    for (const key of keys) {
      last = await this.handleKey(key);
      if (last.quit) break;
    }
    return last;
  }
}

export function createTuiSession(registry: Registry, component: string): TuiSession {
  return new TuiSession(registry, component);
}
export function renderTuiV2(registry: Registry, component: string): string {
  return new TuiSession(registry, component).render();
}

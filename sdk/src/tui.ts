// tui.ts — boxed text UI for a slop SDK component instance.
// Zero deps; type-only imports from define.ts (parallel track), the rest
// is structural. Rendering is pure string building so any host (CLI,
// SSH, tests) can drive it; runTuiKey is the one-key-at-a-time reducer.

import type { VNode } from "./define.ts";
import type { ActionLike, InstanceLike } from "./gui.ts";

export type { InstanceLike };

const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "div", "footer", "h1", "h2",
  "h3", "h4", "h5", "h6", "header", "li", "main", "nav", "ol", "p",
  "section", "table", "tr", "ul",
]);

/** Plain-text projection of a VNode tree; block elements break lines. */
export function textOfVNode(node: VNode | string): string {
  if (typeof node === "string") return node;
  const tag = String(node.tag);
  if (tag === "br") return "\n";
  if (tag === "button") {
    const action = (node.props as any)?.["data-action"];
    const label = (node.children ?? []).map(textOfVNode).join("");
    return action ? `[${label || action}]` : `[${label}]`;
  }
  const inner = (node.children ?? []).map(textOfVNode).join("");
  return BLOCK_TAGS.has(tag) ? `\n${inner}\n` : inner;
}

function viewLines(instance: InstanceLike): string[] {
  return textOfVNode(instance.view())
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);
}

function actionsOf(instance: InstanceLike): [string, ActionLike][] {
  return Object.entries(((instance.def as any)?.actions ?? {}) as Record<string, ActionLike>);
}

function paramSummary(action: ActionLike): string {
  const entries = Object.entries(action.params ?? {});
  if (!entries.length) return "";
  const parts = entries.map(([name, param]) =>
    param.default !== undefined ? `${name}=${String(param.default)}` : name,
  );
  return ` (${parts.join(", ")})`;
}

/** Boxed text UI: component name, view text, numbered action list. */
export function renderTui(instance: InstanceLike): string {
  const name = String((instance.def as any)?.name ?? "component");
  const description = (instance.def as any)?.description as string | undefined;
  const lines: string[] = [name];
  if (description) lines.push(description);
  lines.push("");
  lines.push(...viewLines(instance));
  lines.push("");
  lines.push(`state: ${JSON.stringify(instance.snapshot() ?? instance.state ?? null)}`);
  const actions = actionsOf(instance);
  if (actions.length) {
    lines.push("");
    actions.forEach(([actionName, action], i) => {
      const desc = action.description ? ` — ${action.description}` : "";
      lines.push(`[${i + 1}] ${actionName}${paramSummary(action)}${desc}`);
    });
  }
  lines.push("");
  lines.push(actions.length ? "press 1-9 to run an action, q to quit" : "press q to quit");

  const width = Math.max(...lines.map((l) => [...l].length), 0);
  const top = `┌${"─".repeat(width + 2)}┐`;
  const bottom = `└${"─".repeat(width + 2)}┘`;
  const body = lines.map((l) => `│ ${l.padEnd(width)} │`);
  return [top, ...body, bottom].join("\n");
}

function defaultsFor(action: ActionLike): Record<string, any> {
  const params: Record<string, any> = {};
  for (const [name, param] of Object.entries(action.params ?? {})) {
    if (param.default !== undefined) params[name] = param.default;
  }
  return params;
}

/**
 * Handle one keypress. Digit keys dispatch the numbered action with its
 * param defaults (required params without defaults are simply absent —
 * the action/runtime decides). `q` (or Escape) quits. Anything else is
 * reported as a note above a fresh render; state is untouched.
 */
export async function runTuiKey(
  instance: InstanceLike,
  key: string,
): Promise<{ output: string; quit: boolean }> {
  const k = key.trim();
  if (k === "q" || k === "Q" || k === "\x1b") {
    return { output: `${renderTui(instance)}\nbye`, quit: true };
  }
  if (/^[1-9]$/.test(k)) {
    const actions = actionsOf(instance);
    const entry = actions[Number(k) - 1];
    if (!entry) {
      return { output: `no action [${k}]\n${renderTui(instance)}`, quit: false };
    }
    const [name, action] = entry;
    await instance.dispatch(name, defaultsFor(action));
    return { output: `> ${name}\n${renderTui(instance)}`, quit: false };
  }
  return {
    output: `unknown key: ${JSON.stringify(key)} (1-9 run an action, q quits)\n${renderTui(instance)}`,
    quit: false,
  };
}

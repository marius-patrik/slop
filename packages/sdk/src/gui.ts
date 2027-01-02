// gui.ts — standalone HTML rendering for a slop SDK component instance.
// Zero deps. `define.ts` is owned by a parallel track; only type imports
// (erased at runtime) cross that boundary, everything else is structural.

import type { ComponentDef, ParamDef, VNode } from "./define.ts";

/** Structural view of an action definition (see ComponentDef in define.ts). */
export interface ActionLike {
  description?: string;
  params?: Record<string, ParamDef>;
  run: (ctx: { state: any; params: Record<string, any> }) => unknown;
}

/** Structural view of a live instance (runtime.ts owns the real class). */
export interface InstanceLike {
  def: ComponentDef;
  props: Record<string, any>;
  params: Record<string, any>;
  state: any;
  dispatch: (action: string, params?: Record<string, any>) => unknown;
  view: () => VNode;
  snapshot: () => unknown;
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function escapeAttr(text: string): string {
  return escapeHtml(text).replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function styleToCss(style: unknown): string | null {
  if (typeof style === "string") return style;
  if (style && typeof style === "object") {
    const parts = Object.entries(style as Record<string, unknown>)
      .filter(([, v]) => v != null)
      .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${String(v)}`);
    return parts.length ? parts.join(";") : null;
  }
  return null;
}

/**
 * VNode -> HTML string. Text and attribute values are escaped.
 * `on*` props are dropped: string handlers would be inline JS (unsafe,
 * and the action system below is the supported interaction path).
 */
export function vnodeToHtml(node: VNode | string): string {
  if (typeof node === "string") return escapeHtml(node);
  const tag = String(node.tag);
  const props = (node.props ?? {}) as Record<string, unknown>;
  let attrs = "";
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (/^on/i.test(key)) continue;
    if (key === "style") {
      const css = styleToCss(value);
      if (css) attrs += ` style="${escapeAttr(css)}"`;
      continue;
    }
    if (value === true) {
      attrs += ` ${key}`;
      continue;
    }
    attrs += ` ${key}="${escapeAttr(String(value))}"`;
  }
  if (VOID_TAGS.has(tag)) return `<${tag}${attrs}>`;
  const children = (node.children ?? []).map((c) => vnodeToHtml(c)).join("");
  return `<${tag}${attrs}>${children}</${tag}>`;
}

function actionsOf(instance: InstanceLike): Record<string, ActionLike> {
  return ((instance.def as any)?.actions ?? {}) as Record<string, ActionLike>;
}

/** Only accept plain hex / rgb() / named colors into CSS vars (no injection). */
function safeColor(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(v)) return v;
  if (/^rgba?\([\d\s.,%]+\)$/.test(v)) return v;
  if (/^[a-zA-Z]+$/.test(v)) return v;
  return fallback;
}

function inputTypeFor(param: ParamDef): string {
  switch (param.type) {
    case "integer":
    case "int":
    case "number":
    case "float":
      return "number";
    case "boolean":
    case "bool":
      return "checkbox";
    default:
      return "text";
  }
}

/** Canonical per-action param defaults, shared by GUI/TUI/React so the
 * surfaces cannot drift: declared defaults, except an `amount` param
 * defaults to the component's `step` param when one is set (Counter:
 * step is the amount one increment/decrement moves; it also prefills
 * a required amount). Explicit caller params always override. */
export function actionDefaults(
  instance: InstanceLike,
  action: ActionLike,
): Record<string, any> {
  const params: Record<string, any> = {};
  for (const [name, param] of Object.entries(action.params ?? {})) {
    if (name === "amount" && typeof instance.params?.step === "number") {
      params[name] = instance.params.step;
    } else if (param.default !== undefined) {
      params[name] = param.default;
    }
  }
  return params;
}

function paramInput(
  instance: InstanceLike,
  actionName: string,
  paramName: string,
  param: ParamDef,
): string {
  const type = inputTypeFor(param);
  const def = actionDefaults(instance, instance.def.actions[actionName] as ActionLike)[paramName];
  const id = `param-${actionName}-${paramName}`;
  let attrs = `id="${escapeAttr(id)}" type="${type}" data-param="${escapeAttr(paramName)}" data-param-type="${escapeAttr(param.type)}"`;
  if (type === "number") {
    if (param.min !== undefined) attrs += ` min="${escapeAttr(String(param.min))}"`;
    if (param.max !== undefined) attrs += ` max="${escapeAttr(String(param.max))}"`;
    attrs += ` step="${param.type === "integer" || param.type === "int" ? "1" : "any"}"`;
    if (def !== undefined) attrs += ` value="${escapeAttr(String(def))}"`;
  } else if (type === "checkbox") {
    if (def === true) attrs += " checked";
  } else if (def !== undefined) {
    attrs += ` value="${escapeAttr(String(def))}"`;
  }
  const label = param.description ? `${paramName} — ${param.description}` : paramName;
  return `<label for="${escapeAttr(id)}">${escapeHtml(label)} <input ${attrs}></label>`;
}

function actionPanel(instance: InstanceLike): string {
  const actions = actionsOf(instance);
  const names = Object.keys(actions);
  if (!names.length) return "";
  const blocks = names.map((name) => {
    const action = actions[name]!;
    const inputs = Object.entries(action.params ?? {})
      .map(([paramName, param]) => paramInput(instance, name, paramName, param))
      .join("");
    const desc = action.description
      ? `<span class="action-desc">${escapeHtml(action.description)}</span>`
      : "";
    return `<div class="action" data-action-form="${escapeAttr(name)}">${inputs}<button type="button" data-action="${escapeAttr(name)}">${escapeHtml(name)}</button>${desc}</div>`;
  });
  return `<section class="actions"><h2>Actions</h2>${blocks.join("")}</section>`;
}

// Inline client script: any [data-action] button (from the view or the
// action panel) POSTs its params to /actions/:name, then refreshes the
// state text (and #app, if the server returns fresh HTML). Falls back to
// a full reload when the response carries no JSON state.
const CLIENT_SCRIPT = `
document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const name = button.getAttribute("data-action");
  const form = document.querySelector('[data-action-form="' + CSS.escape(name) + '"]');
  const params = {};
  if (form) {
    for (const input of form.querySelectorAll("[data-param]")) {
      const key = input.getAttribute("data-param");
      const type = input.getAttribute("data-param-type");
      if (input.type === "checkbox") params[key] = input.checked;
      else if (input.value === "") continue;
      else if (type === "integer" || type === "int") params[key] = parseInt(input.value, 10);
      else if (type === "number" || type === "float") params[key] = parseFloat(input.value);
      else params[key] = input.value;
    }
  }
  const stateEl = document.getElementById("state");
  try {
    const res = await fetch("/actions/" + encodeURIComponent(name), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ params }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.error) || ("HTTP " + res.status));
    if (data && typeof data.html === "string") {
      document.getElementById("app").innerHTML = data.html;
    }
    if (data && ("state" in data || "snapshot" in data)) {
      stateEl.textContent = JSON.stringify(data.state ?? data.snapshot, null, 2);
    } else if (!data || typeof data.html !== "string") {
      location.reload();
    }
  } catch (err) {
    stateEl.textContent = "error: " + err.message;
  }
});
`.trim();

/**
 * Full standalone HTML page for an instance: rendered view, action panel
 * with typed param inputs, state snapshot, inline dispatch script.
 * OLED dark by default (#000 bg, neutral grays, no purple); adjustable
 * via instance params `bg` / `fg` / `accent` -> CSS vars.
 */
export function renderHtml(instance: InstanceLike): string {
  const name = String((instance.def as any)?.name ?? "component");
  const description = (instance.def as any)?.description as string | undefined;
  const bg = safeColor(instance.params?.bg, "#000");
  const fg = safeColor(instance.params?.fg, "#e5e5e5");
  const accent = safeColor(instance.params?.accent, "#a3a3a3");
  const viewHtml = vnodeToHtml(instance.view());
  const stateText = JSON.stringify(instance.snapshot() ?? instance.state ?? null, null, 2);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(name)}</title>
<style>
:root { --bg: ${bg}; --fg: ${fg}; --accent: ${accent}; --surface: #111; --border: #2a2a2a; --muted: #8a8a8a; }
* { box-sizing: border-box; }
body { margin: 0; padding: 1rem; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; }
h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
h2 { font-size: 1rem; margin: 1rem 0 .5rem; color: var(--muted); }
.description { color: var(--muted); margin: 0 0 1rem; }
#app { border: 1px solid var(--border); border-radius: 8px; padding: 1rem; background: var(--surface); }
button { background: #1a1a1a; color: var(--fg); border: 1px solid var(--border); border-radius: 6px; padding: .35rem .8rem; cursor: pointer; }
button:hover { border-color: var(--accent); color: var(--accent); }
.action { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin: .4rem 0; }
.action-desc { color: var(--muted); font-size: .85rem; }
label { color: var(--muted); font-size: .85rem; display: inline-flex; gap: .35rem; align-items: center; }
input { background: #000; color: var(--fg); border: 1px solid var(--border); border-radius: 6px; padding: .3rem .5rem; }
#state { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: .75rem 1rem; overflow: auto; font-size: .85rem; }
output { font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<h1>${escapeHtml(name)}</h1>
${description ? `<p class="description">${escapeHtml(description)}</p>` : ""}
<main id="app">${viewHtml}</main>
${actionPanel(instance)}
<h2>State</h2>
<pre id="state">${escapeHtml(stateText)}</pre>
<script>
${CLIENT_SCRIPT}
</script>
</body>
</html>
`;
}

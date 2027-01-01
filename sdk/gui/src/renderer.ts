// ViewNode IR -> real React element projection.
//
// The v2 view declares a renderer-neutral ViewNode IR tree
// (sdk/src/v2/view-ir.ts; no JSX runtime). This is the React
// projection of that tree: same tree the HTML/text projections consume,
// turned into React elements with live event handlers intact, so a
// button's onClick still closes over instance.dispatch.
import { createElement, Fragment, type CSSProperties, type ReactElement, type ReactNode } from "react";
import type { ViewNode } from "../../src/v2/view-ir.ts";

/** Parse a style string ("--accent:#a3a3a3;color:red") into a React style object. */
export function parseStyle(style: string): CSSProperties {
  const out: Record<string, string> = {};
  for (const decl of style.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const rawKey = decl.slice(0, i).trim();
    const value = decl.slice(i + 1).trim();
    if (!rawKey || !value) continue;
    // CSS custom properties keep their name; others camelCase for React.
    const key = rawKey.startsWith("--")
      ? rawKey
      : rawKey.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    out[key] = value;
  }
  return out as CSSProperties;
}

const TAG = /^[a-z][a-z0-9-]*$/;

/** Convert ViewNode props to React props. Event handlers pass through as
 *  functions; string handlers and javascript: URLs are dropped, never
 *  silently turned into live code. */
export function reactProps(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (k === "children" || k === "key") continue;
    if (k === "class") { out.className = v; continue; }
    if (k === "for") { out.htmlFor = v; continue; }
    if (k === "style" && typeof v === "string") { out.style = parseStyle(v); continue; }
    if (/^on[A-Z]/.test(k)) {
      if (typeof v === "function") out[k] = v;
      continue; // string handler: dropped (fail-closed, not eval'd)
    }
    if ((k === "href" || k === "src") && typeof v === "string" && /^\s*javascript:/i.test(v)) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || (k === "style" && v && typeof v === "object")) {
      out[k] = v;
    }
    // other object/function props are not DOM props: dropped, not leaked
  }
  return out;
}

export function vnodeToReact(node: ViewNode | string, key?: string | number): ReactNode {
  if (typeof node === "string") return node;
  const children = node.children.map((c, i) => vnodeToReact(c, i));
  if (!node.tag) return createElement(Fragment, { key }, ...children);
  if (!TAG.test(node.tag)) throw new Error(`vnodeToReact: invalid tag ${JSON.stringify(node.tag)}`);
  return createElement(node.tag, { ...reactProps(node.props), key }, ...children) as ReactElement;
}

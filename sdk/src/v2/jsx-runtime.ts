// Real JSX runtime for slop views. Author with actual TSX:
//   /** @jsxImportSource ../../src/v2 */
//   <section class="counter"><h2>{label}</h2><button onClick={...}>+</button></section>
// Bun/TS compile that to jsx() calls here. The tree is renderer-neutral:
// HTML (GUI), TUI, and React are three renderers of the same VNode —
// unlike v1, where "Counter.tsx" contained h() calls and React was a
// fake createElement-shaped adapter with no real React anywhere.
//
// Composition is real: a function component is just a tag that returns
// a VNode, resolved at jsx() time. Event props stay functions (GUI/React
// bind them; TUI maps keys to the same dispatch; HTML SSR drops them and
// uses data-action). No stringly-typed on* handlers.

export interface VNode {
  tag: string;
  props: Record<string, unknown>;
  children: (VNode | string)[];
}

export type Child = VNode | string | number | boolean | null | undefined | Child[];
export type FC<P = Record<string, unknown>> = (props: P & { children?: Child }) => VNode;

function flatten(children: Child[], out: (VNode | string)[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === true || c === false) continue;
    if (Array.isArray(c)) flatten(c, out);
    else if (typeof c === "number") out.push(String(c));
    else out.push(c);
  }
}

export function jsx(
  tag: string | FC<any>,
  props: Record<string, unknown> | null,
  _key?: unknown,
): VNode {
  const { children, ...rest } = props ?? {};
  const flat: (VNode | string)[] = [];
  flatten(children === undefined ? [] : [children as Child], flat);
  if (typeof tag === "function") return tag({ ...rest, children: flat });
  return { tag, props: rest, children: flat };
}
export const jsxs = jsx;
export const Fragment: FC = ({ children }) => ({ tag: "", props: {}, children: (children as (VNode|string)[]) ?? [] });

// Typed intrinsic elements for TSX authoring (subset; extend as needed).
declare global {
  namespace JSX {
    type Element = VNode;
    interface IntrinsicElements {
      [tag: string]: Record<string, unknown> & {
        class?: string; id?: string; style?: string;
        onClick?: () => void; children?: Child;
      };
    }
  }
}

// --- renderers ---------------------------------------------------------------

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function renderHtml(node: VNode | string): string {
  if (typeof node === "string") return esc(node);
  const inner = node.children.map(renderHtml).join("");
  if (!node.tag) return inner;
  const attrs = Object.entries(node.props)
    .filter(([, v]) => typeof v === "string" || typeof v === "number" || v === true)
    .map(([k, v]) => (v === true ? ` ${k}` : ` ${k}="${esc(String(v))}"`))
    .join("");
  return `<${node.tag}${attrs}>${inner}</${node.tag}>`;
}

export function renderText(node: VNode | string, indent = 0): string {
  if (typeof node === "string") return node;
  const kids = node.children.map((c) => renderText(c, indent + 1)).filter(Boolean);
  if (!node.tag) return kids.join("\n");
  const label = node.props["data-action"] ? `[${node.props["data-action"]}] ` : "";
  return `${"  ".repeat(indent)}${label}${kids.join(" ")}`.trimEnd();
}

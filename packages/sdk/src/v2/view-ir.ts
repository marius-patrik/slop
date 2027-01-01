// View IR for slop SDK v2. No JSX runtime (Patrik 2027-01-01):
// components compile to Rust/surfaces via IR, never interpreted on a
// JS JSX runtime. A view is declared as plain data with el(); the
// declaration is the IR. Surfaces project the IR (HTML/text/React),
// codegen/convert compile it — nothing executes JSX at runtime.

export interface ViewNode {
  tag: string;
  props: Record<string, unknown>;
  children: (ViewNode | string)[];
}

export type Child = ViewNode | string | number | boolean | null | undefined | Child[];
export type ViewFn<P = Record<string, unknown>> = (props: P & { children?: Child }) => ViewNode;

function flatten(children: Child[], out: (ViewNode | string)[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === true || c === false) continue;
    if (Array.isArray(c)) flatten(c, out);
    else if (typeof c === "number") out.push(String(c));
    else out.push(c);
  }
}

/** Declare a view node as data. Function tags compose declarations. */
export function el(
  tag: string | ViewFn<any>,
  props: Record<string, unknown> | null,
  ...children: Child[]
): ViewNode {
  const flat: (ViewNode | string)[] = [];
  flatten(children, flat);
  if (typeof tag === "function") return tag({ ...(props ?? {}), children: flat });
  return { tag, props: props ?? {}, children: flat };
}

export const fragment = (...children: Child[]): ViewNode => el("", null, ...children);

/** Serializable IR: function props (event handlers) are dropped,
 *  data-action names survive — the form codegen/convert consume. */
export function viewToIr(node: ViewNode | string): unknown {
  if (typeof node === "string") return node;
  const props: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node.props))
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") props[k] = v;
  return { tag: node.tag, props, children: node.children.map(viewToIr) };
}

// --- IR projections (surface emission, not a JSX runtime) -------------------

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function projectHtml(node: ViewNode | string): string {
  if (typeof node === "string") return esc(node);
  const inner = node.children.map(projectHtml).join("");
  if (!node.tag) return inner;
  const attrs = Object.entries(node.props)
    .filter(([, v]) => typeof v === "string" || typeof v === "number" || v === true)
    .map(([k, v]) => (v === true ? ` ${k}` : ` ${k}="${esc(String(v))}"`))
    .join("");
  return `<${node.tag}${attrs}>${inner}</${node.tag}>`;
}

export function projectText(node: ViewNode | string, indent = 0): string {
  if (typeof node === "string") return node;
  const kids = node.children.map((c) => projectText(c, indent + 1)).filter(Boolean);
  if (!node.tag) return kids.join("\n");
  const label = node.props["data-action"] ? `[${node.props["data-action"]}] ` : "";
  return `${"  ".repeat(indent)}${label}${kids.join(" ")}`.trimEnd();
}

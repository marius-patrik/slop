// Template IR — shared node tree for template / component formats.
// Every template preset lifts to Decl{kind:"template", nodes} and emits
// from it, so template->template is lift+emit through this tree, never
// N^2 converters. Literal text is verbatim; embedded expressions lift to
// the code IR (Expr). Type-only import of Decl/Expr from ir.ts; ir.ts
// imports TplNode type-only from here — no runtime cycle either way.
//
// Canonical expression conventions (see src/langs/templates.ts):
//   ternary      call to name "$ternary" with args [cond, then, else]
//   elvis a ?: b call to name "$elvis" with args [a, b]
//   test         binary op "is:<test>" / "is-not:<test>" (jinja/twig tests)
//   contains/in  binary op "contains" / "in"; range binary op ".."
//   concat       binary op "~" (jinja/twig) regardless of source spelling
//   slice        index with binary op ":" (x[1:2])
//   loop meta    member of name "loop": loop.index/index0/first/last/length/key
//   context      name "this" (handlebars/mustache "."); "@index" etc. kept
//                as names; "../x" parent-context paths kept as one name.
// Escaping is explicit on every output node: `escaped` says whether the
// source form HTML-escapes. Emitters that cannot express the requested
// escaping refuse T2 (or bridge T1 where a config note is the honest
// answer) — never silently flip it.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewParam as Param} from "./ir";

export type TplFilter = { name: string; args: Expr[] };

export type TplNode =
  | { kind: "text"; text: string }
  | { kind: "output"; expr: Expr; escaped: boolean; filters?: TplFilter[] }
  | { kind: "if"; branches: { cond: Expr; body: TplNode[] }[]; else?: TplNode[] }
  | { kind: "for"; name?: string; keyName?: string; iter: Expr;
      body: TplNode[]; else?: TplNode[] } // else = empty-collection branch
  | { kind: "while"; cond: Expr; body: TplNode[] }
  | { kind: "section"; path: Expr; inverted?: boolean; body: TplNode[] }
  // mustache/handlebars context section: iterate-or-truthy, body names are
  // context-relative. Kept distinct from "for" — the semantics differ.
  | { kind: "set"; name: string; expr?: Expr; body?: TplNode[];
      // code-embed lowering: true = reassignment of an existing binding
      // (host-code emitters must not redeclare: const/var), absent = declare
      assign?: boolean } // assign/capture
  | { kind: "include"; path: string; args?: Record<string, Expr> }
  | { kind: "extends"; path: string }
  | { kind: "block"; name: string; body: TplNode[] } // inheritance block/section
  | { kind: "yield"; name: string }
  | { kind: "macro"; name: string; params: Param[]; body: TplNode[] }
  // macro-library import: {% import 'm' as ns %} (alias) or
  // {% from 'm' import foo as bar %} (names). Emitters without a macro
  // namespace refuse T2 (templates.ts gates them to raw/import).
  | { kind: "import"; path: string; alias?: string;
      names?: { name: string; alias?: string }[];
      withContext?: boolean }
  | { kind: "break" } | { kind: "continue" } // loop control; gated T2 where unsupported
  | { kind: "fragment"; body: TplNode[] } // transparent grouping
  | { kind: "comment"; text: string }
  | { kind: "raw"; lang: string; source: string }; // verbatim; T2 cross-format

/** Marker native decl shipped next to every template decl (see templateDecls). */
export const TEMPLATE_MARKER_LANG = "template";

/**
 * Decls for a lifted template: the template decl plus a native marker.
 * Why the marker: code/markup emitters switch on Decl.kind with no
 * default, so a bare template decl would be silently dropped by e.g.
 * Python. The marker makes every non-template emitter report T2
 * (native/template) instead — template -> code is refused, never
 * silent — while template emitters recognise and skip it. Mirrors
 * docDecls() in doc-ir.ts. Source text is a deterministic function of
 * the nodes so lift->emit->lift IR hashes stay stable.
 */
export function templateDecls(nodes: TplNode[]): Decl[] {
  return [
    { kind: "template", nodes },
    { kind: "native", lang: TEMPLATE_MARKER_LANG,
      source: `template (${nodes.length} node${nodes.length === 1 ? "" : "s"}); emit via a template preset` },
  ];
}

export function isTemplateMarker(d: Decl): boolean {
  return d.kind === "native" && d.lang === TEMPLATE_MARKER_LANG;
}

/** Merge adjacent text nodes, drop empties. Whitespace is NOT touched:
 *  in a template, literal whitespace is output. */
export function normalizeNodes(nodes: TplNode[]): TplNode[] {
  const out: TplNode[] = [];
  for (const n of nodes) {
    if (n.kind === "fragment") {
      // transparent grouping: splice children in (hash-stable)
      for (const child of normalizeNodes(n.body)) {
        const prev = out[out.length - 1];
        if (prev?.kind === "text" && child.kind === "text")
          prev.text += child.text;
        else out.push(child);
      }
      continue;
    }
    let node = n;
    if (node.kind === "text") {
      if (!node.text) continue;
    } else if (node.kind === "if") {
      node = { ...node,
        branches: node.branches.map((b) => ({ cond: b.cond, body: normalizeNodes(b.body) })),
        else: node.else ? normalizeNodes(node.else) : undefined };
    } else if ("body" in node && node.body) {
      node = { ...node, body: normalizeNodes(node.body),
        ...("else" in node && node.else ? { else: normalizeNodes(node.else) } : {}) } as TplNode;
    }
    const prev = out[out.length - 1];
    if (prev?.kind === "text" && node.kind === "text") prev.text += node.text;
    else out.push(node);
  }
  return out;
}

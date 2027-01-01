// Declarative language definition — the §7A.1 preset schema as data.
//
// Original design (docs/framework-universal-transpiler-design-2026-12-27.md
// §7A): a language is data, not toolchain code. Adding a language =
// authoring (or LSP-generating) a preset definition + passing
// conformance. This module is that definition format and everything
// that derives from it mechanically:
//
//   definition ──▶ PresetPackage (registry: pin/compose/gate/explain)
//              ──▶ mapping entries (node_map + types + effects + idioms)
//              ──▶ template emission (idioms.templates over IR decls)
//              ──▶ coverage / preset-gap report against observed code
//              ──▶ LSP harvest plan (which server, which fixtures)
//
// Deviations from §7A.1 as written, with reasons (also in
// docs/LSP-BOOTSTRAP.md):
//   - Semantics is the shipped 7-field block (src/preset.ts), not the
//     design's open-ended semantics object. The 7 fields are what
//     semanticsDelta() can machine-check today; extra declared
//     semantics ride along in `semanticsExtra` as data, uninterpreted,
//     until the IR can check them. Undeclared 7-field semantics is
//     still invalid — a definition without them is a draft.
//   - `extends` is one ref + mixins (the registry's shipped shape),
//     not a list: ordered multi-inheritance conflict rules are not
//     defined yet, and inventing them here would fork the registry.
//   - Templates are {slot} strings over IR decl fields, not a
//     template language. Procedural lowering stays a hook (named in
//     `hooks`), per "declarative first, hooks last".

import type { Semantics } from "./preset";
import type { Tier } from "./loss";
import {
  PresetCompileError, SEMANTICS_KEYS,
  type MappingEntry, type PresetPackage,
} from "./preset-registry";

export type { Tier };

/** One node_map entry: source construct -> IR construct (§7A.1). */
export type NodeMapEntry = {
  /** IR target, e.g. "ir:fn". null = refused (T2), `refuse` required. */
  to: string | null;
  tier?: Tier;
  /** Source field -> IR field, e.g. { parameters: "params" }. */
  fields?: Record<string, string>;
  /** Why, for T1 bridges and T2 refusals. Never silent. */
  note?: string;
  refuse?: string;
};

export type LanguageDefinition = {
  schema: "slop.language-definition/1";
  /** "lang/blood", "local/my-lang" (§7A.1 namespacing). */
  id: string;
  name: string;
  version: string;
  extends?: string;
  mixins?: string[];
  identity: {
    extensions: string[];
    shebang?: string[];
    /** The language's own brain (§7A.3): server + pinned version. */
    lsp?: { command: string; args?: string[]; pin?: string;
            languageId?: string };
    /** Stdlib signature surface, when the language ships one
     *  (Blood: std.sig/pkg.sig; TS: lib.d.ts). Harvest input. */
    signatures?: string[];
  };
  syntax: {
    /** "tree-sitter:rust@pin", "ebnf:...", or "lsp:semantic-tokens". */
    grammar?: string;
    nodeMap: Record<string, NodeMapEntry>;
    /** §7A.1: never guess. Only "refuse" is honest today. */
    unmappedDefault: "refuse";
  };
  /** Mandatory, all seven, no defaults (docs/ADDING-A-LANGUAGE.md).
   *  Absent = draft definition (LSP harvest before author review). */
  semantics?: Semantics;
  /** Declared semantics beyond the machine-checked seven, as data. */
  semanticsExtra?: Record<string, string>;
  /** Type mapping table: source type -> IR type (§7A.1 types). */
  types: Record<string, string | { to: string; tier: Tier; note?: string }>;
  /** Construct/API -> effect (§7A.1 effects). */
  effects?: Record<string, string>;
  idioms: {
    naming?: string;
    errorStyle?: string;
    /** IR construct -> emission template with {slot} placeholders. */
    templates: Record<string, string>;
    /** IR-neutral call -> this language's spelling (print -> println). */
    calls?: Record<string, string>;
  };
  seams?: string[];
  /** Genuinely procedural lowering, named — never hidden in templates. */
  hooks?: { name: string; why: string }[];
  conformance?: "P0" | "P1" | "P2" | "P3";
};

/** Validate a definition; errors are compile-style, all collected. */
export function validateDefinition(def: LanguageDefinition): void {
  const errors: { code: string; message: string; preset?: string }[] = [];
  const err = (code: string, message: string) =>
    errors.push({ code, message, preset: def.id });
  if (def.schema !== "slop.language-definition/1")
    err("SLOP-DEF-001", `schema must be slop.language-definition/1`);
  if (!/^[a-z][a-z0-9_-]*\/[a-z][a-z0-9_-]*$/.test(def.id ?? ""))
    err("SLOP-DEF-002", `bad id ${def.id} (want namespace/name)`);
  if (!def.identity?.extensions?.length)
    err("SLOP-DEF-003", "identity.extensions must claim at least one extension");
  if (def.syntax?.unmappedDefault !== "refuse")
    err("SLOP-DEF-004", "syntax.unmappedDefault must be \"refuse\" — never guess");
  for (const [node, entry] of Object.entries(def.syntax?.nodeMap ?? {})) {
    if (entry.to === null && !entry.refuse)
      err("SLOP-DEF-005", `nodeMap.${node}: refused (to: null) without refuse reason`);
    if (entry.to === null && entry.tier && entry.tier !== "T2")
      err("SLOP-DEF-006", `nodeMap.${node}: refused entry must be T2`);
    if (entry.tier === "T1" && !entry.note)
      err("SLOP-DEF-007", `nodeMap.${node}: T1 bridge without note`);
  }
  if (def.semantics)
    for (const k of SEMANTICS_KEYS)
      if (!def.semantics[k])
        err("SLOP-DEF-008", `semantics.${k} undeclared`);
  if (errors.length) throw new PresetCompileError(errors);
}

export const isDraft = (def: LanguageDefinition): boolean => !def.semantics;

/**
 * Derive the registry package from the definition. Mappings are the
 * definition's tables flattened with provenance — one definition,
 * every projection derived, nothing hand-maintained in parallel.
 */
export function packageFromDefinition(def: LanguageDefinition): PresetPackage {
  validateDefinition(def);
  const mappings: MappingEntry[] = [];
  const push = (key: string, target: string, tier: Tier, note?: string) =>
    mappings.push({ key, target, tier,
      provenance: { source: "definition", confirmed: true, ref: def.id },
      ...(note ? { note } : {}) });
  for (const [node, e] of Object.entries(def.syntax.nodeMap))
    push(`node/${node}`, e.to ?? "ir:native",
      e.to === null ? "T2" : e.tier ?? "T0", e.refuse ?? e.note);
  for (const [from, t] of Object.entries(def.types)) {
    // Registry keys exclude &, <, >, comma: encode type syntax into the
    // key deterministically and keep the original spelling in the note.
    const key = "type/" + from.replace(/&/g, "ref-").replace(/</g, "-of-")
      .replace(/>/g, "").replace(/,/g, "-").replace(/\s+/g, "");
    push(key, typeof t === "string" ? t : t.to,
      typeof t === "string" ? "T0" : t.tier,
      [from !== key.slice(5) ? `source type ${from}` : "",
       typeof t === "string" ? "" : t.note ?? ""].filter(Boolean).join("; ")
        || undefined);
  }
  for (const [api, effect] of Object.entries(def.effects ?? {}))
    push(`effect/${api}`, `effect:${effect}`, "T1",
      "effect inference candidate; declared-only until fixture-proven");
  for (const [construct, template] of Object.entries(def.idioms.templates))
    push(`emit/${construct}`, `template:${template.split("\n")[0]}`, "T1",
      "template emission; T0 only with round-trip fixtures");
  return {
    schema: "slop.preset-package/1",
    id: def.id, name: def.name, version: def.version, kind: "language",
    extensions: def.identity.extensions,
    conformance: def.conformance ?? "P0",
    ...(def.extends ? { extends: def.extends } : {}),
    ...(def.mixins ? { mixins: def.mixins } : {}),
    semantics: def.semantics ?? {},
    mappings,
    ...(def.semantics ? {} : { draft: true }),
    ...(def.identity.lsp ? { lsp: { command: def.identity.lsp.command,
      versionPin: def.identity.lsp.pin } } : {}),
    ...(def.idioms.calls ? { emitCalls: def.idioms.calls } : {}),
  };
}

/**
 * Template emission: render one IR construct through the definition's
 * idiom template. Missing template or missing slot is a named
 * refusal, never a guess — the caller records it as a T2 loss.
 */
export function emitTemplate(
  def: LanguageDefinition, construct: string,
  slots: Record<string, string>,
): { code: string } | { refused: string } {
  const template = def.idioms.templates[construct];
  if (!template)
    return { refused: `${def.id} has no idiom template for ${construct}` };
  let refused: string | null = null;
  const code = template.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (_, slot) => {
    if (!(slot in slots)) { refused ??= `template ${construct} needs slot {${slot}}`; return ""; }
    return slots[slot];
  });
  return refused ? { refused } : { code };
}

/**
 * Coverage of a definition against constructs observed in real code
 * (from an LSP harvest or a corpus scan): mapped / refused / missing.
 * Missing is the preset-gap backlog (§7A.5), ranked by count.
 */
export function definitionCoverage(
  def: LanguageDefinition, observed: Record<string, number>,
): { mapped: number; refused: number; missing: { construct: string; count: number }[];
     coverage: number } {
  let mapped = 0, refused = 0, total = 0;
  const missing: { construct: string; count: number }[] = [];
  for (const [construct, count] of Object.entries(observed)) {
    total += count;
    const entry = def.syntax.nodeMap[construct];
    if (!entry) missing.push({ construct, count });
    else if (entry.to === null) refused += count;
    else mapped += count;
  }
  missing.sort((a, b) => b.count - a.count);
  return { mapped, refused, missing,
    coverage: total ? (mapped + refused) / total : 1 };
}

/**
 * Hand-written size of a definition, in the units that matter for the
 * §7A.6 kill criterion: table entries an author wrote vs constructs
 * the definition covers. Lines are counted by the caller (source
 * file); entries are counted here from the data itself.
 */
export function definitionSize(def: LanguageDefinition) {
  return {
    nodeMapEntries: Object.keys(def.syntax.nodeMap).length,
    typeEntries: Object.keys(def.types).length,
    effectEntries: Object.keys(def.effects ?? {}).length,
    templates: Object.keys(def.idioms.templates).length,
    hooks: def.hooks?.length ?? 0,
  };
}

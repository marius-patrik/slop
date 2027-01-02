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
  /** Source keyword spelling this construct, e.g. "chant" for a fn
   *  declaration. The definition-generated LSP server (lsp-bootstrap)
   *  scans declarations and refused constructs by this spelling; a
   *  construct without one is invisible to that lexical surface. */
  keyword?: string;
  /** Source field -> IR field, e.g. { parameters: "params" }. */
  fields?: Record<string, string>;
  /** Why, for T1 bridges and T2 refusals. Never silent. */
  note?: string;
  refuse?: string;
};

/**
 * Convert-engine emit table: the structural shape of
 * convert/preset/preset.ts LanguagePreset minus name / extension /
 * verifiedAgainst, which derive from id / identity.extensions[0] /
 * the definition's verifiedAgainst. Declared structurally here so
 * preset-definition does not import the convert tree (the convert
 * shims import this module, not the reverse).
 */
export type EmitTable = {
  syntax: {
    pathSep: string;
    stmtTerminator: string;
    indent: string;
    lineComment: string;
    namespace?: string;
    pub: string;
    fn: string;
    let: string;
    letMut: string;
    struct: string;
    enum: string;
    trait: string;
    impl: string;
    match: string;
    matchArm: string;
    closure: string;
    derive: string;
    borrowType: string;
    mutBorrowType: string;
    param: { borrow: string; mut: string; move: string;
             self: string; selfMut: string; selfMove: string };
    ref: string;
    refMut: string;
    deref: string;
    propagate: string;
    cast: string;
    range: string;
    rangeInclusive: string;
    variantUnit: string;
    variantTuple: string;
    variantNamed: string;
    structLit: string;
    methodStyle: "impl-block" | "qualified-fn";
    traitImpl: "impl-block" | "none";
    selfName: string;
    stringQuote: '"' | "'";
    literals: { true: string; false: string; null: string };
    /** growable-list literal template {items}; default "[{items}]" */
    listLit?: string;
    /** repeat literal template {item} {count} (vec![v; n]) */
    arrayRepeat?: string;
    /** string template rendering: interpolation vs format call */
    templateStyle?: "interp" | "format";
    /** effect clauses appended to a signature: {names} */
    failsClause?: string;
    needsClause?: string;
    /** fail/throw statement template {expr} inside a fails fn */
    failStmt?: string;
    /** async fn prefix, e.g. "async "; omit = named loss */
    asyncPrefix?: string;
    /** import line template {path}; omit = qualify at use sites */
    useStmt?: string;
  };
  typeMap: Record<string, string>;
  operatorMap: Record<string, string>;
  deriveMap: Record<string, string | null>;
  nameMap: Record<string, string>;
  methodMap: Record<string, string>;
  unsupported: Record<string, string>;
  /** parsed macro args rendered by template: {args} {arg0} {arg1} */
  macroMap?: Record<string, string>;
  /** named loss emitted when a macroMap template bridges semantics */
  macroLoss?: Record<string, string>;
  /** runtime prelude source emitted when the module references
   *  a name in preludeProvides (e.g. the Value/rt port) */
  prelude?: string;
  preludeProvides?: string[];
  /** canonical effect name -> target service name for needsClause */
  needsMap?: Record<string, string>;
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
    /** The language's own brain (§7A.3): server + pinned version.
     *  `generated: true` = no external server binary exists (an
     *  invented language); bootstrap generates a lexical LSP server
     *  from this definition instead (createDefinitionLspServer).
     *  A generated server has no command to spawn and no external
     *  version to pin — declaring either is a false claim. */
    lsp?: { command?: string; args?: string[]; pin?: string;
            languageId?: string; generated?: boolean };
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
    /** Spec-preset fields (src/spec.ts LanguageSpec), as data: the
     *  keyword/literal spellings specFromDefinition derives from.
     *  Absent = no spec preset for this language. */
    fn?: string;
    letConst?: string;
    letVar?: string;
    literals?: { true: string; false: string; null: string };
    semi?: boolean;
    entry?: "main" | "top-level";
    retArrow?: string;
    /** Array type template with {of}, e.g. "List<{of}>". */
    arrayOf?: string;
  };
  /** Toolchain pin the emit table was verified against, if any. */
  verifiedAgainst?: string;
  /** Convert-engine emit table; absent = no convert preset. */
  emit?: EmitTable;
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
  const keywords = new Map<string, string>();
  for (const [node, entry] of Object.entries(def.syntax?.nodeMap ?? {})) {
    if (entry.to === null && !entry.refuse)
      err("SLOP-DEF-005", `nodeMap.${node}: refused (to: null) without refuse reason`);
    if (entry.to === null && entry.tier && entry.tier !== "T2")
      err("SLOP-DEF-006", `nodeMap.${node}: refused entry must be T2`);
    if (entry.tier === "T1" && !entry.note)
      err("SLOP-DEF-007", `nodeMap.${node}: T1 bridge without note`);
    if (entry.keyword !== undefined) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.keyword))
        err("SLOP-DEF-012",
          `nodeMap.${node}: keyword ${JSON.stringify(entry.keyword)} is not an identifier spelling`);
      else if (keywords.has(entry.keyword))
        err("SLOP-DEF-012",
          `nodeMap.${node}: keyword "${entry.keyword}" already claimed by nodeMap.${keywords.get(entry.keyword)}`);
      else keywords.set(entry.keyword, node);
    }
  }
  const lsp = def.identity?.lsp;
  if (lsp && !lsp.command && !lsp.generated)
    err("SLOP-DEF-013",
      "identity.lsp declares neither a server command nor generated: true");
  if (lsp?.generated && (lsp.command || lsp.pin))
    err("SLOP-DEF-013",
      "identity.lsp.generated server has no external binary: command/pin would be a false claim");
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
    // A generated server is not a spawnable command; naming it in the
    // description keeps the package honest instead of inventing one.
    ...(def.identity.lsp?.generated
      ? { description: `${def.name} has no external LSP binary; ` +
          "bootstrap generates a lexical LSP server from the definition" }
      : def.identity.lsp?.command
        ? { lsp: { command: def.identity.lsp.command,
            versionPin: def.identity.lsp.pin } }
        : {}),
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

/** IR type -> spec type kind (src/spec.ts LanguageSpec.types keys).
 *  Exported so the definition-generated LSP server annotates type
 *  completions from this same table, never a parallel copy. */
export const IR_TYPE_KIND: Record<string, string> = {
  "ir:i64": "int", "ir:i32": "int", "ir:u64": "int", "ir:u32": "int",
  "ir:f64": "float", "ir:f32": "float",
  "ir:bool": "bool", "ir:string": "string",
  "ir:void": "void", "ir:any": "any",
};

/**
 * Derive the spec-preset shape (src/spec.ts LanguageSpec) from the
 * definition: types invert the definition's source->IR table
 * (first source spelling per IR kind wins), print comes from
 * idioms.calls, keyword/literal spellings from idioms. Semantics
 * and the spec idiom fields are required — missing pieces are a
 * named refusal, never defaults.
 */
export function specFromDefinition(def: LanguageDefinition): {
  name: string; extensions: string[];
  fn: string; letConst: string; letVar: string;
  entry?: "main" | "top-level";
  print: string; trueLit: string; falseLit: string; nullLit: string;
  semi?: boolean; retArrow?: string;
  types: Partial<Record<"int" | "float" | "bool" | "string" | "void"
    | "any" | "array" | "map" | "option" | "named" | "fn", string>>;
  arrayOf?: string;
  semantics: Semantics;
} {
  const idioms = def.idioms;
  const missing = [
    ...(!def.semantics ? ["semantics"] : []),
    ...(!idioms.fn ? ["idioms.fn"] : []),
    ...(!idioms.letConst ? ["idioms.letConst"] : []),
    ...(!idioms.letVar ? ["idioms.letVar"] : []),
    ...(!idioms.calls?.print ? ["idioms.calls.print"] : []),
    ...(!idioms.literals ? ["idioms.literals"] : []),
  ];
  if (missing.length)
    throw new Error(
      `SLOP-DEF-010 ${def.id}: specFromDefinition refused, ` +
      `undeclared: ${missing.join(", ")}`);
  const types: Record<string, string> = {};
  for (const [source, t] of Object.entries(def.types)) {
    const kind = IR_TYPE_KIND[typeof t === "string" ? t : t.to];
    if (kind && !(kind in types)) types[kind] = source;
  }
  return {
    name: def.name, extensions: def.identity.extensions,
    fn: idioms.fn!, letConst: idioms.letConst!, letVar: idioms.letVar!,
    ...(idioms.entry ? { entry: idioms.entry } : {}),
    print: idioms.calls!.print,
    trueLit: idioms.literals!.true, falseLit: idioms.literals!.false,
    nullLit: idioms.literals!.null,
    ...(idioms.semi !== undefined ? { semi: idioms.semi } : {}),
    ...(idioms.retArrow ? { retArrow: idioms.retArrow } : {}),
    types,
    ...(idioms.arrayOf ? { arrayOf: idioms.arrayOf } : {}),
    semantics: def.semantics!,
  };
}

/**
 * Derive the convert-engine preset (convert/preset/preset.ts
 * LanguagePreset shape) from the definition: name is the lowercase
 * id tail, extension identity.extensions[0], the rest is the emit
 * table verbatim. No emit table = named refusal.
 */
export function emitPresetFromDefinition(def: LanguageDefinition):
    { name: string; extension: string; verifiedAgainst?: string }
    & EmitTable {
  if (!def.emit)
    throw new Error(
      `SLOP-DEF-011 ${def.id}: emitPresetFromDefinition refused, ` +
      `no emit table declared`);
  return {
    name: def.id.split("/").pop()!.toLowerCase(),
    extension: def.identity.extensions[0]!,
    ...(def.verifiedAgainst
      ? { verifiedAgainst: def.verifiedAgainst } : {}),
    ...def.emit,
  };
}

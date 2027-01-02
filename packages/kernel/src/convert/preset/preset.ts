// Declarative language preset: everything a target language needs to emit
// canonical IR (src/ir.ts) as data, not code.
//
// This is the interface LSP bootstrap derives into (.agents/PRD.md §15):
// a language definition / LSP model fills these fields; the generic engine
// (engine.ts) interprets them. Adding a language = adding a preset object
// (presets/*.ts are pure data), never a bespoke emitter. Hand-written code
// exists only in the engine (shared) and in named semantic lowerings where
// derivation is impossible; those are losses, listed per preset.

export type LanguagePreset = {
  name: string;
  /** file extension without dot */
  extension: string;
  /** toolchain pin this preset was verified against, if any */
  verifiedAgainst?: string;
  syntax: {
    pathSep: string; // "::" Rust, "." Blood
    stmtTerminator: string; // ";" Rust, "" Blood
    indent: string;
    lineComment: string;
    /** template with {name}; omit when the language has no namespace line */
    namespace?: string;
    pub: string; // visibility keyword, "" if none
    fn: string;
    let: string;
    letMut: string; // Blood: same as let (mutable by default)
    struct: string;
    enum: string;
    trait: string;
    impl: string;
    match: string;
    matchArm: string; // template {pattern} {guard} {body}
    closure: string; // template {params} {body}
    derive: string; // template {names}
    /** how a borrow type is written: template {ty} */
    borrowType: string;
    mutBorrowType: string;
    /** param templates {name} {ty} by ownership */
    param: { borrow: string; mut: string; move: string; self: string; selfMut: string; selfMove: string };
    /** reference expression templates {expr} */
    ref: string;
    refMut: string;
    deref: string;
    propagate: string; // template {expr}, usually "{expr}?"
    cast: string; // template {expr} {ty}
    range: string; // template {from} {to}
    rangeInclusive: string;
    /** enum variant declaration forms */
    variantUnit: string; // {name}
    variantTuple: string; // {name} {fields}  (fields: comma types)
    variantNamed: string; // {name} {fields}  (fields: "n: T, ...")
    /** struct literal / variant construction path handling */
    structLit: string; // {path} {fields}
    /** inherent method definition: Rust impl block vs Blood `fn T.m(...)` */
    methodStyle: "impl-block" | "qualified-fn";
    /** trait impl support; "none" emits named loss + qualified methods */
    traitImpl: "impl-block" | "none";
    /** string literal quoting */
    selfName: string;
    stringQuote: '"' | "'";
    /** boolean/null literal spellings */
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
  /** exact type-name renames (head identifier), e.g. String -> str */
  typeMap: Record<string, string>;
  /** operator spellings where they differ from IR (Rust spelling) */
  operatorMap: Record<string, string>;
  /** derive name renames; null drops (builtin in target) */
  deriveMap: Record<string, string | null>;
  /** bare name renames, e.g. Some -> Option.Some */
  nameMap: Record<string, string>;
  /** method renames, e.g. len field vs len() call handled in engine via this */
  methodMap: Record<string, string>;
  /** constructs this preset cannot express: construct -> reason (named loss) */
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

export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
}

// ---------------------------------------------------------------------------
// Host preset: which external packages/symbols a converted app's runtime
// provides natively, as declarative data rows consumed by the generic
// engine below — the host-binding analogue of LanguagePreset above. A
// frontend/host surface is added or changed by editing rows, never by
// adding code branches in the consumers. Three row shapes cover every
// generic pattern; anything else is a plain row naming its symbols:
//
// - plain:  one package, its tier, symbols, and named remainder.
// - alias:  derive from an earlier package (drop/add symbols, override
//           tier/partialSymbols/remainder/note) instead of restating a
//           near-identical symbol list that then drifts from its source.
// - family: one template expanded over member names
//           (pkg = family + member), e.g. per-primitive subpaths.
//
// Symbol lists may reference a named group ({ group: "react-hooks" })
// defined once in the preset's `groups`. Two shorthands name the common
// open surfaces: `any: true` = symbols ["*"], anySymbol; `namespace:
// true` = symbols ["default", "*"], anySymbol unless anySymbol: false
// is stated. Expansion is fail-loud: duplicate packages, unknown
// alias/group, and drop/add of symbols the target does not have (or
// already has) are errors at load, not silent drift.

export type HostTier = "provided" | "partial";

export type HostPackage = {
  tier: HostTier;
  /** implemented symbols; "*" = namespace/default object provided */
  symbols: readonly string[];
  /**
   * Listed symbols whose semantics are partial (loss remains, naming
   * `remainder`). For a partial package without this list, every listed
   * symbol is partial. Listed symbols not named here are fully provided
   * even in a partial package (e.g. node:fs readFileSync).
   */
  partialSymbols?: readonly string[];
  /** every symbol is provided (icon packages: data-driven) */
  anySymbol?: boolean;
  /** for partial: what is NOT provided (named in the loss) */
  remainder?: string;
  /** one-line semantics note for docs/report */
  note: string;
};

export type HostSymbolRef = string | { group: string };

type HostRowSurface = {
  symbols?: readonly HostSymbolRef[];
  /** symbols ["*"] with anySymbol (open surface, data-driven) */
  any?: boolean;
  /** symbols ["default", "*"], anySymbol unless stated false */
  namespace?: boolean;
  anySymbol?: boolean;
  partialSymbols?: readonly string[];
  remainder?: string;
};

export type HostPresetRow =
  | ({ pkg: string; tier: HostTier; note: string } & HostRowSurface)
  | {
      pkg: string;
      aliasOf: string;
      dropSymbols?: readonly string[];
      addSymbols?: readonly string[];
      tier?: HostTier;
      partialSymbols?: readonly string[];
      remainder?: string;
      note?: string;
    }
  | ({ family: string; members: readonly string[]; tier: HostTier;
       note: string } & HostRowSurface);

export type HostPreset = {
  groups?: Record<string, readonly string[]>;
  rows: readonly HostPresetRow[];
};

function expandSymbols(
  preset: HostPreset,
  row: HostRowSurface,
  where: string,
): { symbols: string[]; anySymbol: boolean } {
  const refs = row.symbols
    ?? (row.namespace ? ["default", "*"] : row.any ? ["*"] : null);
  if (!refs)
    throw new Error(`host preset ${where}: no symbols, any, or namespace`);
  const symbols: string[] = [];
  for (const ref of refs) {
    const names = typeof ref === "string" ? [ref]
      : preset.groups?.[ref.group]
        ?? (() => { throw new Error(
          `host preset ${where}: unknown symbol group '${ref.group}'`); })();
    for (const name of names) {
      if (symbols.includes(name))
        throw new Error(`host preset ${where}: duplicate symbol '${name}'`);
      symbols.push(name);
    }
  }
  return {
    symbols,
    anySymbol: row.anySymbol ?? Boolean(row.any || row.namespace),
  };
}

function hostPackage(
  tier: HostTier,
  symbols: readonly string[],
  partialSymbols: readonly string[] | undefined,
  anySymbol: boolean,
  remainder: string | undefined,
  note: string,
): HostPackage {
  // Canonical field order for every derived package.
  return {
    tier,
    symbols,
    ...(partialSymbols !== undefined ? { partialSymbols } : {}),
    ...(anySymbol ? { anySymbol: true } : {}),
    ...(remainder !== undefined ? { remainder } : {}),
    note,
  };
}

/** Expand declarative host preset rows into the package table. */
export function expandHostPreset(
  preset: HostPreset,
): Record<string, HostPackage> {
  const table: Record<string, HostPackage> = {};
  const put = (pkg: string, value: HostPackage) => {
    if (pkg in table)
      throw new Error(`host preset: duplicate package '${pkg}'`);
    table[pkg] = value;
  };
  for (const row of preset.rows) {
    if ("aliasOf" in row) {
      const target = table[row.aliasOf];
      if (!target)
        throw new Error(
          `host preset '${row.pkg}': aliasOf '${row.aliasOf}' is not ` +
          `an earlier row`);
      const drop = row.dropSymbols ?? [];
      for (const name of drop)
        if (!target.symbols.includes(name))
          throw new Error(
            `host preset '${row.pkg}': dropSymbols '${name}' not in ` +
            `'${row.aliasOf}'`);
      const symbols = target.symbols.filter((s) => !drop.includes(s));
      for (const name of row.addSymbols ?? []) {
        if (symbols.includes(name))
          throw new Error(
            `host preset '${row.pkg}': addSymbols '${name}' already ` +
            `provided by '${row.aliasOf}'`);
        symbols.push(name);
      }
      put(row.pkg, hostPackage(
        row.tier ?? target.tier,
        symbols,
        row.partialSymbols
          ?? target.partialSymbols?.filter((s) => symbols.includes(s)),
        target.anySymbol ?? false,
        row.remainder ?? target.remainder,
        row.note ?? target.note,
      ));
    } else if ("family" in row) {
      const { symbols, anySymbol } =
        expandSymbols(preset, row, `family '${row.family}'`);
      for (const member of row.members)
        put(row.family + member, hostPackage(
          row.tier, symbols, row.partialSymbols, anySymbol,
          row.remainder, row.note));
    } else {
      const { symbols, anySymbol } =
        expandSymbols(preset, row, `'${row.pkg}'`);
      put(row.pkg, hostPackage(
        row.tier, symbols, row.partialSymbols, anySymbol,
        row.remainder, row.note));
    }
  }
  return table;
}

/** Status of one imported symbol: provided, partial, or missing. */
export function hostTierOf(
  table: Record<string, HostPackage>,
  source: string,
  imported: string,
): HostTier | null {
  const pkg = table[source];
  if (!pkg) return null;
  if (pkg.anySymbol || pkg.symbols.includes(imported)
    || (imported === "*" && pkg.symbols.includes("*"))) {
    if (pkg.tier === "provided") return "provided";
    if (!pkg.partialSymbols) return "partial";
    return pkg.partialSymbols.includes(imported) ? "partial" : "provided";
  }
  return null;
}

/**
 * For an import statement: the bindings that are NOT fully provided.
 * Empty result = the import is fully provided and emits no host loss.
 */
export function unprovidedHostBindings(
  table: Record<string, HostPackage>,
  source: string,
  bindings: readonly { imported: string; typeOnly?: boolean }[],
): { symbol: string; tier: HostTier | null; remainder?: string }[] {
  const pkg = table[source];
  const out: { symbol: string; tier: HostTier | null; remainder?: string }[] =
    [];
  for (const b of bindings) {
    if (b.typeOnly) continue;
    const tier = hostTierOf(table, source, b.imported);
    if (tier !== "provided")
      out.push({ symbol: b.imported, tier, remainder: pkg?.remainder });
  }
  return out;
}

/** Loss message for a host import, naming exactly what is not provided. */
export function hostLossMessage(
  table: Record<string, HostPackage>,
  source: string,
  bindings: readonly { imported: string; typeOnly?: boolean }[],
): string | null {
  // Stylesheet imports are assets the surface applies, not host
  // bindings: provided as a named embed surface.
  if (source.endsWith(".css")) return null;
  const missing = unprovidedHostBindings(table, source, bindings);
  if (bindings.length && missing.length === 0) return null;
  if (!missing.length)
    return `external package '${source}' must be provided by runtime host bindings`;
  const parts = missing.map((m) =>
    m.tier === "partial"
      ? `${m.symbol} (partial: ${m.remainder})`
      : m.symbol);
  return `external package '${source}' not fully provided by host bindings: ` +
    parts.join(", ");
}

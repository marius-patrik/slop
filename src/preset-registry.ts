// Preset registry — versioned, hash-pinned preset packages (ADR-02.3/02.4).
//
// src/preset.ts is the runtime registry of executable LanguagePresets
// (lift/emit functions). This module is the declarative layer above it:
// a preset *package* is data — identity, version, mapping table,
// semantics, conformance level — that can be registered, pinned,
// composed (extends + mixins), explained, and gated before any planner
// is allowed to use it. No mapping is ever silently last-wins:
//   - extends  = ordered override by key (tier tightening needs a fixture)
//   - mixins   = orthogonal fragments; same key, different mapping =
//                preset compile error naming both sides
//   - duplicate id@version with different content = compile error
// Undeclared semantics = invalid language preset (ADR-02.3). A package
// may be registered as an explicit draft (e.g. an LSP harvest) with
// semantics missing, but composing it into a usable language preset
// refuses until every semantics key is declared by a human/agent.
import { canonical } from "./ir";
import type { Tier } from "./loss";
import type { LanguagePreset, Semantics } from "./preset";

export type ConformanceLevel = "P0" | "P1" | "P2" | "P3";
export type PresetKind = "language" | "mixin" | "pair";

export type Provenance = {
  /** "preset-author" | "lsp-harvest" | "lsp-harvest+keyword-heuristic" | ... */
  source: string;
  /** Harvested entries start unconfirmed; planner use is gated on this. */
  confirmed: boolean;
  /** Free-form pointer: server name/version, confirmer, doc, commit... */
  ref?: string;
};

export type MappingFixture = { input: string; expected?: string; note?: string };

export type MappingEntry = {
  /** e.g. "decl/fn", "stmt/let", "call/print", "type/int" */
  key: string;
  /** IR construct or target-language spelling this key maps to. */
  target: string;
  tier: Tier;
  provenance?: Provenance;
  /** 0..1, harvest proposals only; author-declared entries omit it. */
  confidence?: number;
  evidence?: string[];
  fixture?: MappingFixture;
  note?: string;
};

export type PresetPackage = {
  schema: "slop.preset-package/1";
  /** "lang/python", "mixin/async-await", "pair/rust-swift-result" */
  id: string;
  name: string;
  /** Exact semver "1.2.3" (prerelease allowed). Ranges live in refs. */
  version: string;
  kind: PresetKind;
  extensions?: string[];
  description?: string;
  /** Language presets must declare all keys to compose (see header). */
  semantics?: Partial<Semantics>;
  mappings?: MappingEntry[];
  liftCalls?: Record<string, string>;
  emitCalls?: Record<string, string>;
  /** Pin or range ref: "lang/typescript@^1.0.0". Ordered override. */
  extends?: string;
  /** Orthogonal fragments; conflicts are compile errors, never last-wins. */
  mixins?: string[];
  conformance: ConformanceLevel;
  /** Drafts may lack semantics; they cannot compose into a usable preset. */
  draft?: boolean;
  lsp?: { command?: string; versionPin?: string };
};

export type Diagnostic = { code: string; message: string; preset?: string; key?: string };

/** Compile-error style failure: every diagnostic, formatted like a compiler. */
export class PresetCompileError extends Error {
  constructor(public diagnostics: Diagnostic[]) {
    super(diagnostics.map((d) =>
      `error[${d.code}]: ${d.message}` +
      (d.preset ? `\n  --> ${d.preset}${d.key ? ` mapping "${d.key}"` : ""}` : ""),
    ).join("\n"));
    this.name = "PresetCompileError";
  }
}

const SEMANTICS_VALUES: Record<keyof Semantics, string[]> = {
  intOverflow: ["wrap", "panic", "bigint", "float53"],
  division: ["trunc", "floor", "float"],
  truthiness: ["c-like", "python", "strict-bool"],
  null: ["null", "none", "option", "nil"],
  string: ["utf8", "utf16", "bytes"],
  async: ["promise", "coroutine", "future", "goroutine", "none"],
  memory: ["gc", "rc", "manual", "ownership"],
};
export const SEMANTICS_KEYS = Object.keys(SEMANTICS_VALUES) as (keyof Semantics)[];

const ID_RE = /^[a-z][a-z0-9_-]*(\/[a-z][a-z0-9_-]*)+$/;
// Mapping keys name real constructs, incl. operator-ish call names from
// lift/emit tables ("liftCall/println!", "liftCall/number->string"), so
// operator punctuation is allowed; whitespace/control never is.
const KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_./!>?+*=<:$#-]*$/;
const TIER_RANK: Record<Tier, number> = { T0: 0, T1: 1, T2: 2 };
const LEVEL_RANK: Record<ConformanceLevel, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

// ---------------------------------------------------------------- semver

export type SemVer = { major: number; minor: number; patch: number; pre?: string };

export function parseSemVer(v: string): SemVer | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] } : null;
}

export function compareSemVer(a: string, b: string): number {
  const x = parseSemVer(a), y = parseSemVer(b);
  if (!x || !y) throw new PresetCompileError([{ code: "SLOP-REG-001", message: `bad semver "${!x ? a : b}"` }]);
  for (const k of ["major", "minor", "patch"] as const)
    if (x[k] !== y[k]) return x[k] - y[k];
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1; // release > prerelease
  if (y.pre === undefined) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** Ranges: exact, ^, ~, >=, >, <=, <, "*", "1.x", "1.2.x", space = AND. */
export function satisfiesRange(version: string, range: string): boolean {
  const v = parseSemVer(version);
  if (!v) return false;
  return range.trim().split(/\s+/).every((part) => {
    if (part === "*" || part === "x" || part === "") return true;
    const wild = /^(\d+)(?:\.(\d+|x))?\.x$/.exec(part);
    if (wild) return v.major === +wild[1] && (wild[2] === undefined || wild[2] === "x" || v.minor === +wild[2]);
    const m = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(part)!;
    const op = m[1] ?? "=", base = parseSemVer(m[2]);
    if (!base) return false;
    const cmp = compareSemVer(version, m[2]);
    switch (op) {
      case "=": return cmp === 0;
      case ">": return cmp > 0;
      case ">=": return cmp >= 0;
      case "<": return cmp < 0;
      case "<=": return cmp <= 0;
      case "~": return cmp >= 0 && v.major === base.major && v.minor === base.minor;
      case "^": return cmp >= 0 && v.major === base.major &&
        (base.major > 0 || (v.minor === base.minor && (base.minor > 0 || v.patch === base.patch)));
      default: return false;
    }
  });
}

/** "lang/python@^1.0.0" -> { id, range }; bare id -> range "*". */
export function parsePresetRef(ref: string): { id: string; range: string } {
  const at = ref.lastIndexOf("@");
  return at > 0
    ? { id: ref.slice(0, at).trim().toLowerCase(), range: ref.slice(at + 1).trim() || "*" }
    : { id: ref.trim().toLowerCase(), range: "*" };
}

export function presetPin(pkg: Pick<PresetPackage, "id" | "version">): string {
  return `${pkg.id}@${pkg.version}`;
}

/** Content hash over canonical JSON — same package, same hash, anywhere. */
export function presetHash(pkg: PresetPackage): string {
  const s = canonical(pkg);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------- registry

export type ResolvedMapping = MappingEntry & {
  provenance: Provenance;
  /** Pin of the package that contributed the winning entry. */
  origin: string;
  /** Pins whose entry for this key was overridden (extends/own only). */
  overriddenFrom?: string[];
};

export type ResolvedPreset = {
  schema: "slop.preset-resolved/1";
  id: string; name: string; version: string; kind: PresetKind;
  extensions: string[];
  semantics: Partial<Semantics>;
  missingSemantics: (keyof Semantics)[];
  mappings: ResolvedMapping[];
  liftCalls: Record<string, string>;
  emitCalls: Record<string, string>;
  /** Minimum over all constituents — composition never inflates maturity. */
  conformance: ConformanceLevel;
  draft: boolean;
  /** Every constituent pin, base first. */
  constituents: string[];
  /** Mapping keys still unconfirmed (harvest proposals). */
  unconfirmed: string[];
  /** Recorded loosenings / overrides — visible, never silent. */
  notes: string[];
  hash: string;
};

export type PlannerUse = "parse" | "stitch" | "lower-t0" | "transform" | "emit-source" | "migration" | "eject";
const USE_MIN_LEVEL: Record<PlannerUse, ConformanceLevel> = {
  parse: "P0", stitch: "P0", "lower-t0": "P1", transform: "P2",
  "emit-source": "P2", migration: "P3", eject: "P3",
};

function normalize(pkg: PresetPackage): PresetPackage {
  const copy = structuredClone(pkg);
  copy.mappings = (copy.mappings ?? []).map((m) => ({
    ...m, provenance: m.provenance ?? { source: "preset-author", confirmed: true },
  }));
  copy.extensions = (copy.extensions ?? []).map((e) => e.replace(/^\./, "").toLowerCase());
  return copy;
}

function validate(pkg: PresetPackage, opts: { draft: boolean }): Diagnostic[] {
  const d: Diagnostic[] = [];
  const at = (code: string, message: string, key?: string) =>
    d.push({ code, message, preset: pkg.id ?? "<no id>", key });
  if (pkg.schema !== "slop.preset-package/1") at("SLOP-REG-001", `schema must be "slop.preset-package/1", got "${pkg.schema}"`);
  if (!ID_RE.test(pkg.id ?? "")) at("SLOP-REG-001", `bad preset id "${pkg.id}" (want "lang/python" shape)`);
  if (!pkg.name) at("SLOP-REG-001", "name is required");
  if (!parseSemVer(pkg.version ?? "")) at("SLOP-REG-001", `version "${pkg.version}" is not semver`);
  if (!["language", "mixin", "pair"].includes(pkg.kind)) at("SLOP-REG-001", `bad kind "${pkg.kind}"`);
  if (!(pkg.conformance in LEVEL_RANK)) at("SLOP-REG-001", `bad conformance "${pkg.conformance}" (P0..P3)`);
  for (const [k, v] of Object.entries(pkg.semantics ?? {})) {
    const allowed = SEMANTICS_VALUES[k as keyof Semantics];
    if (!allowed) at("SLOP-REG-001", `unknown semantics key "${k}"`);
    else if (!allowed.includes(v as string)) at("SLOP-REG-001", `semantics.${k}="${v}" not one of ${allowed.join("|")}`);
  }
  if (pkg.kind === "language" && !opts.draft) {
    const missing = SEMANTICS_KEYS.filter((k) => !pkg.semantics?.[k]);
    if (missing.length)
      at("SLOP-REG-005", `undeclared semantics (${missing.join(", ")}) = invalid language preset; ` +
        `declare them or register explicitly as a draft`);
  }
  const seen = new Map<string, MappingEntry>();
  for (const m of pkg.mappings ?? []) {
    if (!KEY_RE.test(m.key ?? "")) at("SLOP-REG-004", `bad mapping key "${m.key}"`, m.key);
    if (!m.target) at("SLOP-REG-004", "mapping target is required", m.key);
    if (!(m.tier in TIER_RANK)) at("SLOP-REG-004", `bad tier "${m.tier}" (T0|T1|T2)`, m.key);
    if (m.confidence !== undefined && (m.confidence < 0 || m.confidence > 1))
      at("SLOP-REG-004", `confidence ${m.confidence} outside 0..1`, m.key);
    const prev = seen.get(m.key);
    if (prev) at("SLOP-REG-004",
      `duplicate mapping key in one package ("${prev.target}" vs "${m.target}") — merge them explicitly`, m.key);
    seen.set(m.key, m);
  }
  for (const ref of [pkg.extends, ...(pkg.mixins ?? [])].filter(Boolean) as string[])
    if (!ID_RE.test(parsePresetRef(ref).id)) at("SLOP-REG-001", `bad preset ref "${ref}"`);
  return d;
}

export class PresetRegistry {
  private byPin = new Map<string, PresetPackage>(); // "id@version" -> pkg

  /**
   * Register a package. Re-registering identical content is idempotent;
   * same id@version with different content, or an extension already
   * claimed by a different id, is a compile error naming both sides.
   */
  register(pkg: PresetPackage, opts: { draft?: boolean; allowSharedExtension?: boolean } = {}): PresetPackage {
    const draft = opts.draft ?? pkg.draft ?? false;
    const normalized = normalize({ ...pkg, draft: draft || undefined });
    const diags = validate(normalized, { draft });
    if (diags.length) throw new PresetCompileError(diags);
    const pin = presetPin(normalized);
    const existing = this.byPin.get(pin);
    if (existing) {
      if (presetHash(existing) === presetHash(normalized)) return existing;
      throw new PresetCompileError([{ code: "SLOP-REG-002", preset: pin,
        message: `${pin} already registered with different content ` +
          `(hash ${presetHash(existing)} vs ${presetHash(normalized)}) — bump the version, never rewrite a pin` }]);
    }
    if (!opts.allowSharedExtension)
      for (const other of this.byPin.values())
        if (other.id !== normalized.id)
          for (const ext of normalized.extensions ?? [])
            if (other.extensions?.includes(ext))
              throw new PresetCompileError([{ code: "SLOP-REG-003", preset: pin,
                message: `extension ".${ext}" already claimed by ${presetPin(other)}; ` +
                  `pass allowSharedExtension only if the ambiguity is intended` }]);
    this.byPin.set(pin, normalized);
    return normalized;
  }

  /** Drafts (e.g. LSP harvests) may lack semantics; they cannot compose. */
  registerDraft(pkg: PresetPackage): PresetPackage {
    return this.register(pkg, { draft: true });
  }

  has(ref: string): boolean {
    try { this.get(ref); return true; } catch { return false; }
  }

  versions(id: string): string[] {
    return [...this.byPin.values()].filter((p) => p.id === id.toLowerCase())
      .map((p) => p.version).sort(compareSemVer);
  }

  list(filter: { kind?: PresetKind; minConformance?: ConformanceLevel } = {}): PresetPackage[] {
    return [...this.byPin.values()]
      .filter((p) => !filter.kind || p.kind === filter.kind)
      .filter((p) => !filter.minConformance || LEVEL_RANK[p.conformance] >= LEVEL_RANK[filter.minConformance])
      .sort((a, b) => a.id.localeCompare(b.id) || compareSemVer(a.version, b.version));
  }

  /**
   * Resolve a ref: "lang/python", "lang/python@1.2.0" (pin),
   * "lang/python@^1.0.0" (highest satisfying), or a bare name/extension
   * ("python", "py") when unambiguous.
   */
  get(ref: string): PresetPackage {
    const { id, range } = parsePresetRef(ref);
    let candidates = [...this.byPin.values()].filter((p) => p.id === id);
    if (!candidates.length && !id.includes("/")) {
      const byName = [...this.byPin.values()].filter(
        (p) => p.name.toLowerCase() === id || p.extensions?.includes(id));
      const ids = [...new Set(byName.map((p) => p.id))];
      if (ids.length > 1)
        throw new PresetCompileError([{ code: "SLOP-REG-006",
          message: `"${ref}" is ambiguous: ${ids.join(", ")} — use a full id` }]);
      candidates = byName;
    }
    const satisfying = candidates.filter((p) => satisfiesRange(p.version, range))
      .sort((a, b) => compareSemVer(b.version, a.version));
    if (!satisfying.length)
      throw new PresetCompileError([{ code: "SLOP-REG-006",
        message: candidates.length
          ? `no version of ${candidates[0].id} satisfies "${range}" (have: ${this.versions(candidates[0].id).join(", ")})`
          : `unknown preset "${ref}" — known: ${[...new Set(this.list().map((p) => p.id))].join(", ") || "(none)"}` }]);
    return satisfying[0];
  }

  /** Resolve a ref to its exact pin + content hash (what a lockfile stores). */
  pin(ref: string): { pin: string; hash: string } {
    const pkg = this.get(ref);
    return { pin: presetPin(pkg), hash: presetHash(pkg) };
  }

  /**
   * Compose extends + mixins + own entries into one resolved preset.
   * `refOrPkg` may be an unregistered package (its extends/mixins still
   * resolve through this registry). Extra `mixins`/`overrides` apply
   * last; overrides follow extends rules (ordered, fixture-gated
   * tightening), extra mixins follow mixin rules (conflict = error).
   */
  compose(refOrPkg: string | PresetPackage,
          opts: { mixins?: string[]; overrides?: MappingEntry[]; allowIncomplete?: boolean } = {}): ResolvedPreset {
    const root = typeof refOrPkg === "string" ? this.get(refOrPkg) : normalize(refOrPkg);
    const diags = validate(root, { draft: root.draft ?? false });
    if (diags.length) throw new PresetCompileError(diags);

    const state = {
      mappings: new Map<string, ResolvedMapping>(),
      liftCalls: {} as Record<string, string>,
      emitCalls: {} as Record<string, string>,
      callOrigin: new Map<string, string>(),
      semantics: {} as Partial<Semantics>,
      semanticsOrigin: new Map<string, string>(),
      extensions: new Set<string>(),
      constituents: [] as string[],
      notes: [] as string[],
      conformance: "P3" as ConformanceLevel,
      draft: false,
    };
    const errors: Diagnostic[] = [];

    const applyMapping = (m: MappingEntry, origin: string, mode: "override" | "mixin") => {
      const entry: ResolvedMapping = {
        ...structuredClone(m),
        provenance: m.provenance ?? { source: "preset-author", confirmed: true },
        origin,
      };
      const prev = state.mappings.get(m.key);
      if (!prev) { state.mappings.set(m.key, entry); return; }
      if (prev.target === m.target && prev.tier === m.tier) {
        state.notes.push(`mapping "${m.key}": identical entry from ${origin} deduplicated (already from ${prev.origin})`);
        return;
      }
      if (mode === "mixin") {
        errors.push({ code: "SLOP-REG-007", preset: origin, key: m.key,
          message: `mixin conflict on "${m.key}": ${prev.origin} maps to "${prev.target}" (${prev.tier}) ` +
            `but ${origin} maps to "${m.target}" (${m.tier}) — no silent last-wins; ` +
            `resolve in the composing preset with an explicit override` });
        return;
      }
      if (TIER_RANK[m.tier] < TIER_RANK[prev.tier] && !m.fixture)
        errors.push({ code: "SLOP-REG-008", preset: origin, key: m.key,
          message: `tier tightening on "${m.key}" (${prev.tier} -> ${m.tier}, was ${prev.origin}) ` +
            `requires a fixture on the overriding entry` });
      if (TIER_RANK[m.tier] > TIER_RANK[prev.tier])
        state.notes.push(`mapping "${m.key}": loosened ${prev.tier} -> ${m.tier} by ${origin} (was ${prev.origin})`);
      entry.overriddenFrom = [...(prev.overriddenFrom ?? []), prev.origin];
      state.mappings.set(m.key, entry);
    };

    const applyCalls = (table: "liftCalls" | "emitCalls",
                        calls: Record<string, string> | undefined, origin: string, mode: "override" | "mixin") => {
      for (const [k, v] of Object.entries(calls ?? {})) {
        const prev = state[table][k];
        if (prev !== undefined && prev !== v && mode === "mixin")
          errors.push({ code: "SLOP-REG-007", preset: origin, key: `${table}/${k}`,
            message: `mixin conflict on ${table} "${k}": ${state.callOrigin.get(`${table}/${k}`)} maps to "${prev}" ` +
              `but ${origin} maps to "${v}" — no silent last-wins` });
        else {
          if (prev !== undefined && prev !== v)
            state.notes.push(`${table} "${k}": "${prev}" overridden by "${v}" from ${origin}`);
          state[table][k] = v;
          state.callOrigin.set(`${table}/${k}`, origin);
        }
      }
    };

    const applySemantics = (sem: Partial<Semantics> | undefined, origin: string, mode: "override" | "mixin") => {
      for (const k of SEMANTICS_KEYS) {
        const v = sem?.[k];
        if (!v) continue;
        const prev = state.semantics[k];
        if (prev && prev !== v && mode === "mixin")
          errors.push({ code: "SLOP-REG-007", preset: origin, key: `semantics/${k}`,
            message: `mixin conflict on semantics.${k}: ${state.semanticsOrigin.get(k)} declares "${prev}" ` +
              `but ${origin} declares "${v}" — semantics are never silently merged` });
        else {
          if (prev && prev !== v)
            state.notes.push(`semantics.${k}: "${prev}" (${state.semanticsOrigin.get(k)}) overridden by "${v}" from ${origin}`);
          state.semantics[k] = v as never;
          state.semanticsOrigin.set(k, origin);
        }
      }
    };

    const visit = (pkg: PresetPackage, mode: "override" | "mixin", stack: string[]) => {
      const pin = presetPin(pkg);
      if (stack.includes(pin))
        throw new PresetCompileError([{ code: "SLOP-REG-009", preset: pin,
          message: `composition cycle: ${[...stack, pin].join(" -> ")}` }]);
      const next = [...stack, pin];
      if (pkg.extends) visit(this.get(pkg.extends), "override", next);
      for (const mixinRef of pkg.mixins ?? []) visit(this.get(mixinRef), "mixin", next);
      state.constituents.push(pin);
      if (LEVEL_RANK[pkg.conformance] < LEVEL_RANK[state.conformance]) state.conformance = pkg.conformance;
      if (pkg.draft) state.draft = true;
      for (const e of pkg.extensions ?? []) state.extensions.add(e);
      applySemantics(pkg.semantics, pin, mode);
      for (const m of pkg.mappings ?? []) applyMapping(m, pin, mode);
      applyCalls("liftCalls", pkg.liftCalls, pin, mode);
      applyCalls("emitCalls", pkg.emitCalls, pin, mode);
    };

    visit(root, "override", []);
    for (const mixinRef of opts.mixins ?? []) visit(this.get(mixinRef), "mixin", [presetPin(root)]);
    for (const m of opts.overrides ?? []) applyMapping(m, `${presetPin(root)} (override)`, "override");

    const missingSemantics = SEMANTICS_KEYS.filter((k) => !state.semantics[k]);
    if (root.kind === "language" && missingSemantics.length && !opts.allowIncomplete)
      errors.push({ code: "SLOP-REG-005", preset: presetPin(root),
        message: `composed language preset has undeclared semantics (${missingSemantics.join(", ")}) — ` +
          `LSP harvests and drafts cannot supply these; declare them explicitly` });
    if (errors.length) throw new PresetCompileError(errors);

    const mappings = [...state.mappings.values()].sort((a, b) => a.key.localeCompare(b.key));
    const resolved: ResolvedPreset = {
      schema: "slop.preset-resolved/1",
      id: root.id, name: root.name, version: root.version, kind: root.kind,
      extensions: [...state.extensions].sort(),
      semantics: state.semantics, missingSemantics,
      mappings, liftCalls: state.liftCalls, emitCalls: state.emitCalls,
      conformance: state.conformance, draft: state.draft || missingSemantics.length > 0,
      constituents: state.constituents,
      unconfirmed: mappings.filter((m) => !m.provenance.confirmed).map((m) => m.key),
      notes: state.notes, hash: "",
    };
    resolved.hash = presetHash(resolved as unknown as PresetPackage);
    return resolved;
  }

  /** Structured explain: resolved tables with per-entry provenance. */
  explain(refOrPkg: string | PresetPackage,
          opts: { mixins?: string[]; overrides?: MappingEntry[] } = {}): ResolvedPreset {
    return this.compose(refOrPkg, { ...opts, allowIncomplete: true });
  }

  formatExplain(refOrPkg: string | PresetPackage,
                opts: { mixins?: string[]; overrides?: MappingEntry[] } = {}): string {
    const r = this.explain(refOrPkg, opts);
    const lines = [
      `${r.id}@${r.version} (${r.kind}, conformance ${r.conformance}${r.draft ? ", DRAFT" : ""}, hash ${r.hash})`,
      `constituents: ${r.constituents.join(" + ")}`,
      `extensions: ${r.extensions.map((e) => "." + e).join(" ") || "(none)"}`,
      `semantics: ${SEMANTICS_KEYS.map((k) => `${k}=${r.semantics[k] ?? "UNDECLARED"}`).join(" ")}`,
      `mappings (${r.mappings.length}${r.unconfirmed.length ? `, ${r.unconfirmed.length} unconfirmed` : ""}):`,
      ...r.mappings.map((m) =>
        `  ${m.key} -> ${m.target} [${m.tier}] from ${m.origin}` +
        ` provenance=${m.provenance.source}${m.provenance.confirmed ? "" : " UNCONFIRMED"}` +
        (m.confidence !== undefined ? ` confidence=${m.confidence.toFixed(2)}` : "") +
        (m.overriddenFrom?.length ? ` overrides ${m.overriddenFrom.join(", ")}` : "")),
      ...r.notes.map((n) => `note: ${n}`),
    ];
    if (r.missingSemantics.length)
      lines.push(`warning: semantics undeclared (${r.missingSemantics.join(", ")}) — not a usable language preset yet`);
    if (r.unconfirmed.length)
      lines.push(`warning: unconfirmed entries (${r.unconfirmed.join(", ")}) — planner use beyond parse/stitch is gated`);
    return lines.join("\n");
  }

  /** ADR-02.4 gate: conformance level + unconfirmed entries bound planner rights. */
  canUse(resolved: ResolvedPreset, use: PlannerUse): { ok: boolean; reasons: string[] } {
    const reasons: string[] = [];
    const min = USE_MIN_LEVEL[use];
    if (LEVEL_RANK[resolved.conformance] < LEVEL_RANK[min])
      reasons.push(`${presetPin(resolved)} is ${resolved.conformance}; "${use}" requires ${min}`);
    if (LEVEL_RANK[min] > 0 && resolved.unconfirmed.length)
      reasons.push(`unconfirmed mapping entries (${resolved.unconfirmed.join(", ")}) cannot drive "${use}" — confirm + fixture them first`);
    if (LEVEL_RANK[min] > 0 && resolved.missingSemantics.length)
      reasons.push(`semantics undeclared (${resolved.missingSemantics.join(", ")})`);
    return { ok: reasons.length === 0, reasons };
  }

  assertCanUse(resolved: ResolvedPreset, use: PlannerUse): void {
    const { ok, reasons } = this.canUse(resolved, use);
    if (!ok) throw new PresetCompileError(reasons.map((message) =>
      ({ code: "SLOP-REG-010", preset: presetPin(resolved), message })));
  }
}

/**
 * Adapt an executable LanguagePreset (src/preset.ts) into a declarative
 * package: semantics + extensions carry over, lift/emit call tables
 * become mapping entries. Lift/emit code itself stays in preset.ts.
 */
export function packageFromLanguagePreset(
  preset: LanguagePreset,
  opts: { version: string; conformance?: ConformanceLevel; mappings?: MappingEntry[] },
): PresetPackage {
  const callMappings: MappingEntry[] = [
    ...Object.entries(preset.liftCalls ?? {}).map(([k, v]): MappingEntry =>
      ({ key: `liftCall/${k}`, target: v, tier: "T1", note: "stdlib call rename into IR-neutral name" })),
    ...Object.entries(preset.emitCalls ?? {}).map(([k, v]): MappingEntry =>
      ({ key: `emitCall/${k}`, target: v, tier: "T1", note: "IR-neutral call rename into this language" })),
  ];
  return {
    schema: "slop.preset-package/1",
    id: preset.id, name: preset.name, version: opts.version, kind: "language",
    extensions: preset.extensions, semantics: preset.semantics,
    mappings: [...callMappings, ...(opts.mappings ?? [])],
    liftCalls: preset.liftCalls, emitCalls: preset.emitCalls,
    conformance: opts.conformance ?? "P1",
  };
}

/**
 * Preset-gap report (ADR-02.4): constructs observed in real code that
 * this preset has no mapping for, ranked by frequency. Unmapped means
 * refusal + a ranked backlog entry, never a guess.
 */
export function presetGapReport(
  resolved: ResolvedPreset,
  observed: { construct: string; count: number }[],
): { unmapped: { construct: string; count: number }[]; mapped: string[]; coverage: number } {
  const keys = new Set(resolved.mappings.map((m) => m.key));
  const unmapped = observed.filter((o) => !keys.has(o.construct))
    .sort((a, b) => b.count - a.count || a.construct.localeCompare(b.construct));
  const total = observed.reduce((n, o) => n + o.count, 0);
  const covered = total - unmapped.reduce((n, o) => n + o.count, 0);
  return {
    unmapped,
    mapped: observed.filter((o) => keys.has(o.construct)).map((o) => o.construct),
    coverage: total ? covered / total : 1,
  };
}

/** Shared default registry; tests and isolated tools use fresh instances. */
export const presetRegistry = new PresetRegistry();

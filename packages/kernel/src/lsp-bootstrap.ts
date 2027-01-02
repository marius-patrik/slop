// LSP bootstrap — harvest preset *proposals* from a language server
// (ADR-02.5). Input is plain JSON fixtures (initialize result,
// documentSymbol, semanticTokens, completion) so this runs offline
// with no server spawn; a live server can be reached only through an
// injected transport/spawner the caller supplies.
//
// Honesty contract, enforced in the output shape:
//   - LSP gives syntax/symbols/capabilities, NOT semantics. Nothing
//     here infers overflow/division/truthiness/null/async/memory;
//     the draft package is P0 + draft with semantics undeclared, and
//     composing it into a usable preset refuses until a human/agent
//     declares them (see preset-registry.ts).
//   - Every proposal carries provenance {source: lsp-harvest,
//     confirmed: false} and confidence < 1. Harvest never writes a
//     trusted entry; confirmProposals() is the explicit gate.
//   - Generated fixtures are unconfirmed stubs (expected: null),
//     never fixture evidence for tier tightening.
import type { LanguagePreset, Semantics } from "./preset";
import { presetFromSpec, type LanguageSpec } from "./spec";
import {
  PresetCompileError, SEMANTICS_KEYS,
  type MappingEntry, type PresetPackage, type PresetRegistry,
} from "./preset-registry";
// preset-definition does not import this module, so no cycle: the
// harvest -> definition bridge below derives from its schema.
import {
  IR_TYPE_KIND, packageFromDefinition, specFromDefinition,
  validateDefinition,
  type LanguageDefinition, type NodeMapEntry,
} from "./preset-definition";
// Framing stays canonical in lsp-client; its import of LspTransport
// from this module is type-only, so this is not a runtime cycle.
import { frameMessage, LspFrameParser } from "./lsp-client";

// ---------------------------------------------------------------- input

export type LspHarvestInput = {
  language: { id?: string; name: string; extensions?: string[] };
  server?: { name?: string; version?: string; command?: string };
  /** `initialize` result: { capabilities, serverInfo } (or bare capabilities). */
  initializeResult?: unknown;
  /** textDocument/documentSymbol result: DocumentSymbol[] | SymbolInformation[]. */
  documentSymbols?: unknown;
  /** textDocument/semanticTokens/full result: { data: number[] }. */
  semanticTokens?: unknown;
  /** Explicit legend override; default: capabilities.semanticTokensProvider.legend. */
  semanticTokensLegend?: { tokenTypes: string[]; tokenModifiers?: string[] };
  /** textDocument/completion result: CompletionItem[] | { items: [...] }. */
  completion?: unknown;
  /** Source snippets the symbols/tokens were harvested from. */
  fixtures?: { name: string; source: string }[];
  /** textDocument/hover results: [{contents}] — type/signature evidence. */
  hovers?: unknown;
  /** textDocument/signatureHelp result: {signatures:[{label,parameters}]}. */
  signatureHelp?: unknown;
  /** publishDiagnostics payloads: [{uri, diagnostics:[{code,source,message,severity}]}].
   *  Error codes become preset diagnostic vocabulary (§7A.3). */
  diagnostics?: unknown;
  /** textDocument/definition + references results (symbol identity). */
  definitions?: unknown;
  references?: unknown;
};

export type LspWarning = { code: string; message: string };

export type ProposalClassification = "capability" | "symbol" | "syntax" | "keyword" | "type" | "call" | "diagnostic" | "signature";

export type PresetMappingProposal = MappingEntry & {
  provenance: { source: string; confirmed: false; ref?: string };
  confidence: number;
  evidence: string[];
  classification: ProposalClassification;
};

export type HarvestFixture = {
  name: string;
  kind: "source" | "proposal-stub";
  input: string;
  /** Always null for stubs: expected behaviour is unconfirmed. */
  expected: string | null;
  status: "provided" | "unconfirmed";
};

export type LspBootstrapResult = {
  schema: "slop.lsp-bootstrap/1";
  language: { id: string; name: string; extensions: string[] };
  server: { name?: string; version?: string; command?: string };
  capabilities: Record<string, boolean>;
  proposals: PresetMappingProposal[];
  /** Keyword/spec hints the evidence supports; absent = no evidence. */
  specDraft: Partial<LanguageSpec>;
  /** LanguageSpec fields still missing before presetFromSpec can run. */
  specMissing: string[];
  /** P0 draft package: proposals as mappings, semantics undeclared. */
  packageDraft: PresetPackage;
  fixtures: HarvestFixture[];
  warnings: LspWarning[];
  honesty: {
    syntaxNotSemantics: true;
    semanticsDeclared: false;
    confirmed: false;
    note: string;
  };
};

// ---------------------------------------------------------------- tables

/** LSP SymbolKind (1-based) -> IR construct. */
const SYMBOL_KIND: Record<number, { name: string; key: string; target: string }> = {
  1: { name: "File", key: "decl/module", target: "ir:module" },
  2: { name: "Module", key: "decl/module", target: "ir:module" },
  3: { name: "Namespace", key: "decl/module", target: "ir:module" },
  4: { name: "Package", key: "decl/import", target: "ir:import" },
  5: { name: "Class", key: "decl/struct", target: "ir:struct" },
  6: { name: "Method", key: "decl/fn", target: "ir:fn" },
  7: { name: "Property", key: "decl/field", target: "ir:struct-field" },
  8: { name: "Field", key: "decl/field", target: "ir:struct-field" },
  9: { name: "Constructor", key: "decl/fn", target: "ir:fn" },
  10: { name: "Enum", key: "decl/enum", target: "ir:enum" },
  11: { name: "Interface", key: "decl/struct", target: "ir:struct" },
  12: { name: "Function", key: "decl/fn", target: "ir:fn" },
  13: { name: "Variable", key: "stmt/let", target: "ir:let" },
  14: { name: "Constant", key: "decl/const", target: "ir:const" },
  15: { name: "String", key: "expr/string", target: "ir:string" },
  16: { name: "Number", key: "expr/number", target: "ir:number" },
  17: { name: "Boolean", key: "expr/bool", target: "ir:bool" },
  18: { name: "Array", key: "expr/array", target: "ir:array" },
  19: { name: "Object", key: "expr/map", target: "ir:map" },
  20: { name: "Key", key: "expr/map-key", target: "ir:map-key" },
  21: { name: "Null", key: "expr/null", target: "ir:null" },
  22: { name: "EnumMember", key: "decl/enum-variant", target: "ir:enum-variant" },
  23: { name: "Struct", key: "decl/struct", target: "ir:struct" },
  24: { name: "Event", key: "decl/native", target: "ir:native" },
  25: { name: "Operator", key: "expr/operator", target: "ir:binary" },
  26: { name: "TypeParameter", key: "type/param", target: "ir:named-type" },
};

/** LSP CompletionItemKind (1-based) names; only kinds we map are listed. */
const COMPLETION_KIND: Record<number, string> = {
  1: "Text", 2: "Method", 3: "Function", 4: "Constructor", 5: "Field",
  6: "Variable", 7: "Class", 8: "Interface", 9: "Module", 10: "Property",
  14: "Keyword", 15: "Snippet", 21: "Constant", 22: "Struct", 25: "TypeParameter",
};

/** Standard semantic token types -> IR construct (syntax only). */
const TOKEN_TYPE_TARGET: Record<string, string> = {
  namespace: "ir:module", type: "ir:named-type", class: "ir:struct",
  enum: "ir:enum", interface: "ir:struct", struct: "ir:struct",
  typeParameter: "ir:named-type", parameter: "ir:param", variable: "ir:let",
  property: "ir:struct-field", enumMember: "ir:enum-variant",
  event: "ir:native", function: "ir:fn", method: "ir:fn",
  macro: "ir:native", keyword: "syntax:keyword", modifier: "syntax:modifier",
  comment: "ir:comment", string: "ir:string", number: "ir:number",
  regexp: "ir:native", operator: "ir:binary", decorator: "syntax:decorator",
};

/** Keyword-heuristic tables: prior knowledge, labelled as such, low confidence. */
const FN_KEYWORDS = ["fun", "func", "fn", "function", "def", "sub", "proc"];
const LET_CONST_KEYWORDS = ["val", "const", "final", "let"];
const LET_VAR_KEYWORDS = ["var", "let", "mut", "mutable"];
const PRINT_CALLS = ["println", "print", "printf", "echo", "puts", "Console.WriteLine", "System.out.println"];
const TYPE_NAMES: Record<string, keyof LanguageSpec["types"]> = {
  Int: "int", Integer: "int", int: "int", i32: "int", i64: "int", Long: "int", long: "int",
  Double: "float", double: "float", Float: "float", float: "float", f32: "float", f64: "float",
  Boolean: "bool", boolean: "bool", Bool: "bool", bool: "bool",
  String: "string", string: "string", str: "string",
  Unit: "void", Void: "void", void: "void", Any: "any", any: "any", Object: "any",
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

// ---------------------------------------------------------------- decode

export type DecodedSemanticToken = {
  line: number; character: number; length: number;
  type: string; modifiers: string[];
};

/** Decode LSP delta-encoded semantic tokens (5 ints per token). */
export function decodeSemanticTokens(
  data: unknown,
  legend: { tokenTypes: string[]; tokenModifiers?: string[] },
): { tokens: DecodedSemanticToken[]; warnings: LspWarning[] } {
  const warnings: LspWarning[] = [];
  const tokens: DecodedSemanticToken[] = [];
  if (!Array.isArray(data) || data.some((n) => typeof n !== "number")) {
    warnings.push({ code: "SLOP-LSP-003", message: "semanticTokens.data is not a number array; ignored" });
    return { tokens, warnings };
  }
  if (data.length % 5 !== 0)
    warnings.push({ code: "SLOP-LSP-003",
      message: `semanticTokens.data length ${data.length} is not a multiple of 5; trailing ints ignored` });
  let line = 0, character = 0;
  for (let i = 0; i + 4 < data.length; i += 5) {
    const [dLine, dChar, length, typeIdx, modBits] = data.slice(i, i + 5) as number[];
    line += dLine;
    character = dLine === 0 ? character + dChar : dChar;
    const type = legend.tokenTypes[typeIdx];
    if (type === undefined) {
      warnings.push({ code: "SLOP-LSP-003",
        message: `semantic token at ${line}:${character} has type index ${typeIdx} outside legend (${legend.tokenTypes.length} types); skipped` });
      continue;
    }
    const modifiers = (legend.tokenModifiers ?? []).filter((_, bit) => (modBits & (1 << bit)) !== 0);
    tokens.push({ line, character, length, type, modifiers });
  }
  return { tokens, warnings };
}

type FlatSymbol = { name: string; kind: number; detail?: string; path: string };

function flattenSymbols(raw: unknown, warnings: LspWarning[]): FlatSymbol[] {
  const out: FlatSymbol[] = [];
  const walk = (items: unknown[], prefix: string) => {
    for (const item of items) {
      if (!isObj(item) || typeof item.name !== "string" || typeof item.kind !== "number") {
        warnings.push({ code: "SLOP-LSP-002", message: "documentSymbol entry without name/kind skipped" });
        continue;
      }
      const path = prefix ? `${prefix}.${item.name}` : item.name;
      out.push({ name: item.name, kind: item.kind,
        detail: typeof item.detail === "string" ? item.detail : undefined, path });
      walk(asArray(item.children), path); // DocumentSymbol hierarchy; SymbolInformation has none
    }
  };
  walk(asArray(raw), "");
  return out;
}

function capabilityMatrix(init: unknown): { caps: Record<string, boolean>; legend?: { tokenTypes: string[]; tokenModifiers?: string[] }; serverInfo?: { name?: string; version?: string } } {
  const root = isObj(init) ? init : {};
  const rawCaps = isObj(root.capabilities) ? root.capabilities : root;
  const has = (k: string) => rawCaps[k] !== undefined && rawCaps[k] !== false;
  const caps: Record<string, boolean> = {
    documentSymbol: has("documentSymbolProvider"),
    semanticTokens: has("semanticTokensProvider"),
    completion: has("completionProvider"),
    hover: has("hoverProvider"),
    definition: has("definitionProvider"),
    references: has("referencesProvider"),
    rename: has("renameProvider"),
    formatting: has("documentFormattingProvider"),
    diagnostics: has("diagnosticProvider"),
    signatureHelp: has("signatureHelpProvider"),
  };
  const stp = isObj(rawCaps.semanticTokensProvider) ? rawCaps.semanticTokensProvider : undefined;
  const legendRaw = stp && isObj(stp.legend) ? stp.legend : undefined;
  const legend = legendRaw && Array.isArray(legendRaw.tokenTypes)
    ? { tokenTypes: legendRaw.tokenTypes.filter((t): t is string => typeof t === "string"),
        tokenModifiers: asArray(legendRaw.tokenModifiers).filter((t): t is string => typeof t === "string") }
    : undefined;
  const si = isObj(root.serverInfo) ? root.serverInfo : undefined;
  return { caps, legend, serverInfo: si
    ? { name: typeof si.name === "string" ? si.name : undefined,
        version: typeof si.version === "string" ? si.version : undefined }
    : undefined };
}

// ---------------------------------------------------------------- harvest

/**
 * Turn LSP JSON fixtures into unconfirmed preset mapping proposals,
 * a partial LanguageSpec draft, and a P0 draft preset package.
 * Deterministic: same input, same proposals, same confidences.
 */
export function bootstrapFromLsp(input: LspHarvestInput): LspBootstrapResult {
  if (!isObj(input) || !isObj(input.language) || typeof input.language.name !== "string")
    throw new PresetCompileError([{ code: "SLOP-LSP-001",
      message: "harvest input must be an object with language.name" }]);
  const warnings: LspWarning[] = [{
    code: "SLOP-LSP-000",
    message: "LSP harvest yields syntax/symbols/capabilities, not semantics: " +
      `${SEMANTICS_KEYS.join("/")} remain undeclared and must be authored + fixture-tested`,
  }];
  const { caps, legend: capLegend, serverInfo } = capabilityMatrix(input.initializeResult);
  if (!input.initializeResult)
    warnings.push({ code: "SLOP-LSP-001", message: "no initializeResult supplied; capability matrix is all-false" });
  const server = {
    name: input.server?.name ?? serverInfo?.name,
    version: input.server?.version ?? serverInfo?.version,
    command: input.server?.command,
  };
  const serverRef = [server.name, server.version].filter(Boolean).join(" ") || undefined;

  // Proposal aggregation: same key+target from several evidence kinds
  // merges, confidence rises slightly, never reaches 1 (unconfirmed).
  const byKeyTarget = new Map<string, PresetMappingProposal>();
  const propose = (p: Omit<PresetMappingProposal, "provenance" | "tier"> & { heuristic?: boolean; source?: string }) => {
    const id = `${p.key}\0${p.target}`;
    const prev = byKeyTarget.get(id);
    if (prev) {
      prev.evidence = [...new Set([...prev.evidence, ...p.evidence])].slice(0, 8);
      prev.confidence = Math.min(0.95, Math.max(prev.confidence, p.confidence) + 0.05);
      return;
    }
    byKeyTarget.set(id, {
      key: p.key, target: p.target, tier: "T1", // harvested = bridged until fixtures prove T0
      confidence: Math.min(0.95, p.confidence), evidence: p.evidence.slice(0, 8),
      classification: p.classification, note: p.note,
      provenance: {
        source: p.source ?? (p.heuristic
          ? "lsp-harvest+keyword-heuristic" : "lsp-harvest"),
        confirmed: false, ref: serverRef,
      },
    });
  };

  for (const [cap, present] of Object.entries(caps))
    if (present) propose({ key: `capability/${cap}`, target: "lsp:available", confidence: 0.9,
      classification: "capability", evidence: [`initialize capabilities: ${cap}Provider present`] });

  // documentSymbol -> decl/stmt mapping candidates
  const symbols = flattenSymbols(input.documentSymbols, warnings);
  const symbolCounts = new Map<string, { count: number; examples: string[] }>();
  for (const s of symbols) {
    const mapped = SYMBOL_KIND[s.kind];
    if (!mapped) {
      warnings.push({ code: "SLOP-LSP-002", message: `unknown SymbolKind ${s.kind} for "${s.path}"; skipped` });
      continue;
    }
    const agg = symbolCounts.get(mapped.key) ?? { count: 0, examples: [] };
    agg.count++; if (agg.examples.length < 3) agg.examples.push(s.path);
    symbolCounts.set(mapped.key, agg);
    propose({ key: mapped.key, target: mapped.target, confidence: 0.75, classification: "symbol",
      evidence: [`documentSymbol ${mapped.name} "${s.path}"${s.detail ? ` detail="${s.detail}"` : ""}`] });
  }

  // semanticTokens -> syntax mapping candidates
  const legend = input.semanticTokensLegend ?? capLegend;
  const tokenData = isObj(input.semanticTokens) ? input.semanticTokens.data : undefined;
  if (tokenData !== undefined && !legend)
    warnings.push({ code: "SLOP-LSP-003",
      message: "semanticTokens supplied without a legend (capabilities or explicit); cannot decode, ignored" });
  if (tokenData !== undefined && legend) {
    const { tokens, warnings: tw } = decodeSemanticTokens(tokenData, legend);
    warnings.push(...tw);
    const counts = new Map<string, number>();
    for (const t of tokens) counts.set(t.type, (counts.get(t.type) ?? 0) + 1);
    for (const [type, count] of [...counts].sort())
      propose({ key: `token/${type}`, target: TOKEN_TYPE_TARGET[type] ?? "ir:native",
        confidence: TOKEN_TYPE_TARGET[type] ? 0.7 : 0.4, classification: "syntax",
        evidence: [`semanticTokens: ${count} "${type}" token(s)`],
        note: TOKEN_TYPE_TARGET[type] ? undefined : "non-standard token type; native until mapped by hand" });
  }

  // completion -> keywords, print call, type names
  const completionItems = asArray(isObj(input.completion) ? input.completion.items : input.completion);
  const keywords = new Set<string>(), typeLabels = new Set<string>();
  // Declared-detail annotations: a definition-generated server marks
  // completion items with detail "slop-spec:<field>" (or
  // "slop-spec:type:<kind>") stating the spec role of the label.
  // That is explicit server declaration, not a keyword heuristic, so
  // it outranks heuristic guesses below — but it is still harvest
  // evidence, unconfirmed like everything else here. Real servers'
  // signature details never match the anchored pattern.
  const declared = new Map<string, string>();
  let printCandidate: string | undefined, skippedItems = 0;
  for (const item of completionItems) {
    if (!isObj(item) || typeof item.label !== "string") { skippedItems++; continue; }
    const kindName = typeof item.kind === "number" ? COMPLETION_KIND[item.kind] : undefined;
    const label = item.label.trim();
    const detailMatch = typeof item.detail === "string"
      ? /^slop-spec:(fn|letConst|letVar|print|trueLit|falseLit|nullLit|type:(?:int|float|bool|string|void|any))$/
          .exec(item.detail.trim())
      : null;
    if (detailMatch && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(label))
      declared.set(detailMatch[1]!, label);
    if (kindName === "Keyword") keywords.add(label);
    if (kindName && ["Class", "Struct", "Interface", "TypeParameter"].includes(kindName)) typeLabels.add(label);
    if ((kindName === "Function" || kindName === "Method") && PRINT_CALLS.includes(label))
      printCandidate ??= label;
    if (kindName === "Function" || kindName === "Method")
      propose({ key: `call/${label}`, target: `call:${label}`, confidence: 0.5, classification: "call",
        evidence: [`completion ${kindName} "${label}"${typeof item.detail === "string" ? ` detail="${item.detail}"` : ""}`],
        note: "stdlib surface candidate; effect/semantics unknown from completion alone" });
  }
  if (skippedItems)
    warnings.push({ code: "SLOP-LSP-004", message: `${skippedItems} completion item(s) without a label skipped` });

  // Keyword heuristics over completion keywords (+ symbol details for types)
  const pickKeyword = (table: string[], field: string): string | undefined => {
    if (declared.has(field)) return undefined; // declared detail below
    const hit = table.find((k) => keywords.has(k));
    if (hit) propose({ key: `keyword/${field}`, target: hit, confidence: 0.55, heuristic: true,
      classification: "keyword", evidence: [`completion keyword "${hit}" matches known ${field} keywords`] });
    return hit;
  };
  let fn = pickKeyword(FN_KEYWORDS, "fn");
  let letConst = pickKeyword(LET_CONST_KEYWORDS, "letConst");
  let letVar = pickKeyword(LET_VAR_KEYWORDS, "letVar");
  let trueLit = keywords.has("true") ? "true" : undefined;
  let falseLit = keywords.has("false") ? "false" : undefined;
  let nullLit = ["null", "nil", "None", "none", "undefined"].find((k) => keywords.has(k));
  for (const [field, lit] of [["trueLit", trueLit], ["falseLit", falseLit], ["nullLit", nullLit]] as const)
    if (lit && !declared.has(field)) propose({ key: `keyword/${field}`, target: lit, confidence: 0.6, heuristic: true,
      classification: "keyword", evidence: [`completion keyword "${lit}"`] });
  if (printCandidate && !declared.has("print"))
    propose({ key: "call/print", target: printCandidate, confidence: 0.65, heuristic: true,
      classification: "call", evidence: [`completion offers "${printCandidate}"`] });

  // Declared detail outranks heuristics: the server stated the role.
  // A disagreement is named, never silently merged.
  const declaredField = (field: string, heuristic: string | undefined,
      key: string, classification: ProposalClassification) => {
    const label = declared.get(field);
    if (!label) return heuristic;
    if (heuristic && heuristic !== label)
      warnings.push({ code: "SLOP-LSP-008",
        message: `declared detail for "${field}" is "${label}", ` +
          `keyword heuristic guessed "${heuristic}" — declared wins, author must adjudicate` });
    propose({ key, target: label, confidence: 0.8, classification,
      source: "lsp-harvest+declared-detail",
      evidence: [`completion "${label}" detail="slop-spec:${field}" (server-declared spec role)`] });
    return label;
  };
  fn = declaredField("fn", fn, "keyword/fn", "keyword");
  letConst = declaredField("letConst", letConst, "keyword/letConst", "keyword");
  letVar = declaredField("letVar", letVar, "keyword/letVar", "keyword");
  trueLit = declaredField("trueLit", trueLit, "keyword/trueLit", "keyword");
  falseLit = declaredField("falseLit", falseLit, "keyword/falseLit", "keyword");
  nullLit = declaredField("nullLit", nullLit, "keyword/nullLit", "keyword");
  printCandidate = declaredField("print", printCandidate, "call/print", "call");

  const types: LanguageSpec["types"] = {};
  for (const [field, label] of declared) {
    if (!field.startsWith("type:")) continue;
    const irKind = field.slice("type:".length) as keyof LanguageSpec["types"];
    types[irKind] = label;
    propose({ key: `type/${irKind}`, target: label, confidence: 0.8,
      classification: "type", source: "lsp-harvest+declared-detail",
      evidence: [`completion "${label}" detail="slop-spec:${field}" (server-declared spec role)`] });
  }
  const detailTypes = symbols.flatMap((s) => (s.detail ?? "").match(/[A-Za-z][A-Za-z0-9]*/g) ?? []);
  for (const label of [...typeLabels, ...detailTypes]) {
    const irKind = TYPE_NAMES[label];
    if (irKind && !types[irKind]) {
      types[irKind] = label;
      propose({ key: `type/${irKind}`, target: label, confidence: 0.6, heuristic: true,
        classification: "type", evidence: [`type name "${label}" seen in completion/symbol detail`] });
    }
  }

  // hover + signatureHelp -> type/signature evidence (§7A.3: hover over
  // stdlib surface gives type-mapping + effect candidates). Hover text
  // is server prose/markdown; we extract type-shaped names only and
  // label the rest as evidence, never as parsed truth.
  const hoverTexts = asArray(input.hovers).flatMap((h) => {
    if (!isObj(h)) return [];
    const c = h.contents;
    if (typeof c === "string") return [c];
    if (isObj(c) && typeof c.value === "string") return [c.value];
    return asArray(c).flatMap((p) =>
      typeof p === "string" ? [p]
      : isObj(p) && typeof p.value === "string" ? [p.value] : []);
  });
  for (const text of hoverTexts.slice(0, 64)) {
    for (const name of text.match(/[A-Z][A-Za-z0-9]*/g) ?? []) {
      const irKind = TYPE_NAMES[name];
      if (irKind && !types[irKind]) {
        types[irKind] = name;
        propose({ key: `type/${irKind}`, target: name, confidence: 0.65, heuristic: true,
          classification: "type", evidence: [`hover mentions type "${name}"`] });
      }
    }
  }
  const signatures = asArray(isObj(input.signatureHelp) ? input.signatureHelp.signatures : []);
  for (const sig of signatures) {
    if (!isObj(sig) || typeof sig.label !== "string") continue;
    const fnName = /^([A-Za-z_][A-Za-z0-9_.]*)\s*\(/.exec(sig.label)?.[1];
    if (fnName)
      propose({ key: `call/${fnName}`, target: `call:${fnName}`, confidence: 0.7,
        classification: "signature",
        evidence: [`signatureHelp "${sig.label.slice(0, 120)}"`],
        note: "signature shape is evidence; effects/semantics still author-declared" });
  }

  // diagnostics -> diagnostic vocabulary (§7A.3): codes the language
  // itself flags become preset entries; severity 1 on a fixture is
  // tier evidence against whatever construct produced it.
  const diagPayloads = asArray(input.diagnostics);
  const diagCounts = new Map<string, { count: number; example: string }>();
  for (const payload of diagPayloads) {
    for (const d of asArray(isObj(payload) ? payload.diagnostics : payload)) {
      if (!isObj(d) || typeof d.message !== "string") continue;
      const code = d.code !== undefined ? String(d.code) : "(no code)";
      const key = `${typeof d.source === "string" ? d.source : "lsp"}:${code}`;
      const agg = diagCounts.get(key) ?? { count: 0, example: d.message };
      agg.count++; diagCounts.set(key, agg);
    }
  }
  for (const [key, agg] of [...diagCounts].sort())
    propose({ key: `diagnostic/${key}`, target: "diagnostic:known", confidence: 0.8,
      classification: "diagnostic",
      evidence: [`${agg.count} diagnostic(s), e.g. "${agg.example.slice(0, 120)}"`],
      note: "diagnostic vocabulary; emitted code must be clean or carry these in its loss report" });

  // definition/references: symbol identity across files (§7A.3). Count
  // only — identity proves renames/moves, it maps no construct.
  const defCount = asArray(input.definitions).length;
  const refCount = asArray(input.references).length;
  if (defCount || refCount)
    propose({ key: "capability/symbol-identity", target: "lsp:available", confidence: 0.85,
      classification: "capability",
      evidence: [`definition x${defCount}, references x${refCount} resolved by server`] });

  // One mapping per key in the draft package: if evidence proposes two
  // targets for one key (e.g. completion offers both print + println),
  // keep the higher-confidence proposal and name the dropped one.
  const bestByKey = new Map<string, PresetMappingProposal>();
  for (const p of byKeyTarget.values()) {
    const prev = bestByKey.get(p.key);
    if (!prev) { bestByKey.set(p.key, p); continue; }
    const [keep, drop] = p.confidence > prev.confidence ? [p, prev] : [prev, p];
    bestByKey.set(p.key, keep);
    warnings.push({ code: "SLOP-LSP-008",
      message: `conflicting proposals for "${p.key}": kept "${keep.target}" ` +
        `(confidence ${keep.confidence.toFixed(2)}), dropped "${drop.target}" ` +
        `(${drop.confidence.toFixed(2)}) — author must adjudicate` });
  }
  const proposals = [...bestByKey.values()]
    .sort((a, b) => a.key.localeCompare(b.key) || a.target.localeCompare(b.target));

  const extensions = (input.language.extensions ?? []).map((e) => e.replace(/^\./, "").toLowerCase());
  const specDraft: Partial<LanguageSpec> = {
    name: input.language.name, extensions,
    ...(fn ? { fn } : {}), ...(letConst ? { letConst } : {}), ...(letVar ? { letVar } : {}),
    ...(printCandidate ? { print: printCandidate } : {}),
    ...(trueLit ? { trueLit } : {}), ...(falseLit ? { falseLit } : {}), ...(nullLit ? { nullLit } : {}),
    ...(Object.keys(types).length ? { types } : {}),
  };
  const requiredSpecFields = ["name", "extensions", "fn", "letConst", "letVar", "print",
    "trueLit", "falseLit", "nullLit", "types", "semantics"] as const;
  const specMissing = requiredSpecFields.filter((f) =>
    f === "semantics" ? true // never inferred from LSP, always author-supplied
    : f === "extensions" ? !extensions.length
    : specDraft[f] === undefined);

  const slug = input.language.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  const packageDraft: PresetPackage = {
    schema: "slop.preset-package/1",
    id: input.language.id ?? `lang/${slug}`,
    name: input.language.name, version: "0.1.0", kind: "language",
    extensions, semantics: {}, draft: true, conformance: "P0",
    description: `LSP-harvest draft${serverRef ? ` from ${serverRef}` : ""}; unconfirmed proposals, semantics undeclared`,
    mappings: proposals.map(({ classification: _c, ...m }) => m),
    ...(server.command || server.version
      ? { lsp: { command: server.command, versionPin: server.version } } : {}),
  };

  const fixtures: HarvestFixture[] = [
    ...(input.fixtures ?? []).map((f): HarvestFixture =>
      ({ name: f.name, kind: "source", input: f.source, expected: null, status: "provided" })),
    ...proposals.map((p): HarvestFixture => ({
      name: `lsp/${p.key}`, kind: "proposal-stub",
      input: p.evidence[0] ?? p.key, expected: null, status: "unconfirmed",
    })),
  ];

  return {
    schema: "slop.lsp-bootstrap/1",
    language: { id: packageDraft.id, name: input.language.name, extensions },
    server, capabilities: caps, proposals, specDraft, specMissing,
    packageDraft, fixtures, warnings,
    honesty: {
      syntaxNotSemantics: true, semanticsDeclared: false, confirmed: false,
      note: "Proposals are syntax/symbol/capability evidence only. Semantics must be " +
        "declared by a human/agent and proven by fixtures before this preset can " +
        "compose, lower, or transform (P0 draft, all entries unconfirmed).",
    },
  };
}

/** Parse a harvest fixture file's JSON text; bad JSON is a compile-style error. */
export function parseLspHarvestJson(text: string): LspHarvestInput {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch (e) {
    throw new PresetCompileError([{ code: "SLOP-LSP-001",
      message: `invalid harvest JSON: ${e instanceof Error ? e.message : String(e)}` }]);
  }
  if (!isObj(parsed))
    throw new PresetCompileError([{ code: "SLOP-LSP-001", message: "harvest JSON must be an object" }]);
  return parsed as LspHarvestInput;
}

// ---------------------------------------------------------------- confirm

/**
 * The explicit trust gate: mark proposals confirmed (all, or named
 * keys). Returns a new package; conformance stays P0 — confirmation
 * is not fixture evidence. Semantics are still the author's job.
 */
export function confirmProposals(
  pkg: PresetPackage,
  opts: { keys?: string[]; confirmer: string },
): PresetPackage {
  const keys = opts.keys ? new Set(opts.keys) : null;
  const known = new Set((pkg.mappings ?? []).map((m) => m.key));
  const unknown = [...(keys ?? [])].filter((k) => !known.has(k));
  if (unknown.length)
    throw new PresetCompileError([{ code: "SLOP-LSP-005", preset: pkg.id,
      message: `cannot confirm unknown mapping keys: ${unknown.join(", ")}` }]);
  return {
    ...structuredClone(pkg),
    mappings: (pkg.mappings ?? []).map((m) =>
      !keys || keys.has(m.key)
        ? { ...m, provenance: { source: m.provenance?.source ?? "lsp-harvest",
            confirmed: true, ref: `confirmed by ${opts.confirmer}` } }
        : m),
  };
}

/** Register a harvest draft in a registry (draft rules apply). */
export function registerHarvestDraft(registry: PresetRegistry, result: LspBootstrapResult): PresetPackage {
  return registry.registerDraft(result.packageDraft);
}

// ---------------------------------------------------------------- spec bridge

/**
 * Complete a harvest spec draft with author-supplied fields.
 * `semantics` is required and never defaulted — that refusal is the point.
 */
export function buildLanguageSpec(
  result: LspBootstrapResult,
  overrides: Partial<LanguageSpec> & { semantics: Semantics },
): LanguageSpec {
  const merged = { ...result.specDraft, ...overrides } as Partial<LanguageSpec>;
  const missing = (["name", "extensions", "fn", "letConst", "letVar", "print",
    "trueLit", "falseLit", "nullLit", "types", "semantics"] as const)
    .filter((f) => merged[f] === undefined || (f === "extensions" && !merged.extensions?.length));
  if (missing.length)
    throw new PresetCompileError([{ code: "SLOP-LSP-006", preset: result.language.id,
      message: `spec draft incomplete; author must supply: ${missing.join(", ")} ` +
        `(harvest supplied: ${Object.keys(result.specDraft).join(", ") || "nothing"})` }]);
  return merged as LanguageSpec;
}

/**
 * Materialize a completed spec into an executable preset via the
 * existing presetFromSpec API. Side effect (documented, explicit):
 * registers globally in src/preset.ts under lang/<name>.
 */
export function materializeSpecPreset(
  result: LspBootstrapResult,
  overrides: Partial<LanguageSpec> & { semantics: Semantics },
): LanguagePreset {
  return presetFromSpec(buildLanguageSpec(result, overrides));
}

// ---------------------------------------------------------------- transport

/** Injected LSP transport — this module never spawns a server itself. */
export interface LspTransport {
  request(method: string, params?: unknown): Promise<unknown>;
  notify?(method: string, params?: unknown): void | Promise<void>;
  dispose?(): void | Promise<void>;
  /** Real clients (src/lsp-client.ts) collect publishDiagnostics. */
  waitDiagnostics?(uri: string, timeoutMs?: number): Promise<unknown[]>;
  diagnostics?(uri: string): unknown[];
}

export type LspServerSpawner = (command: string, args?: string[]) => Promise<LspTransport>;

/**
 * Harvest from a live server through an injected transport.
 * initialize failure is fatal; per-feature failures become warnings
 * (a server without semantic tokens still yields symbol proposals).
 * Caller owns the transport; it is not disposed here.
 */
export async function harvestViaTransport(
  transport: LspTransport,
  opts: {
    language: LspHarvestInput["language"];
    uri: string;
    source?: string;
    completionPosition?: { line: number; character: number };
    /** Positions to hover / signature-help / definition / references. */
    probePositions?: { line: number; character: number }[];
    languageId?: string;
    rootUri?: string | null;
    diagnosticsWaitMs?: number;
    server?: LspHarvestInput["server"];
  },
): Promise<LspBootstrapResult> {
  const initializeResult = await transport.request("initialize", {
    processId: null, rootUri: opts.rootUri ?? null,
    capabilities: {
      textDocument: {
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        semanticTokens: { requests: { full: true }, tokenTypes: [], tokenModifiers: [], formats: ["relative"] },
        completion: { completionItem: {} },
        hover: { contentFormat: ["markdown", "plaintext"] },
        signatureHelp: { signatureInformation: { parameterInformation: { labelOffsetSupport: true } } },
        definition: {}, references: {},
        publishDiagnostics: { relatedInformation: true },
      },
      workspace: { configuration: true },
    },
  });
  await transport.notify?.("initialized", {});
  if (opts.source !== undefined)
    await transport.notify?.("textDocument/didOpen", {
      textDocument: { uri: opts.uri, languageId: opts.languageId ?? "plaintext",
                      version: 1, text: opts.source },
    });
  const extraWarnings: LspWarning[] = [];
  const attempt = async (method: string, params: unknown): Promise<unknown> => {
    try { return await transport.request(method, params); }
    catch (e) {
      extraWarnings.push({ code: "SLOP-LSP-007",
        message: `${method} failed (${e instanceof Error ? e.message : String(e)}); continuing without it` });
      return undefined;
    }
  };
  const textDocument = { uri: opts.uri };
  const documentSymbols = await attempt("textDocument/documentSymbol", { textDocument });
  const semanticTokens = await attempt("textDocument/semanticTokens/full", { textDocument });
  const completion = await attempt("textDocument/completion",
    { textDocument, position: opts.completionPosition ?? { line: 0, character: 0 } });
  const hovers: unknown[] = [];
  let signatureHelp: unknown, definitions: unknown, references: unknown;
  for (const position of opts.probePositions ?? []) {
    const hover = await attempt("textDocument/hover", { textDocument, position });
    if (hover) hovers.push(hover);
    signatureHelp ??= await attempt("textDocument/signatureHelp", { textDocument, position });
    definitions ??= await attempt("textDocument/definition", { textDocument, position });
    references ??= await attempt("textDocument/references",
      { textDocument, position, context: { includeDeclaration: true } });
  }
  const diagnostics = transport.waitDiagnostics
    ? [{ uri: opts.uri,
         diagnostics: await transport.waitDiagnostics(opts.uri, opts.diagnosticsWaitMs ?? 5_000) }]
    : undefined;
  const result = bootstrapFromLsp({
    language: opts.language, server: opts.server, initializeResult,
    documentSymbols, semanticTokens, completion, hovers, signatureHelp,
    diagnostics, definitions, references,
    fixtures: opts.source ? [{ name: opts.uri, source: opts.source }] : undefined,
  });
  result.warnings.push(...extraWarnings);
  return result;
}

/** Spawn through the caller's spawner, harvest, always dispose. */
export async function harvestViaSpawner(
  spawner: LspServerSpawner,
  command: string,
  opts: Parameters<typeof harvestViaTransport>[1] & { args?: string[] },
): Promise<LspBootstrapResult> {
  const transport = await spawner(command, opts.args);
  try {
    return await harvestViaTransport(transport, { ...opts, server: { command, ...opts.server } });
  } finally {
    await transport.dispose?.();
  }
}

// ------------------------------------------------- definition bridge

export type DefinitionLspOptions = {
  /** External server command. Absent only when `generated` is true:
   *  the server was generated from a definition, no binary exists. */
  command?: string; args?: string[]; pin?: string; languageId?: string;
  generated?: boolean;
};

/**
 * Derive a draft LanguageDefinition from harvest proposals — the
 * default "add a language" starting point. What the harvest can
 * honestly supply becomes data; what it cannot stays visibly absent:
 *
 *   - nodeMap: decl/*, stmt/* and token/* proposals, each T1 with
 *     its confidence + evidence in the note (unconfirmed, never T0);
 *   - types: type/* proposals inverted to source-spelling -> ir:<kind>
 *     (width/precision unknown from a name, so ir:int not ir:i64),
 *     T1 object form for the same reason;
 *   - idioms.calls: only the print spelling, the one IR-neutral call
 *     the harvest identifies; other call/* proposals are stdlib
 *     surface candidates, not idiom mappings;
 *   - idioms.templates: {} — honestly empty. LSP yields no emission
 *     templates; emitTemplate() refuses per construct until an
 *     author writes them;
 *   - semantics: present only when the author supplies them in opts.
 *     Absent = draft (isDraft), exactly as preset-definition defines
 *     it; harvest never infers them.
 *
 * The two hooks name the standing author work so it travels with the
 * definition instead of living in a side document.
 */
export function definitionFromHarvest(
  result: LspBootstrapResult,
  opts?: { semantics?: Semantics; lsp?: DefinitionLspOptions },
): LanguageDefinition {
  const note = (p: PresetMappingProposal) =>
    `LSP harvest proposal, unconfirmed (confidence ${p.confidence.toFixed(2)}): ` +
    `${p.evidence[0] ?? p.key}`;
  const nodeMap: Record<string, NodeMapEntry> = {};
  const types: LanguageDefinition["types"] = {};
  const typeConflicts: string[] = [];
  let print: string | undefined;
  for (const p of result.proposals) {
    if (/^(decl|stmt|token)\//.test(p.key)) {
      nodeMap[p.key] = { to: p.target, tier: "T1", note: note(p) };
    } else if (p.key.startsWith("type/")) {
      // Proposal key is the IR kind (type/int), target the source
      // spelling (i32); the definition table is source -> IR.
      const to = `ir:${p.key.slice("type/".length)}`;
      if (types[p.target] === undefined)
        types[p.target] = { to, tier: "T1", note: note(p) };
      else
        typeConflicts.push(`"${p.target}" also proposed as ${to}; kept first`);
    } else if (p.key === "call/print") {
      print = p.target;
    }
  }
  print ??= result.specDraft.print;
  const lsp = opts?.lsp?.generated
    ? { generated: true, languageId: opts.lsp.languageId }
    : opts?.lsp?.command
      ? { command: opts.lsp.command, args: opts.lsp.args,
          pin: opts.lsp.pin, languageId: opts.lsp.languageId }
      : result.server.command
        ? { command: result.server.command, pin: result.server.version }
        : undefined;
  const def: LanguageDefinition = {
    schema: "slop.language-definition/1",
    id: result.language.id,
    name: result.language.name,
    version: result.packageDraft.version,
    identity: {
      extensions: result.language.extensions,
      ...(lsp ? { lsp } : {}),
    },
    syntax: {
      ...(result.capabilities.semanticTokens
        ? { grammar: "lsp:semantic-tokens" } : {}),
      nodeMap,
      unmappedDefault: "refuse",
    },
    ...(opts?.semantics ? { semantics: opts.semantics } : {}),
    types,
    idioms: {
      templates: {},
      ...(print ? { calls: { print } } : {}),
    },
    hooks: [
      { name: "harvest-unconfirmed",
        why: "nodeMap/types/calls derive from unconfirmed LSP proposals " +
          "(confidence < 1, provenance lsp-harvest); confirm each against " +
          "fixtures (confirmProposals) before trusting it as a mapping" +
          (typeConflicts.length
            ? `; type conflicts for the author to adjudicate: ${typeConflicts.join("; ")}`
            : "") },
      { name: "templates-authored",
        why: "LSP harvest supplies no emission templates, so idioms.templates " +
          "is honestly empty and emission refuses per construct until an " +
          "author writes templates proven by round-trip fixtures" },
    ],
    conformance: "P0",
  };
  // A definition with no extensions, a bad id, or partial author
  // semantics is not a draft, it is broken — refuse it here by name.
  validateDefinition(def);
  return def;
}

export type AddLanguageViaLspOptions =
  Parameters<typeof harvestViaTransport>[1] & {
    /** Author-declared semantics; absent keeps the definition a draft. */
    semantics?: Semantics;
    /** The server identity recorded in the definition (pin it). */
    lsp?: DefinitionLspOptions;
  };

export type AddLanguageViaLspResult = {
  result: LspBootstrapResult;
  definition: LanguageDefinition;
  packageDraft: PresetPackage;
  /** Author work the harvest cannot do, named in order. */
  nextSteps: string[];
};

/**
 * The default path for adding a language: harvest its own LSP server
 * through the injected transport, derive the draft definition and
 * registry package from the proposals, and name what remains author
 * work. Nothing here confirms a proposal, declares semantics, writes
 * a template, or invents a fixture expectation — those are the
 * nextSteps, and the package stays draft until they are done.
 * Caller owns the transport; it is not disposed here.
 */
export async function addLanguageViaLsp(
  transport: LspTransport,
  opts: AddLanguageViaLspOptions,
): Promise<AddLanguageViaLspResult> {
  const { semantics, lsp, ...harvestOpts } = opts;
  const result = await harvestViaTransport(transport, {
    ...harvestOpts,
    languageId: harvestOpts.languageId ?? lsp?.languageId,
    server: harvestOpts.server ?? (lsp?.generated
      ? { command: `slop-generated:${harvestOpts.language.id ?? harvestOpts.language.name}` }
      : lsp?.command
        ? { command: [lsp.command, ...(lsp.args ?? [])].join(" "),
            version: lsp.pin }
        : undefined),
  });
  const definition = definitionFromHarvest(result, { semantics, lsp });
  // packageFromDefinition stamps provenance "definition, confirmed";
  // for a harvest draft that would break this module's honesty
  // contract, so the draft package re-stamps every mapping as the
  // unconfirmed lsp-harvest proposal it actually is, and stays
  // draft even when the author already supplied semantics.
  const derived = packageFromDefinition(definition);
  const serverRef = [result.server.name, result.server.version]
    .filter(Boolean).join(" ") || undefined;
  const packageDraft: PresetPackage = {
    ...derived,
    draft: true,
    description: `LSP-harvest draft${serverRef ? ` from ${serverRef}` : ""}; ` +
      "unconfirmed proposals, templates unauthored" +
      (semantics ? "" : ", semantics undeclared"),
    mappings: (derived.mappings ?? []).map((m) => ({
      ...m,
      provenance: { source: "lsp-harvest", confirmed: false, ref: serverRef },
    })),
  };
  const specMissing = result.specMissing.filter((f) => f !== "semantics");
  const nextSteps = [
    semantics
      ? "prove the author-supplied semantics with fixtures; the harvest " +
        "supplied no evidence for them"
      : `declare semantics (${SEMANTICS_KEYS.join("/")}) from the language's ` +
        "own documentation; LSP harvest cannot infer them and the " +
        "definition stays a draft until they are authored",
    "author idioms.templates (harvest emits none; templates is {}), " +
      "proven by round-trip fixtures — emission refuses per construct " +
      "until then",
    `confirm or reject the ${result.proposals.length} unconfirmed harvest ` +
      "proposals (confirmProposals); nodeMap/types are T1 proposals, " +
      "not trusted entries",
    "write conformance fixtures with real expectations (harvest fixtures " +
      "are unconfirmed stubs, expected: null) and raise conformance " +
      "above P0 only on fixture evidence",
    ...(specMissing.length
      ? [`supply the spec fields harvest could not evidence: ${specMissing.join(", ")}`]
      : []),
    ...(lsp?.generated
      ? ["no external LSP binary exists for this language; the harvested " +
         "server was generated from the definition and is lexical only " +
         "(no parser, typechecker, or semantic diagnostics)"]
      : lsp?.pin
        ? []
        : ["pin the LSP server version (identity.lsp.pin) so re-harvests " +
           "are reproducible"]),
  ];
  return { result, definition, packageDraft, nextSteps };
}

// ------------------------------------------- definition -> preset/server
//
// The invented-language path: a language with no toolchain at all is
// still just a LanguageDefinition. presetFromDefinition derives the
// executable spec preset from its tables; createDefinitionLspServer
// generates a lexical LSP server from the same tables, which the
// add-language harvest above then reads back like any other server.
// Nothing language-specific lives in this code — swap the definition
// and the preset and server change with it.

/**
 * Derive the executable LanguagePreset from a definition: spec
 * fields via specFromDefinition, lift/emit via the generic spec
 * engine. Side effect (documented, explicit): registers globally in
 * src/preset.ts under lang/<name>, so the definition id must be
 * exactly that — a mismatch is a named refusal, not a silent rename.
 * A declared " -> " return arrow is normalised to ": " before the
 * spec lift's keyword pass, driven by idioms.retArrow as data.
 */
export function presetFromDefinition(def: LanguageDefinition): LanguagePreset {
  validateDefinition(def);
  const expectedId = `lang/${def.name.toLowerCase()}`;
  if (def.id !== expectedId)
    throw new Error(
      `SLOP-DEF-014 ${def.id}: presetFromDefinition refused, spec preset ` +
      `registers as ${expectedId}; rename the definition or materialize by hand`);
  const preset = presetFromSpec(specFromDefinition(def));
  if (def.idioms.calls) {
    preset.emitCalls = { ...def.idioms.calls };
    preset.liftCalls = Object.fromEntries(
      Object.entries(def.idioms.calls).map(([ir, spelling]) => [spelling, ir]));
  }
  if (def.idioms.retArrow?.includes("->")) {
    const lift = preset.lift.bind(preset);
    preset.lift = (source: string) => lift(source.replace(
      /\)\s*->\s*([A-Za-z_][\w<>[\], ]*?)\s*\{/g, "): $1 {"));
  }
  return preset;
}

export interface DefinitionLspServer {
  /** Feed one JSON-RPC message; get responses/notifications back. */
  handle(message: unknown): unknown[];
  readonly exited: boolean;
  readonly exitCode: number | null;
  readonly shutdownReceived: boolean;
}

export const DEFINITION_LSP_TOKEN_TYPES = [
  "keyword", "function", "struct", "enum", "interface", "variable", "type",
] as const;
export const DEFINITION_LSP_TOKEN_MODIFIERS = ["declaration", "readonly"] as const;

/** IR construct -> editor rendering for declaration keywords. */
const DECL_IR: Record<string, { symbolKind: number; tokenType: string }> = {
  "ir:fn": { symbolKind: 12, tokenType: "function" },
  "ir:struct": { symbolKind: 23, tokenType: "struct" },
  "ir:enum": { symbolKind: 10, tokenType: "enum" },
  "ir:const": { symbolKind: 14, tokenType: "variable" },
  "ir:let": { symbolKind: 13, tokenType: "variable" },
};

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Generate a lexical LSP server from a language definition — the
 * server for a language that has none (identity.lsp.generated).
 * Everything it knows derives from the definition tables: nodeMap
 * keywords spell declarations and refused constructs, idioms spell
 * fn/let/literals/print, types spell type names, emit syntax adds
 * its keywords. Completion items carry slop-spec:<field> detail so
 * the harvest can recover spec roles explicitly.
 *
 * Honest limit: this is a lexical surface, not a parser or
 * typechecker. Diagnostics are refused-construct keywords and
 * unbalanced delimiters only; there are no semantic diagnostics,
 * because no semantics engine exists for the definition to derive
 * one from.
 */
export function createDefinitionLspServer(
  def: LanguageDefinition,
): DefinitionLspServer {
  validateDefinition(def);
  const tail = def.id.split("/").pop()!;
  const lineComment = def.emit?.syntax.lineComment ?? "//";

  type DeclSpec = { keyword: string; construct: string; to: string;
    symbolKind: number; tokenType: string; readonly: boolean };
  const declSpecs: DeclSpec[] = [];
  for (const [construct, entry] of Object.entries(def.syntax.nodeMap)) {
    const decl = entry.to ? DECL_IR[entry.to] : undefined;
    if (entry.keyword && decl) {
      const readonly = entry.keyword === def.idioms.letConst;
      declSpecs.push({ keyword: entry.keyword, construct, to: entry.to!,
        ...decl, symbolKind: readonly ? 14 : decl.symbolKind, readonly });
    }
  }
  const addDecl = (keyword: string | undefined, to: string) => {
    if (keyword && IDENT.test(keyword) &&
        !declSpecs.some((d) => d.keyword === keyword))
      declSpecs.push({ keyword, construct: `idioms/${to.slice(3)}`, to,
        ...DECL_IR[to]!, readonly: keyword === def.idioms.letConst });
  };
  addDecl(def.idioms.fn, "ir:fn");
  addDecl(def.idioms.letConst, "ir:const");
  addDecl(def.idioms.letVar, "ir:let");

  const keywordConstruct = new Map<string, string>();
  for (const [construct, entry] of Object.entries(def.syntax.nodeMap))
    if (entry.keyword) keywordConstruct.set(entry.keyword, construct);
  const keywords = new Set<string>(keywordConstruct.keys());
  for (const kw of [def.idioms.fn, def.idioms.letConst, def.idioms.letVar,
      def.idioms.literals?.true, def.idioms.literals?.false,
      def.idioms.literals?.null,
      def.emit?.syntax.fn, def.emit?.syntax.let, def.emit?.syntax.letMut,
      def.emit?.syntax.struct, def.emit?.syntax.enum, def.emit?.syntax.trait,
      def.emit?.syntax.impl, def.emit?.syntax.match])
    if (kw && IDENT.test(kw.trim())) keywords.add(kw.trim());
  const typeNames = Object.keys(def.types).filter((t) => IDENT.test(t));
  const calls = def.idioms.calls ?? {};
  const refused = Object.entries(def.syntax.nodeMap)
    .filter(([, e]) => e.to === null && e.keyword)
    .map(([construct, e]) => ({ construct, keyword: e.keyword!, refuse: e.refuse! }));

  const documents = new Map<string, { text: string; version?: number }>();
  let shutdownReceived = false, exited = false, exitCode: number | null = null;

  // Mask strings and line comments with spaces, preserving offsets,
  // so lexical scans never fire inside them.
  const mask = (text: string): string => text.split("\n").map((line) => {
    let out = "", i = 0;
    while (i < line.length) {
      if (line.startsWith(lineComment, i)) { out += " ".repeat(line.length - i); break; }
      const ch = line[i]!;
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        while (j < line.length && line[j] !== ch) { if (line[j] === "\\") j++; j++; }
        const end = Math.min(j + 1, line.length);
        out += " ".repeat(end - i); i = end;
      } else { out += ch; i++; }
    }
    return out;
  }).join("\n");

  const range = (line: number, start: number, end: number) => ({
    start: { line, character: start }, end: { line, character: end } });

  type Symbol = { name: string; kind: number; detail: string;
    range: ReturnType<typeof range>; selectionRange: ReturnType<typeof range>;
    tokenType: string; readonly: boolean; construct: string };
  const symbolsFor = (text: string): Symbol[] => {
    const masked = mask(text).split("\n");
    const original = text.split("\n");
    const out: Symbol[] = [];
    masked.forEach((line, lineNo) => {
      for (const spec of declSpecs) {
        const m = new RegExp(
          `^\\s*(?:[A-Za-z_][A-Za-z0-9_]*\\s+)?${escapeRegExp(spec.keyword)}\\s+([A-Za-z_][A-Za-z0-9_]*)`,
        ).exec(line);
        if (!m) continue;
        const start = line.indexOf(m[1]!, m.index + m[0].length - m[1]!.length);
        out.push({ name: m[1]!, kind: spec.symbolKind,
          detail: original[lineNo]!.trim().slice(0, 120),
          range: range(lineNo, start, start + m[1]!.length),
          selectionRange: range(lineNo, start, start + m[1]!.length),
          tokenType: spec.tokenType, readonly: spec.readonly,
          construct: spec.construct });
        break;
      }
    });
    return out;
  };

  const diagnosticsFor = (text: string) => {
    const masked = mask(text);
    const diagnostics: { range: ReturnType<typeof range>; severity: number;
      code: string; source: string; message: string }[] = [];
    masked.split("\n").forEach((line, lineNo) => {
      for (const r of refused)
        for (const m of line.matchAll(
            new RegExp(`\\b${escapeRegExp(r.keyword)}\\b`, "g")))
          diagnostics.push({
            range: range(lineNo, m.index, m.index + r.keyword.length),
            severity: 1, code: "SLOP-LSP-202", source: def.id,
            message: `refused-construct: ${r.construct} (${r.keyword}) — ${r.refuse}` });
    });
    const pairs: Record<string, string> = { "}": "{", ")": "(", "]": "[" };
    const stack: { ch: string; line: number; character: number }[] = [];
    masked.split("\n").forEach((line, lineNo) => {
      [...line].forEach((ch, character) => {
        if ("{[(".includes(ch)) stack.push({ ch, line: lineNo, character });
        else if (pairs[ch]) {
          if (stack.pop()?.ch !== pairs[ch])
            diagnostics.push({ range: range(lineNo, character, character + 1),
              severity: 1, code: "SLOP-LSP-203", source: def.id,
              message: `unbalanced-delimiter: "${ch}" without matching "${pairs[ch]}"` });
        }
      });
    });
    for (const open of stack)
      diagnostics.push({ range: range(open.line, open.character, open.character + 1),
        severity: 1, code: "SLOP-LSP-203", source: def.id,
        message: `unbalanced-delimiter: "${open.ch}" never closed` });
    return diagnostics;
  };

  const occurrences = (text: string, word: string) => {
    const out: ReturnType<typeof range>[] = [];
    mask(text).split("\n").forEach((line, lineNo) => {
      for (const m of line.matchAll(new RegExp(`\\b${escapeRegExp(word)}\\b`, "g")))
        out.push(range(lineNo, m.index, m.index + word.length));
    });
    return out;
  };

  const wordAt = (text: string, position?: { line: number; character: number }) => {
    if (!position) return undefined;
    const line = text.split("\n")[position.line] ?? "";
    const m = [...line.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)]
      .find((x) => x.index <= position.character &&
        position.character <= x.index + x[0].length);
    return m?.[0];
  };

  const completionItems = (text: string) => {
    const items: { label: string; kind: number; detail: string }[] = [];
    const specItem = (label: string | undefined, field: string, kind = 14) => {
      if (label && IDENT.test(label))
        items.push({ label, kind, detail: `slop-spec:${field}` });
    };
    specItem(def.idioms.fn, "fn");
    specItem(def.idioms.letConst, "letConst");
    specItem(def.idioms.letVar, "letVar");
    specItem(def.idioms.literals?.true, "trueLit");
    specItem(def.idioms.literals?.false, "falseLit");
    specItem(def.idioms.literals?.null, "nullLit");
    for (const [ir, spelling] of Object.entries(calls))
      items.push({ label: spelling, kind: 3,
        detail: ir === "print" ? "slop-spec:print" : `slop-spec:call:${ir}` });
    const seenKinds = new Set<string>();
    for (const [source, t] of Object.entries(def.types)) {
      if (!IDENT.test(source)) continue;
      const to = typeof t === "string" ? t : t.to;
      const kind = IR_TYPE_KIND[to];
      const declaredKind = kind && !seenKinds.has(kind) ? kind : undefined;
      if (kind) seenKinds.add(kind);
      items.push({ label: source, kind: 7,
        detail: declaredKind ? `slop-spec:type:${declaredKind}`
          : `${def.id} type -> ${to}` });
    }
    const offered = new Set(items.map((i) => i.label));
    for (const kw of [...keywords].sort())
      if (!offered.has(kw))
        items.push({ label: kw, kind: 14,
          detail: keywordConstruct.has(kw)
            ? `${def.id} keyword -> ${keywordConstruct.get(kw)}`
            : `${def.id} keyword` });
    const completionKind: Record<number, number> =
      { 12: 3, 23: 22, 10: 13, 14: 21, 13: 6 };
    for (const s of symbolsFor(text))
      if (!offered.has(s.name))
        items.push({ label: s.name,
          kind: completionKind[s.kind] ?? 6, detail: s.detail });
    return items;
  };

  const semanticTokens = (text: string) => {
    type Tok = { line: number; character: number; length: number;
      type: string; modifiers: number; priority: number };
    const toks: Tok[] = [];
    for (const s of symbolsFor(text))
      toks.push({ line: s.range.start.line, character: s.range.start.character,
        length: s.name.length, type: s.tokenType,
        modifiers: 1 | (s.readonly ? 2 : 0), priority: 0 });
    const add = (word: string, type: string, priority: number) => {
      for (const r of occurrences(text, word))
        toks.push({ line: r.start.line, character: r.start.character,
          length: word.length, type, modifiers: 0, priority });
    };
    for (const spelling of Object.values(calls)) add(spelling, "function", 1);
    for (const t of typeNames) add(t, "type", 2);
    for (const kw of keywords) add(kw, "keyword", 3);
    toks.sort((a, b) => a.line - b.line || a.character - b.character ||
      a.priority - b.priority);
    const data: number[] = [];
    let prevLine = 0, prevChar = 0, acceptedEnd = -1, acceptedLine = -1;
    for (const tok of toks) {
      if (tok.line === acceptedLine && tok.character < acceptedEnd) continue;
      const dLine = tok.line - prevLine;
      data.push(dLine, dLine === 0 ? tok.character - prevChar : tok.character,
        tok.length,
        (DEFINITION_LSP_TOKEN_TYPES as readonly string[]).indexOf(tok.type),
        tok.modifiers);
      prevLine = tok.line; prevChar = tok.character;
      acceptedLine = tok.line; acceptedEnd = tok.character + tok.length;
    }
    return { data };
  };

  const hoverFor = (text: string, word: string | undefined) => {
    if (!word) return null;
    const md = (value: string) => ({ contents: { kind: "markdown", value } });
    const typeEntry = def.types[word];
    if (typeEntry)
      return md(`**${word}** — ${def.id} type -> ` +
        `\`${typeof typeEntry === "string" ? typeEntry : typeEntry.to}\``);
    const construct = keywordConstruct.get(word);
    if (construct) {
      const entry = def.syntax.nodeMap[construct]!;
      return md(`**${word}** — ${def.id} ${construct} -> ` +
        (entry.to ? `\`${entry.to}\`` : `refused: ${entry.refuse}`));
    }
    const callIr = Object.entries(calls).find(([, s]) => s === word)?.[0];
    if (callIr) return md(`**${word}** — ${def.id} spelling of \`${callIr}\``);
    const symbol = symbolsFor(text).find((s) => s.name === word);
    if (symbol) return md(`**${word}** — ${symbol.construct} declaration\n\n\`${symbol.detail}\``);
    if (keywords.has(word)) return md(`**${word}** — ${def.id} keyword`);
    return null;
  };

  const result = (id: unknown, value: unknown) =>
    ({ jsonrpc: "2.0", id, result: value });
  const error = (id: unknown, code: number, message: string) =>
    ({ jsonrpc: "2.0", id, error: { code, message } });
  const publish = (uri: string) => {
    const doc = documents.get(uri);
    return { jsonrpc: "2.0", method: "textDocument/publishDiagnostics",
      params: { uri, version: doc?.version,
        diagnostics: doc ? diagnosticsFor(doc.text) : [] } };
  };

  const handle = (message: unknown): unknown[] => {
    if (!isObj(message) || typeof message.method !== "string") return [];
    const { id, method } = message as { id?: unknown; method: string };
    const params = isObj(message.params) ? message.params : {};
    const isRequest = id !== undefined && id !== null;
    if (method === "exit") {
      exited = true;
      exitCode = shutdownReceived ? 0 : 1;
      return [];
    }
    if (shutdownReceived)
      return isRequest ? [error(id, -32600, "server shut down")] : [];
    const textDocument = isObj(params.textDocument) ? params.textDocument : {};
    const uri = typeof textDocument.uri === "string" ? textDocument.uri : "";
    const doc = documents.get(uri);
    const text = doc?.text ?? "";
    const position = isObj(params.position)
      ? params.position as { line: number; character: number } : undefined;
    switch (method) {
      case "initialize":
        return [result(id, {
          capabilities: {
            textDocumentSync: { openClose: true, change: 1 },
            documentSymbolProvider: true,
            hoverProvider: true,
            definitionProvider: true,
            referencesProvider: true,
            completionProvider: {},
            diagnosticProvider: { interFileDependencies: false,
              workspaceDiagnostics: false },
            signatureHelpProvider: { triggerCharacters: ["("] },
            semanticTokensProvider: {
              legend: { tokenTypes: [...DEFINITION_LSP_TOKEN_TYPES],
                tokenModifiers: [...DEFINITION_LSP_TOKEN_MODIFIERS] },
              full: true,
            },
          },
          serverInfo: { name: `slop-generated-${tail}-lsp`,
            version: def.version },
        })];
      case "initialized":
        return [];
      case "shutdown":
        shutdownReceived = true;
        return [result(id, null)];
      case "textDocument/didOpen":
      case "textDocument/didChange": {
        const changes = asArray(params.contentChanges);
        const changeText = isObj(changes[changes.length - 1])
          ? (changes[changes.length - 1] as { text?: unknown }).text
          : undefined;
        documents.set(uri, {
          text: typeof textDocument.text === "string" ? textDocument.text
            : typeof changeText === "string" ? changeText : text,
          version: typeof textDocument.version === "number"
            ? textDocument.version : undefined,
        });
        return [publish(uri)];
      }
      case "textDocument/didClose":
        documents.delete(uri);
        return [{ jsonrpc: "2.0", method: "textDocument/publishDiagnostics",
          params: { uri, diagnostics: [] } }];
      case "textDocument/documentSymbol":
        return [result(id, symbolsFor(text).map(
          ({ tokenType: _t, readonly: _r, construct: _c, ...s }) => s))];
      case "textDocument/semanticTokens/full":
        return [result(id, semanticTokens(text))];
      case "textDocument/completion":
        return [result(id, { isIncomplete: false, items: completionItems(text) })];
      case "textDocument/hover":
        return [result(id, hoverFor(text, wordAt(text, position)))];
      case "textDocument/definition": {
        const word = wordAt(text, position);
        const symbol = symbolsFor(text).find((s) => s.name === word);
        return [result(id, symbol ? [{ uri, range: symbol.range }] : [])];
      }
      case "textDocument/references": {
        const word = wordAt(text, position);
        if (!word) return [result(id, [])];
        const includeDeclaration = isObj(params.context) &&
          params.context.includeDeclaration === true;
        const symbol = symbolsFor(text).find((s) => s.name === word);
        return [result(id, occurrences(text, word)
          .filter((r) => includeDeclaration || !symbol ||
            r.start.line !== symbol.range.start.line ||
            r.start.character !== symbol.range.start.character)
          .map((r) => ({ uri, range: r })))];
      }
      case "textDocument/signatureHelp": {
        const word = wordAt(text, position);
        const symbol = symbolsFor(text).find((s) => s.name === word);
        return [result(id, symbol
          ? { signatures: [{ label: symbol.detail }], activeSignature: 0,
              activeParameter: 0 }
          : null)];
      }
      case "textDocument/diagnostic":
        return [result(id, { kind: "full", items: diagnosticsFor(text) })];
      default:
        return isRequest
          ? [error(id, -32601, `method not supported by generated ${def.id} server: ${method}`)]
          : [];
    }
  };

  return {
    handle,
    get exited() { return exited; },
    get exitCode() { return exitCode; },
    get shutdownReceived() { return shutdownReceived; },
  };
}

/**
 * In-process LspTransport over a generated definition server, so
 * addLanguageViaLsp/harvestViaTransport run against it unchanged.
 * Diagnostics publish synchronously on open/change and are collected
 * per URI like the real client's.
 */
export function definitionLspTransport(def: LanguageDefinition):
    LspTransport & { diagnostics(uri: string): unknown[] } {
  const server = createDefinitionLspServer(def);
  const diagnosticsByUri = new Map<string, unknown[]>();
  let nextId = 1;
  const collect = (messages: unknown[]) => {
    for (const m of messages) {
      if (!isObj(m) || m.method !== "textDocument/publishDiagnostics") continue;
      const p = isObj(m.params) ? m.params : {};
      if (typeof p.uri === "string")
        diagnosticsByUri.set(p.uri, asArray(p.diagnostics));
    }
  };
  return {
    async request(method, params) {
      const id = nextId++;
      const messages = server.handle({ jsonrpc: "2.0", id, method, params });
      collect(messages);
      const response = messages.find((m) => isObj(m) && m.id === id) as
        { result?: unknown; error?: { message: string } } | undefined;
      if (response?.error) throw new Error(response.error.message);
      return response?.result ?? null;
    },
    notify(method, params) {
      collect(server.handle({ jsonrpc: "2.0", method, params }));
    },
    diagnostics: (uri) => diagnosticsByUri.get(uri) ?? [],
    async waitDiagnostics(uri) {
      return diagnosticsByUri.get(uri) ?? [];
    },
    async dispose() {
      collect(server.handle({ jsonrpc: "2.0", id: nextId++, method: "shutdown" }));
      server.handle({ jsonrpc: "2.0", method: "exit" });
    },
  };
}

export type DefinitionLspServeOptions = {
  input?: AsyncIterable<Uint8Array | string>;
  write?: (chunk: Uint8Array) => void | Promise<void>;
  exit?: boolean;
};

/**
 * Stdio loop for a generated definition server, mirroring serveIrLsp:
 * framed JSON-RPC in, framed responses out, resolves with the LSP
 * exit code. This is what makes the generated server harvestable
 * live as a real subprocess, not only in-process.
 */
export async function serveDefinitionLsp(
  def: LanguageDefinition,
  opts: DefinitionLspServeOptions = {},
): Promise<number> {
  const server = createDefinitionLspServer(def);
  const parser = new LspFrameParser();
  const input = opts.input ?? (process.stdin as AsyncIterable<Uint8Array>);
  const write = opts.write ??
    ((chunk: Uint8Array) => { process.stdout.write(chunk); });
  const encoder = new TextEncoder();
  outer:
  for await (const chunk of input) {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    for (const message of parser.push(bytes)) {
      for (const outgoing of server.handle(message))
        await write(frameMessage(outgoing));
      if (server.exited) break outer;
    }
  }
  const code = server.exitCode ?? (server.shutdownReceived ? 0 : 1);
  if (opts.exit) process.exit(code);
  return code;
}

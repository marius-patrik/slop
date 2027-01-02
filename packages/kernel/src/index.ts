// slop public API — one entry point for every module.
//
// Name collisions between modules are resolved here, explicitly (an
// ambiguous `export *` would silently drop both names):
//   Diagnostic — canonical: file-api's (severity/span/construct, the one
//     callers render). preset-registry's is `PresetDiagnostic`.
//   ImportRef  — canonical: incremental's (dependency-graph import).
//     eject's is `EjectImportRef`; incremental's is also available as
//     `IncrementalImportRef` for symmetry.
// The colliding modules are therefore re-exported by name below; every
// other module is `export *`. Direct module imports keep original names.
export * from "./ir";
export * from "./loss";
export * from "./preset";
export * from "./translate";
export * from "./frameworks";
export * from "./spec";
export * from "./verify";
export * from "./corpus";
export * from "./project";
export * from "./zip";
export * from "./github";
export * from "./lsp-bootstrap";
export * from "./lsp-client";
export * from "./preset-definitions";
// preset-definition (Tier canonical in ir.ts)
export {
  definitionCoverage, definitionSize, emitPresetFromDefinition,
  emitTemplate, isDraft, packageFromDefinition, specFromDefinition,
  validateDefinition,
  type EmitTable, type LanguageDefinition, type NodeMapEntry,
} from "./preset-definition";
export * from "./stitch";
export * from "./loss-algebra";
export * from "./verify-tiers";
export * from "./params";
export * from "./schema-hash";
export * from "./tsx-rune/index";

// preset-registry (Diagnostic -> PresetDiagnostic)
export {
  PresetCompileError, PresetRegistry, SEMANTICS_KEYS, compareSemVer,
  packageFromLanguagePreset, parsePresetRef, parseSemVer, presetGapReport,
  presetHash, presetPin, presetRegistry, satisfiesRange,
  type ConformanceLevel, type Diagnostic as PresetDiagnostic,
  type MappingEntry, type MappingFixture, type PlannerUse, type PresetKind,
  type PresetPackage, type Provenance, type ResolvedMapping,
  type ResolvedPreset, type SemVer,
} from "./preset-registry";

// eject (ImportRef -> EjectImportRef)
export {
  EjectError, GENERATED_PATHS, assertEjected, checkEject, ejectProject,
  ejectToDirectory, scanImports,
  type EjectCheck, type EjectInput, type EjectIssue,
  type EjectManifestInput, type EjectReport,
  type ImportRef as EjectImportRef,
} from "./eject";

// incremental (ImportRef canonical, also IncrementalImportRef)
export {
  IncrementalTranslator, TranslationCache, buildDependencyGraph,
  cacheKeyFor, contentHash, executeIncremental, extractImports,
  invalidateDependents, optionsHash, planIncremental, presetVersion,
  type CacheEntry, type CacheKeyInput, type CachedTranslation,
  type DependencyGraph, type GraphNode, type ImportRef,
  type ImportRef as IncrementalImportRef, type IncrementalFileResult,
  type IncrementalMode, type IncrementalOptions, type IncrementalPlan,
  type IncrementalResult, type IncrementalState, type PlanAction,
  type PlanEntry, type PlanReason, type PreviousFileState,
} from "./incremental";

// file-api (Diagnostic canonical)
export {
  buildLineMap, diagnosticsFromReport, lineSpan, lookupOutputLine,
  makeSpan, offsetToLineColumn, outPathFor, translateFile, translateText,
  type Diagnostic, type DiagnosticSeverity, type FileTranslateOptions,
  type FileTranslateResult, type LineMapping, type LineMappingKind,
  type SourceMapish, type SourceSpan, type TranslateFileOptions,
} from "./file-api";

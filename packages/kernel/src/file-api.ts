// Individual file API: translate one file / one text blob, never silently.
// Unlike translate() (throws Refusal) and translateTree() (whole folder),
// these return refusal / IO / detection problems as diagnostics with spans,
// plus a source-map-ish output-line -> input-line mapping. See
// .agents/PRD.md §12 for the mapping's honesty limits: presets emit plain
// text and most IR nodes carry no span, so mapping is anchor/token based,
// not a VLQ source map, and every entry says how it was derived.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {ViewModule as Module, Span} from "./ir";
import { Refusal, type LossReport, type Tier } from "./loss";
import { getPreset, type LanguagePreset } from "./preset";
import { presetForPath, isBinaryContent } from "./project";
import { translate, type TranslateOptions } from "./translate";
import "./langs/index";

// ------------------------------------------------------------------ spans

/** 1-based line/column span over a source text (offsets are JS string indices). */
export type SourceSpan = {
  start: number;
  end: number;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
};

export function offsetToLineColumn(
  source: string, offset: number,
): { line: number; column: number } {
  const at = Math.max(0, Math.min(offset, source.length));
  let line = 1, lineStart = 0;
  for (let i = 0; i < at; i++)
    if (source[i] === "\n") { line++; lineStart = i + 1; }
  return { line, column: at - lineStart + 1 };
}

export function makeSpan(source: string, start: number, end: number): SourceSpan {
  const s = Math.max(0, Math.min(start, source.length));
  const e = Math.max(s, Math.min(end, source.length));
  const a = offsetToLineColumn(source, s);
  const b = offsetToLineColumn(source, e);
  return {
    start: s, end: e,
    line: a.line, column: a.column, endLine: b.line, endColumn: b.column,
  };
}

/** Whole-line span (1-based line, clamped to the text). */
export function lineSpan(source: string, line: number): SourceSpan {
  const lines = source.split("\n");
  const n = Math.max(1, Math.min(line, lines.length));
  let start = 0;
  for (let i = 0; i < n - 1; i++) start += lines[i]!.length + 1;
  return makeSpan(source, start, start + (lines[n - 1]?.length ?? 0));
}

function spanFromIr(source: string, span: Span): SourceSpan {
  // IR spans carry offsets + a 1-based start line; offsets win when sane.
  if (span.start >= 0 && span.end >= span.start && span.end <= source.length)
    return makeSpan(source, span.start, span.end);
  return lineSpan(source, span.line || 1);
}

// ------------------------------------------------------------- diagnostics

export type DiagnosticSeverity = "error" | "warning" | "info";

export type Diagnostic = {
  severity: DiagnosticSeverity;
  /** SLOP-LOSS-001/002 for loss entries; SLOP-FILE-xxx for this layer. */
  code: string;
  message: string;
  construct?: string;
  tier?: Tier;
  path?: string;
  span?: SourceSpan;
  /** How `span` was obtained: preset-reported, located by searching the
   *  source for the construct token, or absent. Never fabricated. */
  spanSource: "reported" | "located" | "none";
};

/** Best-effort token for a construct like "python/eval" -> /\beval\b/. */
function locateConstruct(source: string, construct: string): SourceSpan | undefined {
  if (construct.startsWith("semantics/")) return undefined; // whole-file delta
  const tail = construct.split("/").pop() ?? "";
  const token = tail.replace(/[^A-Za-z0-9_$]/g, "");
  if (token.length < 2) return undefined;
  const m = new RegExp(`\\b${token.replace(/\$/g, "\\$")}\\b`).exec(source);
  return m ? makeSpan(source, m.index, m.index + m[0].length) : undefined;
}

export function diagnosticsFromReport(
  report: LossReport, source: string, path?: string,
): Diagnostic[] {
  return report.entries.map((entry) => {
    const located = entry.span ? undefined : locateConstruct(source, entry.construct);
    return {
      severity: entry.tier === "T2" ? "error" : "warning",
      code: entry.code,
      message: entry.message,
      construct: entry.construct,
      tier: entry.tier,
      path,
      span: entry.span ? spanFromIr(source, entry.span) : located,
      spanSource: entry.span ? "reported" : located ? "located" : "none",
    } satisfies Diagnostic;
  });
}

const fileDiagnostic = (
  code: string, message: string, path?: string, span?: SourceSpan,
): Diagnostic => ({
  severity: "error", code, message, path, span,
  spanSource: span ? "located" : "none",
});

// -------------------------------------------------------------- source map

export type LineMappingKind = "anchor" | "token" | "synthetic" | "unmapped";

export type LineMapping = {
  /** 1-based line in the emitted code. */
  outputLine: number;
  /** 1-based line in the input source, or null when unmapped. */
  inputLine: number | null;
  kind: LineMappingKind;
  outputText: string;
  inputText?: string;
};

export type SourceMapish = {
  schema: "slop.sourcemap/1";
  /** input path/name, when known */
  source?: string;
  /** output path/name, when known */
  file?: string;
  mappings: LineMapping[];
};

const STOPWORDS = new Set([
  "export", "function", "return", "import", "from", "def", "class", "const",
  "let", "var", "if", "else", "elif", "for", "while", "in", "of", "new",
  "true", "false", "True", "False", "None", "null", "void", "number",
  "int", "float", "string", "str", "bool", "public", "static", "fn",
  "pub", "mut", "async", "await", "print", "console", "log",
]);

function tokensOf(line: string): Set<string> {
  const out = new Set<string>();
  for (const m of line.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*|\d+(?:\.\d+)?|"[^"\n]*"|'[^'\n]*'/g)) {
    const t = m[0];
    if (!STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

function declNames(ir: Module | undefined): Set<string> {
  const names = new Set<string>();
  for (const d of ir?.decls ?? []) {
    if ("name" in d && d.name) names.add(d.name);
    if (d.kind === "import") {
      names.add(d.source);
      for (const n of d.names ?? []) names.add(n);
      if (d.alias) names.add(d.alias);
    }
  }
  return names;
}

/**
 * Map every output line back to an input line.
 * Scoring: shared identifiers/literals between an output line and each input
 * line, with a large bonus for IR declaration names (anchors). Blank or
 * punctuation-only output lines (braces, closers) inherit the previous
 * mapped line as "synthetic". Lines with no token overlap are "unmapped"
 * (inputLine null) rather than guessed. Ties break toward the input line
 * closest to the output line's proportional position.
 */
export function buildLineMap(
  source: string, code: string,
  opts: { ir?: Module; source?: string; file?: string } = {},
): SourceMapish {
  const inputLines = source.split("\n");
  const outputLines = code.split("\n");
  if (outputLines.length && outputLines[outputLines.length - 1] === "")
    outputLines.pop();
  const inputTokens = inputLines.map(tokensOf);
  const anchors = declNames(opts.ir);
  const mappings: LineMapping[] = [];
  let lastInput: number | null = null;

  outputLines.forEach((outputText, idx) => {
    const outputLine = idx + 1;
    const toks = tokensOf(outputText);
    if (toks.size === 0) {
      mappings.push({
        outputLine, inputLine: lastInput, kind: "synthetic", outputText,
        inputText: lastInput ? inputLines[lastInput - 1] : undefined,
      });
      return;
    }
    const proportional = inputLines.length <= 1
      ? 1
      : 1 + (idx / Math.max(1, outputLines.length - 1)) * (inputLines.length - 1);
    let best = -1, bestScore = 0, bestAnchor = false;
    inputTokens.forEach((inToks, j) => {
      let score = 0, anchor = false;
      for (const t of toks) {
        if (!inToks.has(t)) continue;
        if (anchors.has(t)) { score += 10; anchor = true; }
        else score += /^\d|^["']/.test(t) ? 3 : t.length === 1 ? 1 : 2;
      }
      if (score === 0) return;
      const dist = Math.abs(j + 1 - proportional);
      const adjusted = score - dist * 0.01;
      if (adjusted > bestScore) { bestScore = adjusted; best = j; bestAnchor = anchor; }
    });
    if (best === -1) {
      mappings.push({ outputLine, inputLine: null, kind: "unmapped", outputText });
      return;
    }
    lastInput = best + 1;
    mappings.push({
      outputLine, inputLine: best + 1,
      kind: bestAnchor ? "anchor" : "token",
      outputText, inputText: inputLines[best],
    });
  });

  return { schema: "slop.sourcemap/1", source: opts.source, file: opts.file, mappings };
}

/** Input line (1-based) for an output line (1-based), or null. */
export function lookupOutputLine(map: SourceMapish, outputLine: number): number | null {
  return map.mappings.find((m) => m.outputLine === outputLine)?.inputLine ?? null;
}

// ------------------------------------------------------------ translateText

export type FileTranslateOptions = TranslateOptions & {
  /** target language: preset id, name or extension */
  to: string;
  /** source language; inferred from `path`'s extension when omitted */
  from?: string;
  /** logical path, used for detection, diagnostics and the source map */
  path?: string;
  /** include the line map (default true) */
  sourceMap?: boolean;
};

export type FileTranslateResult = {
  ok: boolean;
  path?: string;
  /** suggested output path (extension swapped to the target's first) */
  outPath?: string;
  /** canonical preset ids, when resolved */
  from?: string;
  to?: string;
  /** emitted code; present iff ok */
  code?: string;
  ir?: Module;
  irHash?: string;
  report?: LossReport;
  diagnostics: Diagnostic[];
  sourceMap?: SourceMapish;
  /** true when the file was already in the target language (code = input) */
  alreadyTarget?: boolean;
};

export function outPathFor(path: string, target: LanguagePreset): string {
  const ext = (target.extensions[0] ?? "").replace(/^\./, "");
  if (!ext) return path;
  return /\.[^/.]+$/.test(path) ? path.replace(/\.[^/.]+$/, `.${ext}`) : `${path}.${ext}`;
}

function resolvePreset(
  name: string, code: string, path?: string,
): { preset: LanguagePreset } | { diagnostic: Diagnostic } {
  try { return { preset: getPreset(name) }; }
  catch (e) {
    return { diagnostic: fileDiagnostic(code, (e as Error).message, path) };
  }
}

/**
 * Translate one text blob. Never throws for refusal, unknown language or
 * undetectable source language — those come back as `ok: false` plus
 * diagnostics. (Programmer errors in presets themselves still propagate
 * only insofar as translate() throws non-Refusal errors; those are also
 * captured as SLOP-FILE-004 so a UI never crashes on one bad file.)
 */
export function translateText(
  source: string, opts: FileTranslateOptions,
): FileTranslateResult {
  const path = opts.path;
  const target = resolvePreset(opts.to, "SLOP-FILE-002", path);
  if ("diagnostic" in target)
    return { ok: false, path, diagnostics: [target.diagnostic] };

  let sourcePreset: LanguagePreset | undefined;
  if (opts.from) {
    const r = resolvePreset(opts.from, "SLOP-FILE-002", path);
    if ("diagnostic" in r)
      return { ok: false, path, to: target.preset.id, diagnostics: [r.diagnostic] };
    sourcePreset = r.preset;
  } else if (path) {
    sourcePreset = presetForPath(path);
  }
  if (!sourcePreset) {
    return {
      ok: false, path, to: target.preset.id,
      diagnostics: [fileDiagnostic(
        "SLOP-FILE-003",
        path
          ? `cannot detect source language from path "${path}"; pass from`
          : "no source language: pass from or a path with a known extension",
        path)],
    };
  }

  const base = {
    path, from: sourcePreset.id, to: target.preset.id,
    outPath: path ? outPathFor(path, target.preset) : undefined,
  };

  if (sourcePreset.id === target.preset.id) {
    return {
      ...base, ok: true, code: source, alreadyTarget: true, diagnostics: [],
      sourceMap: opts.sourceMap === false ? undefined : buildLineMap(source, source, {
        source: path, file: base.outPath,
      }),
    };
  }

  try {
    const r = translate(source, sourcePreset, target.preset, {
      allowLossy: opts.allowLossy, quietSemantics: opts.quietSemantics,
    });
    return {
      ...base, ok: true, code: r.code, ir: r.ir, irHash: r.irHash,
      report: r.report,
      diagnostics: diagnosticsFromReport(r.report, source, path),
      sourceMap: opts.sourceMap === false ? undefined : buildLineMap(source, r.code, {
        ir: r.ir, source: path, file: base.outPath,
      }),
    };
  } catch (e) {
    if (e instanceof Refusal) {
      return {
        ...base, ok: false, report: e.report,
        diagnostics: diagnosticsFromReport(e.report, source, path),
      };
    }
    return {
      ...base, ok: false,
      diagnostics: [fileDiagnostic(
        "SLOP-FILE-004", `translation failed: ${(e as Error).message}`, path)],
    };
  }
}

// ------------------------------------------------------------ translateFile

export type TranslateFileOptions = FileTranslateOptions & {
  /** write the emitted code to outPath (default false: pure, no writes) */
  write?: boolean;
  /** explicit output path; defaults to the extension-swapped input path */
  outPath?: string;
  /** allow write to overwrite the input file itself (default false) */
  overwrite?: boolean;
};

/**
 * Translate one file on disk (sync, like project.ts). Source language is
 * detected from the extension unless `from` is given. Missing/unreadable/
 * binary files return `ok: false` with a diagnostic instead of throwing.
 * Nothing is written unless `write: true`, and writing over the input
 * requires `overwrite: true`.
 */
export function translateFile(
  path: string, opts: TranslateFileOptions,
): FileTranslateResult {
  let bytes: Buffer;
  try { bytes = readFileSync(path); }
  catch (e) {
    return {
      ok: false, path,
      diagnostics: [fileDiagnostic(
        "SLOP-FILE-001", `cannot read file: ${(e as Error).message}`, path)],
    };
  }
  if (isBinaryContent(new Uint8Array(bytes))) {
    return {
      ok: false, path,
      diagnostics: [fileDiagnostic(
        "SLOP-FILE-005", "binary content (NUL byte); not translated", path)],
    };
  }
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch {
    return {
      ok: false, path,
      diagnostics: [fileDiagnostic(
        "SLOP-FILE-005", "not valid UTF-8; not translated", path)],
    };
  }

  const result = translateText(source, { ...opts, path });
  const outPath = opts.outPath ?? result.outPath;
  if (outPath) result.outPath = outPath;
  if (result.sourceMap && outPath) result.sourceMap.file = outPath;

  if (opts.write) {
    if (!result.ok || result.code === undefined) {
      result.diagnostics.push(fileDiagnostic(
        "SLOP-FILE-006", "not written: translation did not succeed", path));
    } else if (!outPath) {
      result.ok = false;
      result.diagnostics.push(fileDiagnostic(
        "SLOP-FILE-006", "not written: no output path could be derived", path));
    } else if (resolve(outPath) === resolve(path) && !opts.overwrite) {
      result.ok = false;
      result.diagnostics.push(fileDiagnostic(
        "SLOP-FILE-006",
        "not written: output path is the input file (pass overwrite: true)",
        path));
    } else {
      try {
        mkdirSync(dirname(resolve(outPath)), { recursive: true });
        writeFileSync(outPath, result.code);
      } catch (e) {
        result.ok = false;
        result.diagnostics.push(fileDiagnostic(
          "SLOP-FILE-006", `cannot write ${outPath}: ${(e as Error).message}`, path));
      }
    }
  }
  return result;
}

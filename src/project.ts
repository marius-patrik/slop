// Project tree translation: a whole folder, file by file, never silently.
// Per file: translated (extension renamed to the target preset's first
// extension, directories preserved), copied unchanged (unknown / binary /
// already-target / copyUntranslated), refused (T2: original copied, loss
// report recorded, tree NOT aborted), or skipped (include/exclude/size).
// Pure core (translateTree) + filesystem edges (walkDirectory, writeTree).
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { Refusal, type LossEntry, type Tier } from "./loss";
import { getPreset, listPresets, type LanguagePreset } from "./preset";
import { translate } from "./translate";
import "./langs/index";

export type TreeFile = { path: string; content: string | Uint8Array };

export type ProjectOptions = {
  /** target language: preset id, name or extension ("ts", "lang/rust") */
  to: string;
  /** if set, only files detected as this language are translated;
   *  files in other known languages are copied/skipped as untranslated */
  from?: string;
  /** emit T2 constructs as native blocks instead of refusing (still reported) */
  allowLossy?: boolean;
  /** if non-empty, only paths matching one of these globs are kept */
  include?: string[];
  /** paths matching one of these globs are skipped (gitignore-style) */
  exclude?: string[];
  /** per-file byte cap, default 1 MiB; over-cap files are skipped */
  maxFileBytes?: number;
  /** copy unknown/binary/other-language files unchanged (default true);
   *  false skips them. Refused files are always copied unchanged. */
  copyUntranslated?: boolean;
};

export type ProjectFileStatus = "translated" | "copied" | "refused" | "skipped";

export type ProjectFileReport = {
  path: string;
  /** present iff the file was emitted (translated/copied/refused) */
  outPath?: string;
  status: ProjectFileStatus;
  /** detected source preset id, when a known language was detected */
  from?: string;
  /** worst loss tier, when translation was attempted or file was already target */
  tier?: Tier;
  /** full loss entries for translated/refused files (never silent) */
  losses?: LossEntry[];
  /** why a file was copied / refused / skipped */
  reason?: string;
};

export type ProjectReport = {
  schema: "slop.project/1";
  /** canonical target preset id, e.g. "lang/typescript" */
  to: string;
  files: ProjectFileReport[];
  counts: { total: number; translated: number; copied: number; refused: number; skipped: number };
};

export type WalkOptions = {
  include?: string[];
  exclude?: string[];
  /** extra gitignore-style patterns, applied after .gitignore/.slopignore */
  ignore?: string[];
  maxFileBytes?: number;
  /** parse .gitignore + .slopignore at the root (default true) */
  useIgnoreFiles?: boolean;
  /** apply DEFAULT_IGNORED_DIRS (default true; .git is always ignored) */
  defaultIgnores?: boolean;
};

export const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
export const DEFAULT_IGNORED_DIRS = [
  ".git", "node_modules", "dist", "build", "target",
  ".next", "vendor", "__pycache__", ".venv",
] as const;

// ------------------------------------------------------------------ globs

const normPath = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

/** Expand {a,b} alternates (nesting supported, commas inside {} only). */
function expandBraces(pattern: string): string[] {
  const start = pattern.indexOf("{");
  if (start === -1) return [pattern];
  let depth = 0, end = -1;
  for (let i = start; i < pattern.length; i++) {
    if (pattern[i] === "{") depth++;
    else if (pattern[i] === "}" && --depth === 0) { end = i; break; }
  }
  if (end === -1) return [pattern];
  const inner = pattern.slice(start + 1, end);
  const parts: string[] = [];
  let d = 0, last = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "{") d++;
    else if (inner[i] === "}") d--;
    else if (inner[i] === "," && d === 0) { parts.push(inner.slice(last, i)); last = i + 1; }
  }
  parts.push(inner.slice(last));
  if (parts.length < 2) return [pattern];
  return parts.flatMap((part) =>
    expandBraces(pattern.slice(0, start) + part + pattern.slice(end + 1)));
}

function globToRegExp(pattern: string): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        // ** crosses directories; "**/" and "/**/" also match zero dirs
        if (pattern[i + 2] === "/") { re += "(?:.*/)?"; i += 2; }
        else { re += ".*"; i += 1; }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[") {
      let j = i + 1;
      if (pattern[j] === "!" || pattern[j] === "^") j++;
      if (pattern[j] === "]") j++;
      while (j < pattern.length && pattern[j] !== "]") j++;
      if (j >= pattern.length) re += "\\[";
      else {
        let cls = pattern.slice(i + 1, j);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        re += `[${cls.replace(/\\/g, "\\\\")}]`;
        i = j;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(re + "$");
}

/**
 * Glob match, gitignore-flavoured:
 * - `*` / `?` / `[...]` within one path segment, `**` across segments
 *   (`**\/x`, `x/**`, `a/**\/b` all match zero directories too)
 * - `{a,b}` alternates
 * - a pattern with no `/` matches the basename at any depth (`*.log`)
 * - a trailing `/` matches that directory and everything under it (`dist/`)
 * - a leading `/` anchors to the root (otherwise `a/b` is root-anchored too)
 */
export function matchGlob(pattern: string, path: string): boolean {
  const p = normPath(path);
  let pat = pattern.replace(/\\/g, "/").trim();
  if (!pat) return false;
  const dirOnly = pat.endsWith("/");
  if (dirOnly) pat = pat.replace(/\/+$/, "");
  const anchored = pat.startsWith("/");
  pat = pat.replace(/^\.\//, "").replace(/^\//, "");
  if (!pat) return false;
  return expandBraces(pat).some((alt) => {
    const candidates = dirOnly
      ? p.split("/").map((_, i, segs) => segs.slice(0, i + 1).join("/"))
      : [p];
    return candidates.some((cand) =>
      anchored || alt.includes("/")
        ? globToRegExp(alt).test(cand)
        : globToRegExp(alt).test(cand.split("/").pop() ?? cand));
  });
}

/** Alias for matchGlob. */
export const globMatch = matchGlob;

/** Exclude/ignore semantics: matching a parent directory excludes its contents. */
function matchesExclude(patterns: string[], path: string): boolean {
  const segs = normPath(path).split("/");
  for (let i = 1; i <= segs.length; i++) {
    const prefix = segs.slice(0, i).join("/");
    const isAncestor = i < segs.length;
    for (const pat of patterns)
      if (matchGlob(isAncestor && !pat.endsWith("/") ? pat + "/" : pat, prefix) ||
          matchGlob(pat, prefix)) return true;
  }
  return false;
}

/** Include semantics: direct match, or a literal/dir pattern naming an ancestor. */
function matchesInclude(patterns: string[], path: string): boolean {
  if (patterns.some((pat) => matchGlob(pat, path))) return true;
  const segs = normPath(path).split("/");
  for (let i = 1; i < segs.length; i++) {
    const prefix = segs.slice(0, i).join("/");
    for (const pat of patterns)
      if ((pat.endsWith("/") || !/[*?[{]/.test(pat)) && matchGlob(pat, prefix)) return true;
  }
  return false;
}

// ------------------------------------------------------------- detection

/** Preset for a path's extension, or undefined for unknown/no extension. */
export function presetForPath(path: string): LanguagePreset | undefined {
  const base = normPath(path).split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined; // no ext, or dotfile like .gitignore
  const ext = base.slice(dot + 1).toLowerCase();
  // listPresets is id-sorted, so extension collisions resolve deterministically
  for (const preset of listPresets())
    if (preset.extensions.some((e) => e.replace(/^\./, "").toLowerCase() === ext))
      return preset;
  return undefined;
}

export function isBinaryContent(content: string | Uint8Array): boolean {
  if (typeof content === "string") return content.includes("\0");
  return content.includes(0);
}

const encoder = new TextEncoder();
const byteLength = (content: string | Uint8Array) =>
  typeof content === "string" ? encoder.encode(content).length : content.length;

const copyContent = (content: string | Uint8Array) =>
  typeof content === "string" ? content : content.slice();

// ---------------------------------------------------------- translateTree

export function translateTree(
  files: TreeFile[], opts: ProjectOptions,
): { files: TreeFile[]; report: ProjectReport } {
  const target = getPreset(opts.to);
  const onlyFrom = opts.from ? getPreset(opts.from) : undefined;
  const targetExt = (target.extensions[0] ?? "").replace(/^\./, "");
  const maxBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const copyUntranslated = opts.copyUntranslated ?? true;

  const out: TreeFile[] = [];
  const entries: ProjectFileReport[] = [];
  const counts = { total: files.length, translated: 0, copied: 0, refused: 0, skipped: 0 };
  const reserved = new Set<string>();

  const emit = (entry: ProjectFileReport, file: TreeFile) => {
    reserved.add(file.path);
    out.push(file);
    entry.outPath = file.path;
    counts[entry.status as "translated" | "copied" | "refused"]++;
    entries.push(entry);
  };
  const skip = (entry: ProjectFileReport) => { counts.skipped++; entries.push(entry); };

  for (const file of files) {
    const path = normPath(file.path);
    const base: ProjectFileReport = { path, status: "skipped" };

    if (opts.include?.length && !matchesInclude(opts.include, path)) {
      skip({ ...base, reason: "not matched by include" });
      continue;
    }
    if (opts.exclude?.length && matchesExclude(opts.exclude, path)) {
      skip({ ...base, reason: "matched by exclude" });
      continue;
    }
    if (byteLength(file.content) > maxBytes) {
      skip({ ...base, reason: `over maxFileBytes (${byteLength(file.content)} > ${maxBytes})` });
      continue;
    }

    const detected = presetForPath(path);
    if (detected) base.from = detected.id;

    // Untranslated bucket: binary, unknown extension, or other language.
    const DOC = new Set(["lang/markdown","lang/html","lang/latex","lang/typst","lang/rst","lang/asciidoc","lang/org","lang/xml","lang/css","lang/scss","lang/json","lang/yaml","lang/toml","lang/graphql","lang/protobuf","lang/thrift"]);
    const untranslatedReason = isBinaryContent(file.content)
      ? "binary content"
      : !detected
        ? "unknown extension"
        : onlyFrom && detected.id !== onlyFrom.id
          ? `source language ${detected.id} != from ${onlyFrom.id}`
          : DOC.has(detected.id) && !DOC.has(target.id)
            ? `document/data file, target ${target.id} is code`
            : undefined;
    if (untranslatedReason) {
      if (!copyUntranslated) {
        skip({ ...base, reason: `${untranslatedReason}; copyUntranslated=false` });
      } else if (reserved.has(path)) {
        skip({ ...base, reason: `output path collision: ${path} already emitted` });
      } else {
        emit({ ...base, status: "copied", reason: untranslatedReason },
          { path, content: copyContent(file.content) });
      }
      continue;
    }

    const source = detected!;
    if (source.id === target.id) {
      if (reserved.has(path)) {
        skip({ ...base, reason: `output path collision: ${path} already emitted` });
      } else {
        emit({ ...base, status: "copied", tier: "T0", reason: "already target language" },
          { path, content: copyContent(file.content) });
      }
      continue;
    }

    const text = typeof file.content === "string"
      ? file.content
      : new TextDecoder().decode(file.content);
    const outPath = path.replace(/\.[^/.]+$/, `.${targetExt}`);
    try {
      const result = translate(text, source, target, { allowLossy: opts.allowLossy });
      if (reserved.has(outPath)) {
        // Never overwrite an earlier output: keep the original instead.
        if (reserved.has(path)) {
          skip({ ...base, tier: result.report.tier, losses: result.report.entries,
            reason: `output path collision: ${outPath} and ${path} already emitted` });
        } else {
          emit({ ...base, status: "refused", tier: result.report.tier,
            losses: result.report.entries,
            reason: `output path collision: ${outPath} already emitted; original copied` },
            { path, content: copyContent(file.content) });
        }
        continue;
      }
      emit({ ...base, status: "translated", tier: result.report.tier, losses: result.report.entries },
        { path: outPath, content: result.code });
    } catch (e) {
      // T2 refusal (or any per-file failure): record, copy original, keep going.
      const losses = e instanceof Refusal ? e.report.entries : undefined;
      const tier = e instanceof Refusal ? e.report.tier : "T2";
      const reason = e instanceof Refusal
        ? `refused: ${losses!.filter((l) => l.tier === "T2")
            .map((l) => `${l.construct}: ${l.message}`).join("; ") || e.message}`
        : `refused: ${(e as Error).message}`;
      if (reserved.has(path)) {
        skip({ ...base, tier, losses, reason: `${reason}; output path collision: ${path} already emitted` });
      } else {
        emit({ ...base, status: "refused", tier, losses, reason },
          { path, content: copyContent(file.content) });
      }
    }
  }

  return { files: out, report: { schema: "slop.project/1", to: target.id, files: entries, counts } };
}

// ---------------------------------------------------------- walkDirectory

type IgnoreRule = { pattern: string; negated: boolean; dirOnly: boolean };

function parseIgnoreLines(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/\s+$/, "");
    if (!line.trim() || line.startsWith("#")) continue;
    let negated = false;
    if (line.startsWith("!")) { negated = true; line = line.slice(1); }
    else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
    line = line.trim();
    if (!line) continue;
    const dirOnly = line.endsWith("/");
    rules.push({ pattern: line, negated, dirOnly });
  }
  return rules;
}

/** Last matching rule wins (gitignore semantics). Ancestor dirs count. */
function isIgnored(rules: IgnoreRule[], path: string, isDir: boolean): boolean {
  let ignored = false;
  const segs = path.split("/");
  for (const rule of rules) {
    for (let i = 1; i <= segs.length; i++) {
      const prefix = segs.slice(0, i).join("/");
      const prefixIsDir = i < segs.length || isDir;
      if (rule.dirOnly && !prefixIsDir) continue;
      if (matchGlob(rule.pattern, prefix)) { ignored = !rule.negated; break; }
    }
  }
  return ignored;
}

/** Could a negation rule re-include something under this ignored directory?
 *  Only anchored-ish negations can (git cannot re-include under an excluded
 *  dir otherwise), so only those force descending into an ignored dir. */
function negationMayReach(rules: IgnoreRule[], dirPath: string): boolean {
  return rules.some((rule) => {
    if (!rule.negated) return false;
    const pat = rule.pattern.replace(/^\//, "").replace(/\/$/, "");
    if (pat.startsWith("**/")) return true;
    if (!pat.includes("/")) return false;
    const literalHead = pat.split("/").filter((s) => !/[*?[{]/.test(s)).join("/");
    return literalHead === dirPath || literalHead.startsWith(dirPath + "/") ||
      dirPath.startsWith(literalHead + "/");
  });
}

/**
 * Recursively walk a directory (sync, deterministic sorted order).
 * Honours DEFAULT_IGNORED_DIRS, root .gitignore + .slopignore (simple globs,
 * `!` negation best-effort), opts include/exclude/ignore and the size cap.
 * Symlinks are never followed. Binary files (NUL byte / invalid UTF-8) are
 * returned as Uint8Array, text as string. Empty directories are not
 * represented. Returns kept files plus every ignored path (pruned dirs are
 * listed once, contents not enumerated) and per-file read errors.
 */
export function walkDirectory(
  dir: string, opts: WalkOptions = {},
): { files: TreeFile[]; ignored: string[]; errors: { path: string; reason: string }[] } {
  const root = resolve(dir);
  if (!statSync(root).isDirectory()) throw new Error(`walkDirectory: not a directory: ${dir}`);
  const maxBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

  const rules: IgnoreRule[] = [];
  if (opts.defaultIgnores ?? true)
    for (const name of DEFAULT_IGNORED_DIRS)
      rules.push({ pattern: name + "/", negated: false, dirOnly: true });
  if (opts.useIgnoreFiles ?? true)
    for (const name of [".gitignore", ".slopignore"]) {
      try { rules.push(...parseIgnoreLines(readFileSync(join(root, name), "utf8"))); }
      catch { /* absent ignore file is fine */ }
    }
  for (const pattern of [...(opts.ignore ?? []), ...(opts.exclude ?? [])])
    rules.push(...parseIgnoreLines(pattern));

  const files: TreeFile[] = [];
  const ignored: string[] = [];
  const errors: { path: string; reason: string }[] = [];

  const visit = (absDir: string, relDir: string) => {
    let names: string[];
    try { names = readdirSync(absDir).sort(); }
    catch (e) { errors.push({ path: relDir || ".", reason: (e as Error).message }); return; }
    for (const name of names) {
      const abs = join(absDir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      let st;
      try { st = lstatSync(abs); }
      catch (e) { errors.push({ path: rel, reason: (e as Error).message }); continue; }

      if (st.isSymbolicLink()) { ignored.push(rel); continue; }
      if (rel.split("/").includes(".git")) { ignored.push(rel); continue; }

      if (st.isDirectory()) {
        if (isIgnored(rules, rel, true) && !negationMayReach(rules, rel)) {
          ignored.push(rel);
          continue;
        }
        visit(abs, rel);
        continue;
      }
      if (!st.isFile()) { ignored.push(rel); continue; }
      if (isIgnored(rules, rel, false)) { ignored.push(rel); continue; }
      if (opts.include?.length && !matchesInclude(opts.include, rel)) {
        ignored.push(rel);
        continue;
      }
      if (st.size > maxBytes) { ignored.push(rel); continue; }
      let bytes: Buffer;
      try { bytes = readFileSync(abs); }
      catch (e) { errors.push({ path: rel, reason: (e as Error).message }); continue; }
      if (bytes.length > maxBytes) { ignored.push(rel); continue; }
      if (bytes.includes(0)) {
        files.push({ path: rel, content: new Uint8Array(bytes) });
      } else {
        try {
          files.push({ path: rel, content: new TextDecoder("utf-8", { fatal: true }).decode(bytes) });
        } catch {
          files.push({ path: rel, content: new Uint8Array(bytes) });
        }
      }
    }
  };
  visit(root, "");
  return { files, ignored, errors };
}

// -------------------------------------------------------------- writeTree

/**
 * Write files under outDir, creating directories. Refuses (throws, writing
 * nothing) on absolute paths, `..` traversal, duplicate/conflicting paths,
 * and symlink components that would escape outDir. Returns written paths.
 */
export function writeTree(outDir: string, files: TreeFile[]): string[] {
  const seen = new Set<string>();
  for (const file of files) {
    const raw = file.path;
    if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.startsWith("\\") ||
        /^[a-zA-Z]:[\\/]/.test(raw))
      throw new Error(`writeTree: refusing absolute or empty path: ${JSON.stringify(raw)}`);
    const path = normPath(raw);
    const segs = path.split("/");
    if (!path || segs.some((s) => s === ".." || s === "" || s === "."))
      throw new Error(`writeTree: refusing path traversal: ${JSON.stringify(raw)}`);
    if (seen.has(path)) throw new Error(`writeTree: duplicate output path: ${path}`);
    for (let i = 1; i < segs.length; i++)
      if (seen.has(segs.slice(0, i).join("/")))
        throw new Error(`writeTree: path conflicts with earlier file: ${path}`);
    seen.add(path);
  }

  mkdirSync(outDir, { recursive: true });
  const root = realpathSync(outDir);

  // Pre-flight symlink check so a refusal writes nothing.
  for (const file of files) {
    const segs = normPath(file.path).split("/");
    let cur = root;
    for (let i = 0; i < segs.length; i++) {
      cur = join(cur, segs[i]);
      let st;
      try { st = lstatSync(cur); } catch { break; } // rest does not exist yet
      if (st.isSymbolicLink()) {
        const real = realpathSync(cur);
        if (real !== root && !real.startsWith(root + sep))
          throw new Error(`writeTree: refusing symlink escape: ${file.path}`);
        if (i === segs.length - 1)
          throw new Error(`writeTree: refusing to write through symlink: ${file.path}`);
      } else if (i < segs.length - 1 && !st.isDirectory()) {
        throw new Error(`writeTree: path component is not a directory: ${file.path}`);
      }
    }
  }

  const written: string[] = [];
  for (const file of files) {
    const path = normPath(file.path);
    const dest = join(root, ...path.split("/"));
    if (dest !== root && !dest.startsWith(root + sep))
      throw new Error(`writeTree: refusing path traversal: ${JSON.stringify(file.path)}`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, file.content);
    written.push(path);
  }
  return written;
}

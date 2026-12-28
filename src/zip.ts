// Dependency-free ZIP read/write (store + deflate via node:zlib, own CRC32).
//
// Scope, deliberately narrow and fail-closed:
// - Methods: 0 (store) and 8 (deflate) only.
// - No ZIP64, no encryption, no multi-disk/spanned archives: rejected with
//   clear errors instead of being half-parsed.
// - Path traversal entries (../, absolute, drive-letter, backslash,
//   symlink entries) are rejected on both read and write.
// - Zip-bomb bounds: declared uncompressed sizes are checked against caps
//   BEFORE inflating, and inflation itself is output-capped, so a lying
//   header cannot expand past the declared size. Defaults: 200 MiB total,
//   200 MiB per entry, compression ratio 100 for entries >= 1 MiB
//   (small highly-compressible entries are legitimate; raise/disable via
//   opts for archives of large repetitive data).
// - writeZip is deterministic: fixed DOS timestamp (1980-01-01), no
//   comments/extras, input order preserved, UTF-8 flag set.

import { deflateRawSync, inflateRawSync } from "node:zlib";

export type ZipEntry = { path: string; content: Uint8Array };

export interface ReadZipOptions {
  /** Cap on sum of declared uncompressed sizes. Default 200 MiB. */
  maxTotalUncompressedBytes?: number;
  /** Cap on any single entry's declared uncompressed size. Default 200 MiB. */
  maxEntryUncompressedBytes?: number;
  /**
   * Cap on uncompressed/compressed ratio per entry. Default 100, applied
   * only to entries >= 1 MiB; when set explicitly it applies to every
   * entry. Pass Infinity to disable.
   */
  maxCompressionRatio?: number;
  /** Cap on entry count. Default 65535 (the non-ZIP64 maximum). */
  maxEntries?: number;
}

export interface WriteZipOptions {
  /** "deflate" (default) or "store" (no compression). */
  method?: "deflate" | "store";
  /** zlib deflate level 0-9, default 6. Ignored for store. */
  level?: number;
}

export class ZipError extends Error {
  constructor(message: string) {
    super(`zip: ${message}`);
    this.name = "ZipError";
  }
}

const MIB = 1024 * 1024;
const DEFAULT_MAX_TOTAL = 200 * MIB;
const DEFAULT_MAX_ENTRY = 200 * MIB;
const DEFAULT_MAX_RATIO = 100;
const RATIO_MIN_ENTRY_BYTES = MIB;

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8 = 0x0800;

// Fixed timestamp for deterministic output: 1980-01-01 00:00:00 (DOS epoch).
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

// --- CRC32 (IEEE, table-driven) -------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// --- Path safety ------------------------------------------------------------

/**
 * Validate an entry path. Throws ZipError on anything that could escape an
 * extraction root or is ambiguous across platforms. Returns the path
 * unchanged (no silent normalization on write; read strips a leading "./"
 * before calling this, a common benign producer quirk).
 */
export function validateZipPath(path: string): string {
  if (path.length === 0) throw new ZipError("empty entry path");
  if (path.includes("\0")) throw new ZipError(`entry path contains NUL: ${JSON.stringify(path)}`);
  if (path.includes("\\")) {
    throw new ZipError(`entry path contains backslash (traversal risk): ${JSON.stringify(path)}`);
  }
  if (path.startsWith("/")) throw new ZipError(`absolute entry path rejected: ${JSON.stringify(path)}`);
  if (/^[a-zA-Z]:/.test(path)) {
    throw new ZipError(`drive-letter entry path rejected: ${JSON.stringify(path)}`);
  }
  const segments = path.split("/");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "..") throw new ZipError(`path traversal entry rejected: ${JSON.stringify(path)}`);
    if (seg === ".") throw new ZipError(`"." segment in entry path rejected: ${JSON.stringify(path)}`);
    // Empty segment = "//" or leading "/" (handled) — trailing "/" is a
    // directory entry and is the one allowed empty final segment.
    if (seg === "" && i !== segments.length - 1) {
      throw new ZipError(`empty segment in entry path rejected: ${JSON.stringify(path)}`);
    }
  }
  return path;
}

// --- Detection / helpers ----------------------------------------------------

/**
 * True if `input` looks like a ZIP: for bytes, a local-header / empty-archive
 * / spanned signature at offset 0; for a string, a ".zip" path suffix
 * (case-insensitive). Does not validate the archive — use readZip for that.
 */
export function isZip(input: Uint8Array | string): boolean {
  if (typeof input === "string") return /\.zip$/i.test(input);
  if (input.length < 4) return false;
  const sig = readU32(input, 0);
  return sig === SIG_LOCAL || sig === SIG_EOCD || sig === 0x08074b50;
}

/** Decode entries as UTF-8 text, keyed by path. Throws on invalid UTF-8. */
export function textEntries(entries: ZipEntry[]): Map<string, string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const out = new Map<string, string>();
  for (const e of entries) out.set(e.path, decoder.decode(e.content));
  return out;
}

// --- Little-endian readers --------------------------------------------------

function readU16(data: Uint8Array, off: number): number {
  return data[off] | (data[off + 1] << 8);
}

function readU32(data: Uint8Array, off: number): number {
  return (
    (data[off] |
      (data[off + 1] << 8) |
      (data[off + 2] << 16) |
      (data[off + 3] << 24)) >>>
    0
  );
}

function need(data: Uint8Array, off: number, len: number, what: string): void {
  if (off < 0 || len < 0 || off + len > data.length) {
    throw new ZipError(
      `truncated archive: ${what} at offset ${off} (${len} bytes) exceeds archive size ${data.length}`,
    );
  }
}

// --- Read -------------------------------------------------------------------

interface CentralEntry {
  path: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

export function readZip(data: Uint8Array, opts: ReadZipOptions = {}): ZipEntry[] {
  if (!(data instanceof Uint8Array)) throw new ZipError("readZip expects a Uint8Array");
  const maxTotal = opts.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL;
  const maxEntry = opts.maxEntryUncompressedBytes ?? DEFAULT_MAX_ENTRY;
  const maxRatio = opts.maxCompressionRatio ?? DEFAULT_MAX_RATIO;
  const ratioExplicit = opts.maxCompressionRatio !== undefined;
  const maxEntries = opts.maxEntries ?? 0xffff;

  // Locate End Of Central Directory: scan the tail (22-byte record + up to
  // 64KiB comment) backwards for the signature whose comment length exactly
  // reaches EOF.
  if (data.length < 22) {
    throw new ZipError(`truncated archive: ${data.length} bytes, no end-of-central-directory record`);
  }
  const scanStart = Math.max(0, data.length - (22 + 0xffff));
  let eocd = -1;
  for (let i = data.length - 22; i >= scanStart; i--) {
    if (readU32(data, i) === SIG_EOCD && i + 22 + readU16(data, i + 20) === data.length) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) {
    throw new ZipError("corrupt archive: end-of-central-directory record not found");
  }
  // ZIP64 locator sits immediately before the EOCD when present.
  if (eocd >= 20 && readU32(data, eocd - 20) === SIG_ZIP64_LOCATOR) {
    throw new ZipError("ZIP64 archives are not supported");
  }

  const diskNumber = readU16(data, eocd + 4);
  const cdDisk = readU16(data, eocd + 6);
  const entriesThisDisk = readU16(data, eocd + 8);
  const entryCount = readU16(data, eocd + 10);
  const cdSize = readU32(data, eocd + 12);
  const cdOffset = readU32(data, eocd + 16);

  if (
    entryCount === 0xffff ||
    entriesThisDisk === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new ZipError("ZIP64 archives are not supported");
  }
  if (diskNumber !== 0 || cdDisk !== 0 || entriesThisDisk !== entryCount) {
    throw new ZipError("multi-disk archives are not supported");
  }
  if (entryCount > maxEntries) {
    throw new ZipError(`too many entries: ${entryCount} exceeds limit ${maxEntries}`);
  }
  need(data, cdOffset, cdSize, "central directory");
  if (cdOffset + cdSize > eocd) {
    throw new ZipError("corrupt archive: central directory overlaps end-of-central-directory record");
  }

  // Pass 1: parse + validate central directory, enforce size caps on the
  // declared sizes before decompressing anything.
  const central: CentralEntry[] = [];
  const seen = new Set<string>();
  let totalUncompressed = 0;
  let pos = cdOffset;
  const decoder = new TextDecoder("utf-8", { fatal: false });

  for (let n = 0; n < entryCount; n++) {
    need(data, pos, 46, `central directory entry ${n}`);
    if (readU32(data, pos) === SIG_ZIP64_EOCD) {
      throw new ZipError("ZIP64 archives are not supported");
    }
    if (readU32(data, pos) !== SIG_CENTRAL) {
      throw new ZipError(`corrupt archive: bad central directory signature at offset ${pos}`);
    }
    const flags = readU16(data, pos + 8);
    const method = readU16(data, pos + 10);
    const crc = readU32(data, pos + 16);
    const compressedSize = readU32(data, pos + 20);
    const uncompressedSize = readU32(data, pos + 24);
    const nameLen = readU16(data, pos + 28);
    const extraLen = readU16(data, pos + 30);
    const commentLen = readU16(data, pos + 32);
    const diskStart = readU16(data, pos + 34);
    const externalAttrs = readU32(data, pos + 38);
    const localOffset = readU32(data, pos + 42);
    need(data, pos + 46, nameLen + extraLen + commentLen, `central directory entry ${n} name/extra/comment`);

    let path = decoder.decode(data.subarray(pos + 46, pos + 46 + nameLen));
    // Benign producer quirk: leading "./" segments.
    while (path.startsWith("./")) path = path.slice(2);
    validateZipPath(path);
    if (seen.has(path)) throw new ZipError(`duplicate entry path: ${JSON.stringify(path)}`);
    seen.add(path);

    if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) {
      throw new ZipError(`encrypted entries are not supported: ${JSON.stringify(path)}`);
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw new ZipError(
        `unsupported compression method ${method} for ${JSON.stringify(path)} (only store=0 and deflate=8)`,
      );
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff ||
      diskStart === 0xffff
    ) {
      throw new ZipError("ZIP64 archives are not supported");
    }
    if (diskStart !== 0) throw new ZipError("multi-disk archives are not supported");
    // Unix symlink entries can point outside the extraction root.
    const unixMode = externalAttrs >>> 16;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new ZipError(`symlink entry rejected: ${JSON.stringify(path)}`);
    }
    if (path.endsWith("/") && uncompressedSize !== 0) {
      throw new ZipError(`corrupt archive: directory entry with content: ${JSON.stringify(path)}`);
    }
    if (uncompressedSize > maxEntry) {
      throw new ZipError(
        `entry ${JSON.stringify(path)} uncompressed size ${uncompressedSize} exceeds per-entry limit ${maxEntry} (possible zip bomb)`,
      );
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotal) {
      throw new ZipError(
        `total uncompressed size exceeds limit ${maxTotal} bytes (possible zip bomb)`,
      );
    }
    if (
      Number.isFinite(maxRatio) &&
      (ratioExplicit || uncompressedSize >= RATIO_MIN_ENTRY_BYTES) &&
      uncompressedSize > 0
    ) {
      const ratio = compressedSize === 0 ? Infinity : uncompressedSize / compressedSize;
      if (ratio > maxRatio) {
        throw new ZipError(
          `entry ${JSON.stringify(path)} compression ratio ${ratio.toFixed(1)} exceeds limit ${maxRatio} (possible zip bomb)`,
        );
      }
    }

    central.push({ path, flags, method, crc, compressedSize, uncompressedSize, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (pos !== cdOffset + cdSize) {
    throw new ZipError("corrupt archive: central directory size mismatch");
  }

  // Pass 2: extract via local headers (central directory is authoritative
  // for sizes/CRC; local header is cross-checked, data descriptor flag
  // means local sizes may be zero and are ignored).
  const entries: ZipEntry[] = [];
  for (const c of central) {
    need(data, c.localOffset, 30, `local header for ${JSON.stringify(c.path)}`);
    if (readU32(data, c.localOffset) !== SIG_LOCAL) {
      throw new ZipError(
        `corrupt archive: bad local header signature for ${JSON.stringify(c.path)} at offset ${c.localOffset}`,
      );
    }
    const localFlags = readU16(data, c.localOffset + 6);
    const localMethod = readU16(data, c.localOffset + 8);
    const localNameLen = readU16(data, c.localOffset + 26);
    const localExtraLen = readU16(data, c.localOffset + 28);
    if (localFlags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) {
      throw new ZipError(`encrypted entries are not supported: ${JSON.stringify(c.path)}`);
    }
    if (localMethod !== c.method) {
      throw new ZipError(`corrupt archive: local/central method mismatch for ${JSON.stringify(c.path)}`);
    }
    need(data, c.localOffset + 30, localNameLen + localExtraLen, `local header name/extra for ${JSON.stringify(c.path)}`);
    let localPath = decoder.decode(
      data.subarray(c.localOffset + 30, c.localOffset + 30 + localNameLen),
    );
    while (localPath.startsWith("./")) localPath = localPath.slice(2);
    if (localPath !== c.path) {
      throw new ZipError(
        `corrupt archive: local/central name mismatch (${JSON.stringify(localPath)} vs ${JSON.stringify(c.path)})`,
      );
    }

    const dataStart = c.localOffset + 30 + localNameLen + localExtraLen;
    need(data, dataStart, c.compressedSize, `compressed data for ${JSON.stringify(c.path)}`);
    const compressed = data.subarray(dataStart, dataStart + c.compressedSize);

    let content: Uint8Array;
    if (c.method === METHOD_STORE) {
      if (c.compressedSize !== c.uncompressedSize) {
        throw new ZipError(
          `corrupt archive: stored entry ${JSON.stringify(c.path)} compressed size ${c.compressedSize} != uncompressed size ${c.uncompressedSize}`,
        );
      }
      content = Uint8Array.from(compressed);
    } else {
      let inflated: Buffer;
      try {
        inflated = inflateRawSync(compressed, {
          // Hard output cap: a lying header cannot expand past declared size.
          maxOutputLength: Math.max(c.uncompressedSize, 1),
        });
      } catch (err) {
        throw new ZipError(
          `corrupt archive: deflate data for ${JSON.stringify(c.path)} failed to inflate (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      content = Uint8Array.from(inflated);
    }
    if (content.length !== c.uncompressedSize) {
      throw new ZipError(
        `corrupt archive: entry ${JSON.stringify(c.path)} inflated to ${content.length} bytes, header declares ${c.uncompressedSize}`,
      );
    }
    if (crc32(content) !== c.crc) {
      throw new ZipError(`corrupt archive: CRC32 mismatch for ${JSON.stringify(c.path)}`);
    }
    entries.push({ path: c.path, content });
  }
  return entries;
}

// --- Write ------------------------------------------------------------------

export function writeZip(entries: ZipEntry[], opts: WriteZipOptions = {}): Uint8Array {
  const methodName = opts.method ?? "deflate";
  if (methodName !== "deflate" && methodName !== "store") {
    throw new ZipError(`unknown write method ${JSON.stringify(methodName)} (use "deflate" or "store")`);
  }
  const level = opts.level ?? 6;
  if (!Number.isInteger(level) || level < 0 || level > 9) {
    throw new ZipError(`deflate level must be an integer 0-9, got ${level}`);
  }
  if (entries.length > 0xffff) {
    throw new ZipError(`too many entries: ${entries.length} (ZIP64 not supported)`);
  }

  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const chunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    validateZipPath(entry.path);
    if (seen.has(entry.path)) throw new ZipError(`duplicate entry path: ${JSON.stringify(entry.path)}`);
    seen.add(entry.path);
    if (!(entry.content instanceof Uint8Array)) {
      throw new ZipError(`entry ${JSON.stringify(entry.path)} content must be a Uint8Array`);
    }
    const isDir = entry.path.endsWith("/");
    if (isDir && entry.content.length !== 0) {
      throw new ZipError(`directory entry must have empty content: ${JSON.stringify(entry.path)}`);
    }
    if (entry.content.length >= 0xffffffff) {
      throw new ZipError(`entry too large (ZIP64 not supported): ${JSON.stringify(entry.path)}`);
    }

    const nameBytes = encoder.encode(entry.path);
    if (nameBytes.length > 0xffff) throw new ZipError(`entry path too long: ${JSON.stringify(entry.path)}`);
    const crc = crc32(entry.content);
    const method = isDir || methodName === "store" ? METHOD_STORE : METHOD_DEFLATE;
    const compressed =
      method === METHOD_STORE
        ? entry.content
        : new Uint8Array(deflateRawSync(entry.content, { level }));
    if (offset >= 0xffffffff) throw new ZipError("archive too large (ZIP64 not supported)");

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, SIG_LOCAL, true);
    local.setUint16(4, method === METHOD_DEFLATE ? 20 : 10, true); // version needed
    local.setUint16(6, FLAG_UTF8, true);
    local.setUint16(8, method, true);
    local.setUint16(10, DOS_TIME, true);
    local.setUint16(12, DOS_DATE, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, compressed.length, true);
    local.setUint32(22, entry.content.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true); // extra length
    chunks.push(new Uint8Array(local.buffer), nameBytes, compressed);

    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, SIG_CENTRAL, true);
    central.setUint16(4, (3 << 8) | 20, true); // version made by: Unix, 2.0
    central.setUint16(6, method === METHOD_DEFLATE ? 20 : 10, true);
    central.setUint16(8, FLAG_UTF8, true);
    central.setUint16(10, method, true);
    central.setUint16(12, DOS_TIME, true);
    central.setUint16(14, DOS_DATE, true);
    central.setUint32(16, crc, true);
    central.setUint32(20, compressed.length, true);
    central.setUint32(24, entry.content.length, true);
    central.setUint16(28, nameBytes.length, true);
    // extra/comment/disk/internal attrs all zero (bytes 30-37).
    const unixMode = isDir ? 0o40755 : 0o100644;
    central.setUint32(38, (unixMode << 16) >>> 0, true);
    central.setUint32(42, offset, true);
    centralChunks.push(new Uint8Array(central.buffer), nameBytes);

    offset += 30 + nameBytes.length + compressed.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const c of centralChunks) cdSize += c.length;
  if (cdOffset >= 0xffffffff || cdSize >= 0xffffffff) {
    throw new ZipError("archive too large (ZIP64 not supported)");
  }

  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, SIG_EOCD, true);
  // disk numbers zero (bytes 4-7)
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, cdSize, true);
  eocd.setUint32(16, cdOffset, true);
  eocd.setUint16(20, 0, true); // comment length

  const all = [...chunks, ...centralChunks, new Uint8Array(eocd.buffer)];
  const total = all.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of all) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

// ZIP read/write: roundtrip, store+deflate, traversal/bomb rejection,
// corrupt-input errors. Run: bun test tests/zip.test.ts
import { describe, expect, test } from "bun:test";
import {
  ZipError,
  crc32,
  isZip,
  readZip,
  textEntries,
  writeZip,
  type ZipEntry,
} from "../../packages/kernel/src/zip";

const enc = new TextEncoder();
const entry = (path: string, text: string): ZipEntry => ({ path, content: enc.encode(text) });

/** Offset of the (single) central directory header in a writeZip archive. */
function centralOffset(zip: Uint8Array): number {
  const eocd = zip.length - 22;
  return new DataView(zip.buffer, zip.byteOffset, zip.byteLength).getUint32(eocd + 16, true);
}

function patchU16(zip: Uint8Array, off: number, value: number): Uint8Array {
  const copy = Uint8Array.from(zip);
  new DataView(copy.buffer).setUint16(off, value, true);
  return copy;
}

function patchU32(zip: Uint8Array, off: number, value: number): Uint8Array {
  const copy = Uint8Array.from(zip);
  new DataView(copy.buffer).setUint32(off, value, true);
  return copy;
}

/** Replace every occurrence of `from` with same-length `to` (local+central names). */
function renameEverywhere(zip: Uint8Array, from: string, to: string): Uint8Array {
  expect(to.length).toBe(from.length);
  const copy = Uint8Array.from(zip);
  const needle = enc.encode(from);
  const replacement = enc.encode(to);
  outer: for (let i = 0; i + needle.length <= copy.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (copy[i + j] !== needle[j]) continue outer;
    }
    copy.set(replacement, i);
  }
  return copy;
}

describe("roundtrip", () => {
  test("nested paths, binary, unicode names/content, empty file, dir entry", () => {
    const binary = new Uint8Array(256 * 4);
    for (let i = 0; i < binary.length; i++) binary[i] = i % 256;
    const entries: ZipEntry[] = [
      entry("README.md", "# hello\n"),
      entry("src/deep/nested/file.ts", "export const x = 1;\n"),
      { path: "assets/blob.bin", content: binary },
      entry("příliš/žluťoučký kůň.txt", "Příliš žluťoučký kůň úpěl ďábelské ódy 🐴"),
      entry("empty.txt", ""),
      { path: "emptydir/", content: new Uint8Array(0) },
    ];
    const back = readZip(writeZip(entries));
    expect(back.map((e) => e.path)).toEqual(entries.map((e) => e.path));
    for (let i = 0; i < entries.length; i++) {
      expect(back[i].content).toEqual(entries[i].content);
    }
  });

  test("empty zip", () => {
    const zip = writeZip([]);
    expect(zip.length).toBe(22);
    expect(isZip(zip)).toBe(true);
    expect(readZip(zip)).toEqual([]);
  });

  test("deterministic: same input, same bytes; fixed 1980 timestamp", () => {
    const entries = [entry("a.txt", "alpha"), entry("b/c.txt", "beta")];
    const one = writeZip(entries);
    expect(writeZip(entries)).toEqual(one);
    // Local header DOS time/date at offsets 10/12: 00:00:00, 1980-01-01.
    const view = new DataView(one.buffer, one.byteOffset, one.byteLength);
    expect(view.getUint16(10, true)).toBe(0);
    expect(view.getUint16(12, true)).toBe(0x21);
    // UTF-8 flag set.
    expect(view.getUint16(6, true) & 0x800).toBe(0x800);
  });

  test("store and deflate methods both roundtrip and are recorded", () => {
    const entries = [entry("a.txt", "a".repeat(1000))];
    const stored = writeZip(entries, { method: "store" });
    const deflated = writeZip(entries, { method: "deflate" });
    const methodOf = (z: Uint8Array) =>
      new DataView(z.buffer, z.byteOffset, z.byteLength).getUint16(8, true);
    expect(methodOf(stored)).toBe(0);
    expect(methodOf(deflated)).toBe(8);
    expect(deflated.length).toBeLessThan(stored.length);
    expect(readZip(stored)[0].content).toEqual(entries[0].content);
    expect(readZip(deflated)[0].content).toEqual(entries[0].content);
  });

  test("crc32 known vector", () => {
    expect(crc32(enc.encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });

  test("isZip + textEntries helpers", () => {
    expect(isZip("archive.ZIP")).toBe(true);
    expect(isZip("archive.tar")).toBe(false);
    expect(isZip(enc.encode("not a zip at all"))).toBe(false);
    expect(isZip(new Uint8Array(0))).toBe(false);
    const texts = textEntries(readZip(writeZip([entry("a.txt", "hi"), entry("b.txt", "čau")])));
    expect(texts.get("a.txt")).toBe("hi");
    expect(texts.get("b.txt")).toBe("čau");
  });
});

describe("path safety", () => {
  test("writeZip rejects traversal / absolute / drive / backslash / duplicates", () => {
    for (const bad of ["../evil.txt", "a/../../evil.txt", "/evil.txt", "C:/evil.txt", "C:evil.txt", "a\\evil.txt", "a//b.txt", "./a.txt", ""]) {
      expect(() => writeZip([entry(bad, "x")])).toThrow(ZipError);
    }
    expect(() => writeZip([entry("a.txt", "1"), entry("a.txt", "2")])).toThrow(/duplicate/);
  });

  test("readZip rejects crafted traversal entries", () => {
    const base = writeZip([entry("aa/evil.txt", "x")]);
    expect(() => readZip(renameEverywhere(base, "aa/evil.txt", "../evil.txt"))).toThrow(/traversal/);
    expect(() => readZip(renameEverywhere(base, "aa/evil.txt", "aa\\evil.txt"))).toThrow(/backslash/);
    const abs = writeZip([entry("aevil.txt", "x")]);
    expect(() => readZip(renameEverywhere(abs, "aevil.txt", "/evil.txt"))).toThrow(/absolute/);
    const drive = writeZip([entry("aaevil.txt", "x")]);
    expect(() => readZip(renameEverywhere(drive, "aaevil.txt", "C:evil.txt"))).toThrow(/drive-letter/);
  });

  test("readZip rejects symlink entries and duplicates", () => {
    const zip = writeZip([entry("link.txt", "/etc/passwd")]);
    const symlink = patchU32(zip, centralOffset(zip) + 38, (0o120777 << 16) >>> 0);
    expect(() => readZip(symlink)).toThrow(/symlink/);

    const two = writeZip([entry("a.txt", "1"), entry("b.txt", "2")]);
    expect(() => readZip(renameEverywhere(two, "b.txt", "a.txt"))).toThrow(/duplicate/);
  });
});

describe("zip bombs", () => {
  const repetitive: ZipEntry[] = [
    { path: "big.txt", content: new Uint8Array(100_000).fill(0x61) },
    entry("small.txt", "hello"),
  ];

  test("per-entry and total caps", () => {
    const zip = writeZip(repetitive);
    expect(() => readZip(zip, { maxEntryUncompressedBytes: 1000 })).toThrow(/per-entry limit/);
    expect(() => readZip(zip, { maxTotalUncompressedBytes: 1000 })).toThrow(/total uncompressed/);
    expect(readZip(zip, { maxTotalUncompressedBytes: 200_000 }).length).toBe(2);
  });

  test("explicit ratio cap applies to every entry", () => {
    const zip = writeZip(repetitive);
    expect(() => readZip(zip, { maxCompressionRatio: 10 })).toThrow(/compression ratio/);
    expect(readZip(zip, { maxCompressionRatio: Infinity }).length).toBe(2);
  });

  test("default ratio cap rejects large highly-compressible entries, opt raises it", () => {
    const zip = writeZip([{ path: "zeros.bin", content: new Uint8Array(2 * 1024 * 1024) }]);
    expect(() => readZip(zip)).toThrow(/compression ratio/);
    expect(readZip(zip, { maxCompressionRatio: Infinity })[0].content.length).toBe(2 * 1024 * 1024);
  });
});

describe("unsupported / corrupt", () => {
  const base = writeZip([entry("a.txt", "hello world")]);
  const cd = centralOffset(base);

  test("encrypted flag rejected", () => {
    expect(() => readZip(patchU16(base, cd + 8, 0x0001 | 0x800))).toThrow(/encrypted/);
  });

  test("unsupported method rejected", () => {
    expect(() => readZip(patchU16(base, cd + 10, 99))).toThrow(/unsupported compression method 99/);
  });

  test("zip64 rejected (central size sentinel and EOCD count sentinel)", () => {
    expect(() => readZip(patchU32(base, cd + 24, 0xffffffff))).toThrow(/ZIP64/);
    expect(() => readZip(patchU16(base, base.length - 22 + 10, 0xffff))).toThrow(/ZIP64/);
  });

  test("truncated and garbage input", () => {
    expect(() => readZip(new Uint8Array(0))).toThrow(/truncated/);
    expect(() => readZip(enc.encode("definitely not a zip archive, just text"))).toThrow(/not found/);
    expect(() => readZip(base.subarray(0, base.length - 10))).toThrow(ZipError);
    expect(() => readZip(base.subarray(0, 20))).toThrow(ZipError);
  });

  test("CRC mismatch and corrupted deflate data", () => {
    expect(() => readZip(patchU32(base, cd + 16, 0xdeadbeef))).toThrow(/CRC32 mismatch/);
    const corrupted = Uint8Array.from(base);
    corrupted[30 + "a.txt".length] ^= 0xff; // first compressed byte
    expect(() => readZip(corrupted)).toThrow(ZipError);
  });

  test("local/central name mismatch", () => {
    const renamed = Uint8Array.from(base);
    renamed[30] = "z".charCodeAt(0); // local name only
    expect(() => readZip(renamed)).toThrow(/name mismatch/);
  });
});

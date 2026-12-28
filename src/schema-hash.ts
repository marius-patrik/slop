// Schema hash + version handshake — INV: mismatch is a refusal naming both
// hashes, never silent drift (docs/dfnew-adr-04-surfaces-selfhost.md §5).
//
// Two hashes over canonical JSON (sorted keys, no whitespace):
//   semantic — what a peer must agree on to interoperate. Documentation-only
//              keys (description/doc/comment/example/span/…) are stripped and
//              set-valued keys (required/tags/surfaces/…) are sorted+deduped,
//              so rewording a doc or reordering a set is NOT a breaking change.
//   artifact — the exact JSON content, docs and spans included. Formatting
//              and key order still don't matter; any content change does.
// Semantic equal + artifact different = compatible drift (reported, allowed).
// Semantic different = incompatible unless the server explicitly lists the
// client's semantic hash as accepted (a declared compat alias, never guessed
// from version numbers alone).
import { createHash } from "node:crypto";
import type { Module } from "./ir";

export type JsonValue =
  | null | boolean | number | string
  | JsonValue[] | { [key: string]: JsonValue };

/** Keys that never affect interoperability; stripped for the semantic hash. */
export const NON_SEMANTIC_KEYS = new Set([
  "span", "description", "doc", "docs", "comment", "comments", "$comment",
  "example", "examples", "title", "deprecatedMessage", "sourceText",
]);

/** Keys whose array value is a set: order/duplicates carry no meaning. */
export const SET_KEYS = new Set([
  "required", "tags", "surfaces", "capabilities", "permissions", "aliases",
  "extensions", "acceptedSemanticHashes", "supportedVersions",
]);

export class SchemaHashError extends Error {
  code = "SLOP-SCHEMA-002";
  constructor(message: string) { super(message); this.name = "SchemaHashError"; }
}

export class SchemaMismatchError extends Error {
  code = "SLOP-SCHEMA-001";
  constructor(
    message: string,
    public client: HandshakeOffer,
    public server: HandshakeOffer,
    public reasons: string[],
  ) { super(message); this.name = "SchemaMismatchError"; }
}

/**
 * Canonical JSON: sorted object keys, `undefined` object values dropped,
 * -0 normalised to 0. Rejects anything JSON cannot represent exactly
 * (non-finite numbers, bigint, functions, symbols, undefined in arrays,
 * circular structures, class instances with hidden state is NOT detected —
 * pass plain data) instead of silently hashing a lossy projection.
 */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  const enc = (v: unknown, path: string): string => {
    if (v === null) return "null";
    switch (typeof v) {
      case "boolean": return v ? "true" : "false";
      case "number":
        if (!Number.isFinite(v))
          throw new SchemaHashError(`canonicalJson: non-finite number at ${path}`);
        return JSON.stringify(v === 0 ? 0 : v);
      case "string": return JSON.stringify(v);
      case "undefined":
        throw new SchemaHashError(`canonicalJson: undefined at ${path} (arrays must not contain holes/undefined)`);
      case "object": {
        if (seen.has(v)) throw new SchemaHashError(`canonicalJson: circular structure at ${path}`);
        seen.add(v);
        try {
          if (Array.isArray(v))
            return `[${v.map((item, i) => enc(item, `${path}[${i}]`)).join(",")}]`;
          const o = v as Record<string, unknown>;
          const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
          return `{${keys.map((k) => `${JSON.stringify(k)}:${enc(o[k], `${path}.${k}`)}`).join(",")}}`;
        } finally { seen.delete(v); }
      }
      default:
        throw new SchemaHashError(`canonicalJson: unsupported ${typeof v} at ${path}`);
    }
  };
  return enc(value, "$");
}

/** Deep-copy with non-semantic keys stripped and set-valued keys normalised. */
export function semanticProjection(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(semanticProjection);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || NON_SEMANTIC_KEYS.has(k)) continue;
      let projected = semanticProjection(v);
      if (SET_KEYS.has(k) && Array.isArray(projected) &&
          projected.every((x) => ["string", "number", "boolean"].includes(typeof x))) {
        projected = [...new Set(projected.map((x) => canonicalJson(x)))]
          .sort().map((s) => JSON.parse(s) as unknown);
      }
      out[k] = projected;
    }
    return out;
  }
  return value;
}

const sha256 = (text: string) =>
  `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

/** Hash of the exact JSON content (docs/spans included). */
export function artifactHash(value: unknown): string {
  return sha256(canonicalJson(value));
}

/** Hash of the interoperability-relevant projection only. */
export function semanticHash(value: unknown): string {
  return sha256(canonicalJson(semanticProjection(value)));
}

export type SchemaFingerprint = {
  schema: "slop.schema-hash/1";
  algorithm: "sha256";
  version?: string;
  semanticHash: string;
  artifactHash: string;
};

/** Both hashes (+ optional declared version) for a schema/IR/manifest value. */
export function schemaFingerprint(value: unknown, version?: string): SchemaFingerprint {
  if (version !== undefined) parseVersion(version); // validate early
  return {
    schema: "slop.schema-hash/1", algorithm: "sha256",
    ...(version !== undefined ? { version } : {}),
    semanticHash: semanticHash(value),
    artifactHash: artifactHash(value),
  };
}

/** IR module fingerprints. Semantic hash ignores spans/comments-as-docs only
 *  where they sit under non-semantic keys; comment *decls* are content. */
export const irSemanticHash = (m: Module): string => semanticHash(m);
export const irArtifactHash = (m: Module): string => artifactHash(m);

// ---------------------------------------------------------------- versions

export type Version = { major: number; minor: number; patch: number; raw: string };

/** Parse `1`, `1.2` or `1.2.3` (missing parts = 0). Anything else refuses. */
export function parseVersion(raw: string): Version {
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(raw.trim());
  if (!m) throw new SchemaHashError(`bad version ${JSON.stringify(raw)} — expected "1", "1.2" or "1.2.3"`);
  return { major: +m[1], minor: +(m[2] ?? 0), patch: +(m[3] ?? 0), raw: raw.trim() };
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a), y = parseVersion(b);
  return x.major - y.major || x.minor - y.minor || x.patch - y.patch;
}

/** Highest version both sides list, or undefined when the sets are disjoint. */
export function negotiateVersion(
  clientVersions: string[], serverVersions: string[],
): string | undefined {
  const server = new Set(serverVersions.map((v) => {
    const p = parseVersion(v); return `${p.major}.${p.minor}.${p.patch}`;
  }));
  const common = clientVersions.filter((v) => {
    const p = parseVersion(v); return server.has(`${p.major}.${p.minor}.${p.patch}`);
  });
  return common.sort(compareVersions).at(-1);
}

// --------------------------------------------------------------- handshake

export type HandshakeOffer = {
  /** versions this side can speak; defaults to [version] when given */
  versions?: string[];
  version?: string;
  semanticHash: string;
  artifactHash?: string;
  /** server-side only: extra client semantic hashes explicitly accepted */
  acceptedSemanticHashes?: string[];
  /** free label for refusal messages, e.g. "panel" / "daemon" */
  name?: string;
};

export type Compatibility = {
  compatible: boolean;
  /** exact = same semantic+artifact; compatible = semantic matches (or is an
   *  accepted alias) with artifact drift; incompatible = refusal */
  status: "exact" | "compatible" | "incompatible";
  negotiatedVersion?: string;
  clientSemanticHash: string;
  serverSemanticHash: string;
  clientArtifactHash?: string;
  serverArtifactHash?: string;
  /** human-readable, names both hashes/versions on mismatch */
  reasons: string[];
};

const HASH_RE = /^sha256:[0-9a-f]{64}$/;

function offerVersions(o: HandshakeOffer, side: string): string[] {
  const versions = o.versions ?? (o.version !== undefined ? [o.version] : []);
  if (!versions.length)
    throw new SchemaHashError(`handshake: ${side} offer declares no version(s)`);
  versions.forEach(parseVersion);
  return versions;
}

/**
 * Client/server compatibility check. Pure; never guesses: semantic-hash
 * mismatch is incompatible unless the server declared that exact client
 * hash in acceptedSemanticHashes, and versions must intersect exactly
 * (no implicit "same major is probably fine").
 */
export function checkCompatibility(
  client: HandshakeOffer, server: HandshakeOffer,
): Compatibility {
  for (const [side, o] of [["client", client], ["server", server]] as const) {
    if (!HASH_RE.test(o.semanticHash))
      throw new SchemaHashError(`handshake: ${side} semanticHash is not "sha256:<64 hex>": ${JSON.stringify(o.semanticHash)}`);
    if (o.artifactHash !== undefined && !HASH_RE.test(o.artifactHash))
      throw new SchemaHashError(`handshake: ${side} artifactHash is not "sha256:<64 hex>"`);
  }
  const clientVersions = offerVersions(client, "client");
  const serverVersions = offerVersions(server, "server");
  const reasons: string[] = [];
  const negotiatedVersion = negotiateVersion(clientVersions, serverVersions);
  if (!negotiatedVersion)
    reasons.push(
      `no common version: client speaks [${clientVersions.join(", ")}], ` +
      `server speaks [${serverVersions.join(", ")}]`);

  const semanticMatch = client.semanticHash === server.semanticHash;
  const acceptedAlias = !semanticMatch &&
    (server.acceptedSemanticHashes ?? []).includes(client.semanticHash);
  if (!semanticMatch && !acceptedAlias)
    reasons.push(
      `semantic schema hash mismatch: client ${client.semanticHash} != server ${server.semanticHash}`);
  if (acceptedAlias)
    reasons.push(
      `client semantic hash ${client.semanticHash} accepted as declared alias of server ${server.semanticHash}`);

  const artifactKnown = client.artifactHash !== undefined && server.artifactHash !== undefined;
  const artifactMatch = artifactKnown && client.artifactHash === server.artifactHash;
  if (semanticMatch && artifactKnown && !artifactMatch)
    reasons.push(
      `artifact drift only (docs/spans/metadata): client ${client.artifactHash} != server ${server.artifactHash}; semantic hash matches`);

  const compatible = negotiatedVersion !== undefined && (semanticMatch || acceptedAlias);
  return {
    compatible,
    status: !compatible ? "incompatible"
      : semanticMatch && (!artifactKnown || artifactMatch) ? "exact" : "compatible",
    ...(negotiatedVersion ? { negotiatedVersion } : {}),
    clientSemanticHash: client.semanticHash,
    serverSemanticHash: server.semanticHash,
    ...(client.artifactHash ? { clientArtifactHash: client.artifactHash } : {}),
    ...(server.artifactHash ? { serverArtifactHash: server.artifactHash } : {}),
    reasons,
  };
}

/** checkCompatibility, but incompatible = SchemaMismatchError (fail closed). */
export function handshake(client: HandshakeOffer, server: HandshakeOffer): Compatibility {
  const result = checkCompatibility(client, server);
  if (!result.compatible)
    throw new SchemaMismatchError(
      `schema handshake refused (${client.name ?? "client"} -> ${server.name ?? "server"}): ` +
      result.reasons.join("; "),
      client, server, result.reasons);
  return result;
}

/** Build a handshake offer straight from a schema value. */
export function offerFor(
  value: unknown, versions: string[], extra: Partial<HandshakeOffer> = {},
): HandshakeOffer {
  const fp = schemaFingerprint(value);
  return {
    versions, semanticHash: fp.semanticHash, artifactHash: fp.artifactHash, ...extra,
  };
}

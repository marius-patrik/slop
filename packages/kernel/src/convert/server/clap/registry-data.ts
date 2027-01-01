// Compact CLI registry data: the canonical procedure registry projected
// into data the generic Rust builder (builder.rs) consumes at startup.
//
// Root fix for the old generateClap: no per-procedure Rust code at all.
// Procedures, args, help text and schemas are DATA; one hand-written
// builder (~hundreds of lines, emitted verbatim) constructs the whole
// clap::Command tree from this data. Schemas are interned by canonical
// content, so a schema shared by 500 procedures is stored once.

import type { JsonSchema, Procedure, Registry } from "../types";

export type CliArgType =
  | "string" | "integer" | "number" | "boolean" | "enum" | "array" | "json";

export interface CliArg {
  /** Input field name, exactly as the procedure expects it. */
  name: string;
  /** Flag name without `--` (kebab-case, collision-adjusted). */
  long: string;
  type: CliArgType;
  required: boolean;
  help: string;
  valueName: string;
  possibleValues?: string[];
  /** Item type for type:"array" (scalar items only; else type:"json"). */
  itemType?: "string" | "integer" | "number" | "boolean" | "enum";
  defaultValue?: string;
}

export interface CliProcedure {
  id: string;
  /** Kebab-case command path segments, e.g. ["files", "copy"]. */
  path: string[];
  /** Visible aliases for the leaf command (unique among siblings). */
  aliases: string[];
  kind: "query" | "mutation";
  auth: "public" | "protected" | "host";
  effects: string[];
  about: string;
  longAbout: string;
  descriptionSource: "doc" | "fallback";
  args: CliArg[];
  /** Index into CliRegistryData.schemas, or null for no input. */
  inputSchema: number | null;
  source: string;
}

export interface CliNamespace {
  /** Kebab-case path segments of the namespace node. */
  path: string[];
  aliases: string[];
  /** Number of procedures under this namespace. */
  procedures: number;
}

export interface CliRegistryData {
  schema: "slop.convert.cli/1";
  /** Hash-consed schema nodes (see buildSchemaGraph); may be omitted
   *  from the CLI data file — the builder derives args without them. */
  schemas: JsonSchema[];
  procedures: CliProcedure[];
  namespaces: CliNamespace[];
  stats: {
    procedures: number;
    withDocDescription: number;
    fallbackDescriptions: number;
    args: number;
    jsonArgs: number;
    schemasInterned: number;
    schemaReferences: number;
  };
}

export function kebab(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase();
}

function humanize(seg: string): string {
  const words = kebab(seg).split("-").filter(Boolean);
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Canonical JSON: sorted keys recursively. Interning key + size measure. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

const RESERVED_FLAGS = new Set([
  "json", "stdin", "output", "remote", "idempotency-key", "help", "version",
]);

function constraintSummary(prop: JsonSchema): string[] {
  const bits: string[] = [];
  if (typeof prop.format === "string") bits.push(`format: ${prop.format}`);
  if (typeof prop.minLength === "number") bits.push(`min ${prop.minLength} chars`);
  if (typeof prop.maxLength === "number") bits.push(`max ${prop.maxLength} chars`);
  if (typeof prop.minimum === "number") bits.push(`>= ${prop.minimum}`);
  if (typeof prop.maximum === "number") bits.push(`<= ${prop.maximum}`);
  if (typeof prop.exclusiveMinimum === "number") bits.push(`> ${prop.exclusiveMinimum}`);
  if (typeof prop.exclusiveMaximum === "number") bits.push(`< ${prop.exclusiveMaximum}`);
  if (typeof prop.pattern === "string") bits.push(`pattern: ${prop.pattern}`);
  if (typeof prop["x-slop-transform"] === "string")
    bits.push(`${prop["x-slop-transform"]} applied before validation`);
  if (prop["x-slop-optional"] === true) bits.push("optional");
  return bits;
}

function argHelp(name: string, prop: JsonSchema, type: CliArgType): string {
  const parts: string[] = [];
  if (typeof prop.description === "string" && prop.description.trim()) {
    parts.push(prop.description.trim().replace(/\s+/g, " "));
  }
  if (type === "json") parts.push("JSON value");
  if (type === "array") parts.push("repeatable");
  parts.push(...constraintSummary(prop));
  if (prop.default !== undefined) parts.push(`default: ${JSON.stringify(prop.default)}`);
  return parts.length ? parts.join("; ") : humanize(name);
}

function scalarType(prop: JsonSchema): CliArgType | null {
  if (Array.isArray(prop.enum) && prop.enum.every((v) => typeof v === "string")) return "enum";
  switch (prop.type) {
    case "string": return "string";
    case "integer": return "integer";
    case "number": return "number";
    case "boolean": return "boolean";
    default: return null;
  }
}

function toCliArg(name: string, prop: JsonSchema, required: boolean): CliArg {
  let long = kebab(name);
  if (RESERVED_FLAGS.has(long)) long = `input-${long}`;
  const scalar = scalarType(prop);
  let type: CliArgType;
  let itemType: CliArg["itemType"];
  if (scalar) {
    type = scalar;
  } else if (prop.type === "array") {
    const items = (prop.items ?? {}) as JsonSchema;
    const itemScalar = scalarType(items);
    if (itemScalar && itemScalar !== "boolean") {
      type = "array";
      itemType = itemScalar;
    } else {
      type = "json";
    }
  } else {
    type = "json";
  }
  const arg: CliArg = {
    name,
    long,
    type,
    required: required && prop.default === undefined,
    help: argHelp(name, prop, type),
    valueName: long.toUpperCase().replaceAll("-", "_"),
  };
  if (type === "enum") arg.possibleValues = (prop.enum as string[]).slice();
  if (type === "array" && itemType === "enum") {
    arg.possibleValues = (((prop.items as JsonSchema).enum) as string[]).slice();
  }
  if (itemType) arg.itemType = itemType;
  if (prop.default !== undefined && type !== "json" && type !== "array") {
    arg.defaultValue = String(prop.default);
  }
  return arg;
}

function procedureArgs(p: Procedure): CliArg[] {
  const schema = p.inputSchema;
  if (!schema) return [];
  const wholeOptional = schema["x-slop-optional"] === true;
  if (schema.type === "object" && schema.properties) {
    const required = new Set((schema.required as string[] | undefined) ?? []);
    return Object.entries(schema.properties as Record<string, JsonSchema>).map(
      ([name, prop]) => toCliArg(name, prop ?? {}, required.has(name) && !wholeOptional),
    );
  }
  // Non-object input: one --value flag typed from the schema.
  return [toCliArg("value", schema, !wholeOptional)];
}

function aboutText(p: Procedure): { about: string; longAbout: string; source: "doc" | "fallback" } {
  const segs = p.id.split(".");
  const meta = `Procedure ${p.id} (${p.kind}, ${p.auth} auth). Source: ${p.file}:${p.line}.`;
  if (p.description?.trim()) {
    const doc = p.description.trim().replace(/\s+/g, " ");
    const firstSentence = doc.split(/(?<=[.!?])\s/)[0]!;
    const about = firstSentence.length > 80
      ? `${firstSentence.slice(0, 77).replace(/\s+\S*$/, "")}...`
      : firstSentence;
    return { about, longAbout: `${doc}\n\n${meta}`, source: "doc" };
  }
  const leaf = humanize(segs[segs.length - 1]!);
  const ns = segs.slice(0, -1).map((s) => kebab(s)).join(" ");
  const about = ns ? `${leaf} (${ns} ${p.kind})` : `${leaf} (${p.kind})`;
  return {
    about,
    longAbout: `${about}. No doc comment in source; description derived from the procedure id.\n\n${meta}`,
    source: "fallback",
  };
}

/** Short alias for a long segment, only when unique among siblings. */
function aliasCandidates(seg: string): string[] {
  if (seg.length <= 10) return [];
  const parts = seg.split("-");
  const candidates: string[] = [];
  if (parts.length > 1) {
    candidates.push(`${parts[0]}-${parts[1]!.slice(0, 3)}`);
    candidates.push(parts.map((w) => w.slice(0, 4)).join("-"));
  }
  candidates.push(seg.slice(0, 4));
  return candidates.filter((a) => a.length >= 3 && a !== seg);
}

export function buildCliRegistry(registry: Registry): CliRegistryData {
  const graph = buildSchemaGraph(registry);

  const procedures: CliProcedure[] = registry.procedures.map((p) => {
    const { about, longAbout, source } = aboutText(p);
    const inputSchema = graph.roots.get(p.id) ?? null;
    return {
      id: p.id,
      path: p.id.split(".").map(kebab),
      aliases: [],
      kind: p.kind,
      auth: p.auth,
      effects: p.effects,
      about,
      longAbout,
      descriptionSource: source,
      args: procedureArgs(p),
      inputSchema,
      source: `${p.file}:${p.line}`,
    };
  });
  procedures.sort((a, b) => a.id.localeCompare(b.id));

  // Namespaces + sibling-unique aliases for leaves and namespaces.
  const nsCounts = new Map<string, number>();
  for (const p of procedures) {
    for (let i = 1; i < p.path.length; i++) {
      const key = p.path.slice(0, i).join(" ");
      nsCounts.set(key, (nsCounts.get(key) ?? 0) + 1);
    }
  }
  const siblings = new Map<string, Set<string>>();
  const addSibling = (parent: string, seg: string) => {
    if (!siblings.has(parent)) siblings.set(parent, new Set());
    siblings.get(parent)!.add(seg);
  };
  for (const p of procedures) {
    p.path.forEach((seg, i) => addSibling(p.path.slice(0, i).join(" "), seg));
  }
  const claimedAliases = new Map<string, Set<string>>();
  const uniqueAlias = (parent: string, seg: string): string[] => {
    const sibs = siblings.get(parent) ?? new Set();
    const claimed = claimedAliases.get(parent) ?? new Set<string>();
    for (const cand of aliasCandidates(seg)) {
      if (!sibs.has(cand) && !claimed.has(cand)) {
        claimed.add(cand);
        claimedAliases.set(parent, claimed);
        return [cand];
      }
    }
    return [];
  };
  for (const p of procedures) {
    p.aliases = uniqueAlias(p.path.slice(0, -1).join(" "), p.path[p.path.length - 1]!);
  }
  const namespaces: CliNamespace[] = [...nsCounts.entries()]
    .map(([key, count]) => {
      const path = key.split(" ");
      return {
        path,
        aliases: uniqueAlias(path.slice(0, -1).join(" "), path[path.length - 1]!),
        procedures: count,
      };
    })
    .sort((a, b) => a.path.join(" ").localeCompare(b.path.join(" ")));

  const withDoc = procedures.filter((p) => p.descriptionSource === "doc").length;
  return {
    schema: "slop.convert.cli/1",
    schemas: graph.nodes,
    procedures,
    namespaces,
    stats: {
      procedures: procedures.length,
      withDocDescription: withDoc,
      fallbackDescriptions: procedures.length - withDoc,
      args: procedures.reduce((n, p) => n + p.args.length, 0),
      jsonArgs: procedures.reduce((n, p) => n + p.args.filter((a) => a.type === "json").length, 0),
      schemasInterned: graph.nodes.length,
      schemaReferences: procedures.filter((p) => p.inputSchema !== null).length,
    },
  };
}

/** Compact JSON data file the Rust builder embeds/loads. */
export function generateCliRegistryJson(registry: Registry): string {
  return stableStringify(compactCliData(buildCliRegistry(registry))) + "\n";
}

/**
 * Whole-registry JSON with interned schemas (replaces the 72 MB inlined
 * form): procedures reference schemas by index into `schemas[]`.
 */
export function generateInternedRegistryJson(registry: Registry): string {
  const graph = buildSchemaGraph(registry);
  return stableStringify({
    schema: registry.schema,
    schemas: graph.nodes,
    procedures: registry.procedures.map((p) => ({
      id: p.id, kind: p.kind, auth: p.auth,
      inputSchema: graph.roots.get(p.id) ?? null,
      inputExact: p.inputExact, file: p.file, line: p.line,
      bodyRef: p.bodyRef, description: p.description,
    })),
    losses: registry.losses,
    stats: registry.stats,
  }) + "\n";
}

/**
 * Hash-consed schema graph: every unique subschema object in the whole
 * registry is stored once; children are replaced by {"$slopRef": index}.
 * Whole-schema interning only got 73 MB -> 23 MB because DockFlow schemas
 * are large and mostly unique at the top level while sharing structure
 * underneath; this interns at every level.
 */
export interface SchemaGraph {
  nodes: JsonSchema[];
  /** Root node index per procedure id (null = no input). */
  roots: Map<string, number | null>;
}

export function buildSchemaGraph(registry: Registry): SchemaGraph {
  const nodeIndex = new Map<string, number>();
  const nodes: JsonSchema[] = [];

  const intern = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(intern);
    if (value === null || typeof value !== "object") return value;
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) obj[k] = intern(v);
    }
    const key = stableStringify(obj);
    let idx = nodeIndex.get(key);
    if (idx === undefined) {
      idx = nodes.length;
      nodeIndex.set(key, idx);
      nodes.push(obj as JsonSchema);
    }
    return { $slopRef: idx };
  };

  const roots = new Map<string, number | null>();
  for (const p of registry.procedures) {
    if (!p.inputSchema) {
      roots.set(p.id, null);
      continue;
    }
    const { ["x-slop-optional"]: _o, ...rest } = p.inputSchema;
    const ref = intern(rest) as { $slopRef: number };
    roots.set(p.id, ref.$slopRef);
  }
  return { nodes, roots };
}

/** Expand a hash-consed schema node back to a plain JSON Schema. */
export function expandSchema(graph: SchemaGraph, root: number | null): JsonSchema | null {
  if (root === null) return null;
  const expand = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(expand);
    if (value === null || typeof value !== "object") return value;
    const obj = value as Record<string, unknown>;
    if (typeof obj.$slopRef === "number" && Object.keys(obj).length === 1) {
      return expand(graph.nodes[obj.$slopRef]);
    }
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, expand(v)]));
  };
  return expand({ $slopRef: root }) as JsonSchema;
}

/**
 * Compact form for the emitted data file: defaults omitted, fallback
 * help text omitted (builder.rs derives it from path/kind/auth/source),
 * doc text stored once. Builder must derive exactly what aboutText()
 * derives here — the two are tested against each other via snapshots.
 */
export function compactCliData(data: CliRegistryData): Record<string, unknown> {
  return {
    schema: data.schema,
    namespaces: data.namespaces.map((ns) => ({
      path: ns.path,
      ...(ns.aliases.length ? { aliases: ns.aliases } : {}),
      procedures: ns.procedures,
    })),
    procedures: data.procedures.map((p) => ({
      id: p.id,
      path: p.path,
      ...(p.aliases.length ? { aliases: p.aliases } : {}),
      kind: p.kind,
      auth: p.auth,
      effects: p.effects,
      ...(p.descriptionSource === "doc"
        ? { about: p.about, longAbout: p.longAbout.split("\n\nProcedure ")[0] }
        : {}),
      args: p.args.map((a) => ({
        name: a.name,
        long: a.long,
        type: a.type,
        ...(a.required ? { required: true } : {}),
        ...(a.help !== humanize(a.name) ? { help: a.help } : {}),
        ...(a.possibleValues ? { possibleValues: a.possibleValues } : {}),
        ...(a.itemType ? { itemType: a.itemType } : {}),
        ...(a.defaultValue !== undefined ? { defaultValue: a.defaultValue } : {}),
      })),
      ...(p.inputSchema !== null ? { inputSchema: p.inputSchema } : {}),
      source: p.source,
    })),
    stats: data.stats,
  };
}

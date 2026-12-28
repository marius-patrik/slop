// slop SDK v2 — schema is the single source of truth.
//
// One schema declaration derives, mechanically:
//   - the TypeScript type            (Infer<S>, no `any` at call sites)
//   - runtime validation             (validate, path-named errors)
//   - JSON Schema                    (MCP tool input, API docs, CLI help)
//   - the Rust type                  (codegen.ts: struct/enum/Vec/Option)
// Spike v1 had 4 scalar types + `any` everywhere + hand-duplicated
// signatures in TS and Rust. Here a signature exists exactly once.

export type SchemaKind =
  | "string" | "integer" | "number" | "boolean"
  | "enum" | "array" | "object" | "optional" | "nullable" | "record";

export interface Schema<T = unknown> {
  readonly kind: SchemaKind;
  readonly description?: string;
  readonly default?: T;
  readonly min?: number;
  readonly max?: number;
  readonly values?: readonly string[];            // enum
  readonly item?: Schema<unknown>;                // array / optional / nullable / record
  readonly fields?: Readonly<Record<string, Schema<unknown>>>; // object
  /** phantom: carries T for inference, never present at runtime */
  readonly _type?: T;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

type Fields = Record<string, Schema<unknown>>;
type InferFields<F extends Fields> = {
  [K in keyof F as undefined extends Infer<F[K]> ? never : K]: Infer<F[K]>;
} & {
  [K in keyof F as undefined extends Infer<F[K]> ? K : never]?: Exclude<Infer<F[K]>, undefined>;
};

interface Opts<T> { description?: string; default?: T; min?: number; max?: number }

const mk = <T>(s: Schema<T>): Schema<T> => Object.freeze(s);

export const s = {
  string: (o: Opts<string> = {}) => mk<string>({ kind: "string", ...o }),
  integer: (o: Opts<number> = {}) => mk<number>({ kind: "integer", ...o }),
  number: (o: Opts<number> = {}) => mk<number>({ kind: "number", ...o }),
  boolean: (o: Opts<boolean> = {}) => mk<boolean>({ kind: "boolean", ...o }),
  enum: <const V extends readonly string[]>(values: V, o: Opts<V[number]> = {}) =>
    mk<V[number]>({ kind: "enum", values, ...o }),
  array: <I>(item: Schema<I>, o: Opts<I[]> = {}) =>
    mk<I[]>({ kind: "array", item: item as Schema<unknown>, ...o }),
  record: <I>(item: Schema<I>, o: Opts<Record<string, I>> = {}) =>
    mk<Record<string, I>>({ kind: "record", item: item as Schema<unknown>, ...o }),
  optional: <I>(item: Schema<I>) =>
    mk<I | undefined>({ kind: "optional", item: item as Schema<unknown> }),
  nullable: <I>(item: Schema<I>) =>
    mk<I | null>({ kind: "nullable", item: item as Schema<unknown> }),
  object: <F extends Fields>(fields: F, o: Opts<InferFields<F>> = {}) =>
    mk<InferFields<F>>({ kind: "object", fields, ...o }),
};

// --- validation --------------------------------------------------------------

export class SchemaError extends Error {
  constructor(public path: string, message: string) {
    super(`${path || "<root>"}: ${message}`);
    this.name = "SchemaError";
  }
}

/** Validate + apply defaults. Returns a fresh value; never mutates input. */
export function validate<T>(schema: Schema<T>, value: unknown, path = ""): T {
  if (value === undefined) {
    if (schema.default !== undefined) return structuredClone(schema.default);
    if (schema.kind === "optional") return undefined as T;
    if (schema.kind === "object") value = {}; // fill field defaults below
    else throw new SchemaError(path, "required");
  }
  switch (schema.kind) {
    case "optional":
      return validate(schema.item!, value, path) as T;
    case "nullable":
      return (value === null ? null : validate(schema.item!, value, path)) as T;
    case "string": {
      if (typeof value !== "string") throw new SchemaError(path, `expected string, got ${typeof value}`);
      // min/max on strings = length bounds (same fields as numeric bounds)
      if (schema.min !== undefined && value.length < schema.min)
        throw new SchemaError(path, `length ${value.length} < min ${schema.min}`);
      if (schema.max !== undefined && value.length > schema.max)
        throw new SchemaError(path, `length ${value.length} > max ${schema.max}`);
      return value as T;
    }
    case "boolean":
      if (typeof value !== "boolean") throw new SchemaError(path, `expected boolean, got ${typeof value}`);
      return value as T;
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value))
        throw new SchemaError(path, `expected ${schema.kind}, got ${JSON.stringify(value)}`);
      if (schema.kind === "integer" && !Number.isInteger(value))
        throw new SchemaError(path, `expected integer, got ${value}`);
      if (schema.min !== undefined && value < schema.min)
        throw new SchemaError(path, `${value} < min ${schema.min}`);
      if (schema.max !== undefined && value > schema.max)
        throw new SchemaError(path, `${value} > max ${schema.max}`);
      return value as T;
    }
    case "enum":
      if (typeof value !== "string" || !schema.values!.includes(value))
        throw new SchemaError(path, `expected one of ${schema.values!.join("|")}, got ${JSON.stringify(value)}`);
      return value as T;
    case "array": {
      if (!Array.isArray(value)) throw new SchemaError(path, "expected array");
      return value.map((v, i) => validate(schema.item!, v, `${path}[${i}]`)) as T;
    }
    case "record": {
      if (value === null || typeof value !== "object" || Array.isArray(value))
        throw new SchemaError(path, "expected object");
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, validate(schema.item!, v, path ? `${path}.${k}` : k)]),
      ) as T;
    }
    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value))
        throw new SchemaError(path, "expected object");
      const input = value as Record<string, unknown>;
      const fields = schema.fields!;
      for (const k of Object.keys(input))
        if (!(k in fields)) throw new SchemaError(path ? `${path}.${k}` : k, "unknown field");
      const out: Record<string, unknown> = {};
      for (const [k, f] of Object.entries(fields)) {
        const v = validate(f, input[k], path ? `${path}.${k}` : k);
        if (v !== undefined) out[k] = v;
      }
      return out as T;
    }
  }
}

// --- JSON Schema (MCP / API / CLI help projection) ---------------------------

export function toJsonSchema(schema: Schema<unknown>): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  if (schema.description) base.description = schema.description;
  if (schema.default !== undefined) base.default = schema.default;
  switch (schema.kind) {
    case "string": {
      const out = { ...base, type: "string" } as Record<string, unknown>;
      if (schema.min !== undefined) out.minLength = schema.min;
      if (schema.max !== undefined) out.maxLength = schema.max;
      return out;
    }
    case "boolean": return { ...base, type: "boolean" };
    case "integer":
    case "number": {
      const out = { ...base, type: schema.kind } as Record<string, unknown>;
      if (schema.min !== undefined) out.minimum = schema.min;
      if (schema.max !== undefined) out.maximum = schema.max;
      return out;
    }
    case "enum": return { ...base, type: "string", enum: [...schema.values!] };
    case "array": return { ...base, type: "array", items: toJsonSchema(schema.item!) };
    case "record": return { ...base, type: "object", additionalProperties: toJsonSchema(schema.item!) };
    case "optional": return toJsonSchema(schema.item!);
    case "nullable": return { ...base, anyOf: [toJsonSchema(schema.item!), { type: "null" }] };
    case "object": {
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [k, f] of Object.entries(schema.fields!)) {
        properties[k] = toJsonSchema(f);
        if (f.kind !== "optional" && f.default === undefined) required.push(k);
      }
      return { ...base, type: "object", properties, required, additionalProperties: false };
    }
  }
}

// Enum schema -> real Rust enum + TS union.
//
// Additive module: ../codegen.ts maps `enum` to Rust `String`, so an
// invalid value type-checks in Rust and only fails at runtime validation.
// Here the generated Rust type IS the value set (serde rename keeps the
// wire format identical to the schema strings), and the TS projection is
// the literal union. Same schema, no drift.
import type { Schema } from "../schema.ts";

export const pascal = (n: string): string =>
  n.split(/[^A-Za-z0-9]+/).filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
export const snake = (n: string): string =>
  n.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();

/** Validated enum values: non-empty, unique, Rust-variant-nameable. */
export function enumValues(schema: Schema<unknown>, nameHint = "Value"): readonly string[] {
  if (schema.kind !== "enum") throw new Error(`codegen enum ${nameHint}: kind is ${schema.kind}, not enum`);
  const values = schema.values ?? [];
  if (values.length === 0) throw new Error(`codegen enum ${nameHint}: no values`);
  const seen = new Set<string>();
  const variants = new Map<string, string>();
  for (const v of values) {
    if (seen.has(v)) throw new Error(`codegen enum ${nameHint}: duplicate value ${JSON.stringify(v)}`);
    seen.add(v);
    const variant = rustVariant(v);
    const clash = variants.get(variant);
    if (clash !== undefined)
      throw new Error(`codegen enum ${nameHint}: values ${JSON.stringify(clash)} and ${JSON.stringify(v)} both map to Rust variant ${variant}`);
    variants.set(variant, v);
  }
  return values;
}

/** "in-progress" -> "InProgress", "2fa" -> "V2fa" (variants can't start with a digit). */
export function rustVariant(value: string): string {
  const p = pascal(value);
  if (!p) throw new Error(`codegen enum: value ${JSON.stringify(value)} has no nameable characters`);
  return /^[0-9]/.test(p) ? `V${p}` : p;
}

/** Rust enum definition; serde wire format = the exact schema strings. */
export function genRustEnum(schema: Schema<unknown>, name: string): string {
  const values = enumValues(schema, name);
  const type = pascal(name);
  const arms = values.map((v) =>
    `    #[serde(rename = ${JSON.stringify(v)})]\n    ${rustVariant(v)},`).join("\n");
  const all = values.map((v) => `${type}::${rustVariant(v)}`).join(", ");
  const asStr = values.map((v) => `            ${type}::${rustVariant(v)} => ${JSON.stringify(v)},`).join("\n");
  return `#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ${type} {
${arms}
}

impl ${type} {
    pub const ALL: [${type}; ${values.length}] = [${all}];
    pub fn as_str(&self) -> &'static str {
        match self {
${asStr}
        }
    }
}`;
}

/** TS literal union type expression: `"red" | "in-progress"`. */
export function tsUnion(schema: Schema<unknown>, nameHint = "Value"): string {
  return enumValues(schema, nameHint).map((v) => JSON.stringify(v)).join(" | ");
}

/** Named TS declaration + runtime value list, mirroring the Rust ALL. */
export function genTsEnum(schema: Schema<unknown>, name: string): string {
  const type = pascal(name);
  const values = enumValues(schema, name);
  return `export type ${type} = ${tsUnion(schema, name)};
export const ${snake(name).toUpperCase()}_VALUES: readonly ${type}[] = [${values.map((v) => JSON.stringify(v)).join(", ")}];`;
}

export interface EnumDef { name: string; values: readonly string[] }

/**
 * Every enum reachable from a schema, named by position
 * (`<hint>`, `<hint>_<field>`, item keeps the hint). Identical name+values
 * dedupe; same name with different values is a hard error, never a
 * silent rename that would break generated-code consumers.
 */
export function collectEnums(schema: Schema<unknown>, nameHint: string, out: EnumDef[] = []): EnumDef[] {
  if (schema.kind === "enum") {
    const name = pascal(nameHint);
    const values = enumValues(schema, name);
    const prev = out.find((e) => e.name === name);
    if (prev) {
      if (prev.values.join("\0") !== values.join("\0"))
        throw new Error(`codegen enum ${name}: conflicting value sets [${prev.values.join("|")}] vs [${values.join("|")}]`);
    } else out.push({ name, values });
  } else if (schema.kind === "object") {
    for (const [k, f] of Object.entries(schema.fields!)) collectEnums(f, `${nameHint}_${k}`, out);
  } else if (schema.item) collectEnums(schema.item, nameHint, out);
  return out;
}

/** Enum-aware Rust type (../codegen.ts rustType maps enum -> String). */
export function rustType(schema: Schema<unknown>, nameHint = "Value"): string {
  switch (schema.kind) {
    case "string": return "String";
    case "enum": enumValues(schema, nameHint); return pascal(nameHint);
    case "integer": return "i64";
    case "number": return "f64";
    case "boolean": return "bool";
    case "array": return `Vec<${rustType(schema.item!, nameHint)}>`;
    case "record": return `std::collections::BTreeMap<String, ${rustType(schema.item!, nameHint)}>`;
    case "optional": case "nullable": return `Option<${rustType(schema.item!, nameHint)}>`;
    case "object": return pascal(nameHint);
  }
}

/** TS type expression; enums inline as literal unions, objects by name. */
export function tsType(schema: Schema<unknown>, nameHint = "Value"): string {
  switch (schema.kind) {
    case "string": return "string";
    case "enum": return tsUnion(schema, nameHint);
    case "integer": case "number": return "number";
    case "boolean": return "boolean";
    case "array": {
      const inner = tsType(schema.item!, nameHint);
      return schema.item!.kind === "enum" || schema.item!.kind === "optional" || schema.item!.kind === "nullable"
        ? `(${inner})[]` : `${inner}[]`;
    }
    case "record": return `Record<string, ${tsType(schema.item!, nameHint)}>`;
    case "optional": return `${tsType(schema.item!, nameHint)} | undefined`;
    case "nullable": return `${tsType(schema.item!, nameHint)} | null`;
    case "object": return pascal(nameHint);
  }
}

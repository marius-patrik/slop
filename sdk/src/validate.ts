// Parameter validation against ParamDef declarations. Zero dependencies.
import type { ParamDef, Params } from "./define";

export class ValidationError extends Error {
  issues: string[];

  constructor(issues: string[]) {
    super(`validation failed: ${issues.join("; ")}`);
    this.name = "ValidationError";
    this.issues = issues;
  }
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function checkValue(key: string, def: ParamDef, value: unknown, issues: string[]): void {
  switch (def.type) {
    case "string":
      if (typeof value !== "string") {
        issues.push(`${key}: expected string, got ${typeName(value)}`);
        return;
      }
      break;
    case "boolean":
      if (typeof value !== "boolean") {
        issues.push(`${key}: expected boolean, got ${typeName(value)}`);
        return;
      }
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push(`${key}: expected number, got ${typeName(value)}`);
        return;
      }
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        issues.push(`${key}: expected integer, got ${typeName(value)}`);
        return;
      }
      break;
  }
  if (typeof value === "number") {
    if (def.min !== undefined && value < def.min) {
      issues.push(`${key}: ${value} is below min ${def.min}`);
    }
    if (def.max !== undefined && value > def.max) {
      issues.push(`${key}: ${value} is above max ${def.max}`);
    }
  }
  if (def.enum !== undefined && !def.enum.includes(value)) {
    issues.push(
      `${key}: ${JSON.stringify(value)} is not one of ${def.enum.map((v) => JSON.stringify(v)).join(", ")}`,
    );
  }
}

function cloneDefault(value: unknown): unknown {
  if (value !== null && typeof value === "object") return structuredClone(value);
  return value;
}

/**
 * Validate `input` against `defs`, applying defaults.
 * Unknown keys, missing required values, type/min/max/enum violations are
 * all collected and thrown together as a ValidationError.
 */
export function validateParams(
  defs: Params | undefined,
  input: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const declared: Params = defs ?? {};
  const given: Record<string, unknown> = input ?? {};
  const issues: string[] = [];
  const out: Record<string, unknown> = {};

  for (const key of Object.keys(given)) {
    if (!(key in declared)) issues.push(`${key}: unknown parameter`);
  }

  for (const [key, def] of Object.entries(declared)) {
    let value = given[key];
    if (value === undefined && def.default !== undefined) {
      value = cloneDefault(def.default);
    }
    if (value === undefined) {
      if (def.required) issues.push(`${key}: required parameter missing`);
      continue;
    }
    checkValue(key, def, value, issues);
    out[key] = value;
  }

  if (issues.length > 0) throw new ValidationError(issues);
  return out;
}

// Schema breaking-change diff.
//
// Semantics: input compatibility (can existing callers / persisted
// payloads still be accepted?). Breaking = removed, renamed,
// type-narrowed, or newly-required. Additive (new optional/defaulted
// field, new enum value, widened type/bounds) is non-breaking.
// Caveat, stated not hidden: for *outputs*, adding an enum value can
// break exhaustive consumers; that direction is the caller's call and
// the change is still reported (kind "enum-value-added") so a stricter
// policy can reclassify it.
import type { Schema } from "../schema.ts";
import type { ComponentDef } from "../core.ts";

export type ChangeKind =
  | "field-removed" | "field-renamed" | "field-added" | "required-added"
  | "required-removed" | "type-narrowed" | "type-widened" | "type-changed"
  | "enum-value-removed" | "enum-value-added"
  | "bound-narrowed" | "bound-widened" | "default-changed"
  | "action-removed" | "action-renamed" | "action-added";

export interface SchemaChange {
  path: string;
  kind: ChangeKind;
  severity: "breaking" | "non-breaking";
  detail: string;
}

const breaking = (path: string, kind: ChangeKind, detail: string): SchemaChange =>
  ({ path, kind, severity: "breaking", detail });
const ok = (path: string, kind: ChangeKind, detail: string): SchemaChange =>
  ({ path, kind, severity: "non-breaking", detail });

const isRequired = (s: Schema<unknown>) => s.kind !== "optional" && s.default === undefined;

/** Canonical structural fingerprint (description/default excluded) for rename pairing. */
function fingerprint(s: Schema<unknown>): string {
  const fields = s.fields
    ? Object.fromEntries(Object.keys(s.fields).sort().map((k) => [k, JSON.parse(fingerprint(s.fields![k]!))]))
    : undefined;
  return JSON.stringify({
    kind: s.kind, values: s.values, min: s.min, max: s.max,
    item: s.item ? JSON.parse(fingerprint(s.item)) : undefined, fields,
  });
}

function diffBounds(a: Schema<unknown>, b: Schema<unknown>, path: string, out: SchemaChange[]): void {
  // min raised / max lowered / bound added = narrowing; inverse = widening.
  const check = (label: "min" | "max", av: number | undefined, bv: number | undefined) => {
    if (av === bv) return;
    const narrowed = bv !== undefined && (av === undefined || (label === "min" ? bv > av : bv < av));
    out.push(narrowed
      ? breaking(path, "bound-narrowed", `${label} ${av ?? "none"} -> ${bv}`)
      : ok(path, "bound-widened", `${label} ${av} -> ${bv ?? "none"}`));
  };
  check("min", a.min, b.min);
  check("max", a.max, b.max);
}

export function diffSchemas(
  oldS: Schema<unknown>, newS: Schema<unknown>, path = "", out: SchemaChange[] = [],
): SchemaChange[] {
  const at = path || "<root>";

  // optional / nullable wrappers: gaining one widens, losing one narrows.
  for (const wrap of ["optional", "nullable"] as const) {
    const aW = oldS.kind === wrap, bW = newS.kind === wrap;
    if (aW && !bW) {
      out.push(breaking(at, wrap === "optional" ? "required-added" : "type-narrowed",
        `${wrap} removed: previously-accepted ${wrap === "optional" ? "absence" : "null"} now rejected`));
      return diffSchemas(oldS.item!, newS, path, out);
    }
    if (!aW && bW) {
      out.push(ok(at, wrap === "optional" ? "required-removed" : "type-widened", `${wrap} added`));
      return diffSchemas(oldS, newS.item!, path, out);
    }
    if (aW && bW) return diffSchemas(oldS.item!, newS.item!, path, out);
  }

  if (oldS.kind !== newS.kind) {
    const widening =
      (oldS.kind === "integer" && newS.kind === "number") ||
      (oldS.kind === "enum" && newS.kind === "string");
    const narrowing =
      (oldS.kind === "number" && newS.kind === "integer") ||
      (oldS.kind === "string" && newS.kind === "enum");
    out.push(widening ? ok(at, "type-widened", `${oldS.kind} -> ${newS.kind}`)
      : breaking(at, narrowing ? "type-narrowed" : "type-changed", `${oldS.kind} -> ${newS.kind}`));
    return out; // deeper comparison across kinds is meaningless
  }

  diffBounds(oldS, newS, at, out);
  if (JSON.stringify(oldS.default) !== JSON.stringify(newS.default))
    out.push(ok(at, "default-changed", `default ${JSON.stringify(oldS.default)} -> ${JSON.stringify(newS.default)}`));

  switch (oldS.kind) {
    case "enum": {
      const a = oldS.values ?? [], b = newS.values ?? [];
      for (const v of a) if (!b.includes(v))
        out.push(breaking(at, "enum-value-removed", `value ${JSON.stringify(v)} removed (rename counts as removal)`));
      for (const v of b) if (!a.includes(v))
        out.push(ok(at, "enum-value-added", `value ${JSON.stringify(v)} added`));
      break;
    }
    case "array": case "record":
      diffSchemas(oldS.item!, newS.item!, `${path}[]`, out);
      break;
    case "object": {
      const aF = oldS.fields!, bF = newS.fields!;
      const removed = Object.keys(aF).filter((k) => !(k in bF)).sort();
      const added = Object.keys(bF).filter((k) => !(k in aF)).sort();
      // Rename = removed+added with identical structure. Pair greedily in
      // sorted order; unpaired removals/additions fall through below.
      const pairedAdded = new Set<string>();
      for (const r of removed) {
        const match = added.find((k) => !pairedAdded.has(k) && fingerprint(aF[r]!) === fingerprint(bF[k]!));
        if (match) {
          pairedAdded.add(match);
          out.push(breaking(path ? `${path}.${r}` : r, "field-renamed", `renamed to ${match}`));
        } else {
          out.push(breaking(path ? `${path}.${r}` : r, "field-removed", "field removed"));
        }
      }
      for (const k of added) {
        if (pairedAdded.has(k)) continue;
        const p = path ? `${path}.${k}` : k;
        out.push(isRequired(bF[k]!)
          ? breaking(p, "required-added", "new required field (no default, not optional)")
          : ok(p, "field-added", "new optional/defaulted field"));
      }
      for (const k of Object.keys(aF).filter((k) => k in bF).sort()) {
        const p = path ? `${path}.${k}` : k;
        // default dropped from a required-in-effect field = required-added,
        // unless the optional-wrapper diff below already reports it.
        if (!isRequired(aF[k]!) && isRequired(bF[k]!) && aF[k]!.kind !== "optional" && bF[k]!.kind !== "optional")
          out.push(breaking(p, "required-added", "default removed: field is now required"));
        diffSchemas(aF[k]!, bF[k]!, p, out);
      }
      break;
    }
    default: break; // scalars: bounds/default already handled
  }
  return out;
}

export const isBreaking = (changes: SchemaChange[]): boolean =>
  changes.some((c) => c.severity === "breaking");

export function summarizeDiff(changes: SchemaChange[]): { breaking: SchemaChange[]; nonBreaking: SchemaChange[]; verdict: "breaking" | "compatible" } {
  const b = changes.filter((c) => c.severity === "breaking");
  return { breaking: b, nonBreaking: changes.filter((c) => c.severity !== "breaking"), verdict: b.length ? "breaking" : "compatible" };
}

/** Component-level: actions removed/renamed (same rust fn) + input/returns schema diff. */
export function diffComponents(oldDef: ComponentDef, newDef: ComponentDef): SchemaChange[] {
  const out: SchemaChange[] = [];
  diffSchemas(oldDef.props, newDef.props, "props", out);
  diffSchemas(oldDef.params, newDef.params, "params", out);
  diffSchemas(oldDef.state, newDef.state, "state", out);
  const aA = oldDef.actions as Record<string, { rust: string; input: Schema<unknown>; returns: Schema<unknown> }>;
  const bA = newDef.actions as typeof aA;
  const removed = Object.keys(aA).filter((k) => !(k in bA)).sort();
  const added = Object.keys(bA).filter((k) => !(k in aA)).sort();
  const paired = new Set<string>();
  for (const r of removed) {
    const match = added.find((k) => !paired.has(k) && aA[r]!.rust === bA[k]!.rust);
    if (match) { paired.add(match); out.push(breaking(`actions.${r}`, "action-renamed", `renamed to ${match} (rust ${aA[r]!.rust})`)); }
    else out.push(breaking(`actions.${r}`, "action-removed", "action removed"));
  }
  for (const k of added) if (!paired.has(k)) out.push(ok(`actions.${k}`, "action-added", "action added"));
  for (const k of Object.keys(aA).filter((k) => k in bA).sort()) {
    diffSchemas(aA[k]!.input, bA[k]!.input, `actions.${k}.input`, out);
    diffSchemas(aA[k]!.returns, bA[k]!.returns, `actions.${k}.returns`, out);
  }
  return out;
}

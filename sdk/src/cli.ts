/**
 * CLI surface for a slop component instance.
 *
 * Structural types only: this file deliberately has no runtime (or type)
 * dependency on ./define.ts, so it compiles/tests standalone and accepts any
 * instance matching {@link SurfaceInstance} (e.g. the runtime's Instance).
 */

export type ParamType = "string" | "number" | "integer" | "boolean";

export interface ParamDef {
  type: ParamType;
  description?: string;
  default?: unknown;
  required?: boolean;
  min?: number;
  max?: number;
  enum?: readonly unknown[];
}

export interface ActionDef {
  description?: string;
  params?: Record<string, ParamDef>;
}

export interface ComponentDef {
  name: string;
  description?: string;
  props?: Record<string, ParamDef>;
  params?: Record<string, ParamDef>;
  actions: Record<string, ActionDef>;
  tests?: unknown;
}

export interface VNode {
  tag: string;
  props?: Record<string, unknown>;
  children?: readonly (VNode | string)[];
}

export interface SurfaceInstance {
  def: ComponentDef;
  props: Record<string, unknown>;
  params: Record<string, unknown>;
  state: unknown;
  dispatch(action: string, params?: Record<string, unknown>): Promise<unknown>;
  view(): VNode;
  snapshot(): object;
}

export interface CliIo {
  out?: (s: string) => void;
  err?: (s: string) => void;
}

/** Deep-clone a value into JSON-safe data, dropping functions/symbols. */
export function jsonSafe(value: unknown, seen = new Set<object>()): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") {
    return typeof value === "function" || typeof value === "symbol"
      ? undefined
      : value;
  }
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => jsonSafe(v, seen) ?? null);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const safe = jsonSafe(v, seen);
      if (safe !== undefined) out[k] = safe;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Serializable manifest for a component definition (handlers stripped). */
export function manifestOf(instance: SurfaceInstance): unknown {
  return jsonSafe(instance.def);
}

/** Current state as JSON-safe data, via snapshot() when available. */
export function stateOf(instance: SurfaceInstance): unknown {
  const raw =
    typeof instance.snapshot === "function" ? instance.snapshot() : instance.state;
  return jsonSafe(raw);
}

function checkConstraints(name: string, def: ParamDef, value: unknown): void {
  if (def.enum && !def.enum.some((e) => Object.is(e, value))) {
    throw new Error(
      `param "${name}" must be one of ${def.enum.map((e) => JSON.stringify(e)).join(", ")}`,
    );
  }
  if (typeof value === "number") {
    if (def.min !== undefined && value < def.min)
      throw new Error(`param "${name}" must be >= ${def.min}`);
    if (def.max !== undefined && value > def.max)
      throw new Error(`param "${name}" must be <= ${def.max}`);
  }
}

function coerceString(name: string, def: ParamDef, raw: string): unknown {
  switch (def.type) {
    case "string":
      return raw;
    case "number":
    case "integer": {
      if (raw.trim() === "") throw new Error(`param "${name}" must be a ${def.type}`);
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(`param "${name}" must be a ${def.type}, got "${raw}"`);
      if (def.type === "integer" && !Number.isInteger(n))
        throw new Error(`param "${name}" must be an integer, got "${raw}"`);
      return n;
    }
    case "boolean": {
      const v = raw.toLowerCase();
      if (["true", "1", "yes"].includes(v)) return true;
      if (["false", "0", "no"].includes(v)) return false;
      throw new Error(`param "${name}" must be a boolean, got "${raw}"`);
    }
  }
}

function checkTyped(name: string, def: ParamDef, value: unknown): void {
  const ok =
    def.type === "string"
      ? typeof value === "string"
      : def.type === "boolean"
        ? typeof value === "boolean"
        : def.type === "integer"
          ? typeof value === "number" && Number.isInteger(value)
          : typeof value === "number" && Number.isFinite(value);
  if (!ok) throw new Error(`param "${name}" must be a ${def.type}`);
}

/**
 * Validate `input` against an action's param defs.
 * `coerce` treats every input value as a CLI string and converts per type;
 * otherwise values must already have the declared JSON type.
 * Defaults are filled in; unknown/missing/invalid params throw.
 */
export function validateParams(
  defs: Record<string, ParamDef> | undefined,
  input: Record<string, unknown>,
  coerce = false,
): Record<string, unknown> {
  const params = defs ?? {};
  for (const key of Object.keys(input)) {
    if (!(key in params)) throw new Error(`unknown param "${key}"`);
  }
  const out: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(params)) {
    let value = input[name];
    if (value === undefined) {
      if (def.default !== undefined) value = def.default;
      else if (def.required) throw new Error(`missing required param "${name}"`);
      else continue;
    } else if (coerce) {
      value = coerceString(name, def, String(value));
    } else {
      checkTyped(name, def, value);
    }
    checkConstraints(name, def, value);
    out[name] = value;
  }
  return out;
}

function paramUsage(name: string, def: ParamDef): string {
  const bits = [`--${name} <${def.type}>`];
  if (def.required && def.default === undefined) bits.push("(required)");
  if (def.default !== undefined) bits.push(`(default: ${JSON.stringify(def.default)})`);
  if (def.enum) bits.push(`(one of: ${def.enum.map((e) => JSON.stringify(e)).join("|")})`);
  if (def.min !== undefined) bits.push(`(min: ${def.min})`);
  if (def.max !== undefined) bits.push(`(max: ${def.max})`);
  if (def.description) bits.push(`- ${def.description}`);
  return bits.join(" ");
}

export function helpText(instance: SurfaceInstance): string {
  const { def } = instance;
  const lines: string[] = [
    `${def.name}${def.description ? ` - ${def.description}` : ""}`,
    "",
    "Commands:",
    "  help                Show this help",
    "  state               Print state snapshot as JSON",
    "  view                Print the view tree as indented text",
    "  manifest            Print the component definition as JSON",
    "",
    "Actions:",
  ];
  const actions = Object.entries(def.actions ?? {});
  if (actions.length === 0) lines.push("  (none)");
  for (const [name, action] of actions) {
    lines.push(`  ${name}${action.description ? ` - ${action.description}` : ""}`);
    for (const [pname, pdef] of Object.entries(action.params ?? {})) {
      lines.push(`      ${paramUsage(pname, pdef)}`);
    }
  }
  return lines.join("\n");
}

function renderView(node: VNode | string, depth: number, lines: string[]): void {
  const pad = "  ".repeat(depth);
  if (typeof node === "string") {
    lines.push(pad + node);
    return;
  }
  const props = Object.entries(node.props ?? {})
    .map(([k, v]) => ` ${k}=${JSON.stringify(jsonSafe(v))}`)
    .join("");
  lines.push(`${pad}${node.tag}${props}`);
  for (const child of node.children ?? []) renderView(child, depth + 1, lines);
}

export function viewText(instance: SurfaceInstance): string {
  const lines: string[] = [];
  renderView(instance.view(), 0, lines);
  return lines.join("\n");
}

/**
 * Run the CLI surface. Returns the exit code:
 * 0 success, 2 usage error (unknown command/action/flag, bad params),
 * 1 action dispatch failure.
 */
export async function runCli(
  instance: SurfaceInstance,
  argv: string[],
  io: CliIo = {},
): Promise<number> {
  const out = io.out ?? ((s: string) => console.log(s));
  const err = io.err ?? ((s: string) => console.error(s));
  const print = (s: string) => out(s.endsWith("\n") ? s : s + "\n");
  const fail = (msg: string, code: number) => {
    err(msg.endsWith("\n") ? msg : msg + "\n");
    return code;
  };

  const [command, ...rest] = argv;
  if (command === undefined) {
    err(helpText(instance) + "\n");
    return fail("error: no command given", 2);
  }
  if (command === "help" || command === "--help" || command === "-h") {
    print(helpText(instance));
    return 0;
  }
  if (command === "state" || command === "view" || command === "manifest") {
    if (rest.length > 0) return fail(`error: "${command}" takes no arguments`, 2);
    print(
      command === "state"
        ? JSON.stringify(stateOf(instance), null, 2)
        : command === "manifest"
          ? JSON.stringify(manifestOf(instance), null, 2)
          : viewText(instance),
    );
    return 0;
  }

  const action = instance.def.actions?.[command];
  if (!action) {
    return fail(
      `error: unknown command/action "${command}" (try "help")`,
      2,
    );
  }

  // Parse [--key value | --key=value | --booleanFlag]
  const raw: Record<string, unknown> = {};
  const defs = action.params ?? {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("--") || arg === "--") {
      return fail(`error: unexpected argument "${arg}" for action "${command}"`, 2);
    }
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (!(key in defs)) {
      return fail(`error: unknown flag "--${key}" for action "${command}"`, 2);
    }
    if (eq !== -1) {
      raw[key] = arg.slice(eq + 1);
    } else if (defs[key]!.type === "boolean") {
      // Bare boolean flag means true, unless an explicit value follows.
      const next = rest[i + 1];
      if (next !== undefined && ["true", "false", "1", "0", "yes", "no"].includes(next.toLowerCase())) {
        raw[key] = next;
        i++;
      } else {
        raw[key] = "true";
      }
    } else {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return fail(`error: flag "--${key}" needs a value`, 2);
      }
      raw[key] = next;
      i++;
    }
  }

  let params: Record<string, unknown>;
  try {
    params = validateParams(defs, raw, true);
  } catch (e) {
    return fail(`error: ${e instanceof Error ? e.message : String(e)}`, 2);
  }

  try {
    const result = await instance.dispatch(command, params);
    print(JSON.stringify({ result: jsonSafe(result) ?? null, state: stateOf(instance) }, null, 2));
    return 0;
  } catch (e) {
    return fail(`error: ${e instanceof Error ? e.message : String(e)}`, 1);
  }
}

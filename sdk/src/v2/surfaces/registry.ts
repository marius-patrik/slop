// v2 surfaces registry — one registry, four modes (CLI/MCP/API/TUI).
// Every mode dispatches through Registry.dispatch, so validation (core
// schema), unknown component/action, and error codes are identical on
// every surface. Surfaces only translate transport <-> {component,
// action, input}; they never re-implement action logic or validation.
import { Instance, CapabilityError, type ComponentDef, type FunctionHost } from "../core.ts";
import { SchemaError, toJsonSchema, validate, type Schema } from "../schema.ts";

export type SurfaceMode = "cli" | "mcp" | "api" | "tui";
export const SURFACE_MODES: readonly SurfaceMode[] = ["cli", "mcp", "api", "tui"];

export type SurfaceErrorCode =
  | "unknown_component" | "unknown_action" | "validation" | "dispatch" | "usage"
  | "unauthorized" | "forbidden" | "capability";

export class SurfaceError extends Error {
  constructor(public code: SurfaceErrorCode, message: string) {
    super(message);
    this.name = "SurfaceError";
  }
  toJSON() { return { code: this.code, message: this.message }; }
}

/** Normalize any thrown value to the shared surface error shape. */
export function asSurfaceError(e: unknown): SurfaceError {
  if (e instanceof SurfaceError) return e;
  if (e instanceof SchemaError) return new SurfaceError("validation", e.message);
  if (e instanceof CapabilityError) return new SurfaceError("capability", e.message);
  return new SurfaceError("dispatch", e instanceof Error ? e.message : String(e));
}

export interface RegisterOpts { id?: string; props?: unknown; params?: unknown; state?: unknown }

interface Entry {
  def: ComponentDef; host: FunctionHost; opts: RegisterOpts; instance: Instance;
}

export interface DispatchResult {
  component: string; id: string; action: string; result: unknown; state: unknown;
}

export interface DefinitionTestResult {
  component: string; name: string; ok: boolean; steps: number; error?: string;
}

export class Registry {
  #byId = new Map<string, Entry>(); // instance id -> entry (multi-instance)

  /** Register an instance. Same definition may register many times under
   *  distinct ids (default id = component name); duplicate id refused. */
  register(def: ComponentDef, host: FunctionHost, opts: RegisterOpts = {}): Instance {
    const instance = new Instance(def, host, opts);
    if (this.#byId.has(instance.id))
      throw new SurfaceError("usage", `instance id "${instance.id}" already registered (ids: ${this.names().join(", ")})`);
    this.#byId.set(instance.id, { def, host, opts, instance });
    return instance;
  }

  /** Instance ids, registration order. Single-instance registries: id = name. */
  names(): string[] { return [...this.#byId.keys()]; }
  instances(): { id: string; component: string }[] {
    return [...this.#byId.values()].map((e) => ({ id: e.instance.id, component: e.def.name }));
  }
  entries(): Entry[] { return [...this.#byId.values()]; }

  /** Resolve by instance id, or by component name when unambiguous. */
  entry(nameOrId: string): Entry {
    const byId = this.#byId.get(nameOrId);
    if (byId) return byId;
    const matches = [...this.#byId.values()].filter((e) => e.def.name === nameOrId);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) throw new SurfaceError(
      "usage",
      `component "${nameOrId}" is ambiguous (${matches.length} instances: ${matches.map((e) => e.instance.id).join(", ")}) — address by instance id`,
    );
    throw new SurfaceError(
      "unknown_component",
      `unknown component "${nameOrId}" (known: ${this.names().join(", ") || "none"})`,
    );
  }

  instance(nameOrId: string): Instance { return this.entry(nameOrId).instance; }
  def(nameOrId: string): ComponentDef { return this.entry(nameOrId).def; }

  /** The one dispatch path shared by CLI, MCP, API and TUI. */
  async dispatch(component: string, action: string, input: unknown = {}): Promise<DispatchResult> {
    const e = this.entry(component);
    if (!(action in e.def.actions)) throw new SurfaceError(
      "unknown_action",
      `unknown action "${action}" on ${e.def.name} (known: ${Object.keys(e.def.actions).join(", ")})`,
    );
    if (input === null || typeof input !== "object" || Array.isArray(input))
      throw new SurfaceError("validation", `${action} input: expected object`);
    try {
      const result = await e.instance.dispatch(action as never, input as never);
      return { component: e.def.name, id: e.instance.id, action, result: result ?? null, state: structuredClone(e.instance.state) };
    } catch (err) { throw asSurfaceError(err); }
  }

  /**
   * Hot reload: swap an instance's definition (new view/actions/schema)
   * preserving id/state/props/params/event log. State/props/params must
   * validate against the NEW schemas (defaults fill new fields); if not,
   * refuse by name and leave the old instance fully untouched — a reload
   * never silently drops or corrupts live state.
   */
  replace(id: string, def: ComponentDef, host?: FunctionHost): Instance {
    const e = this.entry(id);
    let props: unknown, params: unknown, state: unknown;
    try {
      props = validate(def.props as Schema<unknown>, structuredClone(e.instance.props));
      params = validate(def.params as Schema<unknown>, structuredClone(e.instance.params));
      state = validate(def.state as Schema<unknown>, structuredClone(e.instance.state));
    } catch (err) {
      throw new SurfaceError("usage",
        `hot reload ${e.instance.id} -> ${def.name} refused: existing state does not fit new schema (${asSurfaceError(err).message}); old definition kept`);
    }
    const instance = new Instance(def, host ?? e.host, { id: e.instance.id, props, params, state });
    instance.events = structuredClone(e.instance.events);
    this.#byId.set(e.instance.id, { def, host: host ?? e.host, opts: e.opts, instance });
    return instance;
  }

  state(component: string): unknown { return structuredClone(this.instance(component).state); }

  /** Serializable manifest: schemas projected once, modes listed. */
  manifest() {
    return {
      surfaces: [...SURFACE_MODES],
      components: [...this.#byId.values()].map(({ def, instance }) => ({
        name: def.name,
        id: instance.id,
        description: def.description ?? "",
        props: toJsonSchema(def.props as Schema<unknown>),
        params: toJsonSchema(def.params as Schema<unknown>),
        state: toJsonSchema(def.state as Schema<unknown>),
        actions: Object.fromEntries(Object.entries(def.actions).map(([name, a]) => [name, {
          description: a.description ?? "",
          rust: a.rust,
          effects: [...(a.effects ?? [])],
          input: toJsonSchema(a.input as Schema<unknown>),
          returns: toJsonSchema(a.returns as Schema<unknown>),
        }])),
        tests: (def.tests ?? []).map((t) => t.name),
      })),
    };
  }

  /**
   * Tests declared at the definition, honored as-is: each runs on a fresh
   * Instance (registered host, schema defaults + the test's own props —
   * NOT the live instance's props, so a test means the same thing in any
   * registry), steps dispatched in order, expectState deep-compared.
   */
  async runDefinitionTests(component?: string): Promise<DefinitionTestResult[]> {
    const entries = component ? [this.entry(component)] : [...this.#byId.values()];
    const out: DefinitionTestResult[] = [];
    for (const e of entries) {
      for (const t of e.def.tests ?? []) {
        try {
          const inst = new Instance(e.def, e.host, { props: t.props ?? {} });
          for (const step of t.steps) {
            await inst.dispatch(step.action as never, (step.input ?? {}) as never);
            if (step.expectState !== undefined &&
                JSON.stringify(inst.state) !== JSON.stringify(step.expectState))
              throw new Error(
                `after ${step.action}: state ${JSON.stringify(inst.state)} != expected ${JSON.stringify(step.expectState)}`);
          }
          out.push({ component: e.def.name, name: t.name, ok: true, steps: t.steps.length });
        } catch (err) {
          out.push({ component: e.def.name, name: t.name, ok: false, steps: t.steps.length,
                     error: asSurfaceError(err).message });
        }
      }
    }
    return out;
  }
}

/** Coerce one CLI/TUI string to a schema's type; validation itself stays in dispatch. */
export function coerceString(schema: Schema<unknown>, raw: string, field: string): unknown {
  switch (schema.kind) {
    case "optional": case "nullable":
      return raw === "null" && schema.kind === "nullable" ? null : coerceString(schema.item!, raw, field);
    case "string": case "enum": return raw;
    case "boolean":
      if (["true", "1", "yes"].includes(raw.toLowerCase())) return true;
      if (["false", "0", "no"].includes(raw.toLowerCase())) return false;
      throw new SurfaceError("validation", `${field}: expected boolean, got "${raw}"`);
    case "integer": case "number": {
      const n = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(n))
        throw new SurfaceError("validation", `${field}: expected ${schema.kind}, got "${raw}"`);
      return n; // integer/min/max enforced by shared schema validation
    }
    default: // array/object/record: JSON literal
      try { return JSON.parse(raw); }
      catch { throw new SurfaceError("validation", `${field}: expected JSON for ${schema.kind}, got "${raw}"`); }
  }
}

/** Input fields of an action (input schema is always s.object, core-enforced). */
export function inputFields(def: ComponentDef, action: string): [string, Schema<unknown>][] {
  const a = def.actions[action];
  if (!a) throw new SurfaceError("unknown_action",
    `unknown action "${action}" on ${def.name} (known: ${Object.keys(def.actions).join(", ")})`);
  return Object.entries(a.input.fields ?? {}) as [string, Schema<unknown>][];
}

export function fieldUsage(name: string, f: Schema<unknown>): string {
  const kind = f.kind === "optional" || f.kind === "nullable" ? f.item!.kind : f.kind;
  const bits = [`--${name} <${kind}>`];
  if (f.kind !== "optional" && f.default === undefined) bits.push("(required)");
  if (f.default !== undefined) bits.push(`(default: ${JSON.stringify(f.default)})`);
  if (f.values) bits.push(`(one of: ${f.values.join("|")})`);
  if (f.min !== undefined) bits.push(`(min: ${f.min})`);
  if (f.max !== undefined) bits.push(`(max: ${f.max})`);
  if (f.description) bits.push(`- ${f.description}`);
  return bits.join(" ");
}

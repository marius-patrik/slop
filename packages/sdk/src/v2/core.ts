// slop SDK v2 core — declarative component, one dispatch path, every surface.
//
// vs spike v1:
//  - actions are NOT TS closures (closures cannot project to Rust/CLI/MCP).
//    An action declares: input schema, the Rust function that implements
//    it, declarative arg binds, and where the result lands in state.
//    The logic exists once, in Rust. A TS impl is an optional fallback
//    for hosts without the Rust artifact — same signature, parity-tested.
//  - state/props/params/action inputs are schemas: TS types inferred,
//    validation + JSON Schema + Rust types derived (schema.ts, codegen.ts).
//  - instances are stores: subscribe/version (React useSyncExternalStore),
//    append-only event log (persistence = replay, audit = the log),
//    many instances by id. v1: one mutable object, no notification.
import { s, validate, toJsonSchema, type Schema, type Infer } from "./schema.ts";
import type { ViewNode } from "./view-ir.ts";

export type { ViewNode };

/** Where an action argument comes from. Data, not code — projectable. */
export type Bind =
  | { from: "input"; path?: string }
  | { from: "state"; path?: string }
  | { from: "props"; path?: string }
  | { from: "params"; path?: string }
  | { from: "const"; value: unknown };

export interface ActionDef<I = any, R = any> {
  description?: string;
  input: Schema<I>;
  /** Rust function name — the implementation. Generated signature in codegen. */
  rust: string;
  args: Record<string, Bind>;
  /** state path the result is written to; "." = replace whole state
   *  (result must be the full state schema); omit = result only */
  applyTo?: string;
  /** Named effects this action needs (e.g. "write", "clock", "network").
   *  Data, so every surface can project/refuse them: a host/surface that
   *  does not grant an effect refuses by name BEFORE calling the Rust fn,
   *  never silently. Auth scopes (surfaces/auth.ts) reuse these names. */
  effects?: readonly string[];
  returns: Schema<R>;
  /** optional TS fallback, same contract as the Rust fn */
  ts?: (args: Record<string, unknown>) => R | Promise<R>;
}

export interface ComponentDef<P = any, Pa = any, St = any, A extends Record<string, ActionDef> = any> {
  name: string;
  description?: string;
  props: Schema<P>;
  params: Schema<Pa>;
  state: Schema<St>;
  initial: (props: P, params: Pa) => St;
  actions: A;
  view: (ctx: { props: P; params: Pa; state: St; dispatch: Dispatch<A> }) => ViewNode;
  tests?: { name: string; props?: Partial<P>; steps: { action: keyof A & string; input?: unknown; expectState?: unknown }[] }[];
}

export type Dispatch<A extends Record<string, ActionDef>> = <K extends keyof A & string>(
  action: K, input?: Infer<A[K]["input"]>,
) => Promise<Infer<A[K]["returns"]>>;

export function defineComponent<P, Pa, St, A extends Record<string, ActionDef>>(
  def: ComponentDef<P, Pa, St, A>,
): ComponentDef<P, Pa, St, A> {
  if (!def.name?.trim()) throw new Error("defineComponent: name required");
  for (const [name, a] of Object.entries(def.actions)) {
    if (!a.rust?.trim()) throw new Error(`${def.name}.${name}: rust fn name required (logic lives in Rust)`);
    if (a.input.kind !== "object") throw new Error(`${def.name}.${name}: input must be s.object(...)`);
    for (const e of a.effects ?? [])
      if (!/^[a-z][a-z0-9:_-]*$/.test(e)) throw new Error(`${def.name}.${name}: bad effect name ${JSON.stringify(e)}`);
  }
  return def;
}

/** A host executes Rust functions by name: native binary, WASM, or TS fallback. */
export interface FunctionHost {
  call(fn: string, args: Record<string, unknown>): Promise<unknown>;
  readonly kind: string;
  /** Effects this host grants. Undefined = grants all (local/trusted host,
   *  the pre-effects behaviour); a list = allowlist, refusal is named. */
  readonly capabilities?: readonly string[];
}

/** Named refusal: action needs an effect the host/surface does not grant. */
export class CapabilityError extends Error {
  constructor(public component: string, public action: string, public missing: string[]) {
    super(`${component}.${action}: missing capabilit${missing.length === 1 ? "y" : "ies"} ${missing.join(", ")} (refused before dispatch)`);
    this.name = "CapabilityError";
  }
}

export interface Event {
  seq: number; action: string; input: unknown; result: unknown; at: number;
}

const getPath = (obj: any, path?: string): unknown =>
  !path ? obj : path.split(".").reduce((o, k) => o?.[k], obj);
function setPath(obj: any, path: string, value: unknown): void {
  const parts = path.split(".");
  let o = obj;
  for (const k of parts.slice(0, -1)) o = o[k] ??= {};
  o[parts.at(-1)!] = value;
}

export class Instance<P = any, Pa = any, St = any, A extends Record<string, ActionDef> = any> {
  readonly id: string;
  props: P; params: Pa; state: St;
  version = 0;
  events: Event[] = [];
  #listeners = new Set<() => void>();
  #queue: Promise<unknown> = Promise.resolve(); // serialize dispatches: no lost updates

  constructor(
    readonly def: ComponentDef<P, Pa, St, A>,
    private host: FunctionHost,
    opts: { id?: string; props?: unknown; params?: unknown; state?: unknown } = {},
  ) {
    this.id = opts.id ?? def.name;
    this.props = validate(def.props, opts.props ?? {});
    this.params = validate(def.params, opts.params ?? {});
    this.state = validate(def.state, opts.state ?? def.initial(this.props, this.params));
  }

  subscribe = (fn: () => void): (() => void) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };
  getVersion = (): number => this.version;
  #notify() { this.version++; for (const fn of this.#listeners) fn(); }

  dispatch: Dispatch<A> = (action, input) => {
    const run = async () => {
      const def = this.def.actions[action];
      if (!def) throw new Error(`Unknown action "${action}" on ${this.def.name} (known: ${Object.keys(this.def.actions).join(", ")})`);
      const granted = this.host.capabilities;
      if (granted) {
        const missing = (def.effects ?? []).filter((e) => !granted.includes(e) && !granted.includes("*"));
        if (missing.length) throw new CapabilityError(this.def.name, action, missing);
      }
      const validInput = validate(def.input, input ?? {});
      const sources = { input: validInput, state: this.state, props: this.props, params: this.params };
      const args: Record<string, unknown> = {};
      for (const [arg, bind] of Object.entries(def.args))
        args[arg] = bind.from === "const" ? bind.value : structuredClone(getPath(sources[bind.from], bind.path));
      const raw = await this.host.call(def.rust, args);
      const result = validate(def.returns, raw);
      if (def.applyTo === ".") {
        this.state = validate(this.def.state, structuredClone(result));
      } else if (def.applyTo) {
        const next = structuredClone(this.state) as any;
        setPath(next, def.applyTo, structuredClone(result));
        this.state = validate(this.def.state, next); // invariant: state always schema-valid
      }
      this.events.push({ seq: this.events.length, action, input: validInput, result, at: Date.now() });
      this.#notify();
      return result;
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => {});
    return p as Promise<any>;
  };

  view(): ViewNode {
    return this.def.view({ props: this.props, params: this.params, state: this.state, dispatch: this.dispatch });
  }

  snapshot() {
    return { component: this.def.name, id: this.id, props: this.props, params: this.params, state: this.state, events: this.events };
  }

  /** MCP/API projection: tools derived from the same schemas. */
  tools() {
    return (Object.entries(this.def.actions) as [string, ActionDef][]).map(([name, a]) => ({
      name: `${this.def.name}.${name}`,
      description: a.description ?? "",
      inputSchema: toJsonSchema(a.input),
      effects: [...(a.effects ?? [])],
    }));
  }
}

/** TS fallback host: uses action.ts impls. Parity-tested against Rust/WASM. */
export function tsHost(defs: ComponentDef[]): FunctionHost {
  const fns = new Map<string, NonNullable<ActionDef["ts"]>>();
  for (const d of defs) for (const a of Object.values(d.actions) as ActionDef[]) if (a.ts) fns.set(a.rust, a.ts);
  return {
    kind: "ts",
    capabilities: [...new Set(defs.flatMap((d) => (Object.values(d.actions) as ActionDef[]).flatMap((a) => [...(a.effects ?? [])])))],
    async call(fn, args) {
      const impl = fns.get(fn);
      if (!impl) throw new Error(`tsHost: no TS fallback for ${fn} (build the Rust artifact)`);
      return impl(args);
    },
  };
}

export { s };

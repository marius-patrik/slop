// slop SDK core: component / function definitions, view nodes, registry.
// Zero dependencies. This module is the frozen contract other tracks build on.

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

export type Params = Record<string, ParamDef>;

export interface ActionDef<S = any> {
  description?: string;
  params?: Params;
  run: (ctx: { state: S; params: Record<string, unknown> }) => unknown | Promise<unknown>;
}

export interface VNode {
  tag: string;
  props: Record<string, unknown>;
  children: (VNode | string)[];
}

/** Anything h() accepts as a child; arrays are flattened recursively.
 * h() is the ViewNode IR constructor: a view is plain data
 * ({ tag, props, children }), declared once and projected by every
 * surface. There is no JSX runtime in the SDK: no JSX syntax, pragma,
 * or jsx-runtime import anywhere in the component/example path. */
export type VNodeChild = VNode | string | number | readonly VNodeChild[];

export function h(
  tag: string,
  props?: Record<string, unknown> | null,
  ...children: VNodeChild[]
): VNode {
  if (typeof tag !== "string" || tag.trim() === "") {
    throw new Error("h: tag must be a non-empty string");
  }
  const flat: (VNode | string)[] = [];
  const push = (child: VNodeChild): void => {
    if (Array.isArray(child)) {
      for (const c of child) push(c);
    } else if (typeof child === "number") {
      flat.push(String(child));
    } else if (typeof child === "string") {
      flat.push(child);
    } else if (
      child !== null &&
      typeof child === "object" &&
      typeof (child as VNode).tag === "string"
    ) {
      flat.push(child as VNode);
    } else {
      throw new Error(`h: invalid child ${JSON.stringify(child) ?? String(child)}`);
    }
  };
  for (const child of children) push(child);
  return { tag, props: props ? { ...props } : {}, children: flat };
}

/** Concatenated text content of a node (like DOM textContent, no separators). */
export function textOf(node: VNode | string): string {
  if (typeof node === "string") return node;
  let out = "";
  for (const child of node.children) out += textOf(child);
  return out;
}

export interface DefinitionTest {
  name: string;
  props?: Record<string, unknown>;
  steps: {
    action: string;
    params?: Record<string, unknown>;
    expectResult?: unknown;
    expectState?: unknown;
    expectViewContains?: string;
  }[];
}

export interface ComponentDef<S = any> {
  name: string;
  description?: string;
  props?: Params;
  initialState: (props: Record<string, unknown>) => S;
  actions: Record<string, ActionDef<S>>;
  view: (ctx: { props: Record<string, unknown>; params: Record<string, unknown>; state: S }) => VNode;
  tests?: DefinitionTest[];
  params?: Params;
}

export interface RustFunctionDef {
  name: string;
  description?: string;
  params?: Params;
  returns?: ParamType;
}

const PARAM_TYPES: readonly ParamType[] = ["string", "number", "integer", "boolean"];

function checkName(name: unknown, what: string): asserts name is string {
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error(`${what}: name must be a non-empty string`);
  }
}

function checkParams(params: Params | undefined, where: string): void {
  if (params === undefined) return;
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new Error(`${where}: params must be an object`);
  }
  for (const [key, def] of Object.entries(params)) {
    if (key.trim() === "") throw new Error(`${where}: param name must be non-empty`);
    if (def === null || typeof def !== "object") {
      throw new Error(`${where}.${key}: param definition must be an object`);
    }
    if (!PARAM_TYPES.includes(def.type)) {
      throw new Error(
        `${where}.${key}: invalid type ${JSON.stringify(def.type)} (expected ${PARAM_TYPES.join("|")})`,
      );
    }
    if (def.min !== undefined && (typeof def.min !== "number" || !Number.isFinite(def.min))) {
      throw new Error(`${where}.${key}: min must be a finite number`);
    }
    if (def.max !== undefined && (typeof def.max !== "number" || !Number.isFinite(def.max))) {
      throw new Error(`${where}.${key}: max must be a finite number`);
    }
    if (def.min !== undefined && def.max !== undefined && def.min > def.max) {
      throw new Error(`${where}.${key}: min (${def.min}) > max (${def.max})`);
    }
    if (def.enum !== undefined && (!Array.isArray(def.enum) || def.enum.length === 0)) {
      throw new Error(`${where}.${key}: enum must be a non-empty array`);
    }
  }
}

export function defineComponent<S>(def: ComponentDef<S>): ComponentDef<S> {
  if (def === null || typeof def !== "object") {
    throw new Error("defineComponent: definition must be an object");
  }
  checkName(def.name, "defineComponent");
  if (typeof def.initialState !== "function") {
    throw new Error(`defineComponent(${def.name}): initialState must be a function`);
  }
  if (typeof def.view !== "function") {
    throw new Error(`defineComponent(${def.name}): view must be a function`);
  }
  if (def.actions === null || typeof def.actions !== "object" || Array.isArray(def.actions)) {
    throw new Error(`defineComponent(${def.name}): actions must be an object`);
  }
  const actionNames = Object.keys(def.actions);
  if (actionNames.length === 0) {
    throw new Error(`defineComponent(${def.name}): at least one action is required`);
  }
  for (const actionName of actionNames) {
    if (actionName.trim() === "") {
      throw new Error(`defineComponent(${def.name}): action name must be non-empty`);
    }
    const action = def.actions[actionName];
    if (action === null || typeof action !== "object" || typeof action.run !== "function") {
      throw new Error(
        `defineComponent(${def.name}): action "${actionName}" must have a run function`,
      );
    }
    checkParams(action.params, `${def.name}.actions.${actionName}.params`);
  }
  checkParams(def.props, `${def.name}.props`);
  checkParams(def.params, `${def.name}.params`);
  if (def.tests !== undefined) {
    if (!Array.isArray(def.tests)) {
      throw new Error(`defineComponent(${def.name}): tests must be an array`);
    }
    const seen = new Set<string>();
    for (const test of def.tests) {
      checkName(test?.name, `defineComponent(${def.name}) test`);
      if (seen.has(test.name)) {
        throw new Error(`defineComponent(${def.name}): duplicate test name "${test.name}"`);
      }
      seen.add(test.name);
      if (!Array.isArray(test.steps)) {
        throw new Error(`defineComponent(${def.name}): test "${test.name}" steps must be an array`);
      }
      for (const step of test.steps) {
        if (typeof step?.action !== "string" || !(step.action in def.actions)) {
          throw new Error(
            `defineComponent(${def.name}): test "${test.name}" references unknown action ${JSON.stringify(step?.action)}`,
          );
        }
      }
    }
  }
  return def;
}

export function defineRustFunction(def: RustFunctionDef): RustFunctionDef {
  if (def === null || typeof def !== "object") {
    throw new Error("defineRustFunction: definition must be an object");
  }
  checkName(def.name, "defineRustFunction");
  checkParams(def.params, `${def.name}.params`);
  if (def.returns !== undefined && !PARAM_TYPES.includes(def.returns)) {
    throw new Error(
      `defineRustFunction(${def.name}): invalid returns ${JSON.stringify(def.returns)} (expected ${PARAM_TYPES.join("|")})`,
    );
  }
  return def;
}

// --- Registry ---------------------------------------------------------------

function cloneParams(params: Params | undefined): Params {
  const out: Params = {};
  for (const [key, def] of Object.entries(params ?? {})) {
    const copy: ParamDef = { ...def };
    if (def.enum !== undefined) copy.enum = [...def.enum];
    out[key] = copy;
  }
  return out;
}

export class Registry {
  #components = new Map<string, ComponentDef>();
  #functions = new Map<string, RustFunctionDef>();

  registerComponent(def: ComponentDef): this {
    defineComponent(def);
    if (this.#components.has(def.name)) {
      throw new Error(`Registry: duplicate component "${def.name}"`);
    }
    this.#components.set(def.name, def);
    return this;
  }

  registerFunction(def: RustFunctionDef): this {
    defineRustFunction(def);
    if (this.#functions.has(def.name)) {
      throw new Error(`Registry: duplicate function "${def.name}"`);
    }
    this.#functions.set(def.name, def);
    return this;
  }

  components(): ComponentDef[] {
    return [...this.#components.values()];
  }

  functions(): RustFunctionDef[] {
    return [...this.#functions.values()];
  }

  /** JSON-serializable description of everything registered (no functions). */
  manifest(): object {
    return {
      components: this.components().map((def) => ({
        name: def.name,
        description: def.description,
        props: cloneParams(def.props),
        params: cloneParams(def.params),
        actions: Object.fromEntries(
          Object.entries(def.actions).map(([name, action]) => [
            name,
            { description: action.description, params: cloneParams(action.params) },
          ]),
        ),
        tests: (def.tests ?? []).map((t) => t.name),
      })),
      functions: this.functions().map((def) => ({
        name: def.name,
        description: def.description,
        params: cloneParams(def.params),
        returns: def.returns,
      })),
    };
  }
}

// Live component instance: validated props/params, dispatch, view, snapshot.
import type { ComponentDef, VNode } from "./define";
import { validateParams } from "./validate";

export class Instance<S = any> {
  readonly def: ComponentDef<S>;
  props: Record<string, unknown>;
  params: Record<string, unknown>;
  state: S;

  constructor(
    def: ComponentDef<S>,
    props?: Record<string, unknown>,
    opts?: { params?: Record<string, unknown> },
  ) {
    this.def = def;
    this.props = validateParams(def.props, props);
    this.params = validateParams(def.params, opts?.params);
    this.state = def.initialState({ ...this.props });
  }

  /**
   * Run an action with validated params. Actions mutate ctx.state in place,
   * or replace it wholesale via `ctx.state = next` (for primitive state);
   * the action's return value is the dispatch result.
   */
  async dispatch(action: string, params?: Record<string, unknown>): Promise<unknown> {
    const def = this.def.actions[action];
    if (!def) {
      const known = Object.keys(this.def.actions).join(", ");
      throw new Error(`Unknown action "${action}" on ${this.def.name} (known: ${known})`);
    }
    const validated = validateParams(def.params, params);
    const ctx = { state: this.state, params: validated };
    const result = await def.run(ctx);
    this.state = ctx.state;
    return result;
  }

  view(): VNode {
    return this.def.view({ props: this.props, params: this.params, state: this.state });
  }

  snapshot(): {
    component: string;
    props: Record<string, unknown>;
    params: Record<string, unknown>;
    state: S;
  } {
    let state: S;
    try {
      state = structuredClone(this.state);
    } catch {
      state = this.state;
    }
    return {
      component: this.def.name,
      props: { ...this.props },
      params: { ...this.params },
      state,
    };
  }
}

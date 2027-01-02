// react.ts — host projection of ViewNode IR data, without depending on
// React: the host passes its React (or anything createElement-shaped).
// This is not a JSX runtime and implies none: components declare views
// as IR data via h()/el(); this adapter only walks that data and calls
// the host's createElement. No JSX syntax, pragma, or jsx-runtime
// import exists in the SDK. Zero deps.

import type { ComponentDef, VNode } from "./define.ts";
import { actionDefaults, type ActionLike, type InstanceLike } from "./gui.ts";

export type { InstanceLike };

export interface ReactLike {
  createElement: (type: any, props: any, ...children: any[]) => any;
  useState?: Function;
  useCallback?: Function;
}

/**
 * VNode -> React element tree.
 * Prop mapping: `class` -> `className`, `for` -> `htmlFor`, everything
 * else (including `data-action`) passes through unchanged.
 * `on*` props: string values are dropped (they are HTML/GUI inline
 * handlers, meaningless and unsafe in React); function values pass
 * through as real React handlers. `style` passes through as-is, so
 * author it as an object if the target is React.
 */
export function toReact(node: VNode | string, react: ReactLike): any {
  if (typeof node === "string") return node;
  const props: Record<string, any> = {};
  for (const [key, value] of Object.entries((node.props ?? {}) as Record<string, unknown>)) {
    if (value == null || value === false) continue;
    if (/^on/i.test(key) && typeof value === "string") continue;
    if (key === "class") props.className = value;
    else if (key === "for") props.htmlFor = value;
    else props[key] = value;
  }
  const children = (node.children ?? []).map((child) => toReact(child, react));
  return react.createElement(String(node.tag), props, ...children);
}

/**
 * Wrap a component definition as a React function component.
 * The instance is created once and kept in a useState initializer; a
 * tick counter re-renders after each action dispatch settles.
 * Renders the instance view plus one button per action (dispatching with
 * param defaults). If the host React has no useState, a fresh instance
 * is created per render (stateless fallback — pass real React for state).
 */
export function createReactComponent(
  def: ComponentDef,
  react: ReactLike,
  createInstance: (def: ComponentDef, props?: Record<string, any>) => InstanceLike,
): (props?: Record<string, any>) => any {
  const actions = Object.entries(((def as any)?.actions ?? {}) as Record<string, ActionLike>);

  return function SlopComponent(props: Record<string, any> = {}): any {
    let instance: InstanceLike;
    let tickUp: () => void;
    if (react.useState) {
      // Hook order is fixed: instance first, tick second, every render.
      const [kept] = react.useState(() => createInstance(def, props));
      const [, setTick] = react.useState(0);
      instance = kept as InstanceLike;
      tickUp = () => setTick((t: number) => t + 1);
    } else {
      instance = createInstance(def, props);
      tickUp = () => {};
    }

    const buttons = actions.map(([name, action]) =>
      react.createElement(
        "button",
        {
          key: name,
          type: "button",
          "data-action": name,
          onClick: () => {
            const result = instance.dispatch(name, actionDefaults(instance, action));
            // Async dispatch: re-render once it settles. Sync dispatch
            // (or a non-promise return) ticks immediately.
            if (result && typeof (result as any).then === "function") {
              (result as Promise<unknown>).then(tickUp);
            } else {
              tickUp();
            }
          },
        },
        name,
      ),
    );

    return react.createElement(
      "div",
      { className: "slop-component", "data-component": String((def as any)?.name ?? "") },
      toReact(instance.view(), react),
      react.createElement("div", { className: "slop-actions" }, ...buttons),
    );
  };
}

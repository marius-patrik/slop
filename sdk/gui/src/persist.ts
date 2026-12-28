// GUI persistence: per-instance snapshot (props/params/state/events) in
// Web Storage, schema-validated on load. Corrupt/incompatible data is a
// named error + fresh instance — never a crash, never silent half-state.
// (Server-side event-log persistence: sdk/src/v2/persistence/.)
import { validate, type Schema } from "../../src/v2/schema.ts";
import type { ComponentDef, Instance } from "../../src/v2/core.ts";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const key = (id: string) => `slop-sdk-gui:v1:${id}`;

export function saveInstance(storage: StorageLike, instance: Instance): void {
  try {
    storage.setItem(key(instance.id), JSON.stringify({
      component: instance.def.name,
      props: instance.props, params: instance.params,
      state: instance.state, events: instance.events,
    }));
  } catch { /* storage full/blocked: persistence is best-effort, UI keeps running */ }
}

export interface LoadedSnapshot {
  props: unknown; params: unknown; state: unknown;
  events: Instance["events"];
}

/** Load + validate a snapshot for `def`/`id`. Null = nothing stored.
 *  Throws named Error on corrupt JSON / wrong component / schema drift. */
export function loadSnapshot(
  storage: StorageLike, def: ComponentDef, id: string,
): LoadedSnapshot | null {
  const raw = storage.getItem(key(id));
  if (raw === null) return null;
  let data: any;
  try { data = JSON.parse(raw); }
  catch { throw new Error(`persisted ${id}: corrupt JSON (starting fresh)`); }
  if (data?.component !== def.name)
    throw new Error(`persisted ${id}: component ${JSON.stringify(data?.component)} != ${def.name} (starting fresh)`);
  try {
    return {
      props: validate(def.props as Schema<unknown>, data.props),
      params: validate(def.params as Schema<unknown>, data.params),
      state: validate(def.state as Schema<unknown>, data.state),
      events: Array.isArray(data.events) ? data.events : [],
    };
  } catch (e) {
    throw new Error(`persisted ${id}: schema drift (${e instanceof Error ? e.message : String(e)}; starting fresh)`);
  }
}

export function clearInstance(storage: StorageLike, id: string): void {
  storage.removeItem(key(id));
}

/** Subscribe: save on every committed dispatch. Returns unsubscribe. */
export function persistOnDispatch(storage: StorageLike, instance: Instance): () => void {
  return instance.subscribe(() => saveInstance(storage, instance));
}

export function browserStorage(): StorageLike | null {
  try { return globalThis.window?.localStorage ?? globalThis.localStorage ?? null; } catch { return null; }
}

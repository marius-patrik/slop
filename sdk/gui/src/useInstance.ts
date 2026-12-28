import { useSyncExternalStore } from "react";
import type { Instance } from "../../src/v2/core.ts";

/**
 * Subscribe React to a v2 Instance store. The Instance is the external
 * store: `subscribe` notifies on every committed dispatch and
 * `getVersion` is the snapshot (a monotonically increasing number, so
 * React's Object.is snapshot check is exact). Returns the version;
 * read props/params/state off the instance during render.
 */
export function useInstanceVersion(instance: Instance): number {
  return useSyncExternalStore(instance.subscribe, instance.getVersion, instance.getVersion);
}
